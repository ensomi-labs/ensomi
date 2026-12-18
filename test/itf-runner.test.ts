import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  type ChallengeAuthorization,
  type ConstraintIntent,
  type DagNodeId,
  type DeltaOp,
  type OfferChallenge,
  type OfferDraft,
  type OfferStatus,
  type ReadStamp,
  type SignalLane,
  buildRangeReadStamp,
  createKernelSession,
  entityId,
  foldKernelJournal,
  getEntityRevision,
  rangeUs,
  revision,
  sampleIndex,
  txId,
  us,
} from "../src/index.ts";

type JsonObj = Record<string, unknown>;
const unboxInt = (v: unknown): number => (typeof v === "number" ? v : Number((v as JsonObj)["#bigint"]));
const unboxTag = (v: unknown): string => (v as { tag: string }).tag;
const unboxVal = (v: unknown): JsonObj => (v as { value: JsonObj }).value;
const unboxSet = <T>(v: unknown, f: (x: unknown) => T): T[] => ((v as { "#set": unknown[] })["#set"]).map(f);
const unboxMap = <K, V>(v: unknown, fk: (x: unknown) => K, fv: (x: unknown) => V): Array<[K, V]> =>
  ((v as { "#map": Array<[unknown, unknown]> })["#map"]).map(([k, val]) => [fk(k), fv(val)]);

const DURATION_US = 100_000;
const regionStart = (r: number) => us(r * 10_000);
const regionEnd = (r: number) => us(r * 10_000 + 9_000);
const entityAtUs = (region: number, id: number, token: number) => us(region * 10_000 + id * 50 + token);
const decodeBeatCoord = (atUs: number) => {
  const region = Math.floor(atUs / 10_000);
  const token = (atUs - region * 10_000) % 50;
  return { region, token };
};

const mapIntent = (t: string): ConstraintIntent | null =>
  t === "Clamp" ? "clamp" : t === "Observe" ? "observe" : null;

const mapOfferStatus = (t: string): OfferStatus =>
  ({
    Pending: "pending",
    Accepted: "accepted",
    Superseded: "superseded",
    Rejected: "rejected",
    Invalidated: "invalidated",
  } as const)[t]!;

const mapLane = (t: string): SignalLane =>
  t === "SongOpen" ? "song_open" : t === "MicroAssist" ? "micro_assist" : "heavy_recompute";

const mapNode = (t: string): DagNodeId =>
  ({
    Evidence: "evidence",
    Landmarks: "landmarks",
    SoundsNode: "sounds",
    SegmentationNode: "segmentation",
    Progression: "progression",
    Propagation: "propagation",
  } as const)[t]!;

const ALL_DAG_NODES: readonly DagNodeId[] = ["evidence", "landmarks", "sounds", "segmentation", "progression", "propagation"];
const DEFAULT_LANE_TARGETS: Record<string, string> = {
  SongOpen: "evidence,progression,segmentation,sounds",
  MicroAssist: "evidence,landmarks,sounds",
  HeavyRecompute: "evidence,landmarks,progression,propagation,segmentation,sounds",
};

const ALL_LANES: readonly [string, SignalLane][] = [
  ["SongOpen", "song_open"],
  ["MicroAssist", "micro_assist"],
  ["HeavyRecompute", "heavy_recompute"],
];

function translateOp(qop: unknown, txNum: number, isOffer: boolean): DeltaOp {
  const [tag, p] = [unboxTag(qop), unboxVal(qop)];
  if (tag === "OpUpsert") {
    const id = unboxInt(p.id);
    const region = unboxInt(p.region);
    const token = unboxInt(p.token);
    const setIntent = Boolean(p.setIntent);
    return {
      kind: "upsert_beat",
      id: entityId("beat", `e${id}`),
      atUs: entityAtUs(region, id, token),
      ...(!isOffer ? { provenanceKind: "user" } : {}),
      ...(setIntent ? { intent: mapIntent(unboxTag(p.intent)) } : {}),
    };
  }
  if (tag === "OpRemove") {
    return { kind: "remove_beat", id: entityId("beat", `e${unboxInt(p.id)}`) };
  }
  if (tag === "OpSetIntent") {
    return {
      kind: "set_intent",
      targetKind: "beat",
      id: `e${unboxInt(p.id)}`,
      intent: mapIntent(unboxTag(p.intent)),
    };
  }
  const region = unboxInt(p.region);
  const kept = Boolean(p.kept);
  return {
    kind: "upsert_span",
    id: entityId("span", `e${region}`),
    startUs: regionStart(region),
    endUs: regionEnd(region),
    policy: kept ? "keep" : "free",
    approval: kept ? { id: entityId("approval", `app_${txNum}_${region}`), txId: txId(txNum), createdAtRev: revision(1) } : null,
  };
}

function qDocEntityRev(qDoc: JsonObj, id: number): number {
  for (const [k, ent] of unboxMap(qDoc.entities, unboxInt, (v) => v as JsonObj)) if (k === id) return unboxInt(ent.rev);
  for (const [k, reg] of unboxMap(qDoc.regions, unboxInt, (v) => v as JsonObj)) if (k === id) return unboxInt(reg.rev);
  return 0;
}

function parseChallenges(raw: unknown): OfferChallenge[] {
  return unboxSet(raw, (c) => {
    const cv = c as JsonObj;
    const kind = unboxTag(cv.kind) === "ReopenKeep" ? "reopen_keep" : "override_clamp";
    return { kind, entityId: `e${unboxInt(cv.targetId)}` };
  });
}

async function replayKernelTrace(file: string, states: readonly JsonObj[]): Promise<void> {
  const initRoot = entityId("segment", "e0");
  const audio = { audioHash: `itf_${file}`, sampleRateHz: 48_000, sampleCount: sampleIndex(DURATION_US), durationUs: us(DURATION_US) };
  const session = createKernelSession({ audio, rootSegmentId: initRoot });
  let prevNextRev = Number(session.getState().nextRevision);

  for (const frame of states) {
    const [stepTag, stepVal, qDoc, prevQDoc] = [
      unboxTag(frame.lastStep),
      unboxVal(frame.lastStep),
      frame.doc as JsonObj,
      frame.prevDoc as JsonObj,
    ];

    if (stepTag === "StepInit") {
      // Initialized at StepInit
    } else if (stepTag === "StepUserTx") {
      const tid = unboxInt(stepVal.txId);
      session.commitCustomUserDelta({
        label: String(stepVal.label),
        delta: { ops: (stepVal.ops as unknown[]).map((o) => translateOp(o, tid, false)) },
        prereqIds: unboxSet(stepVal.prereqIds, (x) => `e${unboxInt(x)}`),
        createdIds: unboxSet(stepVal.createdIds, (x) => `e${unboxInt(x)}`),
      });
    } else if (stepTag === "StepPublishOffers") {
      const curState = session.getState();
      const drafts: Array<OfferDraft & { readStamp: ReadStamp }> = (stepVal.offers as JsonObj[]).map((qo) => {
        const numId = unboxInt(qo.id);
        const altGroup = unboxInt(qo.altGroup);
        const entities = Object.fromEntries(
          unboxMap(qo.readRevs, unboxInt, unboxInt).map(([id, qRev]) => {
            const tsId = `e${id}`;
            const curTsRev = getEntityRevision(curState, tsId);
            const matchedAtPublish = qDocEntityRev(prevQDoc, id) === qRev;
            return [tsId, matchedAtPublish ? curTsRev : revision(curTsRev === 0 ? 999_999 : 0)];
          }),
        );
        const rReg = unboxInt(qo.readRegion);
        const rangeStamp = rReg > 0 ? buildRangeReadStamp(curState, rangeUs(regionStart(rReg), regionEnd(rReg)), ["beats"]) : undefined;
        const readStamp: ReadStamp = {
          layers: {},
          entities,
          ...(rangeStamp?.ranges !== undefined ? { ranges: rangeStamp.ranges } : {}),
        };
        return {
          id: entityId("offer", `e${numId}`),
          scope: { kind: "span", range: rangeUs(0, DURATION_US) },
          dependsOn: (qo.dependsOn as unknown[]).map((d) => entityId("offer", `e${unboxInt(d)}`)),
          conflictsWith: unboxSet(qo.conflictsWith, (c) => entityId("offer", `e${unboxInt(c)}`)),
          supersedes: unboxSet(qo.supersedes, (s) => entityId("offer", `e${unboxInt(s)}`)),
          ...(altGroup > 0 ? { alternativeGroup: String(altGroup) } : {}),
          delta: { ops: (qo.ops as unknown[]).map((o) => translateOp(o, 1, true)) },
          challenges: parseChallenges(qo.challenges),
          readStamp,
        };
      });
      session.publishOffers(drafts);
    } else if (stepTag === "StepAcceptOffers") {
      const targetIds = (stepVal.targetOfferIds as unknown[]).map((x) => entityId("offer", `e${unboxInt(x)}`));
      session.acceptOffers(targetIds, parseChallenges(stepVal.auths) as ChallengeAuthorization[]);
    } else if (stepTag === "StepRejectOffers") {
      const offerIds = (stepVal.offerIds as unknown[]).map((x) => entityId("offer", `e${unboxInt(x)}`));
      session.rejectOffers(offerIds);
    } else if (stepTag === "StepUndo") {
      const r = session.undo();
      assert.equal(r.changed, true);
      assert.equal(r.txId, txId(unboxInt(stepVal.targetTxId)));
    } else if (stepTag === "StepRedo") {
      const r = session.redo();
      assert.equal(r.changed, true);
      assert.equal(r.txId, txId(unboxInt(stepVal.targetTxId)));
    } else if (stepTag === "StepRetract") {
      session.retract(txId(unboxInt(stepVal.targetTxId)));
    } else if (stepTag === "StepUnretract") {
      session.unretract(txId(unboxInt(stepVal.targetTxId)));
    }

    const st = session.getState();
    assert.ok(Number(st.nextRevision) >= prevNextRev, "Expected monotonic nextRevision");
    prevNextRev = Number(st.nextRevision);

    const qRevs = qDoc.revs as JsonObj;
    assert.equal(st.layerRevisions.segmentation, unboxInt(qRevs.segmentationRev));
    assert.equal(st.layerRevisions.pulse, unboxInt(qRevs.pulseRev));
    assert.equal(st.layerRevisions.offers, unboxInt(qRevs.offersRev));

    assert.deepEqual(
      Array.from(st.beats.values())
        .map((b) => {
          const { region, token } = decodeBeatCoord(b.atUs);
          return [b.id, region, token, b.provenance.kind === "offer", b.intent ?? null];
        })
        .sort(),
      unboxMap(qDoc.entities, (k) => `e${unboxInt(k)}`, (v) => v as JsonObj)
        .map(([id, e]) => [id, unboxInt(e.region), unboxInt(e.token), Boolean(e.fromOffer), mapIntent(unboxTag(e.intent))])
        .sort(),
    );

    assert.deepEqual(
      Array.from(st.spans.values())
        .map((sp) => [sp.id, sp.policy === "keep" && Boolean(sp.approval)])
        .sort(),
      unboxMap(qDoc.regions, (k) => `e${unboxInt(k)}`, (v) => v as JsonObj)
        .map(([id, r]) => [id, Boolean(r.kept)])
        .sort(),
    );

    assert.deepEqual(Array.from(st.retractedTxIds).sort((a, b) => a - b), unboxSet(frame.retractedTxIds, unboxInt).sort((a, b) => a - b));
    assert.deepEqual(Array.from(st.orphanedTxIds).sort((a, b) => a - b), unboxSet(frame.orphanedTxIds, unboxInt).sort((a, b) => a - b));
    assert.deepEqual([...st.undoStack], (frame.undoStack as unknown[]).map(unboxInt));
    assert.deepEqual([...st.redoStack], (frame.redoStack as unknown[]).map(unboxInt));

    for (const [oid, qo] of unboxMap(frame.offers, (k) => entityId("offer", `e${unboxInt(k)}`), (v) => v as JsonObj)) {
      const tsOffer = st.offers.get(oid);
      assert.ok(tsOffer !== undefined, `Missing offer ${oid}`);
      assert.equal(tsOffer.status, mapOfferStatus(unboxTag(qo.status)));
      assert.deepEqual([...tsOffer.conflictsWith].sort(), unboxSet(qo.conflictsWith, (c) => entityId("offer", `e${unboxInt(c)}`)).sort());
      assert.deepEqual(tsOffer.dependsOn, (qo.dependsOn as unknown[]).map((d) => entityId("offer", `e${unboxInt(d)}`)));
    }
  }

  const serialized = JSON.parse(JSON.stringify(session.getJournal()));
  const hydrated = foldKernelJournal(audio, serialized, { rootSegmentId: initRoot });
  const finalState = session.getState();
  assert.deepEqual(hydrated.layerRevisions, finalState.layerRevisions);
  assert.deepEqual(Array.from(hydrated.beats.entries()), Array.from(finalState.beats.entries()));
  assert.deepEqual(Array.from(hydrated.spans.entries()), Array.from(finalState.spans.entries()));
  assert.deepEqual(Array.from(hydrated.offers.entries()), Array.from(finalState.offers.entries()));
  assert.deepEqual(Array.from(hydrated.retractedTxIds), Array.from(finalState.retractedTxIds));
  assert.deepEqual(Array.from(hydrated.orphanedTxIds), Array.from(finalState.orphanedTxIds));
  assert.deepEqual(hydrated.undoStack, finalState.undoStack);
  assert.deepEqual(hydrated.redoStack, finalState.redoStack);
}

async function replaySchedulerTrace(file: string, states: readonly JsonObj[]): Promise<void> {
  const audio = { audioHash: `itf_${file}`, sampleRateHz: 48_000, sampleCount: sampleIndex(DURATION_US), durationUs: us(DURATION_US) };
  const gates = new Map<DagNodeId, () => void>();
  const gate = <T>(n: DagNodeId, val: T) => () =>
    new Promise<T>((r) => {
      gates.set(n, () => r(val));
    });

  const session = createKernelSession({
    audio,
    specialists: {
      evidence: gate("evidence", { audioHash: audio.audioHash, durationUs: us(DURATION_US), frameCount: 1 }),
      landmarks: gate("landmarks", []),
      sounds: gate("sounds", []),
      segmentation: gate("segmentation", []),
      progression: gate("progression", []),
      propagation: gate("propagation", []),
    },
  });
  const flush = () => new Promise<void>((r) => setImmediate(r));
  let editSeq = 1;

  for (let i = 0; i < states.length; i++) {
    const frame = states[i]!;
    const qSched = frame.sched as JsonObj;
    const qStamp = frame.stamp as JsonObj;

    if (i > 0) {
      const prevFrame = states[i - 1]!;
      const prevSched = prevFrame.sched as JsonObj;
      const prevStamp = prevFrame.stamp as JsonObj;
      const prevGen = new Map(unboxMap(prevSched.laneGen, unboxTag, unboxInt));
      const curGen = new Map(unboxMap(qSched.laneGen, unboxTag, unboxInt));
      const curActive = new Set(unboxSet(qSched.activeLanes, unboxTag));
      const prevPubCount = unboxSet(prevSched.publishedRuns, (x) => x).length;
      const curPubCount = unboxSet(qSched.publishedRuns, (x) => x).length;

      if (Boolean(frame.disposedNow)) {
        session.dispose();
        await flush();
      } else if (unboxInt(qStamp.pulseRev) > unboxInt(prevStamp.pulseRev)) {
        session.placeCoarseBeat({ atUs: us(1_000 + editSeq++ * 100) });
      } else if (unboxInt(qStamp.segmentationRev) > unboxInt(prevStamp.segmentationRev)) {
        const base = 10_000 + editSeq++ * 200;
        session.keep({ kind: "span", startUs: us(base), endUs: us(base + 100) });
      } else if (unboxInt(qStamp.soundsRev) > unboxInt(prevStamp.soundsRev)) {
        const sid = entityId("sound", `es${editSeq++}`);
        session.commitCustomUserDelta({
          label: "editSounds",
          delta: {
            ops: [{ kind: "upsert_sound", id: sid, startUs: us(100), endUs: us(300 + editSeq), endKind: "observed", provenanceKind: "user", anchors: [{ role: "transient_attack", atUs: us(100) }] }],
          },
          createdIds: [sid],
        });
      } else if (unboxInt(qStamp.rejectionsRev) > unboxInt(prevStamp.rejectionsRev)) {
        const oid = entityId("offer", `eo${editSeq++}`);
        const bid = entityId("beat", `eb${editSeq++}`);
        session.publishOffers([
          { id: oid, scope: { kind: "song", range: rangeUs(0, DURATION_US) }, delta: { ops: [{ kind: "upsert_beat", id: bid, atUs: us(50_000 + editSeq * 10) }] }, readStamp: { layers: {}, entities: {} } },
        ]);
        session.rejectOffers([oid]);
      } else if (unboxInt(qSched.fencedDropCount) > unboxInt(prevSched.fencedDropCount)) {
        assert.equal(session.scheduler.tryFenceCompletion("heavy_recompute", "global", 0), false);
      } else {
        const bumpedLane = ALL_LANES.find(([qTag]) => (curGen.get(qTag) ?? 0) > (prevGen.get(qTag) ?? 0));
        if (bumpedLane !== undefined) {
          const [qLaneTag, tsLane] = bumpedLane;
          if (!curActive.has(qLaneTag) && curPubCount === prevPubCount) {
            session.scheduler.cancelLane(tsLane, "global");
            await flush();
          } else {
            const targetMap = new Map(unboxMap(qSched.laneTargets, unboxTag, (s) => unboxSet(s, (n) => mapNode(unboxTag(n)))));
            const laneTargets = targetMap.get(qLaneTag)!;
            const isDefault = [...laneTargets].sort().join(",") === DEFAULT_LANE_TARGETS[qLaneTag];
            void session.scheduler.schedule({
              lane: tsLane,
              scope: rangeUs(0, DURATION_US),
              scopeKey: "global",
              ...(!isDefault ? { targets: laneTargets } : {}),
            });
            await flush();
          }
        } else {
          const prevCache = new Map(unboxMap(prevSched.hasCache, (k) => mapNode(unboxTag(k)), Boolean));
          const curCache = new Map(unboxMap(qSched.hasCache, (k) => mapNode(unboxTag(k)), Boolean));
          const prevFlight = new Set(unboxSet(prevSched.inFlightNodes, (n) => mapNode(unboxTag(n))));
          const curFlight = new Set(unboxSet(qSched.inFlightNodes, (n) => mapNode(unboxTag(n))));
          const completed = ALL_DAG_NODES.find((n) => prevFlight.has(n) && (!curFlight.has(n) || (!prevCache.get(n) && curCache.get(n))));
          assert.ok(completed !== undefined, "Expected completed in-flight DAG node");
          gates.get(completed)?.();
          gates.delete(completed);
          await flush();
        }
      }
    }

    const st = session.getState();
    assert.equal(st.layerRevisions.sounds, unboxInt(qStamp.soundsRev));
    assert.equal(st.layerRevisions.segmentation, unboxInt(qStamp.segmentationRev));
    assert.equal(st.layerRevisions.pulse, unboxInt(qStamp.pulseRev));
    assert.equal(st.suppressedRejections.length, unboxInt(qStamp.rejectionsRev));
    assert.equal(session.scheduler.isDisposed, Boolean(qSched.disposed));

    const expFlight = new Set(unboxSet(qSched.inFlightNodes, (n) => mapNode(unboxTag(n))));
    for (const n of ALL_DAG_NODES) {
      assert.equal(session.scheduler.isNodeInFlight(n, n === "evidence" ? "default" : "global"), expFlight.has(n), `frame ${i} node ${n}`);
    }
    const hasCacheMap = new Map(unboxMap(qSched.hasCache, (k) => mapNode(unboxTag(k)), Boolean));
    const cachedStampMap = new Map(unboxMap(qSched.cachedStamp, (k) => mapNode(unboxTag(k)), (v) => v as JsonObj));
    assert.equal(session.scheduler.hasCachedNode("evidence"), !Boolean(qSched.disposed) && Boolean(hasCacheMap.get("evidence")));
    const soundsStamp = cachedStampMap.get("sounds")!;
    const qSoundsValid =
      !Boolean(qSched.disposed) &&
      Boolean(hasCacheMap.get("sounds")) &&
      unboxInt(soundsStamp.soundsRev) === st.layerRevisions.sounds &&
      unboxInt(soundsStamp.rejectionsRev) === st.suppressedRejections.length;
    assert.equal(session.scheduler.hasCachedNode("sounds", "global"), qSoundsValid);
    assert.equal(session.scheduler.droppedStaleCompletions, unboxInt(qSched.fencedDropCount));
  }
}

describe("Quint ITF Protocol Conformance Replay (kernel.qnt + scheduler.qnt)", () => {
  const tracesDir = path.resolve(import.meta.dirname, "traces");
  const traceFiles = fs.readdirSync(tracesDir).filter((f) => f.endsWith(".itf.json")).sort();
  assert.ok(traceFiles.length >= 10, "Expected >= 10 Quint ITF trace fixtures");

  for (const file of traceFiles) {
    it(`replays ${file} step-by-step against createKernelSession`, async () => {
      const traceJson = JSON.parse(fs.readFileSync(path.join(tracesDir, file), "utf8")) as { states: JsonObj[] };
      if ("lastStep" in traceJson.states[0]!) {
        await replayKernelTrace(file, traceJson.states);
      } else {
        await replaySchedulerTrace(file, traceJson.states);
      }
    });
  }
});

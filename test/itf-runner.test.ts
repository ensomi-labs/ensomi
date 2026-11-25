import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  type ChallengeAuthorization, type DagNodeId, type DeltaOp, type OfferChallenge, type Origin,
  type SegmentKinematics, type SegmentRegime, type SignalLane, type SoundFacet, type VerdictKind,
  createKernelSession, entityId, rangeUs, revision, sampleIndex, txId, us,
} from "../src/index.ts";

type JsonObj = Record<string, unknown>;
const unboxInt = (v: unknown): number => (typeof v === "number" ? v : Number((v as JsonObj)["#bigint"]));
const unboxTag = (v: unknown): string => (v as { tag: string }).tag;
const unboxVal = (v: unknown): JsonObj => (v as { value: JsonObj }).value;
const unboxSet = <T>(v: unknown, f: (x: unknown) => T): T[] => ((v as { "#set": unknown[] })["#set"]).map(f);
const unboxMap = <K, V>(v: unknown, fk: (x: unknown) => K, fv: (x: unknown) => V): Array<[K, V]> =>
  ((v as { "#map": Array<[unknown, unknown]> })["#map"]).map(([k, val]) => [fk(k), fv(val)]);

const mapOrigin = (t: string): Origin => ({ Import: "import", Model: "model", Rule: "rule", User: "user" } as const)[t] ?? "user";
const mapVerdict = (t: string): VerdictKind | undefined =>
  t === "Placed" ? "placed" : t === "Adjusted" ? "adjusted" : t === "Confirmed" ? "confirmed" : undefined;
const mapFacet = (t: string): SoundFacet =>
  t === "Anchor" ? "anchor" : t === "Voice" ? "voice" : t === "SpanFacet" ? "span" : "occurrence";
const mapRegime = (t: string): SegmentRegime => (t === "FreeRegime" ? "free" : t === "BreakRegime" ? "break" : "auto");
const mapKinematics = (t: string): SegmentKinematics =>
  t === "Steady" ? "steady" : t === "Ramp" ? "ramp" : t === "Rubato" ? "rubato" : "unknown";
const mapLane = (t: string): SignalLane =>
  t === "SongOpen" ? "song_open" : t === "MicroAssist" ? "micro_assist" : "heavy_recompute";
const mapNode = (t: string): DagNodeId =>
  ({ Evidence: "evidence", Landmarks: "landmarks", SoundsNode: "sounds", SegmentationNode: "segmentation", Progression: "progression", Propagation: "propagation" } as const)[t]!;

function translateOp(qop: unknown, txNum: number): DeltaOp[] {
  const [tag, p] = [unboxTag(qop), unboxVal(qop)];
  if (tag === "OpUpsertBeat") {
    const [vk, bSid] = [mapVerdict(unboxTag(p.verdict)), unboxInt(p.boundSoundId)];
    return [{ kind: "upsert_beat", id: entityId("beat", `e${unboxInt(p.id)}`), atUs: us(unboxInt(p.atUs)), origin: mapOrigin(unboxTag(p.origin)), ...(vk ? { verdictKind: vk } : {}), ...(bSid > 0 ? { boundTo: { soundId: entityId("sound", `e${bSid}`), anchorRole: "transient_attack", anchorAtUs: us(unboxInt(p.atUs)) } } : {}) }];
  }
  if (tag === "OpRemoveBeat") return [{ kind: "remove_beat", id: entityId("beat", `e${unboxInt(p.id)}`) }];
  if (tag === "OpBeatToUnbeat") return [
    { kind: "remove_beat", id: entityId("beat", `e${unboxInt(p.beatId)}`) },
    { kind: "upsert_unbeat", id: entityId("unbeat", `e${unboxInt(p.unbeatId)}`), atUs: us(unboxInt(p.atUs)), origin: "user", verdictKind: mapVerdict(unboxTag(p.verdict)) ?? "confirmed", replacesBeatId: entityId("beat", `e${unboxInt(p.beatId)}`) },
  ];
  if (tag === "OpUpsertUnbeat") {
    const [vk, rep] = [mapVerdict(unboxTag(p.verdict)), unboxInt(p.replacesBeatId)];
    return [{ kind: "upsert_unbeat", id: entityId("unbeat", `e${unboxInt(p.id)}`), atUs: us(unboxInt(p.atUs)), origin: mapOrigin(unboxTag(p.origin)), ...(vk ? { verdictKind: vk } : {}), ...(rep > 0 ? { replacesBeatId: entityId("beat", `e${rep}`) } : {}) }];
  }
  if (tag === "OpUpsertSound") {
    const [sUs, facets] = [us(unboxInt(p.startUs)), unboxSet(p.verifiedFacets, (x) => mapFacet(unboxTag(x)))];
    return [{ kind: "upsert_sound", id: entityId("sound", `e${unboxInt(p.id)}`), startUs: sUs, endUs: us(unboxInt(p.endUs)), endKind: p.endEstimated === true ? "estimated" : "observed", origin: mapOrigin(unboxTag(p.origin)), anchors: [{ role: "transient_attack", atUs: sUs }], ...(facets.includes("anchor") ? { confirmFacet: "anchor" } : {}) }];
  }
  if (tag === "OpRemoveSound") return [{ kind: "remove_sound", id: entityId("sound", `e${unboxInt(p.id)}`) }];
  if (tag === "OpPlaceBoundary") {
    const vk = mapVerdict(unboxTag(p.verdict));
    return [{ kind: "place_boundary", id: entityId("boundary", `e${unboxInt(p.id)}`), atUs: us(unboxInt(p.atUs)), origin: mapOrigin(unboxTag(p.origin)), ...(vk ? { verdictKind: vk } : {}), leftSegmentId: entityId("segment", `e${unboxInt(p.leftSegId)}`), rightSegmentId: entityId("segment", `e${unboxInt(p.rightSegId)}`) }];
  }
  if (tag === "OpMoveBoundary") {
    const vk = mapVerdict(unboxTag(p.verdict));
    return [{ kind: "move_boundary", id: entityId("boundary", `e${unboxInt(p.id)}`), atUs: us(unboxInt(p.atUs)), ...(vk ? { verdictKind: vk } : {}) }];
  }
  if (tag === "OpConfirm" || tag === "OpClearVerdict") {
    const tk = ({ TBeat: "beat", TUnbeat: "unbeat", TBoundary: "boundary", TSound: "sound" } as const)[unboxTag(p.targetKind)]!;
    return [{ kind: "set_verdict", targetKind: tk, id: `e${unboxInt(p.id)}`, verdictKind: tag === "OpConfirm" ? "confirmed" : null, ...(tk === "sound" ? { facet: mapFacet(unboxTag(p.facet)) } : {}) }];
  }
  if (tag === "OpSetSegmentKeep") {
    return [{ kind: "update_segment", id: entityId("segment", `e${unboxInt(p.id)}`), regime: mapRegime(unboxTag(p.regime)), kinematics: mapKinematics(unboxTag(p.kinematics)), approval: p.approved === true ? { id: entityId("approval", `app_${txNum}`), txId: txId(txNum), createdAtRev: revision(1) } : null }];
  }
  return [{ kind: "upsert_span", id: entityId("span", `e${unboxInt(p.id)}`), startUs: us(unboxInt(p.startUs)), endUs: us(unboxInt(p.endUs)), policy: unboxTag(p.policy) === "KeepPolicy" ? "keep" : "free", approval: p.approved === true ? { id: entityId("approval", `app_${txNum}`), txId: txId(txNum), createdAtRev: revision(1) } : null }];
}

describe("Quint ITF Trace Conformance Replay", () => {
  const tracesDir = path.resolve(import.meta.dirname, "traces");
  const traceFiles = fs.readdirSync(tracesDir).filter((f) => f.endsWith(".itf.json")).sort();
  assert.ok(traceFiles.length >= 8, "Expected >= 8 Quint ITF trace fixtures");

  for (const file of traceFiles) {
    it(`replays ${file} with step-by-step kernel & scheduler parity`, async () => {
      const traceJson = JSON.parse(fs.readFileSync(path.join(tracesDir, file), "utf8")) as { states: JsonObj[] };
      const gates = new Map<DagNodeId, () => void>();
      const gate = <T>(n: DagNodeId, val: T) => () => new Promise<T>((r) => { gates.set(n, () => r(val)); });
      const session = createKernelSession({
        specialists: {
          evidence: gate("evidence", { audioHash: "h", durationUs: us(1000), frameCount: 1 }),
          landmarks: gate("landmarks", []), sounds: gate("sounds", []),
          segmentation: gate("segmentation", []), progression: gate("progression", []), propagation: gate("propagation", []),
        },
      });
      const flush = () => new Promise<void>((r) => setImmediate(r));
      const parseChallenges = (raw: unknown): OfferChallenge[] =>
        unboxSet(raw, (c) => {
          const cv = c as JsonObj;
          return { kind: unboxTag(cv.kind) === "ConfirmReplacement" ? "confirm_replacement" : "clear_verdict", entityId: `e${unboxInt(cv.entityId)}`, facet: mapFacet(unboxTag(cv.facet)) };
        });

      for (const frame of traceJson.states) {
        const [stepTag, stepVal, qDoc] = [unboxTag(frame.lastStep), unboxVal(frame.lastStep), frame.doc as JsonObj];
        const dur = unboxInt(qDoc.durationUs);

        if (stepTag === "StepInit" || stepTag === "StepBindAudio") {
          gates.clear();
          const rootNum = stepTag === "StepInit" ? unboxInt(qDoc.rootSegId) : unboxInt(stepVal.rootSegId);
          session.bindAudio({ audioHash: `epoch_${unboxInt(qDoc.audioEpoch)}`, sampleRateHz: 48_000, sampleCount: sampleIndex(dur), durationUs: us(dur) }, { rootSegmentId: entityId("segment", `e${rootNum}`) });
        } else if (stepTag === "StepUserTx") {
          session.commitCustomUserDelta({
            label: String(stepVal.label),
            delta: { ops: (stepVal.ops as unknown[]).flatMap((o) => translateOp(o, unboxInt(stepVal.txId))) },
            prereqIds: unboxSet(stepVal.prereqIds, (x) => `e${unboxInt(x)}`),
            createdIds: unboxSet(stepVal.createdIds, (x) => `e${unboxInt(x)}`),
          });
        } else if (stepTag === "StepPublishOffers") {
          session.publishOffers((stepVal.offers as JsonObj[]).map((qo) => ({
            id: entityId("offer", `e${unboxInt(qo.id)}`), batchId: String(unboxInt(qo.batchId)), alternativeGroup: String(unboxInt(qo.alternativeGroup)),
            delta: { ops: (qo.ops as unknown[]).flatMap((o) => translateOp(o, 1)) }, challenges: parseChallenges(qo.challenges),
            readStamp: { audioEpoch: unboxInt(qo.readAudioEpoch), layers: {}, entities: Object.fromEntries(unboxMap(qo.readRevisions, (k) => `e${unboxInt(k)}`, (v) => revision(unboxInt(v)))) },
          })));
        } else if (stepTag === "StepAcceptOffer") {
          session.acceptOffer(entityId("offer", `e${unboxInt(stepVal.offerId)}`), parseChallenges(stepVal.authorizations) as ChallengeAuthorization[]);
        } else if (stepTag === "StepRejectOffer") {
          session.rejectOffer(entityId("offer", `e${unboxInt(stepVal.offerId)}`));
        } else if (stepTag === "StepRetract") {
          session.retract(txId(unboxInt(stepVal.targetTxId)));
        } else if (stepTag === "StepSchedEnqueue") {
          void session.scheduler.schedule({ lane: mapLane(unboxTag(stepVal.lane)), scope: rangeUs(0, dur), scopeKey: "global", withReadTracking: (fn) => session.withReadTracking(fn), getConstraints: () => session.views.constraintsView() });
          await flush();
        } else if (stepTag === "StepSchedCancel") {
          session.scheduler.cancelLane(mapLane(unboxTag(stepVal.lane)), "global"); await flush();
        } else if (stepTag === "StepSchedCompleteNode") {
          const n = mapNode(unboxTag(stepVal.node)); gates.get(n)?.(); gates.delete(n); await flush();
        } else if (stepTag === "StepSchedStaleComplete") {
          assert.equal(session.scheduler.tryFenceCompletion(mapLane(unboxTag(stepVal.lane)), "global", unboxInt(stepVal.epoch), unboxInt(stepVal.gen)), false);
        }

        const st = session.getState();
        const lr = st.layerRevisions;
        assert.ok(lr.audio <= lr.evidence && lr.evidence <= lr.sounds && lr.sounds <= lr.segmentation && lr.segmentation <= lr.pulse && lr.pulse <= lr.views);
        assert.equal(st.audioEpoch, unboxInt(qDoc.audioEpoch));
        assert.deepEqual(Array.from(st.beats.values()).map((b) => [b.id, b.atUs, b.verdict?.kind ?? null]).sort(), unboxMap(qDoc.beats, (k) => `e${unboxInt(k)}`, (v) => v as JsonObj).map(([id, b]) => [id, unboxInt(b.atUs), mapVerdict(unboxTag(b.verdict)) ?? null]).sort());
        assert.deepEqual(Array.from(st.unbeats.values()).map((u) => [u.id, u.atUs, u.replaces?.beatId ?? null]).sort(), unboxMap(qDoc.unbeats, (k) => `e${unboxInt(k)}`, (v) => v as JsonObj).map(([id, u]) => [id, unboxInt(u.atUs), unboxInt(u.replacesBeatId) > 0 ? `e${unboxInt(u.replacesBeatId)}` : null]).sort());
        assert.deepEqual(
          Array.from(st.sounds.values()).map((s) => [s.id, s.startUs, s.endUs, s.endKind, Object.keys(s.verdicts ?? {}).sort().join(",")]).sort(),
          unboxMap(qDoc.sounds, (k) => `e${unboxInt(k)}`, (v) => v as JsonObj).map(([id, s]) => [id, unboxInt(s.startUs), unboxInt(s.endUs), s.endEstimated === true ? "estimated" : "observed", unboxSet(s.verifiedFacets, (x) => mapFacet(unboxTag(x))).sort().join(",")]).sort(),
        );
        assert.deepEqual(session.views.segmentsView().map((g) => [g.id, g.startUs, g.endUs, Boolean(g.approval)]), unboxMap(qDoc.segments, (k) => `e${unboxInt(k)}`, (v) => v as JsonObj).map(([id, g]) => [id, unboxInt(g.startUs), unboxInt(g.endUs), Boolean(g.approved)] as const).sort((a, b) => a[1] - b[1]));
        assert.deepEqual(Array.from(st.retractedTxIds).sort((a, b) => a - b), unboxSet(frame.retractedTxIds, unboxInt).sort((a, b) => a - b));
        assert.deepEqual(Array.from(st.orphanedTxIds).sort((a, b) => a - b), unboxSet(frame.orphanedTxIds, unboxInt).sort((a, b) => a - b));
        for (const [oid, qo] of unboxMap(frame.offers, (k) => entityId("offer", `e${unboxInt(k)}`), (v) => v as JsonObj)) {
          assert.equal(st.offers.get(oid)?.status, ({ OfferPending: "pending", OfferAccepted: "accepted", OfferSuperseded: "superseded", OfferRejected: "rejected" } as const)[unboxTag(qo.status)]);
        }
        const qSched = frame.sched as JsonObj;
        const expFlight = new Set(unboxSet(qSched.inFlightNodes, (n) => mapNode(unboxTag(n))));
        for (const n of ["evidence", "landmarks", "sounds", "segmentation", "progression", "propagation"] as const) {
          assert.equal(session.scheduler.isNodeInFlight(n, n === "evidence" ? "default" : "global"), expFlight.has(n));
        }
        assert.equal(session.scheduler.droppedStaleCompletions, unboxInt(qSched.fencedDropCount));
      }
    });
  }
});

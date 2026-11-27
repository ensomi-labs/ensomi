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
  type OfferScopeKind,
  type OfferStatus,
  type ProvenanceKind,
  type SegmentKinematics,
  type SegmentRegime,
  type SignalLane,
  type SoundFacet,
  createKernelSession,
  entityId,
  foldKernelJournal,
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

const mapProvKind = (t: string): ProvenanceKind =>
  t === "PImport" ? "import" : t === "PRule" ? "rule" : "user";

const mapIntent = (t: string): ConstraintIntent | null =>
  t === "ClampIntent" ? "clamp" : t === "ObserveIntent" ? "observe" : null;

const mapFacet = (t: string): SoundFacet =>
  t === "Anchor" ? "anchor" : t === "Voice" ? "voice" : t === "SpanFacet" ? "span" : "occurrence";

const mapRegime = (t: string): SegmentRegime =>
  t === "FreeRegime" ? "free" : t === "BreakRegime" ? "break" : "auto";

const mapKinematics = (t: string): SegmentKinematics =>
  t === "Steady" ? "steady" : t === "Ramp" ? "ramp" : t === "Rubato" ? "rubato" : "unknown";

const mapScopeKind = (t: string): OfferScopeKind =>
  t === "ScopeSegment" ? "segment" : t === "ScopeSpan" ? "span" : "song";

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

const mapOfferStatus = (t: string): OfferStatus =>
  ({
    OfferPending: "pending",
    OfferAccepted: "accepted",
    OfferSuperseded: "superseded",
    OfferRejected: "rejected",
    OfferInvalidated: "invalidated",
  } as const)[t]!;

function translateOp(qop: unknown, txNum: number, isOffer: boolean): DeltaOp[] {
  const [tag, p] = [unboxTag(qop), unboxVal(qop)];
  if (tag === "OpUpsertBeat") {
    const setIntent = Boolean(p.setIntent);
    const intent = mapIntent(unboxTag(p.intent));
    const bSid = unboxInt(p.boundSoundId);
    return [
      {
        kind: "upsert_beat",
        id: entityId("beat", `e${unboxInt(p.id)}`),
        atUs: us(unboxInt(p.atUs)),
        ...(!isOffer ? { provenanceKind: mapProvKind(unboxTag(p.provKind)) } : {}),
        ...(setIntent ? { intent } : {}),
        ...(bSid > 0
          ? { boundTo: { soundId: entityId("sound", `e${bSid}`), anchorRole: "transient_attack", anchorAtUs: us(unboxInt(p.atUs)) } }
          : {}),
      },
    ];
  }
  if (tag === "OpRemoveBeat") return [{ kind: "remove_beat", id: entityId("beat", `e${unboxInt(p.id)}`) }];
  if (tag === "OpBeatToUnbeat") {
    return [
      { kind: "remove_beat", id: entityId("beat", `e${unboxInt(p.beatId)}`) },
      {
        kind: "upsert_unbeat",
        id: entityId("unbeat", `e${unboxInt(p.unbeatId)}`),
        atUs: us(unboxInt(p.atUs)),
        ...(!isOffer ? { provenanceKind: "user" } : {}),
        intent: mapIntent(unboxTag(p.intent)),
        replacesBeatId: entityId("beat", `e${unboxInt(p.beatId)}`),
      },
    ];
  }
  if (tag === "OpUpsertUnbeat") {
    const setIntent = Boolean(p.setIntent);
    const rep = unboxInt(p.replacesBeatId);
    return [
      {
        kind: "upsert_unbeat",
        id: entityId("unbeat", `e${unboxInt(p.id)}`),
        atUs: us(unboxInt(p.atUs)),
        ...(!isOffer ? { provenanceKind: mapProvKind(unboxTag(p.provKind)) } : {}),
        ...(setIntent ? { intent: mapIntent(unboxTag(p.intent)) } : {}),
        ...(rep > 0 ? { replacesBeatId: entityId("beat", `e${rep}`) } : {}),
      },
    ];
  }
  if (tag === "OpUpsertSound") {
    const sUs = us(unboxInt(p.startUs));
    const clamped = unboxSet(p.clampedFacets, (x) => mapFacet(unboxTag(x)));
    const observed = unboxSet(p.observedFacets, (x) => mapFacet(unboxTag(x)));
    const facetIntents: Partial<Record<SoundFacet, ConstraintIntent | null>> = {};
    for (const f of clamped) facetIntents[f] = "clamp";
    for (const f of observed) facetIntents[f] = "observe";
    return [
      {
        kind: "upsert_sound",
        id: entityId("sound", `e${unboxInt(p.id)}`),
        startUs: sUs,
        endUs: us(unboxInt(p.endUs)),
        endKind: p.endEstimated === true ? "estimated" : "observed",
        ...(!isOffer ? { provenanceKind: mapProvKind(unboxTag(p.provKind)) } : {}),
        anchors: [{ role: "transient_attack", atUs: sUs }],
        ...(Object.keys(facetIntents).length > 0 ? { facetIntents } : {}),
      },
    ];
  }
  if (tag === "OpRemoveSound") return [{ kind: "remove_sound", id: entityId("sound", `e${unboxInt(p.id)}`) }];
  if (tag === "OpPlaceBoundary") {
    const intent = mapIntent(unboxTag(p.intent));
    return [
      {
        kind: "place_boundary",
        id: entityId("boundary", `e${unboxInt(p.id)}`),
        atUs: us(unboxInt(p.atUs)),
        ...(!isOffer ? { provenanceKind: mapProvKind(unboxTag(p.provKind)) } : {}),
        ...(intent !== null ? { intent } : {}),
        leftSegmentId: entityId("segment", `e${unboxInt(p.leftSegId)}`),
        rightSegmentId: entityId("segment", `e${unboxInt(p.rightSegId)}`),
      },
    ];
  }
  if (tag === "OpMoveBoundary") {
    const setIntent = Boolean(p.setIntent);
    return [
      {
        kind: "move_boundary",
        id: entityId("boundary", `e${unboxInt(p.id)}`),
        atUs: us(unboxInt(p.atUs)),
        ...(!isOffer ? { provenanceKind: mapProvKind(unboxTag(p.provKind)) } : {}),
        ...(setIntent ? { intent: mapIntent(unboxTag(p.intent)) } : {}),
      },
    ];
  }
  if (tag === "OpRemoveBoundary") {
    return [
      {
        kind: "remove_boundary",
        id: entityId("boundary", `e${unboxInt(p.id)}`),
        mergedSegmentId: entityId("segment", `e${unboxInt(p.mergedSegId)}`),
      },
    ];
  }
  if (tag === "OpSetIntent") {
    const tk = ({ TBeat: "beat", TUnbeat: "unbeat", TBoundary: "boundary", TSound: "sound" } as const)[unboxTag(p.targetKind)]!;
    return [
      {
        kind: "set_intent",
        targetKind: tk,
        id: `e${unboxInt(p.id)}`,
        intent: mapIntent(unboxTag(p.intent)),
        ...(tk === "sound" ? { facet: mapFacet(unboxTag(p.facet)) } : {}),
      },
    ];
  }
  if (tag === "OpSetSegmentKeep") {
    return [
      {
        kind: "update_segment",
        id: entityId("segment", `e${unboxInt(p.id)}`),
        regime: mapRegime(unboxTag(p.regime)),
        kinematics: mapKinematics(unboxTag(p.kinematics)),
        approval: p.approved === true ? { id: entityId("approval", `app_${txNum}`), txId: txId(txNum), createdAtRev: revision(1) } : null,
      },
    ];
  }
  return [
    {
      kind: "upsert_span",
      id: entityId("span", `e${unboxInt(p.id)}`),
      startUs: us(unboxInt(p.startUs)),
      endUs: us(unboxInt(p.endUs)),
      policy: unboxTag(p.policy) === "KeepPolicy" ? "keep" : "free",
      approval: p.approved === true ? { id: entityId("approval", `app_${txNum}`), txId: txId(txNum), createdAtRev: revision(1) } : null,
    },
  ];
}

describe("Quint ITF v2 Trace Conformance Replay", () => {
  const tracesDir = path.resolve(import.meta.dirname, "traces");
  const traceFiles = fs.readdirSync(tracesDir).filter((f) => f.endsWith(".itf.json")).sort();
  assert.ok(traceFiles.length >= 8, "Expected >= 8 Quint ITF trace fixtures");

  for (const file of traceFiles) {
    it(`replays ${file} with step-by-step kernel, Offer-DAG, retract/unretract, decoupled revision & scheduler parity`, async () => {
      const traceJson = JSON.parse(fs.readFileSync(path.join(tracesDir, file), "utf8")) as { states: JsonObj[] };
      const initDoc = traceJson.states[0]!.doc as JsonObj;
      const initDur = unboxInt(initDoc.durationUs);
      const initRoot = entityId("segment", `e${unboxInt(initDoc.rootSegId)}`);
      const audio = { audioHash: `itf_${file}`, sampleRateHz: 48_000, sampleCount: sampleIndex(initDur), durationUs: us(initDur) };

      const gates = new Map<DagNodeId, () => void>();
      const gate = <T>(n: DagNodeId, val: T) => () =>
        new Promise<T>((r) => {
          gates.set(n, () => r(val));
        });

      const session = createKernelSession({
        audio,
        rootSegmentId: initRoot,
        specialists: {
          evidence: gate("evidence", { audioHash: audio.audioHash, durationUs: us(initDur), frameCount: 1 }),
          landmarks: gate("landmarks", []),
          sounds: gate("sounds", []),
          segmentation: gate("segmentation", []),
          progression: gate("progression", []),
          propagation: gate("propagation", []),
        },
      });
      const flush = () => new Promise<void>((r) => setImmediate(r));
      const parseChallenges = (raw: unknown): OfferChallenge[] =>
        unboxSet(raw, (c) => {
          const cv = c as JsonObj;
          const kTag = unboxTag(cv.kind);
          const kind =
            kTag === "OverrideSoundFacet"
              ? "override_sound_facet"
              : kTag === "ReopenKeep"
                ? "reopen_keep"
                : "override_clamp";
          return {
            kind,
            entityId: `e${unboxInt(cv.entityId)}`,
            ...(kind === "override_sound_facet" ? { facet: mapFacet(unboxTag(cv.facet)) } : {}),
          };
        });

      for (const frame of traceJson.states) {
        const [stepTag, stepVal, qDoc] = [unboxTag(frame.lastStep), unboxVal(frame.lastStep), frame.doc as JsonObj];
        const dur = unboxInt(qDoc.durationUs);

        if (stepTag === "StepInit") {
          // Session already initialized on StepInit
        } else if (stepTag === "StepUserTx") {
          session.commitCustomUserDelta({
            label: String(stepVal.label),
            delta: { ops: (stepVal.ops as unknown[]).flatMap((o) => translateOp(o, unboxInt(stepVal.txId), false)) },
            prereqIds: unboxSet(stepVal.prereqIds, (x) => `e${unboxInt(x)}`),
            createdIds: unboxSet(stepVal.createdIds, (x) => `e${unboxInt(x)}`),
          });
        } else if (stepTag === "StepPublishOffers") {
          session.publishOffers(
            (stepVal.offers as JsonObj[]).map((qo) => {
              const altGroup = unboxInt(qo.alternativeGroup);
              return {
                id: entityId("offer", `e${unboxInt(qo.id)}`),
                batchId: String(unboxInt(qo.batchId)),
                scope: { kind: mapScopeKind(unboxTag(qo.scopeKind)), range: rangeUs(0, dur) },
                dependsOn: (qo.dependsOn as unknown[]).map((d) => entityId("offer", `e${unboxInt(d)}`)),
                conflictsWith: unboxSet(qo.conflictsWith, (c) => entityId("offer", `e${unboxInt(c)}`)),
                supersedes: unboxSet(qo.supersedes, (s) => entityId("offer", `e${unboxInt(s)}`)),
                ...(altGroup > 0 ? { alternativeGroup: String(altGroup) } : {}),
                delta: { ops: (qo.ops as unknown[]).flatMap((o) => translateOp(o, 1, true)) },
                challenges: parseChallenges(qo.challenges),
                readStamp: {
                  layers: {},
                  entities: Object.fromEntries(unboxMap(qo.readRevisions, (k) => `e${unboxInt(k)}`, (v) => revision(unboxInt(v)))),
                },
              };
            }),
          );
        } else if (stepTag === "StepAcceptOffer") {
          session.acceptOffer(entityId("offer", `e${unboxInt(stepVal.offerId)}`), parseChallenges(stepVal.authorizations) as ChallengeAuthorization[]);
        } else if (stepTag === "StepRejectOffer") {
          session.rejectOffer(entityId("offer", `e${unboxInt(stepVal.offerId)}`));
        } else if (stepTag === "StepRetract") {
          session.retract(txId(unboxInt(stepVal.targetTxId)));
        } else if (stepTag === "StepUnretract") {
          session.unretract(txId(unboxInt(stepVal.targetTxId)));
        } else if (stepTag === "StepSchedEnqueue") {
          void session.scheduler.schedule({ lane: mapLane(unboxTag(stepVal.lane)), scope: rangeUs(0, dur), scopeKey: "global" });
          await flush();
        } else if (stepTag === "StepSchedCancel") {
          session.scheduler.cancelLane(mapLane(unboxTag(stepVal.lane)), "global");
          await flush();
        } else if (stepTag === "StepSchedCompleteNode") {
          const n = mapNode(unboxTag(stepVal.node));
          gates.get(n)?.();
          gates.delete(n);
          await flush();
        } else if (stepTag === "StepSchedStaleComplete") {
          assert.equal(session.scheduler.tryFenceCompletion(mapLane(unboxTag(stepVal.lane)), "global", unboxInt(stepVal.gen)), false);
        } else if (stepTag === "StepSchedDispose") {
          session.dispose();
          await flush();
        }

        const st = session.getState();
        const qRevs = qDoc.revs as JsonObj;
        assert.equal(st.layerRevisions.sounds, unboxInt(qRevs.soundsRev));
        assert.equal(st.layerRevisions.segmentation, unboxInt(qRevs.segmentationRev));
        assert.equal(st.layerRevisions.pulse, unboxInt(qRevs.pulseRev));
        assert.equal(st.layerRevisions.offers, unboxInt(qRevs.offersRev));

        assert.deepEqual(
          Array.from(st.beats.values()).map((b) => [b.id, b.atUs, b.provenance.kind, b.intent ?? null, b.boundTo?.soundId ?? null]).sort(),
          unboxMap(qDoc.beats, (k) => `e${unboxInt(k)}`, (v) => v as JsonObj)
            .map(([id, b]) => {
              const pk = unboxTag((b.prov as JsonObj).kind);
              const provKind = pk === "POffer" ? "offer" : mapProvKind(pk);
              const bSid = unboxInt(b.boundSoundId);
              return [id, unboxInt(b.atUs), provKind, mapIntent(unboxTag(b.intent)), bSid > 0 ? `e${bSid}` : null];
            })
            .sort(),
        );

        assert.deepEqual(
          Array.from(st.unbeats.values()).map((u) => [u.id, u.atUs, u.intent ?? null, u.replaces?.beatId ?? null]).sort(),
          unboxMap(qDoc.unbeats, (k) => `e${unboxInt(k)}`, (v) => v as JsonObj)
            .map(([id, u]) => [id, unboxInt(u.atUs), mapIntent(unboxTag(u.intent)), unboxInt(u.replacesBeatId) > 0 ? `e${unboxInt(u.replacesBeatId)}` : null])
            .sort(),
        );

        assert.deepEqual(
          Array.from(st.sounds.values())
            .map((s) => {
              const facets = Object.entries(s.intents ?? {})
                .map(([f, val]) => `${f}:${val}`)
                .sort()
                .join(",");
              return [s.id, s.startUs, s.endUs, s.endKind, facets];
            })
            .sort(),
          unboxMap(qDoc.sounds, (k) => `e${unboxInt(k)}`, (v) => v as JsonObj)
            .map(([id, s]) => {
              const clamped = unboxSet(s.clampedFacets, (x) => `${mapFacet(unboxTag(x))}:clamp`);
              const observed = unboxSet(s.observedFacets, (x) => `${mapFacet(unboxTag(x))}:observe`);
              return [id, unboxInt(s.startUs), unboxInt(s.endUs), s.endEstimated === true ? "estimated" : "observed", [...clamped, ...observed].sort().join(",")];
            })
            .sort(),
        );

        assert.deepEqual(
          st.segments.map((g) => [g.id, g.startUs, g.endUs, Boolean(g.approval)]),
          unboxMap(qDoc.segments, (k) => `e${unboxInt(k)}`, (v) => v as JsonObj)
            .map(([id, g]) => [id, unboxInt(g.startUs), unboxInt(g.endUs), Boolean(g.approved)] as const)
            .sort((a, b) => a[1] - b[1]),
        );

        assert.deepEqual(
          Array.from(st.spans.values()).map((p) => [p.id, p.startUs, p.endUs, p.policy, Boolean(p.approval)]).sort(),
          unboxMap(qDoc.spans, (k) => `e${unboxInt(k)}`, (v) => v as JsonObj)
            .map(([id, p]) => [id, unboxInt(p.startUs), unboxInt(p.endUs), unboxTag(p.policy) === "KeepPolicy" ? "keep" : "free", Boolean(p.approved)])
            .sort(),
        );

        assert.deepEqual(Array.from(st.retractedTxIds).sort((a, b) => a - b), unboxSet(frame.retractedTxIds, unboxInt).sort((a, b) => a - b));
        assert.deepEqual(Array.from(st.orphanedTxIds).sort((a, b) => a - b), unboxSet(frame.orphanedTxIds, unboxInt).sort((a, b) => a - b));

        for (const [oid, qo] of unboxMap(frame.offers, (k) => entityId("offer", `e${unboxInt(k)}`), (v) => v as JsonObj)) {
          const tsOffer = st.offers.get(oid);
          assert.ok(tsOffer !== undefined, `Missing offer ${oid}`);
          assert.equal(tsOffer.status, mapOfferStatus(unboxTag(qo.status)));
          assert.deepEqual(
            [...tsOffer.conflictsWith].sort(),
            unboxSet(qo.conflictsWith, (c) => entityId("offer", `e${unboxInt(c)}`)).sort(),
          );
          assert.deepEqual(
            tsOffer.dependsOn,
            (qo.dependsOn as unknown[]).map((d) => entityId("offer", `e${unboxInt(d)}`)),
          );
        }

        const qSched = frame.sched as JsonObj;
        assert.equal(session.scheduler.isDisposed, Boolean(qSched.disposed));
        const expFlight = new Set(unboxSet(qSched.inFlightNodes, (n) => mapNode(unboxTag(n))));
        for (const n of ["evidence", "landmarks", "sounds", "segmentation", "progression", "propagation"] as const) {
          assert.equal(session.scheduler.isNodeInFlight(n, n === "evidence" ? "default" : "global"), expFlight.has(n));
        }
        const hasCacheMap = new Map(unboxMap(qSched.hasCache, (k) => mapNode(unboxTag(k)), Boolean));
        assert.equal(session.scheduler.hasCachedNode("evidence"), !Boolean(qSched.disposed) && Boolean(hasCacheMap.get("evidence")));
        assert.equal(session.scheduler.droppedStaleCompletions, unboxInt(qSched.fencedDropCount));
      }

      // Verify full JSON round-trip hydration parity via foldKernelJournal
      const serialized = JSON.parse(JSON.stringify(session.getJournal()));
      const hydrated = foldKernelJournal(audio, serialized, { rootSegmentId: initRoot });
      const finalState = session.getState();
      assert.deepEqual(hydrated.layerRevisions, finalState.layerRevisions);
      assert.deepEqual(Array.from(hydrated.beats.entries()), Array.from(finalState.beats.entries()));
      assert.deepEqual(hydrated.segments, finalState.segments);
      assert.deepEqual(Array.from(hydrated.offers.entries()), Array.from(finalState.offers.entries()));
      assert.deepEqual(Array.from(hydrated.retractedTxIds), Array.from(finalState.retractedTxIds));
      assert.deepEqual(Array.from(hydrated.orphanedTxIds), Array.from(finalState.orphanedTxIds));
    });
  }
});

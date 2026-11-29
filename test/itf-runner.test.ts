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
  type OfferGroupDraft,
  type OfferScopeKind,
  type OfferStatus,
  type ProposalDraft,
  type ProvenanceKind,
  type ReadStamp,
  type SegmentKinematics,
  type SegmentRegime,
  type SignalLane,
  type SnapRole,
  type SoundFacet,
  buildRangeReadStamp,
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
    const eUs = us(unboxInt(p.endUs));
    const rawAnchors = p.anchors !== undefined ? unboxSet(p.anchors, unboxInt).sort((a, b) => a - b) : [unboxInt(p.startUs)];
    const anchors = rawAnchors.map((at) => ({
      role: (at === eUs && at > sUs && rawAnchors.length > 1 ? "release" : "transient_attack") as SnapRole,
      atUs: us(at),
    }));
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
        endUs: eUs,
        endKind: p.endEstimated === true ? "estimated" : "observed",
        ...(!isOffer ? { provenanceKind: mapProvKind(unboxTag(p.provKind)) } : {}),
        anchors,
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

describe("Quint ITF v2 Stage-1 Trace Conformance Replay", () => {
  const tracesDir = path.resolve(import.meta.dirname, "traces");
  const traceFiles = fs.readdirSync(tracesDir).filter((f) => f.endsWith(".itf.json")).sort();
  assert.ok(traceFiles.length >= 10, "Expected >= 10 Quint ITF trace fixtures");

  for (const file of traceFiles) {
    it(`replays ${file} with step-by-step kernel, 3-layer Proposals/Groups, batch offers, 4-bar snap, retract/unretract, & tempo-free scheduler parity`, async () => {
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
          const curState = session.getState();
          const offerDraftById = new Map<number, OfferDraft & { readStamp: ReadStamp }>();
          for (const qo of stepVal.offers as JsonObj[]) {
            const numId = unboxInt(qo.id);
            const altGroup = unboxInt(qo.alternativeGroup);
            const entities = Object.fromEntries(unboxMap(qo.readRevisions, (k) => `e${unboxInt(k)}`, (v) => revision(unboxInt(v))));
            const rbr = qo.readBeatRange as JsonObj | undefined;
            let readStamp: ReadStamp;
            if (rbr !== undefined && Boolean(rbr.active)) {
              const rangeStamp = buildRangeReadStamp(curState, rangeUs(unboxInt(rbr.startUs), unboxInt(rbr.endUs)), ["beats"]);
              readStamp = { layers: {}, entities, ...(rangeStamp.ranges !== undefined ? { ranges: rangeStamp.ranges } : {}) };
            } else {
              readStamp = { layers: {}, entities };
            }
            offerDraftById.set(numId, {
              id: entityId("offer", `e${numId}`),
              scope: { kind: mapScopeKind(unboxTag(qo.scopeKind)), range: rangeUs(0, dur) },
              dependsOn: (qo.dependsOn as unknown[]).map((d) => entityId("offer", `e${unboxInt(d)}`)),
              conflictsWith: unboxSet(qo.conflictsWith, (c) => entityId("offer", `e${unboxInt(c)}`)),
              supersedes: unboxSet(qo.supersedes, (s) => entityId("offer", `e${unboxInt(s)}`)),
              ...(altGroup > 0 ? { alternativeGroup: String(altGroup) } : {}),
              delta: { ops: (qo.ops as unknown[]).flatMap((o) => translateOp(o, 1, true)) },
              challenges: parseChallenges(qo.challenges),
              readStamp,
            });
          }

          const rawProposals = (stepVal.proposals as JsonObj[] | undefined) ?? [];
          if (rawProposals.length === 0) {
            session.publishOffers(Array.from(offerDraftById.values()));
          } else {
            const claimed = new Set<number>();
            const proposalDrafts: ProposalDraft[] = rawProposals.map((qp) => {
              const pAlt = unboxInt(qp.alternativeGroup);
              const directNums = (qp.offerIds as unknown[]).map(unboxInt);
              for (const n of directNums) claimed.add(n);
              const groups: OfferGroupDraft[] = (qp.groups as JsonObj[]).map((qg) => {
                const gAlt = unboxInt(qg.alternativeGroup);
                const gNums = (qg.offerIds as unknown[]).map(unboxInt);
                for (const n of gNums) claimed.add(n);
                return {
                  id: entityId("offer_group", `e${unboxInt(qg.id)}`),
                  ...(gAlt > 0 ? { alternativeGroup: String(gAlt) } : {}),
                  offers: gNums.map((n) => offerDraftById.get(n)!),
                };
              });
              const supProps = unboxSet(qp.supersedesProposals, (sp) => entityId("offer_proposal", `e${unboxInt(sp)}`));
              return {
                id: entityId("offer_proposal", `e${unboxInt(qp.id)}`),
                scope: { kind: mapScopeKind(unboxTag(qp.scopeKind)), range: rangeUs(0, dur) },
                ...(pAlt > 0 ? { alternativeGroup: String(pAlt) } : {}),
                ...(supProps.length > 0 ? { supersedesProposals: supProps } : {}),
                offers: directNums.map((n) => offerDraftById.get(n)!),
                groups,
              };
            });
            const unclaimed = Array.from(offerDraftById.entries()).filter(([k]) => !claimed.has(k)).map(([, v]) => v);
            assert.equal(unclaimed.length, 0, "Expected all published offers in proposal step to belong to proposals");
            session.publishProposals(proposalDrafts);
          }
        } else if (stepTag === "StepAcceptOffers") {
          const targetIds = (stepVal.targetOfferIds as unknown[]).map((x) => entityId("offer", `e${unboxInt(x)}`));
          session.acceptOffers(targetIds, parseChallenges(stepVal.authorizations) as ChallengeAuthorization[]);
        } else if (stepTag === "StepRejectOffers") {
          const offerIds = (stepVal.offerIds as unknown[]).map((x) => entityId("offer", `e${unboxInt(x)}`));
          session.rejectOffers(offerIds);
        } else if (stepTag === "StepRetract") {
          session.retract(txId(unboxInt(stepVal.targetTxId)));
        } else if (stepTag === "StepUnretract") {
          session.unretract(txId(unboxInt(stepVal.targetTxId)));
        } else if (stepTag === "StepSchedEnqueue") {
          void session.scheduler.schedule({ lane: mapLane(unboxTag(stepVal.lane)), scope: rangeUs(0, dur), scopeKey: "global" });
          await flush();
        } else if (stepTag === "StepSchedEnqueueTargeted") {
          const targets = unboxSet(stepVal.targets, (n) => mapNode(unboxTag(n)));
          void session.scheduler.schedule({ lane: mapLane(unboxTag(stepVal.lane)), scope: rangeUs(0, dur), scopeKey: "global", targets });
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
              const anchorPts = Array.from(new Set(s.anchors.map((a) => a.atUs))).sort((a, b) => a - b).join(",");
              return [s.id, s.startUs, s.endUs, s.endKind, anchorPts, facets];
            })
            .sort(),
          unboxMap(qDoc.sounds, (k) => `e${unboxInt(k)}`, (v) => v as JsonObj)
            .map(([id, s]) => {
              const clamped = unboxSet(s.clampedFacets, (x) => `${mapFacet(unboxTag(x))}:clamp`);
              const observed = unboxSet(s.observedFacets, (x) => `${mapFacet(unboxTag(x))}:observe`);
              const anchorPts = unboxSet(s.anchors, unboxInt).sort((a, b) => a - b).join(",");
              return [id, unboxInt(s.startUs), unboxInt(s.endUs), s.endEstimated === true ? "estimated" : "observed", anchorPts, [...clamped, ...observed].sort().join(",")];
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

        const qProposals = unboxMap(frame.proposals, (k) => entityId("offer_proposal", `e${unboxInt(k)}`), (v) => v as JsonObj);
        assert.equal(st.offerProposals.size, qProposals.length);
        for (const [pid] of qProposals) {
          assert.ok(st.offerProposals.has(pid), `Missing proposal ${pid}`);
          assert.ok(session.proposalStates().has(pid), `Missing evaluated proposal state ${pid}`);
        }

        const qSched = frame.sched as JsonObj;
        assert.equal(session.scheduler.isDisposed, Boolean(qSched.disposed));
        const expFlight = new Set(unboxSet(qSched.inFlightNodes, (n) => mapNode(unboxTag(n))));
        for (const n of ["evidence", "landmarks", "sounds", "segmentation", "progression", "propagation"] as const) {
          assert.equal(session.scheduler.isNodeInFlight(n, n === "evidence" ? "default" : "global"), expFlight.has(n));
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

      // Verify full JSON round-trip hydration parity via foldKernelJournal
      const serialized = JSON.parse(JSON.stringify(session.getJournal()));
      const hydrated = foldKernelJournal(audio, serialized, { rootSegmentId: initRoot });
      const finalState = session.getState();
      assert.deepEqual(hydrated.layerRevisions, finalState.layerRevisions);
      assert.deepEqual(Array.from(hydrated.beats.entries()), Array.from(finalState.beats.entries()));
      assert.deepEqual(hydrated.segments, finalState.segments);
      assert.deepEqual(Array.from(hydrated.offers.entries()), Array.from(finalState.offers.entries()));
      assert.deepEqual(Array.from(hydrated.offerProposals.entries()), Array.from(finalState.offerProposals.entries()));
      assert.deepEqual(Array.from(hydrated.retractedTxIds), Array.from(finalState.retractedTxIds));
      assert.deepEqual(Array.from(hydrated.orphanedTxIds), Array.from(finalState.orphanedTxIds));
    });
  }
});

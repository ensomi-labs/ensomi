module kernel {
  import scheduler.* from "./scheduler"

  type ProvKind = PImport | PRule | PUser | POffer
  type OfferScopeKind = ScopeSong | ScopeSegment | ScopeSpan
  type IntentState = NoIntent | ObserveIntent | ClampIntent
  type SoundFacet = Occurrence | Anchor | Voice | SpanFacet
  type SegRegime = Auto | FreeRegime | BreakRegime
  type SegKinematics = Steady | Ramp | Rubato | UnknownKin
  type SpanPolicy = KeepPolicy | FreePolicy
  type ChallengeKind = OverrideClamp | OverrideSoundFacet | ReopenKeep
  type OfferStatus = OfferPending | OfferAccepted | OfferSuperseded | OfferRejected | OfferInvalidated
  type OfferLiveKind =
    | LiveReady
    | LiveRequiresChallenge
    | LiveBlockedByKeep
    | LiveBlockedByClamp
    | LiveBlockedByDep
    | LiveStale
    | LiveSuppressed
    | LiveInvalid
    | LiveResolved
  type TargetKind = TBeat | TUnbeat | TBoundary | TSound

  type QProv = {
    kind: ProvKind,
    offerId: int,
    scope: OfferScopeKind,
  }

  type QBeat = {
    id: int,
    atUs: int,
    prov: QProv,
    intent: IntentState,
    boundSoundId: int,
    rev: int,
  }

  type QUnbeat = {
    id: int,
    atUs: int,
    prov: QProv,
    intent: IntentState,
    replacesBeatId: int,
    rev: int,
  }

  type QSound = {
    id: int,
    startUs: int,
    endUs: int,
    endEstimated: bool,
    prov: QProv,
    clampedFacets: Set[SoundFacet],
    observedFacets: Set[SoundFacet],
    rev: int,
  }

  type QBoundary = {
    id: int,
    atUs: int,
    prov: QProv,
    intent: IntentState,
    rev: int,
  }

  type QSegment = {
    id: int,
    startUs: int,
    endUs: int,
    regime: SegRegime,
    kinematics: SegKinematics,
    approved: bool,
    rev: int,
  }

  type QSpan = {
    id: int,
    startUs: int,
    endUs: int,
    policy: SpanPolicy,
    approved: bool,
    rev: int,
  }

  type QChallenge = {
    kind: ChallengeKind,
    entityId: int,
    facet: SoundFacet,
  }

  type QOp =
    | OpUpsertBeat({ id: int, atUs: int, provKind: ProvKind, setIntent: bool, intent: IntentState, boundSoundId: int })
    | OpRemoveBeat({ id: int })
    | OpBeatToUnbeat({ beatId: int, unbeatId: int, atUs: int, intent: IntentState })
    | OpUpsertUnbeat({ id: int, atUs: int, provKind: ProvKind, setIntent: bool, intent: IntentState, replacesBeatId: int })
    | OpUpsertSound({ id: int, startUs: int, endUs: int, endEstimated: bool, provKind: ProvKind, clampedFacets: Set[SoundFacet], observedFacets: Set[SoundFacet] })
    | OpRemoveSound({ id: int })
    | OpPlaceBoundary({ id: int, atUs: int, provKind: ProvKind, intent: IntentState, leftSegId: int, rightSegId: int })
    | OpMoveBoundary({ id: int, atUs: int, provKind: ProvKind, setIntent: bool, intent: IntentState })
    | OpRemoveBoundary({ id: int, mergedSegId: int })
    | OpSetIntent({ targetKind: TargetKind, id: int, intent: IntentState, facet: SoundFacet })
    | OpSetSegmentKeep({ id: int, approved: bool, regime: SegRegime, kinematics: SegKinematics })
    | OpUpsertSpan({ id: int, startUs: int, endUs: int, policy: SpanPolicy, approved: bool })

  type QOffer = {
    id: int,
    batchId: int,
    scopeKind: OfferScopeKind,
    dependsOn: List[int],
    conflictsWith: Set[int],
    supersedes: Set[int],
    alternativeGroup: int,
    ops: List[QOp],
    challenges: Set[QChallenge],
    readRevisions: int -> int,
    status: OfferStatus,
    resolvedByOfferId: int,
  }

  type QRejection = {
    offerId: int,
    ops: List[QOp],
    readRevisions: int -> int,
  }

  type QOfferStep = {
    offerId: int,
    scopeKind: OfferScopeKind,
    ops: List[QOp],
    challenges: Set[QChallenge],
  }

  type QTx = {
    txId: int,
    isOffer: bool,
    primaryOfferId: int,
    offerSteps: List[QOfferStep],
    ops: List[QOp],
    authorizations: Set[QChallenge],
    prereqIds: Set[int],
    createdIds: Set[int],
  }

  type QJournalEntry =
    | JTx(QTx)
    | JPublish(List[QOffer])
    | JReject(int)

  type LayerRevs = {
    soundsRev: int,
    segmentationRev: int,
    pulseRev: int,
    offersRev: int,
  }

  type DocSnapshot = {
    durationUs: int,
    rootSegId: int,
    beats: int -> QBeat,
    unbeats: int -> QUnbeat,
    sounds: int -> QSound,
    boundaries: int -> QBoundary,
    segments: int -> QSegment,
    spans: int -> QSpan,
    retiredIds: Set[int],
    revs: LayerRevs,
    nextRev: int,
  }

  type StepRecord =
    | StepInit
    | StepUserTx({ txId: int, label: str, ops: List[QOp], prereqIds: Set[int], createdIds: Set[int], dirtyLayers: Set[int] })
    | StepPublishOffers({ offers: List[QOffer] })
    | StepAcceptOffer({ txId: int, offerId: int, acceptedIds: List[int], authorizations: Set[QChallenge] })
    | StepRejectOffer({ offerId: int })
    | StepRetract({ targetTxId: int })
    | StepUnretract({ targetTxId: int })
    | StepSchedEnqueue({ lane: Lane })
    | StepSchedCancel({ lane: Lane })
    | StepSchedCompleteNode({ node: DagNode })
    | StepSchedStaleComplete({ lane: Lane, gen: int })
    | StepSchedDispose

  // Layer IDs: 1 = sounds, 2 = segmentation, 3 = pulse, 4 = offers
  pure def advanceLayers(r: LayerRevs, dirty: Set[int]): LayerRevs = {
    {
      soundsRev: if (dirty.contains(1)) r.soundsRev + 1 else r.soundsRev,
      segmentationRev: if (dirty.contains(2)) r.segmentationRev + 1 else r.segmentationRev,
      pulseRev: if (dirty.contains(3)) r.pulseRev + 1 else r.pulseRev,
      offersRev: if (dirty.contains(4)) r.offersRev + 1 else r.offersRev,
    }
  }

  pure def docStateStamp(doc: DocSnapshot): StateStamp = {
    {
      soundsRev: doc.revs.soundsRev,
      segmentationRev: doc.revs.segmentationRev,
      pulseRev: doc.revs.pulseRev,
    }
  }

  pure def removeKey(m: int -> a, k: int): int -> a = {
    m.keys().exclude(Set(k)).mapBy(x => m.get(x))
  }

  pure def intentRank(i: IntentState): int = {
    match i {
      | NoIntent => 0
      | ObserveIntent => 1
      | ClampIntent => 2
    }
  }

  pure def soundFacetIntent(s: QSound, f: SoundFacet): IntentState = {
    if (s.clampedFacets.contains(f)) ClampIntent
    else if (s.observedFacets.contains(f)) ObserveIntent
    else NoIntent
  }

  pure def activeIds(doc: DocSnapshot): Set[int] = {
    doc.beats.keys()
      .union(doc.unbeats.keys())
      .union(doc.sounds.keys())
      .union(doc.boundaries.keys())
      .union(doc.segments.keys())
      .union(doc.spans.keys())
  }

  pure def entityRev(doc: DocSnapshot, id: int): int = {
    if (doc.beats.keys().contains(id)) doc.beats.get(id).rev
    else if (doc.unbeats.keys().contains(id)) doc.unbeats.get(id).rev
    else if (doc.sounds.keys().contains(id)) doc.sounds.get(id).rev
    else if (doc.boundaries.keys().contains(id)) doc.boundaries.get(id).rev
    else if (doc.segments.keys().contains(id)) doc.segments.get(id).rev
    else if (doc.spans.keys().contains(id)) doc.spans.get(id).rev
    else 0
  }

  pure def readRevsMatch(doc: DocSnapshot, readRevs: int -> int): bool = {
    readRevs.keys().forall(id => entityRev(doc, id) == readRevs.get(id))
  }

  pure def isOfferSuppressed(doc: DocSnapshot, rejections: Set[QRejection], ops: List[QOp]): bool = {
    rejections.exists(r => r.ops == ops and readRevsMatch(doc, r.readRevisions))
  }

  pure def hasChallengeMatch(
    challenges: Set[QChallenge],
    auths: Set[QChallenge],
    kind: ChallengeKind,
    entityId: int,
    facet: SoundFacet,
    ignoreFacet: bool
  ): bool = {
    challenges.exists(c =>
      c.kind == kind
      and c.entityId == entityId
      and (ignoreFacet or c.facet == facet)
      and auths.exists(a =>
        a.kind == kind
        and a.entityId == entityId
        and (ignoreFacet or a.facet == facet)
      )
    )
  }

  pure def resolveProv(isUser: bool, reqKind: ProvKind, offerId: int, scope: OfferScopeKind): { ok: bool, prov: QProv } = {
    if (isUser) {
      val k = if (reqKind == POffer) PUser else reqKind
      { ok: true, prov: { kind: k, offerId: 0, scope: ScopeSong } }
    } else if (reqKind != POffer) {
      { ok: false, prov: { kind: POffer, offerId: offerId, scope: scope } }
    } else {
      { ok: true, prov: { kind: POffer, offerId: offerId, scope: scope } }
    }
  }

  pure def applySingleOp(
    state: { ok: bool, doc: DocSnapshot, dirty: Set[int] },
    op: QOp,
    isUser: bool,
    offerId: int,
    offerScope: OfferScopeKind
  ): { ok: bool, doc: DocSnapshot, dirty: Set[int] } = {
    if (not(state.ok)) {
      state
    } else {
      val d = state.doc
      match op {
        | OpUpsertBeat(p) => {
          val validPos = 0 <= p.atUs and p.atUs <= d.durationUs
          val validSound = p.boundSoundId == 0 or d.sounds.keys().contains(p.boundSoundId)
          val existed = d.beats.keys().contains(p.id)
          val idOk = if (existed) true else not(activeIds(d).contains(p.id)) and not(d.retiredIds.contains(p.id))
          val pv = resolveProv(isUser, p.provKind, offerId, offerScope)
          if (not(validPos and validSound and idOk and pv.ok)) {
            { ...state, ok: false }
          } else {
            val prevIntent = if (existed) d.beats.get(p.id).intent else NoIntent
            val nextIntent = if (p.setIntent) p.intent else prevIntent
            val updatedBeat: QBeat = {
              id: p.id,
              atUs: p.atUs,
              prov: pv.prov,
              intent: nextIntent,
              boundSoundId: p.boundSoundId,
              rev: d.nextRev,
            }
            val d1 = { ...d, beats: d.beats.put(p.id, updatedBeat), nextRev: d.nextRev + 1 }
            { ok: true, doc: d1, dirty: state.dirty.union(Set(3)) }
          }
        }
        | OpRemoveBeat(p) => {
          if (not(d.beats.keys().contains(p.id))) {
            { ...state, ok: false }
          } else {
            val d1 = { ...d, beats: removeKey(d.beats, p.id), retiredIds: d.retiredIds.union(Set(p.id)) }
            { ok: true, doc: d1, dirty: state.dirty.union(Set(3)) }
          }
        }
        | OpBeatToUnbeat(p) => {
          val existsBeat = d.beats.keys().contains(p.beatId)
          val freshUnbeat = not(activeIds(d).contains(p.unbeatId)) and not(d.retiredIds.contains(p.unbeatId)) and p.unbeatId != p.beatId
          val validPos = 0 <= p.atUs and p.atUs <= d.durationUs
          if (not(isUser and existsBeat and freshUnbeat and validPos)) {
            { ...state, ok: false }
          } else {
            val u: QUnbeat = {
              id: p.unbeatId,
              atUs: p.atUs,
              prov: { kind: PUser, offerId: 0, scope: ScopeSong },
              intent: p.intent,
              replacesBeatId: p.beatId,
              rev: d.nextRev,
            }
            val d1 = {
              ...d,
              beats: removeKey(d.beats, p.beatId),
              unbeats: d.unbeats.put(p.unbeatId, u),
              retiredIds: d.retiredIds.union(Set(p.beatId)),
              nextRev: d.nextRev + 1,
            }
            { ok: true, doc: d1, dirty: state.dirty.union(Set(3)) }
          }
        }
        | OpUpsertUnbeat(p) => {
          val validPos = 0 <= p.atUs and p.atUs <= d.durationUs
          val existed = d.unbeats.keys().contains(p.id)
          val idOk = if (existed) true else not(activeIds(d).contains(p.id)) and not(d.retiredIds.contains(p.id))
          val pv = resolveProv(isUser, p.provKind, offerId, offerScope)
          if (not(validPos and idOk and pv.ok)) {
            { ...state, ok: false }
          } else {
            val prevIntent = if (existed) d.unbeats.get(p.id).intent else NoIntent
            val prevReplaces = if (existed) d.unbeats.get(p.id).replacesBeatId else p.replacesBeatId
            val u: QUnbeat = {
              id: p.id,
              atUs: p.atUs,
              prov: pv.prov,
              intent: if (p.setIntent) p.intent else prevIntent,
              replacesBeatId: prevReplaces,
              rev: d.nextRev,
            }
            val d1 = { ...d, unbeats: d.unbeats.put(p.id, u), nextRev: d.nextRev + 1 }
            { ok: true, doc: d1, dirty: state.dirty.union(Set(3)) }
          }
        }
        | OpUpsertSound(p) => {
          val validRange = 0 <= p.startUs and p.startUs < p.endUs and p.endUs <= d.durationUs
          val existed = d.sounds.keys().contains(p.id)
          val idOk = if (existed) true else not(activeIds(d).contains(p.id)) and not(d.retiredIds.contains(p.id))
          val pv = resolveProv(isUser, p.provKind, offerId, offerScope)
          val disjointFacets = p.clampedFacets.intersect(p.observedFacets).size() == 0
          if (not(validRange and idOk and pv.ok and disjointFacets)) {
            { ...state, ok: false }
          } else {
            val prevClamped = if (existed) d.sounds.get(p.id).clampedFacets else Set()
            val prevObserved = if (existed) d.sounds.get(p.id).observedFacets else Set()
            val nextClamped = prevClamped.exclude(p.observedFacets).union(p.clampedFacets)
            val nextObserved = prevObserved.exclude(p.clampedFacets).union(p.observedFacets)
            val hasSpanIntent = nextClamped.contains(SpanFacet) or nextObserved.contains(SpanFacet)
            val s: QSound = {
              id: p.id,
              startUs: p.startUs,
              endUs: p.endUs,
              endEstimated: if (hasSpanIntent) false else p.endEstimated,
              prov: pv.prov,
              clampedFacets: nextClamped,
              observedFacets: nextObserved,
              rev: d.nextRev,
            }
            val d1 = { ...d, sounds: d.sounds.put(p.id, s), nextRev: d.nextRev + 1 }
            { ok: true, doc: d1, dirty: state.dirty.union(Set(1)) }
          }
        }
        | OpRemoveSound(p) => {
          if (not(d.sounds.keys().contains(p.id))) {
            { ...state, ok: false }
          } else {
            val d1 = { ...d, sounds: removeKey(d.sounds, p.id), retiredIds: d.retiredIds.union(Set(p.id)) }
            { ok: true, doc: d1, dirty: state.dirty.union(Set(1)) }
          }
        }
        | OpPlaceBoundary(p) => {
          val interior = 0 < p.atUs and p.atUs < d.durationUs
          val noDupCut = d.boundaries.keys().forall(bid => d.boundaries.get(bid).atUs != p.atUs)
          val idsFresh =
            Set(p.id, p.leftSegId, p.rightSegId).size() == 3
            and Set(p.id, p.leftSegId, p.rightSegId).forall(x =>
              not(activeIds(d).contains(x)) and not(d.retiredIds.contains(x))
            )
          val matchingSegs = d.segments.keys().filter(sid => {
            val seg = d.segments.get(sid)
            seg.startUs < p.atUs and p.atUs < seg.endUs
          })
          val pv = resolveProv(isUser, p.provKind, offerId, offerScope)
          if (not(interior and noDupCut and idsFresh and matchingSegs.size() == 1 and pv.ok)) {
            { ...state, ok: false }
          } else {
            val hostId = matchingSegs.fold(0, (_, x) => x)
            val host = d.segments.get(hostId)
            val preserveKeep = isUser and host.approved
            val bnd: QBoundary = {
              id: p.id,
              atUs: p.atUs,
              prov: pv.prov,
              intent: p.intent,
              rev: d.nextRev,
            }
            val leftSeg: QSegment = {
              id: p.leftSegId,
              startUs: host.startUs,
              endUs: p.atUs,
              regime: host.regime,
              kinematics: host.kinematics,
              approved: preserveKeep,
              rev: d.nextRev + 1,
            }
            val rightSeg: QSegment = {
              id: p.rightSegId,
              startUs: p.atUs,
              endUs: host.endUs,
              regime: host.regime,
              kinematics: host.kinematics,
              approved: preserveKeep,
              rev: d.nextRev + 2,
            }
            val nextSegs = removeKey(d.segments, hostId)
              .put(p.leftSegId, leftSeg)
              .put(p.rightSegId, rightSeg)
            val d1 = {
              ...d,
              boundaries: d.boundaries.put(p.id, bnd),
              segments: nextSegs,
              retiredIds: d.retiredIds.union(Set(hostId)),
              nextRev: d.nextRev + 3,
            }
            { ok: true, doc: d1, dirty: state.dirty.union(Set(2)) }
          }
        }
        | OpMoveBoundary(p) => {
          val pv = resolveProv(isUser, p.provKind, offerId, offerScope)
          if (not(d.boundaries.keys().contains(p.id) and pv.ok)) {
            { ...state, ok: false }
          } else {
            val bnd = d.boundaries.get(p.id)
            val leftIds = d.segments.keys().filter(sid => d.segments.get(sid).endUs == bnd.atUs)
            val rightIds = d.segments.keys().filter(sid => d.segments.get(sid).startUs == bnd.atUs)
            if (leftIds.size() != 1 or rightIds.size() != 1) {
              { ...state, ok: false }
            } else {
              val lId = leftIds.fold(0, (_, x) => x)
              val rId = rightIds.fold(0, (_, x) => x)
              val lSeg = d.segments.get(lId)
              val rSeg = d.segments.get(rId)
              val nextIntent = if (p.setIntent) p.intent else bnd.intent
              if (not(lSeg.startUs < p.atUs and p.atUs < rSeg.endUs)) {
                { ...state, ok: false }
              } else if (p.atUs == bnd.atUs and nextIntent == bnd.intent) {
                state
              } else {
                val nextSegs = d.segments
                  .put(lId, { ...lSeg, endUs: p.atUs, rev: d.nextRev + 1 })
                  .put(rId, { ...rSeg, startUs: p.atUs, rev: d.nextRev + 2 })
                val d1 = {
                  ...d,
                  boundaries: d.boundaries.put(p.id, { ...bnd, atUs: p.atUs, prov: pv.prov, intent: nextIntent, rev: d.nextRev }),
                  segments: nextSegs,
                  nextRev: d.nextRev + 3,
                }
                { ok: true, doc: d1, dirty: state.dirty.union(Set(2)) }
              }
            }
          }
        }
        | OpRemoveBoundary(p) => {
          val freshMerged = not(activeIds(d).contains(p.mergedSegId)) and not(d.retiredIds.contains(p.mergedSegId))
          if (not(d.boundaries.keys().contains(p.id) and freshMerged)) {
            { ...state, ok: false }
          } else {
            val bnd = d.boundaries.get(p.id)
            val leftIds = d.segments.keys().filter(sid => d.segments.get(sid).endUs == bnd.atUs)
            val rightIds = d.segments.keys().filter(sid => d.segments.get(sid).startUs == bnd.atUs)
            if (leftIds.size() != 1 or rightIds.size() != 1) {
              { ...state, ok: false }
            } else {
              val lId = leftIds.fold(0, (_, x) => x)
              val rId = rightIds.fold(0, (_, x) => x)
              val lSeg = d.segments.get(lId)
              val rSeg = d.segments.get(rId)
              val merged: QSegment = {
                id: p.mergedSegId,
                startUs: lSeg.startUs,
                endUs: rSeg.endUs,
                regime: if (lSeg.regime == rSeg.regime) lSeg.regime else Auto,
                kinematics: if (lSeg.kinematics == rSeg.kinematics) lSeg.kinematics else UnknownKin,
                approved: isUser and lSeg.approved and rSeg.approved,
                rev: d.nextRev,
              }
              val nextSegs = removeKey(removeKey(d.segments, lId), rId).put(p.mergedSegId, merged)
              val d1 = {
                ...d,
                boundaries: removeKey(d.boundaries, p.id),
                segments: nextSegs,
                retiredIds: d.retiredIds.union(Set(p.id, lId, rId)),
                nextRev: d.nextRev + 1,
              }
              { ok: true, doc: d1, dirty: state.dirty.union(Set(2)) }
            }
          }
        }
        | OpSetIntent(p) => {
          match p.targetKind {
            | TBeat =>
              if (not(d.beats.keys().contains(p.id))) { ...state, ok: false }
              else {
                val b = d.beats.get(p.id)
                val d1 = { ...d, beats: d.beats.put(p.id, { ...b, intent: p.intent, rev: d.nextRev }), nextRev: d.nextRev + 1 }
                { ok: true, doc: d1, dirty: state.dirty.union(Set(3)) }
              }
            | TUnbeat =>
              if (not(d.unbeats.keys().contains(p.id))) { ...state, ok: false }
              else {
                val u = d.unbeats.get(p.id)
                val d1 = { ...d, unbeats: d.unbeats.put(p.id, { ...u, intent: p.intent, rev: d.nextRev }), nextRev: d.nextRev + 1 }
                { ok: true, doc: d1, dirty: state.dirty.union(Set(3)) }
              }
            | TBoundary =>
              if (not(d.boundaries.keys().contains(p.id))) { ...state, ok: false }
              else {
                val bnd = d.boundaries.get(p.id)
                val d1 = { ...d, boundaries: d.boundaries.put(p.id, { ...bnd, intent: p.intent, rev: d.nextRev }), nextRev: d.nextRev + 1 }
                { ok: true, doc: d1, dirty: state.dirty.union(Set(2)) }
              }
            | TSound =>
              if (not(d.sounds.keys().contains(p.id))) { ...state, ok: false }
              else {
                val s = d.sounds.get(p.id)
                val nextClamped =
                  if (p.intent == ClampIntent) s.clampedFacets.union(Set(p.facet))
                  else s.clampedFacets.exclude(Set(p.facet))
                val nextObserved =
                  if (p.intent == ObserveIntent) s.observedFacets.union(Set(p.facet))
                  else s.observedFacets.exclude(Set(p.facet))
                val nextEst = if (p.intent != NoIntent and p.facet == SpanFacet) false else s.endEstimated
                val d1 = {
                  ...d,
                  sounds: d.sounds.put(p.id, {
                    ...s,
                    endEstimated: nextEst,
                    clampedFacets: nextClamped,
                    observedFacets: nextObserved,
                    rev: d.nextRev,
                  }),
                  nextRev: d.nextRev + 1,
                }
                { ok: true, doc: d1, dirty: state.dirty.union(Set(1)) }
              }
          }
        }
        | OpSetSegmentKeep(p) => {
          if (not(d.segments.keys().contains(p.id))) {
            { ...state, ok: false }
          } else {
            val seg = d.segments.get(p.id)
            val d1 = {
              ...d,
              segments: d.segments.put(p.id, {
                ...seg,
                approved: p.approved,
                regime: p.regime,
                kinematics: p.kinematics,
                rev: d.nextRev,
              }),
              nextRev: d.nextRev + 1,
            }
            { ok: true, doc: d1, dirty: state.dirty.union(Set(2)) }
          }
        }
        | OpUpsertSpan(p) => {
          val validRange = 0 <= p.startUs and p.startUs < p.endUs and p.endUs <= d.durationUs
          val idOk =
            if (d.spans.keys().contains(p.id)) true
            else not(activeIds(d).contains(p.id)) and not(d.retiredIds.contains(p.id))
          if (not(validRange and idOk)) {
            { ...state, ok: false }
          } else {
            val sp: QSpan = {
              id: p.id,
              startUs: p.startUs,
              endUs: p.endUs,
              policy: p.policy,
              approved: p.approved,
              rev: d.nextRev,
            }
            val d1 = { ...d, spans: d.spans.put(p.id, sp), nextRev: d.nextRev + 1 }
            { ok: true, doc: d1, dirty: state.dirty.union(Set(2)) }
          }
        }
      }
    }
  }

  pure def sameIntervalProjection(before: DocSnapshot, after: DocSnapshot, kStart: int, kEnd: int): bool = {
    val beforeBnds = before.boundaries.keys()
      .filter(id => kStart <= before.boundaries.get(id).atUs and before.boundaries.get(id).atUs <= kEnd)
      .mapBy(id => before.boundaries.get(id).atUs)
    val afterBnds = after.boundaries.keys()
      .filter(id => kStart <= after.boundaries.get(id).atUs and after.boundaries.get(id).atUs <= kEnd)
      .mapBy(id => after.boundaries.get(id).atUs)

    val beforeSegProj = before.segments.keys()
      .filter(id => before.segments.get(id).startUs < kEnd and kStart < before.segments.get(id).endUs)
      .mapBy(id => {
        val seg = before.segments.get(id)
        {
          s: if (seg.startUs > kStart) seg.startUs else kStart,
          e: if (seg.endUs < kEnd) seg.endUs else kEnd,
          r: seg.regime,
          k: seg.kinematics,
        }
      })
    val afterSegProj = after.segments.keys()
      .filter(id => after.segments.get(id).startUs < kEnd and kStart < after.segments.get(id).endUs)
      .mapBy(id => {
        val seg = after.segments.get(id)
        {
          s: if (seg.startUs > kStart) seg.startUs else kStart,
          e: if (seg.endUs < kEnd) seg.endUs else kEnd,
          r: seg.regime,
          k: seg.kinematics,
        }
      })

    val beforeBeats = before.beats.keys()
      .filter(id => kStart <= before.beats.get(id).atUs and before.beats.get(id).atUs <= kEnd)
      .mapBy(id => { atUs: before.beats.get(id).atUs, snd: before.beats.get(id).boundSoundId })
    val afterBeats = after.beats.keys()
      .filter(id => kStart <= after.beats.get(id).atUs and after.beats.get(id).atUs <= kEnd)
      .mapBy(id => { atUs: after.beats.get(id).atUs, snd: after.beats.get(id).boundSoundId })

    val beforeUnbeats = before.unbeats.keys()
      .filter(id => kStart <= before.unbeats.get(id).atUs and before.unbeats.get(id).atUs <= kEnd)
      .mapBy(id => before.unbeats.get(id).atUs)
    val afterUnbeats = after.unbeats.keys()
      .filter(id => kStart <= after.unbeats.get(id).atUs and after.unbeats.get(id).atUs <= kEnd)
      .mapBy(id => after.unbeats.get(id).atUs)

    val beforeSounds = before.sounds.keys()
      .filter(id => before.sounds.get(id).startUs <= kEnd and kStart <= before.sounds.get(id).endUs)
      .mapBy(id => { s: before.sounds.get(id).startUs, e: before.sounds.get(id).endUs })
    val afterSounds = after.sounds.keys()
      .filter(id => after.sounds.get(id).startUs <= kEnd and kStart <= after.sounds.get(id).endUs)
      .mapBy(id => { s: after.sounds.get(id).startUs, e: after.sounds.get(id).endUs })

    beforeBnds == afterBnds
    and beforeSegProj == afterSegProj
    and beforeBeats == afterBeats
    and beforeUnbeats == afterUnbeats
    and beforeSounds == afterSounds
  }

  pure def checkOfferAuthority(before: DocSnapshot, after: DocSnapshot): bool = {
    val allFacets = Set(Occurrence, Anchor, Voice, SpanFacet)
    val beatsAuth = after.beats.keys().forall(id => {
      val nb = after.beats.get(id)
      val existed = before.beats.keys().contains(id)
      val prevRank = if (existed) intentRank(before.beats.get(id).intent) else 0
      (not(existed) or before.beats.get(id).rev != nb.rev implies nb.prov.kind == POffer)
      and intentRank(nb.intent) <= prevRank
    })
    val unbeatsAuth = after.unbeats.keys().forall(id => {
      val nu = after.unbeats.get(id)
      val existed = before.unbeats.keys().contains(id)
      val prevRank = if (existed) intentRank(before.unbeats.get(id).intent) else 0
      (not(existed) or before.unbeats.get(id).rev != nu.rev implies nu.prov.kind == POffer)
      and intentRank(nu.intent) <= prevRank
    })
    val bndsAuth = after.boundaries.keys().forall(id => {
      val nb = after.boundaries.get(id)
      val existed = before.boundaries.keys().contains(id)
      val prevRank = if (existed) intentRank(before.boundaries.get(id).intent) else 0
      (not(existed) or before.boundaries.get(id).rev != nb.rev implies nb.prov.kind == POffer)
      and intentRank(nb.intent) <= prevRank
    })
    val soundsAuth = after.sounds.keys().forall(id => {
      val ns = after.sounds.get(id)
      val existed = before.sounds.keys().contains(id)
      (not(existed) or before.sounds.get(id).rev != ns.rev implies ns.prov.kind == POffer)
      and allFacets.forall(f => {
        val prevRank = if (existed) intentRank(soundFacetIntent(before.sounds.get(id), f)) else 0
        intentRank(soundFacetIntent(ns, f)) <= prevRank
      })
    })
    val segsAuth = after.segments.keys().forall(id =>
      after.segments.get(id).approved implies (before.segments.keys().contains(id) and before.segments.get(id).approved)
    )
    val spansAuth = after.spans.keys().forall(id =>
      after.spans.get(id).approved implies (before.spans.keys().contains(id) and before.spans.get(id).approved)
    )
    beatsAuth and unbeatsAuth and bndsAuth and soundsAuth and segsAuth and spansAuth
  }

  // Postcondition Law 1: Unchallenged Clamp & SoundFacet invariance on offer commits ("observe" soft cues may be refined!)
  pure def checkClampProtection(
    before: DocSnapshot,
    after: DocSnapshot,
    challenges: Set[QChallenge],
    auths: Set[QChallenge]
  ): bool = {
    val beatsOk = before.beats.keys().forall(id => {
      val b = before.beats.get(id)
      if (b.intent != ClampIntent) true
      else {
        val afterEx = after.beats.keys().contains(id)
        val soundIntact = b.boundSoundId == 0 or (before.sounds.keys().contains(b.boundSoundId) == after.sounds.keys().contains(b.boundSoundId))
        val unchanged =
          afterEx
          and after.beats.get(id).intent == ClampIntent
          and after.beats.get(id).atUs == b.atUs
          and after.beats.get(id).boundSoundId == b.boundSoundId
          and soundIntact
        unchanged or hasChallengeMatch(challenges, auths, OverrideClamp, id, Occurrence, true)
      }
    })
    val unbeatsOk = before.unbeats.keys().forall(id => {
      val u = before.unbeats.get(id)
      if (u.intent != ClampIntent) true
      else {
        val afterEx = after.unbeats.keys().contains(id)
        val unchanged = afterEx and after.unbeats.get(id).intent == ClampIntent and after.unbeats.get(id).atUs == u.atUs
        unchanged or hasChallengeMatch(challenges, auths, OverrideClamp, id, Occurrence, true)
      }
    })
    val boundsOk = before.boundaries.keys().forall(id => {
      val bnd = before.boundaries.get(id)
      if (bnd.intent != ClampIntent) true
      else {
        val afterEx = after.boundaries.keys().contains(id)
        val unchanged = afterEx and after.boundaries.get(id).intent == ClampIntent and after.boundaries.get(id).atUs == bnd.atUs
        unchanged or hasChallengeMatch(challenges, auths, OverrideClamp, id, Occurrence, true)
      }
    })
    val soundsOk = before.sounds.keys().forall(id => {
      val s = before.sounds.get(id)
      if (s.clampedFacets.size() == 0) true
      else if (not(after.sounds.keys().contains(id))) {
        s.clampedFacets.forall(f => hasChallengeMatch(challenges, auths, OverrideSoundFacet, id, f, false))
      } else {
        val a = after.sounds.get(id)
        s.clampedFacets.forall(f => {
          val sameProp =
            if (f == Anchor or f == Occurrence) a.startUs == s.startUs
            else if (f == SpanFacet) (a.endUs == s.endUs and a.endEstimated == s.endEstimated)
            else true
          (a.clampedFacets.contains(f) and sameProp)
          or hasChallengeMatch(challenges, auths, OverrideSoundFacet, id, f, false)
        })
      }
    })
    checkOfferAuthority(before, after) and beatsOk and unbeatsOk and boundsOk and soundsOk
  }

  // Postcondition Law 2: Keep musical-projection invariance on offer commits (unless ReopenKeep authorized)
  pure def checkKeepProjection(
    before: DocSnapshot,
    after: DocSnapshot,
    challenges: Set[QChallenge],
    auths: Set[QChallenge]
  ): bool = {
    val segsOk = before.segments.keys().forall(sid => {
      val seg = before.segments.get(sid)
      if (not(seg.approved)) true
      else {
        val intact =
          after.segments.keys().contains(sid)
          and after.segments.get(sid).approved
          and after.segments.get(sid).startUs == seg.startUs
          and after.segments.get(sid).endUs == seg.endUs
          and sameIntervalProjection(before, after, seg.startUs, seg.endUs)
        intact or hasChallengeMatch(challenges, auths, ReopenKeep, sid, Occurrence, true)
      }
    })
    val spansOk = before.spans.keys().forall(spId => {
      val sp = before.spans.get(spId)
      if (not(sp.approved and sp.policy == KeepPolicy)) true
      else {
        val intact =
          after.spans.keys().contains(spId)
          and after.spans.get(spId).approved
          and after.spans.get(spId).policy == KeepPolicy
          and after.spans.get(spId).startUs == sp.startUs
          and after.spans.get(spId).endUs == sp.endUs
          and sameIntervalProjection(before, after, sp.startUs, sp.endUs)
        intact or hasChallengeMatch(challenges, auths, ReopenKeep, spId, Occurrence, true)
      }
    })
    segsOk and spansOk
  }

  pure def applyReopenKeepStrip(
    before: DocSnapshot,
    candidate: DocSnapshot,
    challenges: Set[QChallenge],
    auths: Set[QChallenge],
    dirty: Set[int]
  ): { doc: DocSnapshot, dirty: Set[int] } = {
    val segFold = before.segments.keys().fold({ doc: candidate, dirty: dirty }, (acc, sid) => {
      val bseg = before.segments.get(sid)
      if (
        bseg.approved
        and hasChallengeMatch(challenges, auths, ReopenKeep, sid, Occurrence, true)
        and acc.doc.segments.keys().contains(sid)
        and acc.doc.segments.get(sid).approved
        and not(sameIntervalProjection(before, acc.doc, bseg.startUs, bseg.endUs))
      ) {
        val cur = acc.doc.segments.get(sid)
        {
          doc: {
            ...acc.doc,
            segments: acc.doc.segments.put(sid, { ...cur, approved: false, rev: acc.doc.nextRev }),
            nextRev: acc.doc.nextRev + 1,
          },
          dirty: acc.dirty.union(Set(2)),
        }
      } else acc
    })
    before.spans.keys().fold(segFold, (acc, spId) => {
      val bsp = before.spans.get(spId)
      if (
        bsp.approved
        and bsp.policy == KeepPolicy
        and hasChallengeMatch(challenges, auths, ReopenKeep, spId, Occurrence, true)
        and acc.doc.spans.keys().contains(spId)
        and acc.doc.spans.get(spId).approved
        and not(sameIntervalProjection(before, acc.doc, bsp.startUs, bsp.endUs))
      ) {
        val cur = acc.doc.spans.get(spId)
        {
          doc: {
            ...acc.doc,
            spans: acc.doc.spans.put(spId, { ...cur, policy: FreePolicy, approved: false, rev: acc.doc.nextRev }),
            nextRev: acc.doc.nextRev + 1,
          },
          dirty: acc.dirty.union(Set(2)),
        }
      } else acc
    })
  }

  pure def checkPartitionAndIdIntegrity(doc: DocSnapshot): bool = {
    val sets = List(
      doc.beats.keys(),
      doc.unbeats.keys(),
      doc.sounds.keys(),
      doc.boundaries.keys(),
      doc.segments.keys(),
      doc.spans.keys(),
      doc.retiredIds
    )
    val totalSum = sets.foldl(0, (acc, s) => acc + s.size())
    val unionAll = sets.foldl(Set(), (acc, s) => acc.union(s))
    val disjointIds = totalSum == unionAll.size()

    val coordsOk =
      doc.beats.keys().forall(id => 0 <= doc.beats.get(id).atUs and doc.beats.get(id).atUs <= doc.durationUs)
      and doc.unbeats.keys().forall(id => 0 <= doc.unbeats.get(id).atUs and doc.unbeats.get(id).atUs <= doc.durationUs)
      and doc.sounds.keys().forall(id => {
        val s = doc.sounds.get(id)
        0 <= s.startUs and s.startUs < s.endUs and s.endUs <= doc.durationUs
      })
      and doc.spans.keys().forall(id => {
        val sp = doc.spans.get(id)
        0 <= sp.startUs and sp.startUs < sp.endUs and sp.endUs <= doc.durationUs
      })

    val bndPoints = doc.boundaries.keys().fold(Set(), (acc, id) => acc.union(Set(doc.boundaries.get(id).atUs)))
    val bndsStrictInterior =
      bndPoints.size() == doc.boundaries.keys().size()
      and bndPoints.forall(t => 0 < t and t < doc.durationUs)

    val cutPoints = bndPoints.union(Set(0, doc.durationUs))
    val segCountOk = doc.segments.keys().size() == doc.boundaries.keys().size() + 1
    val segsValid = doc.segments.keys().forall(id => {
      val seg = doc.segments.get(id)
      0 <= seg.startUs and seg.startUs < seg.endUs and seg.endUs <= doc.durationUs
      and cutPoints.contains(seg.startUs)
      and cutPoints.contains(seg.endUs)
      and bndPoints.forall(t => not(seg.startUs < t and t < seg.endUs))
    })
    val totalSegSpan = doc.segments.keys().fold(0, (acc, id) => {
      val seg = doc.segments.get(id)
      acc + (seg.endUs - seg.startUs)
    })

    disjointIds and coordsOk and bndsStrictInterior and segCountOk and segsValid and totalSegSpan == doc.durationUs
  }

  pure def applyOfferStepToDoc(
    doc: DocSnapshot,
    step: QOfferStep,
    auths: Set[QChallenge]
  ): { ok: bool, clampErr: bool, keepErr: bool, doc: DocSnapshot, dirty: Set[int] } = {
    val raw = step.ops.foldl({ ok: true, doc: doc, dirty: Set() }, (st, op) =>
      applySingleOp(st, op, false, step.offerId, step.scopeKind)
    )
    if (not(raw.ok)) {
      { ok: false, clampErr: false, keepErr: false, doc: doc, dirty: Set() }
    } else {
      val stripped = applyReopenKeepStrip(doc, raw.doc, step.challenges, auths, raw.dirty)
      if (not(checkPartitionAndIdIntegrity(stripped.doc)) or not(checkOfferAuthority(doc, stripped.doc))) {
        { ok: false, clampErr: false, keepErr: false, doc: doc, dirty: Set() }
      } else if (not(checkClampProtection(doc, stripped.doc, step.challenges, auths))) {
        { ok: false, clampErr: true, keepErr: false, doc: doc, dirty: Set() }
      } else if (not(checkKeepProjection(doc, stripped.doc, step.challenges, auths))) {
        { ok: false, clampErr: false, keepErr: true, doc: doc, dirty: Set() }
      } else {
        { ok: true, clampErr: false, keepErr: false, doc: stripped.doc, dirty: stripped.dirty }
      }
    }
  }

  pure def applyTxToDoc(doc: DocSnapshot, tx: QTx): { ok: bool, doc: DocSnapshot, dirty: Set[int] } = {
    val prereqsExist = tx.prereqIds.forall(id => activeIds(doc).contains(id))
    if (not(prereqsExist)) {
      { ok: false, doc: doc, dirty: Set() }
    } else if (tx.isOffer) {
      val folded = tx.offerSteps.foldl({ ok: true, doc: doc, dirty: Set() }, (acc, step) => {
        if (not(acc.ok)) acc
        else {
          val r = applyOfferStepToDoc(acc.doc, step, tx.authorizations)
          if (r.ok) { ok: true, doc: r.doc, dirty: acc.dirty.union(r.dirty) }
          else { ok: false, doc: doc, dirty: Set() }
        }
      })
      folded
    } else {
      val res = tx.ops.foldl({ ok: true, doc: doc, dirty: Set() }, (st, op) =>
        applySingleOp(st, op, true, 0, ScopeSong)
      )
      if (res.ok and checkPartitionAndIdIntegrity(res.doc)) res
      else { ok: false, doc: doc, dirty: Set() }
    }
  }

  // Bounded depth-2 DAG chain resolver (sufficient for finite model checking)
  pure def resolveChainInMap(
    doc: DocSnapshot,
    offersMap: int -> QOffer,
    rejections: Set[QRejection],
    offerId: int
  ): { ok: bool, blockedDep: bool, stale: bool, suppressed: bool, chain: List[QOffer] } = {
    if (not(offersMap.keys().contains(offerId))) {
      { ok: false, blockedDep: false, stale: false, suppressed: false, chain: List() }
    } else {
      val target = offersMap.get(offerId)
      val prereqRes = target.dependsOn.foldl(
        { ok: true, blockedDep: false, ids: Set(), list: List() },
        (acc, d1) => {
          if (not(acc.ok) or not(offersMap.keys().contains(d1))) {
            { ...acc, ok: false }
          } else {
            val o1 = offersMap.get(d1)
            if (o1.status == OfferAccepted) acc
            else if (o1.status != OfferPending or not(readRevsMatch(doc, o1.readRevisions)) or isOfferSuppressed(doc, rejections, o1.ops)) {
              { ...acc, ok: false, blockedDep: true }
            } else {
              val sub = o1.dependsOn.foldl(acc, (acc2, d0) => {
                if (not(acc2.ok) or not(offersMap.keys().contains(d0))) {
                  { ...acc2, ok: false }
                } else {
                  val o0 = offersMap.get(d0)
                  if (o0.status == OfferAccepted) acc2
                  else if (o0.status != OfferPending or not(readRevsMatch(doc, o0.readRevisions)) or isOfferSuppressed(doc, rejections, o0.ops)) {
                    { ...acc2, ok: false, blockedDep: true }
                  } else if (acc2.ids.contains(d0)) acc2
                  else { ...acc2, ids: acc2.ids.union(Set(d0)), list: acc2.list.append(o0) }
                }
              })
              if (not(sub.ok) or sub.ids.contains(d1)) sub
              else { ...sub, ids: sub.ids.union(Set(d1)), list: sub.list.append(o1) }
            }
          }
        }
      )
      if (not(prereqRes.ok)) {
        { ok: false, blockedDep: prereqRes.blockedDep, stale: false, suppressed: false, chain: List() }
      } else if (target.status != OfferPending) {
        { ok: false, blockedDep: false, stale: false, suppressed: false, chain: List() }
      } else if (not(readRevsMatch(doc, target.readRevisions))) {
        { ok: false, blockedDep: false, stale: true, suppressed: false, chain: List() }
      } else if (isOfferSuppressed(doc, rejections, target.ops)) {
        { ok: false, blockedDep: false, stale: false, suppressed: true, chain: List() }
      } else {
        { ok: true, blockedDep: false, stale: false, suppressed: false, chain: prereqRes.list.append(target) }
      }
    }
  }

  pure def evaluateOfferLive(
    doc: DocSnapshot,
    offersMap: int -> QOffer,
    rejections: Set[QRejection],
    offerId: int
  ): OfferLiveKind = {
    val o = offersMap.get(offerId)
    if (o.status != OfferPending) {
      LiveResolved
    } else {
      val resolved = resolveChainInMap(doc, offersMap, rejections, offerId)
      if (not(resolved.ok)) {
        if (resolved.blockedDep) LiveBlockedByDep
        else if (resolved.stale) LiveStale
        else if (resolved.suppressed) LiveSuppressed
        else LiveInvalid
      } else {
        val steps = resolved.chain.foldl(List(), (acc, co) =>
          acc.append({ offerId: co.id, scopeKind: co.scopeKind, ops: co.ops, challenges: co.challenges })
        )
        val noAuthRun = steps.foldl({ ok: true, clampErr: false, keepErr: false, doc: doc }, (acc, stp) => {
          if (not(acc.ok)) acc
          else {
            val r = applyOfferStepToDoc(acc.doc, stp, Set())
            { ok: r.ok, clampErr: r.clampErr, keepErr: r.keepErr, doc: r.doc }
          }
        })
        if (noAuthRun.ok) {
          LiveReady
        } else {
          val allChs = resolved.chain.foldl(Set(), (acc, co) => acc.union(co.challenges))
          if ((noAuthRun.clampErr or noAuthRun.keepErr) and allChs.size() > 0) {
            val withAuthRun = steps.foldl({ ok: true, clampErr: false, keepErr: false, doc: doc }, (acc, stp) => {
              if (not(acc.ok)) acc
              else {
                val r = applyOfferStepToDoc(acc.doc, stp, allChs)
                { ok: r.ok, clampErr: r.clampErr, keepErr: r.keepErr, doc: r.doc }
              }
            })
            if (withAuthRun.ok) LiveRequiresChallenge
            else if (withAuthRun.keepErr) LiveBlockedByKeep
            else if (withAuthRun.clampErr) LiveBlockedByClamp
            else LiveInvalid
          } else if (noAuthRun.keepErr) LiveBlockedByKeep
          else if (noAuthRun.clampErr) LiveBlockedByClamp
          else LiveInvalid
        }
      }
    }
  }

  pure def opWrittenIds(doc: DocSnapshot, ops: List[QOp]): Set[int] = {
    ops.foldl(Set(), (acc, op) =>
      match op {
        | OpUpsertBeat(p) => acc.union(Set(p.id))
        | OpRemoveBeat(p) => acc.union(Set(p.id))
        | OpBeatToUnbeat(p) => acc.union(Set(p.beatId, p.unbeatId))
        | OpUpsertUnbeat(p) => acc.union(if (p.replacesBeatId > 0) Set(p.id, p.replacesBeatId) else Set(p.id))
        | OpUpsertSound(p) => acc.union(Set(p.id))
        | OpRemoveSound(p) => acc.union(Set(p.id))
        | OpPlaceBoundary(p) => {
          val hostIds = doc.segments.keys().filter(sid => doc.segments.get(sid).startUs < p.atUs and p.atUs < doc.segments.get(sid).endUs)
          acc.union(Set(p.id, p.leftSegId, p.rightSegId)).union(hostIds)
        }
        | OpMoveBoundary(p) => {
          val adj = if (doc.boundaries.keys().contains(p.id)) {
            val t = doc.boundaries.get(p.id).atUs
            doc.segments.keys().filter(sid => doc.segments.get(sid).endUs == t or doc.segments.get(sid).startUs == t)
          } else Set()
          acc.union(Set(p.id)).union(adj)
        }
        | OpRemoveBoundary(p) => {
          val adj = if (doc.boundaries.keys().contains(p.id)) {
            val t = doc.boundaries.get(p.id).atUs
            doc.segments.keys().filter(sid => doc.segments.get(sid).endUs == t or doc.segments.get(sid).startUs == t)
          } else Set()
          acc.union(Set(p.id, p.mergedSegId)).union(adj)
        }
        | OpSetIntent(p) => acc.union(Set(p.id))
        | OpSetSegmentKeep(p) => acc.union(Set(p.id))
        | OpUpsertSpan(p) => acc.union(Set(p.id))
      }
    )
  }

  pure def opPulsePoints(ops: List[QOp]): Set[int] = {
    ops.foldl(Set(), (acc, op) =>
      match op {
        | OpUpsertBeat(p) => acc.union(Set(p.atUs))
        | OpUpsertUnbeat(p) => acc.union(Set(p.atUs))
        | OpBeatToUnbeat(p) => acc.union(Set(p.atUs))
        | _ => acc
      }
    )
  }

  pure def dependsTransitively(offersMap: int -> QOffer, aId: int, bId: int): bool = {
    if (not(offersMap.keys().contains(aId))) false
    else {
      val deps1 = offersMap.get(aId).dependsOn.foldl(Set(), (acc, x) => acc.union(Set(x)))
      val deps2 = deps1.fold(deps1, (acc, d) =>
        if (offersMap.keys().contains(d)) {
          acc.union(offersMap.get(d).dependsOn.foldl(Set(), (s, y) => s.union(Set(y))))
        } else acc
      )
      deps2.contains(bId)
    }
  }

  pure def cascadeOfferInvalidations(
    offersMap: int -> QOffer,
    badIds: Set[int],
    resolvedBy: int
  ): int -> QOffer = {
    // 2 passes cover all bounded-depth chains in finite model exploration
    val pass1 = offersMap.keys().fold({ m: offersMap, bad: badIds }, (acc, oid) => {
      val o = acc.m.get(oid)
      val hit = o.dependsOn.foldl(false, (h, d) => h or acc.bad.contains(d))
      if (o.status == OfferPending and hit) {
        { m: acc.m.put(oid, { ...o, status: OfferInvalidated, resolvedByOfferId: resolvedBy }), bad: acc.bad.union(Set(oid)) }
      } else acc
    })
    offersMap.keys().fold(pass1.m, (mAcc, oid) => {
      val o = mAcc.get(oid)
      val hit = o.dependsOn.foldl(false, (h, d) => h or pass1.bad.contains(d))
      if (o.status == OfferPending and hit) {
        mAcc.put(oid, { ...o, status: OfferInvalidated, resolvedByOfferId: resolvedBy })
      } else mAcc
    })
  }

  pure def applyPublishListToOffers(
    doc: DocSnapshot,
    offersMap: int -> QOffer,
    batch: List[QOffer]
  ): int -> QOffer = {
    val inserted = batch.foldl(offersMap, (acc, o) => acc.put(o.id, { ...o, status: OfferPending, resolvedByOfferId: 0 }))
    val afterSup = batch.foldl(inserted, (acc, o) =>
      o.supersedes.fold(acc, (m, supId) =>
        if (m.keys().contains(supId) and m.get(supId).status == OfferPending) {
          m.put(supId, { ...m.get(supId), status: OfferSuperseded, resolvedByOfferId: o.id })
        } else m
      )
    )
    val pendingIds = afterSup.keys().filter(k => afterSup.get(k).status == OfferPending)
    batch.foldl(afterSup, (acc, cur) => {
      if (acc.get(cur.id).status != OfferPending) acc
      else {
        pendingIds.fold(acc, (m, pid) => {
          if (pid == cur.id or m.get(pid).status != OfferPending) m
          else if (dependsTransitively(m, cur.id, pid) or dependsTransitively(m, pid, cur.id)) m
          else {
            val peer = m.get(pid)
            val explicit = cur.conflictsWith.contains(pid) or peer.conflictsWith.contains(cur.id)
            val sameAlt = cur.alternativeGroup > 0 and cur.alternativeGroup == peer.alternativeGroup
            val writeHit =
              opWrittenIds(doc, cur.ops).intersect(opWrittenIds(doc, peer.ops)).size() > 0
              or opPulsePoints(cur.ops).intersect(opPulsePoints(peer.ops)).size() > 0
            if (explicit or sameAlt or writeHit) {
              val c1 = m.get(cur.id)
              val c2 = m.get(pid)
              m.put(cur.id, { ...c1, conflictsWith: c1.conflictsWith.union(Set(pid)) })
               .put(pid, { ...c2, conflictsWith: c2.conflictsWith.union(Set(cur.id)) })
            } else m
          }
        })
      }
    })
  }

  pure def applyAcceptStatusesToOffers(
    offersMap: int -> QOffer,
    acceptedIds: List[int],
    primaryId: int
  ): int -> QOffer = {
    val accSet = acceptedIds.foldl(Set(), (s, x) => s.union(Set(x)))
    val markedAccepted = acceptedIds.foldl(offersMap, (m, aid) =>
      if (m.keys().contains(aid)) m.put(aid, { ...m.get(aid), status: OfferAccepted, resolvedByOfferId: primaryId }) else m
    )
    val peerFold = acceptedIds.foldl({ m: markedAccepted, inv: Set() }, (st, aid) => {
      if (not(st.m.keys().contains(aid))) st
      else {
        st.m.get(aid).conflictsWith.fold(st, (st2, cid) => {
          if (accSet.contains(cid) or not(st2.m.keys().contains(cid))) st2
          else {
            val p = st2.m.get(cid)
            if (p.status == OfferPending) {
              { m: st2.m.put(cid, { ...p, status: OfferInvalidated, resolvedByOfferId: primaryId }), inv: st2.inv.union(Set(cid)) }
            } else st2
          }
        })
      }
    })
    if (peerFold.inv.size() > 0) cascadeOfferInvalidations(peerFold.m, peerFold.inv, primaryId) else peerFold.m
  }

  pure def makeSeedDoc(duration: int, rootSegId: int, baseRevs: LayerRevs, startRev: int): DocSnapshot = {
    val rootSeg: QSegment = {
      id: rootSegId,
      startUs: 0,
      endUs: duration,
      regime: Auto,
      kinematics: UnknownKin,
      approved: false,
      rev: startRev,
    }
    {
      durationUs: duration,
      rootSegId: rootSegId,
      beats: Map(),
      unbeats: Map(),
      sounds: Map(),
      boundaries: Map(),
      segments: Map(rootSegId -> rootSeg),
      spans: Map(),
      retiredIds: Set(),
      revs: baseRevs,
      nextRev: startRev + 1,
    }
  }

  pure def harmonizeMonotonicEntityRevs(prev: DocSnapshot, replayed: DocSnapshot): { doc: DocSnapshot, dirty: Set[int] } = {
    val r0 = prev.nextRev
    val bRes = replayed.beats.keys().fold({ m: replayed.beats, rev: r0, chg: prev.beats.keys() != replayed.beats.keys() }, (acc, id) => {
      val cur = acc.m.get(id)
      val same = prev.beats.keys().contains(id)
        and prev.beats.get(id).atUs == cur.atUs
        and prev.beats.get(id).prov == cur.prov
        and prev.beats.get(id).intent == cur.intent
        and prev.beats.get(id).boundSoundId == cur.boundSoundId
      if (same) { m: acc.m.put(id, { ...cur, rev: prev.beats.get(id).rev }), rev: acc.rev, chg: acc.chg }
      else { m: acc.m.put(id, { ...cur, rev: acc.rev }), rev: acc.rev + 1, chg: true }
    })
    val uRes = replayed.unbeats.keys().fold({ m: replayed.unbeats, rev: bRes.rev, chg: prev.unbeats.keys() != replayed.unbeats.keys() }, (acc, id) => {
      val cur = acc.m.get(id)
      val same = prev.unbeats.keys().contains(id)
        and prev.unbeats.get(id).atUs == cur.atUs
        and prev.unbeats.get(id).prov == cur.prov
        and prev.unbeats.get(id).intent == cur.intent
        and prev.unbeats.get(id).replacesBeatId == cur.replacesBeatId
      if (same) { m: acc.m.put(id, { ...cur, rev: prev.unbeats.get(id).rev }), rev: acc.rev, chg: acc.chg }
      else { m: acc.m.put(id, { ...cur, rev: acc.rev }), rev: acc.rev + 1, chg: true }
    })
    val sRes = replayed.sounds.keys().fold({ m: replayed.sounds, rev: uRes.rev, chg: prev.sounds.keys() != replayed.sounds.keys() }, (acc, id) => {
      val cur = acc.m.get(id)
      val same = prev.sounds.keys().contains(id)
        and prev.sounds.get(id).startUs == cur.startUs
        and prev.sounds.get(id).endUs == cur.endUs
        and prev.sounds.get(id).endEstimated == cur.endEstimated
        and prev.sounds.get(id).prov == cur.prov
        and prev.sounds.get(id).clampedFacets == cur.clampedFacets
        and prev.sounds.get(id).observedFacets == cur.observedFacets
      if (same) { m: acc.m.put(id, { ...cur, rev: prev.sounds.get(id).rev }), rev: acc.rev, chg: acc.chg }
      else { m: acc.m.put(id, { ...cur, rev: acc.rev }), rev: acc.rev + 1, chg: true }
    })
    val bndRes = replayed.boundaries.keys().fold({ m: replayed.boundaries, rev: sRes.rev, chg: prev.boundaries.keys() != replayed.boundaries.keys() }, (acc, id) => {
      val cur = acc.m.get(id)
      val same = prev.boundaries.keys().contains(id)
        and prev.boundaries.get(id).atUs == cur.atUs
        and prev.boundaries.get(id).prov == cur.prov
        and prev.boundaries.get(id).intent == cur.intent
      if (same) { m: acc.m.put(id, { ...cur, rev: prev.boundaries.get(id).rev }), rev: acc.rev, chg: acc.chg }
      else { m: acc.m.put(id, { ...cur, rev: acc.rev }), rev: acc.rev + 1, chg: true }
    })
    val segRes = replayed.segments.keys().fold({ m: replayed.segments, rev: bndRes.rev, chg: prev.segments.keys() != replayed.segments.keys() }, (acc, id) => {
      val cur = acc.m.get(id)
      val same = prev.segments.keys().contains(id)
        and prev.segments.get(id).startUs == cur.startUs
        and prev.segments.get(id).endUs == cur.endUs
        and prev.segments.get(id).regime == cur.regime
        and prev.segments.get(id).kinematics == cur.kinematics
        and prev.segments.get(id).approved == cur.approved
      if (same) { m: acc.m.put(id, { ...cur, rev: prev.segments.get(id).rev }), rev: acc.rev, chg: acc.chg }
      else { m: acc.m.put(id, { ...cur, rev: acc.rev }), rev: acc.rev + 1, chg: true }
    })
    val spRes = replayed.spans.keys().fold({ m: replayed.spans, rev: segRes.rev, chg: prev.spans.keys() != replayed.spans.keys() }, (acc, id) => {
      val cur = acc.m.get(id)
      val same = prev.spans.keys().contains(id)
        and prev.spans.get(id).startUs == cur.startUs
        and prev.spans.get(id).endUs == cur.endUs
        and prev.spans.get(id).policy == cur.policy
        and prev.spans.get(id).approved == cur.approved
      if (same) { m: acc.m.put(id, { ...cur, rev: prev.spans.get(id).rev }), rev: acc.rev, chg: acc.chg }
      else { m: acc.m.put(id, { ...cur, rev: acc.rev }), rev: acc.rev + 1, chg: true }
    })
    val d1 = if (sRes.chg) Set(1) else Set()
    val d2 = if (bndRes.chg or segRes.chg or spRes.chg) d1.union(Set(2)) else d1
    val d3 = if (bRes.chg or uRes.chg) d2.union(Set(3)) else d2
    {
      doc: {
        ...replayed,
        beats: bRes.m,
        unbeats: uRes.m,
        sounds: sRes.m,
        boundaries: bndRes.m,
        segments: segRes.m,
        spans: spRes.m,
        nextRev: spRes.rev,
      },
      dirty: d3,
    }
  }

  pure def replayJournal(
    seed: DocSnapshot,
    prevDoc: DocSnapshot,
    prevOffersMap: int -> QOffer,
    entries: List[QJournalEntry],
    txList: List[QTx],
    retracted: Set[int]
  ): { doc: DocSnapshot, orphans: Set[int], offers: int -> QOffer, rejections: Set[QRejection] } = {
    val allCreated = txList.foldl(Set(), (acc, tx) => acc.union(tx.createdIds))
    val folded = entries.foldl(
      { doc: seed, orphans: Set(), offers: Map(), rejections: Set() },
      (acc, entry) => match entry {
        | JPublish(batch) => {
          ...acc,
          offers: applyPublishListToOffers(acc.doc, acc.offers, batch),
        }
        | JReject(oid) => {
          if (not(acc.offers.keys().contains(oid))) acc
          else {
            val t = acc.offers.get(oid)
            val m1 = acc.offers.put(oid, { ...t, status: OfferRejected, resolvedByOfferId: oid })
            val m2 = cascadeOfferInvalidations(m1, Set(oid), oid)
            val rj: QRejection = { offerId: oid, ops: t.ops, readRevisions: t.readRevisions }
            { ...acc, offers: m2, rejections: acc.rejections.union(Set(rj)) }
          }
        }
        | JTx(tx) => {
          if (retracted.contains(tx.txId)) {
            acc
          } else {
            val offerStatusOk =
              if (not(tx.isOffer)) true
              else tx.offerSteps.foldl(true, (okAcc, stp) =>
                okAcc and (not(acc.offers.keys().contains(stp.offerId)) or acc.offers.get(stp.offerId).status == OfferPending)
              )
            if (not(offerStatusOk)) {
              { ...acc, orphans: acc.orphans.union(Set(tx.txId)) }
            } else {
              val applied = applyTxToDoc(acc.doc, tx)
              if (applied.ok) {
                val nextOff =
                  if (tx.isOffer) {
                    val stepIds = tx.offerSteps.foldl(List(), (l, stp) => l.append(stp.offerId))
                    applyAcceptStatusesToOffers(acc.offers, stepIds, tx.primaryOfferId)
                  } else acc.offers
                { ...acc, doc: applied.doc, offers: nextOff }
              } else {
                { ...acc, orphans: acc.orphans.union(Set(tx.txId)) }
              }
            }
          }
        }
      }
    )
    val allEverIds = allCreated.union(Set(seed.rootSegId)).union(prevDoc.retiredIds).union(activeIds(prevDoc))
    val retired = allEverIds.exclude(activeIds(folded.doc))
    val harm = harmonizeMonotonicEntityRevs(prevDoc, { ...folded.doc, retiredIds: retired })
    val offersChg =
      prevOffersMap.keys() != folded.offers.keys()
      or folded.offers.keys().exists(k =>
        prevOffersMap.get(k).status != folded.offers.get(k).status
        or prevOffersMap.get(k).resolvedByOfferId != folded.offers.get(k).resolvedByOfferId
      )
    val allDirty = if (offersChg) harm.dirty.union(Set(4)) else harm.dirty
    {
      doc: { ...harm.doc, revs: advanceLayers(prevDoc.revs, allDirty) },
      orphans: folded.orphans,
      offers: folded.offers,
      rejections: folded.rejections,
    }
  }

  // State variables
  var doc: DocSnapshot
  var prevDoc: DocSnapshot
  var seedDoc: DocSnapshot
  var journal: List[QJournalEntry]
  var trace: List[QTx]
  var retractedTxIds: Set[int]
  var orphanedTxIds: Set[int]
  var offers: int -> QOffer
  var prevOffers: int -> QOffer
  var rejections: Set[QRejection]
  var sched: SchedState
  var prevSched: SchedState
  var nextId: int
  var nextTxId: int
  var nextBatchId: int
  var lastStep: StepRecord

  action init = {
    val initRevs: LayerRevs = {
      soundsRev: 0,
      segmentationRev: 0,
      pulseRev: 0,
      offersRev: 0,
    }
    val initialDoc = makeSeedDoc(1000, 1, initRevs, 1)
    val initialSched = initSchedState(docStateStamp(initialDoc))
    all {
      doc' = initialDoc,
      prevDoc' = initialDoc,
      seedDoc' = initialDoc,
      journal' = List(),
      trace' = List(),
      retractedTxIds' = Set(),
      orphanedTxIds' = Set(),
      offers' = Map(),
      prevOffers' = Map(),
      rejections' = Set(),
      sched' = initialSched,
      prevSched' = initialSched,
      nextId' = 2,
      nextTxId' = 1,
      nextBatchId' = 1,
      lastStep' = StepInit,
    }
  }

  action doCommitUserTx(label: str, ops: List[QOp], prereqIds: Set[int], createdIds: Set[int], idBump: int): bool = {
    val tx: QTx = {
      txId: nextTxId,
      isOffer: false,
      primaryOfferId: 0,
      offerSteps: List(),
      ops: ops,
      authorizations: Set(),
      prereqIds: prereqIds,
      createdIds: createdIds,
    }
    val res = applyTxToDoc(doc, tx)
    all {
      res.ok,
      res.dirty.size() > 0,
      val updatedDoc = { ...res.doc, revs: advanceLayers(doc.revs, res.dirty) }
      all {
        prevDoc' = doc,
        doc' = updatedDoc,
        seedDoc' = seedDoc,
        journal' = journal.append(JTx(tx)),
        trace' = trace.append(tx),
        retractedTxIds' = retractedTxIds,
        orphanedTxIds' = orphanedTxIds,
        prevOffers' = offers,
        offers' = offers,
        rejections' = rejections,
        prevSched' = sched,
        sched' = sched,
        nextId' = nextId + idBump,
        nextTxId' = nextTxId + 1,
        nextBatchId' = nextBatchId,
        lastStep' = StepUserTx({
          txId: nextTxId,
          label: label,
          ops: ops,
          prereqIds: prereqIds,
          createdIds: createdIds,
          dirtyLayers: res.dirty,
        }),
      }
    }
  }

  action stepPlaceBeat(atUs: int, intent: IntentState): bool = {
    val op = OpUpsertBeat({ id: nextId, atUs: atUs, provKind: PUser, setIntent: true, intent: intent, boundSoundId: 0 })
    doCommitUserTx("placeBeat", List(op), Set(), Set(nextId), 1)
  }

  action stepPlaceSound(startUs: int, endUs: int, est: bool): bool = {
    val op = OpUpsertSound({
      id: nextId,
      startUs: startUs,
      endUs: endUs,
      endEstimated: est,
      provKind: PUser,
      clampedFacets: Set(Anchor),
      observedFacets: Set(),
    })
    doCommitUserTx("placeSound", List(op), Set(), Set(nextId), 1)
  }

  action stepPlaceBoundary(atUs: int): bool = {
    val op = OpPlaceBoundary({
      id: nextId,
      atUs: atUs,
      provKind: PUser,
      intent: ClampIntent,
      leftSegId: nextId + 1,
      rightSegId: nextId + 2,
    })
    doCommitUserTx("placeBoundary", List(op), Set(), Set(nextId, nextId + 1, nextId + 2), 3)
  }

  action stepRemoveBoundary(bndId: int): bool = all {
    doc.boundaries.keys().contains(bndId),
    val t = doc.boundaries.get(bndId).atUs
    val adjIds = doc.segments.keys().filter(sid => doc.segments.get(sid).endUs == t or doc.segments.get(sid).startUs == t)
    val op = OpRemoveBoundary({ id: bndId, mergedSegId: nextId })
    doCommitUserTx("removeBoundary", List(op), adjIds.union(Set(bndId)), Set(nextId), 1)
  }

  action stepMoveBeat(id: int, newAtUs: int): bool = all {
    doc.beats.keys().contains(id),
    doc.beats.get(id).atUs != newAtUs,
    val b = doc.beats.get(id)
    val op = OpUpsertBeat({
      id: id,
      atUs: newAtUs,
      provKind: PUser,
      setIntent: true,
      intent: ClampIntent,
      boundSoundId: b.boundSoundId,
    })
    doCommitUserTx("moveBeat", List(op), Set(id), Set(), 0)
  }

  action stepCompoundMoveDependentBeatAndSound(beatId: int, soundId: int, newAtUs: int, newEndUs: int): bool = all {
    doc.beats.keys().contains(beatId),
    doc.sounds.keys().contains(soundId),
    val b = doc.beats.get(beatId)
    val s = doc.sounds.get(soundId)
    val ops = List(
      OpUpsertBeat({ id: beatId, atUs: newAtUs, provKind: PUser, setIntent: true, intent: ClampIntent, boundSoundId: b.boundSoundId }),
      OpUpsertSound({ id: soundId, startUs: s.startUs, endUs: newEndUs, endEstimated: false, provKind: PUser, clampedFacets: s.clampedFacets, observedFacets: s.observedFacets })
    )
    doCommitUserTx("compoundEdit", ops, Set(beatId, soundId), Set(), 0)
  }

  action stepSnapBeat(beatId: int, soundId: int): bool = all {
    doc.beats.keys().contains(beatId),
    doc.sounds.keys().contains(soundId),
    val s = doc.sounds.get(soundId)
    val op = OpUpsertBeat({
      id: beatId,
      atUs: s.startUs,
      provKind: PUser,
      setIntent: true,
      intent: ClampIntent,
      boundSoundId: soundId,
    })
    doCommitUserTx("snapBeat", List(op), Set(beatId, soundId), Set(), 0)
  }

  action stepSetBeatIntent(beatId: int, intent: IntentState): bool = all {
    doc.beats.keys().contains(beatId),
    val op = OpSetIntent({ targetKind: TBeat, id: beatId, intent: intent, facet: Occurrence })
    doCommitUserTx("setIntent", List(op), Set(beatId), Set(), 0)
  }

  action stepSetSoundFacetIntent(soundId: int, facet: SoundFacet, intent: IntentState): bool = all {
    doc.sounds.keys().contains(soundId),
    val op = OpSetIntent({ targetKind: TSound, id: soundId, intent: intent, facet: facet })
    doCommitUserTx("setSoundIntent", List(op), Set(soundId), Set(), 0)
  }

  action stepBeatToUnbeat(beatId: int): bool = all {
    doc.beats.keys().contains(beatId),
    val b = doc.beats.get(beatId)
    val op = OpBeatToUnbeat({ beatId: beatId, unbeatId: nextId, atUs: b.atUs, intent: ClampIntent })
    doCommitUserTx("beatToUnbeat", List(op), Set(beatId), Set(nextId), 1)
  }

  action stepKeepSegment(segId: int, keepIt: bool): bool = all {
    doc.segments.keys().contains(segId),
    val seg = doc.segments.get(segId)
    val op = OpSetSegmentKeep({ id: segId, approved: keepIt, regime: seg.regime, kinematics: seg.kinematics })
    doCommitUserTx("keepSegment", List(op), Set(segId), Set(), 0)
  }

  action stepKeepSpan(startUs: int, endUs: int): bool = {
    val op = OpUpsertSpan({ id: nextId, startUs: startUs, endUs: endUs, policy: KeepPolicy, approved: true })
    doCommitUserTx("keepSpan", List(op), Set(), Set(nextId), 1)
  }

  action stepPublishOfferBatch(newOffers: List[QOffer], idBump: int): bool = {
    val nonSuppressed = newOffers.foldl(List(), (acc, o) =>
      if (isOfferSuppressed(doc, rejections, o.ops)) acc else acc.append(o)
    )
    all {
      nonSuppressed.length() > 0,
      val nextOffersMap = applyPublishListToOffers(doc, offers, nonSuppressed)
      val publishedWithConflicts = nonSuppressed.foldl(List(), (acc, o) => acc.append(nextOffersMap.get(o.id)))
      all {
        prevDoc' = doc,
        doc' = { ...doc, revs: advanceLayers(doc.revs, Set(4)) },
        seedDoc' = seedDoc,
        journal' = journal.append(JPublish(publishedWithConflicts)),
        trace' = trace,
        retractedTxIds' = retractedTxIds,
        orphanedTxIds' = orphanedTxIds,
        prevOffers' = offers,
        offers' = nextOffersMap,
        rejections' = rejections,
        prevSched' = sched,
        sched' = sched,
        nextId' = nextId + idBump,
        nextTxId' = nextTxId,
        nextBatchId' = nextBatchId + 1,
        lastStep' = StepPublishOffers({ offers: publishedWithConflicts }),
      }
    }
  }

  action stepAcceptOffer(offerId: int, auths: Set[QChallenge]): bool = all {
    offers.keys().contains(offerId),
    val resolved = resolveChainInMap(doc, offers, rejections, offerId)
    all {
      resolved.ok,
      val steps = resolved.chain.foldl(List(), (acc, co) =>
        acc.append({ offerId: co.id, scopeKind: co.scopeKind, ops: co.ops, challenges: co.challenges })
      )
      val allOps = resolved.chain.foldl(List(), (acc, co) =>
        co.ops.foldl(acc, (a2, op) => a2.append(op))
      )
      val created = resolved.chain.foldl(Set(), (acc, co) =>
        co.ops.foldl(acc, (a2, op) =>
          match op {
            | OpUpsertBeat(p) => if (doc.beats.keys().contains(p.id)) a2 else a2.union(Set(p.id))
            | OpUpsertUnbeat(p) => if (doc.unbeats.keys().contains(p.id)) a2 else a2.union(Set(p.id))
            | OpUpsertSound(p) => if (doc.sounds.keys().contains(p.id)) a2 else a2.union(Set(p.id))
            | OpPlaceBoundary(p) => a2.union(Set(p.id, p.leftSegId, p.rightSegId))
            | OpRemoveBoundary(p) => a2.union(Set(p.mergedSegId))
            | OpUpsertSpan(p) => if (doc.spans.keys().contains(p.id)) a2 else a2.union(Set(p.id))
            | _ => a2
          }
        )
      )
      val prereqs = resolved.chain.foldl(Set(), (acc, co) =>
        acc.union(co.readRevisions.keys().exclude(created))
      )
      val acceptedIds = resolved.chain.foldl(List(), (acc, co) => acc.append(co.id))
      val tx: QTx = {
        txId: nextTxId,
        isOffer: true,
        primaryOfferId: offerId,
        offerSteps: steps,
        ops: allOps,
        authorizations: auths,
        prereqIds: prereqs,
        createdIds: created,
      }
      val res = applyTxToDoc(doc, tx)
      all {
        res.ok,
        val nextOffers = applyAcceptStatusesToOffers(offers, acceptedIds, offerId)
        val updatedDoc = { ...res.doc, revs: advanceLayers(doc.revs, res.dirty.union(Set(4))) }
        all {
          prevDoc' = doc,
          doc' = updatedDoc,
          seedDoc' = seedDoc,
          journal' = journal.append(JTx(tx)),
          trace' = trace.append(tx),
          retractedTxIds' = retractedTxIds,
          orphanedTxIds' = orphanedTxIds,
          prevOffers' = offers,
          offers' = nextOffers,
          rejections' = rejections,
          prevSched' = sched,
          sched' = sched,
          nextId' = nextId,
          nextTxId' = nextTxId + 1,
          nextBatchId' = nextBatchId,
          lastStep' = StepAcceptOffer({ txId: nextTxId, offerId: offerId, acceptedIds: acceptedIds, authorizations: auths }),
        }
      }
    }
  }

  action stepRejectOffer(offerId: int): bool = all {
    offers.keys().contains(offerId),
    val o = offers.get(offerId)
    all {
      o.status == OfferPending,
      val rej: QRejection = { offerId: offerId, ops: o.ops, readRevisions: o.readRevisions }
      val m1 = offers.put(offerId, { ...o, status: OfferRejected, resolvedByOfferId: offerId })
      val m2 = cascadeOfferInvalidations(m1, Set(offerId), offerId)
      all {
        prevDoc' = doc,
        doc' = { ...doc, revs: advanceLayers(doc.revs, Set(4)) },
        seedDoc' = seedDoc,
        journal' = journal.append(JReject(offerId)),
        trace' = trace,
        retractedTxIds' = retractedTxIds,
        orphanedTxIds' = orphanedTxIds,
        prevOffers' = offers,
        offers' = m2,
        rejections' = rejections.union(Set(rej)),
        prevSched' = sched,
        sched' = sched,
        nextId' = nextId,
        nextTxId' = nextTxId,
        nextBatchId' = nextBatchId,
        lastStep' = StepRejectOffer({ offerId: offerId }),
      }
    }
  }

  action stepRetract(targetTxId: int): bool = all {
    trace.indices().exists(i => trace[i].txId == targetTxId),
    not(retractedTxIds.contains(targetTxId)),
    val nextRetracted = retractedTxIds.union(Set(targetTxId))
    val replayed = replayJournal(seedDoc, doc, offers, journal, trace, nextRetracted)
    all {
      prevDoc' = doc,
      doc' = replayed.doc,
      seedDoc' = seedDoc,
      journal' = journal,
      trace' = trace,
      retractedTxIds' = nextRetracted,
      orphanedTxIds' = replayed.orphans,
      prevOffers' = offers,
      offers' = replayed.offers,
      rejections' = replayed.rejections,
      prevSched' = sched,
      sched' = sched,
      nextId' = nextId,
      nextTxId' = nextTxId,
      nextBatchId' = nextBatchId,
      lastStep' = StepRetract({ targetTxId: targetTxId }),
    }
  }

  action stepUnretract(targetTxId: int): bool = all {
    retractedTxIds.contains(targetTxId),
    val nextRetracted = retractedTxIds.exclude(Set(targetTxId))
    val replayed = replayJournal(seedDoc, doc, offers, journal, trace, nextRetracted)
    all {
      prevDoc' = doc,
      doc' = replayed.doc,
      seedDoc' = seedDoc,
      journal' = journal,
      trace' = trace,
      retractedTxIds' = nextRetracted,
      orphanedTxIds' = replayed.orphans,
      prevOffers' = offers,
      offers' = replayed.offers,
      rejections' = replayed.rejections,
      prevSched' = sched,
      sched' = sched,
      nextId' = nextId,
      nextTxId' = nextTxId,
      nextBatchId' = nextBatchId,
      lastStep' = StepUnretract({ targetTxId: targetTxId }),
    }
  }

  action stepSchedEnqueue(lane: Lane): bool = all {
    not(sched.disposed),
    prevDoc' = doc,
    doc' = doc,
    seedDoc' = seedDoc,
    journal' = journal,
    trace' = trace,
    retractedTxIds' = retractedTxIds,
    orphanedTxIds' = orphanedTxIds,
    prevOffers' = offers,
    offers' = offers,
    rejections' = rejections,
    prevSched' = sched,
    sched' = schedEnqueueLane(sched, docStateStamp(doc), lane),
    nextId' = nextId,
    nextTxId' = nextTxId,
    nextBatchId' = nextBatchId,
    lastStep' = StepSchedEnqueue({ lane: lane }),
  }

  action stepSchedCancel(lane: Lane): bool = all {
    sched.activeLanes.contains(lane),
    prevDoc' = doc,
    doc' = doc,
    seedDoc' = seedDoc,
    journal' = journal,
    trace' = trace,
    retractedTxIds' = retractedTxIds,
    orphanedTxIds' = orphanedTxIds,
    prevOffers' = offers,
    offers' = offers,
    rejections' = rejections,
    prevSched' = sched,
    sched' = schedCancelLane(sched, docStateStamp(doc), lane),
    nextId' = nextId,
    nextTxId' = nextTxId,
    nextBatchId' = nextBatchId,
    lastStep' = StepSchedCancel({ lane: lane }),
  }

  action stepSchedCompleteNode(node: DagNode): bool = all {
    sched.inFlightNodes.contains(node),
    prevDoc' = doc,
    doc' = doc,
    seedDoc' = seedDoc,
    journal' = journal,
    trace' = trace,
    retractedTxIds' = retractedTxIds,
    orphanedTxIds' = orphanedTxIds,
    prevOffers' = offers,
    offers' = offers,
    rejections' = rejections,
    prevSched' = sched,
    sched' = schedCompleteNode(sched, docStateStamp(doc), node),
    nextId' = nextId,
    nextTxId' = nextTxId,
    nextBatchId' = nextBatchId,
    lastStep' = StepSchedCompleteNode({ node: node }),
  }

  action stepSchedStaleComplete(lane: Lane, gen: int): bool = all {
    gen < sched.laneGen.get(lane),
    prevDoc' = doc,
    doc' = doc,
    seedDoc' = seedDoc,
    journal' = journal,
    trace' = trace,
    retractedTxIds' = retractedTxIds,
    orphanedTxIds' = orphanedTxIds,
    prevOffers' = offers,
    offers' = offers,
    rejections' = rejections,
    prevSched' = sched,
    sched' = schedDeliverStaleCompletion(sched, docStateStamp(doc), lane, gen),
    nextId' = nextId,
    nextTxId' = nextTxId,
    nextBatchId' = nextBatchId,
    lastStep' = StepSchedStaleComplete({ lane: lane, gen: gen }),
  }

  action stepSchedDispose: bool = all {
    not(sched.disposed),
    prevDoc' = doc,
    doc' = doc,
    seedDoc' = seedDoc,
    journal' = journal,
    trace' = trace,
    retractedTxIds' = retractedTxIds,
    orphanedTxIds' = orphanedTxIds,
    prevOffers' = offers,
    offers' = offers,
    rejections' = rejections,
    prevSched' = sched,
    sched' = schedDispose(sched),
    nextId' = nextId,
    nextTxId' = nextTxId,
    nextBatchId' = nextBatchId,
    lastStep' = StepSchedDispose,
  }

  // Nondeterministic exploration step covering v2 epistemic intents, Offer DAG, retract/unretract, decoupled revisions, and stamp-validated DAG scheduler
  action step = any {
    {
      all {
        sched.activeLanes.intersect(Set(SongOpen, HeavyRecompute)).size() == 0,
        nondet t = oneOf(Set(100, 250, 400, 600, 750, 900))
        nondet intent = oneOf(Set(ObserveIntent, ClampIntent))
        stepPlaceBeat(t, intent)
      }
    },
    {
      all {
        sched.activeLanes.intersect(Set(SongOpen, HeavyRecompute)).size() == 0,
        nondet s = oneOf(Set(100, 300, 600))
        nondet est = oneOf(Set(true, false))
        stepPlaceSound(s, s + 150, est)
      }
    },
    {
      all {
        sched.activeLanes.intersect(Set(SongOpen, HeavyRecompute)).size() == 0,
        nondet cut = oneOf(Set(350, 500, 700))
        stepPlaceBoundary(cut)
      }
    },
    {
      all {
        sched.activeLanes.intersect(Set(SongOpen, HeavyRecompute)).size() == 0,
        doc.boundaries.keys().size() > 0,
        nondet bndId = oneOf(doc.boundaries.keys())
        stepRemoveBoundary(bndId)
      }
    },
    {
      all {
        sched.activeLanes.intersect(Set(SongOpen, HeavyRecompute)).size() == 0,
        doc.beats.keys().size() > 0,
        nondet bid = oneOf(doc.beats.keys())
        nondet newT = oneOf(Set(150, 300, 650, 850))
        any {
          stepMoveBeat(bid, newT),
          stepSetBeatIntent(bid, ClampIntent),
          stepSetBeatIntent(bid, NoIntent),
          stepBeatToUnbeat(bid),
        }
      }
    },
    {
      all {
        sched.activeLanes.intersect(Set(SongOpen, HeavyRecompute)).size() == 0,
        doc.beats.keys().size() > 0,
        doc.sounds.keys().size() > 0,
        nondet bid = oneOf(doc.beats.keys())
        nondet sid = oneOf(doc.sounds.keys())
        any {
          stepSnapBeat(bid, sid),
          stepCompoundMoveDependentBeatAndSound(bid, sid, 220, 480),
        }
      }
    },
    {
      all {
        sched.activeLanes.intersect(Set(SongOpen, HeavyRecompute)).size() == 0,
        doc.sounds.keys().size() > 0,
        nondet sid = oneOf(doc.sounds.keys())
        nondet facet = oneOf(Set(Occurrence, Anchor, Voice, SpanFacet))
        stepSetSoundFacetIntent(sid, facet, ClampIntent)
      }
    },
    {
      all {
        sched.activeLanes.intersect(Set(SongOpen, HeavyRecompute)).size() == 0,
        nondet segId = oneOf(doc.segments.keys())
        nondet k = oneOf(Set(true, false))
        stepKeepSegment(segId, k)
      }
    },
    {
      all {
        sched.activeLanes.intersect(Set(SongOpen, HeavyRecompute)).size() == 0,
        stepKeepSpan(100, 300)
      }
    },
    // Publish Offer DAG batch: conflicting peers (o1 vs o2) + dependent chain (o3 -> o4)
    {
      all {
        doc.beats.keys().size() > 0,
        nondet bid = oneOf(doc.beats.keys())
        val b = doc.beats.get(bid)
        val ch: QChallenge = { kind: OverrideClamp, entityId: bid, facet: Occurrence }
        val o1: QOffer = {
          id: nextId,
          batchId: nextBatchId,
          scopeKind: ScopeSpan,
          dependsOn: List(),
          conflictsWith: Set(),
          supersedes: Set(),
          alternativeGroup: nextBatchId * 10 + 1,
          ops: List(OpUpsertBeat({ id: bid, atUs: if (b.atUs + 20 <= doc.durationUs) b.atUs + 20 else b.atUs, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: b.boundSoundId })),
          challenges: Set(ch),
          readRevisions: Map(bid -> b.rev),
          status: OfferPending,
          resolvedByOfferId: 0,
        }
        val o2: QOffer = {
          id: nextId + 1,
          batchId: nextBatchId,
          scopeKind: ScopeSpan,
          dependsOn: List(),
          conflictsWith: Set(),
          supersedes: Set(),
          alternativeGroup: nextBatchId * 10 + 1,
          ops: List(OpUpsertBeat({ id: bid, atUs: if (b.atUs >= 20) b.atUs - 20 else b.atUs, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: b.boundSoundId })),
          challenges: Set(),
          readRevisions: Map(bid -> b.rev),
          status: OfferPending,
          resolvedByOfferId: 0,
        }
        val o3: QOffer = {
          id: nextId + 2,
          batchId: nextBatchId,
          scopeKind: ScopeSegment,
          dependsOn: List(),
          conflictsWith: Set(),
          supersedes: Set(),
          alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: nextId + 4, atUs: 820, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(),
          readRevisions: Map(),
          status: OfferPending,
          resolvedByOfferId: 0,
        }
        val o4: QOffer = {
          id: nextId + 3,
          batchId: nextBatchId,
          scopeKind: ScopeSegment,
          dependsOn: List(nextId + 2),
          conflictsWith: Set(),
          supersedes: Set(),
          alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: nextId + 5, atUs: 880, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(),
          readRevisions: Map(),
          status: OfferPending,
          resolvedByOfferId: 0,
        }
        stepPublishOfferBatch(List(o1, o2, o3, o4), 6)
      }
    },
    // Publish sound span refinement offer or generational supersede offer
    {
      all {
        doc.sounds.keys().size() > 0,
        nondet sid = oneOf(doc.sounds.keys())
        val s = doc.sounds.get(sid)
        val newEnd = if (s.startUs + 180 <= doc.durationUs) s.startUs + 180 else doc.durationUs
        val o: QOffer = {
          id: nextId,
          batchId: nextBatchId,
          scopeKind: ScopeSpan,
          dependsOn: List(),
          conflictsWith: Set(),
          supersedes: Set(),
          alternativeGroup: 0,
          ops: List(OpUpsertSound({ id: sid, startUs: s.startUs, endUs: newEnd, endEstimated: false, provKind: POffer, clampedFacets: s.clampedFacets, observedFacets: s.observedFacets })),
          challenges: Set(),
          readRevisions: Map(sid -> s.rev),
          status: OfferPending,
          resolvedByOfferId: 0,
        }
        stepPublishOfferBatch(List(o), 1)
      }
    },
    {
      val pendingIds = offers.keys().filter(oid => offers.get(oid).status == OfferPending)
      all {
        sched.activeLanes.intersect(Set(SongOpen, HeavyRecompute)).size() == 0,
        pendingIds.size() > 0,
        nondet oid = oneOf(pendingIds)
        val o = offers.get(oid)
        val depChs = o.dependsOn.foldl(o.challenges, (acc, d) =>
          if (offers.keys().contains(d)) acc.union(offers.get(d).challenges) else acc
        )
        any {
          stepAcceptOffer(oid, Set()),
          stepAcceptOffer(oid, depChs),
          stepRejectOffer(oid),
        }
      }
    },
    {
      val activeTxs = trace.foldl(Set(), (acc, tx) =>
        if (retractedTxIds.contains(tx.txId)) acc else acc.union(Set(tx.txId))
      )
      all {
        sched.activeLanes.intersect(Set(SongOpen, HeavyRecompute)).size() == 0,
        activeTxs.size() > 0,
        nondet tid = oneOf(activeTxs)
        stepRetract(tid)
      }
    },
    {
      all {
        sched.activeLanes.intersect(Set(SongOpen, HeavyRecompute)).size() == 0,
        retractedTxIds.size() > 0,
        nondet tid = oneOf(retractedTxIds)
        stepUnretract(tid)
      }
    },
    {
      nondet l = oneOf(allLanes)
      stepSchedEnqueue(l)
    },
    {
      all {
        sched.activeLanes.size() > 0,
        nondet l = oneOf(sched.activeLanes)
        stepSchedCancel(l)
      }
    },
    {
      all {
        sched.inFlightNodes.size() > 0,
        nondet n = oneOf(sched.inFlightNodes)
        stepSchedCompleteNode(n)
      }
    },
    {
      all {
        sched.laneGen.get(HeavyRecompute) > 0,
        stepSchedStaleComplete(HeavyRecompute, 0)
      }
    },
  }

  // =========================================================================
  // Universal (before, after) Postcondition & System Invariants
  // =========================================================================

  val inv_unchallenged_clamp_invariance: bool = {
    match lastStep {
      | StepAcceptOffer(p) => {
        val allChs = p.acceptedIds.foldl(Set(), (acc, oid) => acc.union(prevOffers.get(oid).challenges))
        checkClampProtection(prevDoc, doc, allChs, p.authorizations)
      }
      | _ => true
    }
  }

  val inv_keep_projection_invariance: bool = {
    match lastStep {
      | StepAcceptOffer(p) => {
        val allChs = p.acceptedIds.foldl(Set(), (acc, oid) => acc.union(prevOffers.get(oid).challenges))
        checkKeepProjection(prevDoc, doc, allChs, p.authorizations)
      }
      | _ => true
    }
  }

  val inv_partition_and_id_integrity: bool = {
    checkPartitionAndIdIntegrity(doc)
  }

  val inv_offer_dag_and_staleness: bool = {
    val dagOk = offers.keys().forall(oid => {
      val o = offers.get(oid)
      o.dependsOn.foldl(true, (acc, d) => acc and offers.keys().contains(d) and d != oid)
      and o.conflictsWith.forall(c => offers.keys().contains(c) and offers.get(c).conflictsWith.contains(oid))
      and (o.status == OfferPending implies o.dependsOn.foldl(true, (acc, d) =>
        acc and offers.get(d).status != OfferRejected and offers.get(d).status != OfferInvalidated
      ))
    })
    val acceptOk = match lastStep {
      | StepAcceptOffer(p) => {
        val accSet = p.acceptedIds.foldl(Set(), (s, x) => s.union(Set(x)))
        p.acceptedIds.foldl(true, (okAcc, aid) =>
          okAcc
          and readRevsMatch(prevDoc, prevOffers.get(aid).readRevisions)
          and offers.get(aid).status == OfferAccepted
          and prevOffers.get(aid).conflictsWith.forall(cid =>
            accSet.contains(cid)
            or prevOffers.get(cid).status != OfferPending
            or offers.get(cid).status == OfferInvalidated
          )
        )
      }
      | _ => true
    }
    val suppressionOk = match lastStep {
      | StepPublishOffers(p) =>
        p.offers.foldl(true, (acc, o) => acc and not(isOfferSuppressed(prevDoc, rejections, o.ops)))
      | _ => true
    }
    dagOk and acceptOk and suppressionOk
  }

  val inv_layer_independence_and_monotonicity: bool = {
    val r = doc.revs
    val p = prevDoc.revs
    val mono =
      r.soundsRev >= p.soundsRev
      and r.segmentationRev >= p.segmentationRev
      and r.pulseRev >= p.pulseRev
      and r.offersRev >= p.offersRev
    val decoupled = match lastStep {
      | StepUserTx(u) =>
        ((r.soundsRev > p.soundsRev) == u.dirtyLayers.contains(1))
        and ((r.segmentationRev > p.segmentationRev) == u.dirtyLayers.contains(2))
        and ((r.pulseRev > p.pulseRev) == u.dirtyLayers.contains(3))
        and (r.offersRev == p.offersRev)
      | StepPublishOffers(_) =>
        r.soundsRev == p.soundsRev
        and r.segmentationRev == p.segmentationRev
        and r.pulseRev == p.pulseRev
        and r.offersRev == p.offersRev + 1
      | StepRejectOffer(_) =>
        r.soundsRev == p.soundsRev
        and r.segmentationRev == p.segmentationRev
        and r.pulseRev == p.pulseRev
        and r.offersRev == p.offersRev + 1
      | _ => true
    }
    mono and decoupled
  }

  val inv_dag_dependencies: bool = {
    invDagDependencies(sched, docStateStamp(doc))
  }

  val inv_shared_evidence_survival: bool = {
    val cancelledHeavy = match lastStep {
      | StepSchedCancel(p) => p.lane == HeavyRecompute
      | _ => false
    }
    val disposedNow = match lastStep {
      | StepSchedDispose => true
      | _ => false
    }
    invSharedEvidenceSurvival(prevSched, sched, docStateStamp(doc), cancelledHeavy, disposedNow)
  }

  val inv_generation_fencing: bool = {
    invGenerationFencing(sched)
  }

  val allInvariants: bool = {
    inv_unchallenged_clamp_invariance
    and inv_keep_projection_invariance
    and inv_partition_and_id_integrity
    and inv_offer_dag_and_staleness
    and inv_layer_independence_and_monotonicity
    and inv_dag_dependencies
    and inv_shared_evidence_survival
    and inv_generation_fencing
  }

  // =========================================================================
  // Deterministic Quint Scenario Tests (`quint test spec/kernel.qnt`)
  // =========================================================================

  run clampObserveAndChallengeSurfacingTest =
    init
      .then(stepPlaceBeat(250, ClampIntent))
      .then(stepPlaceBeat(450, ObserveIntent))
      .then(stepPlaceSound(600, 800, true))
      .then({
        val bClamp = doc.beats.get(2)
        val bObs = doc.beats.get(3)
        val s = doc.sounds.get(4)
        val ch: QChallenge = { kind: OverrideClamp, entityId: 2, facet: Occurrence }
        val oClampBlocked: QOffer = {
          id: 5,
          batchId: 1,
          scopeKind: ScopeSpan,
          dependsOn: List(),
          conflictsWith: Set(),
          supersedes: Set(),
          alternativeGroup: 11,
          ops: List(OpUpsertBeat({ id: 2, atUs: 270, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(),
          readRevisions: Map(2 -> bClamp.rev),
          status: OfferPending,
          resolvedByOfferId: 0,
        }
        val oClampChallenged: QOffer = {
          id: 6,
          batchId: 1,
          scopeKind: ScopeSpan,
          dependsOn: List(),
          conflictsWith: Set(),
          supersedes: Set(),
          alternativeGroup: 11,
          ops: List(OpUpsertBeat({ id: 2, atUs: 260, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(ch),
          readRevisions: Map(2 -> bClamp.rev),
          status: OfferPending,
          resolvedByOfferId: 0,
        }
        val oObserveSoftRefine: QOffer = {
          id: 7,
          batchId: 1,
          scopeKind: ScopeSpan,
          dependsOn: List(),
          conflictsWith: Set(),
          supersedes: Set(),
          alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: 3, atUs: 460, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(),
          readRevisions: Map(3 -> bObs.rev),
          status: OfferPending,
          resolvedByOfferId: 0,
        }
        val oSoundSpanRefine: QOffer = {
          id: 8,
          batchId: 1,
          scopeKind: ScopeSpan,
          dependsOn: List(),
          conflictsWith: Set(),
          supersedes: Set(),
          alternativeGroup: 0,
          ops: List(OpUpsertSound({ id: 4, startUs: 600, endUs: 760, endEstimated: false, provKind: POffer, clampedFacets: s.clampedFacets, observedFacets: s.observedFacets })),
          challenges: Set(),
          readRevisions: Map(4 -> s.rev),
          status: OfferPending,
          resolvedByOfferId: 0,
        }
        stepPublishOfferBatch(List(oClampBlocked, oClampChallenged, oObserveSoftRefine, oSoundSpanRefine), 4)
      })
      .then(all {
        assert(allInvariants),
        assert(evaluateOfferLive(doc, offers, rejections, 5) == LiveBlockedByClamp),
        assert(evaluateOfferLive(doc, offers, rejections, 6) == LiveRequiresChallenge),
        assert(evaluateOfferLive(doc, offers, rejections, 7) == LiveReady),
        assert(evaluateOfferLive(doc, offers, rejections, 8) == LiveReady),
        stepAcceptOffer(7, Set())
      })
      .then(all {
        assert(allInvariants),
        assert(doc.beats.get(3).atUs == 460),
        stepAcceptOffer(6, Set({ kind: OverrideClamp, entityId: 2, facet: Occurrence }))
      })
      .then(all {
        assert(allInvariants),
        assert(offers.get(5).status == OfferInvalidated),
        assert(offers.get(8).status == OfferPending),
        stepAcceptOffer(8, Set())
      })
      .expect(allInvariants and doc.sounds.get(4).endUs == 760)

  run offerGraphChainConflictSupersedeAndUndoTest =
    init
      .then({
        val oSegSplit: QOffer = {
          id: 2,
          batchId: 1,
          scopeKind: ScopeSong,
          dependsOn: List(),
          conflictsWith: Set(),
          supersedes: Set(),
          alternativeGroup: 0,
          ops: List(OpPlaceBoundary({ id: 3, atUs: 500, provKind: POffer, intent: NoIntent, leftSegId: 4, rightSegId: 5 })),
          challenges: Set(),
          readRevisions: Map(1 -> doc.segments.get(1).rev),
          status: OfferPending,
          resolvedByOfferId: 0,
        }
        val oSegAlt: QOffer = {
          id: 6,
          batchId: 1,
          scopeKind: ScopeSong,
          dependsOn: List(),
          conflictsWith: Set(),
          supersedes: Set(),
          alternativeGroup: 0,
          ops: List(OpPlaceBoundary({ id: 7, atUs: 600, provKind: POffer, intent: NoIntent, leftSegId: 8, rightSegId: 9 })),
          challenges: Set(),
          readRevisions: Map(1 -> doc.segments.get(1).rev),
          status: OfferPending,
          resolvedByOfferId: 0,
        }
        val oBeatDep: QOffer = {
          id: 10,
          batchId: 1,
          scopeKind: ScopeSegment,
          dependsOn: List(2),
          conflictsWith: Set(),
          supersedes: Set(),
          alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: 11, atUs: 750, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(),
          readRevisions: Map(),
          status: OfferPending,
          resolvedByOfferId: 0,
        }
        stepPublishOfferBatch(List(oSegSplit, oSegAlt, oBeatDep), 10)
      })
      .then(all {
        assert(allInvariants),
        assert(offers.get(2).conflictsWith.contains(6)),
        // Accept dependent offer 10 -> atomically accepts prerequisite 2 + 10 and invalidates peer 6!
        stepAcceptOffer(10, Set())
      })
      .then(all {
        assert(allInvariants),
        assert(offers.get(2).status == OfferAccepted),
        assert(offers.get(10).status == OfferAccepted),
        assert(offers.get(6).status == OfferInvalidated),
        assert(doc.boundaries.keys().contains(3)),
        assert(doc.beats.keys().contains(11)),
        // Retract (undo) tx 1 -> restores offers 2, 10, AND invalidated peer 6 back to OfferPending!
        stepRetract(1)
      })
      .then(all {
        assert(allInvariants),
        assert(offers.get(2).status == OfferPending),
        assert(offers.get(10).status == OfferPending),
        assert(offers.get(6).status == OfferPending),
        assert(not(doc.boundaries.keys().contains(3))),
        // Unretract (redo) tx 1 -> re-accepts 2 & 10 and re-invalidates 6!
        stepUnretract(1)
      })
      .then(all {
        assert(allInvariants),
        assert(offers.get(2).status == OfferAccepted),
        assert(offers.get(6).status == OfferInvalidated),
        // Publish oGen1 (12) + dependent oDep (14), then supersede oGen1 with oGen2 (15), and reject a root offer (17 -> 18)
        val oGen1: QOffer = {
          id: 12, batchId: 2, scopeKind: ScopeSpan, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: 13, atUs: 200, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(), readRevisions: Map(), status: OfferPending, resolvedByOfferId: 0,
        }
        val oDepOnGen1: QOffer = {
          id: 14, batchId: 2, scopeKind: ScopeSpan, dependsOn: List(12), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: 15, atUs: 300, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(), readRevisions: Map(), status: OfferPending, resolvedByOfferId: 0,
        }
        val oRejRoot: QOffer = {
          id: 16, batchId: 2, scopeKind: ScopeSpan, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: 17, atUs: 350, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(), readRevisions: Map(), status: OfferPending, resolvedByOfferId: 0,
        }
        val oRejChild: QOffer = {
          id: 18, batchId: 2, scopeKind: ScopeSpan, dependsOn: List(16), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: 19, atUs: 400, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(), readRevisions: Map(), status: OfferPending, resolvedByOfferId: 0,
        }
        stepPublishOfferBatch(List(oGen1, oDepOnGen1, oRejRoot, oRejChild), 8)
      })
      .then({
        val oGen2: QOffer = {
          id: 20, batchId: 3, scopeKind: ScopeSpan, dependsOn: List(), conflictsWith: Set(), supersedes: Set(12), alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: 21, atUs: 210, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(), readRevisions: Map(), status: OfferPending, resolvedByOfferId: 0,
        }
        stepPublishOfferBatch(List(oGen2), 2)
      })
      .then(all {
        assert(allInvariants),
        assert(offers.get(12).status == OfferSuperseded),
        assert(evaluateOfferLive(doc, offers, rejections, 14) == LiveBlockedByDep),
        stepRejectOffer(16)
      })
      .expect(
        allInvariants
        and offers.get(16).status == OfferRejected
        and offers.get(18).status == OfferInvalidated
      )

  run selectiveRetractUnretractOrphanAndKeepTest =
    init
      .then(stepPlaceSound(100, 300, false))
      .then(stepPlaceBeat(200, ClampIntent))
      .then(stepCompoundMoveDependentBeatAndSound(3, 2, 220, 340))
      .then(stepPlaceBoundary(500))
      .then(stepKeepSegment(5, true))
      .then(all {
        // User edit inside Keep segment [0, 500] does NOT strip Approval!
        assert(doc.segments.get(5).approved),
        stepMoveBeat(3, 240)
      })
      .then(all {
        assert(allInvariants),
        assert(doc.segments.get(5).approved),
        // Splitting a Keep segment preserves Approval on both child segments!
        stepPlaceBoundary(350)
      })
      .then(all {
        assert(allInvariants),
        assert(doc.segments.get(8).approved and doc.segments.get(9).approved),
        // Merging two Keep segments preserves Approval on merged segment!
        stepRemoveBoundary(7)
      })
      .then(all {
        assert(allInvariants),
        assert(doc.segments.get(10).approved),
        // Retract tx 2 (created beat 3) -> tx 3 (compound) & tx 6 (moveBeat 3) become orphaned, sound 2 returns to 300!
        stepRetract(2)
      })
      .then(all {
        assert(allInvariants),
        assert(orphanedTxIds.contains(3) and orphanedTxIds.contains(6)),
        assert(doc.sounds.get(2).endUs == 300),
        // Unretract tx 2 -> restores beat 3 AND un-orphans tx 3 & tx 6 cleanly!
        stepUnretract(2)
      })
      .expect(
        allInvariants
        and orphanedTxIds.size() == 0
        and doc.beats.get(3).atUs == 240
        and doc.sounds.get(2).endUs == 340
      )

  run decoupledRevisionsAndBeatToUnbeatTest =
    init
      .then(stepPlaceBoundary(500))
      .then(all {
        assert(allInvariants),
        assert(doc.revs.segmentationRev == 1 and doc.revs.pulseRev == 0 and doc.revs.soundsRev == 0 and doc.revs.offersRev == 0),
        stepPlaceBeat(250, ClampIntent)
      })
      .then(all {
        assert(allInvariants),
        assert(doc.revs.pulseRev == 1 and doc.revs.segmentationRev == 1 and doc.revs.soundsRev == 0),
        stepPlaceSound(600, 800, false)
      })
      .then(all {
        assert(allInvariants),
        assert(doc.revs.soundsRev == 1 and doc.revs.segmentationRev == 1 and doc.revs.pulseRev == 1),
        stepBeatToUnbeat(5)
      })
      .then(all {
        assert(allInvariants),
        assert(doc.unbeats.get(7).replacesBeatId == 5),
        assert(doc.revs.pulseRev == 2 and doc.revs.segmentationRev == 1 and doc.revs.soundsRev == 1),
        stepKeepSpan(100, 400)
      })
      .expect(
        allInvariants
        and doc.revs.segmentationRev == 2
        and doc.revs.pulseRev == 2
        and doc.revs.soundsRev == 1
        and doc.revs.offersRev == 0
      )

  run schedulerStampCacheAndSharedEvidenceTest =
    init
      .then(stepSchedEnqueue(HeavyRecompute))
      .then(stepSchedEnqueue(MicroAssist))
      .then(all {
        assert(sched.inFlightNodes.contains(Evidence)),
        stepSchedCancel(HeavyRecompute)
      })
      .then(all {
        assert(allInvariants),
        assert(sched.inFlightNodes.contains(Evidence)),
        stepSchedCompleteNode(Evidence)
      })
      .then(all {
        assert(allInvariants),
        assert(sched.inFlightNodes.contains(Landmarks)),
        assert(not(sched.inFlightNodes.contains(Progression))),
        stepSchedCompleteNode(Landmarks)
      })
      .then(all {
        assert(allInvariants),
        assert(sched.publishedRuns.contains({ lane: MicroAssist, gen: 1 })),
        // Now run HeavyRecompute to completion so all 6 nodes are cached
        stepSchedEnqueue(HeavyRecompute)
      })
      .then(stepSchedCompleteNode(SoundsNode))
      .then(stepSchedCompleteNode(SegmentationNode))
      .then(stepSchedCompleteNode(Progression))
      .then(stepSchedCompleteNode(Propagation))
      .then(all {
        assert(allInvariants),
        assert(isNodeCached(sched, docStateStamp(doc), Evidence)),
        assert(isNodeCached(sched, docStateStamp(doc), Landmarks)),
        assert(isNodeCached(sched, docStateStamp(doc), Progression)),
        // Edit a beat -> invalidates state-dependent nodes (Segmentation, Progression, Propagation) while Evidence & Landmarks stay cached!
        stepPlaceBeat(300, ClampIntent)
      })
      .then(all {
        assert(allInvariants),
        assert(isNodeCached(sched, docStateStamp(doc), Evidence)),
        assert(isNodeCached(sched, docStateStamp(doc), Landmarks)),
        assert(not(isNodeCached(sched, docStateStamp(doc), SegmentationNode))),
        assert(not(isNodeCached(sched, docStateStamp(doc), Progression))),
        stepSchedStaleComplete(HeavyRecompute, 0)
      })
      .then(all {
        assert(allInvariants),
        assert(sched.fencedDropCount == 1),
        stepSchedDispose
      })
      .expect(allInvariants and sched.disposed and not(isNodeCached(sched, docStateStamp(doc), Evidence)))
}

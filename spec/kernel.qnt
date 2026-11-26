module kernel {
  import scheduler.* from "./scheduler"

  type Origin = Import | Model | Rule | User
  type VerdictState = Unverified | Placed | Adjusted | Confirmed
  type SoundFacet = Occurrence | Anchor | Voice | SpanFacet
  type SegRegime = Auto | FreeRegime | BreakRegime
  type SegKinematics = Steady | Ramp | Rubato | UnknownKin
  type SpanPolicy = KeepPolicy | FreePolicy
  type ChallengeKind = ConfirmReplacement | ClearVerdict
  type OfferStatus = OfferPending | OfferAccepted | OfferSuperseded | OfferRejected
  type TargetKind = TBeat | TUnbeat | TBoundary | TSound

  type QBeat = {
    id: int,
    atUs: int,
    origin: Origin,
    verdict: VerdictState,
    boundSoundId: int,
    rev: int,
  }

  type QUnbeat = {
    id: int,
    atUs: int,
    origin: Origin,
    verdict: VerdictState,
    replacesBeatId: int,
    rev: int,
  }

  type QSound = {
    id: int,
    startUs: int,
    endUs: int,
    endEstimated: bool,
    origin: Origin,
    verifiedFacets: Set[SoundFacet],
    rev: int,
  }

  type QBoundary = {
    id: int,
    atUs: int,
    origin: Origin,
    verdict: VerdictState,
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
    | OpUpsertBeat({ id: int, atUs: int, origin: Origin, verdict: VerdictState, boundSoundId: int })
    | OpRemoveBeat({ id: int })
    | OpBeatToUnbeat({ beatId: int, unbeatId: int, atUs: int, verdict: VerdictState })
    | OpUpsertUnbeat({ id: int, atUs: int, origin: Origin, verdict: VerdictState, replacesBeatId: int })
    | OpUpsertSound({ id: int, startUs: int, endUs: int, endEstimated: bool, origin: Origin, verifiedFacets: Set[SoundFacet] })
    | OpRemoveSound({ id: int })
    | OpPlaceBoundary({ id: int, atUs: int, origin: Origin, verdict: VerdictState, leftSegId: int, rightSegId: int })
    | OpMoveBoundary({ id: int, atUs: int, verdict: VerdictState })
    | OpConfirm({ targetKind: TargetKind, id: int, facet: SoundFacet })
    | OpClearVerdict({ targetKind: TargetKind, id: int, facet: SoundFacet })
    | OpSetSegmentKeep({ id: int, approved: bool, regime: SegRegime, kinematics: SegKinematics })
    | OpUpsertSpan({ id: int, startUs: int, endUs: int, policy: SpanPolicy, approved: bool })

  type QOffer = {
    id: int,
    batchId: int,
    alternativeGroup: int,
    ops: List[QOp],
    challenges: Set[QChallenge],
    readRevisions: int -> int,
    readAudioEpoch: int,
    status: OfferStatus,
  }

  type QRejection = {
    ops: List[QOp],
    readRevisions: int -> int,
    readAudioEpoch: int,
  }

  type QTx = {
    txId: int,
    isOffer: bool,
    offerId: int,
    ops: List[QOp],
    challenges: Set[QChallenge],
    authorizations: Set[QChallenge],
    prereqIds: Set[int],
    createdIds: Set[int],
  }

  type LayerRevs = {
    audioRev: int,
    evidenceRev: int,
    soundsRev: int,
    segmentationRev: int,
    pulseRev: int,
    viewsRev: int,
  }

  type DocSnapshot = {
    durationUs: int,
    audioEpoch: int,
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
    | StepBindAudio({ durationUs: int, rootSegId: int })
    | StepUserTx({ txId: int, label: str, ops: List[QOp], prereqIds: Set[int], createdIds: Set[int] })
    | StepPublishOffers({ offers: List[QOffer] })
    | StepAcceptOffer({ txId: int, offerId: int, authorizations: Set[QChallenge] })
    | StepRejectOffer({ offerId: int })
    | StepRetract({ targetTxId: int })
    | StepSchedEnqueue({ lane: Lane })
    | StepSchedCancel({ lane: Lane })
    | StepSchedCompleteNode({ node: DagNode })
    | StepSchedStaleComplete({ lane: Lane, epoch: int, gen: int })

  pure def removeKey(m: int -> a, k: int): int -> a = {
    m.keys().exclude(Set(k)).mapBy(x => m.get(x))
  }

  pure def isHumanVerified(v: VerdictState): bool = {
    v != Unverified
  }

  pure def advanceLayers(r: LayerRevs, dirtyLevel: int): LayerRevs = {
    // dirtyLevel: 1=audio, 2=evidence, 3=sounds, 4=segmentation, 5=pulse, 6=views
    {
      audioRev: if (dirtyLevel <= 1) r.audioRev + 1 else r.audioRev,
      evidenceRev: if (dirtyLevel <= 2) r.evidenceRev + 1 else r.evidenceRev,
      soundsRev: if (dirtyLevel <= 3) r.soundsRev + 1 else r.soundsRev,
      segmentationRev: if (dirtyLevel <= 4) r.segmentationRev + 1 else r.segmentationRev,
      pulseRev: if (dirtyLevel <= 5) r.pulseRev + 1 else r.pulseRev,
      viewsRev: if (dirtyLevel <= 6) r.viewsRev + 1 else r.viewsRev,
    }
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

  pure def readRevsMatch(doc: DocSnapshot, readEpoch: int, readRevs: int -> int): bool = {
    doc.audioEpoch == readEpoch
    and readRevs.keys().forall(id => entityRev(doc, id) == readRevs.get(id))
  }

  pure def isOfferSuppressed(
    doc: DocSnapshot,
    rejections: Set[QRejection],
    ops: List[QOp]
  ): bool = {
    rejections.exists(r =>
      r.ops == ops and readRevsMatch(doc, r.readAudioEpoch, r.readRevisions)
    )
  }

  pure def reopenOverlappingApprovals(
    doc: DocSnapshot,
    startUs: int,
    endUs: int
  ): { doc: DocSnapshot, touchedSeg: bool } = {
    val hitSegIds = doc.segments.keys().filter(sid => {
      val seg = doc.segments.get(sid)
      seg.approved and seg.startUs <= endUs and startUs <= seg.endUs
    })
    val hitSpanIds = doc.spans.keys().filter(spId => {
      val sp = doc.spans.get(spId)
      sp.approved and sp.policy == KeepPolicy and sp.startUs <= endUs and startUs <= sp.endUs
    })
    val afterSegs = hitSegIds.fold(doc, (acc, sid) => {
      val seg = acc.segments.get(sid)
      {
        ...acc,
        segments: acc.segments.put(sid, { ...seg, approved: false, rev: acc.nextRev }),
        nextRev: acc.nextRev + 1,
      }
    })
    val afterSpans = hitSpanIds.fold(afterSegs, (acc, spId) => {
      val sp = acc.spans.get(spId)
      {
        ...acc,
        spans: acc.spans.put(spId, { ...sp, approved: false, rev: acc.nextRev }),
        nextRev: acc.nextRev + 1,
      }
    })
    { doc: afterSpans, touchedSeg: hitSegIds.size() > 0 or hitSpanIds.size() > 0 }
  }

  pure def hasAuthKind(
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
      and auths.contains(c)
    )
  }

  pure def clearOnlyChallenge(
    challenges: Set[QChallenge],
    auths: Set[QChallenge],
    entityId: int,
    facet: SoundFacet,
    ignoreFacet: bool
  ): bool = {
    hasAuthKind(challenges, auths, ClearVerdict, entityId, facet, ignoreFacet)
    and not(hasAuthKind(challenges, auths, ConfirmReplacement, entityId, facet, ignoreFacet))
  }

  pure def applySingleOp(
    state: { ok: bool, doc: DocSnapshot, minDirty: int },
    op: QOp,
    isUser: bool,
    challenges: Set[QChallenge],
    auths: Set[QChallenge]
  ): { ok: bool, doc: DocSnapshot, minDirty: int } = {
    if (not(state.ok)) {
      state
    } else {
      val d = state.doc
      match op {
        | OpUpsertBeat(p) => {
          val validPos = 0 <= p.atUs and p.atUs <= d.durationUs
          val validSound = p.boundSoundId == 0 or d.sounds.keys().contains(p.boundSoundId)
          val idOk =
            if (d.beats.keys().contains(p.id)) true
            else not(activeIds(d).contains(p.id)) and not(d.retiredIds.contains(p.id))
          if (not(validPos and validSound and idOk)) {
            { ...state, ok: false }
          } else {
            val existed = d.beats.keys().contains(p.id)
            val prevVerdict = if (existed) d.beats.get(p.id).verdict else Unverified
            val mod = existed and (d.beats.get(p.id).atUs != p.atUs or d.beats.get(p.id).boundSoundId != p.boundSoundId)
            val cleared = not(isUser) and mod and isHumanVerified(prevVerdict) and clearOnlyChallenge(challenges, auths, p.id, Occurrence, true)
            val nextVerdict = if (p.verdict != Unverified) p.verdict else if (cleared) Unverified else prevVerdict
            val updatedBeat: QBeat = {
              id: p.id,
              atUs: p.atUs,
              origin: p.origin,
              verdict: nextVerdict,
              boundSoundId: p.boundSoundId,
              rev: d.nextRev,
            }
            val d1 = { ...d, beats: d.beats.put(p.id, updatedBeat), nextRev: d.nextRev + 1 }
            val rPrev = if (isUser and existed and d.beats.get(p.id).atUs != p.atUs) reopenOverlappingApprovals(d1, d.beats.get(p.id).atUs, d.beats.get(p.id).atUs) else { doc: d1, touchedSeg: false }
            val reopened = if (isUser) reopenOverlappingApprovals(rPrev.doc, p.atUs, p.atUs) else { doc: d1, touchedSeg: false }
            val touched = rPrev.touchedSeg or reopened.touchedSeg
            val lvl = if (touched and 4 < state.minDirty) 4 else if (5 < state.minDirty) 5 else state.minDirty
            { ok: true, doc: reopened.doc, minDirty: lvl }
          }
        }
        | OpRemoveBeat(p) => {
          if (not(d.beats.keys().contains(p.id))) {
            { ...state, ok: false }
          } else {
            val b = d.beats.get(p.id)
            val d1 = {
              ...d,
              beats: removeKey(d.beats, p.id),
              retiredIds: d.retiredIds.union(Set(p.id)),
            }
            val reopened = if (isUser) reopenOverlappingApprovals(d1, b.atUs, b.atUs) else { doc: d1, touchedSeg: false }
            val lvl = if (reopened.touchedSeg and 4 < state.minDirty) 4 else if (5 < state.minDirty) 5 else state.minDirty
            { ok: true, doc: reopened.doc, minDirty: lvl }
          }
        }
        | OpBeatToUnbeat(p) => {
          val existsBeat = d.beats.keys().contains(p.beatId)
          val freshUnbeat = not(activeIds(d).contains(p.unbeatId)) and not(d.retiredIds.contains(p.unbeatId)) and p.unbeatId != p.beatId
          val validPos = 0 <= p.atUs and p.atUs <= d.durationUs
          if (not(existsBeat and freshUnbeat and validPos)) {
            { ...state, ok: false }
          } else {
            val u: QUnbeat = {
              id: p.unbeatId,
              atUs: p.atUs,
              origin: User,
              verdict: p.verdict,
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
            val reopened = if (isUser) reopenOverlappingApprovals(d1, p.atUs, p.atUs) else { doc: d1, touchedSeg: false }
            val lvl = if (reopened.touchedSeg and 4 < state.minDirty) 4 else if (5 < state.minDirty) 5 else state.minDirty
            { ok: true, doc: reopened.doc, minDirty: lvl }
          }
        }
        | OpUpsertUnbeat(p) => {
          val validPos = 0 <= p.atUs and p.atUs <= d.durationUs
          val idOk =
            if (d.unbeats.keys().contains(p.id)) true
            else not(activeIds(d).contains(p.id)) and not(d.retiredIds.contains(p.id))
          if (not(validPos and idOk)) {
            { ...state, ok: false }
          } else {
            val existed = d.unbeats.keys().contains(p.id)
            val prevVerdict = if (existed) d.unbeats.get(p.id).verdict else Unverified
            val prevReplaces = if (existed) d.unbeats.get(p.id).replacesBeatId else p.replacesBeatId
            val cleared = not(isUser) and existed and d.unbeats.get(p.id).atUs != p.atUs and isHumanVerified(prevVerdict) and clearOnlyChallenge(challenges, auths, p.id, Occurrence, true)
            val u: QUnbeat = {
              id: p.id,
              atUs: p.atUs,
              origin: p.origin,
              verdict: if (p.verdict != Unverified) p.verdict else if (cleared) Unverified else prevVerdict,
              replacesBeatId: prevReplaces,
              rev: d.nextRev,
            }
            val d1 = { ...d, unbeats: d.unbeats.put(p.id, u), nextRev: d.nextRev + 1 }
            val rPrev = if (isUser and existed and d.unbeats.get(p.id).atUs != p.atUs) reopenOverlappingApprovals(d1, d.unbeats.get(p.id).atUs, d.unbeats.get(p.id).atUs) else { doc: d1, touchedSeg: false }
            val reopened = if (isUser) reopenOverlappingApprovals(rPrev.doc, p.atUs, p.atUs) else { doc: d1, touchedSeg: false }
            val touched = rPrev.touchedSeg or reopened.touchedSeg
            val lvl = if (touched and 4 < state.minDirty) 4 else if (5 < state.minDirty) 5 else state.minDirty
            { ok: true, doc: reopened.doc, minDirty: lvl }
          }
        }
        | OpUpsertSound(p) => {
          val validRange = 0 <= p.startUs and p.startUs < p.endUs and p.endUs <= d.durationUs
          val idOk =
            if (d.sounds.keys().contains(p.id)) true
            else not(activeIds(d).contains(p.id)) and not(d.retiredIds.contains(p.id))
          if (not(validRange and idOk)) {
            { ...state, ok: false }
          } else {
            val existed = d.sounds.keys().contains(p.id)
            val prevFacets = if (existed) d.sounds.get(p.id).verifiedFacets else Set()
            val survivedFacets =
              if (not(isUser) and existed) {
                val prevS = d.sounds.get(p.id)
                prevFacets.filter(f => {
                  val fMod =
                    if (f == Anchor or f == Occurrence) p.startUs != prevS.startUs
                    else if (f == SpanFacet) (p.endUs != prevS.endUs or p.endEstimated != prevS.endEstimated)
                    else false
                  not(fMod and not(p.verifiedFacets.contains(f)) and clearOnlyChallenge(challenges, auths, p.id, f, false))
                })
              } else prevFacets
            val s: QSound = {
              id: p.id,
              startUs: p.startUs,
              endUs: p.endUs,
              endEstimated: p.endEstimated,
              origin: p.origin,
              verifiedFacets: survivedFacets.union(p.verifiedFacets),
              rev: d.nextRev,
            }
            val d1 = { ...d, sounds: d.sounds.put(p.id, s), nextRev: d.nextRev + 1 }
            val rPrev = if (isUser and existed and (d.sounds.get(p.id).startUs != p.startUs or d.sounds.get(p.id).endUs != p.endUs)) reopenOverlappingApprovals(d1, d.sounds.get(p.id).startUs, d.sounds.get(p.id).endUs) else { doc: d1, touchedSeg: false }
            val reopened = if (isUser) reopenOverlappingApprovals(rPrev.doc, p.startUs, p.endUs) else { doc: d1, touchedSeg: false }
            val lvl = if (3 < state.minDirty) 3 else state.minDirty
            { ok: true, doc: reopened.doc, minDirty: lvl }
          }
        }
        | OpRemoveSound(p) => {
          if (not(d.sounds.keys().contains(p.id))) {
            { ...state, ok: false }
          } else {
            val snd = d.sounds.get(p.id)
            val d1 = {
              ...d,
              sounds: removeKey(d.sounds, p.id),
              retiredIds: d.retiredIds.union(Set(p.id)),
            }
            val reopened = if (isUser) reopenOverlappingApprovals(d1, snd.startUs, snd.endUs) else { doc: d1, touchedSeg: false }
            val lvl = if (3 < state.minDirty) 3 else state.minDirty
            { ok: true, doc: reopened.doc, minDirty: lvl }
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
          if (not(interior and noDupCut and idsFresh and matchingSegs.size() == 1)) {
            { ...state, ok: false }
          } else {
            val hostId = matchingSegs.fold(0, (_, x) => x)
            val host = d.segments.get(hostId)
            val bnd: QBoundary = {
              id: p.id,
              atUs: p.atUs,
              origin: p.origin,
              verdict: p.verdict,
              rev: d.nextRev,
            }
            val leftSeg: QSegment = {
              id: p.leftSegId,
              startUs: host.startUs,
              endUs: p.atUs,
              regime: host.regime,
              kinematics: host.kinematics,
              approved: false,
              rev: d.nextRev + 1,
            }
            val rightSeg: QSegment = {
              id: p.rightSegId,
              startUs: p.atUs,
              endUs: host.endUs,
              regime: host.regime,
              kinematics: host.kinematics,
              approved: false,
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
            val reopened = if (isUser) reopenOverlappingApprovals(d1, p.atUs, p.atUs) else { doc: d1, touchedSeg: false }
            val lvl = if (4 < state.minDirty) 4 else state.minDirty
            { ok: true, doc: reopened.doc, minDirty: lvl }
          }
        }
        | OpMoveBoundary(p) => {
          if (not(d.boundaries.keys().contains(p.id))) {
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
              if (not(lSeg.startUs < p.atUs and p.atUs < rSeg.endUs)) {
                { ...state, ok: false }
              } else if (p.atUs == bnd.atUs) {
                state
              } else {
                val cleared = not(isUser) and isHumanVerified(bnd.verdict) and clearOnlyChallenge(challenges, auths, p.id, Occurrence, true)
                val nextVerdict = if (p.verdict != Unverified) p.verdict else if (cleared) Unverified else bnd.verdict
                val nextSegs = d.segments
                  .put(lId, { ...lSeg, endUs: p.atUs, approved: if (isUser) false else lSeg.approved, rev: d.nextRev + 1 })
                  .put(rId, { ...rSeg, startUs: p.atUs, approved: if (isUser) false else rSeg.approved, rev: d.nextRev + 2 })
                val d1 = {
                  ...d,
                  boundaries: d.boundaries.put(p.id, { ...bnd, atUs: p.atUs, verdict: nextVerdict, rev: d.nextRev }),
                  segments: nextSegs,
                  nextRev: d.nextRev + 3,
                }
                val minT = if (p.atUs < bnd.atUs) p.atUs else bnd.atUs
                val maxT = if (p.atUs > bnd.atUs) p.atUs else bnd.atUs
                val reopened = if (isUser) reopenOverlappingApprovals(d1, minT, maxT) else { doc: d1, touchedSeg: false }
                val lvl = if (4 < state.minDirty) 4 else state.minDirty
                { ok: true, doc: reopened.doc, minDirty: lvl }
              }
            }
          }
        }
        | OpConfirm(p) => {
          match p.targetKind {
            | TBeat =>
              if (not(d.beats.keys().contains(p.id))) { ...state, ok: false }
              else {
                val b = d.beats.get(p.id)
                val d1 = { ...d, beats: d.beats.put(p.id, { ...b, verdict: Confirmed, rev: d.nextRev }), nextRev: d.nextRev + 1 }
                { ok: true, doc: d1, minDirty: if (5 < state.minDirty) 5 else state.minDirty }
              }
            | TUnbeat =>
              if (not(d.unbeats.keys().contains(p.id))) { ...state, ok: false }
              else {
                val u = d.unbeats.get(p.id)
                val d1 = { ...d, unbeats: d.unbeats.put(p.id, { ...u, verdict: Confirmed, rev: d.nextRev }), nextRev: d.nextRev + 1 }
                { ok: true, doc: d1, minDirty: if (5 < state.minDirty) 5 else state.minDirty }
              }
            | TBoundary =>
              if (not(d.boundaries.keys().contains(p.id))) { ...state, ok: false }
              else {
                val bnd = d.boundaries.get(p.id)
                val d1 = { ...d, boundaries: d.boundaries.put(p.id, { ...bnd, verdict: Confirmed, rev: d.nextRev }), nextRev: d.nextRev + 1 }
                { ok: true, doc: d1, minDirty: if (4 < state.minDirty) 4 else state.minDirty }
              }
            | TSound =>
              if (not(d.sounds.keys().contains(p.id))) { ...state, ok: false }
              else {
                val s = d.sounds.get(p.id)
                val nextEndEst = if (p.facet == SpanFacet) false else s.endEstimated
                val d1 = {
                  ...d,
                  sounds: d.sounds.put(p.id, {
                    ...s,
                    endEstimated: nextEndEst,
                    verifiedFacets: s.verifiedFacets.union(Set(p.facet)),
                    rev: d.nextRev,
                  }),
                  nextRev: d.nextRev + 1,
                }
                { ok: true, doc: d1, minDirty: if (3 < state.minDirty) 3 else state.minDirty }
              }
          }
        }
        | OpClearVerdict(p) => {
          match p.targetKind {
            | TBeat =>
              if (not(d.beats.keys().contains(p.id))) { ...state, ok: false }
              else {
                val b = d.beats.get(p.id)
                val d1 = { ...d, beats: d.beats.put(p.id, { ...b, verdict: Unverified, rev: d.nextRev }), nextRev: d.nextRev + 1 }
                { ok: true, doc: d1, minDirty: if (5 < state.minDirty) 5 else state.minDirty }
              }
            | TUnbeat =>
              if (not(d.unbeats.keys().contains(p.id))) { ...state, ok: false }
              else {
                val u = d.unbeats.get(p.id)
                val d1 = { ...d, unbeats: d.unbeats.put(p.id, { ...u, verdict: Unverified, rev: d.nextRev }), nextRev: d.nextRev + 1 }
                { ok: true, doc: d1, minDirty: if (5 < state.minDirty) 5 else state.minDirty }
              }
            | TBoundary =>
              if (not(d.boundaries.keys().contains(p.id))) { ...state, ok: false }
              else {
                val bnd = d.boundaries.get(p.id)
                val d1 = { ...d, boundaries: d.boundaries.put(p.id, { ...bnd, verdict: Unverified, rev: d.nextRev }), nextRev: d.nextRev + 1 }
                { ok: true, doc: d1, minDirty: if (4 < state.minDirty) 4 else state.minDirty }
              }
            | TSound =>
              if (not(d.sounds.keys().contains(p.id))) { ...state, ok: false }
              else {
                val s = d.sounds.get(p.id)
                val d1 = {
                  ...d,
                  sounds: d.sounds.put(p.id, {
                    ...s,
                    verifiedFacets: s.verifiedFacets.exclude(Set(p.facet)),
                    rev: d.nextRev,
                  }),
                  nextRev: d.nextRev + 1,
                }
                { ok: true, doc: d1, minDirty: if (3 < state.minDirty) 3 else state.minDirty }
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
            { ok: true, doc: d1, minDirty: if (4 < state.minDirty) 4 else state.minDirty }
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
            { ok: true, doc: d1, minDirty: if (4 < state.minDirty) 4 else state.minDirty }
          }
        }
      }
    }
  }

  pure def checkOfferAuthority(before: DocSnapshot, after: DocSnapshot): bool = {
    val beatsAuth = after.beats.keys().forall(id => {
      val nb = after.beats.get(id)
      val existed = before.beats.keys().contains(id)
      (nb.origin == User implies (existed and before.beats.get(id).origin == User))
      and (isHumanVerified(nb.verdict) implies (existed and isHumanVerified(before.beats.get(id).verdict)))
    })
    val unbeatsAuth = after.unbeats.keys().forall(id => {
      val nu = after.unbeats.get(id)
      val existed = before.unbeats.keys().contains(id)
      (nu.origin == User implies (existed and before.unbeats.get(id).origin == User))
      and (isHumanVerified(nu.verdict) implies (existed and isHumanVerified(before.unbeats.get(id).verdict)))
    })
    val bndsAuth = after.boundaries.keys().forall(id => {
      val nb = after.boundaries.get(id)
      val existed = before.boundaries.keys().contains(id)
      (nb.origin == User implies (existed and before.boundaries.get(id).origin == User))
      and (isHumanVerified(nb.verdict) implies (existed and isHumanVerified(before.boundaries.get(id).verdict)))
    })
    val soundsAuth = after.sounds.keys().forall(id => {
      val ns = after.sounds.get(id)
      val existed = before.sounds.keys().contains(id)
      (ns.origin == User implies (existed and before.sounds.get(id).origin == User))
      and ns.verifiedFacets.forall(f => existed and before.sounds.get(id).verifiedFacets.contains(f))
    })
    val segsAuth = after.segments.keys().forall(id =>
      after.segments.get(id).approved implies (before.segments.keys().contains(id) and before.segments.get(id).approved)
    )
    val spansAuth = after.spans.keys().forall(id =>
      after.spans.get(id).approved implies (before.spans.keys().contains(id) and before.spans.get(id).approved)
    )
    before.audioEpoch == after.audioEpoch and beatsAuth and unbeatsAuth and bndsAuth and soundsAuth and segsAuth and spansAuth
  }

  pure def authOk(
    challenges: Set[QChallenge],
    auths: Set[QChallenge],
    id: int,
    afterVerified: bool,
    f: SoundFacet,
    ignoreFacet: bool
  ): bool = {
    hasAuthKind(challenges, auths, ConfirmReplacement, id, f, ignoreFacet)
    or (not(afterVerified) and hasAuthKind(challenges, auths, ClearVerdict, id, f, ignoreFacet))
  }

  // Postcondition Law 1: Unchallenged human Verdict & SoundFacet invariance on offer commits
  pure def checkVerdictProtection(
    before: DocSnapshot,
    after: DocSnapshot,
    challenges: Set[QChallenge],
    auths: Set[QChallenge]
  ): bool = {
    val beatsOk = before.beats.keys().forall(id => {
      val b = before.beats.get(id)
      if (not(isHumanVerified(b.verdict))) true
      else {
        val afterEx = after.beats.keys().contains(id)
        val unchanged =
          afterEx
          and after.beats.get(id).atUs == b.atUs
          and after.beats.get(id).boundSoundId == b.boundSoundId
          and after.beats.get(id).verdict == b.verdict
        unchanged or authOk(challenges, auths, id, afterEx and isHumanVerified(after.beats.get(id).verdict), Occurrence, true)
      }
    })
    val unbeatsOk = before.unbeats.keys().forall(id => {
      val u = before.unbeats.get(id)
      if (not(isHumanVerified(u.verdict))) true
      else {
        val afterEx = after.unbeats.keys().contains(id)
        val unchanged =
          afterEx
          and after.unbeats.get(id).atUs == u.atUs
          and after.unbeats.get(id).verdict == u.verdict
        unchanged or authOk(challenges, auths, id, afterEx and isHumanVerified(after.unbeats.get(id).verdict), Occurrence, true)
      }
    })
    val boundsOk = before.boundaries.keys().forall(id => {
      val bnd = before.boundaries.get(id)
      if (not(isHumanVerified(bnd.verdict))) true
      else {
        val afterEx = after.boundaries.keys().contains(id)
        val unchanged =
          afterEx
          and after.boundaries.get(id).atUs == bnd.atUs
          and after.boundaries.get(id).verdict == bnd.verdict
        unchanged or authOk(challenges, auths, id, afterEx and isHumanVerified(after.boundaries.get(id).verdict), Occurrence, true)
      }
    })
    val soundsOk = before.sounds.keys().forall(id => {
      val s = before.sounds.get(id)
      if (s.verifiedFacets.size() == 0) true
      else if (not(after.sounds.keys().contains(id))) {
        s.verifiedFacets.forall(f => authOk(challenges, auths, id, false, f, false))
      } else {
        val a = after.sounds.get(id)
        val anchorOk =
          if (s.verifiedFacets.contains(Anchor) or s.verifiedFacets.contains(Occurrence)) {
            (a.startUs == s.startUs and a.verifiedFacets.contains(Anchor) == s.verifiedFacets.contains(Anchor) and a.verifiedFacets.contains(Occurrence) == s.verifiedFacets.contains(Occurrence))
            or (
              (not(s.verifiedFacets.contains(Anchor)) or authOk(challenges, auths, id, a.verifiedFacets.contains(Anchor), Anchor, false))
              and (not(s.verifiedFacets.contains(Occurrence)) or authOk(challenges, auths, id, a.verifiedFacets.contains(Occurrence), Occurrence, false))
            )
          } else true
        val spanOk =
          if (s.verifiedFacets.contains(SpanFacet)) {
            (a.endUs == s.endUs and a.endEstimated == s.endEstimated and a.verifiedFacets.contains(SpanFacet))
            or authOk(challenges, auths, id, a.verifiedFacets.contains(SpanFacet), SpanFacet, false)
          } else true
        val voiceOk =
          if (s.verifiedFacets.contains(Voice)) {
            a.verifiedFacets.contains(Voice)
            or authOk(challenges, auths, id, a.verifiedFacets.contains(Voice), Voice, false)
          } else true
        anchorOk and spanOk and voiceOk
      }
    })
    checkOfferAuthority(before, after) and beatsOk and unbeatsOk and boundsOk and soundsOk
  }

  // Postcondition Law 2: Keep musical-projection invariance on offer commits
  pure def sameIntervalProjection(
    before: DocSnapshot,
    after: DocSnapshot,
    kStart: int,
    kEnd: int
  ): bool = {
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

  pure def checkKeepProjection(before: DocSnapshot, after: DocSnapshot): bool = {
    val segsOk = before.segments.keys().forall(sid => {
      val seg = before.segments.get(sid)
      if (not(seg.approved)) true
      else {
        after.segments.keys().contains(sid)
        and after.segments.get(sid).approved
        and after.segments.get(sid).startUs == seg.startUs
        and after.segments.get(sid).endUs == seg.endUs
        and sameIntervalProjection(before, after, seg.startUs, seg.endUs)
      }
    })
    val spansOk = before.spans.keys().forall(spId => {
      val sp = before.spans.get(spId)
      if (not(sp.approved and sp.policy == KeepPolicy)) true
      else {
        after.spans.keys().contains(spId)
        and after.spans.get(spId).approved
        and after.spans.get(spId).policy == KeepPolicy
        and after.spans.get(spId).startUs == sp.startUs
        and after.spans.get(spId).endUs == sp.endUs
        and sameIntervalProjection(before, after, sp.startUs, sp.endUs)
      }
    })
    segsOk and spansOk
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

  pure def applyTxToDoc(doc: DocSnapshot, tx: QTx): { ok: bool, doc: DocSnapshot, minDirty: int } = {
    val prereqsExist = tx.prereqIds.forall(id => activeIds(doc).contains(id))
    if (not(prereqsExist)) {
      { ok: false, doc: doc, minDirty: 7 }
    } else {
      val res = tx.ops.foldl({ ok: true, doc: doc, minDirty: 7 }, (st, op) =>
        applySingleOp(st, op, not(tx.isOffer), tx.challenges, tx.authorizations)
      )
      if (not(res.ok)) {
        { ok: false, doc: doc, minDirty: 7 }
      } else if (not(checkPartitionAndIdIntegrity(res.doc))) {
        { ok: false, doc: doc, minDirty: 7 }
      } else if (tx.isOffer) {
        val lawsOk =
          checkVerdictProtection(doc, res.doc, tx.challenges, tx.authorizations)
          and checkKeepProjection(doc, res.doc)
        if (lawsOk) res else { ok: false, doc: doc, minDirty: 7 }
      } else {
        res
      }
    }
  }

  pure def makeSeedDoc(duration: int, epoch: int, rootSegId: int, baseRevs: LayerRevs, startRev: int): DocSnapshot = {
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
      audioEpoch: epoch,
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

  pure def harmonizeMonotonicEntityRevs(prev: DocSnapshot, replayed: DocSnapshot): DocSnapshot = {
    val r0 = prev.nextRev
    val bRes = replayed.beats.keys().fold({ m: replayed.beats, rev: r0 }, (acc, id) => {
      val cur = acc.m.get(id)
      val same = prev.beats.keys().contains(id)
        and prev.beats.get(id).atUs == cur.atUs
        and prev.beats.get(id).verdict == cur.verdict
        and prev.beats.get(id).boundSoundId == cur.boundSoundId
      if (same) { m: acc.m.put(id, { ...cur, rev: prev.beats.get(id).rev }), rev: acc.rev }
      else { m: acc.m.put(id, { ...cur, rev: acc.rev }), rev: acc.rev + 1 }
    })
    val uRes = replayed.unbeats.keys().fold({ m: replayed.unbeats, rev: bRes.rev }, (acc, id) => {
      val cur = acc.m.get(id)
      val same = prev.unbeats.keys().contains(id)
        and prev.unbeats.get(id).atUs == cur.atUs
        and prev.unbeats.get(id).verdict == cur.verdict
        and prev.unbeats.get(id).replacesBeatId == cur.replacesBeatId
      if (same) { m: acc.m.put(id, { ...cur, rev: prev.unbeats.get(id).rev }), rev: acc.rev }
      else { m: acc.m.put(id, { ...cur, rev: acc.rev }), rev: acc.rev + 1 }
    })
    val sRes = replayed.sounds.keys().fold({ m: replayed.sounds, rev: uRes.rev }, (acc, id) => {
      val cur = acc.m.get(id)
      val same = prev.sounds.keys().contains(id)
        and prev.sounds.get(id).startUs == cur.startUs
        and prev.sounds.get(id).endUs == cur.endUs
        and prev.sounds.get(id).endEstimated == cur.endEstimated
        and prev.sounds.get(id).verifiedFacets == cur.verifiedFacets
      if (same) { m: acc.m.put(id, { ...cur, rev: prev.sounds.get(id).rev }), rev: acc.rev }
      else { m: acc.m.put(id, { ...cur, rev: acc.rev }), rev: acc.rev + 1 }
    })
    val bndRes = replayed.boundaries.keys().fold({ m: replayed.boundaries, rev: sRes.rev }, (acc, id) => {
      val cur = acc.m.get(id)
      val same = prev.boundaries.keys().contains(id)
        and prev.boundaries.get(id).atUs == cur.atUs
        and prev.boundaries.get(id).verdict == cur.verdict
      if (same) { m: acc.m.put(id, { ...cur, rev: prev.boundaries.get(id).rev }), rev: acc.rev }
      else { m: acc.m.put(id, { ...cur, rev: acc.rev }), rev: acc.rev + 1 }
    })
    val segRes = replayed.segments.keys().fold({ m: replayed.segments, rev: bndRes.rev }, (acc, id) => {
      val cur = acc.m.get(id)
      val same = prev.segments.keys().contains(id)
        and prev.segments.get(id).startUs == cur.startUs
        and prev.segments.get(id).endUs == cur.endUs
        and prev.segments.get(id).regime == cur.regime
        and prev.segments.get(id).kinematics == cur.kinematics
        and prev.segments.get(id).approved == cur.approved
      if (same) { m: acc.m.put(id, { ...cur, rev: prev.segments.get(id).rev }), rev: acc.rev }
      else { m: acc.m.put(id, { ...cur, rev: acc.rev }), rev: acc.rev + 1 }
    })
    val spRes = replayed.spans.keys().fold({ m: replayed.spans, rev: segRes.rev }, (acc, id) => {
      val cur = acc.m.get(id)
      val same = prev.spans.keys().contains(id)
        and prev.spans.get(id).startUs == cur.startUs
        and prev.spans.get(id).endUs == cur.endUs
        and prev.spans.get(id).policy == cur.policy
        and prev.spans.get(id).approved == cur.approved
      if (same) { m: acc.m.put(id, { ...cur, rev: prev.spans.get(id).rev }), rev: acc.rev }
      else { m: acc.m.put(id, { ...cur, rev: acc.rev }), rev: acc.rev + 1 }
    })
    {
      ...replayed,
      beats: bRes.m,
      unbeats: uRes.m,
      sounds: sRes.m,
      boundaries: bndRes.m,
      segments: segRes.m,
      spans: spRes.m,
      nextRev: spRes.rev,
    }
  }

  pure def replayTrace(
    seed: DocSnapshot,
    prevDoc: DocSnapshot,
    txList: List[QTx],
    retracted: Set[int]
  ): { doc: DocSnapshot, orphans: Set[int] } = {
    val allCreated = txList.foldl(Set(), (acc, tx) => acc.union(tx.createdIds))
    val folded = txList.foldl({ doc: seed, orphans: Set(), minDirty: 5 }, (acc, tx) => {
      if (retracted.contains(tx.txId)) {
        acc
      } else {
        val applied = applyTxToDoc(acc.doc, tx)
        if (applied.ok) {
          val lvl = if (applied.minDirty < acc.minDirty) applied.minDirty else acc.minDirty
          { doc: applied.doc, orphans: acc.orphans, minDirty: lvl }
        } else {
          { ...acc, orphans: acc.orphans.union(Set(tx.txId)) }
        }
      }
    })
    val allEverIds = allCreated.union(Set(seed.rootSegId)).union(prevDoc.retiredIds).union(activeIds(prevDoc))
    val retired = allEverIds.exclude(activeIds(folded.doc))
    val dirtyLvl =
      if (prevDoc.sounds.keys() != folded.doc.sounds.keys() or prevDoc.sounds.keys().exists(k => prevDoc.sounds.get(k).startUs != folded.doc.sounds.get(k).startUs or prevDoc.sounds.get(k).endUs != folded.doc.sounds.get(k).endUs or prevDoc.sounds.get(k).verifiedFacets != folded.doc.sounds.get(k).verifiedFacets)) 3
      else if (prevDoc.boundaries.keys() != folded.doc.boundaries.keys() or prevDoc.segments.keys() != folded.doc.segments.keys() or prevDoc.spans.keys() != folded.doc.spans.keys()) 4
      else 5
    val monoDoc = harmonizeMonotonicEntityRevs(prevDoc, {
      ...folded.doc,
      retiredIds: retired,
      revs: advanceLayers(prevDoc.revs, dirtyLvl),
    })
    { doc: monoDoc, orphans: folded.orphans }
  }

  // State variables
  var doc: DocSnapshot
  var prevDoc: DocSnapshot
  var seedDoc: DocSnapshot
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
      audioRev: 1,
      evidenceRev: 1,
      soundsRev: 1,
      segmentationRev: 1,
      pulseRev: 1,
      viewsRev: 1,
    }
    val initialDoc = makeSeedDoc(1000, 1, 1, initRevs, 1)
    val initialSched = initSchedState(1)
    all {
      doc' = initialDoc,
      prevDoc' = initialDoc,
      seedDoc' = initialDoc,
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
      offerId: 0,
      ops: ops,
      challenges: Set(),
      authorizations: Set(),
      prereqIds: prereqIds,
      createdIds: createdIds,
    }
    val res = applyTxToDoc(doc, tx)
    all {
      res.ok,
      val updatedDoc = { ...res.doc, revs: advanceLayers(doc.revs, res.minDirty) }
      all {
        prevDoc' = doc,
        doc' = updatedDoc,
        seedDoc' = seedDoc,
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
        }),
      }
    }
  }

  action stepPlaceBeat(atUs: int): bool = {
    val op = OpUpsertBeat({ id: nextId, atUs: atUs, origin: User, verdict: Placed, boundSoundId: 0 })
    doCommitUserTx("placeBeat", List(op), Set(), Set(nextId), 1)
  }

  action stepPlaceSound(startUs: int, endUs: int, est: bool): bool = {
    val op = OpUpsertSound({
      id: nextId,
      startUs: startUs,
      endUs: endUs,
      endEstimated: est,
      origin: User,
      verifiedFacets: Set(Anchor),
    })
    doCommitUserTx("placeSound", List(op), Set(), Set(nextId), 1)
  }

  action stepPlaceBoundary(atUs: int): bool = {
    val op = OpPlaceBoundary({
      id: nextId,
      atUs: atUs,
      origin: User,
      verdict: Placed,
      leftSegId: nextId + 1,
      rightSegId: nextId + 2,
    })
    doCommitUserTx("placeBoundary", List(op), Set(), Set(nextId, nextId + 1, nextId + 2), 3)
  }

  action stepMoveBeat(id: int, newAtUs: int): bool = all {
    doc.beats.keys().contains(id),
    doc.beats.get(id).atUs != newAtUs,
    val b = doc.beats.get(id)
    val op = OpUpsertBeat({
      id: id,
      atUs: newAtUs,
      origin: User,
      verdict: Adjusted,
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
      OpUpsertBeat({ id: beatId, atUs: newAtUs, origin: User, verdict: Adjusted, boundSoundId: b.boundSoundId }),
      OpUpsertSound({ id: soundId, startUs: s.startUs, endUs: newEndUs, endEstimated: false, origin: User, verifiedFacets: s.verifiedFacets })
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
      origin: User,
      verdict: Adjusted,
      boundSoundId: soundId,
    })
    doCommitUserTx("snapBeat", List(op), Set(beatId, soundId), Set(), 0)
  }

  action stepConfirmBeat(beatId: int): bool = all {
    doc.beats.keys().contains(beatId),
    val op = OpConfirm({ targetKind: TBeat, id: beatId, facet: Occurrence })
    doCommitUserTx("confirmBeat", List(op), Set(beatId), Set(), 0)
  }

  action stepConfirmSoundFacet(soundId: int, facet: SoundFacet): bool = all {
    doc.sounds.keys().contains(soundId),
    val op = OpConfirm({ targetKind: TSound, id: soundId, facet: facet })
    doCommitUserTx("confirmSound", List(op), Set(soundId), Set(), 0)
  }

  action stepBeatToUnbeat(beatId: int): bool = all {
    doc.beats.keys().contains(beatId),
    val b = doc.beats.get(beatId)
    val op = OpBeatToUnbeat({ beatId: beatId, unbeatId: nextId, atUs: b.atUs, verdict: Confirmed })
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
      val nextOffersMap = nonSuppressed.foldl(offers, (acc, o) => acc.put(o.id, o))
      all {
        prevDoc' = doc,
        doc' = { ...doc, revs: advanceLayers(doc.revs, 6) },
        seedDoc' = seedDoc,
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
        lastStep' = StepPublishOffers({ offers: nonSuppressed }),
      }
    }
  }

  action stepAcceptOffer(offerId: int, auths: Set[QChallenge]): bool = all {
    offers.keys().contains(offerId),
    val o = offers.get(offerId)
    all {
      o.status == OfferPending,
      readRevsMatch(doc, o.readAudioEpoch, o.readRevisions),
      not(isOfferSuppressed(doc, rejections, o.ops)),
      val created = o.ops.foldl(Set(), (acc, op) =>
        match op {
          | OpUpsertBeat(p) => if (doc.beats.keys().contains(p.id)) acc else acc.union(Set(p.id))
          | OpUpsertUnbeat(p) => if (doc.unbeats.keys().contains(p.id)) acc else acc.union(Set(p.id))
          | OpUpsertSound(p) => if (doc.sounds.keys().contains(p.id)) acc else acc.union(Set(p.id))
          | OpPlaceBoundary(p) => acc.union(Set(p.id, p.leftSegId, p.rightSegId))
          | _ => acc
        }
      )
      val tx: QTx = {
        txId: nextTxId,
        isOffer: true,
        offerId: offerId,
        ops: o.ops,
        challenges: o.challenges,
        authorizations: auths,
        prereqIds: o.readRevisions.keys(),
        createdIds: created,
      }
      val res = applyTxToDoc(doc, tx)
      all {
        res.ok,
        val nextOffers = offers.keys().mapBy(oid => {
          val cand = offers.get(oid)
          if (oid == offerId) { ...cand, status: OfferAccepted }
          else if (cand.status == OfferPending and cand.alternativeGroup == o.alternativeGroup) {
            { ...cand, status: OfferSuperseded }
          } else cand
        })
        val updatedDoc = { ...res.doc, revs: advanceLayers(doc.revs, res.minDirty) }
        all {
          prevDoc' = doc,
          doc' = updatedDoc,
          seedDoc' = seedDoc,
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
          lastStep' = StepAcceptOffer({ txId: nextTxId, offerId: offerId, authorizations: auths }),
        }
      }
    }
  }

  action stepRejectOffer(offerId: int): bool = all {
    offers.keys().contains(offerId),
    val o = offers.get(offerId)
    all {
      o.status == OfferPending,
      val rej: QRejection = {
        ops: o.ops,
        readRevisions: o.readRevisions,
        readAudioEpoch: o.readAudioEpoch,
      }
      all {
        prevDoc' = doc,
        doc' = { ...doc, revs: advanceLayers(doc.revs, 6) },
        seedDoc' = seedDoc,
        trace' = trace,
        retractedTxIds' = retractedTxIds,
        orphanedTxIds' = orphanedTxIds,
        prevOffers' = offers,
        offers' = offers.put(offerId, { ...o, status: OfferRejected }),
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
    val replayed = replayTrace(seedDoc, doc, trace, nextRetracted)
    all {
      prevDoc' = doc,
      doc' = replayed.doc,
      seedDoc' = seedDoc,
      trace' = trace,
      retractedTxIds' = nextRetracted,
      orphanedTxIds' = replayed.orphans,
      prevOffers' = offers,
      offers' = offers,
      rejections' = rejections,
      prevSched' = sched,
      sched' = sched,
      nextId' = nextId,
      nextTxId' = nextTxId,
      nextBatchId' = nextBatchId,
      lastStep' = StepRetract({ targetTxId: targetTxId }),
    }
  }

  action stepBindAudio(newDuration: int): bool = all {
    newDuration > 100,
    val nextRevs = advanceLayers(doc.revs, 1)
    val nextEpoch = doc.audioEpoch + 1
    val freshSeed = makeSeedDoc(newDuration, nextEpoch, nextId, nextRevs, doc.nextRev)
    val allOldIds = doc.retiredIds.union(activeIds(doc))
    val freshDoc = { ...freshSeed, retiredIds: allOldIds }
    all {
      prevDoc' = doc,
      doc' = freshDoc,
      seedDoc' = freshDoc,
      trace' = List(),
      retractedTxIds' = Set(),
      orphanedTxIds' = Set(),
      prevOffers' = offers,
      offers' = Map(),
      rejections' = Set(),
      prevSched' = sched,
      sched' = schedAdvanceEpoch(sched),
      nextId' = nextId + 1,
      nextTxId' = nextTxId,
      nextBatchId' = nextBatchId,
      lastStep' = StepBindAudio({ durationUs: newDuration, rootSegId: nextId }),
    }
  }

  action stepSchedEnqueue(lane: Lane): bool = all {
    prevDoc' = doc,
    doc' = doc,
    seedDoc' = seedDoc,
    trace' = trace,
    retractedTxIds' = retractedTxIds,
    orphanedTxIds' = orphanedTxIds,
    prevOffers' = offers,
    offers' = offers,
    rejections' = rejections,
    prevSched' = sched,
    sched' = schedEnqueueLane(sched, lane),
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
    trace' = trace,
    retractedTxIds' = retractedTxIds,
    orphanedTxIds' = orphanedTxIds,
    prevOffers' = offers,
    offers' = offers,
    rejections' = rejections,
    prevSched' = sched,
    sched' = schedCancelLane(sched, lane),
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
    trace' = trace,
    retractedTxIds' = retractedTxIds,
    orphanedTxIds' = orphanedTxIds,
    prevOffers' = offers,
    offers' = offers,
    rejections' = rejections,
    prevSched' = sched,
    sched' = schedCompleteNode(sched, node),
    nextId' = nextId,
    nextTxId' = nextTxId,
    nextBatchId' = nextBatchId,
    lastStep' = StepSchedCompleteNode({ node: node }),
  }

  action stepSchedStaleComplete(lane: Lane, epoch: int, gen: int): bool = all {
    epoch < sched.audioEpoch or gen < sched.laneGen.get(lane),
    prevDoc' = doc,
    doc' = doc,
    seedDoc' = seedDoc,
    trace' = trace,
    retractedTxIds' = retractedTxIds,
    orphanedTxIds' = orphanedTxIds,
    prevOffers' = offers,
    offers' = offers,
    rejections' = rejections,
    prevSched' = sched,
    sched' = schedDeliverStaleCompletion(sched, lane, epoch, gen),
    nextId' = nextId,
    nextTxId' = nextTxId,
    nextBatchId' = nextBatchId,
    lastStep' = StepSchedStaleComplete({ lane: lane, epoch: epoch, gen: gen }),
  }

  // Nondeterministic exploration step covering all epistemic, offer, retract, and DAG scheduler transitions
  action step = any {
    {
      nondet t = oneOf(Set(100, 250, 400, 600, 750, 900))
      stepPlaceBeat(t)
    },
    {
      nondet s = oneOf(Set(100, 300, 600))
      nondet est = oneOf(Set(true, false))
      stepPlaceSound(s, s + 150, est)
    },
    {
      nondet cut = oneOf(Set(350, 500, 700))
      stepPlaceBoundary(cut)
    },
    {
      all {
        doc.beats.keys().size() > 0,
        nondet bid = oneOf(doc.beats.keys())
        nondet newT = oneOf(Set(150, 300, 650, 850))
        any {
          stepMoveBeat(bid, newT),
          stepConfirmBeat(bid),
          stepBeatToUnbeat(bid),
        }
      }
    },
    {
      all {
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
        doc.sounds.keys().size() > 0,
        nondet sid = oneOf(doc.sounds.keys())
        nondet facet = oneOf(Set(Occurrence, Anchor, Voice, SpanFacet))
        stepConfirmSoundFacet(sid, facet)
      }
    },
    {
      nondet segId = oneOf(doc.segments.keys())
      nondet k = oneOf(Set(true, false))
      stepKeepSegment(segId, k)
    },
    {
      stepKeepSpan(100, 300)
    },
    // Publish realistic model offer batches (including alternativeGroup siblings + distinct groups in one batch + challenges)
    {
      all {
        doc.beats.keys().size() > 0,
        nondet bid = oneOf(doc.beats.keys())
        val b = doc.beats.get(bid)
        val ch: QChallenge = { kind: ConfirmReplacement, entityId: bid, facet: Occurrence }
        val o1: QOffer = {
          id: nextId,
          batchId: nextBatchId,
          alternativeGroup: nextBatchId * 10 + 1,
          ops: List(OpUpsertBeat({ id: bid, atUs: if (b.atUs + 20 <= doc.durationUs) b.atUs + 20 else b.atUs, origin: Model, verdict: b.verdict, boundSoundId: b.boundSoundId })),
          challenges: Set(ch),
          readRevisions: Map(bid -> b.rev),
          readAudioEpoch: doc.audioEpoch,
          status: OfferPending,
        }
        val o2: QOffer = {
          id: nextId + 1,
          batchId: nextBatchId,
          alternativeGroup: nextBatchId * 10 + 1,
          ops: List(OpUpsertBeat({ id: bid, atUs: if (b.atUs >= 20) b.atUs - 20 else b.atUs, origin: Model, verdict: b.verdict, boundSoundId: b.boundSoundId })),
          challenges: Set(),
          readRevisions: Map(bid -> b.rev),
          readAudioEpoch: doc.audioEpoch,
          status: OfferPending,
        }
        val o3: QOffer = {
          id: nextId + 2,
          batchId: nextBatchId,
          alternativeGroup: nextBatchId * 10 + 2,
          ops: List(OpUpsertBeat({ id: nextId + 3, atUs: 820, origin: Model, verdict: Unverified, boundSoundId: 0 })),
          challenges: Set(),
          readRevisions: Map(),
          readAudioEpoch: doc.audioEpoch,
          status: OfferPending,
        }
        stepPublishOfferBatch(List(o1, o2, o3), 4)
      }
    },
    // Publish sound span refinement offer (tests facet-scoped verdict: Anchor/Voice confirmed allows estimated endUs update without challenge)
    {
      all {
        doc.sounds.keys().size() > 0,
        nondet sid = oneOf(doc.sounds.keys())
        val s = doc.sounds.get(sid)
        val newEnd = if (s.startUs + 180 <= doc.durationUs) s.startUs + 180 else doc.durationUs
        val o: QOffer = {
          id: nextId,
          batchId: nextBatchId,
          alternativeGroup: nextBatchId * 10 + 5,
          ops: List(OpUpsertSound({ id: sid, startUs: s.startUs, endUs: newEnd, endEstimated: false, origin: Model, verifiedFacets: s.verifiedFacets })),
          challenges: Set(),
          readRevisions: Map(sid -> s.rev),
          readAudioEpoch: doc.audioEpoch,
          status: OfferPending,
        }
        stepPublishOfferBatch(List(o), 1)
      }
    },
    {
      val pendingIds = offers.keys().filter(oid => offers.get(oid).status == OfferPending)
      all {
        pendingIds.size() > 0,
        nondet oid = oneOf(pendingIds)
        val o = offers.get(oid)
        any {
          stepAcceptOffer(oid, Set()),
          stepAcceptOffer(oid, o.challenges),
          stepRejectOffer(oid),
        }
      }
    },
    {
      val activeTxs = trace.foldl(Set(), (acc, tx) =>
        if (retractedTxIds.contains(tx.txId)) acc else acc.union(Set(tx.txId))
      )
      all {
        activeTxs.size() > 0,
        nondet tid = oneOf(activeTxs)
        stepRetract(tid)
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
        stepSchedStaleComplete(HeavyRecompute, sched.audioEpoch, 0)
      }
    },
    {
      all {
        doc.audioEpoch < 2,
        stepBindAudio(1200),
      }
    },
  }

  // =========================================================================
  // Universal (before, after) Postcondition & System Invariants
  // =========================================================================

  val inv_unchallenged_verdict_invariance: bool = {
    match lastStep {
      | StepAcceptOffer(p) => {
        val o = prevOffers.get(p.offerId)
        checkVerdictProtection(prevDoc, doc, o.challenges, p.authorizations)
      }
      | _ => true
    }
  }

  val inv_keep_projection_invariance: bool = {
    match lastStep {
      | StepAcceptOffer(_) => checkKeepProjection(prevDoc, doc)
      | _ => true
    }
  }

  val inv_partition_and_id_integrity: bool = {
    checkPartitionAndIdIntegrity(doc)
  }

  val inv_offer_groups_and_staleness: bool = {
    val acceptGroupOk = match lastStep {
      | StepAcceptOffer(p) => {
        val accepted = prevOffers.get(p.offerId)
        readRevsMatch(prevDoc, accepted.readAudioEpoch, accepted.readRevisions)
        and prevOffers.keys().forall(oid => {
          val beforeO = prevOffers.get(oid)
          val afterO = offers.get(oid)
          if (oid == p.offerId) afterO.status == OfferAccepted
          else if (beforeO.status == OfferPending and beforeO.alternativeGroup == accepted.alternativeGroup) {
            afterO.status == OfferSuperseded
          } else if (beforeO.status == OfferPending and beforeO.batchId == accepted.batchId and beforeO.alternativeGroup != accepted.alternativeGroup) {
            afterO.status == OfferPending
          } else {
            afterO.status == beforeO.status
          }
        })
      }
      | _ => true
    }
    val suppressionOk = match lastStep {
      | StepPublishOffers(p) =>
        p.offers.foldl(true, (acc, o) => acc and not(isOfferSuppressed(prevDoc, rejections, o.ops)))
      | _ => true
    }
    acceptGroupOk and suppressionOk
  }

  val inv_unknowns_chain_monotonic: bool = {
    val r = doc.revs
    val p = prevDoc.revs
    val chainOrder =
      r.audioRev <= r.evidenceRev
      and r.evidenceRev <= r.soundsRev
      and r.soundsRev <= r.segmentationRev
      and r.segmentationRev <= r.pulseRev
      and r.pulseRev <= r.viewsRev
    val mono =
      r.audioRev >= p.audioRev
      and r.evidenceRev >= p.evidenceRev
      and r.soundsRev >= p.soundsRev
      and r.segmentationRev >= p.segmentationRev
      and r.pulseRev >= p.pulseRev
      and r.viewsRev >= p.viewsRev
    val cascade =
      ((r.audioRev > p.audioRev) implies (r.evidenceRev > p.evidenceRev))
      and ((r.evidenceRev > p.evidenceRev) implies (r.soundsRev > p.soundsRev))
      and ((r.soundsRev > p.soundsRev) implies (r.segmentationRev > p.segmentationRev))
      and ((r.segmentationRev > p.segmentationRev) implies (r.pulseRev > p.pulseRev))
      and ((r.pulseRev > p.pulseRev) implies (r.viewsRev > p.viewsRev))
    chainOrder and mono and cascade
  }

  val inv_dag_dependencies: bool = {
    invDagDependencies(sched)
  }

  val inv_shared_evidence_survival: bool = {
    val cancelledHeavy = match lastStep {
      | StepSchedCancel(p) => p.lane == HeavyRecompute
      | _ => false
    }
    val advancedEpoch = match lastStep {
      | StepBindAudio(_) => true
      | _ => false
    }
    invSharedEvidenceSurvival(prevSched, sched, cancelledHeavy, advancedEpoch)
  }

  val inv_generation_fencing: bool = {
    invGenerationFencing(sched)
  }

  val allInvariants: bool = {
    inv_unchallenged_verdict_invariance
    and inv_keep_projection_invariance
    and inv_partition_and_id_integrity
    and inv_offer_groups_and_staleness
    and inv_unknowns_chain_monotonic
    and inv_dag_dependencies
    and inv_shared_evidence_survival
    and inv_generation_fencing
  }

  // =========================================================================
  // Deterministic Quint Tests (`quint test spec/kernel.qnt`)
  // =========================================================================

  run keepAndChallengeProtectionTest =
    init
      .then(stepPlaceBeat(250))
      .then(stepConfirmBeat(2))
      .then(stepPlaceSound(400, 600, true))
      .then({
        // Confirm sound Anchor only; estimated endUs remains refinable without challenge
        val b = doc.beats.get(2)
        val s = doc.sounds.get(3)
        val ch: QChallenge = { kind: ConfirmReplacement, entityId: 2, facet: Occurrence }
        val oBeatUnchallenged: QOffer = {
          id: 4,
          batchId: 1,
          alternativeGroup: 11,
          ops: List(OpUpsertBeat({ id: 2, atUs: 270, origin: Model, verdict: b.verdict, boundSoundId: 0 })),
          challenges: Set(),
          readRevisions: Map(2 -> b.rev),
          readAudioEpoch: doc.audioEpoch,
          status: OfferPending,
        }
        val oBeatChallenged: QOffer = {
          id: 5,
          batchId: 1,
          alternativeGroup: 11,
          ops: List(OpUpsertBeat({ id: 2, atUs: 260, origin: Model, verdict: b.verdict, boundSoundId: 0 })),
          challenges: Set(ch),
          readRevisions: Map(2 -> b.rev),
          readAudioEpoch: doc.audioEpoch,
          status: OfferPending,
        }
        val oSoundSpanRefine: QOffer = {
          id: 6,
          batchId: 1,
          alternativeGroup: 12,
          ops: List(OpUpsertSound({ id: 3, startUs: 400, endUs: 580, endEstimated: false, origin: Model, verifiedFacets: s.verifiedFacets })),
          challenges: Set(),
          readRevisions: Map(3 -> s.rev),
          readAudioEpoch: doc.audioEpoch,
          status: OfferPending,
        }
        stepPublishOfferBatch(List(oBeatUnchallenged, oBeatChallenged, oSoundSpanRefine), 3)
      })
      .then(all {
        assert(allInvariants),
        // Accept challenged offer with explicit authorization -> supersedes sibling id=4, preserves batchmate id=6!
        stepAcceptOffer(5, Set({ kind: ConfirmReplacement, entityId: 2, facet: Occurrence }))
      })
      .then(all {
        assert(allInvariants),
        assert(offers.get(4).status == OfferSuperseded),
        assert(offers.get(6).status == OfferPending),
        // Sound span refine (id=6) succeeds WITHOUT challenge because only Anchor was verified, not SpanFacet!
        stepAcceptOffer(6, Set())
      })
      .then(all {
        assert(allInvariants),
        assert(doc.sounds.get(3).endUs == 580),
        stepPlaceBoundary(500)
      })
      .then(all {
        assert(allInvariants),
        // Keep left segment [0, 500], then make a direct user edit inside [0, 500] -> allowed and reopens approval!
        stepKeepSegment(8, true)
      })
      .then(all {
        assert(doc.segments.get(8).approved),
        stepMoveBeat(2, 240)
      })
      .expect(allInvariants and not(doc.segments.get(8).approved))

  run selectiveRetractOrphanTest =
    init
      .then(stepPlaceSound(100, 300, false))
      .then(stepPlaceBeat(200))
      .then(stepCompoundMoveDependentBeatAndSound(3, 2, 220, 340))
      .then(all {
        assert(doc.sounds.get(2).endUs == 340),
        // Retract tx 2 (which created beat 3): tx 3 (compound edit on beat 3 & sound 2) MUST be atomically orphaned so sound 2 stays at 300!
        stepRetract(2)
      })
      .expect(
        allInvariants
        and orphanedTxIds.contains(3)
        and not(doc.beats.keys().contains(3))
        and doc.sounds.get(2).endUs == 300
      )

  run rejectSuppressionAndBeatToUnbeatTest =
    init
      .then(stepPlaceBeat(300))
      .then({
        val b = doc.beats.get(2)
        val o1: QOffer = {
          id: 3,
          batchId: 1,
          alternativeGroup: 21,
          ops: List(OpUpsertBeat({ id: 2, atUs: 320, origin: Model, verdict: b.verdict, boundSoundId: 0 })),
          challenges: Set(),
          readRevisions: Map(),
          readAudioEpoch: doc.audioEpoch,
          status: OfferPending,
        }
        stepPublishOfferBatch(List(o1), 1)
      })
      .then(stepRejectOffer(3))
      .then(stepBeatToUnbeat(2))
      .then(stepKeepSpan(100, 500))
      .expect(
        allInvariants
        and offers.get(3).status == OfferRejected
        and doc.unbeats.get(4).replacesBeatId == 2
        and doc.spans.get(5).approved
      )

  run schedulerSharedEvidenceSurvivalTest =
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
        assert(sched.publishedRuns.contains({ lane: MicroAssist, epoch: 1, gen: 1 })),
        stepSchedStaleComplete(HeavyRecompute, 1, 0)
      })
      .expect(allInvariants and sched.fencedDropCount == 1)
}

// Formal specification of the v2 epistemic lock, append-only journal, selective retraction, and
// 3-layer offer-DAG algebra — NOT the forthcoming Rhythm-Grammar IR (`KeyframeWarpIR` / `MicroSpan`).
// `QSound` / `SoundsNode` surfaces remain parked untouched pending POC validation
// (`d-poc-before-kernel-trim-20261207`). Note: TS-side `unreject_offers` (`applyUnrejectOffersInState`)
// is not yet modeled in `QJournalEntry` ahead of Quint sync.
module kernel {
  import scheduler_model.* from "./scheduler"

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
  type QSnapRole = RAttack | RPCenter | RHarmonic | RRelease
  type QBarKind = BarBeat | BarBoundary | BarSoundStart | BarSoundEnd
  type QSnapCand = { role: QSnapRole, atUs: int, soundId: int }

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
    anchors: Set[int],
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

  type QRangeRead = {
    active: bool,
    startUs: int,
    endUs: int,
    sig: Set[{ id: int, rev: int }],
  }

  type QOp =
    | OpUpsertBeat({ id: int, atUs: int, provKind: ProvKind, setIntent: bool, intent: IntentState, boundSoundId: int })
    | OpRemoveBeat({ id: int })
    | OpBeatToUnbeat({ beatId: int, unbeatId: int, atUs: int, intent: IntentState })
    | OpUpsertUnbeat({ id: int, atUs: int, provKind: ProvKind, setIntent: bool, intent: IntentState, replacesBeatId: int })
    | OpUpsertSound({ id: int, startUs: int, endUs: int, endEstimated: bool, anchors: Set[int], provKind: ProvKind, clampedFacets: Set[SoundFacet], observedFacets: Set[SoundFacet] })
    | OpRemoveSound({ id: int })
    | OpPlaceBoundary({ id: int, atUs: int, provKind: ProvKind, intent: IntentState, leftSegId: int, rightSegId: int })
    | OpMoveBoundary({ id: int, atUs: int, provKind: ProvKind, setIntent: bool, intent: IntentState })
    | OpRemoveBoundary({ id: int, mergedSegId: int })
    | OpSetIntent({ targetKind: TargetKind, id: int, intent: IntentState, facet: SoundFacet })
    | OpSetSegmentKeep({ id: int, approved: bool, regime: SegRegime, kinematics: SegKinematics })
    | OpUpsertSpan({ id: int, startUs: int, endUs: int, policy: SpanPolicy, approved: bool })

  type QOffer = {
    id: int,
    scopeKind: OfferScopeKind,
    dependsOn: List[int],
    conflictsWith: Set[int],
    supersedes: Set[int],
    alternativeGroup: int,
    ops: List[QOp],
    challenges: Set[QChallenge],
    readRevisions: int -> int,
    readBeatRange: QRangeRead,
    status: OfferStatus,
    resolvedByOfferId: int,
  }

  type QOfferGroup = {
    id: int,
    alternativeGroup: int,
    offerIds: List[int],
  }

  type QOfferProposal = {
    id: int,
    scopeKind: OfferScopeKind,
    alternativeGroup: int,
    supersedesProposals: Set[int],
    offerIds: List[int],
    groups: List[QOfferGroup],
  }

  type QRejection = {
    offerId: int,
    ops: List[QOp],
    readRevisions: int -> int,
    readBeatRange: QRangeRead,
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
    | JPublish({ offers: List[QOffer], proposals: List[QOfferProposal] })
    | JReject(List[int])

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
    | StepPublishOffers({ offers: List[QOffer], proposals: List[QOfferProposal] })
    | StepAcceptOffers({ txId: int, targetOfferIds: List[int], acceptedIds: List[int], authorizations: Set[QChallenge] })
    | StepRejectOffers({ offerIds: List[int] })
    | StepRetract({ targetTxId: int })
    | StepUnretract({ targetTxId: int })
    | StepSchedEnqueue({ lane: Lane })
    | StepSchedEnqueueTargeted({ lane: Lane, targets: Set[DagNode] })
    | StepSchedCancel({ lane: Lane })
    | StepSchedCompleteNode({ node: DagNode })
    | StepSchedStaleComplete({ lane: Lane, gen: int })
    | StepSchedDispose

  pure val noRangeRead: QRangeRead = { active: false, startUs: 0, endUs: 0, sig: Set() }

  // Layer IDs: 1 = sounds, 2 = segmentation, 3 = pulse, 4 = offers
  pure def advanceLayers(r: LayerRevs, dirty: Set[int]): LayerRevs = {
    {
      soundsRev: if (dirty.contains(1)) r.soundsRev + 1 else r.soundsRev,
      segmentationRev: if (dirty.contains(2)) r.segmentationRev + 1 else r.segmentationRev,
      pulseRev: if (dirty.contains(3)) r.pulseRev + 1 else r.pulseRev,
      offersRev: if (dirty.contains(4)) r.offersRev + 1 else r.offersRev,
    }
  }

  pure def docStateStamp(doc: DocSnapshot, rejs: Set[QRejection]): StateStamp = {
    {
      soundsRev: doc.revs.soundsRev,
      segmentationRev: doc.revs.segmentationRev,
      pulseRev: doc.revs.pulseRev,
      rejectionsRev: rejs.size(),
    }
  }

  pure def removeKey(m: int -> a, k: int): int -> a = {
    m.keys().exclude(Set(k)).mapBy(x => m.get(x))
  }

  pure def clampInt(v: int, lo: int, hi: int): int = {
    if (v < lo) lo else if (v > hi) hi else v
  }

  pure def absInt(x: int): int = {
    if (x < 0) -x else x
  }

  pure def barAllowedRoles(k: QBarKind): Set[QSnapRole] = {
    match k {
      | BarSoundStart => Set(RAttack, RPCenter, RHarmonic)
      | BarSoundEnd => Set(RRelease, RHarmonic, RAttack)
      | BarBeat => Set(RAttack, RPCenter, RHarmonic)
      | BarBoundary => Set(RHarmonic, RAttack, RRelease, RPCenter)
    }
  }

  pure def pickSpacedSnaps(cands: List[QSnapCand], minSep: int, maxCount: int): List[QSnapCand] = {
    cands.foldl(List(), (acc, c) =>
      if (acc.length() >= maxCount) acc
      else if (acc.foldl(false, (hit, x) => hit or absInt(x.atUs - c.atUs) < minSep)) acc
      else acc.append(c)
    )
  }

  pure def resolveSemanticSnapsModel(
    barKind: QBarKind,
    originUs: int,
    minUs: int,
    maxUs: int,
    excludeSoundId: int,
    maxDist: int,
    minSep: int,
    maxBefore: int,
    maxAfter: int,
    pool: List[QSnapCand]
  ): { before: List[QSnapCand], after: List[QSnapCand] } = {
    val roles = barAllowedRoles(barKind)
    val beforeFiltered = pool.foldl(List(), (acc, c) =>
      if (
        (excludeSoundId == 0 or c.soundId != excludeSoundId)
        and roles.contains(c.role)
        and minUs <= c.atUs and c.atUs <= maxUs
        and c.atUs < originUs and originUs - c.atUs <= maxDist
      ) acc.append(c) else acc
    )
    val afterFiltered = pool.foldl(List(), (acc, c) =>
      if (
        (excludeSoundId == 0 or c.soundId != excludeSoundId)
        and roles.contains(c.role)
        and minUs <= c.atUs and c.atUs <= maxUs
        and c.atUs > originUs and c.atUs - originUs <= maxDist
      ) acc.append(c) else acc
    )
    {
      before: pickSpacedSnaps(beforeFiltered, minSep, maxBefore),
      after: pickSpacedSnaps(afterFiltered, minSep, maxAfter),
    }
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

  pure def proposalGroupIds(proposalsMap: int -> QOfferProposal): Set[int] = {
    proposalsMap.keys().fold(Set(), (acc, pid) =>
      proposalsMap.get(pid).groups.foldl(acc, (a2, g) => a2.union(Set(g.id)))
    )
  }

  pure def proposalLeafOfferIds(p: QOfferProposal): List[int] = {
    p.groups.foldl(p.offerIds, (acc, g) =>
      g.offerIds.foldl(acc, (a2, oid) => a2.append(oid))
    )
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

  pure def beatRangeSig(doc: DocSnapshot, lo: int, hi: int): Set[{ id: int, rev: int }] = {
    doc.beats.keys()
      .filter(bid => lo <= doc.beats.get(bid).atUs and doc.beats.get(bid).atUs <= hi)
      .fold(Set(), (acc, bid) => acc.union(Set({ id: bid, rev: doc.beats.get(bid).rev })))
  }

  pure def makeBeatRangeRead(doc: DocSnapshot, lo: int, hi: int): QRangeRead = {
    { active: true, startUs: lo, endUs: hi, sig: beatRangeSig(doc, lo, hi) }
  }

  pure def readStampMatches(doc: DocSnapshot, readRevs: int -> int, rbr: QRangeRead): bool = {
    readRevs.keys().forall(id => entityRev(doc, id) == readRevs.get(id))
    and (not(rbr.active) or beatRangeSig(doc, rbr.startUs, rbr.endUs) == rbr.sig)
  }

  pure def isOfferSuppressed(doc: DocSnapshot, rejections: Set[QRejection], ops: List[QOp]): bool = {
    ops.length() > 0 and rejections.exists(r => r.ops == ops and readStampMatches(doc, r.readRevisions, r.readBeatRange))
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
          val anchorsOk = p.anchors.size() > 0 and p.anchors.forall(a => p.startUs <= a and a <= p.endUs)
          val existed = d.sounds.keys().contains(p.id)
          val idOk = if (existed) true else not(activeIds(d).contains(p.id)) and not(d.retiredIds.contains(p.id))
          val pv = resolveProv(isUser, p.provKind, offerId, offerScope)
          val disjointFacets = p.clampedFacets.intersect(p.observedFacets).size() == 0
          if (not(validRange and anchorsOk and idOk and pv.ok and disjointFacets)) {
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
              anchors: p.anchors,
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
      .mapBy(id => { s: before.sounds.get(id).startUs, e: before.sounds.get(id).endUs, a: before.sounds.get(id).anchors })
    val afterSounds = after.sounds.keys()
      .filter(id => after.sounds.get(id).startUs <= kEnd and kStart <= after.sounds.get(id).endUs)
      .mapBy(id => { s: after.sounds.get(id).startUs, e: after.sounds.get(id).endUs, a: after.sounds.get(id).anchors })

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
            if (f == Anchor or f == Occurrence) (a.startUs == s.startUs and a.anchors == s.anchors)
            else if (f == SpanFacet) (a.endUs == s.endUs and a.endEstimated == s.endEstimated)
            else true
          (a.clampedFacets.contains(f) and sameProp)
          or hasChallengeMatch(challenges, auths, OverrideSoundFacet, id, f, false)
        })
      }
    })
    checkOfferAuthority(before, after) and beatsOk and unbeatsOk and boundsOk and soundsOk
  }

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

  pure def checkPartitionAndIdIntegrity(doc: DocSnapshot, offersMap: int -> QOffer, proposalsMap: int -> QOfferProposal): bool = {
    val groupIds = proposalGroupIds(proposalsMap)
    val sets = List(
      doc.beats.keys(),
      doc.unbeats.keys(),
      doc.sounds.keys(),
      doc.boundaries.keys(),
      doc.segments.keys(),
      doc.spans.keys(),
      offersMap.keys(),
      proposalsMap.keys(),
      groupIds,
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
        and s.anchors.size() > 0
        and s.anchors.forall(a => s.startUs <= a and a <= s.endUs)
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

  pure def checkDocIntegrityOnly(doc: DocSnapshot): bool = {
    checkPartitionAndIdIntegrity(doc, Map(), Map())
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
      if (not(checkDocIntegrityOnly(stripped.doc)) or not(checkOfferAuthority(doc, stripped.doc))) {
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
      if (res.ok and checkDocIntegrityOnly(res.doc)) res
      else { ok: false, doc: doc, dirty: Set() }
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

  pure def offersConflictInBatch(doc: DocSnapshot, offersMap: int -> QOffer, a: QOffer, b: QOffer): bool = {
    if (a.id == b.id or dependsTransitively(offersMap, a.id, b.id) or dependsTransitively(offersMap, b.id, a.id)) {
      false
    } else {
      a.conflictsWith.contains(b.id)
      or b.conflictsWith.contains(a.id)
      or opWrittenIds(doc, a.ops).intersect(opWrittenIds(doc, b.ops)).size() > 0
      or opPulsePoints(a.ops).intersect(opPulsePoints(b.ops)).size() > 0
    }
  }

  // Bounded depth-2 DAG batch resolver with deduplication and pairwise conflict verification
  pure def resolveBatchInMap(
    doc: DocSnapshot,
    offersMap: int -> QOffer,
    rejections: Set[QRejection],
    targetIds: List[int]
  ): { ok: bool, blockedDep: bool, stale: bool, suppressed: bool, conflicting: bool, chain: List[QOffer] } = {
    if (targetIds.length() == 0) {
      { ok: false, blockedDep: false, stale: false, suppressed: false, conflicting: false, chain: List() }
    } else {
      val expanded = targetIds.foldl(
        { ok: true, blockedDep: false, stale: false, suppressed: false, ids: Set(), list: List() },
        (accT, offerId) => {
          if (not(accT.ok)) accT
          else if (not(offersMap.keys().contains(offerId))) { ...accT, ok: false }
          else {
            val target = offersMap.get(offerId)
            if (target.status != OfferPending) { ...accT, ok: false }
            else {
              val prereqRes = target.dependsOn.foldl(accT, (acc, d1) => {
                if (not(acc.ok) or not(offersMap.keys().contains(d1))) {
                  { ...acc, ok: false }
                } else {
                  val o1 = offersMap.get(d1)
                  if (o1.status == OfferAccepted) acc
                  else if (o1.status != OfferPending or not(readStampMatches(doc, o1.readRevisions, o1.readBeatRange)) or isOfferSuppressed(doc, rejections, o1.ops)) {
                    { ...acc, ok: false, blockedDep: true }
                  } else {
                    val sub = o1.dependsOn.foldl(acc, (acc2, d0) => {
                      if (not(acc2.ok) or not(offersMap.keys().contains(d0))) {
                        { ...acc2, ok: false }
                      } else {
                        val o0 = offersMap.get(d0)
                        if (o0.status == OfferAccepted) acc2
                        else if (o0.status != OfferPending or not(readStampMatches(doc, o0.readRevisions, o0.readBeatRange)) or isOfferSuppressed(doc, rejections, o0.ops)) {
                          { ...acc2, ok: false, blockedDep: true }
                        } else if (acc2.ids.contains(d0)) acc2
                        else { ...acc2, ids: acc2.ids.union(Set(d0)), list: acc2.list.append(o0) }
                      }
                    })
                    if (not(sub.ok) or sub.ids.contains(d1)) sub
                    else { ...sub, ids: sub.ids.union(Set(d1)), list: sub.list.append(o1) }
                  }
                }
              })
              if (not(prereqRes.ok)) prereqRes
              else if (not(readStampMatches(doc, target.readRevisions, target.readBeatRange))) {
                { ...prereqRes, ok: false, stale: true }
              } else if (isOfferSuppressed(doc, rejections, target.ops)) {
                { ...prereqRes, ok: false, suppressed: true }
              } else if (prereqRes.ids.contains(offerId)) {
                prereqRes
              } else {
                { ...prereqRes, ids: prereqRes.ids.union(Set(offerId)), list: prereqRes.list.append(target) }
              }
            }
          }
        }
      )
      if (not(expanded.ok)) {
        { ok: false, blockedDep: expanded.blockedDep, stale: expanded.stale, suppressed: expanded.suppressed, conflicting: false, chain: List() }
      } else {
        val hasPairConflict = expanded.list.indices().exists(i =>
          expanded.list.indices().exists(j =>
            i < j and offersConflictInBatch(doc, offersMap, expanded.list[i], expanded.list[j])
          )
        )
        if (hasPairConflict) {
          { ok: false, blockedDep: false, stale: false, suppressed: false, conflicting: true, chain: List() }
        } else {
          { ok: true, blockedDep: false, stale: false, suppressed: false, conflicting: false, chain: expanded.list }
        }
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
      val resolved = resolveBatchInMap(doc, offersMap, rejections, List(offerId))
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

  pure def cascadeOfferInvalidations(
    offersMap: int -> QOffer,
    badIds: Set[int],
    resolvedBy: int
  ): int -> QOffer = {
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

  pure def addSymmetricConflict(m: int -> QOffer, aId: int, bId: int): int -> QOffer = {
    if (aId == bId or not(m.keys().contains(aId)) or not(m.keys().contains(bId))) m
    else if (m.get(aId).status != OfferPending or m.get(bId).status != OfferPending) m
    else if (dependsTransitively(m, aId, bId) or dependsTransitively(m, bId, aId)) m
    else {
      val ca = m.get(aId)
      val cb = m.get(bId)
      m.put(aId, { ...ca, conflictsWith: ca.conflictsWith.union(Set(bId)) })
       .put(bId, { ...cb, conflictsWith: cb.conflictsWith.union(Set(aId)) })
    }
  }

  pure def applyPublishToOffersAndProposals(
    doc: DocSnapshot,
    offersMap: int -> QOffer,
    proposalsMap: int -> QOfferProposal,
    batch: List[QOffer],
    newProposals: List[QOfferProposal]
  ): { offers: int -> QOffer, proposals: int -> QOfferProposal } = {
    val insertedOffers = batch.foldl(offersMap, (acc, o) => acc.put(o.id, { ...o, status: OfferPending, resolvedByOfferId: 0 }))
    val insertedProps = newProposals.foldl(proposalsMap, (acc, p) => acc.put(p.id, p))

    val afterOfferSup = batch.foldl(insertedOffers, (acc, o) =>
      o.supersedes.fold(acc, (m, supId) =>
        if (m.keys().contains(supId) and m.get(supId).status == OfferPending) {
          m.put(supId, { ...m.get(supId), status: OfferSuperseded, resolvedByOfferId: o.id })
        } else m
      )
    )

    val afterPropSup = newProposals.foldl(afterOfferSup, (acc, p) => {
      val leaves = proposalLeafOfferIds(p)
      val resolver = if (leaves.length() > 0) leaves[0] else 0
      p.supersedesProposals.fold(acc, (m, supPid) =>
        if (insertedProps.keys().contains(supPid)) {
          proposalLeafOfferIds(insertedProps.get(supPid)).foldl(m, (m2, oldOid) =>
            if (m2.keys().contains(oldOid) and m2.get(oldOid).status == OfferPending) {
              m2.put(oldOid, { ...m2.get(oldOid), status: OfferSuperseded, resolvedByOfferId: resolver })
            } else m2
          )
        } else m
      )
    })

    // Compile sibling OfferGroup.alternativeGroup conflicts within each new proposal
    val afterGroupAlt = newProposals.foldl(afterPropSup, (acc, p) =>
      p.groups.indices().fold(acc, (m1, i) => {
        val gi = p.groups[i]
        if (gi.alternativeGroup <= 0) m1
        else p.groups.indices().fold(m1, (m2, j) => {
          val gj = p.groups[j]
          if (i < j and gj.alternativeGroup == gi.alternativeGroup) {
            gi.offerIds.foldl(m2, (m3, aId) =>
              gj.offerIds.foldl(m3, (m4, bId) => addSymmetricConflict(m4, aId, bId))
            )
          } else m2
        })
      })
    )

    // Compile cross-proposal OfferProposal.alternativeGroup conflicts
    val afterPropAlt = newProposals.foldl(afterGroupAlt, (acc, p) => {
      if (p.alternativeGroup <= 0) acc
      else {
        val leavesA = proposalLeafOfferIds(p)
        insertedProps.keys().fold(acc, (m1, peerPid) => {
          val peerP = insertedProps.get(peerPid)
          if (peerPid != p.id and peerP.alternativeGroup == p.alternativeGroup) {
            val leavesB = proposalLeafOfferIds(peerP)
            leavesA.foldl(m1, (m2, aId) =>
              leavesB.foldl(m2, (m3, bId) => addSymmetricConflict(m3, aId, bId))
            )
          } else m1
        })
      }
    })

    val pendingIds = afterPropAlt.keys().filter(k => afterPropAlt.get(k).status == OfferPending)
    val finalOffers = batch.foldl(afterPropAlt, (acc, cur) => {
      if (acc.get(cur.id).status != OfferPending) acc
      else {
        pendingIds.fold(acc, (m, pid) => {
          if (pid == cur.id or m.get(pid).status != OfferPending) m
          else if (dependsTransitively(m, cur.id, pid) or dependsTransitively(m, pid, cur.id)) m
          else {
            val peer = m.get(pid)
            val explicit = m.get(cur.id).conflictsWith.contains(pid) or peer.conflictsWith.contains(cur.id)
            val sameAlt = cur.alternativeGroup > 0 and cur.alternativeGroup == peer.alternativeGroup
            val writeHit =
              opWrittenIds(doc, cur.ops).intersect(opWrittenIds(doc, peer.ops)).size() > 0
              or opPulsePoints(cur.ops).intersect(opPulsePoints(peer.ops)).size() > 0
            if (explicit or sameAlt or writeHit) addSymmetricConflict(m, cur.id, pid) else m
          }
        })
      }
    })

    { offers: finalOffers, proposals: insertedProps }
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
        and prev.sounds.get(id).anchors == cur.anchors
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
        and prev.spans.keys().contains(id)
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
  ): { doc: DocSnapshot, orphans: Set[int], offers: int -> QOffer, proposals: int -> QOfferProposal, rejections: Set[QRejection] } = {
    val allCreated = txList.foldl(Set(), (acc, tx) => acc.union(tx.createdIds))
    val folded = entries.foldl(
      { doc: seed, orphans: Set(), offers: Map(), proposals: Map(), rejections: Set() },
      (acc, entry) => match entry {
        | JPublish(pub) => {
          val nextPub = applyPublishToOffersAndProposals(acc.doc, acc.offers, acc.proposals, pub.offers, pub.proposals)
          { ...acc, offers: nextPub.offers, proposals: nextPub.proposals }
        }
        | JReject(oids) => {
          if (oids.length() == 0) acc
          else {
            val rFold = oids.foldl({ m: acc.offers, rejs: acc.rejections, seeds: Set() }, (st, oid) => {
              if (not(st.m.keys().contains(oid))) st
              else {
                val t = st.m.get(oid)
                val rj: QRejection = { offerId: oid, ops: t.ops, readRevisions: t.readRevisions, readBeatRange: t.readBeatRange }
                {
                  m: st.m.put(oid, { ...t, status: OfferRejected, resolvedByOfferId: oid }),
                  rejs: st.rejs.union(Set(rj)),
                  seeds: st.seeds.union(Set(oid)),
                }
              }
            })
            val m2 = if (rFold.seeds.size() > 0) cascadeOfferInvalidations(rFold.m, rFold.seeds, oids[0]) else rFold.m
            { ...acc, offers: m2, rejections: rFold.rejs }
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
    val harm = harmonizeMonotonicEntityRevs(prevDoc, folded.doc)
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
      proposals: folded.proposals,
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
  var proposals: int -> QOfferProposal
  var rejections: Set[QRejection]
  var prevRejections: Set[QRejection]
  var sched: SchedState
  var prevSched: SchedState
  var nextId: int
  var nextTxId: int
  var nextAltGroup: int
  var lastStep: StepRecord

  action init = {
    val initRevs: LayerRevs = {
      soundsRev: 0,
      segmentationRev: 0,
      pulseRev: 0,
      offersRev: 0,
    }
    val initialDoc = makeSeedDoc(1000, 1, initRevs, 1)
    val initialSched = initSchedState(docStateStamp(initialDoc, Set()))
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
      proposals' = Map(),
      rejections' = Set(),
      prevRejections' = Set(),
      sched' = initialSched,
      prevSched' = initialSched,
      nextId' = 2,
      nextTxId' = 1,
      nextAltGroup' = 1,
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
      checkPartitionAndIdIntegrity(res.doc, offers, proposals),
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
        proposals' = proposals,
        prevRejections' = rejections,
        rejections' = rejections,
        prevSched' = sched,
        sched' = sched,
        nextId' = nextId + idBump,
        nextTxId' = nextTxId + 1,
        nextAltGroup' = nextAltGroup,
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
      anchors: Set(startUs),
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

  action stepMoveSoundStartBar(soundId: int, rawStartUs: int): bool = all {
    doc.sounds.keys().contains(soundId),
    val s = doc.sounds.get(soundId)
    val sc = clampInt(rawStartUs, 0, s.endUs - 1)
    all {
      sc != s.startUs,
      val nextAnchors = s.anchors.fold(Set(), (acc, a) =>
        acc.union(Set(if (a == s.startUs) sc else clampInt(a, sc, s.endUs)))
      )
      val op = OpUpsertSound({
        id: soundId,
        startUs: sc,
        endUs: s.endUs,
        endEstimated: s.endEstimated,
        anchors: nextAnchors,
        provKind: PUser,
        clampedFacets: s.clampedFacets.union(Set(Anchor)),
        observedFacets: s.observedFacets.exclude(Set(Anchor)),
      })
      doCommitUserTx("moveSound", List(op), Set(soundId), Set(), 0)
    }
  }

  action stepMoveSoundEndBar(soundId: int, rawEndUs: int): bool = all {
    doc.sounds.keys().contains(soundId),
    val s = doc.sounds.get(soundId)
    val ec = clampInt(rawEndUs, s.startUs + 1, doc.durationUs)
    all {
      ec != s.endUs or s.endEstimated,
      val nextAnchors = s.anchors.fold(Set(), (acc, a) =>
        acc.union(Set(clampInt(a, s.startUs, ec)))
      )
      val op = OpUpsertSound({
        id: soundId,
        startUs: s.startUs,
        endUs: ec,
        endEstimated: false,
        anchors: nextAnchors,
        provKind: PUser,
        clampedFacets: s.clampedFacets.union(Set(SpanFacet)),
        observedFacets: s.observedFacets.exclude(Set(SpanFacet)),
      })
      doCommitUserTx("moveSound", List(op), Set(soundId), Set(), 0)
    }
  }

  action stepCompoundMoveDependentBeatAndSound(beatId: int, soundId: int, newAtUs: int, newEndUs: int): bool = all {
    doc.beats.keys().contains(beatId),
    doc.sounds.keys().contains(soundId),
    val b = doc.beats.get(beatId)
    val s = doc.sounds.get(soundId)
    val nextAnchors = s.anchors.fold(Set(), (acc, a) => acc.union(Set(clampInt(a, s.startUs, newEndUs))))
    val ops = List(
      OpUpsertBeat({ id: beatId, atUs: newAtUs, provKind: PUser, setIntent: true, intent: ClampIntent, boundSoundId: b.boundSoundId }),
      OpUpsertSound({ id: soundId, startUs: s.startUs, endUs: newEndUs, endEstimated: false, anchors: nextAnchors, provKind: PUser, clampedFacets: s.clampedFacets, observedFacets: s.observedFacets })
    )
    doCommitUserTx("compoundEdit", ops, Set(beatId, soundId), Set(), 0)
  }

  // 4-Kind Unified Bar Snap actions (`beat`, `boundary`, `sound_start`, `sound_end`)
  action stepSnapBeat(beatId: int, soundId: int): bool = all {
    doc.beats.keys().contains(beatId),
    doc.sounds.keys().contains(soundId),
    val s = doc.sounds.get(soundId)
    val op = OpUpsertBeat({
      id: beatId,
      atUs: clampInt(s.startUs, 0, doc.durationUs),
      provKind: PUser,
      setIntent: true,
      intent: ClampIntent,
      boundSoundId: soundId,
    })
    doCommitUserTx("snapBeat", List(op), Set(beatId, soundId), Set(), 0)
  }

  action stepSnapBoundary(bndId: int, rawTargetUs: int): bool = all {
    doc.boundaries.keys().contains(bndId),
    val bnd = doc.boundaries.get(bndId)
    val leftIds = doc.segments.keys().filter(sid => doc.segments.get(sid).endUs == bnd.atUs)
    val rightIds = doc.segments.keys().filter(sid => doc.segments.get(sid).startUs == bnd.atUs)
    all {
      leftIds.size() == 1,
      rightIds.size() == 1,
      val lSeg = doc.segments.get(leftIds.fold(0, (_, x) => x))
      val rSeg = doc.segments.get(rightIds.fold(0, (_, x) => x))
      val snappedUs = clampInt(rawTargetUs, lSeg.startUs + 1, rSeg.endUs - 1)
      val op = OpMoveBoundary({
        id: bndId,
        atUs: snappedUs,
        provKind: PUser,
        setIntent: true,
        intent: ClampIntent,
      })
      doCommitUserTx("snapBoundary", List(op), Set(bndId), Set(), 0)
    }
  }

  action stepSnapSoundStart(soundId: int, refSoundId: int): bool = all {
    soundId != refSoundId,
    doc.sounds.keys().contains(soundId),
    doc.sounds.keys().contains(refSoundId),
    stepMoveSoundStartBar(soundId, doc.sounds.get(refSoundId).startUs)
  }

  action stepSnapSoundEnd(soundId: int, refSoundId: int): bool = all {
    soundId != refSoundId,
    doc.sounds.keys().contains(soundId),
    doc.sounds.keys().contains(refSoundId),
    stepMoveSoundEndBar(soundId, doc.sounds.get(refSoundId).endUs)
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

  action stepPublishOffersAndProposals(newOffers: List[QOffer], newProposals: List[QOfferProposal], idBump: int): bool = {
    val nonSuppressed = newOffers.foldl(List(), (acc, o) =>
      if (isOfferSuppressed(doc, rejections, o.ops)) acc else acc.append(o)
    )
    val survIds = nonSuppressed.foldl(Set(), (acc, o) => acc.union(Set(o.id)))
    val filteredProposals = newProposals.foldl(List(), (acc, p) => {
      val fOids = p.offerIds.foldl(List(), (l, oid) => if (survIds.contains(oid)) l.append(oid) else l)
      val fGroups = p.groups.foldl(List(), (gl, g) => {
        val gOids = g.offerIds.foldl(List(), (l, oid) => if (survIds.contains(oid)) l.append(oid) else l)
        if (gOids.length() > 0) gl.append({ ...g, offerIds: gOids }) else gl
      })
      if (fOids.length() > 0 or fGroups.length() > 0) acc.append({ ...p, offerIds: fOids, groups: fGroups }) else acc
    })
    all {
      nonSuppressed.length() > 0 or filteredProposals.length() > 0,
      val pubRes = applyPublishToOffersAndProposals(doc, offers, proposals, nonSuppressed, filteredProposals)
      val publishedWithConflicts = nonSuppressed.foldl(List(), (acc, o) => acc.append(pubRes.offers.get(o.id)))
      all {
        checkPartitionAndIdIntegrity(doc, pubRes.offers, pubRes.proposals),
        prevDoc' = doc,
        doc' = { ...doc, revs: advanceLayers(doc.revs, Set(4)) },
        seedDoc' = seedDoc,
        journal' = journal.append(JPublish({ offers: publishedWithConflicts, proposals: filteredProposals })),
        trace' = trace,
        retractedTxIds' = retractedTxIds,
        orphanedTxIds' = orphanedTxIds,
        prevOffers' = offers,
        offers' = pubRes.offers,
        proposals' = pubRes.proposals,
        prevRejections' = rejections,
        rejections' = rejections,
        prevSched' = sched,
        sched' = sched,
        nextId' = nextId + idBump,
        nextTxId' = nextTxId,
        nextAltGroup' = nextAltGroup + 1,
        lastStep' = StepPublishOffers({ offers: publishedWithConflicts, proposals: filteredProposals }),
      }
    }
  }

  action stepPublishOfferBatch(newOffers: List[QOffer], idBump: int): bool = {
    stepPublishOffersAndProposals(newOffers, List(), idBump)
  }

  action stepAcceptOffers(targetIds: List[int], auths: Set[QChallenge]): bool = all {
    targetIds.length() > 0,
    targetIds.foldl(true, (acc, oid) => acc and offers.keys().contains(oid)),
    val resolved = resolveBatchInMap(doc, offers, rejections, targetIds)
    all {
      resolved.ok,
      val primaryId = targetIds[0]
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
        primaryOfferId: primaryId,
        offerSteps: steps,
        ops: allOps,
        authorizations: auths,
        prereqIds: prereqs,
        createdIds: created,
      }
      val res = applyTxToDoc(doc, tx)
      all {
        res.ok,
        val nextOffers = applyAcceptStatusesToOffers(offers, acceptedIds, primaryId)
        val updatedDoc = { ...res.doc, revs: advanceLayers(doc.revs, res.dirty.union(Set(4))) }
        all {
          checkPartitionAndIdIntegrity(updatedDoc, nextOffers, proposals),
          prevDoc' = doc,
          doc' = updatedDoc,
          seedDoc' = seedDoc,
          journal' = journal.append(JTx(tx)),
          trace' = trace.append(tx),
          retractedTxIds' = retractedTxIds,
          orphanedTxIds' = orphanedTxIds,
          prevOffers' = offers,
          offers' = nextOffers,
          proposals' = proposals,
          prevRejections' = rejections,
          rejections' = rejections,
          prevSched' = sched,
          sched' = sched,
          nextId' = nextId,
          nextTxId' = nextTxId + 1,
          nextAltGroup' = nextAltGroup,
          lastStep' = StepAcceptOffers({ txId: nextTxId, targetOfferIds: targetIds, acceptedIds: acceptedIds, authorizations: auths }),
        }
      }
    }
  }

  action stepAcceptOffer(offerId: int, auths: Set[QChallenge]): bool = {
    stepAcceptOffers(List(offerId), auths)
  }

  action stepRejectOffers(offerIds: List[int]): bool = all {
    offerIds.length() > 0,
    offerIds.foldl(true, (acc, oid) => acc and offers.keys().contains(oid) and offers.get(oid).status == OfferPending),
    val rFold = offerIds.foldl({ m: offers, rejs: rejections, seeds: Set() }, (st, oid) => {
      val o = st.m.get(oid)
      val rj: QRejection = { offerId: oid, ops: o.ops, readRevisions: o.readRevisions, readBeatRange: o.readBeatRange }
      {
        m: st.m.put(oid, { ...o, status: OfferRejected, resolvedByOfferId: oid }),
        rejs: st.rejs.union(Set(rj)),
        seeds: st.seeds.union(Set(oid)),
      }
    })
    val m2 = cascadeOfferInvalidations(rFold.m, rFold.seeds, offerIds[0])
    all {
      prevDoc' = doc,
      doc' = { ...doc, revs: advanceLayers(doc.revs, Set(4)) },
      seedDoc' = seedDoc,
      journal' = journal.append(JReject(offerIds)),
      trace' = trace,
      retractedTxIds' = retractedTxIds,
      orphanedTxIds' = orphanedTxIds,
      prevOffers' = offers,
      offers' = m2,
      proposals' = proposals,
      prevRejections' = rejections,
      rejections' = rFold.rejs,
      prevSched' = sched,
      sched' = sched,
      nextId' = nextId,
      nextTxId' = nextTxId,
      nextAltGroup' = nextAltGroup,
      lastStep' = StepRejectOffers({ offerIds: offerIds }),
    }
  }

  action stepRejectOffer(offerId: int): bool = {
    stepRejectOffers(List(offerId))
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
      proposals' = replayed.proposals,
      prevRejections' = rejections,
      rejections' = replayed.rejections,
      prevSched' = sched,
      sched' = sched,
      nextId' = nextId,
      nextTxId' = nextTxId,
      nextAltGroup' = nextAltGroup,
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
      proposals' = replayed.proposals,
      prevRejections' = rejections,
      rejections' = replayed.rejections,
      prevSched' = sched,
      sched' = sched,
      nextId' = nextId,
      nextTxId' = nextTxId,
      nextAltGroup' = nextAltGroup,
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
    proposals' = proposals,
    prevRejections' = rejections,
    rejections' = rejections,
    prevSched' = sched,
    sched' = schedEnqueueLane(sched, docStateStamp(doc, rejections), lane),
    nextId' = nextId,
    nextTxId' = nextTxId,
    nextAltGroup' = nextAltGroup,
    lastStep' = StepSchedEnqueue({ lane: lane }),
  }

  action stepSchedEnqueueTargeted(lane: Lane, targets: Set[DagNode]): bool = all {
    not(sched.disposed),
    targets.size() > 0,
    prevDoc' = doc,
    doc' = doc,
    seedDoc' = seedDoc,
    journal' = journal,
    trace' = trace,
    retractedTxIds' = retractedTxIds,
    orphanedTxIds' = orphanedTxIds,
    prevOffers' = offers,
    offers' = offers,
    proposals' = proposals,
    prevRejections' = rejections,
    rejections' = rejections,
    prevSched' = sched,
    sched' = schedEnqueueTargeted(sched, docStateStamp(doc, rejections), lane, targets),
    nextId' = nextId,
    nextTxId' = nextTxId,
    nextAltGroup' = nextAltGroup,
    lastStep' = StepSchedEnqueueTargeted({ lane: lane, targets: targets }),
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
    proposals' = proposals,
    prevRejections' = rejections,
    rejections' = rejections,
    prevSched' = sched,
    sched' = schedCancelLane(sched, docStateStamp(doc, rejections), lane),
    nextId' = nextId,
    nextTxId' = nextTxId,
    nextAltGroup' = nextAltGroup,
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
    proposals' = proposals,
    prevRejections' = rejections,
    rejections' = rejections,
    prevSched' = sched,
    sched' = schedCompleteNode(sched, docStateStamp(doc, rejections), node),
    nextId' = nextId,
    nextTxId' = nextTxId,
    nextAltGroup' = nextAltGroup,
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
    proposals' = proposals,
    prevRejections' = rejections,
    rejections' = rejections,
    prevSched' = sched,
    sched' = schedDeliverStaleCompletion(sched, docStateStamp(doc, rejections), lane, gen),
    nextId' = nextId,
    nextTxId' = nextTxId,
    nextAltGroup' = nextAltGroup,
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
    proposals' = proposals,
    prevRejections' = rejections,
    rejections' = rejections,
    prevSched' = sched,
    sched' = schedDispose(sched),
    nextId' = nextId,
    nextTxId' = nextTxId,
    nextAltGroup' = nextAltGroup,
    lastStep' = StepSchedDispose,
  }

  // Nondeterministic exploration step covering v2 epistemic intents, 3-layer Proposals/Groups, batch accept/reject, 4-bar snap, retract/unretract, and tempo-free DAG scheduler
  action step = any {
    {
      all {
        sched.activeLanes == Set(),
        nondet t = oneOf(Set(100, 250, 400, 600, 750, 900))
        nondet intent = oneOf(Set(ObserveIntent, ClampIntent))
        stepPlaceBeat(t, intent)
      }
    },
    {
      all {
        sched.activeLanes == Set(),
        nondet s = oneOf(Set(100, 300, 600))
        nondet est = oneOf(Set(true, false))
        stepPlaceSound(s, s + 150, est)
      }
    },
    {
      all {
        sched.activeLanes == Set(),
        nondet cut = oneOf(Set(350, 500, 700))
        stepPlaceBoundary(cut)
      }
    },
    {
      all {
        sched.activeLanes == Set(),
        doc.boundaries.keys().size() > 0,
        nondet bndId = oneOf(doc.boundaries.keys())
        nondet snapTarget = oneOf(Set(0, 420, 620, 1000))
        any {
          stepRemoveBoundary(bndId),
          stepSnapBoundary(bndId, snapTarget),
        }
      }
    },
    {
      all {
        sched.activeLanes == Set(),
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
        sched.activeLanes == Set(),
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
        sched.activeLanes == Set(),
        doc.sounds.keys().size() > 0,
        nondet sid = oneOf(doc.sounds.keys())
        nondet facet = oneOf(Set(Occurrence, Anchor, Voice, SpanFacet))
        any {
          stepSetSoundFacetIntent(sid, facet, ClampIntent),
          stepMoveSoundStartBar(sid, 120),
          stepMoveSoundEndBar(sid, 780),
        }
      }
    },
    {
      all {
        sched.activeLanes == Set(),
        doc.sounds.keys().size() >= 2,
        nondet sid = oneOf(doc.sounds.keys())
        nondet refSid = oneOf(doc.sounds.keys())
        any {
          stepSnapSoundStart(sid, refSid),
          stepSnapSoundEnd(sid, refSid),
        }
      }
    },
    {
      all {
        sched.activeLanes == Set(),
        nondet segId = oneOf(doc.segments.keys())
        nondet k = oneOf(Set(true, false))
        stepKeepSegment(segId, k)
      }
    },
    {
      all {
        sched.activeLanes == Set(),
        stepKeepSpan(100, 300)
      }
    },
    // Publish structured Proposal with 2 competing Groups (g1 vs g2) + independent multi-phrase Group (g3 -> o4)
    {
      all {
        sched.activeLanes == Set(),
        doc.beats.keys().size() > 0,
        nondet bid = oneOf(doc.beats.keys())
        val b = doc.beats.get(bid)
        val ch: QChallenge = { kind: OverrideClamp, entityId: bid, facet: Occurrence }
        val o1: QOffer = {
          id: nextId,
          scopeKind: ScopeSpan,
          dependsOn: List(),
          conflictsWith: Set(),
          supersedes: Set(),
          alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: bid, atUs: if (b.atUs + 20 <= doc.durationUs) b.atUs + 20 else b.atUs, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: b.boundSoundId })),
          challenges: Set(ch),
          readRevisions: Map(bid -> b.rev),
          readBeatRange: noRangeRead,
          status: OfferPending,
          resolvedByOfferId: 0,
        }
        val o2: QOffer = {
          id: nextId + 1,
          scopeKind: ScopeSpan,
          dependsOn: List(),
          conflictsWith: Set(),
          supersedes: Set(),
          alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: bid, atUs: if (b.atUs >= 20) b.atUs - 20 else b.atUs, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: b.boundSoundId })),
          challenges: Set(),
          readRevisions: Map(bid -> b.rev),
          readBeatRange: noRangeRead,
          status: OfferPending,
          resolvedByOfferId: 0,
        }
        val o3: QOffer = {
          id: nextId + 2,
          scopeKind: ScopeSegment,
          dependsOn: List(),
          conflictsWith: Set(),
          supersedes: Set(),
          alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: nextId + 4, atUs: 820, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(),
          readRevisions: Map(),
          readBeatRange: makeBeatRangeRead(doc, 800, 850),
          status: OfferPending,
          resolvedByOfferId: 0,
        }
        val o4: QOffer = {
          id: nextId + 3,
          scopeKind: ScopeSegment,
          dependsOn: List(nextId + 2),
          conflictsWith: Set(),
          supersedes: Set(),
          alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: nextId + 5, atUs: 880, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(),
          readRevisions: Map(),
          readBeatRange: makeBeatRangeRead(doc, 860, 920),
          status: OfferPending,
          resolvedByOfferId: 0,
        }
        val g1: QOfferGroup = { id: nextId + 6, alternativeGroup: nextAltGroup, offerIds: List(nextId) }
        val g2: QOfferGroup = { id: nextId + 7, alternativeGroup: nextAltGroup, offerIds: List(nextId + 1) }
        val g3: QOfferGroup = { id: nextId + 8, alternativeGroup: 0, offerIds: List(nextId + 2, nextId + 3) }
        val prop: QOfferProposal = {
          id: nextId + 9,
          scopeKind: ScopeSong,
          alternativeGroup: 0,
          supersedesProposals: Set(),
          offerIds: List(),
          groups: List(g1, g2, g3),
        }
        stepPublishOffersAndProposals(List(o1, o2, o3, o4), List(prop), 10)
      }
    },
    // Publish competing multi-voice Sound proposals at the same timestamp
    {
      all {
        sched.activeLanes == Set(),
        val v1a: QOffer = {
          id: nextId, scopeKind: ScopeSpan, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertSound({ id: nextId + 3, startUs: 500, endUs: 650, endEstimated: false, anchors: Set(500), provKind: POffer, clampedFacets: Set(), observedFacets: Set() })),
          challenges: Set(), readRevisions: Map(), readBeatRange: noRangeRead, status: OfferPending, resolvedByOfferId: 0,
        }
        val v1b: QOffer = {
          id: nextId + 1, scopeKind: ScopeSpan, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertSound({ id: nextId + 4, startUs: 500, endUs: 650, endEstimated: false, anchors: Set(500), provKind: POffer, clampedFacets: Set(), observedFacets: Set() })),
          challenges: Set(), readRevisions: Map(), readBeatRange: noRangeRead, status: OfferPending, resolvedByOfferId: 0,
        }
        val v2a: QOffer = {
          id: nextId + 2, scopeKind: ScopeSpan, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertSound({ id: nextId + 5, startUs: 500, endUs: 650, endEstimated: false, anchors: Set(500), provKind: POffer, clampedFacets: Set(), observedFacets: Set() })),
          challenges: Set(), readRevisions: Map(), readBeatRange: noRangeRead, status: OfferPending, resolvedByOfferId: 0,
        }
        val p1: QOfferProposal = { id: nextId + 6, scopeKind: ScopeSpan, alternativeGroup: nextAltGroup, supersedesProposals: Set(), offerIds: List(nextId, nextId + 1), groups: List() }
        val p2: QOfferProposal = { id: nextId + 7, scopeKind: ScopeSpan, alternativeGroup: nextAltGroup, supersedesProposals: Set(), offerIds: List(nextId + 2), groups: List() }
        stepPublishOffersAndProposals(List(v1a, v1b, v2a), List(p1, p2), 8)
      }
    },
    {
      val pendingIds = offers.keys().filter(oid => offers.get(oid).status == OfferPending)
      all {
        sched.activeLanes == Set(),
        pendingIds.size() > 0,
        nondet oid1 = oneOf(pendingIds)
        nondet oid2 = oneOf(pendingIds)
        val o1 = offers.get(oid1)
        val o2 = offers.get(oid2)
        val chs = o1.dependsOn.foldl(o1.challenges.union(o2.challenges), (acc, d) =>
          if (offers.keys().contains(d)) acc.union(offers.get(d).challenges) else acc
        )
        val batchTargets = if (oid1 == oid2) List(oid1) else List(oid1, oid2)
        any {
          stepAcceptOffers(batchTargets, Set()),
          stepAcceptOffers(batchTargets, chs),
          stepRejectOffers(batchTargets),
        }
      }
    },
    {
      val activeTxs = trace.foldl(Set(), (acc, tx) =>
        if (retractedTxIds.contains(tx.txId)) acc else acc.union(Set(tx.txId))
      )
      all {
        sched.activeLanes == Set(),
        activeTxs.size() > 0,
        nondet tid = oneOf(activeTxs)
        stepRetract(tid)
      }
    },
    {
      all {
        sched.activeLanes == Set(),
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
      nondet t = oneOf(Set(Set(Landmarks), Set(SoundsNode), Set(SegmentationNode)))
      stepSchedEnqueueTargeted(MicroAssist, t)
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
        stepCompleteOrSkip(n)
      }
    },
    {
      all {
        sched.laneGen.get(HeavyRecompute) > 0,
        stepSchedStaleComplete(HeavyRecompute, 0)
      }
    },
  }

  action stepCompleteOrSkip(node: DagNode): bool = {
    stepSchedCompleteNode(node)
  }

  // =========================================================================
  // Universal (before, after) Postcondition & System Invariants
  // =========================================================================

  val inv_unchallenged_clamp_invariance: bool = {
    match lastStep {
      | StepAcceptOffers(p) => {
        val allChs = p.acceptedIds.foldl(Set(), (acc, oid) => acc.union(prevOffers.get(oid).challenges))
        checkClampProtection(prevDoc, doc, allChs, p.authorizations)
      }
      | _ => true
    }
  }

  val inv_keep_projection_invariance: bool = {
    match lastStep {
      | StepAcceptOffers(p) => {
        val allChs = p.acceptedIds.foldl(Set(), (acc, oid) => acc.union(prevOffers.get(oid).challenges))
        checkKeepProjection(prevDoc, doc, allChs, p.authorizations)
      }
      | _ => true
    }
  }

  val inv_partition_and_id_integrity: bool = {
    checkPartitionAndIdIntegrity(doc, offers, proposals)
  }

  val inv_offer_dag_batch_and_staleness: bool = {
    val dagOk = offers.keys().forall(oid => {
      val o = offers.get(oid)
      o.dependsOn.foldl(true, (acc, d) => acc and offers.keys().contains(d) and d != oid)
      and o.conflictsWith.forall(c => offers.keys().contains(c) and offers.get(c).conflictsWith.contains(oid))
      and (o.status == OfferPending implies o.dependsOn.foldl(true, (acc, d) =>
        acc and offers.get(d).status != OfferRejected and offers.get(d).status != OfferInvalidated
      ))
    })
    // Proposal/Group cross-branch alternativeGroup invariant: competing proposals' leaves mutually conflict while same-branch leaves do not auto-conflict via proposal altGroup
    val propAltOk = proposals.keys().forall(p1Id =>
      proposals.keys().forall(p2Id => {
        val p1 = proposals.get(p1Id)
        val p2 = proposals.get(p2Id)
        if (p1Id != p2Id and p1.alternativeGroup > 0 and p1.alternativeGroup == p2.alternativeGroup) {
          proposalLeafOfferIds(p1).foldl(true, (acc1, aId) =>
            acc1 and proposalLeafOfferIds(p2).foldl(true, (acc2, bId) =>
              acc2 and (
                offers.get(aId).status == OfferSuperseded
                or offers.get(bId).status == OfferSuperseded
                or offers.get(aId).conflictsWith.contains(bId)
              )
            )
          )
        } else true
      })
    )
    val acceptOk = match lastStep {
      | StepAcceptOffers(p) => {
        val accSet = p.acceptedIds.foldl(Set(), (s, x) => s.union(Set(x)))
        val noPairConflict = p.acceptedIds.indices().forall(i =>
          p.acceptedIds.indices().forall(j =>
            i < j implies not(offersConflictInBatch(prevDoc, prevOffers, prevOffers.get(p.acceptedIds[i]), prevOffers.get(p.acceptedIds[j])))
          )
        )
        noPairConflict
        and p.acceptedIds.foldl(true, (okAcc, aid) =>
          okAcc
          and readStampMatches(prevDoc, prevOffers.get(aid).readRevisions, prevOffers.get(aid).readBeatRange)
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
    dagOk and propAltOk and acceptOk and suppressionOk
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
      | StepRejectOffers(_) =>
        r.soundsRev == p.soundsRev
        and r.segmentationRev == p.segmentationRev
        and r.pulseRev == p.pulseRev
        and r.offersRev == p.offersRev + 1
      | _ => true
    }
    mono and decoupled
  }

  val inv_dag_dependencies: bool = {
    invDagDependencies(sched, docStateStamp(doc, rejections))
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
    invSharedEvidenceSurvival(prevSched, sched, docStateStamp(doc, rejections), cancelledHeavy, disposedNow)
  }

  val inv_tempo_free_sounds_and_rejection_cache: bool = {
    invTempoFreeSoundsAndRejectionCache(prevSched, sched, docStateStamp(prevDoc, prevRejections), docStateStamp(doc, rejections))
  }

  val inv_generation_fencing: bool = {
    invGenerationFencing(sched)
  }

  val allInvariants: bool = {
    inv_unchallenged_clamp_invariance
    and inv_keep_projection_invariance
    and inv_partition_and_id_integrity
    and inv_offer_dag_batch_and_staleness
    and inv_layer_independence_and_monotonicity
    and inv_dag_dependencies
    and inv_shared_evidence_survival
    and inv_tempo_free_sounds_and_rejection_cache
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
          id: 5, scopeKind: ScopeSpan, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 11,
          ops: List(OpUpsertBeat({ id: 2, atUs: 270, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(), readRevisions: Map(2 -> bClamp.rev), readBeatRange: noRangeRead, status: OfferPending, resolvedByOfferId: 0,
        }
        val oClampChallenged: QOffer = {
          id: 6, scopeKind: ScopeSpan, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 11,
          ops: List(OpUpsertBeat({ id: 2, atUs: 260, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(ch), readRevisions: Map(2 -> bClamp.rev), readBeatRange: noRangeRead, status: OfferPending, resolvedByOfferId: 0,
        }
        val oObserveSoftRefine: QOffer = {
          id: 7, scopeKind: ScopeSpan, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: 3, atUs: 460, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(), readRevisions: Map(3 -> bObs.rev), readBeatRange: noRangeRead, status: OfferPending, resolvedByOfferId: 0,
        }
        val oSoundSpanRefine: QOffer = {
          id: 8, scopeKind: ScopeSpan, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertSound({ id: 4, startUs: 600, endUs: 760, endEstimated: false, anchors: Set(600), provKind: POffer, clampedFacets: s.clampedFacets, observedFacets: s.observedFacets })),
          challenges: Set(), readRevisions: Map(4 -> s.rev), readBeatRange: noRangeRead, status: OfferPending, resolvedByOfferId: 0,
        }
        stepPublishOfferBatch(List(oClampBlocked, oClampChallenged, oObserveSoftRefine, oSoundSpanRefine), 4)
      })
      .then(all {
        assert(allInvariants),
        assert(evaluateOfferLive(doc, offers, rejections, 5) == LiveBlockedByClamp),
        assert(evaluateOfferLive(doc, offers, rejections, 6) == LiveRequiresChallenge),
        assert(evaluateOfferLive(doc, offers, rejections, 7) == LiveReady),
        assert(evaluateOfferLive(doc, offers, rejections, 8) == LiveReady),
        stepAcceptOffers(List(7, 8), Set())
      })
      .then(all {
        assert(allInvariants),
        assert(doc.beats.get(3).atUs == 460),
        assert(doc.sounds.get(4).endUs == 760),
        stepAcceptOffer(6, Set({ kind: OverrideClamp, entityId: 2, facet: Occurrence }))
      })
      .expect(allInvariants and offers.get(5).status == OfferInvalidated)

  run offerGraphChainConflictSupersedeAndUndoTest =
    init
      .then({
        val oSegSplit: QOffer = {
          id: 2, scopeKind: ScopeSong, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpPlaceBoundary({ id: 3, atUs: 500, provKind: POffer, intent: NoIntent, leftSegId: 4, rightSegId: 5 })),
          challenges: Set(), readRevisions: Map(1 -> doc.segments.get(1).rev), readBeatRange: noRangeRead, status: OfferPending, resolvedByOfferId: 0,
        }
        val oSegAlt: QOffer = {
          id: 6, scopeKind: ScopeSong, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpPlaceBoundary({ id: 7, atUs: 600, provKind: POffer, intent: NoIntent, leftSegId: 8, rightSegId: 9 })),
          challenges: Set(), readRevisions: Map(1 -> doc.segments.get(1).rev), readBeatRange: noRangeRead, status: OfferPending, resolvedByOfferId: 0,
        }
        val oBeatDep: QOffer = {
          id: 10, scopeKind: ScopeSegment, dependsOn: List(2), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: 11, atUs: 750, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(), readRevisions: Map(), readBeatRange: noRangeRead, status: OfferPending, resolvedByOfferId: 0,
        }
        stepPublishOfferBatch(List(oSegSplit, oSegAlt, oBeatDep), 10)
      })
      .then(all {
        assert(allInvariants),
        assert(offers.get(2).conflictsWith.contains(6)),
        stepAcceptOffer(10, Set())
      })
      .then(all {
        assert(allInvariants),
        assert(offers.get(2).status == OfferAccepted),
        assert(offers.get(10).status == OfferAccepted),
        assert(offers.get(6).status == OfferInvalidated),
        stepRetract(1)
      })
      .then(all {
        assert(allInvariants),
        assert(offers.get(2).status == OfferPending),
        assert(offers.get(10).status == OfferPending),
        assert(offers.get(6).status == OfferPending),
        stepUnretract(1)
      })
      .then(all {
        assert(allInvariants),
        assert(offers.get(2).status == OfferAccepted),
        assert(offers.get(6).status == OfferInvalidated),
        val oGen1: QOffer = {
          id: 12, scopeKind: ScopeSpan, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: 13, atUs: 200, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(), readRevisions: Map(), readBeatRange: noRangeRead, status: OfferPending, resolvedByOfferId: 0,
        }
        val oDepOnGen1: QOffer = {
          id: 14, scopeKind: ScopeSpan, dependsOn: List(12), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: 15, atUs: 300, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(), readRevisions: Map(), readBeatRange: noRangeRead, status: OfferPending, resolvedByOfferId: 0,
        }
        val oRejRoot: QOffer = {
          id: 16, scopeKind: ScopeSpan, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: 17, atUs: 350, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(), readRevisions: Map(), readBeatRange: noRangeRead, status: OfferPending, resolvedByOfferId: 0,
        }
        val oRejChild: QOffer = {
          id: 18, scopeKind: ScopeSpan, dependsOn: List(16), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: 19, atUs: 400, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(), readRevisions: Map(), readBeatRange: noRangeRead, status: OfferPending, resolvedByOfferId: 0,
        }
        val pGen1: QOfferProposal = { id: 20, scopeKind: ScopeSpan, alternativeGroup: 0, supersedesProposals: Set(), offerIds: List(12), groups: List() }
        val pMisc: QOfferProposal = { id: 21, scopeKind: ScopeSpan, alternativeGroup: 0, supersedesProposals: Set(), offerIds: List(14, 16, 18), groups: List() }
        stepPublishOffersAndProposals(List(oGen1, oDepOnGen1, oRejRoot, oRejChild), List(pGen1, pMisc), 10)
      })
      .then({
        val oGen2: QOffer = {
          id: 22, scopeKind: ScopeSpan, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: 23, atUs: 210, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(), readRevisions: Map(), readBeatRange: noRangeRead, status: OfferPending, resolvedByOfferId: 0,
        }
        val pGen2: QOfferProposal = { id: 24, scopeKind: ScopeSpan, alternativeGroup: 0, supersedesProposals: Set(20), offerIds: List(22), groups: List() }
        stepPublishOffersAndProposals(List(oGen2), List(pGen2), 3)
      })
      .then(all {
        assert(allInvariants),
        assert(offers.get(12).status == OfferSuperseded),
        assert(evaluateOfferLive(doc, offers, rejections, 14) == LiveBlockedByDep),
        stepRejectOffers(List(16))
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
        assert(doc.segments.get(5).approved),
        stepMoveBeat(3, 240)
      })
      .then(all {
        assert(allInvariants),
        assert(doc.segments.get(5).approved),
        stepPlaceBoundary(350)
      })
      .then(all {
        assert(allInvariants),
        assert(doc.segments.get(8).approved and doc.segments.get(9).approved),
        stepRemoveBoundary(7)
      })
      .then(all {
        assert(allInvariants),
        assert(doc.segments.get(10).approved),
        stepRetract(2)
      })
      .then(all {
        assert(allInvariants),
        assert(orphanedTxIds.contains(3) and orphanedTxIds.contains(6)),
        assert(doc.sounds.get(2).endUs == 300),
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
      .then(stepSchedEnqueueTargeted(MicroAssist, Set(Landmarks)))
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
        assert(sched.inFlightNodes == Set(Landmarks)),
        assert(not(sched.inFlightNodes.contains(SoundsNode))),
        stepSchedCompleteNode(Landmarks)
      })
      .then(all {
        assert(allInvariants),
        assert(sched.publishedRuns.contains({ lane: MicroAssist, gen: 1 })),
        stepSchedEnqueue(HeavyRecompute)
      })
      .then(stepSchedCompleteNode(SoundsNode))
      .then(stepSchedCompleteNode(SegmentationNode))
      .then(stepSchedCompleteNode(Progression))
      .then(stepSchedCompleteNode(Propagation))
      .then(all {
        assert(allInvariants),
        assert(isNodeCached(sched, docStateStamp(doc, rejections), Evidence)),
        assert(isNodeCached(sched, docStateStamp(doc, rejections), Landmarks)),
        assert(isNodeCached(sched, docStateStamp(doc, rejections), SoundsNode)),
        assert(isNodeCached(sched, docStateStamp(doc, rejections), Progression)),
        // Edit a beat + place a boundary -> invalidates Segmentation/Progression/Propagation while Evidence, Landmarks, AND tempo-free SoundsNode stay cached!
        stepPlaceBeat(300, ClampIntent)
      })
      .then(stepPlaceBoundary(500))
      .then(all {
        assert(allInvariants),
        assert(isNodeCached(sched, docStateStamp(doc, rejections), Evidence)),
        assert(isNodeCached(sched, docStateStamp(doc, rejections), Landmarks)),
        assert(isNodeCached(sched, docStateStamp(doc, rejections), SoundsNode)),
        assert(not(isNodeCached(sched, docStateStamp(doc, rejections), SegmentationNode))),
        assert(not(isNodeCached(sched, docStateStamp(doc, rejections), Progression))),
        stepSchedStaleComplete(HeavyRecompute, 0)
      })
      .then(all {
        assert(allInvariants),
        assert(sched.fencedDropCount == 1),
        stepSchedDispose
      })
      .expect(allInvariants and sched.disposed and not(isNodeCached(sched, docStateStamp(doc, rejections), Evidence)))

  run multiPhraseProposalBatchSubsetAndCompetingVoicesTest =
    init
      .then(stepPlaceBeat(100, ObserveIntent))
      .then({
        // 1. Multi-phrase proposal: Phrase 1 ([0, 300]: o1=3, o2=4) + Phrase 2 ([600, 900]: o3=5) with localized range stamps!
        val oP1a: QOffer = {
          id: 3, scopeKind: ScopeSpan, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: 6, atUs: 150, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(), readRevisions: Map(), readBeatRange: makeBeatRangeRead(doc, 0, 300), status: OfferPending, resolvedByOfferId: 0,
        }
        val oP1b: QOffer = {
          id: 4, scopeKind: ScopeSpan, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: 7, atUs: 250, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(), readRevisions: Map(), readBeatRange: makeBeatRangeRead(doc, 0, 300), status: OfferPending, resolvedByOfferId: 0,
        }
        val oP2: QOffer = {
          id: 5, scopeKind: ScopeSpan, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertBeat({ id: 8, atUs: 700, provKind: POffer, setIntent: false, intent: NoIntent, boundSoundId: 0 })),
          challenges: Set(), readRevisions: Map(), readBeatRange: makeBeatRangeRead(doc, 600, 900), status: OfferPending, resolvedByOfferId: 0,
        }
        val gP1: QOfferGroup = { id: 9, alternativeGroup: 0, offerIds: List(3, 4) }
        val gP2: QOfferGroup = { id: 10, alternativeGroup: 0, offerIds: List(5) }
        val propPhrases: QOfferProposal = { id: 11, scopeKind: ScopeSong, alternativeGroup: 0, supersedesProposals: Set(), offerIds: List(), groups: List(gP1, gP2) }

        // 2. Competing multi-voice Sound proposals at timestamp [400, 550]: Chord A (voices 12, 13) vs Chord B (voice 14)
        val vA1: QOffer = {
          id: 12, scopeKind: ScopeSpan, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertSound({ id: 15, startUs: 400, endUs: 550, endEstimated: false, anchors: Set(400), provKind: POffer, clampedFacets: Set(), observedFacets: Set() })),
          challenges: Set(), readRevisions: Map(), readBeatRange: noRangeRead, status: OfferPending, resolvedByOfferId: 0,
        }
        val vA2: QOffer = {
          id: 13, scopeKind: ScopeSpan, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertSound({ id: 16, startUs: 400, endUs: 550, endEstimated: false, anchors: Set(400), provKind: POffer, clampedFacets: Set(), observedFacets: Set() })),
          challenges: Set(), readRevisions: Map(), readBeatRange: noRangeRead, status: OfferPending, resolvedByOfferId: 0,
        }
        val vB1: QOffer = {
          id: 14, scopeKind: ScopeSpan, dependsOn: List(), conflictsWith: Set(), supersedes: Set(), alternativeGroup: 0,
          ops: List(OpUpsertSound({ id: 17, startUs: 400, endUs: 550, endEstimated: false, anchors: Set(400), provKind: POffer, clampedFacets: Set(), observedFacets: Set() })),
          challenges: Set(), readRevisions: Map(), readBeatRange: noRangeRead, status: OfferPending, resolvedByOfferId: 0,
        }
        val propChordA: QOfferProposal = { id: 18, scopeKind: ScopeSpan, alternativeGroup: 77, supersedesProposals: Set(), offerIds: List(12, 13), groups: List() }
        val propChordB: QOfferProposal = { id: 19, scopeKind: ScopeSpan, alternativeGroup: 77, supersedesProposals: Set(), offerIds: List(14), groups: List() }

        stepPublishOffersAndProposals(List(oP1a, oP1b, oP2, vA1, vA2, vB1), List(propPhrases, propChordA, propChordB), 18)
      })
      .then(all {
        assert(allInvariants),
        // Chord voices 12 & 13 within Chord A do NOT conflict, while both conflict with Chord B's voice 14!
        assert(not(offers.get(12).conflictsWith.contains(13))),
        assert(offers.get(12).conflictsWith.contains(14) and offers.get(13).conflictsWith.contains(14)),
        // Accept Phrase 1 batch [3, 4] in 1 atomic tx -> Phrase 2 (offer 5) with localized range stamp [600, 900] stays LiveReady!
        stepAcceptOffers(List(3, 4), Set())
      })
      .then(all {
        assert(allInvariants),
        assert(offers.get(3).status == OfferAccepted and offers.get(4).status == OfferAccepted),
        assert(evaluateOfferLive(doc, offers, rejections, 5) == LiveReady),
        // Partial voice selection: accept ONLY voice 12 from Chord A -> voice 13 stays LiveReady while competing Chord B (14) is invalidated!
        stepAcceptOffers(List(12), Set())
      })
      .then(all {
        assert(allInvariants),
        assert(offers.get(12).status == OfferAccepted),
        assert(evaluateOfferLive(doc, offers, rejections, 13) == LiveReady),
        assert(offers.get(14).status == OfferInvalidated),
        // Retract partial voice tx (txId = 3) -> revives competing Chord B (14) back to OfferPending/LiveReady!
        stepRetract(3)
      })
      .expect(
        allInvariants
        and offers.get(12).status == OfferPending
        and offers.get(14).status == OfferPending
        and evaluateOfferLive(doc, offers, rejections, 14) == LiveReady
        and evaluateOfferLive(doc, offers, rejections, 5) == LiveReady
      )

  run fourBarSnapAndIndependentSoundBarsTest =
    init
      .then(stepPlaceSound(200, 400, true))
      .then(stepPlaceSound(550, 850, false))
      .then(stepPlaceBeat(180, ObserveIntent))
      .then(stepPlaceBoundary(500))
      .then(all {
        assert(allInvariants),
        // 1. Snap beat 4 to sound 2 -> moves to 200 and binds sound 2
        stepSnapBeat(4, 2)
      })
      .then(all {
        assert(allInvariants),
        assert(doc.beats.get(4).atUs == 200 and doc.beats.get(4).boundSoundId == 2),
        // 2. Snap boundary 5 with out-of-range target 0 -> clamps strictly inside neighbor segments [1, 999] to 1!
        stepSnapBoundary(5, 0)
      })
      .then(all {
        assert(allInvariants),
        assert(doc.boundaries.get(5).atUs == 1),
        // 3. Snap sound 3's start bar to sound 2's start (200) -> start becomes 200, end stays 850, anchors bounded!
        stepSnapSoundStart(3, 2)
      })
      .then(all {
        assert(allInvariants),
        assert(doc.sounds.get(3).startUs == 200 and doc.sounds.get(3).endUs == 850),
        // 4. Snap sound 2's end bar to sound 3's end (850) -> end becomes 850, endEstimated becomes false, SpanFacet clamped!
        stepSnapSoundEnd(2, 3)
      })
      .expect(
        allInvariants
        and doc.sounds.get(2).startUs == 200
        and doc.sounds.get(2).endUs == 850
        and not(doc.sounds.get(2).endEstimated)
        and doc.sounds.get(2).clampedFacets.contains(SpanFacet)
      )

  run semanticBarSnapsAndAnchorHygieneTest =
    init
      .then(stepPlaceSound(200, 600, true))
      .then(stepMoveSoundStartBar(2, 350))
      .then(all {
        assert(allInvariants),
        val pool = List(
          { role: RAttack, atUs: 350, soundId: 2 },
          { role: RRelease, atUs: 310, soundId: 9 },
          { role: RAttack, atUs: 320, soundId: 9 },
          { role: RPCenter, atUs: 312, soundId: 9 },
          { role: RHarmonic, atUs: 260, soundId: 9 },
          { role: RAttack, atUs: 210, soundId: 9 },
          { role: RAttack, atUs: 410, soundId: 9 },
          { role: RAttack, atUs: 418, soundId: 9 },
          { role: RHarmonic, atUs: 480, soundId: 9 },
          { role: RAttack, atUs: 650, soundId: 9 }
        )
        val resStart = resolveSemanticSnapsModel(BarSoundStart, 350, 0, 599, 2, 300, 15, 2, 2, pool)
        val resEnd = resolveSemanticSnapsModel(BarSoundEnd, 600, 351, 1000, 2, 300, 15, 2, 2, pool)
        all {
          // Self-sound (2), release role (310), <15us duplicate (312 vs 320, 418 vs 410), and >maxUs (650) are excluded; capped at <=2 per side!
          assert(resStart.before.length() == 2),
          assert(resStart.before[0].atUs == 320 and resStart.before[1].atUs == 260),
          assert(resStart.after.length() == 2),
          assert(resStart.after[0].atUs == 410 and resStart.after[1].atUs == 480),
          // sound_end excludes p_center and < minUs (351), keeps >=15us separated valid landmarks
          assert(resEnd.before.length() == 2),
          assert(resEnd.after.length() == 1 and resEnd.after[0].atUs == 650),
          stepMoveSoundEndBar(2, 500)
        }
      })
      .expect(allInvariants and doc.sounds.get(2).anchors.size() >= 1)
}

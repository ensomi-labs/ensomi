// Formal specification of the v2 DAG scheduler algebra (lane cancellation, generation fencing,
// ref-counted shared tasks, and read-stamp/rejection cache invalidation) — NOT the forthcoming
// Rhythm-Grammar IR. `SoundsNode` remains parked/optional pending POC validation
// (`d-poc-before-kernel-trim-20261207`); DAG topology will evolve once `M0` grammar-space freezes.
module scheduler_model {
  type DagNode =
    | Evidence
    | Landmarks
    | SoundsNode
    | SegmentationNode
    | Progression
    | Propagation

  type Lane =
    | SongOpen
    | MicroAssist
    | HeavyRecompute

  type StateStamp = {
    soundsRev: int,
    segmentationRev: int,
    pulseRev: int,
    rejectionsRev: int,
  }

  type PublishedRun = {
    lane: Lane,
    gen: int,
  }

  type SchedState = {
    disposed: bool,
    laneGen: Lane -> int,
    activeLanes: Set[Lane],
    laneTargets: Lane -> Set[DagNode],
    inFlightNodes: Set[DagNode],
    inFlightStamp: DagNode -> StateStamp,
    nodeSubscribers: DagNode -> Set[Lane],
    hasCache: DagNode -> bool,
    cachedStamp: DagNode -> StateStamp,
    publishedRuns: Set[PublishedRun],
    fencedDropCount: int,
  }

  pure val allNodes: Set[DagNode] = Set(
    Evidence,
    Landmarks,
    SoundsNode,
    SegmentationNode,
    Progression,
    Propagation
  )

  pure val allLanes: Set[Lane] = Set(SongOpen, MicroAssist, HeavyRecompute)

  // Tempo-free SoundsNode topology: SegmentationNode depends on {Evidence, SoundsNode}, while SoundsNode depends ONLY on {Evidence}.
  pure def nodeDeps(n: DagNode): Set[DagNode] = {
    match n {
      | Evidence => Set()
      | Landmarks => Set(Evidence)
      | SoundsNode => Set(Evidence)
      | SegmentationNode => Set(Evidence, SoundsNode)
      | Progression => Set(Evidence, Landmarks, SoundsNode, SegmentationNode)
      | Propagation => Set(Evidence, SoundsNode, Progression)
    }
  }

  pure def laneDefaultTargets(l: Lane): Set[DagNode] = {
    match l {
      | SongOpen => Set(Evidence, SoundsNode, SegmentationNode, Progression)
      | MicroAssist => Set(Evidence, Landmarks, SoundsNode)
      | HeavyRecompute => allNodes
    }
  }

  pure def expandTargetDeps(targets: Set[DagNode]): Set[DagNode] = {
    val s1 = targets.fold(targets, (acc, n) => acc.union(nodeDeps(n)))
    val s2 = s1.fold(s1, (acc, n) => acc.union(nodeDeps(n)))
    val s3 = s2.fold(s2, (acc, n) => acc.union(nodeDeps(n)))
    s3.fold(s3, (acc, n) => acc.union(nodeDeps(n)))
  }

  pure def isProposalNode(n: DagNode): bool = {
    n == SoundsNode or n == SegmentationNode or n == Progression or n == Propagation
  }

  pure def isConstraintDependentNode(n: DagNode): bool = {
    n == SegmentationNode or n == Progression or n == Propagation
  }

  pure def stampValidForNode(cached: StateStamp, cur: StateStamp, n: DagNode): bool = {
    if (n == Evidence or n == Landmarks) {
      true
    } else if (n == SoundsNode) {
      cached.soundsRev == cur.soundsRev and cached.rejectionsRev == cur.rejectionsRev
    } else {
      cached == cur
    }
  }

  pure def isNodeValidInCache(
    disposed: bool,
    hasCache: DagNode -> bool,
    cachedStamp: DagNode -> StateStamp,
    curStamp: StateStamp,
    n: DagNode
  ): bool = {
    not(disposed)
    and hasCache.get(n)
    and stampValidForNode(cachedStamp.get(n), curStamp, n)
  }

  pure def isNodeCached(s: SchedState, curStamp: StateStamp, n: DagNode): bool = {
    isNodeValidInCache(s.disposed, s.hasCache, s.cachedStamp, curStamp, n)
  }

  pure def activeNodeDepsForAllowed(allowed: Set[DagNode], n: DagNode): Set[DagNode] = {
    nodeDeps(n).filter(d => allowed.contains(d) or d == Evidence)
  }

  pure def refreshInFlight(
    prev: SchedState,
    curStamp: StateStamp,
    disposed: bool,
    active: Set[Lane],
    laneTargets: Lane -> Set[DagNode],
    hasCache: DagNode -> bool,
    cachedStamp: DagNode -> StateStamp
  ): { inFlight: Set[DagNode], subs: DagNode -> Set[Lane], stamps: DagNode -> StateStamp } = {
    val subs = allNodes.mapBy(n =>
      if (disposed or isNodeValidInCache(disposed, hasCache, cachedStamp, curStamp, n)) {
        Set()
      } else {
        active.filter(l => {
          val allowed = laneTargets.get(l)
          allowed.contains(n)
          and activeNodeDepsForAllowed(allowed, n).forall(d =>
            isNodeValidInCache(disposed, hasCache, cachedStamp, curStamp, d)
          )
        })
      }
    )
    val inFlight = allNodes.filter(n => subs.get(n).size() > 0)
    val stamps = allNodes.mapBy(n =>
      if (prev.inFlightNodes.contains(n) and inFlight.contains(n) and stampValidForNode(prev.inFlightStamp.get(n), curStamp, n)) {
        prev.inFlightStamp.get(n)
      } else {
        curStamp
      }
    )
    { inFlight: inFlight, subs: subs, stamps: stamps }
  }

  pure def initSchedState(initStamp: StateStamp): SchedState = {
    {
      disposed: false,
      laneGen: allLanes.mapBy(_ => 0),
      activeLanes: Set(),
      laneTargets: allLanes.mapBy(l => laneDefaultTargets(l)),
      inFlightNodes: Set(),
      inFlightStamp: allNodes.mapBy(_ => initStamp),
      nodeSubscribers: allNodes.mapBy(_ => Set()),
      hasCache: allNodes.mapBy(_ => false),
      cachedStamp: allNodes.mapBy(_ => initStamp),
      publishedRuns: Set(),
      fencedDropCount: 0,
    }
  }

  pure def settleCompletedLanes(s: SchedState, curStamp: StateStamp): SchedState = {
    if (s.disposed) {
      s
    } else {
      val finished = s.activeLanes.filter(l =>
        s.laneTargets.get(l).forall(n => isNodeCached(s, curStamp, n))
      )
      val newPublished = finished.fold(s.publishedRuns, (acc, l) =>
        acc.union(Set({ lane: l, gen: s.laneGen.get(l) }))
      )
      val remaining = s.activeLanes.exclude(finished)
      val nextFlight = refreshInFlight(s, curStamp, s.disposed, remaining, s.laneTargets, s.hasCache, s.cachedStamp)
      {
        ...s,
        activeLanes: remaining,
        inFlightNodes: nextFlight.inFlight,
        inFlightStamp: nextFlight.stamps,
        nodeSubscribers: nextFlight.subs,
        publishedRuns: newPublished,
      }
    }
  }

  pure def schedEnqueueWithTargets(s: SchedState, curStamp: StateStamp, lane: Lane, reqNodes: Set[DagNode]): SchedState = {
    if (s.disposed) {
      s
    } else {
      val nextGen = s.laneGen.get(lane) + 1
      val nextActive = s.activeLanes.union(Set(lane))
      val nextTargets = s.laneTargets.put(lane, reqNodes)
      val nextFlight = refreshInFlight(s, curStamp, s.disposed, nextActive, nextTargets, s.hasCache, s.cachedStamp)
      val updated = {
        ...s,
        laneGen: s.laneGen.put(lane, nextGen),
        activeLanes: nextActive,
        laneTargets: nextTargets,
        inFlightNodes: nextFlight.inFlight,
        inFlightStamp: nextFlight.stamps,
        nodeSubscribers: nextFlight.subs,
      }
      settleCompletedLanes(updated, curStamp)
    }
  }

  pure def schedEnqueueLane(s: SchedState, curStamp: StateStamp, lane: Lane): SchedState = {
    schedEnqueueWithTargets(s, curStamp, lane, laneDefaultTargets(lane))
  }

  pure def schedEnqueueTargeted(s: SchedState, curStamp: StateStamp, lane: Lane, rawTargets: Set[DagNode]): SchedState = {
    schedEnqueueWithTargets(s, curStamp, lane, expandTargetDeps(rawTargets))
  }

  pure def schedCancelLane(s: SchedState, curStamp: StateStamp, lane: Lane): SchedState = {
    val nextGen = s.laneGen.get(lane) + 1
    val nextActive = s.activeLanes.exclude(Set(lane))
    val nextFlight = refreshInFlight(s, curStamp, s.disposed, nextActive, s.laneTargets, s.hasCache, s.cachedStamp)
    {
      ...s,
      laneGen: s.laneGen.put(lane, nextGen),
      activeLanes: nextActive,
      inFlightNodes: nextFlight.inFlight,
      inFlightStamp: nextFlight.stamps,
      nodeSubscribers: nextFlight.subs,
    }
  }

  pure def canCompleteNode(s: SchedState, curStamp: StateStamp, node: DagNode): bool = {
    not(s.disposed)
    and s.inFlightNodes.contains(node)
    and s.nodeSubscribers.get(node).forall(l =>
      activeNodeDepsForAllowed(s.laneTargets.get(l), node).forall(d => isNodeCached(s, curStamp, d))
    )
  }

  pure def schedCompleteNode(s: SchedState, curStamp: StateStamp, node: DagNode): SchedState = {
    if (not(canCompleteNode(s, curStamp, node))) {
      s
    } else {
      val nextHasCache = s.hasCache.put(node, true)
      val nextCachedStamp = s.cachedStamp.put(node, s.inFlightStamp.get(node))
      val nextFlight = refreshInFlight(s, curStamp, s.disposed, s.activeLanes, s.laneTargets, nextHasCache, nextCachedStamp)
      val updated = {
        ...s,
        hasCache: nextHasCache,
        cachedStamp: nextCachedStamp,
        inFlightNodes: nextFlight.inFlight,
        inFlightStamp: nextFlight.stamps,
        nodeSubscribers: nextFlight.subs,
      }
      settleCompletedLanes(updated, curStamp)
    }
  }

  pure def schedDeliverStaleCompletion(
    s: SchedState,
    curStamp: StateStamp,
    lane: Lane,
    gen: int
  ): SchedState = {
    if (
      not(s.disposed)
      and gen == s.laneGen.get(lane)
      and s.activeLanes.contains(lane)
      and s.laneTargets.get(lane).forall(n => isNodeCached(s, curStamp, n))
    ) {
      settleCompletedLanes(s, curStamp)
    } else {
      { ...s, fencedDropCount: s.fencedDropCount + 1 }
    }
  }

  pure def schedDispose(s: SchedState): SchedState = {
    {
      ...s,
      disposed: true,
      laneGen: allLanes.mapBy(l => s.laneGen.get(l) + 1),
      activeLanes: Set(),
      inFlightNodes: Set(),
      nodeSubscribers: allNodes.mapBy(_ => Set()),
      hasCache: allNodes.mapBy(_ => false),
    }
  }

  // Invariant 1: Tempo-free DAG dependencies (Evidence before everything; SoundsNode before SegmentationNode/Progression/Propagation; SegmentationNode before Progression/Propagation).
  pure def invDagDependencies(s: SchedState, curStamp: StateStamp): bool = {
    val evidenceGate = allNodes.forall(n =>
      (n != Evidence and (isNodeCached(s, curStamp, n) or s.inFlightNodes.contains(n)))
      implies isNodeCached(s, curStamp, Evidence)
    )
    val soundsBeforeSegAndDownstream = Set(SegmentationNode, Progression, Propagation).forall(n =>
      (isNodeCached(s, curStamp, n) or s.inFlightNodes.contains(n))
      implies isNodeCached(s, curStamp, SoundsNode)
    )
    val segBeforeProg = Set(Progression, Propagation).forall(n =>
      (isNodeCached(s, curStamp, n) or s.inFlightNodes.contains(n))
      implies isNodeCached(s, curStamp, SegmentationNode)
    )
    val progBeforeProp =
      (isNodeCached(s, curStamp, Propagation) or s.inFlightNodes.contains(Propagation))
      implies isNodeCached(s, curStamp, Progression)
    val subscribersValid = allNodes.forall(n =>
      s.inFlightNodes.contains(n) implies s.nodeSubscribers.get(n).forall(l =>
        s.activeLanes.contains(l)
        and s.laneTargets.get(l).contains(n)
        and activeNodeDepsForAllowed(s.laneTargets.get(l), n).forall(d => isNodeCached(s, s.inFlightStamp.get(n), d))
      )
    )
    evidenceGate and soundsBeforeSegAndDownstream and segBeforeProg and progBeforeProp and subscribersValid
  }

  // Invariant 2: Shared Evidence & SoundsNode survive HeavyRecompute cancellation when MicroAssist still subscribes to them; dispose clears all active/in-flight/cached state.
  pure def invSharedEvidenceSurvival(
    prev: SchedState,
    curr: SchedState,
    curStamp: StateStamp,
    cancelledHeavy: bool,
    disposedNow: bool
  ): bool = {
    val heavyCancelOk =
      if (cancelledHeavy) {
        val unsubscribedCancelled = allNodes.forall(n =>
          curr.inFlightNodes.contains(n) implies curr.activeLanes.exists(l => curr.laneTargets.get(l).contains(n))
        )
        val evidenceSurvived =
          (
            prev.activeLanes.contains(MicroAssist)
            and prev.laneTargets.get(MicroAssist).contains(Evidence)
            and not(isNodeCached(prev, curStamp, Evidence))
          )
          implies curr.inFlightNodes.contains(Evidence)
        val cachedEvidenceKept =
          isNodeCached(prev, curStamp, Evidence) implies isNodeCached(curr, curStamp, Evidence)
        unsubscribedCancelled and evidenceSurvived and cachedEvidenceKept
      } else {
        true
      }
    val disposeOk =
      if (disposedNow) {
        curr.disposed
        and curr.activeLanes == Set()
        and curr.inFlightNodes == Set()
        and allNodes.forall(n => not(isNodeCached(curr, curStamp, n)))
      } else {
        true
      }
    heavyCancelOk and disposeOk
  }

  // Invariant 3: Tempo-free SoundsNode cache isolation + rejectionsRev proposal cache invalidation.
  pure def invTempoFreeSoundsAndRejectionCache(
    prev: SchedState,
    curr: SchedState,
    prevStamp: StateStamp,
    curStamp: StateStamp
  ): bool = {
    val soundsImmuneToPulseAndSeg =
      if (
        not(curr.disposed)
        and prevStamp.soundsRev == curStamp.soundsRev
        and prevStamp.rejectionsRev == curStamp.rejectionsRev
      ) {
        isNodeCached(prev, prevStamp, SoundsNode) implies isNodeCached(curr, curStamp, SoundsNode)
      } else {
        true
      }
    val rejectionsBustProposalNodes =
      if (curStamp.rejectionsRev > prevStamp.rejectionsRev and prev.activeLanes == Set() and curr.activeLanes == Set()) {
        Set(SoundsNode, SegmentationNode, Progression, Propagation).forall(n =>
          not(isNodeCached(curr, curStamp, n))
        )
      } else {
        true
      }
    soundsImmuneToPulseAndSeg and rejectionsBustProposalNodes
  }

  // Invariant 4: Generation fencing ensures published runs only come from positive, non-future generations.
  pure def invGenerationFencing(s: SchedState): bool = {
    s.publishedRuns.forall(r =>
      r.gen > 0
      and r.gen <= s.laneGen.get(r.lane)
    )
  }
}

module scheduler {
  import scheduler_model.*

  var stamp: StateStamp
  var prevStamp: StateStamp
  var sched: SchedState
  var prevSched: SchedState
  var cancelledHeavy: bool
  var disposedNow: bool

  action init = {
    val s0: StateStamp = { soundsRev: 0, segmentationRev: 0, pulseRev: 0, rejectionsRev: 0 }
    val sc0 = initSchedState(s0)
    all {
      stamp' = s0,
      prevStamp' = s0,
      sched' = sc0,
      prevSched' = sc0,
      cancelledHeavy' = false,
      disposedNow' = false,
    }
  }

  action stepEnqueue(l: Lane): bool = all {
    not(sched.disposed),
    prevStamp' = stamp,
    stamp' = stamp,
    prevSched' = sched,
    sched' = schedEnqueueLane(sched, stamp, l),
    cancelledHeavy' = false,
    disposedNow' = false,
  }

  action stepEnqueueTargeted(l: Lane, targets: Set[DagNode]): bool = all {
    not(sched.disposed),
    targets.size() > 0,
    prevStamp' = stamp,
    stamp' = stamp,
    prevSched' = sched,
    sched' = schedEnqueueTargeted(sched, stamp, l, targets),
    cancelledHeavy' = false,
    disposedNow' = false,
  }

  action stepCancel(l: Lane): bool = all {
    sched.activeLanes.contains(l),
    prevStamp' = stamp,
    stamp' = stamp,
    prevSched' = sched,
    sched' = schedCancelLane(sched, stamp, l),
    cancelledHeavy' = (l == HeavyRecompute),
    disposedNow' = false,
  }

  action stepComplete(n: DagNode): bool = all {
    sched.inFlightNodes.contains(n),
    prevStamp' = stamp,
    stamp' = stamp,
    prevSched' = sched,
    sched' = schedCompleteNode(sched, stamp, n),
    cancelledHeavy' = false,
    disposedNow' = false,
  }

  action stepEditPulse: bool = all {
    sched.activeLanes == Set(),
    prevStamp' = stamp,
    stamp' = { ...stamp, pulseRev: stamp.pulseRev + 1 },
    prevSched' = sched,
    sched' = sched,
    cancelledHeavy' = false,
    disposedNow' = false,
  }

  action stepEditSegmentation: bool = all {
    sched.activeLanes == Set(),
    prevStamp' = stamp,
    stamp' = { ...stamp, segmentationRev: stamp.segmentationRev + 1 },
    prevSched' = sched,
    sched' = sched,
    cancelledHeavy' = false,
    disposedNow' = false,
  }

  action stepEditSounds: bool = all {
    sched.activeLanes == Set(),
    prevStamp' = stamp,
    stamp' = { ...stamp, soundsRev: stamp.soundsRev + 1 },
    prevSched' = sched,
    sched' = sched,
    cancelledHeavy' = false,
    disposedNow' = false,
  }

  action stepRejectOffers: bool = all {
    sched.activeLanes == Set(),
    prevStamp' = stamp,
    stamp' = { ...stamp, rejectionsRev: stamp.rejectionsRev + 1 },
    prevSched' = sched,
    sched' = sched,
    cancelledHeavy' = false,
    disposedNow' = false,
  }

  action stepStale(l: Lane, gen: int): bool = all {
    gen < sched.laneGen.get(l),
    prevStamp' = stamp,
    stamp' = stamp,
    prevSched' = sched,
    sched' = schedDeliverStaleCompletion(sched, stamp, l, gen),
    cancelledHeavy' = false,
    disposedNow' = false,
  }

  action stepDispose: bool = all {
    not(sched.disposed),
    prevStamp' = stamp,
    stamp' = stamp,
    prevSched' = sched,
    sched' = schedDispose(sched),
    cancelledHeavy' = false,
    disposedNow' = true,
  }

  action step = any {
    {
      nondet l = oneOf(allLanes)
      stepEnqueue(l)
    },
    {
      nondet t = oneOf(Set(Set(Landmarks), Set(SoundsNode), Set(Landmarks, SoundsNode), Set(SegmentationNode)))
      stepEnqueueTargeted(MicroAssist, t)
    },
    {
      all {
        sched.activeLanes.size() > 0,
        nondet l = oneOf(sched.activeLanes)
        stepCancel(l)
      }
    },
    {
      all {
        sched.inFlightNodes.size() > 0,
        nondet n = oneOf(sched.inFlightNodes)
        stepComplete(n)
      }
    },
    stepEditPulse,
    stepEditSegmentation,
    stepEditSounds,
    stepRejectOffers,
    {
      all {
        sched.laneGen.get(HeavyRecompute) > 0,
        stepStale(HeavyRecompute, 0)
      }
    },
  }

  val allInvariants: bool = {
    invDagDependencies(sched, stamp)
    and invSharedEvidenceSurvival(prevSched, sched, stamp, cancelledHeavy, disposedNow)
    and invTempoFreeSoundsAndRejectionCache(prevSched, sched, prevStamp, stamp)
    and invGenerationFencing(sched)
  }

  run tempoFreeSoundsTargetsAndRejectionBustTest =
    init
      // 1. Beat/Boundary snap schedules MicroAssist with targets = {Landmarks} -> runs Evidence & Landmarks WITHOUT running SoundsNode!
      .then(stepEnqueueTargeted(MicroAssist, Set(Landmarks)))
      .then(all {
        assert(allInvariants),
        assert(sched.inFlightNodes == Set(Evidence)),
        stepComplete(Evidence)
      })
      .then(all {
        assert(allInvariants),
        assert(sched.inFlightNodes == Set(Landmarks)),
        assert(not(sched.inFlightNodes.contains(SoundsNode))),
        stepComplete(Landmarks)
      })
      .then(all {
        assert(allInvariants),
        assert(sched.publishedRuns.contains({ lane: MicroAssist, gen: 1 })),
        assert(not(isNodeCached(sched, stamp, SoundsNode))),
        // 2. Run full HeavyRecompute -> SegmentationNode waits for SoundsNode!
        stepEnqueue(HeavyRecompute)
      })
      .then(all {
        assert(allInvariants),
        assert(sched.inFlightNodes == Set(SoundsNode)),
        assert(not(sched.inFlightNodes.contains(SegmentationNode))),
        stepComplete(SoundsNode)
      })
      .then(all {
        assert(allInvariants),
        assert(sched.inFlightNodes == Set(SegmentationNode)),
        stepComplete(SegmentationNode)
      })
      .then(stepComplete(Progression))
      .then(stepComplete(Propagation))
      .then(all {
        assert(allInvariants),
        assert(isNodeCached(sched, stamp, SoundsNode)),
        assert(isNodeCached(sched, stamp, SegmentationNode)),
        assert(isNodeCached(sched, stamp, Progression)),
        // 3. Beat (pulseRev) and Boundary (segmentationRev) edits NEVER invalidate SoundsNode cache!
        stepEditPulse
      })
      .then(stepEditSegmentation)
      .then(all {
        assert(allInvariants),
        assert(isNodeCached(sched, stamp, Evidence)),
        assert(isNodeCached(sched, stamp, Landmarks)),
        assert(isNodeCached(sched, stamp, SoundsNode)),
        assert(not(isNodeCached(sched, stamp, SegmentationNode))),
        assert(not(isNodeCached(sched, stamp, Progression))),
        // 4. rejectOffers increments rejectionsRev -> busts SoundsNode & proposal caches while keeping Evidence & Landmarks warm!
        stepRejectOffers
      })
      .expect(
        allInvariants
        and isNodeCached(sched, stamp, Evidence)
        and isNodeCached(sched, stamp, Landmarks)
        and not(isNodeCached(sched, stamp, SoundsNode))
      )
}

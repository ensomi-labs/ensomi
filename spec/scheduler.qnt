module scheduler {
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
  }

  type PublishedRun = {
    lane: Lane,
    gen: int,
  }

  type SchedState = {
    disposed: bool,
    laneGen: Lane -> int,
    activeLanes: Set[Lane],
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

  pure def nodeDeps(n: DagNode): Set[DagNode] = {
    match n {
      | Evidence => Set()
      | Landmarks => Set(Evidence)
      | SoundsNode => Set(Evidence)
      | SegmentationNode => Set(Evidence)
      | Progression => Set(Evidence, Landmarks, SoundsNode, SegmentationNode)
      | Propagation => Set(Evidence, SoundsNode, Progression)
    }
  }

  pure def laneRequiredNodes(l: Lane): Set[DagNode] = {
    match l {
      | SongOpen => Set(Evidence, SoundsNode, SegmentationNode, Progression)
      | MicroAssist => Set(Evidence, Landmarks)
      | HeavyRecompute => allNodes
    }
  }

  pure def isStateDependentNode(n: DagNode): bool = {
    n == SegmentationNode or n == Progression or n == Propagation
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
    and (not(isStateDependentNode(n)) or cachedStamp.get(n) == curStamp)
  }

  pure def isNodeCached(s: SchedState, curStamp: StateStamp, n: DagNode): bool = {
    isNodeValidInCache(s.disposed, s.hasCache, s.cachedStamp, curStamp, n)
  }

  pure def areDepsCached(s: SchedState, curStamp: StateStamp, n: DagNode): bool = {
    nodeDeps(n).forall(d => isNodeCached(s, curStamp, d))
  }

  pure def refreshInFlight(
    prev: SchedState,
    curStamp: StateStamp,
    disposed: bool,
    active: Set[Lane],
    hasCache: DagNode -> bool,
    cachedStamp: DagNode -> StateStamp
  ): { inFlight: Set[DagNode], subs: DagNode -> Set[Lane], stamps: DagNode -> StateStamp } = {
    val subs = allNodes.mapBy(n =>
      if (disposed or isNodeValidInCache(disposed, hasCache, cachedStamp, curStamp, n)) {
        Set()
      } else {
        val depsReady = nodeDeps(n).forall(d =>
          isNodeValidInCache(disposed, hasCache, cachedStamp, curStamp, d)
        )
        if (depsReady) {
          active.filter(l => laneRequiredNodes(l).contains(n))
        } else {
          Set()
        }
      }
    )
    val inFlight = allNodes.filter(n => subs.get(n).size() > 0)
    val stamps = allNodes.mapBy(n =>
      if (prev.inFlightNodes.contains(n) and inFlight.contains(n)) {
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
        laneRequiredNodes(l).forall(n => isNodeCached(s, curStamp, n))
      )
      val newPublished = finished.fold(s.publishedRuns, (acc, l) =>
        acc.union(Set({ lane: l, gen: s.laneGen.get(l) }))
      )
      val remaining = s.activeLanes.exclude(finished)
      val nextFlight = refreshInFlight(s, curStamp, s.disposed, remaining, s.hasCache, s.cachedStamp)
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

  pure def schedEnqueueLane(s: SchedState, curStamp: StateStamp, lane: Lane): SchedState = {
    if (s.disposed) {
      s
    } else {
      val nextGen = s.laneGen.get(lane) + 1
      val nextActive = s.activeLanes.union(Set(lane))
      val nextFlight = refreshInFlight(s, curStamp, s.disposed, nextActive, s.hasCache, s.cachedStamp)
      val updated = {
        ...s,
        laneGen: s.laneGen.put(lane, nextGen),
        activeLanes: nextActive,
        inFlightNodes: nextFlight.inFlight,
        inFlightStamp: nextFlight.stamps,
        nodeSubscribers: nextFlight.subs,
      }
      settleCompletedLanes(updated, curStamp)
    }
  }

  pure def schedCancelLane(s: SchedState, curStamp: StateStamp, lane: Lane): SchedState = {
    val nextGen = s.laneGen.get(lane) + 1
    val nextActive = s.activeLanes.exclude(Set(lane))
    val nextFlight = refreshInFlight(s, curStamp, s.disposed, nextActive, s.hasCache, s.cachedStamp)
    {
      ...s,
      laneGen: s.laneGen.put(lane, nextGen),
      activeLanes: nextActive,
      inFlightNodes: nextFlight.inFlight,
      inFlightStamp: nextFlight.stamps,
      nodeSubscribers: nextFlight.subs,
    }
  }

  pure def schedCompleteNode(s: SchedState, curStamp: StateStamp, node: DagNode): SchedState = {
    if (s.disposed or not(s.inFlightNodes.contains(node)) or not(areDepsCached(s, curStamp, node))) {
      s
    } else {
      val nextHasCache = s.hasCache.put(node, true)
      val nextCachedStamp = s.cachedStamp.put(node, s.inFlightStamp.get(node))
      val nextFlight = refreshInFlight(s, curStamp, s.disposed, s.activeLanes, nextHasCache, nextCachedStamp)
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
      and laneRequiredNodes(lane).forall(n => isNodeCached(s, curStamp, n))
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

  // Invariant 1: No downstream node is validly cached or in-flight without valid cached upstream dependencies (and cached Evidence).
  pure def invDagDependencies(s: SchedState, curStamp: StateStamp): bool = {
    allNodes.forall(n =>
      (isNodeCached(s, curStamp, n) implies areDepsCached(s, curStamp, n))
      and (s.inFlightNodes.contains(n) implies areDepsCached(s, s.inFlightStamp.get(n), n))
      and (
        (n != Evidence and (isNodeCached(s, curStamp, n) or s.inFlightNodes.contains(n)))
        implies isNodeCached(s, curStamp, Evidence)
      )
    )
  }

  // Invariant 2: Shared Evidence survives HeavyRecompute cancellation when MicroAssist still depends on it; dispose clears all active/in-flight/cached state.
  pure def invSharedEvidenceSurvival(
    prev: SchedState,
    curr: SchedState,
    curStamp: StateStamp,
    cancelledHeavy: bool,
    disposedNow: bool
  ): bool = {
    val heavyCancelOk =
      if (cancelledHeavy) {
        val downstreamCancelled =
          not(curr.activeLanes.contains(SongOpen)) implies (
            not(curr.inFlightNodes.contains(SoundsNode))
            and not(curr.inFlightNodes.contains(SegmentationNode))
            and not(curr.inFlightNodes.contains(Progression))
            and not(curr.inFlightNodes.contains(Propagation))
          )
        val evidenceSurvived =
          (prev.activeLanes.contains(MicroAssist) and not(isNodeCached(prev, curStamp, Evidence)))
          implies curr.inFlightNodes.contains(Evidence)
        val cachedEvidenceKept =
          isNodeCached(prev, curStamp, Evidence) implies isNodeCached(curr, curStamp, Evidence)
        downstreamCancelled and evidenceSurvived and cachedEvidenceKept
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

  // Invariant 3: Generation fencing ensures published runs only come from positive, non-future generations.
  pure def invGenerationFencing(s: SchedState): bool = {
    s.publishedRuns.forall(r =>
      r.gen > 0
      and r.gen <= s.laneGen.get(r.lane)
    )
  }
}

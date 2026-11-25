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

  type PublishedRun = {
    lane: Lane,
    epoch: int,
    gen: int,
  }

  type SchedState = {
    audioEpoch: int,
    laneGen: Lane -> int,
    activeLanes: Set[Lane],
    laneEpoch: Lane -> int,
    inFlightNodes: Set[DagNode],
    nodeSubscribers: DagNode -> Set[Lane],
    cachedEpoch: DagNode -> int,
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

  pure def isNodeCached(s: SchedState, n: DagNode): bool = {
    s.cachedEpoch.get(n) == s.audioEpoch
  }

  pure def areDepsCached(s: SchedState, n: DagNode): bool = {
    nodeDeps(n).forall(d => isNodeCached(s, d))
  }

  pure def refreshInFlight(
    epoch: int,
    active: Set[Lane],
    cached: DagNode -> int
  ): { inFlight: Set[DagNode], subs: DagNode -> Set[Lane] } = {
    val subs = allNodes.mapBy(n =>
      if (cached.get(n) == epoch) {
        Set()
      } else {
        val depsReady = nodeDeps(n).forall(d => cached.get(d) == epoch)
        if (depsReady) {
          active.filter(l => laneRequiredNodes(l).contains(n))
        } else {
          Set()
        }
      }
    )
    val inFlight = allNodes.filter(n => subs.get(n).size() > 0)
    { inFlight: inFlight, subs: subs }
  }

  pure def initSchedState(initialEpoch: int): SchedState = {
    {
      audioEpoch: initialEpoch,
      laneGen: allLanes.mapBy(_ => 0),
      activeLanes: Set(),
      laneEpoch: allLanes.mapBy(_ => initialEpoch),
      inFlightNodes: Set(),
      nodeSubscribers: allNodes.mapBy(_ => Set()),
      cachedEpoch: allNodes.mapBy(_ => 0),
      publishedRuns: Set(),
      fencedDropCount: 0,
    }
  }

  pure def schedAdvanceEpoch(s: SchedState): SchedState = {
    val nextEpoch = s.audioEpoch + 1
    {
      ...s,
      audioEpoch: nextEpoch,
      laneGen: allLanes.mapBy(l => s.laneGen.get(l) + 1),
      activeLanes: Set(),
      laneEpoch: allLanes.mapBy(_ => nextEpoch),
      inFlightNodes: Set(),
      nodeSubscribers: allNodes.mapBy(_ => Set()),
      publishedRuns: Set(),
    }
  }

  pure def settleCompletedLanes(s: SchedState): SchedState = {
    val finished = s.activeLanes.filter(l =>
      laneRequiredNodes(l).forall(n => s.cachedEpoch.get(n) == s.audioEpoch)
    )
    val newPublished = finished.fold(s.publishedRuns, (acc, l) =>
      acc.union(Set({ lane: l, epoch: s.audioEpoch, gen: s.laneGen.get(l) }))
    )
    val remaining = s.activeLanes.exclude(finished)
    val nextFlight = refreshInFlight(s.audioEpoch, remaining, s.cachedEpoch)
    {
      ...s,
      activeLanes: remaining,
      inFlightNodes: nextFlight.inFlight,
      nodeSubscribers: nextFlight.subs,
      publishedRuns: newPublished,
    }
  }

  pure def schedEnqueueLane(s: SchedState, lane: Lane): SchedState = {
    val nextGen = s.laneGen.get(lane) + 1
    val nextActive = s.activeLanes.union(Set(lane))
    val nextFlight = refreshInFlight(s.audioEpoch, nextActive, s.cachedEpoch)
    val updated = {
      ...s,
      laneGen: s.laneGen.put(lane, nextGen),
      activeLanes: nextActive,
      laneEpoch: s.laneEpoch.put(lane, s.audioEpoch),
      inFlightNodes: nextFlight.inFlight,
      nodeSubscribers: nextFlight.subs,
    }
    settleCompletedLanes(updated)
  }

  pure def schedCancelLane(s: SchedState, lane: Lane): SchedState = {
    val nextGen = s.laneGen.get(lane) + 1
    val nextActive = s.activeLanes.exclude(Set(lane))
    val nextFlight = refreshInFlight(s.audioEpoch, nextActive, s.cachedEpoch)
    {
      ...s,
      laneGen: s.laneGen.put(lane, nextGen),
      activeLanes: nextActive,
      inFlightNodes: nextFlight.inFlight,
      nodeSubscribers: nextFlight.subs,
    }
  }

  pure def schedCompleteNode(s: SchedState, node: DagNode): SchedState = {
    if (not(s.inFlightNodes.contains(node)) or not(areDepsCached(s, node))) {
      s
    } else {
      val nextCached = s.cachedEpoch.put(node, s.audioEpoch)
      val nextFlight = refreshInFlight(s.audioEpoch, s.activeLanes, nextCached)
      val updated = {
        ...s,
        cachedEpoch: nextCached,
        inFlightNodes: nextFlight.inFlight,
        nodeSubscribers: nextFlight.subs,
      }
      settleCompletedLanes(updated)
    }
  }

  pure def schedDeliverStaleCompletion(
    s: SchedState,
    lane: Lane,
    epoch: int,
    gen: int
  ): SchedState = {
    if (
      epoch == s.audioEpoch
      and gen == s.laneGen.get(lane)
      and s.activeLanes.contains(lane)
      and laneRequiredNodes(lane).forall(n => isNodeCached(s, n))
    ) {
      settleCompletedLanes(s)
    } else {
      { ...s, fencedDropCount: s.fencedDropCount + 1 }
    }
  }

  // Invariant 1: No downstream node is cached or in-flight without valid cached Evidence (and all upstream deps) at current audioEpoch.
  pure def invDagDependencies(s: SchedState): bool = {
    allNodes.forall(n =>
      (isNodeCached(s, n) implies areDepsCached(s, n))
      and (s.inFlightNodes.contains(n) implies areDepsCached(s, n))
      and (
        (n != Evidence and (isNodeCached(s, n) or s.inFlightNodes.contains(n)))
        implies isNodeCached(s, Evidence)
      )
    )
  }

  // Invariant 2: Shared Evidence survives HeavyRecompute preemption when MicroAssist/SongOpen still depends on it; epoch advance clears all lanes & old caches.
  pure def invSharedEvidenceSurvival(
    prev: SchedState,
    curr: SchedState,
    cancelledHeavy: bool,
    advancedEpoch: bool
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
          (prev.activeLanes.contains(MicroAssist) and not(isNodeCached(prev, Evidence)))
          implies curr.inFlightNodes.contains(Evidence)
        val cachedEvidenceKept =
          isNodeCached(prev, Evidence) implies isNodeCached(curr, Evidence)
        downstreamCancelled and evidenceSurvived and cachedEvidenceKept
      } else {
        true
      }
    val epochAdvanceOk =
      if (advancedEpoch) {
        curr.activeLanes == Set()
        and curr.inFlightNodes == Set()
        and allNodes.forall(n => not(isNodeCached(curr, n)))
        and curr.publishedRuns == Set()
      } else {
        true
      }
    heavyCancelOk and epochAdvanceOk
  }

  // Invariant 3: Generation fencing ensures published runs only match current audioEpoch and <= current laneGen (never from stale/cancelled runs).
  pure def invGenerationFencing(s: SchedState): bool = {
    s.publishedRuns.forall(r =>
      r.epoch == s.audioEpoch
      and r.gen > 0
      and r.gen <= s.laneGen.get(r.lane)
    )
  }
}

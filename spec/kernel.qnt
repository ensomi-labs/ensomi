// Abstract formal protocol for Ensomi's epistemic locks (`None | Observe | Clamp`, region `Keep`),
// challenge-gated offer lifecycle (`Pending | Accepted | Rejected | Superseded | Invalidated`),
// and append-only journal retraction / undo-redo commutativity & monotonic revision invariants.
// Async DAG concurrency & generation fencing live in `spec/scheduler.qnt`.
module kernel {
  pure val REGIONS: Set[int] = Set(1, 2, 3)
  pure val TOKENS: Set[int] = Set(1, 2, 3, 4)

  type IntentState = None | Observe | Clamp
  type ChallengeKind = OverrideClamp | ReopenKeep
  type OfferStatus = Pending | Accepted | Rejected | Superseded | Invalidated
  type OfferLive = LiveReady | LiveRequiresChallenge | LiveBlockedByKeep | LiveBlockedByClamp | LiveBlockedByDep | LiveStale | LiveSuppressed | LiveInvalid | LiveResolved
  type Entity = { id: int, region: int, token: int, intent: IntentState, fromOffer: bool, rev: int }
  type RegionState = { id: int, kept: bool, rev: int }
  type Challenge = { kind: ChallengeKind, targetId: int }
  type RegSig = Set[{ id: int, rev: int }]

  type Op =
    | OpUpsert({ id: int, region: int, token: int, setIntent: bool, intent: IntentState })
    | OpRemove({ id: int }) | OpSetIntent({ id: int, intent: IntentState }) | OpSetKeep({ region: int, kept: bool })

  type Offer = {
    id: int, dependsOn: List[int], conflictsWith: Set[int], supersedes: Set[int], altGroup: int,
    ops: List[Op], challenges: Set[Challenge], readRevs: int -> int, readRegion: int, readRegionSig: RegSig, status: OfferStatus, resolvedBy: int,
  }
  type Tx = { txId: int, isOffer: bool, primaryOfferId: int, offerIds: List[int], ops: List[Op], auths: Set[Challenge], prereqIds: Set[int], createdIds: Set[int] }
  type JournalEntry = JTx(Tx) | JPublish(List[Offer]) | JReject(List[int])
  type LayerRevs = { segmentationRev: int, pulseRev: int, offersRev: int }
  type DocState = { entities: int -> Entity, regions: int -> RegionState, retiredIds: Set[int], revs: LayerRevs, nextRev: int }

  type StepRecord =
    | StepInit | StepPublishOffers({ offers: List[Offer] }) | StepRejectOffers({ offerIds: List[int] })
    | StepUserTx({ txId: int, label: str, ops: List[Op], prereqIds: Set[int], createdIds: Set[int], dirtyLayers: Set[int] })
    | StepAcceptOffers({ txId: int, targetOfferIds: List[int], acceptedIds: List[int], auths: Set[Challenge] })
    | StepUndo({ targetTxId: int }) | StepRedo({ targetTxId: int }) | StepRetract({ targetTxId: int }) | StepUnretract({ targetTxId: int })

  pure val SEED_DOC: DocState = { entities: Map(), regions: Map(), retiredIds: Set(), revs: { segmentationRev: 0, pulseRev: 0, offersRev: 0 }, nextRev: 2 }
  pure def mkOffer(id: int, deps: List[int], sup: Set[int], alt: int, ops: List[Op], chs: Set[Challenge], revs: int -> int, rReg: int, rSig: RegSig): Offer =
    { id: id, dependsOn: deps, conflictsWith: Set(), supersedes: sup, altGroup: alt, ops: ops, challenges: chs, readRevs: revs, readRegion: rReg, readRegionSig: rSig, status: Pending, resolvedBy: 0 }

  // Layer IDs: 1 = segmentation (regions/Keep), 2 = pulse (entities), 3 = offers
  pure def advanceLayers(r: LayerRevs, d: Set[int]): LayerRevs = {
    segmentationRev: if (d.contains(1)) r.segmentationRev + 1 else r.segmentationRev,
    pulseRev: if (d.contains(2)) r.pulseRev + 1 else r.pulseRev,
    offersRev: if (d.contains(3)) r.offersRev + 1 else r.offersRev,
  }
  pure def removeKey(m: int -> a, k: int): int -> a = m.keys().exclude(Set(k)).mapBy(x => m.get(x))
  pure def intentRank(i: IntentState): int = match i { | None => 0 | Observe => 1 | Clamp => 2 }
  pure def activeIds(d: DocState): Set[int] = d.entities.keys().union(d.regions.keys())
  pure def committedTxIds(j: List[JournalEntry]): Set[int] = j.foldl(Set(), (s, e) => match e { | JTx(tx) => s.union(Set(tx.txId)) | _ => s })
  pure def entityRev(d: DocState, id: int): int = if (d.entities.keys().contains(id)) d.entities.get(id).rev else if (d.regions.keys().contains(id)) d.regions.get(id).rev else 0
  pure def regionSig(d: DocState, r: int): RegSig = d.entities.keys().filter(id => d.entities.get(id).region == r).fold(Set(), (acc, id) => acc.union(Set({ id: id, rev: d.entities.get(id).rev })))
  pure def readStampMatches(d: DocState, revs: int -> int, rReg: int, rSig: RegSig): bool = revs.keys().forall(id => entityRev(d, id) == revs.get(id)) and (rReg == 0 or regionSig(d, rReg) == rSig)
  pure def isSuppressed(d: DocState, m: int -> Offer, ops: List[Op]): bool =
    ops.length() > 0 and m.keys().exists(oid => { val r = m.get(oid); r.status == Rejected and r.ops == ops and readStampMatches(d, r.readRevs, r.readRegion, r.readRegionSig) })
  pure def hasAuth(chs: Set[Challenge], auths: Set[Challenge], kind: ChallengeKind, targetId: int): bool = chs.contains({ kind: kind, targetId: targetId }) and auths.contains({ kind: kind, targetId: targetId })
  pure def regionProjection(d: DocState, r: int): int -> int = d.entities.keys().filter(id => d.entities.get(id).region == r).mapBy(id => d.entities.get(id).token)

  pure def checkIdDisjointness(d: DocState, offersMap: int -> Offer): bool = {
    val sets = List(d.entities.keys(), d.regions.keys(), offersMap.keys(), d.retiredIds)
    sets.foldl(0, (acc, s) => acc + s.size()) == sets.foldl(Set(), (acc, s) => acc.union(s)).size()
    and d.regions.keys().forall(r => REGIONS.contains(r)) and offersMap.keys().forall(oid => oid >= 4)
    and d.entities.keys().forall(id => id >= 4 and REGIONS.contains(d.entities.get(id).region))
  }

  pure def applyOp(st: { ok: bool, doc: DocState, dirty: Set[int] }, op: Op, isUser: bool): { ok: bool, doc: DocState, dirty: Set[int] } =
    if (not(st.ok)) st else {
      val d = st.doc
      match op {
        | OpUpsert(p) => {
          val ex = d.entities.keys().contains(p.id)
          val idOk = if (ex) d.entities.get(p.id).region == p.region else p.id >= 4 and not(activeIds(d).contains(p.id)) and not(d.retiredIds.contains(p.id))
          val prevI = if (ex) d.entities.get(p.id).intent else None
          val nextI = if (p.setIntent) p.intent else prevI
          if (not(REGIONS.contains(p.region) and idOk and (isUser or intentRank(nextI) <= intentRank(prevI)))) { ...st, ok: false }
          else if (ex and d.entities.get(p.id).token == p.token and prevI == nextI and d.entities.get(p.id).fromOffer == not(isUser)) st
          else { ok: true, doc: { ...d, entities: d.entities.put(p.id, { id: p.id, region: p.region, token: p.token, intent: nextI, fromOffer: not(isUser), rev: d.nextRev }), nextRev: d.nextRev + 1 }, dirty: st.dirty.union(Set(2)) }
        }
        | OpRemove(p) =>
          if (not(d.entities.keys().contains(p.id))) { ...st, ok: false }
          else { ok: true, doc: { ...d, entities: removeKey(d.entities, p.id), retiredIds: d.retiredIds.union(Set(p.id)) }, dirty: st.dirty.union(Set(2)) }
        | OpSetIntent(p) =>
          if (not(d.entities.keys().contains(p.id))) { ...st, ok: false } else {
            val cur = d.entities.get(p.id)
            if (not(isUser) and intentRank(p.intent) > intentRank(cur.intent)) { ...st, ok: false }
            else if (cur.intent == p.intent) st
            else { ok: true, doc: { ...d, entities: d.entities.put(p.id, { ...cur, intent: p.intent, rev: d.nextRev }), nextRev: d.nextRev + 1 }, dirty: st.dirty.union(Set(2)) }
          }
        | OpSetKeep(p) =>
          if (not(isUser and REGIONS.contains(p.region))) { ...st, ok: false }
          else if (d.regions.keys().contains(p.region) and d.regions.get(p.region).kept == p.kept) st
          else { ok: true, doc: { ...d, regions: d.regions.put(p.region, { id: p.region, kept: p.kept, rev: d.nextRev }), nextRev: d.nextRev + 1 }, dirty: st.dirty.union(Set(1)) }
      }
    }

  pure def checkOfferLocks(before: DocState, after: DocState, chs: Set[Challenge], auths: Set[Challenge]): { clampOk: bool, keepOk: bool, authOk: bool } = {
    val authOk = after.entities.keys().forall(id => {
      val ne = after.entities.get(id)
      val ex = before.entities.keys().contains(id)
      ((not(ex) or before.entities.get(id).rev != ne.rev) implies ne.fromOffer) and intentRank(ne.intent) <= (if (ex) intentRank(before.entities.get(id).intent) else 0)
    }) and after.regions.keys().forall(r => after.regions.get(r).kept implies (before.regions.keys().contains(r) and before.regions.get(r).kept))
    val clampOk = before.entities.keys().forall(id => {
      val be = before.entities.get(id)
      be.intent != Clamp or (after.entities.keys().contains(id) and after.entities.get(id).intent == Clamp and after.entities.get(id).token == be.token and after.entities.get(id).region == be.region) or hasAuth(chs, auths, OverrideClamp, id)
    })
    val keepOk = before.regions.keys().forall(r =>
      not(before.regions.get(r).kept) or (after.regions.keys().contains(r) and after.regions.get(r).kept and regionProjection(before, r) == regionProjection(after, r)) or hasAuth(chs, auths, ReopenKeep, r)
    )
    { clampOk: clampOk, keepOk: keepOk, authOk: authOk }
  }

  pure def applyOfferStep(d: DocState, o: Offer, auths: Set[Challenge]): { ok: bool, clampErr: bool, keepErr: bool, doc: DocState, dirty: Set[int] } = {
    val raw = o.ops.foldl({ ok: true, doc: d, dirty: Set() }, (acc, op) => applyOp(acc, op, false))
    if (not(raw.ok)) { ok: false, clampErr: false, keepErr: false, doc: d, dirty: Set() } else {
      val stripped = d.regions.keys().fold({ doc: raw.doc, dirty: raw.dirty }, (acc, r) =>
        if (d.regions.get(r).kept and hasAuth(o.challenges, auths, ReopenKeep, r) and acc.doc.regions.get(r).kept and regionProjection(d, r) != regionProjection(acc.doc, r))
          { doc: { ...acc.doc, regions: acc.doc.regions.put(r, { id: r, kept: false, rev: acc.doc.nextRev }), nextRev: acc.doc.nextRev + 1 }, dirty: acc.dirty.union(Set(1)) }
        else acc
      )
      val locks = checkOfferLocks(d, stripped.doc, o.challenges, auths)
      if (not(checkIdDisjointness(stripped.doc, Map()) and locks.authOk)) { ok: false, clampErr: false, keepErr: false, doc: d, dirty: Set() }
      else if (not(locks.clampOk)) { ok: false, clampErr: true, keepErr: false, doc: d, dirty: Set() }
      else if (not(locks.keepOk)) { ok: false, clampErr: false, keepErr: true, doc: d, dirty: Set() }
      else { ok: true, clampErr: false, keepErr: false, doc: stripped.doc, dirty: stripped.dirty }
    }
  }

  pure def runOfferChain(d: DocState, chain: List[Offer], auths: Set[Challenge]): { ok: bool, clampErr: bool, keepErr: bool, doc: DocState } =
    chain.foldl({ ok: true, clampErr: false, keepErr: false, doc: d }, (acc, co) =>
      if (not(acc.ok)) acc else { val r = applyOfferStep(acc.doc, co, auths); { ok: r.ok, clampErr: r.clampErr, keepErr: r.keepErr, doc: r.doc } }
    )

  pure def applyTx(d: DocState, m: int -> Offer, tx: Tx): { ok: bool, doc: DocState, dirty: Set[int] } =
    if (not(tx.prereqIds.forall(id => activeIds(d).contains(id)))) { ok: false, doc: d, dirty: Set() }
    else if (tx.isOffer) {
      tx.offerIds.foldl({ ok: true, doc: d, dirty: Set() }, (acc, oid) =>
        if (not(acc.ok) or not(m.keys().contains(oid))) { ok: false, doc: d, dirty: Set() }
        else { val r = applyOfferStep(acc.doc, m.get(oid), tx.auths); if (r.ok) { ok: true, doc: r.doc, dirty: acc.dirty.union(r.dirty) } else { ok: false, doc: d, dirty: Set() } }
      )
    } else {
      val r = tx.ops.foldl({ ok: true, doc: d, dirty: Set() }, (acc, op) => applyOp(acc, op, true))
      if (r.ok and checkIdDisjointness(r.doc, Map())) r else { ok: false, doc: d, dirty: Set() }
    }

  pure def writtenIds(ops: List[Op]): Set[int] =
    ops.foldl(Set(), (acc, op) => match op { | OpUpsert(p) => acc.union(Set(p.id)) | OpRemove(p) => acc.union(Set(p.id)) | OpSetIntent(p) => acc.union(Set(p.id)) | OpSetKeep(p) => acc.union(Set(p.region)) })

  pure def dependsTransitively(m: int -> Offer, aId: int, bId: int): bool =
    m.keys().contains(aId) and {
      val d1 = m.get(aId).dependsOn.foldl(Set(), (s, x) => s.union(Set(x)))
      d1.fold(d1, (acc, d) => if (m.keys().contains(d)) acc.union(m.get(d).dependsOn.foldl(Set(), (s, y) => s.union(Set(y)))) else acc).contains(bId)
    }

  pure def offersConflict(m: int -> Offer, a: Offer, b: Offer): bool =
    a.id != b.id and not(dependsTransitively(m, a.id, b.id)) and not(dependsTransitively(m, b.id, a.id))
    and (a.conflictsWith.contains(b.id) or b.conflictsWith.contains(a.id) or writtenIds(a.ops).intersect(writtenIds(b.ops)).size() > 0)

  pure def appendReadyOffer(d: DocState, m: int -> Offer, acc: { ok: bool, blockedDep: bool, stale: bool, suppressed: bool, ids: Set[int], list: List[Offer] }, oid: int, isDep: bool): { ok: bool, blockedDep: bool, stale: bool, suppressed: bool, ids: Set[int], list: List[Offer] } =
    if (not(acc.ok) or not(m.keys().contains(oid))) { ...acc, ok: false } else {
      val o = m.get(oid)
      if (isDep and o.status == Accepted) acc
      else if (o.status != Pending) { ...acc, ok: false, blockedDep: acc.blockedDep or isDep }
      else if (not(readStampMatches(d, o.readRevs, o.readRegion, o.readRegionSig))) { ...acc, ok: false, blockedDep: acc.blockedDep or isDep, stale: not(isDep) }
      else if (isSuppressed(d, m, o.ops)) { ...acc, ok: false, blockedDep: acc.blockedDep or isDep, suppressed: not(isDep) }
      else if (acc.ids.contains(oid)) acc else { ...acc, ids: acc.ids.union(Set(oid)), list: acc.list.append(o) }
    }

  pure def resolveBatch(d: DocState, m: int -> Offer, targets: List[int]): { ok: bool, blockedDep: bool, stale: bool, suppressed: bool, chain: List[Offer] } =
    if (targets.length() == 0) { ok: false, blockedDep: false, stale: false, suppressed: false, chain: List() } else {
      val exp = targets.foldl({ ok: true, blockedDep: false, stale: false, suppressed: false, ids: Set(), list: List() }, (accT, oid) =>
        if (not(accT.ok) or not(m.keys().contains(oid)) or m.get(oid).status != Pending) { ...accT, ok: false }
        else appendReadyOffer(d, m, m.get(oid).dependsOn.foldl(accT, (acc, d1) => appendReadyOffer(d, m, acc, d1, true)), oid, false)
      )
      val pairConflict = exp.list.indices().exists(i => exp.list.indices().exists(j => i < j and offersConflict(m, exp.list[i], exp.list[j])))
      if (not(exp.ok) or pairConflict) { ok: false, blockedDep: exp.blockedDep, stale: exp.stale, suppressed: exp.suppressed, chain: List() }
      else { ok: true, blockedDep: false, stale: false, suppressed: false, chain: exp.list }
    }

  pure def evaluateOfferLive(d: DocState, m: int -> Offer, oid: int): OfferLive =
    if (m.get(oid).status != Pending) LiveResolved else {
      val res = resolveBatch(d, m, List(oid))
      if (not(res.ok)) { if (res.blockedDep) LiveBlockedByDep else if (res.stale) LiveStale else if (res.suppressed) LiveSuppressed else LiveInvalid } else {
        val noAuth = runOfferChain(d, res.chain, Set())
        if (noAuth.ok) LiveReady else {
          val allChs = res.chain.foldl(Set(), (acc, co) => acc.union(co.challenges))
          val withAuth = if ((noAuth.clampErr or noAuth.keepErr) and allChs.size() > 0) runOfferChain(d, res.chain, allChs) else noAuth
          if (withAuth.ok) LiveRequiresChallenge else if (withAuth.keepErr) LiveBlockedByKeep else if (withAuth.clampErr) LiveBlockedByClamp else LiveInvalid
        }
      }
    }

  pure def cascadePass(m: int -> Offer, bad: Set[int], resolvedBy: int): { m: int -> Offer, bad: Set[int] } =
    m.keys().fold({ m: m, bad: bad }, (acc, oid) => {
      val o = acc.m.get(oid)
      if (o.status == Pending and o.dependsOn.foldl(false, (h, d) => h or acc.bad.contains(d)))
        { m: acc.m.put(oid, { ...o, status: Invalidated, resolvedBy: resolvedBy }), bad: acc.bad.union(Set(oid)) }
      else acc
    })
  pure def cascadeInvalidations(m: int -> Offer, seeds: Set[int], resolvedBy: int): int -> Offer = { val p1 = cascadePass(m, seeds, resolvedBy); cascadePass(p1.m, p1.bad, resolvedBy).m }

  pure def addSymConflict(m: int -> Offer, aId: int, bId: int): int -> Offer =
    if (aId == bId or not(m.keys().contains(aId)) or not(m.keys().contains(bId))) m
    else if (m.get(aId).status != Pending or m.get(bId).status != Pending or dependsTransitively(m, aId, bId) or dependsTransitively(m, bId, aId)) m
    else m.put(aId, { ...m.get(aId), conflictsWith: m.get(aId).conflictsWith.union(Set(bId)) }).put(bId, { ...m.get(bId), conflictsWith: m.get(bId).conflictsWith.union(Set(aId)) })

  pure def publishBatch(m: int -> Offer, batch: List[Offer]): int -> Offer = {
    val ins = batch.foldl(m, (acc, o) => acc.put(o.id, { ...o, status: Pending, resolvedBy: 0 }))
    val sup = batch.foldl(ins, (acc, o) => o.supersedes.fold(acc, (m2, sid) => if (m2.keys().contains(sid) and m2.get(sid).status == Pending) m2.put(sid, { ...m2.get(sid), status: Superseded, resolvedBy: o.id }) else m2))
    val pIds = sup.keys().filter(k => sup.get(k).status == Pending)
    batch.foldl(sup, (acc, cur) => if (acc.get(cur.id).status != Pending) acc else pIds.fold(acc, (m2, pid) => {
      val peer = m2.get(pid)
      val hit = m2.get(cur.id).conflictsWith.contains(pid) or peer.conflictsWith.contains(cur.id) or (cur.altGroup > 0 and cur.altGroup == peer.altGroup) or writtenIds(cur.ops).intersect(writtenIds(peer.ops)).size() > 0
      if (hit) addSymConflict(m2, cur.id, pid) else m2
    }))
  }

  pure def acceptStatuses(m: int -> Offer, acceptedIds: List[int], primaryId: int): int -> Offer = {
    val accSet = acceptedIds.foldl(Set(), (s, x) => s.union(Set(x)))
    val marked = acceptedIds.foldl(m, (acc, aid) => acc.put(aid, { ...acc.get(aid), status: Accepted, resolvedBy: primaryId }))
    val peers = acceptedIds.foldl({ m: marked, inv: Set() }, (st, aid) => st.m.get(aid).conflictsWith.fold(st, (st2, cid) =>
      if (not(accSet.contains(cid)) and st2.m.keys().contains(cid) and st2.m.get(cid).status == Pending)
        { m: st2.m.put(cid, { ...st2.m.get(cid), status: Invalidated, resolvedBy: primaryId }), inv: st2.inv.union(Set(cid)) }
      else st2
    ))
    if (peers.inv.size() > 0) cascadeInvalidations(peers.m, peers.inv, primaryId) else peers.m
  }

  pure def foldRawJournal(entries: List[JournalEntry], retracted: Set[int]): { doc: DocState, orphans: Set[int], offers: int -> Offer } =
    entries.foldl({ doc: SEED_DOC, orphans: Set(), offers: Map() }, (acc, entry) => match entry {
      | JPublish(pub) => { ...acc, offers: publishBatch(acc.offers, pub) }
      | JReject(oids) => {
        val rf = oids.foldl({ m: acc.offers, seeds: Set() }, (st, oid) => { m: st.m.put(oid, { ...st.m.get(oid), status: Rejected, resolvedBy: oid }), seeds: st.seeds.union(Set(oid)) })
        { ...acc, offers: if (rf.seeds.size() > 0) cascadeInvalidations(rf.m, rf.seeds, oids[0]) else rf.m }
      }
      | JTx(tx) => if (retracted.contains(tx.txId)) acc else {
        val statusOk = not(tx.isOffer) or tx.offerIds.foldl(true, (okA, oid) => okA and acc.offers.keys().contains(oid) and acc.offers.get(oid).status == Pending)
        if (not(statusOk)) { ...acc, orphans: acc.orphans.union(Set(tx.txId)) } else {
          val app = applyTx(acc.doc, acc.offers, tx)
          if (not(app.ok)) { ...acc, orphans: acc.orphans.union(Set(tx.txId)) }
          else { ...acc, doc: app.doc, offers: if (tx.isOffer) acceptStatuses(acc.offers, tx.offerIds, tx.primaryOfferId) else acc.offers }
        }
      }
    })

  pure def replayJournal(prev: DocState, prevOff: int -> Offer, entries: List[JournalEntry], retracted: Set[int]): { doc: DocState, orphans: Set[int], offers: int -> Offer } = {
    val raw = foldRawJournal(entries, retracted)
    val entH = raw.doc.entities.keys().fold({ m: raw.doc.entities, rev: prev.nextRev, chg: prev.entities.keys() != raw.doc.entities.keys() }, (acc, id) => {
      val cur = acc.m.get(id)
      val same = prev.entities.keys().contains(id) and prev.entities.get(id).region == cur.region and prev.entities.get(id).token == cur.token and prev.entities.get(id).intent == cur.intent and prev.entities.get(id).fromOffer == cur.fromOffer
      if (same) { ...acc, m: acc.m.put(id, { ...cur, rev: prev.entities.get(id).rev }) } else { m: acc.m.put(id, { ...cur, rev: acc.rev }), rev: acc.rev + 1, chg: true }
    })
    val regH = raw.doc.regions.keys().fold({ m: raw.doc.regions, rev: entH.rev, chg: prev.regions.keys() != raw.doc.regions.keys() }, (acc, r) => {
      val cur = acc.m.get(r)
      if (prev.regions.keys().contains(r) and prev.regions.get(r).kept == cur.kept) { ...acc, m: acc.m.put(r, { ...cur, rev: prev.regions.get(r).rev }) } else { m: acc.m.put(r, { ...cur, rev: acc.rev }), rev: acc.rev + 1, chg: true }
    })
    val offChg = prevOff.keys() != raw.offers.keys() or raw.offers.keys().exists(k => prevOff.get(k).status != raw.offers.get(k).status or prevOff.get(k).resolvedBy != raw.offers.get(k).resolvedBy)
    val dirty = (if (regH.chg) Set(1) else Set()).union(if (entH.chg) Set(2) else Set()).union(if (offChg) Set(3) else Set())
    { doc: { ...raw.doc, entities: entH.m, regions: regH.m, nextRev: regH.rev, revs: advanceLayers(prev.revs, dirty) }, orphans: raw.orphans, offers: raw.offers }
  }

  pure def dropFromList(xs: List[int], target: int): List[int] = xs.foldl(List(), (acc, x) => if (x != target) acc.append(x) else acc)
  pure def insertAsc(xs: List[int], v: int): List[int] = {
    val f = xs.foldl({ list: List(), put: false }, (acc, x) => if (x == v) { list: acc.list.append(x), put: true } else if (not(acc.put) and v < x) { list: acc.list.append(v).append(x), put: true } else { ...acc, list: acc.list.append(x) })
    if (f.put) f.list else f.list.append(v)
  }

  var doc: DocState
  var prevDoc: DocState
  var journal: List[JournalEntry]
  var retractedTxIds: Set[int]
  var orphanedTxIds: Set[int]
  var undoStack: List[int]
  var redoStack: List[int]
  var offers: int -> Offer
  var prevOffers: int -> Offer
  var nextId: int
  var nextTxId: int
  var nextAltGroup: int
  var lastStep: StepRecord

  action init = all {
    doc' = SEED_DOC, prevDoc' = SEED_DOC, journal' = List(), retractedTxIds' = Set(), orphanedTxIds' = Set(),
    undoStack' = List(), redoStack' = List(), offers' = Map(), prevOffers' = Map(), nextId' = 4, nextTxId' = 1, nextAltGroup' = 1, lastStep' = StepInit,
  }
  action transition(nextD: DocState, nextJ: List[JournalEntry], nextRet: Set[int], nextOrph: Set[int], nextU: List[int], nextR: List[int], nextOff: int -> Offer, idB: int, txB: int, altB: int, rec: StepRecord): bool = all {
    prevDoc' = doc, doc' = nextD, journal' = nextJ, retractedTxIds' = nextRet, orphanedTxIds' = nextOrph, undoStack' = nextU, redoStack' = nextR,
    prevOffers' = offers, offers' = nextOff, nextId' = nextId + idB, nextTxId' = nextTxId + txB, nextAltGroup' = nextAltGroup + altB, lastStep' = rec,
  }
  action commitUserTx(label: str, ops: List[Op], prereqs: Set[int], created: Set[int], idBump: int): bool = {
    val tx: Tx = { txId: nextTxId, isOffer: false, primaryOfferId: 0, offerIds: List(), ops: ops, auths: Set(), prereqIds: prereqs, createdIds: created }
    val res = applyTx(doc, offers, tx)
    all {
      res.ok, res.dirty.size() > 0, checkIdDisjointness(res.doc, offers),
      transition({ ...res.doc, revs: advanceLayers(doc.revs, res.dirty) }, journal.append(JTx(tx)), retractedTxIds, orphanedTxIds, undoStack.append(nextTxId), List(), offers, idBump, 1, 0,
        StepUserTx({ txId: nextTxId, label: label, ops: ops, prereqIds: prereqs, createdIds: created, dirtyLayers: res.dirty }))
    }
  }

  action stepCreate(r: int, tok: int, i: IntentState): bool = commitUserTx("createEntity", List(OpUpsert({ id: nextId, region: r, token: tok, setIntent: true, intent: i })), Set(), Set(nextId), 1)
  action stepUpdate(id: int, tok: int, i: IntentState): bool = all { doc.entities.keys().contains(id), doc.entities.get(id).token != tok, commitUserTx("updateEntity", List(OpUpsert({ id: id, region: doc.entities.get(id).region, token: tok, setIntent: true, intent: i })), Set(id), Set(), 0) }
  action stepRemove(id: int): bool = all { doc.entities.keys().contains(id), commitUserTx("removeEntity", List(OpRemove({ id: id })), Set(id), Set(), 0) }
  action stepSetIntent(id: int, i: IntentState): bool = all { doc.entities.keys().contains(id), doc.entities.get(id).intent != i, commitUserTx("setIntent", List(OpSetIntent({ id: id, intent: i })), Set(id), Set(), 0) }
  action stepSetKeep(r: int, kept: bool): bool = { val ex = doc.regions.keys().contains(r); commitUserTx("setKeep", List(OpSetKeep({ region: r, kept: kept })), if (ex) Set(r) else Set(), if (ex) Set() else Set(r), 0) }

  pure def supPass(batch: List[Offer], s: Set[int]): Set[int] = batch.foldl(s, (acc, o) => if (o.dependsOn.foldl(false, (h, d) => h or acc.contains(d))) acc.union(Set(o.id)) else acc)
  action stepPublish(rawBatch: List[Offer], idBump: int): bool = {
    val supAll = supPass(rawBatch, supPass(rawBatch, rawBatch.foldl(Set(), (s, o) => if (isSuppressed(doc, offers, o.ops)) s.union(Set(o.id)) else s)))
    val surv = rawBatch.foldl(List(), (acc, o) => if (supAll.contains(o.id)) acc else acc.append({ ...o, conflictsWith: o.conflictsWith.exclude(supAll), supersedes: o.supersedes.exclude(supAll) }))
    all {
      surv.length() > 0,
      val nextOff = publishBatch(offers, surv)
      val pubList = surv.foldl(List(), (acc, o) => acc.append(nextOff.get(o.id)))
      all { checkIdDisjointness(doc, nextOff), transition({ ...doc, revs: advanceLayers(doc.revs, Set(3)) }, journal.append(JPublish(pubList)), retractedTxIds, orphanedTxIds, undoStack, redoStack, nextOff, idBump, 0, 1, StepPublishOffers({ offers: pubList })) }
    }
  }

  action stepAccept(targets: List[int], auths: Set[Challenge]): bool = all {
    targets.length() > 0,
    val res = resolveBatch(doc, offers, targets)
    all {
      res.ok,
      val allOps = res.chain.foldl(List(), (acc, co) => co.ops.foldl(acc, (a2, op) => a2.append(op)))
      val created = allOps.foldl(Set(), (acc, op) => match op { | OpUpsert(p) => if (doc.entities.keys().contains(p.id)) acc else acc.union(Set(p.id)) | _ => acc })
      val prereqs = res.chain.foldl(Set(), (acc, co) => acc.union(co.readRevs.keys().filter(k => co.readRevs.get(k) > 0).exclude(created)))
      val accIds = res.chain.foldl(List(), (acc, co) => acc.append(co.id))
      val tx: Tx = { txId: nextTxId, isOffer: true, primaryOfferId: targets[0], offerIds: accIds, ops: allOps, auths: auths, prereqIds: prereqs, createdIds: created }
      val applied = applyTx(doc, offers, tx)
      all {
        applied.ok,
        val nextOff = acceptStatuses(offers, accIds, targets[0])
        val nextDoc = { ...applied.doc, revs: advanceLayers(doc.revs, applied.dirty.union(Set(3))) }
        all { checkIdDisjointness(nextDoc, nextOff), transition(nextDoc, journal.append(JTx(tx)), retractedTxIds, orphanedTxIds, undoStack.append(nextTxId), List(), nextOff, 0, 1, 0, StepAcceptOffers({ txId: nextTxId, targetOfferIds: targets, acceptedIds: accIds, auths: auths })) }
      }
    }
  }

  action stepReject(oids: List[int]): bool = all {
    oids.length() > 0,
    oids.foldl(true, (okA, oid) => okA and offers.keys().contains(oid) and offers.get(oid).status == Pending),
    val rf = oids.foldl({ m: offers, seeds: Set() }, (st, oid) => { m: st.m.put(oid, { ...st.m.get(oid), status: Rejected, resolvedBy: oid }), seeds: st.seeds.union(Set(oid)) })
    transition({ ...doc, revs: advanceLayers(doc.revs, Set(3)) }, journal.append(JReject(oids)), retractedTxIds, orphanedTxIds, undoStack, redoStack, cascadeInvalidations(rf.m, rf.seeds, oids[0]), 0, 0, 0, StepRejectOffers({ offerIds: oids }))
  }

  action applyRetract(tid: int, viaUndo: bool, rec: StepRecord): bool = {
    val nextRet = retractedTxIds.union(Set(tid))
    val rep = replayJournal(doc, offers, journal, nextRet)
    transition(rep.doc, journal, nextRet, rep.orphans, dropFromList(undoStack, tid), if (viaUndo) redoStack.append(tid) else dropFromList(redoStack, tid), rep.offers, 0, 0, 0, rec)
  }
  action applyUnretract(tid: int, rec: StepRecord): bool = {
    val nextRet = retractedTxIds.exclude(Set(tid))
    val rep = replayJournal(doc, offers, journal, nextRet)
    transition(rep.doc, journal, nextRet, rep.orphans, insertAsc(undoStack, tid), dropFromList(redoStack, tid), rep.offers, 0, 0, 0, rec)
  }
  action stepRetract(tid: int): bool = all { committedTxIds(journal).contains(tid), not(retractedTxIds.contains(tid)), applyRetract(tid, false, StepRetract({ targetTxId: tid })) }
  action stepUnretract(tid: int): bool = all { retractedTxIds.contains(tid), applyUnretract(tid, StepUnretract({ targetTxId: tid })) }
  action stepUndo: bool = { val c = undoStack.foldl(0, (best, x) => if (not(retractedTxIds.contains(x)) and not(orphanedTxIds.contains(x))) x else best); all { c > 0, applyRetract(c, true, StepUndo({ targetTxId: c })) } }
  action stepRedo: bool = { val c = redoStack.foldl(0, (best, x) => if (retractedTxIds.contains(x)) x else best); all { c > 0, applyUnretract(c, StepRedo({ targetTxId: c })) } }

  action step = any {
    { nondet r = oneOf(REGIONS)
      nondet tok = oneOf(TOKENS)
      nondet i = oneOf(Set(Observe, Clamp))
      stepCreate(r, tok, i) },
    { all { doc.entities.keys().size() > 0,
      nondet id = oneOf(doc.entities.keys())
      nondet tok = oneOf(TOKENS)
      any { stepUpdate(id, tok, Clamp), stepSetIntent(id, None), stepSetIntent(id, Clamp), stepRemove(id) } } },
    { nondet r = oneOf(REGIONS)
      nondet k = oneOf(Set(true, false))
      stepSetKeep(r, k) },
    { all { doc.entities.keys().size() > 0,
      nondet id = oneOf(doc.entities.keys())
      val e = doc.entities.get(id)
      val t1 = if (e.token < 4) e.token + 1 else 1
      val t2 = if (t1 < 4) t1 + 1 else 1
      val chs = Set({ kind: OverrideClamp, targetId: id }, { kind: ReopenKeep, targetId: e.region })
      val o1 = mkOffer(nextId, List(), Set(), nextAltGroup, List(OpUpsert({ id: id, region: e.region, token: t1, setIntent: false, intent: None })), chs, Map(id -> e.rev), 0, Set())
      val o2 = mkOffer(nextId + 1, List(), Set(), nextAltGroup, List(OpUpsert({ id: id, region: e.region, token: t2, setIntent: false, intent: None })), Set(), Map(id -> e.rev), 0, Set())
      val o3 = mkOffer(nextId + 2, List(nextId), Set(), 0, List(OpUpsert({ id: nextId + 3, region: 3, token: 2, setIntent: false, intent: None })), Set({ kind: ReopenKeep, targetId: 3 }), Map(), 3, regionSig(doc, 3))
      stepPublish(List(o1, o2, o3), 4) } },
    { val pIds = offers.keys().filter(oid => offers.get(oid).status == Pending)
      all { pIds.size() > 0,
      nondet o1 = oneOf(pIds)
      nondet o2 = oneOf(pIds)
      val batch = if (o1 == o2) List(o1) else List(o1, o2)
      val chs = offers.get(o1).dependsOn.foldl(offers.get(o1).challenges.union(offers.get(o2).challenges), (acc, d) => if (offers.keys().contains(d)) acc.union(offers.get(d).challenges) else acc)
      any { stepAccept(batch, Set()), stepAccept(batch, chs), stepReject(batch) } } },
    stepUndo,
    stepRedo,
    { val active = committedTxIds(journal).exclude(retractedTxIds)
      all { active.size() > 0, nondet tid = oneOf(active)
      stepRetract(tid) } },
    { all { retractedTxIds.size() > 0, nondet tid = oneOf(retractedTxIds)
      stepUnretract(tid) } },
  }

  pure def semanticDocEq(a: DocState, b: DocState): bool =
    a.entities.keys() == b.entities.keys()
    and a.entities.keys().forall(id => { val x = a.entities.get(id); val y = b.entities.get(id); x.region == y.region and x.token == y.token and x.intent == y.intent and x.fromOffer == y.fromOffer })
    and a.regions.keys() == b.regions.keys() and a.regions.keys().forall(r => a.regions.get(r).kept == b.regions.get(r).kept) and a.retiredIds == b.retiredIds

  val inv_epistemic_locks: bool = match lastStep {
    | StepAcceptOffers(p) => {
      val locks = checkOfferLocks(prevDoc, doc, p.acceptedIds.foldl(Set(), (acc, oid) => acc.union(prevOffers.get(oid).challenges)), p.auths)
      locks.authOk and locks.clampOk and locks.keepOk
    }
    | _ => true
  }

  val inv_offer_lifecycle: bool =
    offers.keys().forall(oid => {
      val o = offers.get(oid)
      o.dependsOn.foldl(true, (acc, d) => acc and offers.keys().contains(d) and d != oid)
      and o.conflictsWith.forall(c => offers.keys().contains(c) and offers.get(c).conflictsWith.contains(oid))
      and (o.status == Pending implies o.dependsOn.foldl(true, (acc, d) => acc and offers.get(d).status != Rejected and offers.get(d).status != Invalidated))
    }) and match lastStep {
      | StepAcceptOffers(p) => {
        val accSet = p.acceptedIds.foldl(Set(), (s, x) => s.union(Set(x)))
        p.acceptedIds.indices().forall(i => p.acceptedIds.indices().forall(j => i < j implies not(offersConflict(prevOffers, prevOffers.get(p.acceptedIds[i]), prevOffers.get(p.acceptedIds[j])))))
        and p.acceptedIds.foldl(true, (okA, aid) => {
          val po = prevOffers.get(aid)
          okA and readStampMatches(prevDoc, po.readRevs, po.readRegion, po.readRegionSig) and offers.get(aid).status == Accepted
          and po.conflictsWith.forall(cid => accSet.contains(cid) or prevOffers.get(cid).status != Pending or offers.get(cid).status == Invalidated)
        })
      }
      | StepPublishOffers(p) => p.offers.foldl(true, (okA, o) => okA and not(isSuppressed(prevDoc, prevOffers, o.ops)))
      | _ => true
    }

  val inv_monotonic_revisions: bool =
    doc.nextRev >= prevDoc.nextRev
    and doc.revs.segmentationRev >= prevDoc.revs.segmentationRev and doc.revs.pulseRev >= prevDoc.revs.pulseRev and doc.revs.offersRev >= prevDoc.revs.offersRev
    and doc.entities.keys().forall(id => {
      val cur = doc.entities.get(id)
      if (prevDoc.entities.keys().contains(id) and prevDoc.entities.get(id).token == cur.token and prevDoc.entities.get(id).intent == cur.intent and prevDoc.entities.get(id).fromOffer == cur.fromOffer)
        cur.rev == prevDoc.entities.get(id).rev else cur.rev >= prevDoc.nextRev or lastStep == StepInit
    })
    and doc.regions.keys().forall(r => {
      val cur = doc.regions.get(r)
      if (prevDoc.regions.keys().contains(r) and prevDoc.regions.get(r).kept == cur.kept) cur.rev == prevDoc.regions.get(r).rev else cur.rev >= prevDoc.nextRev or lastStep == StepInit
    })

  val inv_journal_commutativity: bool = {
    val folded = foldRawJournal(journal, retractedTxIds)
    semanticDocEq(doc, folded.doc) and orphanedTxIds == folded.orphans and offers == folded.offers and undoStack.foldl(true, (okA, id) => okA and not(retractedTxIds.contains(id)))
  }

  val allInvariants: bool = checkIdDisjointness(doc, offers) and inv_epistemic_locks and inv_offer_lifecycle and inv_monotonic_revisions and inv_journal_commutativity

  run epistemicLocksAndChallengesTest =
    init.then(stepCreate(1, 1, Clamp)).then(stepCreate(1, 2, Observe)).then(stepSetKeep(2, true)).then(stepCreate(2, 1, Observe))
      .then({
        val o7 = mkOffer(7, List(), Set(), 1, List(OpUpsert({ id: 4, region: 1, token: 3, setIntent: false, intent: None })), Set(), Map(4 -> doc.entities.get(4).rev), 0, Set())
        val o8 = mkOffer(8, List(), Set(), 1, List(OpUpsert({ id: 4, region: 1, token: 4, setIntent: false, intent: None })), Set({ kind: OverrideClamp, targetId: 4 }), Map(4 -> doc.entities.get(4).rev), 0, Set())
        val o9 = mkOffer(9, List(), Set(), 0, List(OpUpsert({ id: 5, region: 1, token: 4, setIntent: false, intent: None })), Set(), Map(5 -> doc.entities.get(5).rev), 0, Set())
        val o10 = mkOffer(10, List(), Set(), 2, List(OpUpsert({ id: 6, region: 2, token: 3, setIntent: false, intent: None })), Set(), Map(6 -> doc.entities.get(6).rev), 0, Set())
        val o11 = mkOffer(11, List(), Set(), 2, List(OpUpsert({ id: 6, region: 2, token: 4, setIntent: false, intent: None })), Set({ kind: ReopenKeep, targetId: 2 }), Map(6 -> doc.entities.get(6).rev), 0, Set())
        stepPublish(List(o7, o8, o9, o10, o11), 8)
      })
      .then(all {
        assert(allInvariants and evaluateOfferLive(doc, offers, 7) == LiveBlockedByClamp and evaluateOfferLive(doc, offers, 8) == LiveRequiresChallenge),
        assert(evaluateOfferLive(doc, offers, 9) == LiveReady and evaluateOfferLive(doc, offers, 10) == LiveBlockedByKeep and evaluateOfferLive(doc, offers, 11) == LiveRequiresChallenge),
        stepAccept(List(9), Set())
      })
      .then(stepAccept(List(8, 11), Set({ kind: OverrideClamp, targetId: 4 }, { kind: ReopenKeep, targetId: 2 })))
      .expect(allInvariants and offers.get(7).status == Invalidated and offers.get(10).status == Invalidated and not(doc.regions.get(2).kept))

  run offerDagSupersedeStalenessAndRejectionTest =
    init.then(stepCreate(1, 1, Observe))
      .then({
        val o5 = mkOffer(5, List(), Set(), 0, List(OpUpsert({ id: 6, region: 1, token: 2, setIntent: false, intent: None })), Set(), Map(), 1, regionSig(doc, 1))
        val o7 = mkOffer(7, List(5), Set(), 0, List(OpUpsert({ id: 8, region: 2, token: 3, setIntent: false, intent: None })), Set(), Map(), 2, regionSig(doc, 2))
        val o9 = mkOffer(9, List(), Set(), 0, List(OpUpsert({ id: 10, region: 3, token: 1, setIntent: false, intent: None })), Set(), Map(), 3, regionSig(doc, 3))
        stepPublish(List(o5, o7, o9), 7)
      })
      .then(stepPublish(List(mkOffer(11, List(), Set(9), 0, List(OpUpsert({ id: 12, region: 3, token: 2, setIntent: false, intent: None })), Set(), Map(), 3, regionSig(doc, 3))), 2))
      .then(all { assert(offers.get(9).status == Superseded), stepCreate(3, 4, Clamp) })
      .then(all { assert(evaluateOfferLive(doc, offers, 11) == LiveStale and evaluateOfferLive(doc, offers, 7) == LiveReady), stepReject(List(5)) })
      .expect(allInvariants and offers.get(5).status == Rejected and offers.get(7).status == Invalidated)

  run journalRetractCommutativityAndUndoRedoTest =
    init.then(stepCreate(1, 1, Clamp)).then(stepUpdate(4, 2, Clamp)).then(stepCreate(2, 3, Observe))
      .then(stepRetract(1)).then(all { assert(allInvariants and orphanedTxIds.contains(2) and not(doc.entities.keys().contains(4))), stepRetract(3) })
      .then(all { assert(semanticDocEq(doc, foldRawJournal(journal, Set(3, 1)).doc)), stepUnretract(1) })
      .then(all { assert(allInvariants and orphanedTxIds.size() == 0 and doc.entities.get(4).token == 2), stepUnretract(3) })
      .then(stepUndo).then(all { assert(allInvariants and not(doc.entities.keys().contains(5))), stepRedo })
      .expect(allInvariants and doc.entities.get(4).token == 2 and doc.entities.get(5).token == 3 and orphanedTxIds.size() == 0)
}

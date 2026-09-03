

module weft {
  import basicSpells.* from "./basicSpells"
  import weft_types.* from "./weft_types"

  const R: int
  const W: int
  const SKEW: int
  const TOMB_TTL: int

  const CLIENTS: Set[str]
  const INIT_WRITERS: str -> int
  const FIRST_FREE_WRITER: int

  const TABLES: Set[str]
  const LWW_FIELDS: Set[str]
  const EXACT_FIELDS: Set[str]
  const VALUES: Set[str]
  const WALLS: Set[int]

  const SCHEMA_VERSIONS: Set[int]
  const SCHEMA_HASHES: Set[int]

  const MAX_PENDING: int

  const CLIENT_RETRY_LIMIT: int

  val ALL_FIELDS: Set[str] = LWW_FIELDS.union(EXACT_FIELDS)

  val BASES: Set[Base] = Set(BLww, BAbsent)

  type PreparedPush = { req: PushReq, auth: Auth, sawReceipt: bool }

  type NetState = {
    prepared: Set[PreparedPush],
    pushes: Set[PushReq],
    pushResps: Set[PushResp],
    pulls: Set[PullReq],
    pullResps: Set[PullResp],
    snaps: Set[SnapReq],
    snapResps: Set[SnapResp],
  }

  type Proof = { wid: int, dseq: int, hash: int, fence: int, epoch: int }

  type Ghost = {
    nextWriter: int,
    nextTxn: int,
    nextHash: int,
    nextSession: int,
    nextRequest: int,

    bodies: int -> Body,

    purged: Set[RowRef],

    notifyCoalesceCount: int,

    proofs: Set[Proof],

    emitted: Set[{ wr: int, wall: int, ctr: int }],
    emitCount: int,

    relayHlcHigh: { epoch: int, hlc: Hlc },

    fieldHigh: FieldKey -> { epoch: int, hlc: Hlc },

    fenceHigh: int -> { epoch: int, fence: int },

    unusableFenceGrants: int,

    tombSeqAtOpen: RowRef -> { epoch: int, seq: int, atMs: int },

    schemaHistory: Set[{ epoch: int, version: int, hash: int }],

    schemaGenHigh: { epoch: int, gen: int },

    badExecGen: bool,

    thm: {
      staleFenceExecuted: bool,
      retiredWriterExecuted: bool,
      staleEpochExecuted: bool,
      seqSkipped: bool,
      receiptMutated: bool,
      slotIdentityBypassed: bool,
      stalePredExecuted: bool,
      budgetBypassed: bool,
      equalHlcAccepted: bool,
      pullWithheldEligible: bool,
      duplicateExecuted: bool,
      livenessBypassed: bool,
      baseAncestryBypassed: bool,
      seqSpread: bool,
      restoreLostToFloor: bool,
      pendingCreateDestroyed: bool,
      oldWriterTransmitted: bool,
      skewSuffixDisordered: bool,
      skewKeptAttemptIdentity: bool,
      partialApplication: bool,
      tieDisagreement: bool,

      notifyOwedMissed: bool,
      notifyOwedSpurious: bool,
      notifyClearedSpuriously: bool,
    },

    evaluated: Set[{ epoch: int, wid: int, dseq: int, attemptNo: int,
                     txnId: int, hash: int, committed: bool }],

    snapAdmitted: str -> { epoch: int, seq: int, floor: int,
                           rows: Set[RowRef], fields: Set[FieldKey] },

    relayBackup: RelayState,
    hasRelayBackup: bool,
    clientBackups: str -> ClientState,
    hasClientBackup: Set[str],
  }

  var relay: RelayState
  var clients: str -> ClientState
  var net: NetState
  var ghost: Ghost

  pure def lookupHash(g: Ghost, b: Body): Set[int] =
    g.bodies.keys().filter(i => g.bodies.get(i) == b)

  pure def internHash(g: Ghost, b: Body): int =
    val e = lookupHash(g, b)
    if (e.size() > 0) e.fold(-1, (_a, x) => x) else g.nextHash

  pure def internGhost(g: Ghost, b: Body): Ghost =
    if (lookupHash(g, b).size() > 0) g
    else { ...g, nextHash: g.nextHash + 1, bodies: g.bodies.put(g.nextHash, b) }

  pure def earliestOpen(c: ClientState): int =
    range(1, c.nextLocalTxnId).foldl(0, (acc, k) =>
      if (acc != 0) acc
      else if (and { c.txns.has(k), txIsOpen(c.txns.get(k).state),
                     c.txns.get(k).classification == "",
                     c.txns.get(k).body.writerId == c.writerId }) k
      else acc)

  pure def openCount(c: ClientState): int =
    c.txns.keys().filter(d => txIsOpen(c.txns.get(d).state)).size()

  pure def liveShadowRows(c: ClientState): Set[RowRef] =
    c.shadowRows.keys().filter(k => rowIsLive(c.shadowRows.get(k)))

  pure def deadShadowRows(c: ClientState): Set[RowRef] =
    c.shadowRows.keys().filter(k => not(rowIsLive(c.shadowRows.get(k))))

  type PendRow = { dseq: int, opIdx: int, row: RowRef, hlc: Hlc }
  pure val NO_PEND_ROW: PendRow = { dseq: 0, opIdx: 0, row: NO_ROW, hlc: NO_HLC }

  pure def pendingCreatedRows(c: ClientState): Set[PendRow] =
    c.txns.keys().filter(d => txIsOpen(c.txns.get(d).state))
      .fold(Set(), (acc, d) =>
        val t = c.txns.get(d)
        acc.union(t.body.ops.indices()
          .filter(i => match t.body.ops.nth(i) {
                         | OpCreate(_x) => true
                         | _ => false })
          .map(i => { dseq: d, opIdx: i,
                      row: opRow(t.body.ops.nth(i)),
                      hlc: opHlc(t.body.ops.nth(i)) })))

  type PendField = { dseq: int, opIdx: int, key: FieldKey, hlc: Hlc, value: str }
  pure val NO_PEND_FIELD: PendField =
    { dseq: 0, opIdx: 0, key: NO_FIELD_KEY, hlc: NO_HLC, value: "" }

  pure def pendingFieldWrites(c: ClientState): Set[PendField] =
    c.txns.keys().filter(d => txIsOpen(c.txns.get(d).state))
      .fold(Set(), (acc, d) =>
        val t = c.txns.get(d)
        acc.union(t.body.ops.indices()
          .filter(i => match t.body.ops.nth(i) { | OpSet(_s) => true | _ => false })
          .map(i => match t.body.ops.nth(i) {
                      | OpSet(s) => { dseq: d, opIdx: i,
                                      key: { row: s.row, field: s.field },
                                      hlc: s.hlc, value: s.value }
                      | _ => NO_PEND_FIELD })))

  pure def mkBody(c: ClientState, txnId: int, ops: List[Op],
                  epoch: int, gen: int): Body = {
    protocolVersion: 1,
    writerId: c.writerId,
    dseq: c.nextWriterSeq,
    txnId: txnId,
    attemptNo: 0,
    authoredEpoch: epoch,
    authoredSchemaGen: gen,
    ops: ops,
    isAbort: false,
  }

  pure def mkTxnAt(lid: int, gid: int, b: Body, h: int,
                   baseSrc: int -> Src): ClientTxn = {
    localId: lid, logicalId: gid,
    dseq: b.dseq, txnId: b.txnId, attemptNo: b.attemptNo, hashId: h, body: b,

    rebaseAttempts: 0, skewAttempts: 0,
    state: TxPending,
    explicitlyRecovered: false,
    hasOutcome: false, outcome: OCommitted, outcomeBlob: NO_BLOB,
    outcomeSeq: 0, lastErr: "",
    latestEvaluatedAttemptNo: -1,
    baseSrc: baseSrc, classification: "",
    drafts: List(), deferredMat: false,
  }

  pure def mkTxnFor(c: ClientState, b: Body, h: int,
                    baseSrc: int -> Src): ClientTxn =
    mkTxnAt(c.nextLocalTxnId, c.nextLogicalId, b, h, baseSrc)

  pure def noTxn: ClientTxn =
    mkTxnAt(0, 0, NO_BODY, -1, Map())

  pure def canAuthor(c: ClientState): bool =
    and { c.active, c.writerId != 0, not(c.authorPaused), c.writerEpoch != 0,
          c.schemaGen != 0, openCount(c) < MAX_PENDING }

  pure def ctOpen(c: ClientState): bool = c.openCt.open

  pure def genesisOrPaused(c: ClientState): bool =
    or { not(c.active), c.authorPaused, c.writerEpoch == 0,
         c.schemaGen == 0, c.writerId == 0 }

  pure def ctCreates(ops: List[DraftOp]): int =
    ops.foldl(0, (n, d) => n + if (d.kind == "create") 1 else 0)

  pure def draftsHaveCreate(ops: List[DraftOp]): bool =
    ops.foldl(false, (acc, d) => acc or d.kind == "create")

  pure def draftCreateIdxOf(ops: List[DraftOp], row: RowRef): int =
    range(0, ops.length()).foldl(-1, (acc, i) =>
      if (acc != -1) acc
      else if (ops.nth(i).kind == "create" and ops.nth(i).row == row) i
      else acc)

  pure def openCtRows(c: ClientState): Set[RowRef] =
    c.openCt.ops.foldl(Set(), (acc, d) =>
      if (d.kind == "create" and d.row != NO_ROW)
        acc.union(Set(d.row))
      else acc)

  pure def settableRows(c: ClientState): Set[RowRef] =
    liveShadowRows(c).union(openCtRows(c))

  pure def heldRewrite(ops: List[DraftOp]): List[DraftOp] =
    range(0, ops.length()).foldl(List(), (acc, i) =>
      val d = ops.nth(i)
      if (d.kind == "create")
        acc.append({ ...d, createdIdx: i, row: NO_ROW })
      else
        val src = draftCreateIdxOf(ops, d.row)
        if (src >= 0) acc.append({ ...d, createdIdx: src, row: NO_ROW })
        else acc.append(d))

  type FieldMark = { hlc: Hlc, value: str, opIdx: int }

  type AuthorAcc = {
    ops: List[Op],
    baseSrc: int -> Src,
    prev: Hlc,
    nextRow: int,
    created: int -> RowRef,
    lastField: FieldKey -> FieldMark,
    appPuts: FieldKey -> str,
    emits: List[Hlc],
  }

  pure def resolveDraftRow(d: DraftOp, created: int -> RowRef): RowRef =
    if (d.createdIdx >= 0 and created.has(d.createdIdx)) created.get(d.createdIdx)
    else d.row

  pure def authorOne(c: ClientState, acc: AuthorAcc, d: DraftOp, i: int,
                     wall: int, localId: int): AuthorAcc =
    val h = emitHlc({ ...c, lastEmittedHlc: acc.prev }, wall)
    if (d.kind == "create")
      val newRow: RowRef = { table: d.table, creator: c.writerId, cseq: acc.nextRow }
      val op = OpCreate({ row: newRow, fields: Map(d.field -> d.value), hlc: h })
      { ...acc,
        ops: acc.ops.append(op),
        baseSrc: acc.baseSrc.put(i, SRC_RELAY),
        prev: h, nextRow: acc.nextRow + 1,
        created: acc.created.put(i, newRow),
        lastField: acc.lastField.put({ row: newRow, field: d.field },
          { hlc: h, value: d.value, opIdx: i }),
        appPuts: acc.appPuts.put({ row: newRow, field: d.field }, d.value),
        emits: acc.emits.append(h) }
    else
      val row = resolveDraftRow(d, acc.created)
      if (d.kind == "set")
        val k: FieldKey = { row: row, field: d.field }
        val exact = EXACT_FIELDS.contains(d.field)
        val fromPrefix = acc.lastField.has(k)
        val presentShadow = c.shadowFields.has(k)
        val pfs = pendingFieldWrites(c).filter(x => x.key == k)
        val pf = pfs.fold(NO_PEND_FIELD, (a, x) => if (hlcLt(a.hlc, x.hlc)) x else a)
        val pendingPresent = pf.dseq != 0
        val shadowWins =
          presentShadow and
          (not(pendingPresent) or hlcLt(pf.hlc, c.shadowFields.get(k).hlc))
        val base =
          if (not(exact)) BLww
          else if (fromPrefix)
            BPresent({ hlc: acc.lastField.get(k).hlc,
                       hash: valHash(acc.lastField.get(k).value) })
          else if (shadowWins)
            BPresent({ hlc: c.shadowFields.get(k).hlc,
                       hash: valHash(c.shadowFields.get(k).value) })
          else if (pendingPresent)
            BPresent({ hlc: pf.hlc, hash: valHash(pf.value) })
          else BAbsent
        val bsrc =
          if (not(exact)) SRC_RELAY
          else if (fromPrefix) srcPending(localId, acc.lastField.get(k).opIdx)
          else if (shadowWins) SRC_RELAY
          else if (pendingPresent) srcPending(pf.dseq, pf.opIdx)
          else SRC_ABSENT
        val op = OpSet({ row: row, field: d.field, value: d.value, hlc: h,
                         base: base })
        { ...acc,
          ops: acc.ops.append(op),
          baseSrc: acc.baseSrc.put(i, bsrc),
          prev: h,
          lastField: acc.lastField.put(k, { hlc: h, value: d.value, opIdx: i }),
          appPuts: acc.appPuts.put(k, d.value),
          emits: acc.emits.append(h) }
      else if (d.kind == "delete")
        { ...acc,
          ops: acc.ops.append(OpDelete({ row: row, hlc: h })),
          baseSrc: acc.baseSrc.put(i, SRC_RELAY),
          prev: h,
          emits: acc.emits.append(h) }
      else
        { ...acc,
          ops: acc.ops.append(OpRestore({ row: row, hlc: h })),
          baseSrc: acc.baseSrc.put(i, SRC_RELAY),
          prev: h,
          emits: acc.emits.append(h) }

  type AuthoredTxn = {
    body: Body,
    baseSrc: int -> Src,
    lastHlc: Hlc,
    nextRow: int,
    appPuts: FieldKey -> str,
    emits: List[Hlc],
  }

  pure def authorDrafts(c: ClientState, drafts: List[DraftOp], txnId: int,
                        wall: int, localId: int, epoch: int, gen: int): AuthoredTxn =
    val acc0: AuthorAcc = {
      ops: List(), baseSrc: Map(),
      prev: c.lastEmittedHlc, nextRow: c.nextRowSeq,
      created: Map(), lastField: Map(),
      appPuts: Map(), emits: List(),
    }
    val acc = range(0, drafts.length()).foldl(acc0, (st, i) =>
      authorOne(c, st, drafts.nth(i), i, wall, localId))
    { body: mkBody(c, txnId, acc.ops, epoch, gen),
      baseSrc: acc.baseSrc,
      lastHlc: acc.prev, nextRow: acc.nextRow,
      appPuts: acc.appPuts, emits: acc.emits }

  pure def applyAppPuts(fs: FieldKey -> str, puts: FieldKey -> str): FieldKey -> str =
    puts.keys().fold(fs, (acc, k) => acc.put(k, puts.get(k)))

  pure def mkHeldTxn(lid: int, gid: int, drafts: List[DraftOp],
                     deferred: bool): ClientTxn =
    { ...mkTxnAt(lid, gid, NO_BODY, -1, Map()),
      state: TxHeld, drafts: drafts, deferredMat: deferred }

  pure def recordEmit(g: Ghost, h: Hlc): Ghost = {
    ...g,
    emitted: g.emitted.union(Set({ wr: h.wr, wall: h.wall, ctr: h.ctr })),
    emitCount: g.emitCount + 1,
  }

  pure def recordEmits(g: Ghost, hs: List[Hlc]): Ghost =
    hs.foldl(g, (acc, h) => recordEmit(acc, h))

  pure def outcomeVisible(c: ClientState, t: ClientTxn): bool =
    c.lastServerSeq >= t.outcomeSeq

  // Unowned overlay is exactly the installed shadow. Creates never write
  // appFields, so this must insert shadow keys, not only strip extras.
  // Classification quarantine settles a record without a §5.5 outcome
  // cursor; this bookkeeping must still run (G26).
  pure def revertUnownedOverlay(c: ClientState): ClientState =
    val owned = openLocalKeys(c)
    val kept = c.appFields.keys().fold(Map(), (acc, k) =>
      if (owned.contains(k)) acc.put(k, c.appFields.get(k)) else acc)
    val app2 = c.shadowFields.keys().fold(kept, (acc, k) =>
      if (owned.contains(k)) acc
      else acc.put(k, c.shadowFields.get(k).value))
    { ...c, appFields: app2 }

  pure def finalizeTerminals(c: ClientState): ClientState =
    val txns2 = c.txns.keys().fold(c.txns, (acc, d) =>
      val t = acc.get(d)
      if (not(txIsTerminal(t.state))) acc
      else if (not(outcomeVisible(c, t))) acc
      else if (outcomeCommitted(t.outcome))

        acc.set(d, { ...t, state: TxFinalized })
      else

        acc.set(d, { ...t, state: TxQuarantined("rejected") }))
    revertUnownedOverlay({ ...c, txns: txns2 })

  pure def txSettled(t: ClientTxn): bool =
    match t.state { | TxFinalized => true | TxQuarantined(_r) => true | _ => false }

  pure def ackCandidateFor(c: ClientState, wid: int): int =
    val mine = c.txns.keys().filter(k => c.txns.get(k).body.writerId == wid)
    val hi = mine.fold(0, (acc, k) => max(acc, c.txns.get(k).dseq))
    range(1, hi + 1).foldl(0, (acc, n) =>
      if (acc == n - 1 and mine.exists(k =>
            c.txns.get(k).dseq == n and txSettled(c.txns.get(k)))) n
      else acc)

  pure def classify(rl: RelayState, t: ClientTxn): str =
    if (txIsHeld(t.state)) ""
    else
    val wid = t.body.writerId
    if (not(rl.writers.has(wid))) "HISTORICALLY_AMBIGUOUS"
    else
      val w = rl.writers.get(wid)
      val rk: RKey = { writer: wid, dseq: t.dseq, attemptNo: t.attemptNo }
      val slotKeys = rl.receipts.keys().filter(k => k.writer == wid and k.dseq == t.dseq)
      val exact = rl.receipts.has(rk) and rl.receipts.get(rk).hash == t.hashId

      val foreignReceipt = slotKeys.exists(k =>
        val r = rl.receipts.get(k)
        r.txnId != t.txnId or (k.attemptNo == t.attemptNo and r.hash != t.hashId))
      val foreignBinding = and {
        w.openTxnId != 0, w.epoch == rl.epoch,
        t.dseq == w.processedSeq + 1, w.openTxnId != t.txnId }
      if (exact) ""
      else if (foreignReceipt or foreignBinding) "PROVEN_FOREIGN"

      else if (w.epoch != rl.epoch or t.body.authoredEpoch != rl.epoch)
        "HISTORICALLY_AMBIGUOUS"

      else if (t.dseq <= w.processedSeq) "HISTORICALLY_AMBIGUOUS"

      else "PROVEN_UNPROCESSED"

  pure def applyClassification(t: ClientTxn, cls: str, curEpoch: int): ClientTxn =
    if (txIsHeld(t.state)) t
    else if (and { t.hasOutcome, outcomeCommitted(t.outcome),
              t.body.authoredEpoch == curEpoch })
      t
    else if (cls == "HISTORICALLY_AMBIGUOUS")
      { ...t, classification: cls, state: TxQuarantined("lineage_uncertain") }
    else { ...t, classification: cls }

  action noRelay: bool = relay' = relay
  action noClients: bool = clients' = clients
  action noNet: bool = net' = net
  action noGhost: bool = ghost' = ghost

  pure def initClient(cid: str, wid: int, safeTime: int): ClientState = {
    active: wid != 0,
    installation: cid,
    writerId: wid,
    fence: 0,

    writerEpoch: if (wid != 0) 1 else 0,
    sessionId: 0, paused: false, authorPaused: false,
    shadowEpoch: 1, lastServerSeq: 0, floor: 0,
    shadowFields: Map(), shadowRows: Map(), appFields: Map(),
    nextLocalTxnId: 1, nextLogicalId: 1, nextWriterSeq: 1, nextRowSeq: 1,
    txns: Map(), ackSeq: Map(),
    observedFloorHlc: NO_HLC, lastEmittedHlc: NO_HLC, blockedClock: false,
    knownServerSeq: 0, lastPullSafeTime: safeTime,
    activePull: 0, activePush: 0, activeSnap: 0,
    snapTargetEpoch: -1, snapTargetGen: -1, mustResync: false,

    schemaGen: if (wid != 0) 1 else 0,
    schemaVersion: 1, schemaHash: 1, lastSchemaErr: "",
    openCt: EMPTY_CT,
  }

  pure val EMPTY_RELAY: RelayState = {
    epoch: 1, serverSeq: 0, tombFloor: 0,
    schemaHash: 1, schemaVersion: 1, schemaGen: 1,
    schemaRegistry: Map(1 -> { hash: 1, firstGen: 1 }),
    schemaPinned: false, pinnedVersion: 0,
    safeTime: 1000, gcPaused: false,
    fields: Map(), rows: Map(), writers: Map(), receipts: Map(),
    notifyPending: false,
  }

  action init: bool = all {
    relay' = { ...EMPTY_RELAY,
      writers: CLIENTS.map(c => INIT_WRITERS.get(c)).exclude(Set(0))
                      .mapBy(_w => newWriter("", 1)) },
    clients' = CLIENTS.mapBy(c => initClient(c, INIT_WRITERS.get(c), EMPTY_RELAY.safeTime)),
    net' = { prepared: Set(), pushes: Set(), pushResps: Set(), pulls: Set(),
             pullResps: Set(), snaps: Set(), snapResps: Set() },
    ghost' = {
      nextWriter: FIRST_FREE_WRITER, nextTxn: 1, nextHash: 1,
      nextSession: 1, nextRequest: 1,
      bodies: Map(), purged: Set(), proofs: Set(),
      notifyCoalesceCount: 0,
      emitted: Set(), emitCount: 0,
      relayHlcHigh: { epoch: 1, hlc: NO_HLC },
      fieldHigh: Map(), fenceHigh: Map(),
      unusableFenceGrants: 0,
      tombSeqAtOpen: Map(),
      schemaHistory: Set({ epoch: 1, version: 1, hash: 1 }),
      schemaGenHigh: { epoch: 1, gen: 1 },
      badExecGen: false,
      thm: { staleFenceExecuted: false, retiredWriterExecuted: false,
             staleEpochExecuted: false, seqSkipped: false,
             receiptMutated: false, slotIdentityBypassed: false,
             stalePredExecuted: false, budgetBypassed: false,
             equalHlcAccepted: false, pullWithheldEligible: false,
             duplicateExecuted: false,
             livenessBypassed: false,
             baseAncestryBypassed: false, seqSpread: false,
             restoreLostToFloor: false, pendingCreateDestroyed: false,
             oldWriterTransmitted: false,
             skewSuffixDisordered: false, skewKeptAttemptIdentity: false,
             partialApplication: false, tieDisagreement: false,
             notifyOwedMissed: false, notifyOwedSpurious: false,
             notifyClearedSpuriously: false },
      evaluated: Set(),
      snapAdmitted: CLIENTS.mapBy(_c =>
        { epoch: -1, seq: -1, floor: -1, rows: Set(), fields: Set() }),
      relayBackup: EMPTY_RELAY, hasRelayBackup: false,
      clientBackups: CLIENTS.mapBy(c => initClient(c, INIT_WRITERS.get(c), EMPTY_RELAY.safeTime)),
      hasClientBackup: Set(),
    },
  }

  pure def bumpFence(g: Ghost, rl: RelayState, wid: int, f: int): Ghost =
    { ...g, fenceHigh: g.fenceHigh.put(wid, { epoch: rl.epoch, fence: f }) }

  pure def hasUnclassifiedIntent(c: ClientState): bool =
    c.txns.keys().exists(d =>
      and { not(txSettled(c.txns.get(d))), c.txns.get(d).classification == "" })

  pure def entitledToFence(c: ClientState, rl: RelayState): bool =
    or { schemaHandshake(rl, c.schemaVersion, c.schemaHash).ok,
         c.paused and hasUnclassifiedIntent(c) }

  // §5.6. A session is established once and replaced only by §3.13's fenced
  // status scan, writer retirement, or a pull refused epoch_mismatch or
  // schema_generation_changed. `c.sessionId == 0` is that no-session state.
  // It is true at genesis, and re-armed at exactly those three points, in
  // clientFencedStatusScan, clientRetireWriter and clientAdmitPullErrorMsg.
  action clientHandshakeP(cid: str, wantFence: bool): bool = {
    val c = clients.get(cid)
    val ok = c.active and c.writerId != 0 and relay.writers.has(c.writerId)
                and c.sessionId == 0
    val w = if (ok) relay.writers.get(c.writerId) else newWriter("", -1)

    val schemaOk = schemaHandshake(relay, c.schemaVersion, c.schemaHash).ok

    val fenced = if (wantFence) w.fence + 1 else w.fence
    all {
      ok,
      not(w.retired),
      w.epoch == relay.epoch,

      relay' = { ...relay,
        writers: relay.writers.set(c.writerId, { ...w, fence: fenced }) },
      clients' = clients.set(cid, { ...c,

        fence: if (wantFence) fenced else 0,

        writerEpoch: relay.epoch,
        sessionId: ghost.nextSession,

        schemaGen: if (schemaOk) relay.schemaGen else c.schemaGen,
        lastSchemaErr:
          if (schemaOk) ""
          else schemaHandshake(relay, c.schemaVersion, c.schemaHash).err,

        knownServerSeq: max(c.knownServerSeq, relay.serverSeq),
        activePull: 0, activePush: 0, activeSnap: 0,
        snapTargetEpoch: -1, snapTargetGen: -1 }),
      ghost' = { ...bumpFence(ghost, relay, c.writerId, fenced),
                 nextSession: ghost.nextSession + 1,

                 unusableFenceGrants: ghost.unusableFenceGrants +
                   (if (wantFence and not(entitledToFence(c, relay))) 1 else 0) },
      noNet,
    }
  }

  action clientHandshake(cid: str): bool =
    clientHandshakeP(cid, entitledToFence(clients.get(cid), relay))

  action clientSetPausedP(cid: str, p: bool): bool = {
    val c = clients.get(cid)
    all { c.active, clients' = clients.set(cid, { ...c, paused: p }),
          noRelay, noNet, noGhost }
  }

  action clientSetFullyPausedP(cid: str, p: bool): bool = {
    val c = clients.get(cid)
    all { c.active,
          clients' = clients.set(cid, { ...c, paused: p, authorPaused: p }),
          noRelay, noNet, noGhost }
  }

  action clientSetPaused(cid: str): bool = {
    nondet p = oneOf(Set(true, false))
    any { clientSetPausedP(cid, p), clientSetFullyPausedP(cid, p) }
  }

  action clientBeginCt(cid: str): bool = {
    val c = clients.get(cid)
    all {
      c.active, not(ctOpen(c)),
      clients' = clients.set(cid, { ...c, openCt: { open: true, ops: List() } }),
      noRelay, noNet, noGhost,
    }
  }

  action clientRollbackCt(cid: str): bool = {
    val c = clients.get(cid)
    all {
      ctOpen(c),
      clients' = clients.set(cid, { ...c, openCt: EMPTY_CT }),
      noRelay, noNet, noGhost,
    }
  }

  pure def draftOf(kind: str, tbl: str, row: RowRef, createdIdx: int,
                   f: str, v: str): DraftOp = {
    kind: kind, table: tbl, row: row, createdIdx: createdIdx,
    field: f, value: v,
  }

  action clientCommitCtP(cid: str, wall: int): bool = {
    val c = clients.get(cid)
    val drafts = c.openCt.ops
    val authored = authorDrafts(c, drafts, ghost.nextTxn, wall,
                                c.nextLocalTxnId, c.writerEpoch, c.schemaGen)
    val body = authored.body
    val rewritten = heldRewrite(drafts)
    val deferred = draftsHaveCreate(rewritten)
    any {
      all {
        ctOpen(c),
        drafts.length() == 0,
        clients' = clients.set(cid, { ...c, openCt: EMPTY_CT }),
        noGhost, noRelay, noNet,
      },
      all {
        ctOpen(c),
        drafts.length() > 0,
        canAuthor(c),
        clients' = clients.set(cid, { ...c,
          openCt: EMPTY_CT,
          appFields: applyAppPuts(c.appFields, authored.appPuts),
          txns: c.txns.put(c.nextLocalTxnId,
            mkTxnFor(c, body, internHash(ghost, body),
                  authored.baseSrc)),
          nextLocalTxnId: c.nextLocalTxnId + 1,
          nextLogicalId: c.nextLogicalId + 1,
          nextWriterSeq: c.nextWriterSeq + 1,
          nextRowSeq: authored.nextRow,
          lastEmittedHlc: authored.lastHlc }),
        ghost' = { ...recordEmits(internGhost(ghost, body), authored.emits),
                   nextTxn: ghost.nextTxn + 1 },
        noRelay, noNet,
      },
      all {
        ctOpen(c),
        drafts.length() > 0,
        not(canAuthor(c)),
        genesisOrPaused(c),
        clients' = clients.set(cid, { ...c,
          openCt: EMPTY_CT,
          txns: c.txns.put(c.nextLocalTxnId,
            mkHeldTxn(c.nextLocalTxnId, c.nextLogicalId, rewritten, deferred)),
          nextLocalTxnId: c.nextLocalTxnId + 1,
          nextLogicalId: c.nextLogicalId + 1 }),
        noGhost, noRelay, noNet,
      },
    }
  }

  action clientCommitCt(cid: str): bool = {
    nondet wall = oneOf(WALLS)
    clientCommitCtP(cid, wall)
  }

  action clientAuthorHeldP(cid: str, d: int, wall: int): bool = {
    val c = clients.get(cid)
    val t = if (d != 0 and c.txns.has(d)) c.txns.get(d) else noTxn
    val authored = authorDrafts(c, t.drafts, ghost.nextTxn, wall,
                                d, c.writerEpoch, c.schemaGen)
    val body = { ...authored.body, dseq: c.nextWriterSeq }
    val t2 = { ...mkTxnAt(d, t.logicalId, body, internHash(ghost, body),
                          authored.baseSrc),
               drafts: List(), deferredMat: false }
    all {
      d != 0, canAuthor(c), not(ctOpen(c)),
      c.txns.has(d), txIsHeld(t.state), t.drafts.length() > 0,
      clients' = clients.set(cid, { ...c,
        appFields: applyAppPuts(c.appFields, authored.appPuts),
        txns: c.txns.set(d, t2),
        nextWriterSeq: c.nextWriterSeq + 1,
        nextRowSeq: authored.nextRow,
        lastEmittedHlc: authored.lastHlc }),
      ghost' = { ...recordEmits(internGhost(ghost, body), authored.emits),
                 nextTxn: ghost.nextTxn + 1 },
      noRelay, noNet,
    }
  }

  action clientAuthorHeld(cid: str): bool = {
    nondet d = oneOf(clients.get(cid).txns.keys().union(Set(0)))
    nondet wall = oneOf(WALLS)
    clientAuthorHeldP(cid, d, wall)
  }

  action clientTxnCreateP(cid: str, tbl: str, f: str, v: str,
                          wall: int): bool = {
    val c = clients.get(cid)
    val tent: RowRef = { table: tbl, creator: c.writerId,
                         cseq: c.nextRowSeq + ctCreates(c.openCt.ops) }
    val h = emitHlc(c, wall)
    val row: RowRef = { table: tbl, creator: c.writerId, cseq: c.nextRowSeq }
    val op = OpCreate({ row: row, fields: Map(f -> v), hlc: h })
    val body = mkBody(c, ghost.nextTxn, List(op), c.writerEpoch, c.schemaGen)
    any {
      all {
        ctOpen(c), c.active, c.openCt.ops.length() < 3,
        clients' = clients.set(cid, { ...c,
          openCt: { open: true,
                    ops: c.openCt.ops.append(
                      draftOf("create", tbl, tent, -1, f, v)) } }),
        noRelay, noNet, noGhost,
      },
      all {
        not(ctOpen(c)), canAuthor(c),
        clients' = clients.set(cid, { ...c,
          txns: c.txns.put(c.nextLocalTxnId,
            mkTxnFor(c, body, internHash(ghost, body),
                  Map(0 -> SRC_RELAY))),
          nextLocalTxnId: c.nextLocalTxnId + 1, nextLogicalId: c.nextLogicalId + 1,
          nextWriterSeq: c.nextWriterSeq + 1,
          nextRowSeq: c.nextRowSeq + 1,
          lastEmittedHlc: h }),
        ghost' = { ...recordEmit(internGhost(ghost, body), h),
                   nextTxn: ghost.nextTxn + 1 },
        noRelay, noNet,
      },
    }
  }

  action clientTxnCreate(cid: str): bool = {
    nondet tbl = oneOf(TABLES)
    nondet f = oneOf(ALL_FIELDS)
    nondet v = oneOf(VALUES)
    nondet wall = oneOf(WALLS)
    clientTxnCreateP(cid, tbl, f, v, wall)
  }

  action clientTxnSetP(cid: str, row: RowRef, f: str, v: str, wall: int): bool = {
    val c = clients.get(cid)
    val srcIdx = draftCreateIdxOf(c.openCt.ops, row)
    val k: FieldKey = { row: row, field: f }
    val present = c.shadowFields.has(k)
    val cur = if (present) c.shadowFields.get(k) else NO_FIELD
    val h = emitHlc(c, wall)
    val base =
      if (not(EXACT_FIELDS.contains(f))) BLww
      else if (present) BPresent({ hlc: cur.hlc, hash: valHash(cur.value) })
      else BAbsent
    val src = if (not(EXACT_FIELDS.contains(f))) SRC_RELAY
              else if (present) SRC_RELAY else SRC_ABSENT
    val op = OpSet({ row: row, field: f, value: v, hlc: h, base: base })
    val body = mkBody(c, ghost.nextTxn, List(op), c.writerEpoch, c.schemaGen)
    any {
      all {
        ctOpen(c), c.active, row != NO_ROW, c.openCt.ops.length() < 3,
        clients' = clients.set(cid, { ...c,
          openCt: { open: true,
                    ops: c.openCt.ops.append(
                      draftOf("set", row.table, row, srcIdx, f, v)) } }),
        noRelay, noNet, noGhost,
      },
      all {
        not(ctOpen(c)), canAuthor(c), row != NO_ROW,
        clients' = clients.set(cid, { ...c,
          appFields: c.appFields.put(k, v),
          txns: c.txns.put(c.nextLocalTxnId,
            mkTxnFor(c, body, internHash(ghost, body),
                  Map(0 -> src))),
          nextLocalTxnId: c.nextLocalTxnId + 1, nextLogicalId: c.nextLogicalId + 1,
          nextWriterSeq: c.nextWriterSeq + 1,
          lastEmittedHlc: h }),
        ghost' = { ...recordEmit(internGhost(ghost, body), h),
                   nextTxn: ghost.nextTxn + 1 },
        noRelay, noNet,
      },
    }
  }

  action clientTxnSet(cid: str): bool = {
    nondet row = oneOf(settableRows(clients.get(cid)).union(Set(NO_ROW)))
    nondet f = oneOf(ALL_FIELDS)
    nondet v = oneOf(VALUES)
    nondet wall = oneOf(WALLS)
    clientTxnSetP(cid, row, f, v, wall)
  }

  action clientTxnSetPendingP(cid: str, pr: PendRow, f: str, v: str,
                              wall: int): bool = {
    val c = clients.get(cid)
    val k: FieldKey = { row: pr.row, field: f }

    val pfs = pendingFieldWrites(c).filter(x => x.key == k)
    val pf = pfs.fold(NO_PEND_FIELD, (a, x) => if (hlcLt(a.hlc, x.hlc)) x else a)
    val h = emitHlc(c, wall)
    val createVal = match c.txns.get(pr.dseq).body.ops.nth(pr.opIdx) {
                      | OpCreate(x) => x.fields.getOrElse(f, "")
                      | OpSet(s) => s.value
                      | _ => ""
                    }
    val base =
      if (not(EXACT_FIELDS.contains(f))) BLww
      else if (pf.dseq != 0) BPresent({ hlc: pf.hlc, hash: valHash(pf.value) })
      else BPresent({ hlc: pr.hlc, hash: valHash(createVal) })
    val bsrc =
      if (not(EXACT_FIELDS.contains(f))) SRC_RELAY
      else if (pf.dseq != 0) srcPending(pf.dseq, pf.opIdx)
      else srcPending(pr.dseq, pr.opIdx)
    val op = OpSet({ row: pr.row, field: f, value: v, hlc: h,
                     base: base })
    val body = mkBody(c, ghost.nextTxn, List(op), c.writerEpoch, c.schemaGen)
    all {
      canAuthor(c), not(ctOpen(c)),
      pr != NO_PEND_ROW,
      clients' = clients.set(cid, { ...c,
        txns: c.txns.put(c.nextLocalTxnId,
          mkTxnFor(c, body, internHash(ghost, body),
                Map(0 -> bsrc))),
        nextLocalTxnId: c.nextLocalTxnId + 1, nextLogicalId: c.nextLogicalId + 1,
        nextWriterSeq: c.nextWriterSeq + 1,
        lastEmittedHlc: h }),
      ghost' = { ...recordEmit(internGhost(ghost, body), h),
                 nextTxn: ghost.nextTxn + 1 },
      noRelay, noNet,
    }
  }

  action clientTxnSetPending(cid: str): bool = {
    nondet pr = oneOf(pendingCreatedRows(clients.get(cid)).union(Set(NO_PEND_ROW)))
    nondet f = oneOf(ALL_FIELDS)
    nondet v = oneOf(VALUES)
    nondet wall = oneOf(WALLS)
    clientTxnSetPendingP(cid, pr, f, v, wall)
  }

  action clientTxnDeleteP(cid: str, row: RowRef, wall: int): bool = {
    val c = clients.get(cid)
    val srcIdx = draftCreateIdxOf(c.openCt.ops, row)
    val h = emitHlc(c, wall)
    val body = mkBody(c, ghost.nextTxn, List(OpDelete({ row: row, hlc: h })),
                      c.writerEpoch, c.schemaGen)
    any {
      all {
        ctOpen(c), c.active, row != NO_ROW, c.openCt.ops.length() < 3,
        clients' = clients.set(cid, { ...c,
          openCt: { open: true,
                    ops: c.openCt.ops.append(
                      draftOf("delete", row.table, row, srcIdx, "", "")) } }),
        noRelay, noNet, noGhost,
      },
      all {
        not(ctOpen(c)), canAuthor(c), row != NO_ROW,
        clients' = clients.set(cid, { ...c,
          txns: c.txns.put(c.nextLocalTxnId,
            mkTxnFor(c, body, internHash(ghost, body),
                  Map(0 -> SRC_RELAY))),
          nextLocalTxnId: c.nextLocalTxnId + 1, nextLogicalId: c.nextLogicalId + 1,
          nextWriterSeq: c.nextWriterSeq + 1, lastEmittedHlc: h }),
        ghost' = { ...recordEmit(internGhost(ghost, body), h),
                   nextTxn: ghost.nextTxn + 1 },
        noRelay, noNet,
      },
    }
  }

  action clientTxnDelete(cid: str): bool = {
    nondet row = oneOf(settableRows(clients.get(cid)).union(Set(NO_ROW)))
    nondet wall = oneOf(WALLS)
    clientTxnDeleteP(cid, row, wall)
  }

  action clientTxnRestoreP(cid: str, row: RowRef, wall: int): bool = {
    val c = clients.get(cid)
    val h = emitHlc(c, wall)
    val body = mkBody(c, ghost.nextTxn, List(OpRestore({ row: row, hlc: h })),
                      c.writerEpoch, c.schemaGen)
    any {
      all {
        ctOpen(c), c.active, row != NO_ROW, c.openCt.ops.length() < 3,
        clients' = clients.set(cid, { ...c,
          openCt: { open: true,
                    ops: c.openCt.ops.append(
                      draftOf("restore", row.table, row, -1, "", "")) } }),
        noRelay, noNet, noGhost,
      },
      all {
        not(ctOpen(c)), canAuthor(c), row != NO_ROW,
        clients' = clients.set(cid, { ...c,
          txns: c.txns.put(c.nextLocalTxnId,
            mkTxnFor(c, body, internHash(ghost, body),
                  Map(0 -> SRC_RELAY))),
          nextLocalTxnId: c.nextLocalTxnId + 1, nextLogicalId: c.nextLogicalId + 1,
          nextWriterSeq: c.nextWriterSeq + 1, lastEmittedHlc: h }),
        ghost' = { ...recordEmit(internGhost(ghost, body), h),
                   nextTxn: ghost.nextTxn + 1 },
        noRelay, noNet,
      },
    }
  }

  action clientTxnRestore(cid: str): bool = {
    nondet row = oneOf(deadShadowRows(clients.get(cid)).union(Set(NO_ROW)))
    nondet wall = oneOf(WALLS)
    clientTxnRestoreP(cid, row, wall)
  }

  action clientTxnMultiP(cid: str, r1: RowRef, r2: RowRef, f: str, v: str,
                         wall: int): bool = {
    val c = clients.get(cid)
    val h1 = emitHlc(c, wall)
    val h2 = emitHlc({ ...c, lastEmittedHlc: h1 }, wall)
    val op1 = OpSet({ row: r1, field: f, value: v, hlc: h1,
                      base: BLww })
    val op2 = OpSet({ row: r2, field: f, value: v, hlc: h2,
                      base: BLww })
    val body = mkBody(c, ghost.nextTxn, List(op1, op2),
                      c.writerEpoch, c.schemaGen)
    all {
      canAuthor(c), not(ctOpen(c)),
      r1 != NO_ROW, r2 != NO_ROW, r1 != r2,
      clients' = clients.set(cid, { ...c,
        txns: c.txns.put(c.nextLocalTxnId,
          mkTxnFor(c, body, internHash(ghost, body),
                Map(0 -> SRC_RELAY, 1 -> SRC_RELAY))),
        nextLocalTxnId: c.nextLocalTxnId + 1, nextLogicalId: c.nextLogicalId + 1,
        nextWriterSeq: c.nextWriterSeq + 1, lastEmittedHlc: h2 }),
      ghost' = { ...recordEmit(recordEmit(internGhost(ghost, body), h1), h2),
                 nextTxn: ghost.nextTxn + 1 },
      noRelay, noNet,
    }
  }

  action clientTxnMulti(cid: str): bool = {
    nondet r1 = oneOf(liveShadowRows(clients.get(cid)).union(Set(NO_ROW)))
    nondet r2 = oneOf(liveShadowRows(clients.get(cid)).union(Set(NO_ROW)))
    nondet v = oneOf(VALUES)
    nondet wall = oneOf(WALLS)
    nondet f = oneOf(LWW_FIELDS)
    clientTxnMultiP(cid, r1, r2, f, v, wall)
  }

  action clientSendSlot(cid: str, d: int): bool = {
    val c = clients.get(cid)
    val t = if (c.txns.has(d)) c.txns.get(d)
            else noTxn
    all {
      c.active, not(c.paused), c.fence > 0, d != 0, c.txns.has(d),
      txIsOpen(t.state), t.classification == "",

      t.body.writerId == c.writerId,

      noClients,
      net' = { ...net, pushes: net.pushes.union(Set({
        sessionId: c.sessionId, requestId: ghost.nextRequest, from: cid,
        fence: c.fence, hash: t.hashId, body: t.body,

        ackSeq: ackCandidateFor(c, c.writerId) })) },
      ghost' = { ...ghost, nextRequest: ghost.nextRequest + 1,

        thm: { ...ghost.thm,
          oldWriterTransmitted: ghost.thm.oldWriterTransmitted
            or t.body.writerId != c.writerId } },
      noRelay,
    }
  }

  action clientSend(cid: str): bool =
    clientSendSlot(cid, earliestOpen(clients.get(cid)))

  // §5.1: one push carrier per client, matching `free("push")`
  // (core/client/sync.ts:571) - the earliest slot, and only it, may be
  // outstanding at a time.
  action clientSendSlotGated(cid: str, d: int): bool = {
    val c = clients.get(cid)
    val t = if (c.txns.has(d)) c.txns.get(d)
            else noTxn
    all {
      c.active, not(c.paused), c.fence > 0, d != 0, c.txns.has(d),
      txIsOpen(t.state), t.classification == "",

      t.body.writerId == c.writerId,

      c.activePush == 0,

      clients' = clients.set(cid, { ...c, activePush: ghost.nextRequest }),
      net' = { ...net, pushes: net.pushes.union(Set({
        sessionId: c.sessionId, requestId: ghost.nextRequest, from: cid,
        fence: c.fence, hash: t.hashId, body: t.body,

        ackSeq: ackCandidateFor(c, c.writerId) })) },
      ghost' = { ...ghost, nextRequest: ghost.nextRequest + 1,

        thm: { ...ghost.thm,
          oldWriterTransmitted: ghost.thm.oldWriterTransmitted
            or t.body.writerId != c.writerId } },
      noRelay,
    }
  }

  action clientSendGated(cid: str): bool =
    clientSendSlotGated(cid, earliestOpen(clients.get(cid)))

  pure val NO_PUSH: PushReq = {
    sessionId: -1, requestId: -1, from: "", fence: -1, hash: -1, body: NO_BODY,
    ackSeq: 0 }

  pure def relayTopHlc(rl: RelayState): Hlc =
    val f = rl.fields.keys().fold(NO_HLC, (h, k) => hlcMax(h, rl.fields.get(k).hlc))
    rl.rows.keys().fold(f, (h, k) => hlcMax(h, rl.rows.get(k).registerHlc))

  pure def noteTombGeneration(g: Ghost, pre: RelayState,
                              post: RelayState): Ghost =
    { ...g, tombSeqAtOpen: post.rows.keys().fold(g.tombSeqAtOpen, (acc, k) =>
        val r = post.rows.get(k)
        val wasLive = not(pre.rows.keys().contains(k))
                      or rowIsLive(pre.rows.get(k))
        if (and { not(rowIsLive(r)), wasLive })
          acc.put(k, { epoch: post.epoch, seq: r.tombSeq, atMs: r.tombAtMs })
        else acc) }

  pure def noteAuthorityViolations(g: Ghost, pre: RelayState,
                                   post: RelayState, p: PushReq): Ghost =
    val b = p.body
    val wid = b.writerId
    val known = pre.writers.keys().contains(wid)
    val w0 = if (known) pre.writers.get(wid) else newWriter("", -1)

    val ackApplied = and {
      p.ackSeq > 0, known, p.ackSeq > w0.ackSeq, p.ackSeq <= w0.processedSeq,
      p.fence == w0.fence, not(w0.retired), w0.epoch == pre.epoch,
    }
    val w = if (ackApplied) { ...w0, ackSeq: p.ackSeq } else w0
    val wpost = if (post.writers.keys().contains(wid)) post.writers.get(wid)
                else w
    val rk: RKey = { writer: wid, dseq: b.dseq, attemptNo: b.attemptNo }

    val createdReceipt = and { post.receipts.keys().contains(rk),
                               not(pre.receipts.keys().contains(rk)) }
    val committed = and { createdReceipt, post.receipts.keys().contains(rk),
                          outcomeCommitted(post.receipts.get(rk).outcome) }
    val t = g.thm
    {
      ...g,

      badExecGen: g.badExecGen
        or and { createdReceipt, b.authoredSchemaGen != pre.schemaGen },
      evaluated:
        if (createdReceipt)
          g.evaluated.union(Set({ epoch: pre.epoch, wid: wid, dseq: b.dseq,
            attemptNo: b.attemptNo, txnId: b.txnId, hash: p.hash,
            committed: committed }))
        else g.evaluated,
      thm: { ...t,

        staleFenceExecuted: t.staleFenceExecuted
          or and { createdReceipt, known, p.fence != w.fence },

        retiredWriterExecuted: t.retiredWriterExecuted
          or and { createdReceipt, known, w.retired },

        staleEpochExecuted: t.staleEpochExecuted
          or and { createdReceipt, known,
                   or { w.epoch != pre.epoch, b.authoredEpoch != pre.epoch } },

        seqSkipped: t.seqSkipped
          or and { known, or { wpost.processedSeq > w.processedSeq + 1,
                               wpost.processedSeq < w.processedSeq } }
          or and { createdReceipt, known,
                   or { b.dseq <= w.processedSeq,
                        b.dseq > w.processedSeq + 1 } },

        receiptMutated: t.receiptMutated or not(receiptsImmutable(pre, post)),

        duplicateExecuted: t.duplicateExecuted
          or and { pre.receipts.keys().contains(rk),
                   or { authoritativeSetChanged(pre, post),
                        post.serverSeq != pre.serverSeq,
                        createdReceipt,
                        wpost.processedSeq != w0.processedSeq,
                        wpost.openTxnId != w0.openTxnId,
                        wpost.openAttemptNo != w0.openAttemptNo,
                        wpost.openRetryCount != w0.openRetryCount } },

        slotIdentityBypassed: t.slotIdentityBypassed
          or and { createdReceipt, known, w.openTxnId != 0,
                   b.txnId != w.openTxnId },

        stalePredExecuted: t.stalePredExecuted
          or and { createdReceipt, known, w.openTxnId != 0,
                   b.txnId == w.openTxnId,
                   b.attemptNo != w.openAttemptNo + 1 },

        budgetBypassed: t.budgetBypassed
          or and { createdReceipt, known, not(b.isAbort),
                   w.openRetryCount > R }
          or and { createdReceipt, known, w.openTxnId == 0,
                   w.processedSeq - w.ackSeq >= W },

        livenessBypassed: t.livenessBypassed
          or and { committed, not(setsPreservedLiveness(pre, b, w.maxCreatedRowSeq)) },

        baseAncestryBypassed: t.baseAncestryBypassed
          or and { committed, not(exactBasesWereExact(pre, b, w.maxCreatedRowSeq)) },

        equalHlcAccepted: t.equalHlcAccepted
          or and { committed, not(noEqualHlcContradiction(pre, b, w.maxCreatedRowSeq)) },

        seqSpread: t.seqSpread or not(oneSeqPerTransaction(pre, post)),

        partialApplication: t.partialApplication
          or and { createdReceipt, not(committed),
                   authoritativeSetChanged(pre, post) },
      },
    }

  pure def noteNotifyViolations(g: Ghost, pre: RelayState,
                                post: RelayState): Ghost =
    val changed = authoritativeSetChanged(pre, post)
    {
      ...g,

      notifyCoalesceCount:
        g.notifyCoalesceCount + (if (changed and pre.notifyPending) 1 else 0),
      thm: { ...g.thm,

        notifyOwedMissed: g.thm.notifyOwedMissed
          or and { changed, not(post.notifyPending) },

        notifyOwedSpurious: g.thm.notifyOwedSpurious
          or and { post.notifyPending, not(pre.notifyPending), not(changed) },

        notifyClearedSpuriously: g.thm.notifyClearedSpuriously
          or and { pre.notifyPending, not(post.notifyPending) },
      },
    }

  pure def bumpFieldHigh(g: Ghost, rl: RelayState): Ghost =
    { ...g,
      fieldHigh: rl.fields.keys().fold(g.fieldHigh, (acc, k) =>
        val cur = rl.fields.get(k)
        if (not(acc.has(k)) or acc.get(k).epoch != rl.epoch)
          acc.put(k, { epoch: rl.epoch, hlc: cur.hlc })
        else acc.put(k, { epoch: rl.epoch, hlc: hlcMax(acc.get(k).hlc, cur.hlc) })),
      relayHlcHigh:
        if (g.relayHlcHigh.epoch != rl.epoch) { epoch: rl.epoch, hlc: relayTopHlc(rl) }
        else { epoch: rl.epoch, hlc: hlcMax(g.relayHlcHigh.hlc, relayTopHlc(rl)) } }

  action relayHandlePushMsg(p: PushReq): bool = {
    val res = relayPush(relay, p, R, W, SKEW)

    val post = res._1
    val b = p.body
    val wid = b.writerId
    val known = relay.writers.keys().contains(wid)
    val w = if (known) relay.writers.get(wid) else newWriter("", -1)
    val wpost = if (post.writers.keys().contains(wid)) post.writers.get(wid) else w
    val rk: RKey = { writer: wid, dseq: b.dseq, attemptNo: b.attemptNo }
    val createdReceipt = post.receipts.keys().size() > relay.receipts.keys().size()
    val committed = createdReceipt and post.receipts.keys().contains(rk)
                    and outcomeCommitted(post.receipts.get(rk).outcome)
    val t = ghost.thm
    all {
      p != NO_PUSH,
      net.pushes.contains(p),
      relay' = post,
      net' = { ...net, pushResps: net.pushResps.union(Set(res._2)) },
      ghost' = noteNotifyViolations(
        noteAuthorityViolations(
          noteTombGeneration(bumpFieldHigh(ghost, post), relay, post),
          relay, post, p),
        relay, post),
      noClients,
    }
  }

  action relayHandlePush: bool = {
    nondet p = oneOf(net.pushes.union(Set(NO_PUSH)))
    relayHandlePushMsg(p)
  }

  pure val NO_PREPARED: PreparedPush =
    { req: NO_PUSH, sawReceipt: false,
      auth: { known: false, w: newWriter("", -1),
              epoch: -1, schemaGen: -1 } }

  pure def receiptSeen(rl: RelayState, p: PushReq): bool =
    rl.receipts.keys().contains(
      { writer: p.body.writerId, dseq: p.body.dseq, attemptNo: p.body.attemptNo })

  action relayPreparePush: bool = {
    nondet p = oneOf(net.pushes.union(Set(NO_PUSH)))
    all {
      p != NO_PUSH,
      net' = { ...net, prepared: net.prepared.union(
        Set({ req: p, auth: authOf(relay, p.body.writerId),
              sawReceipt: receiptSeen(relay, p) })) },
      noRelay, noClients, noGhost,
    }
  }

  action relayPreparePushReq(rid: int): bool = {
    val p = net.pushes.filter(m => m.requestId == rid).fold(NO_PUSH, (_a, x) => x)
    all {
      p != NO_PUSH,
      net' = { ...net, prepared: net.prepared.union(
        Set({ req: p, auth: authOf(relay, p.body.writerId),
              sawReceipt: receiptSeen(relay, p) })) },
      noRelay, noClients, noGhost,
    }
  }

  action relayCommitPush: bool = {
    nondet e = oneOf(net.prepared.union(Set(NO_PREPARED)))
    all { e != NO_PREPARED, relayHandlePushMsg(e.req) }
  }

  action relayCommitPushReq(rid: int): bool =
    relayHandlePushMsg(
      net.prepared.filter(e => e.req.requestId == rid)
                  .fold(NO_PREPARED, (_a, x) => x).req)

  action tsRelayCommitStale: bool = {
    nondet e = oneOf(net.prepared.union(Set(NO_PREPARED)))
    all { e != NO_PREPARED, tsRelayCommitStaleReq(e.req.requestId) }
  }

  action tsRelayCommitStaleReq(rid: int): bool = {
    val e = net.prepared.filter(x => x.req.requestId == rid)
                        .fold(NO_PREPARED, (_a, x) => x)

    val res = relayPushWith(relay, e.auth, e.sawReceipt, e.req, R, W, SKEW)
    val post = res._1
    val b = e.req.body
    val wid = b.writerId
    val known = relay.writers.keys().contains(wid)
    val w = if (known) relay.writers.get(wid) else newWriter("", -1)
    val createdReceipt = post.receipts.keys().size() > relay.receipts.keys().size()
    all {
      e != NO_PREPARED,
      net.pushes.contains(e.req),
      relay' = post,
      net' = { ...net, pushResps: net.pushResps.union(Set(res._2)) },

      ghost' = noteNotifyViolations(
        noteAuthorityViolations(
          noteTombGeneration(bumpFieldHigh(ghost, post), relay, post),
          relay, post, e.req),
        relay, post),
      noClients,
    }
  }

  action relayHandlePushReq(rid: int): bool =
    relayHandlePushMsg(
      net.pushes.filter(m => m.requestId == rid).fold(NO_PUSH, (_a, x) => x))

  pure val NO_PUSH_RESP: PushResp = {
    sessionId: -1, requestId: -1, to: "", wid: -1, dseq: -1, attemptNo: -1,
    hash: -1, ok: false, err: "", receipt: NO_RECEIPT }

  action clientAdmitPushRespMsg(cid: str, r: PushResp): bool = {
    val c = clients.get(cid)

    val hit = c.txns.keys().filter(k =>
      and { c.txns.get(k).body.writerId == r.wid, c.txns.get(k).dseq == r.dseq })
    val key = hit.fold(0, (_a, x) => x)
    val t = if (key != 0) c.txns.get(key)
            else noTxn
    val terminal = r.ok and r.receipt.terminal
    all {
      r != NO_PUSH_RESP, not(ctOpen(c)),

      r.to == cid, r.sessionId == c.sessionId,
      key != 0,

      r.attemptNo == t.attemptNo, r.hash == t.hashId,
      txIsOpen(t.state),
      clients' = clients.set(cid,
        if (not(r.ok))
          { ...c, activePush: 0, txns: c.txns.set(key, { ...t, lastErr: r.err }) }
        else
          { ...c, activePush: 0,
            txns: c.txns.set(key, { ...t,
              hasOutcome: true, outcome: r.receipt.outcome,
              outcomeBlob: r.receipt.blob, lastErr: "",

              outcomeSeq: r.receipt.outcomeSeq,

              latestEvaluatedAttemptNo: if (terminal) -1 else r.attemptNo,
              state: if (terminal) TxTerminal else TxPending }) }),
      noRelay, noNet, noGhost,
    }
  }

  action clientAdmitPushResp(cid: str): bool = {
    nondet r = oneOf(net.pushResps.union(Set(NO_PUSH_RESP)))
    clientAdmitPushRespMsg(cid, r)
  }

  action clientAdmitPushRespReq(cid: str, rid: int): bool =
    clientAdmitPushRespMsg(cid,
      net.pushResps.filter(m => m.requestId == rid)
                   .fold(NO_PUSH_RESP, (_a, x) => x))

  type DepRw = { txns: int -> ClientTxn, g: Ghost }

  pure def changedOpHlcs(oldOps: List[Op], newOps: List[Op]): int -> Hlc =
    range(0, oldOps.length()).foldl(Map(), (acc, i) =>
      if (i < newOps.length() and opHlc(oldOps.nth(i)) != opHlc(newOps.nth(i)))
        acc.put(i, opHlc(newOps.nth(i)))
      else acc)

  pure def patchDepOp(op: Op, bs: Src, d: int, ch: int -> Hlc): Op =
    if (and { bs.kind == "PENDING", bs.dseq == d, ch.has(bs.opIdx) })
      match op {
        | OpSet(s) =>
            match s.base {
              | BPresent(b) =>
                  OpSet({ ...s, base: BPresent({ hlc: ch.get(bs.opIdx),
                                                 hash: b.hash }) })
              | _ => op
            }
        | _ => op
      }
    else op

  pure def rewriteDependents(txns: int -> ClientTxn, d: int, ch: int -> Hlc,
                             g: Ghost): DepRw =
    if (ch.keys().size() == 0) { txns: txns, g: g }
    else
      txns.keys().fold({ txns: txns, g: g }, (acc, k) =>
        if (k == d) acc
        else
          val t = acc.txns.get(k)
          val ops2 = range(0, t.body.ops.length()).foldl(t.body.ops, (ops, j) =>
            ops.replaceAt(j, patchDepOp(ops.nth(j),
              t.baseSrc.getOrElse(j, SRC_RELAY), d, ch)))
          if (ops2 == t.body.ops) acc
          else
            val b2 = { ...t.body, ops: ops2 }
            { txns: acc.txns.set(k, { ...t, body: b2,
                                      hashId: internHash(acc.g, b2) }),
              g: internGhost(acc.g, b2) })

  pure def rebaseOp(op: Op, b: Blob, v: str, h: Hlc): Op =
    match op {
      | OpSet(s) =>
          if ({ row: s.row, field: s.field } != b.mergeKey) op
          else OpSet({ ...s, value: v, hlc: h,

                       base: if (b.mergePresent)
                               BPresent({ hlc: b.mergeHlc, hash: valHash(b.mergeValue) })
                             else BAbsent })
      | _ => op
    }

  pure def blobOpIndex(t: ClientTxn): int =
    if (t.outcomeBlob.opIndex >= 0) t.outcomeBlob.opIndex
    else
      range(0, t.body.ops.length()).foldl(-1, (acc, i) =>
        if (acc != -1) acc
        else if (opFieldKeys(t.body.ops.nth(i)).contains(t.outcomeBlob.mergeKey)) i
        else acc)

  pure def dependsOnChanged(src: Src, localId: int, changed: Set[int]): bool =
    and { src.kind == "PENDING", src.dseq == localId, changed.contains(src.opIdx) }

  pure def createFieldValue(op: Op, f: str): str =
    match op {
      | OpCreate(x) => x.fields.getOrElse(f, "")
      | OpSet(s) => s.value
      | _ => ""
    }

  type CascSt = {
    ops: List[Op],
    baseSrc: int -> Src,
    changed: Set[int],
    prev: Hlc,
  }

  pure def cascadeRebase(t: ClientTxn, v: str, c: ClientState): CascSt =
    val blob = t.outcomeBlob
    val failIdx = blobOpIndex(t)
    val h0 = emitCorrectedHlc(c, hlcMax(c.lastEmittedHlc, blob.mergeHlc),
                              blob.mergeHlc.wall)
    val ops1 =
      if (failIdx < 0) t.body.ops
      else t.body.ops.replaceAt(failIdx, rebaseOp(t.body.ops.nth(failIdx), blob, v, h0))
    val st0: CascSt = {
      ops: ops1,
      baseSrc: if (failIdx < 0) t.baseSrc else t.baseSrc.put(failIdx, SRC_RELAY),
      changed: if (failIdx < 0) Set() else Set(failIdx),
      prev: h0,
    }
    range(failIdx + 1, t.body.ops.length()).foldl(st0, (st, i) =>
      val op = st.ops.nth(i)
      val bs = t.baseSrc.getOrElse(i, SRC_RELAY)
      val dep = dependsOnChanged(bs, t.localId, st.changed)
      if (not(dep)) st
      else
        val h = emitCorrectedHlc(c, st.prev, blob.mergeHlc.wall)
        val op1 = opWithHlc(op, h)
        val op3 =
          match op1 {
            | OpSet(s) =>
                if (dependsOnChanged(bs, t.localId, st.changed))
                  val srcOp = st.ops.nth(bs.opIdx)
                  val newBaseVal = createFieldValue(srcOp, s.field)
                  val newBaseH = opHlc(srcOp)
                  val oldBase = match s.base {
                    | BPresent(b) => b.hash
                    | _ => ""
                  }
                  val nv = merge3(oldBase, s.value, newBaseVal)
                  OpSet({ ...s, value: nv, hlc: h,
                           base: BPresent({ hlc: newBaseH,
                                            hash: valHash(newBaseVal) }) })
                else op1
            | _ => op1
          }
        { ops: st.ops.replaceAt(i, op3),
          baseSrc: st.baseSrc,
          changed: st.changed.union(Set(i)),
          prev: h })

  action clientRetryMergeP(cid: str, d: int, v: str, skip: int): bool = {
    val c = clients.get(cid)
    val t = if (d != 0) c.txns.get(d) else noTxn
    val casc = cascadeRebase(t, v, c)
    val body2: Body = { ...t.body,
      ops: casc.ops,
      attemptNo: t.latestEvaluatedAttemptNo + 1 + skip }
    val t2 = { ...t,
      body: body2, attemptNo: body2.attemptNo,
      hashId: internHash(ghost, body2),
      rebaseAttempts: t.rebaseAttempts + 1,
      hasOutcome: false, outcome: OCommitted, outcomeBlob: NO_BLOB,
      baseSrc: casc.baseSrc }
    val rw = rewriteDependents(c.txns.set(d, t2), d,
                               changedOpHlcs(t.body.ops, casc.ops),
                               internGhost(ghost, body2))
    all {
      d != 0, canAuthor(c), not(ctOpen(c)), txIsOpen(t.state), t.classification == "",
      t.hasOutcome, outcomeIsMerge(t.outcome),

      t.rebaseAttempts < CLIENT_RETRY_LIMIT,
      clients' = clients.set(cid, { ...c,
        txns: rw.txns,
        lastEmittedHlc: casc.prev }),
      ghost' = recordEmit(rw.g, casc.prev),
      noRelay, noNet,
    }
  }

  action clientRetryMerge(cid: str): bool = {
    nondet d = oneOf(clients.get(cid).txns.keys().union(Set(0)))
    nondet v = oneOf(VALUES)
    nondet skip = oneOf(Set(0, 1))
    clientRetryMergeP(cid, d, v, skip)
  }

  action clientRestampP(cid: str, d: int): bool = {
    val c = clients.get(cid)
    val t = if (d != 0) c.txns.get(d) else noTxn
    val h = emitCorrectedHlc(c, hlcMax(c.lastEmittedHlc, t.outcomeBlob.mergeHlc),
                             t.outcomeBlob.mergeHlc.wall)
    val ops2 = t.body.ops.foldl(List(), (acc, op) =>
      acc.append(if (opFieldKeys(op).contains(t.outcomeBlob.mergeKey))
                   opWithHlc(op, h) else op))
    val body2: Body = { ...t.body,
      ops: ops2,
      attemptNo: t.latestEvaluatedAttemptNo + 1 }
    val t2 = { ...t,
      body: body2, attemptNo: body2.attemptNo,
      hashId: internHash(ghost, body2),
      rebaseAttempts: t.rebaseAttempts + 1,
      hasOutcome: false, outcome: OCommitted, outcomeBlob: NO_BLOB }
    val rw = rewriteDependents(c.txns.set(d, t2), d,
                               changedOpHlcs(t.body.ops, ops2),
                               internGhost(ghost, body2))
    all {
      d != 0, canAuthor(c), not(ctOpen(c)), txIsOpen(t.state), t.classification == "",
      t.hasOutcome, outcomeIsStampTooLow(t.outcome),
      t.rebaseAttempts < CLIENT_RETRY_LIMIT,
      clients' = clients.set(cid, { ...c,
        txns: rw.txns,
        lastEmittedHlc: h }),
      ghost' = recordEmit(rw.g, h),
      noRelay, noNet,
    }
  }

  action clientRestamp(cid: str): bool = {
    nondet d = oneOf(clients.get(cid).txns.keys().union(Set(0)))
    clientRestampP(cid, d)
  }

  action clientAbortSlotP(cid: str, d: int): bool = {
    val c = clients.get(cid)
    val t = if (d != 0) c.txns.get(d) else noTxn
    val body2: Body = { ...t.body,
      ops: List(), isAbort: true,

      attemptNo: t.latestEvaluatedAttemptNo + 1 }
    all {
      d != 0, c.active, not(ctOpen(c)), txIsOpen(t.state), t.classification == "",

      not(hasPendingDependents(c, d)),

      t.hasOutcome, not(outcomeTerminal(t.outcome)),

      or { t.rebaseAttempts >= CLIENT_RETRY_LIMIT,
           t.skewAttempts >= CLIENT_RETRY_LIMIT },
      clients' = clients.set(cid, { ...c, txns: c.txns.set(d, { ...t,
        body: body2, attemptNo: body2.attemptNo,
        hashId: internHash(ghost, body2),
        hasOutcome: false, outcome: OCommitted, outcomeBlob: NO_BLOB }) }),
      ghost' = internGhost(ghost, body2),
      noRelay, noNet,
    }
  }

  action clientAbortSlot(cid: str): bool = {
    nondet d = oneOf(clients.get(cid).txns.keys().union(Set(0)))
    clientAbortSlotP(cid, d)
  }

  pure def doomedAgainstShadow(c: ClientState, t: ClientTxn): bool =
    range(0, t.body.ops.length()).foldl(false, (acc, i) =>
      acc or match t.body.ops.nth(i) {
        | OpSet(s) =>
            val createdEarlier = t.body.ops.indices().filter(j => j < i).exists(j =>
              match t.body.ops.nth(j) { | OpCreate(x) => x.row == s.row | _ => false })
            and { not(createdEarlier), not(c.shadowRows.has(s.row)) }
        | OpDelete(d) =>
            val createdEarlier = t.body.ops.indices().filter(j => j < i).exists(j =>
              match t.body.ops.nth(j) { | OpCreate(x) => x.row == d.row | _ => false })
            and { not(createdEarlier), not(c.shadowRows.has(d.row)) }
        | OpRestore(r) =>
            val createdEarlier = t.body.ops.indices().filter(j => j < i).exists(j =>
              match t.body.ops.nth(j) { | OpCreate(x) => x.row == r.row | _ => false })
            and { not(createdEarlier), not(c.shadowRows.has(r.row)) }
        | _ => false
      })

  action clientAbortDoomedP(cid: str, d: int): bool = {
    val c = clients.get(cid)
    val t = if (d != 0) c.txns.get(d) else noTxn
    val body2: Body = { ...t.body,
      ops: List(), isAbort: true,
      attemptNo: t.latestEvaluatedAttemptNo + 1 }
    all {
      d != 0, c.active, not(c.paused), not(ctOpen(c)), txIsOpen(t.state),

      not(hasPendingDependents(c, d)),

      t.classification == "PROVEN_UNPROCESSED",

      doomedAgainstShadow(c, t),
      clients' = clients.set(cid, { ...c, txns: c.txns.set(d, { ...t,
        body: body2, attemptNo: body2.attemptNo,
        hashId: internHash(ghost, body2),

        classification: "",
        hasOutcome: false, outcome: OCommitted, outcomeBlob: NO_BLOB }) }),
      ghost' = internGhost(ghost, body2),
      noRelay, noNet,
    }
  }

  action clientAbortDoomed(cid: str): bool = {
    nondet d = oneOf(clients.get(cid).txns.keys().union(Set(0)))
    clientAbortDoomedP(cid, d)
  }

  type RepairAcc = {
    txns: int -> ClientTxn,
    prev: Hlc,
    newHlcs: { dseq: int, opIdx: int } -> Hlc,
    g: Ghost,
    emits: int,
  }

  pure def repairOp(op: Op, h: Hlc, bs: Src,
                    newHlcs: { dseq: int, opIdx: int } -> Hlc): Op =
    val o1 = opWithHlc(op, h)
    if (bs.kind == "PENDING" and newHlcs.has({ dseq: bs.dseq, opIdx: bs.opIdx }))
      match o1 {
        | OpSet(s) =>
            match s.base {
              | BPresent(b) =>
                  opWithBase(o1, BPresent({ ...b,
                    hlc: newHlcs.get({ dseq: bs.dseq, opIdx: bs.opIdx }) }))
              | _ => o1
            }
        | _ => o1
      }
    else o1

  pure def repairTxn(acc: RepairAcc, c: ClientState, d: int,
                     relayTime: int, isSkewed: bool): RepairAcc =
    val t = acc.txns.get(d)

    val inner = t.body.ops.indices().fold(
      { ops: t.body.ops, prev: acc.prev, newHlcs: acc.newHlcs, n: 0 },
      (st, i) =>
        val h = emitCorrectedHlc(c, st.prev, relayTime)
        val bs = t.baseSrc.getOrElse(i, SRC_RELAY)
        { ops: st.ops.replaceAt(i, repairOp(st.ops.nth(i), h, bs, st.newHlcs)),
          prev: h,
          newHlcs: st.newHlcs.put({ dseq: d, opIdx: i }, h),
          n: st.n + 1 })

    val body2: Body = { ...t.body, ops: inner.ops,
      attemptNo: if (isSkewed) t.latestEvaluatedAttemptNo + 1
                 else t.attemptNo + 1 }
    {
      txns: acc.txns.set(d, { ...t,
        body: body2, attemptNo: body2.attemptNo,
        hashId: internHash(acc.g, body2),
        hasOutcome: false, outcome: OCommitted, outcomeBlob: NO_BLOB,

        skewAttempts: if (isSkewed) t.skewAttempts + 1 else t.skewAttempts }),
      prev: inner.prev,
      newHlcs: inner.newHlcs,
      g: internGhost(acc.g, body2),
      emits: acc.emits + inner.n,
    }

  action clientSkewRepair(cid: str): bool = {
    val c = clients.get(cid)
    val n = earliestOpen(c)
    val tn = if (n != 0) c.txns.get(n) else noTxn
    val w = if (relay.writers.has(c.writerId)) relay.writers.get(c.writerId)
            else newWriter("", -1)
    val fnew = w.fence + 1
    val relayTime = tn.outcomeBlob.relayTime

    val suffix = range(n, c.nextLocalTxnId).select(d =>
      c.txns.has(d) and txIsOpen(c.txns.get(d).state))
    val acc0: RepairAcc = { txns: c.txns, prev: c.observedFloorHlc,
                            newHlcs: Map(), g: ghost, emits: 0 }
    val res = suffix.foldl(acc0, (acc, d) => repairTxn(acc, c, d, relayTime, d == n))
    all {

      n != 0, c.active, c.paused, c.authorPaused, not(ctOpen(c)),
      relay.writers.has(c.writerId), not(w.retired), w.epoch == relay.epoch,
      tn.hasOutcome, outcomeIsSkew(tn.outcome),

      tn.skewAttempts < CLIENT_RETRY_LIMIT,

      c.observedFloorHlc.wall <= relayTime + SKEW,
      relay' = { ...relay,
        writers: relay.writers.set(c.writerId, { ...w, fence: fnew }) },
      clients' = clients.set(cid, { ...c,
        fence: fnew,
        txns: res.txns,

        lastEmittedHlc: res.prev,

        blockedClock: false, authorPaused: false }),
      ghost' = { ...bumpFence(res.g, relay, c.writerId, fnew),
                 emitCount: res.g.emitCount + res.emits,
                 emitted: res.newHlcs.keys().fold(res.g.emitted, (s, k) =>
                   val h = res.newHlcs.get(k)
                   s.union(Set({ wr: h.wr, wall: h.wall, ctr: h.ctr }))),

                 proofs: suffix.foldl(res.g.proofs, (acc, d) =>
                   acc.union(Set(
                     { wid: c.writerId, dseq: d, hash: c.txns.get(d).hashId,
                       fence: fnew, epoch: relay.epoch }))),
                 thm: { ...res.g.thm,

                   skewSuffixDisordered: res.g.thm.skewSuffixDisordered or
                     suffix.indices().exists(i =>
                       i > 0 and
                       val dPrev = suffix.nth(i - 1)
                       val dCur = suffix.nth(i)
                       val tPrev = res.txns.get(dPrev)
                       val tCur = res.txns.get(dCur)
                       and { tPrev.body.ops.length() > 0, tCur.body.ops.length() > 0,
                             not(hlcLt(opHlc(tPrev.body.ops.nth(tPrev.body.ops.length() - 1)),
                                       opHlc(tCur.body.ops.nth(0)))) }),

                   skewKeptAttemptIdentity: res.g.thm.skewKeptAttemptIdentity or
                     suffix.indices().exists(i =>
                       val d = suffix.nth(i)
                       val was = c.txns.get(d)
                       val now = res.txns.get(d)
                       or { now.attemptNo <= was.attemptNo,
                            now.hashId == was.hashId }) } },
      noNet,
    }
  }

  action clientBlockClock(cid: str): bool = {
    val c = clients.get(cid)
    val n = earliestOpen(c)
    val tn = if (n != 0) c.txns.get(n) else noTxn
    all {
      n != 0, c.active, tn.hasOutcome, outcomeIsSkew(tn.outcome),
      c.observedFloorHlc.wall > tn.outcomeBlob.relayTime + SKEW,

      clients' = clients.set(cid, { ...c, blockedClock: true, authorPaused: true }),
      noRelay, noNet, noGhost,
    }
  }

  pure val NO_PULL: PullReq = {
    sessionId: -1, requestId: -1, from: "", epoch: -1, schemaGen: -1,
    fromSeq: -1 }

  pure val NO_PULL_RESP: PullResp = {
    sessionId: -1, requestId: -1, to: "", ok: false, err: "", epoch: -1,
    schemaGen: -1, fromSeq: -1, throughSeq: -1, floor: -1,
    fields: Map(), rows: Map() }

  action clientPull(cid: str): bool = {
    val c = clients.get(cid)
    all {
      c.active, c.sessionId != 0,
      net' = { ...net, pulls: net.pulls.union(Set({
        sessionId: c.sessionId, requestId: ghost.nextRequest, from: cid,
        epoch: c.shadowEpoch, schemaGen: c.schemaGen,
        fromSeq: c.lastServerSeq })) },
      clients' = clients.set(cid, { ...c, activePull: ghost.nextRequest }),
      ghost' = { ...ghost, nextRequest: ghost.nextRequest + 1 },
      noRelay,
    }
  }

  pure def pullWouldSettleWork(c: ClientState): bool =
    c.txns.keys().exists(d =>
      val t = c.txns.get(d)
      or { txIsTerminal(t.state),
           and { t.hasOutcome, not(outcomeTerminal(t.outcome)) } })

  pure def pullDue(c: ClientState, safeTime: int): bool =
    or {
      pullWouldSettleWork(c),
      c.lastServerSeq < c.knownServerSeq,
      safeTime - c.lastPullSafeTime >= TOMB_TTL,
    }

  action clientPullGated(cid: str): bool = {
    val c = clients.get(cid)
    all {
      c.active, c.sessionId != 0, c.activePull == 0, pullDue(c, relay.safeTime),
      net' = { ...net, pulls: net.pulls.union(Set({
        sessionId: c.sessionId, requestId: ghost.nextRequest, from: cid,
        epoch: c.shadowEpoch, schemaGen: c.schemaGen,
        fromSeq: c.lastServerSeq })) },
      clients' = clients.set(cid, { ...c,
        activePull: ghost.nextRequest, lastPullSafeTime: relay.safeTime }),
      ghost' = { ...ghost, nextRequest: ghost.nextRequest + 1 },
      noRelay,
    }
  }

  action relayHandlePullMsg(q: PullReq): bool = {
    val r = relayPull(relay, q)
    all {
      q != NO_PULL,
      net.pulls.contains(q),
      net' = { ...net, pullResps: net.pullResps.union(Set(r)) },

      ghost' = { ...ghost, thm: { ...ghost.thm,
        pullWithheldEligible: ghost.thm.pullWithheldEligible
          or and { r.ok, not(pullCarriesEligible(relay, q, r)) } } },
      noRelay, noClients,
    }
  }

  action relayHandlePull: bool = {
    nondet q = oneOf(net.pulls.union(Set(NO_PULL)))
    relayHandlePullMsg(q)
  }

  action relayHandlePullReq(rid: int): bool =
    relayHandlePullMsg(
      net.pulls.filter(m => m.requestId == rid).fold(NO_PULL, (_a, x) => x))

  action clientApplyPullMsg(cid: str, r: PullResp): bool = {
    val c = clients.get(cid)
    val c2 = finalizeTerminals(applyPullShadow(c, r))
    all {
      r != NO_PULL_RESP, r.ok, not(ctOpen(c)),
      r.to == cid,
      r.sessionId == c.sessionId,
      r.requestId == c.activePull,
      r.epoch == c.shadowEpoch,
      r.schemaGen == c.schemaGen,
      r.fromSeq == c.lastServerSeq,

      clients' = clients.set(cid, c2),

      ghost' = { ...ghost, thm: { ...ghost.thm,
        restoreLostToFloor: ghost.thm.restoreLostToFloor
          or r.rows.keys().exists(k =>
               rowIsLive(r.rows.get(k))
                 and not(c2.shadowRows.keys().contains(k))),

        tieDisagreement: ghost.thm.tieDisagreement
          or not(pullAgreesOnTies(c, r)) } },
      noRelay, noNet,
    }
  }

  action clientApplyPull(cid: str): bool = {
    nondet r = oneOf(net.pullResps.union(Set(NO_PULL_RESP)))
    clientApplyPullMsg(cid, r)
  }

  action clientAdmitPullErrorMsg(cid: str, r: PullResp): bool = {
    val c = clients.get(cid)
    // §5.6: a pull refused epoch_mismatch or the model's schema-generation
    // analogue ("schema_mismatch") is one of the three replacements admitted
    // through `clientHandshakeP`'s guard.
    val needsHandshake = or { r.err == "epoch_mismatch", r.err == "schema_mismatch" }
    all {
      r != NO_PULL_RESP, not(r.ok),
      r.to == cid, r.sessionId == c.sessionId, r.requestId == c.activePull,
      clients' = clients.set(cid, { ...c,
        activePull: 0,
        sessionId: if (needsHandshake) 0 else c.sessionId,
        mustResync: c.mustResync or r.err == "cursor_below_tombstone_floor" }),
      noRelay, noNet, noGhost,
    }
  }

  action clientAdmitPullError(cid: str): bool = {
    nondet r = oneOf(net.pullResps.union(Set(NO_PULL_RESP)))
    clientAdmitPullErrorMsg(cid, r)
  }

  action clientAdmitPullErrorReq(cid: str, rid: int): bool =
    clientAdmitPullErrorMsg(cid,
      net.pullResps.filter(m => m.requestId == rid)
                   .fold(NO_PULL_RESP, (_a, x) => x))

  action clientApplyPullReq(cid: str, rid: int): bool =
    clientApplyPullMsg(cid,
      net.pullResps.filter(m => m.requestId == rid)
                   .fold(NO_PULL_RESP, (_a, x) => x))

  pure val NO_SNAP: SnapReq = {
    sessionId: -1, requestId: -1, from: "",
    targetEpoch: -1, targetGen: -1 }

  pure val NO_SNAP_RESP: SnapResp = {
    sessionId: -1, requestId: -1, to: "", epoch: -1,
    schemaGen: -1, schemaHash: -1, throughSeq: -1, floor: -1,
    fields: Map(), rows: Map() }

  action clientSnapshot(cid: str): bool = {
    val c = clients.get(cid)
    all {
      c.active, c.sessionId != 0,
      net' = { ...net, snaps: net.snaps.union(Set({
        sessionId: c.sessionId, requestId: ghost.nextRequest,
        from: cid,
        targetEpoch: relay.epoch, targetGen: relay.schemaGen })) },
      clients' = clients.set(cid, { ...c,
        activeSnap: ghost.nextRequest,

        snapTargetEpoch: relay.epoch, snapTargetGen: relay.schemaGen }),
      ghost' = { ...ghost, nextRequest: ghost.nextRequest + 1 },
      noRelay,
    }
  }

  // §5.1: one snapshot carrier per client, matching `free("snapshot")`
  // (core/client/sync.ts:546).
  action clientSnapshotGated(cid: str): bool = {
    val c = clients.get(cid)
    all {
      c.active, c.sessionId != 0, c.activeSnap == 0,
      net' = { ...net, snaps: net.snaps.union(Set({
        sessionId: c.sessionId, requestId: ghost.nextRequest,
        from: cid,
        targetEpoch: relay.epoch, targetGen: relay.schemaGen })) },
      clients' = clients.set(cid, { ...c,
        activeSnap: ghost.nextRequest,

        snapTargetEpoch: relay.epoch, snapTargetGen: relay.schemaGen }),
      ghost' = { ...ghost, nextRequest: ghost.nextRequest + 1 },
      noRelay,
    }
  }

  action relayHandleSnapMsg(q: SnapReq): bool = all {
    q != NO_SNAP,
    net.snaps.contains(q),
    net' = { ...net, snapResps: net.snapResps.union(Set(relaySnapshot(relay, q))) },
    noRelay, noClients, noGhost,
  }

  action relayHandleSnap: bool = {
    nondet q = oneOf(net.snaps.union(Set(NO_SNAP)))
    relayHandleSnapMsg(q)
  }

  action relayHandleSnapReq(rid: int): bool =
    relayHandleSnapMsg(
      net.snaps.filter(m => m.requestId == rid).fold(NO_SNAP, (_a, x) => x))

  pure def reclassifyForEpoch(rl: RelayState, c: ClientState): ClientState =
    revertUnownedOverlay({ ...c, txns: c.txns.keys().fold(c.txns, (acc, d) =>
        val t = acc.get(d)
        if (txSettled(t) or txIsHeld(t.state)) acc
        else acc.set(d, applyClassification(t, classify(rl, t), rl.epoch))) })

  action clientApplySnapMsg(cid: str, r: SnapResp): bool = {
    val c = clients.get(cid)
    val newEpoch = r.epoch != c.shadowEpoch

    val c1 = applySnapshotShadow(c, r)

    val c2 = if (newEpoch)
               inboxHeld(reclassifyForEpoch(relay, { ...c1, active: false }))
             else finalizeTerminals(c1)
    all {
      r != NO_SNAP_RESP, not(ctOpen(c)),

      r.to == cid, r.sessionId == c.sessionId,
      r.requestId == c.activeSnap,
      r.epoch == c.snapTargetEpoch, r.schemaGen == c.snapTargetGen,
      clients' = clients.set(cid, c2),

      ghost' = { ...ghost,

        snapAdmitted: ghost.snapAdmitted.set(cid,
          { epoch: r.epoch, seq: r.throughSeq, floor: r.floor,
            rows: r.rows.keys(), fields: r.fields.keys() }),
        thm: { ...ghost.thm,
        pendingCreateDestroyed: ghost.thm.pendingCreateDestroyed
          or and { not(newEpoch),
                   c.txns.keys().exists(d =>
                     val t = c.txns.get(d)
                     and { txIsHeld(t.state),
                           t.drafts.indices().exists(i =>
                             t.drafts.nth(i).kind == "create"),
                           or { not(c2.txns.keys().contains(d)),
                                not(txIsHeld(c2.txns.get(d).state)) } }) } } },
      noRelay, noNet,
    }
  }

  action clientApplySnap(cid: str): bool = {
    nondet r = oneOf(net.snapResps.union(Set(NO_SNAP_RESP)))
    clientApplySnapMsg(cid, r)
  }

  action clientApplySnapReq(cid: str, rid: int): bool =
    clientApplySnapMsg(cid,
      net.snapResps.filter(m => m.requestId == rid)
                   .fold(NO_SNAP_RESP, (_a, x) => x))

  action clientAckWriter(cid: str, wid: int): bool = {
    val c = clients.get(cid)
    val ack = ackCandidateFor(c, wid)
    val w = if (relay.writers.has(wid)) relay.writers.get(wid) else newWriter("", -1)
    all {
      c.active, wid != 0, relay.writers.has(wid),

      c.fence > 0, w.epoch == relay.epoch,

      relay.writers.has(c.writerId),
      relay.writers.get(c.writerId).fence == c.fence,
      ack > w.ackSeq,
      ack <= w.processedSeq,

      relay' = applyAckWatermark(relay, wid, ack),
      clients' = clients.set(cid, { ...c, ackSeq: c.ackSeq.put(wid, ack) }),
      noNet, noGhost,
    }
  }

  action clientAck(cid: str): bool =
    clientAckWriter(cid, clients.get(cid).writerId)

  action clientAckAny(cid: str): bool = {
    nondet wid = oneOf(relay.writers.keys().union(Set(0)))
    clientAckWriter(cid, wid)
  }

  action clientFencedStatusScan(cid: str): bool = {
    val c = clients.get(cid)
    val w = if (relay.writers.has(c.writerId)) relay.writers.get(c.writerId)
            else newWriter("", -1)
    val fnew = w.fence + 1
    val open = c.txns.keys().filter(d =>
      not(txSettled(c.txns.get(d))) and not(txIsHeld(c.txns.get(d).state))
      and c.txns.get(d).classification == "")
    // §5.6: this is one of the three replacements admitted through
    // `clientHandshakeP`'s guard.
    val c2 = revertUnownedOverlay({ ...c, fence: fnew, sessionId: 0,
               txns: open.fold(c.txns, (acc, d) =>
                 acc.set(d, applyClassification(acc.get(d), classify(relay, acc.get(d)), relay.epoch))) })
    all {
      c.active, c.writerId != 0, relay.writers.has(c.writerId),
      c.paused, not(ctOpen(c)),

      not(w.retired), w.epoch == relay.epoch,
      relay' = { ...relay,
        writers: relay.writers.set(c.writerId, { ...w, fence: fnew }) },
      clients' = clients.set(cid, c2),
      ghost' = { ...bumpFence(ghost, relay, c.writerId, fnew),
                 proofs: ghost.proofs.union(
                   open.filter(d => classify(relay, c.txns.get(d)) == "PROVEN_UNPROCESSED")
                       .map(d => { wid: c.writerId, dseq: d,
                                   hash: c.txns.get(d).hashId,
                                   fence: fnew, epoch: relay.epoch })) },
      noNet,
    }
  }

  action clientRetireWriter(cid: str): bool = {
    val c = clients.get(cid)
    val w = if (relay.writers.has(c.writerId)) relay.writers.get(c.writerId)
            else newWriter("", -1)
    all {
      c.active, c.writerId != 0, relay.writers.has(c.writerId),

      w.fence == c.fence,
      w.epoch == relay.epoch,
      not(w.retired),
      relay' = { ...relay,
        writers: relay.writers.set(c.writerId, { ...w, retired: true }) },
      // §5.6: writer retirement is one of the three replacements admitted
      // through `clientHandshakeP`'s guard.
      clients' = clients.set(cid, { ...c, active: false, sessionId: 0 }),
      noNet, noGhost,
    }
  }

  action clientNewWriter(cid: str): bool = {
    val c = clients.get(cid)
    val oldW = if (relay.writers.has(c.writerId)) relay.writers.get(c.writerId)
               else newWriter("", -1)
    val wid = ghost.nextWriter

    val nextWriterEpoch = if (c.writerId == 0) c.writerEpoch else relay.epoch
    all {
      not(c.active),
      or { oldW.retired, oldW.epoch != relay.epoch, c.writerId == 0 },
      relay' = { ...relay,
        writers: relay.writers.put(wid, newWriter(c.installation, relay.epoch)) },
      // §2.1 genesis.
      clients' = clients.set(cid, { ...c,
        active: true, writerId: wid, fence: 0, paused: false, authorPaused: false,
        writerEpoch: nextWriterEpoch, sessionId: 0,

        nextWriterSeq: 1, nextRowSeq: 1,

        lastEmittedHlc: NO_HLC,
        shadowEpoch: relay.epoch,

        blockedClock: false }),
      ghost' = { ...ghost, nextWriter: ghost.nextWriter + 1 },
      noNet,
    }
  }

  pure def dropPendingSrc(src: int -> Src): int -> Src =
    src.keys().mapBy(i =>
      if (src.get(i).kind == "PENDING") SRC_RELAY else src.get(i))

  pure def inboxRecord(t: ClientTxn): ClientTxn =
    { ...t, state: TxQuarantined("inbox"), baseSrc: dropPendingSrc(t.baseSrc) }

  pure def inboxHeld(c: ClientState): ClientState =
    revertUnownedOverlay({ ...c, txns: c.txns.keys().fold(c.txns, (acc, d) =>
      val t = acc.get(d)
      if (txIsHeld(t.state))
        acc.set(d, { ...t, state: TxQuarantined("inbox"),
                         drafts: List(), deferredMat: false })
      else acc) })

  pure def txnCreatedRows(t: ClientTxn): Set[RowRef] =
    t.body.ops.foldl(Set(), (acc, op) =>
      match op { | OpCreate(x) => acc.union(Set(x.row)) | _ => acc })

  pure def recoverSafe(t: ClientTxn, c: ClientState): bool =
    val created = txnCreatedRows(t)
    t.body.ops.foldl(true, (acc, op) =>
      acc and match op {
        | OpCreate(_x) => true
        | _ => created.contains(opRow(op)) or c.shadowRows.has(opRow(op))
      })

  type RecoverAcc = {
    ops: List[Op],
    prev: Hlc,
    nextRow: int,
    rowMap: RowRef -> RowRef,
    emits: List[Hlc],
  }

  pure def recoverOps(c: ClientState, ops: List[Op], wall: int): RecoverAcc =
    range(0, ops.length()).foldl(
      { ops: ops, prev: c.lastEmittedHlc, nextRow: c.nextRowSeq,
        rowMap: Map(), emits: List() },
      (st, i) =>
        val h = emitHlc({ ...c, lastEmittedHlc: st.prev }, wall)
        val op = ops.nth(i)
        val isCreate = match op { | OpCreate(_x) => true | _ => false }
        val newRow: RowRef =
          if (isCreate) { table: opRow(op).table, creator: c.writerId,
                          cseq: st.nextRow }
          else NO_ROW
        val mapped = st.rowMap.getOrElse(opRow(op), opRow(op))
        val op2 = match op {
          | OpCreate(x) => OpCreate({ ...x, row: newRow, hlc: h })
          | OpSet(s) =>
              OpSet({ ...s, row: mapped, hlc: h, base: BLww })
          | OpDelete(_d) => OpDelete({ row: mapped, hlc: h })
          | OpRestore(_r) => OpRestore({ row: mapped, hlc: h })
        }
        { ops: st.ops.replaceAt(i, op2),
          prev: h,
          nextRow: if (isCreate) st.nextRow + 1 else st.nextRow,
          rowMap: if (isCreate) st.rowMap.put(opRow(op), newRow) else st.rowMap,
          emits: st.emits.append(h) })

  pure def recoverableSet(c: ClientState): List[int] =
    range(1, c.nextLocalTxnId).select(k =>
      and { c.txns.keys().contains(k),
            txIsOpen(c.txns.get(k).state),
            c.txns.get(k).body.writerId != c.writerId,
            or { c.txns.get(k).classification == "PROVEN_UNPROCESSED",
                 c.txns.get(k).classification == "PROVEN_FOREIGN" } })

  action clientInboxUnresolvedP(cid: str, d: int): bool = {
    val c = clients.get(cid)
    val t = if (d != 0) c.txns.get(d) else noTxn
    all {
      d != 0, not(ctOpen(c)),
      txIsOpen(t.state),
      or { t.classification == "PROVEN_UNPROCESSED",
           t.classification == "PROVEN_FOREIGN" },
      not(and { t.hasOutcome, outcomeCommitted(t.outcome) }),
      clients' = clients.set(cid, revertUnownedOverlay({ ...c,
        txns: c.txns.set(d, inboxRecord(t)) })),
      noRelay, noNet, noGhost,
    }
  }

  action clientInboxUnresolved(cid: str): bool = {
    nondet d = oneOf(clients.get(cid).txns.keys().union(Set(0)))
    clientInboxUnresolvedP(cid, d)
  }

  pure def hasUsableCommitted(rl: RelayState, t: ClientTxn, g: Ghost): bool =
    g.evaluated.exists(e =>
      and { e.epoch == rl.epoch, e.committed,
            e.wid == t.body.writerId, e.dseq == t.dseq,
            e.hash == t.hashId })

  action clientRecoverAmbiguousP(cid: str, d: int, wall: int): bool = {
    val c = clients.get(cid)
    val t = if (d != 0) c.txns.get(d) else noTxn
    val rec = recoverOps(c, t.body.ops, wall)
    val body2 = mkBody(c, ghost.nextTxn, rec.ops,
                       c.writerEpoch, c.schemaGen)
    all {
      d != 0, c.active, c.writerId != 0, canAuthor(c), not(ctOpen(c)),
      txIsQuarantined(t.state),
      recoverSafe(t, c),
      not(hasUsableCommitted(relay, t, ghost)),
      clients' = clients.set(cid, { ...c,
        txns: c.txns
          .set(d, { ...t, state: TxFinalized, explicitlyRecovered: true })
          .put(c.nextLocalTxnId,
               mkTxnAt(c.nextLocalTxnId, c.nextLogicalId,
                       body2, internHash(ghost, body2),
                       body2.ops.indices().mapBy(_i => SRC_RELAY))),
        nextLocalTxnId: c.nextLocalTxnId + 1,
        nextLogicalId: c.nextLogicalId + 1,
        nextWriterSeq: c.nextWriterSeq + 1,
        nextRowSeq: rec.nextRow,
        lastEmittedHlc: rec.prev }),
      ghost' = { ...recordEmits(internGhost(ghost, body2), rec.emits),
                 nextTxn: ghost.nextTxn + 1 },
      noRelay, noNet,
    }
  }

  action clientRecoverAmbiguous(cid: str): bool = {
    nondet d = oneOf(clients.get(cid).txns.keys().union(Set(0)))
    nondet wall = oneOf(WALLS)
    clientRecoverAmbiguousP(cid, d, wall)
  }

  action clientInboxRecoverableSetP(cid: str): bool = {
    val c = clients.get(cid)
    val ks = recoverableSet(c)
    val txns2 = ks.foldl(c.txns, (acc, k) => acc.set(k, inboxRecord(acc.get(k))))
    all {
      not(ctOpen(c)),
      ks.length() > 0,
      clients' = clients.set(cid, revertUnownedOverlay({ ...c, txns: txns2 })),
      noRelay, noNet, noGhost,
    }
  }

  action clientInboxRecoverableSet(cid: str): bool =
    clientInboxRecoverableSetP(cid)

  action clientQuarantineUnsafe(cid: str): bool = {
    val c = clients.get(cid)
    nondet d = oneOf(c.txns.keys().union(Set(0)))
    val t = if (d != 0) c.txns.get(d) else noTxn
    all {
      d != 0, t.classification != "", not(txSettled(t)),
      not(txIsHeld(t.state)), not(ctOpen(c)),
      not(recoverSafe(t, c)),

      not(and { t.hasOutcome, outcomeCommitted(t.outcome) }),
      clients' = clients.set(cid, revertUnownedOverlay({ ...c,
        txns: c.txns.set(d, { ...t, state: TxQuarantined("lineage_uncertain") }) })),
      noRelay, noNet, noGhost,
    }
  }

  action clientGcTxnP(cid: str, k: int): bool = {
    val c = clients.get(cid)
    all {
      c.txns.keys().contains(k),
      not(ctOpen(c)),
      txSettled(c.txns.get(k)),
      not(pendingTargets(c).contains(k)),
      clients' = clients.set(cid, { ...c, txns: c.txns.mapRemove(k) }),
      noRelay, noNet, noGhost,
    }
  }

  action clientGcTxn(cid: str): bool = {
    nondet k = oneOf(clients.get(cid).txns.keys().union(Set(0)))
    all { k != 0, clientGcTxnP(cid, k) }
  }

  action clientTakeBackup(cid: str): bool = all {
    ghost' = { ...ghost,
      clientBackups: ghost.clientBackups.set(cid, clients.get(cid)),
      hasClientBackup: ghost.hasClientBackup.union(Set(cid)) },
    noRelay, noClients, noNet,
  }

  // §2.5: "does not survive restart or rollback."
  action clientRollback(cid: str): bool = all {
    ghost.hasClientBackup.contains(cid),
    clients' = clients.set(cid, { ...inboxHeld(ghost.clientBackups.get(cid)), sessionId: 0 }),
    noRelay, noNet, noGhost,
  }

  // §2.5, §3.17.
  action clientClone(src: str, dst: str): bool = {
    val c = clients.get(src)
    all {
      src != dst, c.active, not(clients.get(dst).active),
      clients' = clients.set(dst, { ...inboxHeld({ ...c, installation: dst }), sessionId: 0 }),
      noRelay, noNet, noGhost,
    }
  }

  // §2.5: `session_id` is ephemeral transport metadata.
  action clientRestart(cid: str): bool = {
    val c = clients.get(cid)
    all {
      c.active,
      clients' = clients.set(cid, { ...c, sessionId: 0, activePull: 0, activePush: 0, activeSnap: 0 }),
      noRelay, noNet, noGhost,
    }
  }

  action relayTick: bool = all {
    relay' = { ...relay, safeTime: relay.safeTime + TOMB_TTL },
    noClients, noNet, noGhost,
  }

  action relayClockAnomaly: bool = all {
    relay' = { ...relay, gcPaused: true }, noClients, noNet, noGhost,
  }

  action relayClockRecover: bool = all {
    relay.gcPaused, relay' = { ...relay, gcPaused: false },
    noClients, noNet, noGhost,
  }

  action relayGcStep: bool = {
    val post = relayGc(relay, TOMB_TTL)

    val g1 = noteNotifyViolations(ghost, relay, post)
    all {
      not(relay.gcPaused),
      gcCutoff(relay, TOMB_TTL) > relay.tombFloor,
      relay' = post,

      ghost' = { ...g1, purged: ghost.purged.union(gcDoomed(relay, TOMB_TTL)),
        thm: { ...g1.thm,
          seqSpread: ghost.thm.seqSpread or not(oneSeqPerTransaction(relay, post)) } },
      noClients, noNet,
    }
  }

  action relayNotify: bool = all {
    relay.notifyPending,
    relay' = { ...relay, notifyPending: false },
    noClients, noNet, noGhost,
  }

  pure def noteSchema(g: Ghost, rl: RelayState, ver: int, hash: int,
                      gen: int): Ghost =
    { ...g,
      schemaHistory: g.schemaHistory.union(
        Set({ epoch: rl.epoch, version: ver, hash: hash })),
      schemaGenHigh:
        if (g.schemaGenHigh.epoch != rl.epoch) { epoch: rl.epoch, gen: gen }
        else { epoch: rl.epoch, gen: max(g.schemaGenHigh.gen, gen) } }

  action clientSchemaHandshakeP(cid: str, ver: int, hash: int): bool = {
    val c = clients.get(cid)
    val v = schemaHandshake(relay, ver, hash)
    val newGen = if (v.bumpGen) relay.schemaGen + 1 else relay.schemaGen
    val rl1 = if (v.adopt)
                { ...relay, schemaVersion: ver, schemaHash: hash, schemaGen: newGen }
              else relay

    val rl2 = if (v.register)
                { ...rl1, schemaRegistry:
                    rl1.schemaRegistry.put(ver, { hash: hash, firstGen: newGen }) }
              else rl1
    all {
      c.active,
      ver > 0,
      relay' = rl2,
      clients' = clients.set(cid,
        if (v.ok)

          { ...c, schemaVersion: rl2.schemaVersion, schemaHash: rl2.schemaHash,
                  schemaGen: rl2.schemaGen, lastSchemaErr: "" }
        else

          { ...c, schemaVersion: ver, schemaHash: hash, lastSchemaErr: v.err }),
      ghost' = if (v.ok) noteSchema(ghost, rl2, rl2.schemaVersion, rl2.schemaHash,
                                    rl2.schemaGen)
               else ghost,
      noNet,
    }
  }

  action clientSchemaHandshake(cid: str): bool = {
    nondet ver = oneOf(SCHEMA_VERSIONS)
    nondet hash = oneOf(SCHEMA_HASHES)
    clientSchemaHandshakeP(cid, ver, hash)
  }

  def schemaRollbackAdmissible(ver: int, hash: int): bool =
    and { relay.schemaRegistry.keys().contains(ver),
          relay.schemaRegistry.get(ver).hash == hash }

  action relaySchemaRollbackP(ver: int, hash: int): bool = all {
    schemaRollbackAdmissible(ver, hash),
    or { ver != relay.schemaVersion, not(relay.schemaPinned) },
    relay' = { ...relay, schemaVersion: ver, schemaHash: hash,
               schemaGen: relay.schemaGen + 1,
               schemaPinned: true, pinnedVersion: ver },
    ghost' = noteSchema(ghost, relay, ver, hash, relay.schemaGen + 1),
    noClients, noNet,
  }

  action relaySchemaRollback: bool = {
    nondet ver = oneOf(relay.schemaRegistry.keys().union(Set(0)))
    all { ver != 0,
          relaySchemaRollbackP(ver, relay.schemaRegistry.get(ver).hash) }
  }

  action relaySchemaUnpin: bool = all {
    relay.schemaPinned,
    relay' = { ...relay, schemaPinned: false },
    noClients, noNet, noGhost,
  }

  action relayTakeBackup: bool = all {
    ghost' = { ...ghost, relayBackup: relay, hasRelayBackup: true },
    noRelay, noClients, noNet,
  }

  action relayRestoreBackup: bool = all {
    ghost.hasRelayBackup,
    ghost.relayBackup.epoch == relay.epoch,

    relay' = { ...ghost.relayBackup, epoch: relay.epoch + 1 },

    ghost' = { ...ghost, hasRelayBackup: false,
               relayHlcHigh: { epoch: relay.epoch + 1,
                               hlc: relayTopHlc(ghost.relayBackup) },
               schemaHistory: ghost.schemaHistory.union(
                 ghost.relayBackup.schemaRegistry.keys().map(v =>
                   { epoch: relay.epoch + 1, version: v,
                     hash: ghost.relayBackup.schemaRegistry.get(v).hash })),
               schemaGenHigh: { epoch: relay.epoch + 1,
                                gen: ghost.relayBackup.schemaGen } },
    noClients, noNet,
  }

  action tsRelayForceField(k: FieldKey, v: str, wall: int): bool = all {
    relay.rows.has(k.row),
    rowIsLive(relay.rows.get(k.row)),
    not(relay.fields.has(k)) or hlcLt(relay.fields.get(k).hlc, { wall: wall, ctr: 0, wr: 99 }),
    relay' = { ...relay,
      serverSeq: relay.serverSeq + 1,

      notifyPending: true,
      fields: relay.fields.put(k, { hlc: { wall: wall, ctr: 0, wr: 99 },
                                    value: v, sseq: relay.serverSeq + 1 }) },
    ghost' = bumpFieldHigh(ghost, { ...relay,
      serverSeq: relay.serverSeq + 1,
      fields: relay.fields.put(k, { hlc: { wall: wall, ctr: 0, wr: 99 },
                                    value: v, sseq: relay.serverSeq + 1 }) }),
    noClients, noNet,
  }

  action tsRelayForceDelete(rw: RowRef, wall: int): bool = {
    val h: Hlc = { wall: wall, ctr: 0, wr: 99 }
    val s = relay.serverSeq + 1
    val r = relay.rows.get(rw)

    val post = { ...relay, serverSeq: s, notifyPending: true,
      rows: relay.rows.set(rw,
        if (rowIsLive(r))

          { ...r, live: false, registerHlc: h,
                  tombSeq: s, tombAtMs: relay.safeTime, sseq: s }
        else

          { ...r, live: false, registerHlc: h, sseq: s }) }
    all {
      relay.rows.has(rw), hlcGt(h, r.registerHlc),
      relay' = post,
      ghost' = noteTombGeneration(ghost, relay, post),
      noClients, noNet,
    }
  }

  action tsRelayForcePurge(rw: RowRef): bool = {
    val doomed = Set(rw)
    val post = { ...relay,
      rows: relay.rows.mapRemoveAll(doomed),
      fields: relay.fields.mapRemoveAll(
        relay.fields.keys().filter(k => doomed.contains(k.row))),
      serverSeq: relay.serverSeq + 1,
      tombFloor: relay.serverSeq + 1,
      notifyPending: true }
    val g1 = noteNotifyViolations(ghost, relay, post)
    all {
      relay.rows.keys().contains(rw),
      relay' = post,
      ghost' = { ...g1, purged: ghost.purged.union(doomed) },
      noClients, noNet,
    }
  }

  action tsClientSetWithBase(cid: str, row: RowRef, f: str, v: str,
                             wall: int, b: Base): bool = {
    val c = clients.get(cid)
    val h = emitHlc(c, wall)
    val op = OpSet({ row: row, field: f, value: v, hlc: h,
                     base: b })
    val body = mkBody(c, ghost.nextTxn, List(op), c.writerEpoch, c.schemaGen)
    all {
      canAuthor(c), c.shadowRows.has(row),
      clients' = clients.set(cid, { ...c,
        txns: c.txns.put(c.nextLocalTxnId,
          mkTxnFor(c, body, internHash(ghost, body),
                Map(0 -> SRC_RELAY))),
        nextLocalTxnId: c.nextLocalTxnId + 1, nextLogicalId: c.nextLogicalId + 1,
        nextWriterSeq: c.nextWriterSeq + 1,
        lastEmittedHlc: h }),
      ghost' = { ...recordEmit(internGhost(ghost, body), h),
                 nextTxn: ghost.nextTxn + 1 },
      noRelay, noNet,
    }
  }

  action tsClientForgeBranch(cid: str, d: int, attemptNo: int): bool = {
    val c = clients.get(cid)
    val t = if (c.txns.has(d)) c.txns.get(d)
            else noTxn
    val body2: Body = { ...t.body, attemptNo: attemptNo }
    all {
      c.active, c.txns.has(d), txIsOpen(t.state),
      clients' = clients.set(cid, { ...c, txns: c.txns.set(d, { ...t,
        body: body2, attemptNo: attemptNo,
        hashId: internHash(ghost, body2) }) }),
      ghost' = internGhost(ghost, body2),
      noRelay, noNet,
    }
  }

  action tsForgeAny(cid: str): bool = {
    val c = clients.get(cid)
    nondet d = oneOf(c.txns.keys().union(Set(0)))
    val t = if (c.txns.has(d)) c.txns.get(d) else noTxn
    any {

      all { d != 0, t.latestEvaluatedAttemptNo >= 0,
            tsClientForgeAttempt(cid, d, t.latestEvaluatedAttemptNo + 1) },

      all { d != 0, t.latestEvaluatedAttemptNo >= 0,
            tsClientForgeBranch(cid, d, t.latestEvaluatedAttemptNo + 2) },
    }
  }

  action tsRelayClearSchema: bool = all {
    relay' = { ...relay, schemaVersion: 0, schemaHash: 0 },
    noClients, noNet, noGhost,
  }

  action tsClientRetryIgnoringPolicy(cid: str, d: int, v: str): bool = {
    val c = clients.get(cid)
    val t = if (c.txns.has(d)) c.txns.get(d)
            else noTxn
    val h = emitCorrectedHlc(c, hlcMax(c.lastEmittedHlc, t.outcomeBlob.mergeHlc),
                             t.outcomeBlob.mergeHlc.wall)
    val ops2 = t.body.ops.foldl(List(), (acc, op) =>
      acc.append(rebaseOp(op, t.outcomeBlob, v, h)))
    val body2: Body = { ...t.body,
      ops: ops2,
      attemptNo: t.latestEvaluatedAttemptNo + 1 }
    all {
      c.active, c.txns.has(d), txIsOpen(t.state),
      t.hasOutcome, not(outcomeTerminal(t.outcome)),
      clients' = clients.set(cid, { ...c,
        txns: c.txns.set(d, { ...t,
          body: body2, attemptNo: body2.attemptNo,
          hashId: internHash(ghost, body2),
          rebaseAttempts: t.rebaseAttempts + 1,
          hasOutcome: false, outcome: OCommitted, outcomeBlob: NO_BLOB }),
        lastEmittedHlc: h }),
      ghost' = recordEmit(internGhost(ghost, body2), h),
      noRelay, noNet,
    }
  }

  action tsClientForgeAttempt(cid: str, d: int, attemptNo: int): bool = {
    val c = clients.get(cid)
    val t = if (c.txns.has(d)) c.txns.get(d)
            else noTxn
    val body2: Body = { ...t.body,
      txnId: ghost.nextTxn, attemptNo: attemptNo }
    all {
      c.active, c.txns.has(d), txIsOpen(t.state),
      clients' = clients.set(cid, { ...c, txns: c.txns.set(d, { ...t,
        body: body2, txnId: body2.txnId, attemptNo: attemptNo,
        hashId: internHash(ghost, body2) }) }),
      ghost' = { ...internGhost(ghost, body2), nextTxn: ghost.nextTxn + 1 },
      noRelay, noNet,
    }
  }

  action tsClientRollbackClock(cid: str): bool = {
    val c = clients.get(cid)
    all {
      c.active,
      clients' = clients.set(cid, { ...c,
        observedFloorHlc: NO_HLC, lastEmittedHlc: NO_HLC }),
      noRelay, noNet, noGhost,
    }
  }

  action clientStep: bool = {
    nondet cid = oneOf(CLIENTS)
    any {
      clientHandshake(cid),
      clientSchemaHandshake(cid),
      clientSetPaused(cid),
      clientBeginCt(cid),
      clientRollbackCt(cid),
      clientCommitCt(cid),
      clientAuthorHeld(cid),
      clientTxnCreate(cid),
      clientTxnSet(cid),
      clientTxnSetPending(cid),
      clientTxnDelete(cid),
      clientTxnRestore(cid),
      clientTxnMulti(cid),
      clientSend(cid),
      clientAdmitPushResp(cid),
      clientRetryMerge(cid),
      clientRestamp(cid),
      clientAbortSlot(cid),
      clientAbortDoomed(cid),
      clientSkewRepair(cid),
      clientBlockClock(cid),
      clientPull(cid),
      clientApplyPull(cid), clientAdmitPullError(cid),
      clientSnapshot(cid),
      clientApplySnap(cid),
      clientAck(cid),
      clientAckAny(cid),
      clientGcTxn(cid),
      clientFencedStatusScan(cid),
      clientRetireWriter(cid),
      clientNewWriter(cid),
      clientInboxUnresolved(cid),
      clientInboxRecoverableSet(cid),
      clientRecoverAmbiguous(cid),
      clientQuarantineUnsafe(cid),
      clientTakeBackup(cid),
      clientRollback(cid),
    }
  }

  action cloneStep: bool = {
    nondet a = oneOf(CLIENTS)
    nondet b = oneOf(CLIENTS)
    clientClone(a, b)
  }

  action relayStep: bool = any {
    relayHandlePush,
    relayHandlePull,
    relayHandleSnap,
    relayTick,
    relayClockAnomaly,
    relayClockRecover,
    relayGcStep,
    relayNotify,
    relaySchemaRollback,
    relaySchemaUnpin,
    relayTakeBackup,
    relayRestoreBackup,
  }

  action step: bool = any { clientStep, relayStep, cloneStep }

  action clientStepGated: bool = {
    nondet cid = oneOf(CLIENTS)
    any {
      clientHandshake(cid),
      clientSchemaHandshake(cid),
      clientSetPaused(cid),
      clientTxnCreate(cid),
      clientTxnSet(cid),
      clientTxnSetPending(cid),
      clientTxnDelete(cid),
      clientTxnRestore(cid),
      clientTxnMulti(cid),
      clientSend(cid),
      clientAdmitPushResp(cid),
      clientRetryMerge(cid),
      clientRestamp(cid),
      clientAbortSlot(cid),
      clientAbortDoomed(cid),
      clientSkewRepair(cid),
      clientBlockClock(cid),
      clientPullGated(cid),
      clientApplyPull(cid), clientAdmitPullError(cid),
      clientSnapshot(cid),
      clientApplySnap(cid),
      clientAck(cid),
      clientAckAny(cid),
      clientGcTxn(cid),
      clientFencedStatusScan(cid),
      clientRetireWriter(cid),
      clientNewWriter(cid),
      clientInboxUnresolved(cid),
      clientInboxRecoverableSet(cid),
      clientRecoverAmbiguous(cid),
      clientQuarantineUnsafe(cid),
      clientTakeBackup(cid),
      clientRollback(cid),
    }
  }

  action stepGatedSync: bool = any { clientStepGated, relayStep, cloneStep }

  action stepConflict: bool = {
    nondet cid = oneOf(CLIENTS)
    any {
      clientHandshake(cid),
      clientTxnCreate(cid),
      clientTxnSet(cid),
      clientTxnSetPending(cid),
      clientSendGated(cid),
      clientAdmitPushResp(cid),
      clientRetryMerge(cid),
      clientRestamp(cid),
      clientAbortSlot(cid),
      clientPullGated(cid),
      clientApplyPull(cid), clientAdmitPullError(cid),
      clientAck(cid),
      tsForgeAny(cid),
      relayHandlePush,
      relayHandlePull,
    }
  }

  action stepLinearize: bool = {
    nondet cid = oneOf(CLIENTS)
    any {
      clientHandshake(cid),
      clientSchemaHandshake(cid),
      clientRetireWriter(cid),
      clientTxnCreate(cid),
      clientTxnSet(cid),
      clientSend(cid),
      clientAdmitPushResp(cid),
      clientPull(cid),
      clientApplyPull(cid), clientAdmitPullError(cid),
      clientAck(cid),
      relayPreparePush,
      relayCommitPush,
      relayHandlePull,
      relaySchemaRollback,
      relayRestoreBackup,
      relayTakeBackup,
    }
  }

  action stepStale: bool = {
    nondet cid = oneOf(CLIENTS)
    any {
      clientHandshake(cid),
      clientSchemaHandshake(cid),
      clientRetireWriter(cid),
      clientTxnCreate(cid),
      clientTxnSet(cid),
      clientSend(cid),
      clientAdmitPushResp(cid),
      clientPull(cid),
      clientApplyPull(cid), clientAdmitPullError(cid),
      relayPreparePush,
      relayCommitPush,
      tsRelayCommitStale,
      relayHandlePull,
      relayTakeBackup,
      relayRestoreBackup,
    }
  }

  pure def pendingSetTargets(cs: str -> ClientState, ids: Set[str]): Set[RowRef] =
    ids.fold(Set(), (acc, cid) =>
      val c = cs.get(cid)
      acc.union(c.txns.keys().filter(k => txIsOpen(c.txns.get(k).state))
        .fold(Set(), (a, k) =>
          val t = c.txns.get(k)
          a.union(t.body.ops.indices()
            .filter(i => match t.body.ops.nth(i) { | OpSet(_s) => true | _ => false })
            .map(i => opRow(t.body.ops.nth(i)))))))

  action tsRaceDeleteContendedRow: bool = {
    nondet rw = oneOf(pendingSetTargets(clients, CLIENTS).union(Set(NO_ROW)))
    nondet wall = oneOf(WALLS)
    all { rw != NO_ROW, tsRelayForceDelete(rw, wall) }
  }

  action tsRacePurgeContendedRow: bool = {
    nondet rw = oneOf(pendingSetTargets(clients, CLIENTS).union(Set(NO_ROW)))
    all { rw != NO_ROW, tsRelayForcePurge(rw) }
  }

  action stepQuarantine: bool = {
    nondet cid = oneOf(CLIENTS)
    any {
      clientHandshake(cid),
      clientTxnCreate(cid),
      clientTxnSet(cid),
      clientSend(cid),
      clientAdmitPushResp(cid),
      clientPull(cid),
      clientApplyPull(cid), clientAdmitPullError(cid),
      clientAck(cid),
      relayHandlePush,
      relayHandlePull,
      tsRacePurgeContendedRow,
    }
  }

  action stepRecovery: bool = {
    nondet cid = oneOf(CLIENTS)
    any {
      clientHandshake(cid),
      clientTxnCreate(cid),
      clientBeginCt(cid),
      clientRollbackCt(cid),
      clientCommitCt(cid),
      clientAuthorHeld(cid),
      clientSetPaused(cid),
      clientFencedStatusScan(cid),
      clientRetireWriter(cid),
      clientNewWriter(cid),
      clientInboxRecoverableSet(cid),
      clientRecoverAmbiguous(cid),
      clientSnapshot(cid),
      clientApplySnap(cid),
      clientSend(cid),
      clientAdmitPushResp(cid),
      clientGcTxn(cid),
      relayHandlePush,
      relayHandleSnap,
    }
  }

  action stepTombstone: bool = {
    nondet cid = oneOf(CLIENTS)
    any {
      clientHandshake(cid),
      clientTxnCreate(cid),
      clientTxnSet(cid),
      clientTxnDelete(cid),
      clientTxnRestore(cid),
      clientSend(cid),
      clientAdmitPushResp(cid),
      clientPull(cid),
      clientApplyPull(cid), clientAdmitPullError(cid),
      clientAck(cid),
      relayHandlePush,
      relayHandlePull,
      relayTick,
      relayGcStep,
    }
  }

  action stepTombstoneGated: bool = {
    nondet cid = oneOf(CLIENTS)
    any {
      clientHandshake(cid),
      clientTxnCreate(cid),
      clientTxnSet(cid),
      clientTxnDelete(cid),
      clientTxnRestore(cid),
      clientSend(cid),
      clientAdmitPushResp(cid),
      clientPullGated(cid),
      clientApplyPull(cid), clientAdmitPullError(cid),
      clientAck(cid),
      relayHandlePush,
      relayHandlePull,
      relayTick,
      relayGcStep,
    }
  }

  action stepBenign: bool = {
    nondet cid = oneOf(CLIENTS)
    any {
      clientHandshake(cid), clientSchemaHandshake(cid), clientSetPaused(cid),
      clientTxnCreate(cid), clientTxnSet(cid), clientTxnSetPending(cid),
      clientTxnDelete(cid), clientTxnRestore(cid), clientTxnMulti(cid),
      clientSendGated(cid), clientAdmitPushResp(cid),
      clientRetryMerge(cid), clientRestamp(cid), clientAbortSlot(cid),
      clientPullGated(cid), clientApplyPull(cid),
      clientSnapshotGated(cid), clientApplySnap(cid), clientAck(cid),
      clientGcTxn(cid),
      relayHandlePush, relayHandlePull, relayHandleSnap,
      relayTick, relayGcStep, relayNotify,
    }
  }

  action stepClientTxn: bool = {
    nondet cid = oneOf(CLIENTS)
    any {
      clientHandshake(cid),
      clientBeginCt(cid), clientRollbackCt(cid), clientCommitCt(cid),
      clientAuthorHeld(cid),
      clientTxnCreate(cid), clientTxnSet(cid), clientTxnDelete(cid),
      clientSend(cid), clientAdmitPushResp(cid),
      clientRetryMerge(cid), clientRestamp(cid), clientAbortSlot(cid),
      clientSetPaused(cid), clientFencedStatusScan(cid),
      clientRetireWriter(cid), clientNewWriter(cid),
      clientPull(cid), clientApplyPull(cid), clientAdmitPullError(cid),
      relayHandlePush, relayHandlePull,
    }
  }

  val inv_hlc_emitter_unique: bool =
    ghost.emitted.size() == ghost.emitCount

  val inv_observed_floor_authoritative: bool =
    CLIENTS.forall(cid =>
      val c = clients.get(cid)
      or { c.shadowEpoch != relay.epoch,
           ghost.relayHlcHigh.epoch != relay.epoch,
           not(hlcGt(c.observedFloorHlc, ghost.relayHlcHigh.hlc)) })

  val inv_purged_uid_never_recreated: bool =
    ghost.purged.forall(k => not(relay.rows.has(k)))

  val inv_no_client_resurrection: bool =
    CLIENTS.forall(cid =>
      val c = clients.get(cid)
      or { c.shadowEpoch != relay.epoch,
           c.lastServerSeq < relay.serverSeq,
           ghost.purged.forall(k => not(c.shadowRows.has(k))) })

  val inv_live_purged_row_forces_snapshot: bool =
    CLIENTS.forall(cid =>
      val c = clients.get(cid)
      or { c.shadowEpoch != relay.epoch,
           ghost.purged.forall(k =>
             not(c.shadowRows.has(k)) or not(rowIsLive(c.shadowRows.get(k)))),
           c.lastServerSeq < relay.tombFloor })

  val inv_row_uid_below_watermark: bool =
    relay.rows.keys().forall(k =>
      not(relay.writers.has(k.creator))
      or k.cseq <= relay.writers.get(k.creator).maxCreatedRowSeq)

  val inv_tombstone_floor: bool =
    relay.rows.keys().forall(k =>
      val r = relay.rows.get(k)
      rowIsLive(r) or r.tombSeq > relay.tombFloor)

  val inv_server_seq_bound: bool =
    and {
      relay.fields.keys().forall(k => relay.fields.get(k).sseq <= relay.serverSeq),
      relay.rows.keys().forall(k => relay.rows.get(k).sseq <= relay.serverSeq),
    }

  val inv_no_orphan_fields: bool =
    relay.fields.keys().forall(k => relay.rows.has(k.row))

  val inv_field_version_monotone: bool =
    relay.fields.keys().forall(k =>
      not(ghost.fieldHigh.has(k))
      or ghost.fieldHigh.get(k).epoch != relay.epoch
      or relay.fields.get(k).hlc == ghost.fieldHigh.get(k).hlc)

  val inv_fence_monotone: bool =
    relay.writers.keys().forall(w =>
      not(ghost.fenceHigh.has(w))
      or ghost.fenceHigh.get(w).epoch != relay.epoch
      or relay.writers.get(w).fence >= ghost.fenceHigh.get(w).fence)

  val inv_receipt_bound: bool =
    relay.writers.keys().forall(w =>
      relay.receipts.keys().filter(k => k.writer == w).size() <= W * (R + 1) + R)

  val inv_retry_budget: bool =
    relay.writers.keys().forall(w => relay.writers.get(w).openRetryCount <= R)

  val inv_retryable_receipts_per_slot: bool =
    relay.receipts.keys().forall(k =>
      relay.receipts.keys().filter(j =>
        and { j.writer == k.writer, j.dseq == k.dseq,
              not(relay.receipts.get(j).terminal) }).size() <= R)

  val inv_ack_window: bool =
    relay.writers.keys().forall(w =>
      val x = relay.writers.get(w)
      x.ackSeq <= x.processedSeq and x.processedSeq - x.ackSeq <= W)

  val inv_open_slot_binding: bool =
    relay.writers.keys().forall(w =>
      val x = relay.writers.get(w)
      if (x.openTxnId == 0) x.openRetryCount == 0
      else
        val rk: RKey = { writer: w, dseq: x.processedSeq + 1,
                         attemptNo: x.openAttemptNo }
        and { x.openRetryCount > 0,

              not(relay.receipts.has(rk))
              or and { relay.receipts.get(rk).hash == x.openAttemptHash,
                       relay.receipts.get(rk).txnId == x.openTxnId,
                       not(relay.receipts.get(rk).terminal) } })

  pure def latestAttemptForSlot(receipts: RKey -> Receipt, writer: int, dseq: int): int =
    receipts.keys().filter(rk => and { rk.writer == writer, rk.dseq == dseq })
      .fold(-1, (acc, rk) => if (rk.attemptNo > acc) rk.attemptNo else acc)

  val inv_terminal_absorbing: bool =
    relay.receipts.keys().forall(k =>
      or { not(relay.writers.has(k.writer)),
           k.attemptNo != latestAttemptForSlot(relay.receipts, k.writer, k.dseq),
           and {

             not(relay.receipts.get(k).terminal)
               or k.dseq <= relay.writers.get(k.writer).processedSeq,

             relay.receipts.get(k).terminal
               or k.dseq > relay.writers.get(k.writer).processedSeq,
           } })

  val inv_one_terminal_per_slot: bool =
    relay.receipts.keys().forall(k1 =>
      relay.receipts.keys().forall(k2 =>
        or { k1 == k2,
             k1.writer != k2.writer, k1.dseq != k2.dseq,
             not(relay.receipts.get(k1).terminal),
             not(relay.receipts.get(k2).terminal) }))

  val inv_tombstone_generation: bool =
    relay.rows.keys().forall(k =>
      val r = relay.rows.get(k)
      if (rowIsLive(r)) r.tombSeq == 0 and r.tombAtMs == 0
      else and {
        r.tombSeq > 0, r.tombAtMs > 0, not(r.live),
        or { not(ghost.tombSeqAtOpen.has(k)),
             ghost.tombSeqAtOpen.get(k).epoch != relay.epoch,
             ghost.tombSeqAtOpen.get(k).seq == r.tombSeq },
      })

  val inv_tombstone_age_provenance: bool =
    relay.rows.keys().forall(k =>
      val r = relay.rows.get(k)
      or { rowIsLive(r),
           not(ghost.tombSeqAtOpen.has(k)),
           ghost.tombSeqAtOpen.get(k).epoch != relay.epoch,
           ghost.tombSeqAtOpen.get(k).atMs == r.tombAtMs })

  val inv_retryable_set_is_narrow: bool =
    relay.receipts.keys().forall(k =>
      val r = relay.receipts.get(k)
      r.terminal
        or or { outcomeIsMerge(r.outcome), outcomeIsSkew(r.outcome),
                outcomeIsStampTooLow(r.outcome) })

  val inv_conflicts_are_terminal: bool =
    relay.receipts.keys().forall(k =>
      val r = relay.receipts.get(k)
      val isConflict = match r.outcome {
        | ORejected(_x) => true
        | _ => false }
      not(isConflict)
        or and { r.terminal,
                 not(relay.writers.has(k.writer))
                   or k.dseq <= relay.writers.get(k.writer).processedSeq })

  val inv_relay_is_schema_blind: bool =
    relay.rows.keys().forall(rw =>
      val probe: Hlc = { wall: relay.safeTime, ctr: 0, wr: 0 }
      val st = simInit(relay, 0)
      LWW_FIELDS.forall(fa => EXACT_FIELDS.forall(fb =>
        val absentBoth = and { not(hasField(relay, { row: rw, field: fa })),
                               not(hasField(relay, { row: rw, field: fb })) }

        not(absentBoth) or BASES.forall(b =>
          val opA = OpSet({ row: rw, field: fa, value: "a", hlc: probe, base: b })
          val opB = OpSet({ row: rw, field: fb, value: "a", hlc: probe, base: b })
          val ra = applyOp(st, opA, rw.creator, relay.serverSeq + 1, relay.safeTime)
          val rb = applyOp(st, opB, rw.creator, relay.serverSeq + 1, relay.safeTime)
          and { ra.outcome == rb.outcome, ra.changed == rb.changed,
                ra.failed == rb.failed }))))

  val inv_schema_generation_fencing: bool = not(ghost.badExecGen)

  val inv_schema_generation_monotone: bool =
    or { ghost.schemaGenHigh.epoch != relay.epoch,
         relay.schemaGen >= ghost.schemaGenHigh.gen }

  val inv_schema_version_binds_one_hash: bool =
    ghost.schemaHistory.forall(a =>
      ghost.schemaHistory.forall(b =>
        or { a.epoch != b.epoch, a.version != b.version, a.hash == b.hash }))

  val inv_schema_registry_append_only: bool =
    ghost.schemaHistory.forall(s =>
      or { s.epoch != relay.epoch,
           and { relay.schemaRegistry.keys().contains(s.version),
                 relay.schemaRegistry.get(s.version).hash == s.hash } })

  val inv_schema_selection_is_registered: bool =
    or { relay.schemaVersion == 0,
         and { relay.schemaRegistry.keys().contains(relay.schemaVersion),
               relay.schemaRegistry.get(relay.schemaVersion).hash
                 == relay.schemaHash } }

  val inv_pinned_selection_stable: bool =
    not(relay.schemaPinned) or relay.schemaVersion == relay.pinnedVersion

  val liveHlcs: Set[Hlc] =
    relay.fields.keys().map(k => relay.fields.get(k).hlc)
      .union(relay.rows.keys().map(k => relay.rows.get(k).registerHlc))
      .union(Set(NO_HLC))

  val inv_hlc_order_total: bool =
    liveHlcs.forall(a => liveHlcs.forall(b =>
      and {
        not(hlcLt(a, a)),
        not(and { hlcLt(a, b), hlcLt(b, a) }),
        or { a == b, hlcLt(a, b), hlcLt(b, a) },
        liveHlcs.forall(c =>
          not(and { hlcLt(a, b), hlcLt(b, c) }) or hlcLt(a, c)),
      }))

  val inv_committed_intent_has_own_receipt: bool =
    CLIENTS.forall(cid =>
      val c = clients.get(cid)
      c.txns.keys().forall(d =>
        val t = c.txns.get(d)
        or { not(t.hasOutcome), not(outcomeCommitted(t.outcome)),
             ghost.evaluated.exists(e =>
               and { e.wid == t.body.writerId, e.dseq == t.dseq,
                     e.attemptNo == t.attemptNo, e.txnId == t.txnId,
                     e.hash == t.hashId, e.committed }) }))

  val inv_classification_never_contradicts_truth: bool =
    CLIENTS.forall(cid =>
      val c = clients.get(cid)
      c.txns.keys().forall(d =>
        val t = c.txns.get(d)
        or { and { t.classification != "PROVEN_UNPROCESSED",
                   t.classification != "PROVEN_FOREIGN" },
             not(ghost.evaluated.exists(e =>
               and { e.epoch == relay.epoch,
                     e.wid == t.body.writerId, e.dseq == t.dseq,
                     e.attemptNo == t.attemptNo, e.txnId == t.txnId,
                     e.hash == t.hashId, e.committed })) }))

  val inv_snapshot_is_exact_set: bool =
    CLIENTS.forall(cid =>
      val c = clients.get(cid)
      or { c.shadowEpoch != relay.epoch,
           c.shadowRows.keys().subseteq(relay.rows.keys().union(ghost.purged)) })

  val inv_snapshot_installs_exact_set: bool =
    CLIENTS.forall(cid =>
      val c = clients.get(cid)
      val s = ghost.snapAdmitted.get(cid)
      or { s.seq == -1,
           s.epoch != relay.epoch,
           c.shadowEpoch != s.epoch,
           c.lastServerSeq != s.seq,
           c.floor != s.floor,
           c.activeSnap != 0,

           and { c.shadowRows.keys() == s.rows,
                 c.shadowFields.keys() == s.fields } })

  val inv_no_split_transaction: bool =
    CLIENTS.forall(cid =>
      clients.get(cid).txns.keys().forall(d =>
        val t = clients.get(cid).txns.get(d)

        or { not(txIsQuarantined(t.state)), not(t.hasOutcome),
             not(outcomeCommitted(t.outcome)),
             t.body.authoredEpoch != relay.epoch }))

  pure def pendingBaseMatches(c: ClientState, t: ClientTxn, i: int): bool =
    val s = t.baseSrc.getOrElse(i, SRC_RELAY)
    or { s.kind != "PENDING",
         and { c.txns.keys().contains(s.dseq),
               c.txns.get(s.dseq).body.ops.indices().contains(s.opIdx),

               match t.body.ops.nth(i) {
                 | OpSet(x) => match x.base {
                     | BPresent(b) =>
                         b.hlc == opHlc(c.txns.get(s.dseq).body.ops.nth(s.opIdx))
                     | _ => true }
                 | _ => true } } }

  val inv_pending_refs_consistent: bool =
    CLIENTS.forall(cid =>
      val c = clients.get(cid)
      c.txns.keys().forall(d =>
        val t = c.txns.get(d)
        or { not(txIsOpen(t.state)),
             t.body.ops.indices().forall(i => pendingBaseMatches(c, t, i)) }))

  val inv_local_identity_independent: bool =
    CLIENTS.forall(cid =>
      val c = clients.get(cid)
      and {

        c.txns.keys().forall(k => c.txns.get(k).localId == k),

        // §2.4 is about records that hold a real slot identity. A record that
        // never authored carries NO_BODY's -1 sentinel and holds none, so it
        // cannot collide with anything. Read off the body, not the state: a
        // held record keeps that body when §2.12's inbox rule quarantines it,
        // so naming states here misses every state a held record can reach.
        c.txns.keys().forall(a => c.txns.keys().forall(b =>
          or { a == b,
               c.txns.get(a).body.writerId == -1,
               c.txns.get(b).body.writerId == -1,
               c.txns.get(a).body.writerId != c.txns.get(b).body.writerId,
               c.txns.get(a).dseq != c.txns.get(b).dseq })),
      })

  val inv_only_current_writer_transmits: bool =
    not(ghost.thm.oldWriterTransmitted)

  val inv_no_ungrounded_epoch_stamp: bool =
    CLIENTS.forall(cid =>
      clients.get(cid).txns.keys().forall(d =>
        val t = clients.get(cid).txns.get(d)
        txIsHeld(t.state) or t.body.authoredEpoch != 0))

  val inv_no_ungrounded_schema_stamp: bool =
    CLIENTS.forall(cid =>
      clients.get(cid).txns.keys().forall(d =>
        val t = clients.get(cid).txns.get(d)
        txIsHeld(t.state) or t.body.authoredSchemaGen != 0))

  val inv_fence_grant_needs_authority: bool = ghost.unusableFenceGrants == 0

  pure def hasPendingDependents(c: ClientState, d: int): bool =
    c.txns.keys().exists(k =>
      val t = c.txns.get(k)
      and { k != d, txIsOpen(t.state),
            t.baseSrc.keys().exists(i =>
              t.baseSrc.get(i).kind == "PENDING" and t.baseSrc.get(i).dseq == d) })

  pure def pendingTargets(c: ClientState): Set[int] =
    c.txns.keys().filter(k => txIsOpen(c.txns.get(k).state))
      .fold(Set(), (acc, k) =>
        val t = c.txns.get(k)
        acc.union(t.baseSrc.keys()
              .filter(i => t.baseSrc.get(i).kind == "PENDING")
              .map(i => t.baseSrc.get(i).dseq)))

  val inv_pending_targets_retained: bool =
    CLIENTS.forall(cid =>
      val c = clients.get(cid)
      pendingTargets(c).forall(k => c.txns.keys().contains(k)))

  val inv_g26_held_created_handles: bool =
    CLIENTS.forall(cid =>
      clients.get(cid).txns.keys().forall(d =>
        val t = clients.get(cid).txns.get(d)
        or { not(txIsHeld(t.state)), not(t.deferredMat),
             t.drafts.indices().forall(i =>
               val op = t.drafts.nth(i)
               if (op.kind == "create")
                 op.createdIdx == i and op.row == NO_ROW
               else op.createdIdx < 0 or op.row == NO_ROW) }))

  val inv_g26_held_not_sent: bool =
    not(net.pushes.exists(m => m.body.writerId < 0))

  val inv_g26_held_unclassified: bool =
    CLIENTS.forall(cid =>
      clients.get(cid).txns.keys().forall(d =>
        val t = clients.get(cid).txns.get(d)
        not(txIsHeld(t.state)) or t.classification == ""))

  val inv_tombstone_age_relay_sourced: bool =
    relay.rows.keys().forall(k =>
      val r = relay.rows.get(k)
      rowIsLive(r) or and { r.tombAtMs > 0, r.tombAtMs <= relay.safeTime })

  val inv_shadow_complete: bool =
    CLIENTS.forall(cid =>
      val c = clients.get(cid)
      or {
        c.shadowEpoch != relay.epoch,
        c.activeSnap != 0,
        c.mustResync,
        and {
          relay.fields.keys().forall(k =>
            or { relay.fields.get(k).sseq > c.lastServerSeq,

                 and { relay.rows.keys().contains(k.row),
                       not(rowIsLive(relay.rows.get(k.row))),
                       relay.rows.get(k.row).tombSeq <= c.floor },
                 and { c.shadowFields.keys().contains(k),
                       c.shadowFields.get(k) == relay.fields.get(k) } }),
          relay.rows.keys().forall(k =>
            or { relay.rows.get(k).sseq > c.lastServerSeq,
                 and { not(rowIsLive(relay.rows.get(k))),
                       relay.rows.get(k).tombSeq <= c.floor },
                 and { c.shadowRows.keys().contains(k),
                       c.shadowRows.get(k) == relay.rows.get(k) } }),
        },
      })

  val inv_overlay_matches_authoritative: bool =
    CLIENTS.forall(cid =>
      val c = clients.get(cid)
      or {

        not(c.active),
        c.shadowEpoch != relay.epoch,
        c.lastServerSeq != relay.serverSeq,
        c.activePull != 0, c.activeSnap != 0,
        c.mustResync,
        openLocalKeys(c).size() > 0,
        and {
          relay.fields.keys().forall(k =>
            and { c.appFields.keys().contains(k),
                  c.appFields.get(k) == relay.fields.get(k).value }),
          c.appFields.keys().forall(k => relay.fields.keys().contains(k)),
        },
      })

  val inv_below_floor_needs_snapshot: bool =
    CLIENTS.forall(cid =>
      val c = clients.get(cid)
      not(c.mustResync) or c.lastServerSeq >= c.floor)

  val inv_fence_revokes_transmitted_copies: bool =
    ghost.proofs.forall(p =>
      or { relay.epoch != p.epoch,
           not(relay.writers.has(p.wid)),
           relay.writers.get(p.wid).fence >= p.fence })

  val inv_no_executable_stale_copy: bool =
    ghost.proofs.forall(p =>
      net.pushes.forall(m =>
        or { relay.epoch != p.epoch,
             m.body.writerId != p.wid, m.body.dseq != p.dseq, m.hash != p.hash,
             m.fence >= p.fence,
             not(relay.writers.has(p.wid)),
             m.fence != relay.writers.get(p.wid).fence }))

  val inv_shadow_sound: bool =
    CLIENTS.forall(cid =>
      val c = clients.get(cid)
      or { c.shadowEpoch != relay.epoch,
           c.shadowFields.keys().forall(k =>
             not(relay.fields.has(k))
             or not(hlcGt(c.shadowFields.get(k).hlc, relay.fields.get(k).hlc))) })

  val inv_cursor_bound: bool =
    CLIENTS.forall(cid =>
      val c = clients.get(cid)
      c.shadowEpoch != relay.epoch or c.lastServerSeq <= relay.serverSeq)

  val inv_ambiguous_quarantined: bool =
    CLIENTS.forall(cid =>
      clients.get(cid).txns.keys().forall(d =>
        val t = clients.get(cid).txns.get(d)
        or { t.classification != "HISTORICALLY_AMBIGUOUS",
             txIsQuarantined(t.state),
             t.explicitlyRecovered }))

  val inv_client_retry_limit: bool = CLIENT_RETRY_LIMIT < R

  val allInvariants: bool = and {
    inv_observed_floor_authoritative,
    inv_live_purged_row_forces_snapshot,
    inv_purged_uid_never_recreated,
    inv_no_client_resurrection,
    inv_row_uid_below_watermark,
    inv_tombstone_floor,
    inv_server_seq_bound,
    inv_no_orphan_fields,
    inv_field_version_monotone,
    inv_fence_monotone,
    inv_receipt_bound,
    inv_retry_budget,
    inv_retryable_receipts_per_slot,
    inv_ack_window,
    inv_open_slot_binding,
    inv_terminal_absorbing,
    inv_one_terminal_per_slot,
    inv_retryable_set_is_narrow,
    inv_conflicts_are_terminal,
    inv_tombstone_generation,
    inv_fence_revokes_transmitted_copies,
    inv_no_executable_stale_copy,
    inv_shadow_sound,
    inv_cursor_bound,
    inv_ambiguous_quarantined,
    inv_client_retry_limit,
    inv_relay_is_schema_blind,
    inv_schema_generation_fencing,
    inv_schema_generation_monotone,
    inv_schema_version_binds_one_hash,
    inv_schema_registry_append_only,
    inv_schema_selection_is_registered,
    inv_pinned_selection_stable,
    inv_converged,
    inv_hlc_order_total,
    inv_committed_intent_has_own_receipt,
    inv_snapshot_is_exact_set,
    inv_no_split_transaction,
    inv_pending_refs_consistent,
    inv_tombstone_age_relay_sourced,
    inv_tombstone_age_provenance,
    inv_classification_never_contradicts_truth,
    inv_snapshot_installs_exact_set,
    inv_local_identity_independent,
    inv_only_current_writer_transmits,
    inv_pending_targets_retained,
    inv_g26_held_created_handles,
    inv_g26_held_not_sent,
    inv_g26_held_unclassified,
    inv_below_floor_needs_snapshot,
    inv_overlay_matches_authoritative,
    inv_no_ungrounded_epoch_stamp,
    inv_no_ungrounded_schema_stamp,
    inv_fence_grant_needs_authority,
    allTheorems,
  }

  val benignInvariants: bool = and {
    allInvariants,
    inv_hlc_emitter_unique,
  }

  val thm_8_1: bool = and {
    not(ghost.thm.staleFenceExecuted),
    not(ghost.thm.retiredWriterExecuted),
    not(ghost.thm.staleEpochExecuted),
    not(ghost.badExecGen),
    not(ghost.thm.seqSkipped),
    not(ghost.thm.slotIdentityBypassed),
    not(ghost.thm.stalePredExecuted),
    not(ghost.thm.budgetBypassed),
    not(ghost.thm.duplicateExecuted),
  }

  val thm_8_2: bool = and {
    not(ghost.thm.receiptMutated),
    not(ghost.thm.duplicateExecuted),
    inv_one_terminal_per_slot,
  }

  val thm_8_3: bool = and {
    not(ghost.thm.seqSkipped),
    inv_terminal_absorbing,
  }

  val thm_8_4: bool =
    and { not(ghost.thm.staleFenceExecuted), inv_fence_monotone }

  val thm_8_5: bool = and {
    inv_fence_revokes_transmitted_copies,
    inv_no_executable_stale_copy,
  }

  val thm_8_6: bool =
    not(ghost.thm.retiredWriterExecuted)

  val thm_8_7: bool = and {
    inv_ambiguous_quarantined,
    inv_classification_never_contradicts_truth,
  }

  val thm_8_8: bool = and {
    inv_purged_uid_never_recreated,
    inv_row_uid_below_watermark,
  }

  val thm_8_9: bool = and {
    inv_hlc_order_total,
    not(ghost.thm.equalHlcAccepted),

    not(ghost.thm.tieDisagreement),
  }

  val thm_8_12: bool = inv_terminal_absorbing

  val thm_8_13: bool = inv_committed_intent_has_own_receipt

  val thm_8_16: bool = not(ghost.thm.restoreLostToFloor)

  val thm_8_17: bool = and {
    inv_snapshot_is_exact_set,
    inv_snapshot_installs_exact_set,
  }

  val thm_8_18: bool = not(ghost.thm.pendingCreateDestroyed)

  val thm_8_19: bool = and {
    not(ghost.thm.staleEpochExecuted),
    inv_field_version_monotone,
    inv_cursor_bound,
    inv_shadow_sound,
  }

  val thm_8_20: bool = and {
    inv_no_client_resurrection,
    inv_live_purged_row_forces_snapshot,
  }

  val thm_8_21: bool = and {
    not(ghost.thm.pullWithheldEligible),
    inv_shadow_complete,
    inv_overlay_matches_authoritative,
  }

  val thm_8_22: bool = and {
    not(ghost.thm.baseAncestryBypassed),
    inv_field_version_monotone,
    inv_pending_refs_consistent,
  }

  val thm_8_23: bool = not(ghost.thm.livenessBypassed)

  val thm_8_24: bool = and {
    inv_no_split_transaction,
    not(ghost.thm.partialApplication),
  }

  val thm_8_25: bool = and {
    inv_terminal_absorbing,
    inv_fence_revokes_transmitted_copies,
    inv_no_executable_stale_copy,
    not(ghost.thm.skewSuffixDisordered),
    inv_pending_refs_consistent,
    not(ghost.thm.skewKeptAttemptIdentity),
    inv_observed_floor_authoritative,
    inv_client_retry_limit,
  }

  val thm_8_26: bool = inv_tombstone_generation

  val thm_8_27: bool = inv_tombstone_floor

  val thm_8_28: bool = and {
    inv_tombstone_age_relay_sourced,
    inv_tombstone_age_provenance,
  }

  val thm_8_30: bool = inv_schema_generation_fencing

  val thm_8_31: bool = and {
    not(ghost.thm.seqSpread),
    inv_server_seq_bound,
  }

  val thm_8_33: bool = inv_converged

  val thm_8_34: bool = and {
    inv_ambiguous_quarantined,
    inv_classification_never_contradicts_truth,
    inv_fence_revokes_transmitted_copies,
  }

  val thm_8_35: bool = and {
    not(ghost.thm.slotIdentityBypassed),
    not(ghost.thm.stalePredExecuted),
    inv_open_slot_binding,
  }

  val thm_8_36: bool = and {
    not(ghost.thm.budgetBypassed),
    inv_receipt_bound,
    inv_retry_budget,
    inv_retryable_receipts_per_slot,
    inv_ack_window,
  }

  val thm_8_38: bool = inv_no_ungrounded_epoch_stamp

  val thm_8_39: bool = inv_no_ungrounded_schema_stamp

  val thm_8_40: bool = inv_fence_grant_needs_authority

  val thm_notify_1: bool = and {
    not(ghost.thm.notifyOwedMissed),
    not(ghost.thm.notifyOwedSpurious),
    not(ghost.thm.notifyClearedSpuriously),
  }

  val allTheorems: bool = and {
    thm_8_1,
    thm_8_2, thm_8_3, thm_8_4, thm_8_5, thm_8_6, thm_8_7, thm_8_8, thm_8_9,
    thm_8_12, thm_8_13, thm_8_16, thm_8_17, thm_8_18, thm_8_19, thm_8_20,
    thm_8_21, thm_8_22, thm_8_23, thm_8_24, thm_8_25, thm_8_26, thm_8_27, thm_8_28,
    thm_8_30, thm_8_31, thm_8_33, thm_8_34, thm_8_35, thm_8_36, thm_8_38,
    thm_8_39, thm_8_40,
    thm_notify_1,
  }

  def anyReceipt(p: (Receipt) => bool): bool =
    relay.receipts.keys().exists(k => p(relay.receipts.get(k)))

  val w_committed: bool         = anyReceipt(r => outcomeCommitted(r.outcome))
  val w_merge_required: bool    = anyReceipt(r => outcomeIsMerge(r.outcome))
  val w_clock_skew: bool        = anyReceipt(r => outcomeIsSkew(r.outcome))
  val w_aborted: bool =
    anyReceipt(r => match r.outcome { | OAborted => true | _ => false })
  val w_rejected: bool =
    anyReceipt(r => match r.outcome { | ORejected(_x) => true | _ => false })
  val w_hlc_reuse: bool =
    anyReceipt(r => match r.outcome { | ORejected(x) => x == "hlc_reuse" | _ => false })
  val w_missing_row: bool =
    anyReceipt(r => match r.outcome { | ORejected(x) => x == "missing_row" | _ => false })
  val w_stamp_too_low: bool = anyReceipt(r => outcomeIsStampTooLow(r.outcome))
  val w_retry_cap_exceeded: bool =
    anyReceipt(r => match r.outcome {
                      | ORejected(x) => x == "protocol_retry_cap_exceeded"
                      | _ => false })

  def anyErr(e: str): bool =
    CLIENTS.exists(cid =>
      clients.get(cid).txns.keys().exists(d =>
        clients.get(cid).txns.get(d).lastErr == e))

  val w_stale_fence: bool          = anyErr("stale_fence")
  val w_missing_predecessor: bool  = anyErr("missing_predecessor")
  val w_slot_identity_conflict: bool = anyErr("slot_identity_conflict")
  val w_attempt_identity_conflict: bool = anyErr("attempt_identity_conflict")
  val w_invalid_progression: bool  = anyErr("invalid_attempt_progression")
  val w_receipt_window_full: bool  = anyErr("receipt_window_full")
  val w_epoch_mismatch: bool       = anyErr("epoch_mismatch")
  val w_schema_mismatch: bool      = anyErr("schema_mismatch")

  val w_schema_hash_mismatch: bool =
    CLIENTS.exists(cid => clients.get(cid).lastSchemaErr == "schema_hash_mismatch")
  val w_schema_lower_version: bool =
    CLIENTS.exists(cid => clients.get(cid).lastSchemaErr == "schema_mismatch")
  val w_schema_upgrade_blocked: bool =
    CLIENTS.exists(cid => clients.get(cid).lastSchemaErr == "schema_upgrade_blocked")
  val w_schema_generation_advanced: bool = relay.schemaGen > 1
  val w_schema_pinned: bool = relay.schemaPinned
  val w_schema_rolled_back: bool =
    ghost.schemaHistory.exists(s =>
      and { s.epoch == relay.epoch, s.version > relay.schemaVersion })
  val w_schema_registry_multi: bool = relay.schemaRegistry.keys().size() > 1

  val w_ante_8_13: bool =
    CLIENTS.exists(cid => clients.get(cid).txns.keys().exists(d =>
      val t = clients.get(cid).txns.get(d)
      t.hasOutcome and outcomeCommitted(t.outcome)))

  val w_ante_8_17: bool =
    CLIENTS.exists(cid =>
      val c = clients.get(cid)
      and { c.active, c.shadowEpoch == relay.epoch, c.activeSnap == 0,
            c.shadowRows.keys().size() > 0 })

  val w_ante_8_18: bool =
    CLIENTS.exists(cid => clients.get(cid).txns.keys().exists(d =>
      val t = clients.get(cid).txns.get(d)
      and { txIsOpen(t.state), t.classification == "PROVEN_UNPROCESSED",
            t.body.ops.indices().exists(i =>
              match t.body.ops.nth(i) { | OpCreate(_x) => true | _ => false }) }))

  val w_ante_8_23: bool =
    relay.fields.keys().size() > 0 and relay.serverSeq > 1

  val w_ante_8_25: bool =
    CLIENTS.exists(cid => clients.get(cid).txns.keys().exists(d =>
      clients.get(cid).txns.get(d).baseSrc.keys().exists(i =>
        clients.get(cid).txns.get(d).baseSrc.get(i).kind == "PENDING")))

  val w_ante_8_35: bool =
    net.pushResps.exists(m =>
      or { m.err == "slot_identity_conflict",
           m.err == "invalid_attempt_progression" })

  def anyClientTxn(p: (ClientTxn) => bool): bool =
    CLIENTS.exists(cid => clients.get(cid).txns.keys().exists(d =>
      p(clients.get(cid).txns.get(d))))

  val w_ante_8_1: bool =
    net.prepared.exists(e =>
      val wid = e.req.body.writerId
      or { e.auth.epoch != relay.epoch,
           e.auth.schemaGen != relay.schemaGen,
           not(relay.writers.keys().contains(wid)) != not(e.auth.known),
           relay.writers.keys().contains(wid) and e.auth.known and
             or { relay.writers.get(wid).fence != e.auth.w.fence,
                  relay.writers.get(wid).retired != e.auth.w.retired,
                  relay.writers.get(wid).processedSeq != e.auth.w.processedSeq } })

  val w_ante_8_2: bool  = relay.receipts.keys().size() > 0
  val w_ante_8_3: bool  =
    relay.writers.keys().exists(w => relay.writers.get(w).processedSeq > 0)
  val w_ante_8_4: bool  =
    relay.writers.keys().exists(w => relay.writers.get(w).fence > 1)
  val w_ante_8_5: bool  = ghost.proofs.size() > 0
  val w_ante_8_6: bool  = relay.writers.keys().exists(w => relay.writers.get(w).retired)
  val w_ante_8_7: bool  = anyClass("HISTORICALLY_AMBIGUOUS")
  val w_ante_8_8: bool  = relay.rows.keys().size() > 0
  val w_ante_8_9: bool  = liveHlcs.size() > 2

  val w_ante_8_9b: bool = w_hlc_reuse
  val w_ante_8_12: bool =
    relay.receipts.keys().exists(k => relay.receipts.get(k).terminal)

  val w_ante_8_16: bool =
    CLIENTS.exists(cid =>
      val c = clients.get(cid)
      c.shadowRows.keys().exists(k =>
        and { rowIsLive(c.shadowRows.get(k)),
              ghost.tombSeqAtOpen.has(k),
              ghost.tombSeqAtOpen.get(k).epoch == relay.epoch,
              ghost.tombSeqAtOpen.get(k).seq <= c.floor }))
  val w_ante_8_19: bool = relay.epoch > 1
  val w_ante_8_20: bool = ghost.purged.size() > 0

  val w_ante_8_21: bool =
    CLIENTS.exists(cid =>
      val c = clients.get(cid)
      relay.fields.keys().exists(k =>
        relay.fields.get(k).sseq <= c.lastServerSeq))

  val w_ante_8_22: bool = relay.fields.keys().size() > 0
  val w_ante_8_24: bool = anyClientTxn(t => txIsQuarantined(t.state))
  val w_ante_8_26: bool = relay.rows.keys().exists(k => not(rowIsLive(relay.rows.get(k))))
  val w_ante_8_27: bool = relay.tombFloor > 0

  val w_below_floor_refused: bool =
    net.pullResps.exists(r => r.err == "cursor_below_tombstone_floor")
  val w_below_floor_resync: bool =
    CLIENTS.exists(cid => clients.get(cid).mustResync)

  val w_overlay_diverged: bool =
    CLIENTS.exists(cid =>
      val c = clients.get(cid)
      c.appFields.keys().exists(k =>
        or { not(c.shadowFields.keys().contains(k)),
             c.appFields.get(k) != c.shadowFields.get(k).value }))

  val w_losing_candidate: bool =
    relay.receipts.keys().exists(k =>
      val r = relay.receipts.get(k)
      and { r.terminal, outcomeCommitted(r.outcome),
            r.outcomeSeq > 0 })

  val w_ambiguous_recovered: bool =
    CLIENTS.exists(cid =>
      clients.get(cid).txns.keys().exists(d =>
        clients.get(cid).txns.get(d).explicitlyRecovered))
  val w_ante_8_28: bool =
    relay.rows.keys().exists(k =>
      val r = relay.rows.get(k)
      not(rowIsLive(r)) and r.tombAtMs > 0)
  val w_ante_8_30: bool = relay.schemaGen > 1
  val w_ante_8_31: bool = relay.serverSeq > 0
  val w_ante_8_33: bool = w_converged_nonempty
  val w_ante_8_34: bool = ghost.hasClientBackup.size() > 0
  val w_ante_8_36: bool =
    relay.writers.keys().exists(w => relay.writers.get(w).ackSeq > 0)

  val w_ante_multi_writer_records: bool =
    CLIENTS.exists(cid =>
      val c = clients.get(cid)
      c.txns.keys().exists(a => c.txns.keys().exists(b =>
        c.txns.get(a).body.writerId != c.txns.get(b).body.writerId)))
  val w_ante_local_record_gc: bool =
    CLIENTS.exists(cid =>
      clients.get(cid).nextLocalTxnId > clients.get(cid).txns.keys().size() + 1)

  val w_ante_8_38: bool =
    CLIENTS.exists(cid =>
      val c = clients.get(cid)
      c.active and c.writerEpoch == 0)

  val w_ante_8_39: bool =
    CLIENTS.exists(cid =>
      val c = clients.get(cid)
      and { c.active, c.writerEpoch != 0, c.schemaGen == 0 })

  val w_ante_8_40: bool =
    CLIENTS.exists(a => CLIENTS.exists(b =>
      val ca = clients.get(a)
      val cb = clients.get(b)
      and { a != b, ca.active, cb.active,
            ca.writerId != 0, ca.writerId == cb.writerId,
            not(schemaHandshake(relay, cb.schemaVersion, cb.schemaHash).ok),
            relay.writers.has(ca.writerId),
            ca.fence > 0,
            relay.writers.get(ca.writerId).fence == ca.fence }))

  val w_ante_notify_1: bool = relay.notifyPending

  val w_ante_notify_coalesce: bool = ghost.notifyCoalesceCount > 0

  val w_tombstone: bool  = relay.rows.keys().exists(k => not(rowIsLive(relay.rows.get(k))))
  val w_gc_purged: bool  = ghost.purged.size() > 0
  val w_floor_moved: bool = relay.tombFloor > 0
  val w_epoch_replaced: bool = relay.epoch > 1
  val w_open_slot_bound: bool =
    relay.writers.keys().exists(w => relay.writers.get(w).openTxnId != 0)
  val w_writer_retired: bool =
    relay.writers.keys().exists(w => relay.writers.get(w).retired)
  val w_second_writer: bool = relay.writers.keys().size() > 2
  val w_receipts_gcd: bool =
    relay.writers.keys().exists(w => relay.writers.get(w).ackSeq > 0)

  def anyClass(x: str): bool =
    CLIENTS.exists(cid =>
      clients.get(cid).txns.keys().exists(d =>
        clients.get(cid).txns.get(d).classification == x))

  val w_proven_unprocessed: bool = anyClass("PROVEN_UNPROCESSED")
  val w_proven_foreign: bool     = anyClass("PROVEN_FOREIGN")
  val w_hist_ambiguous: bool     = anyClass("HISTORICALLY_AMBIGUOUS")

  val w_quarantined: bool =
    CLIENTS.exists(cid =>
      clients.get(cid).txns.keys().exists(d =>
        txIsQuarantined(clients.get(cid).txns.get(d).state)))
  val w_inboxed_old_writer: bool =
    CLIENTS.exists(cid => clients.get(cid).txns.keys().exists(d =>
      clients.get(cid).txns.get(d).classification != ""
      and clients.get(cid).txns.get(d).body.writerId != clients.get(cid).writerId))
  val w_blocked_clock: bool = CLIENTS.exists(cid => clients.get(cid).blockedClock)
  val w_client_has_shadow: bool =
    CLIENTS.exists(cid => clients.get(cid).shadowRows.keys().size() > 0)
  val w_converged_nonempty: bool =
    inv_converged and relay.rows.keys().size() > 0
      and CLIENTS.exists(cid => clients.get(cid).shadowRows.keys().size() > 0)

  val inv_converged: bool =
    CLIENTS.forall(cid =>
      val c = clients.get(cid)
      or {
        not(c.active),
        c.shadowEpoch != relay.epoch,
        c.schemaGen != relay.schemaGen,
        c.lastServerSeq != relay.serverSeq,
        c.floor != relay.tombFloor,
        openCount(c) > 0,
        and {
          c.shadowFields == relay.fields,

          c.shadowRows == relay.rows.keys()
            .filter(k => rowIsLive(relay.rows.get(k))
                         or relay.rows.get(k).tombSeq > relay.tombFloor)
            .mapBy(k => relay.rows.get(k)),
        },
      })
}

module weftSmall {
  import weft(
    R = 3,
    W = 2,
    SKEW = 5,
    TOMB_TTL = 10,
    CLIENTS = Set("c1", "c2", "c3"),
    INIT_WRITERS = Map("c1" -> 1, "c2" -> 2, "c3" -> 0),
    FIRST_FREE_WRITER = 3,
    TABLES = Set("t"),
    LWW_FIELDS = Set("title", "tag", "label"),
    EXACT_FIELDS = Set("notes"),
    VALUES = Set("a", "b", "NULL", "EMPTY"),
    WALLS = Set(1000, 1004, 1020),

    SCHEMA_VERSIONS = Set(1, 2),
    SCHEMA_HASHES = Set(1, 2),
    MAX_PENDING = 3,
    CLIENT_RETRY_LIMIT = 2
  ).*
}

module weftTiny {
  import weft(
    R = 2,
    W = 1,
    SKEW = 2,
    TOMB_TTL = 3,

    CLIENTS = Set("c1", "c2"),
    INIT_WRITERS = Map("c1" -> 1, "c2" -> 0),
    FIRST_FREE_WRITER = 2,

    TABLES = Set("t"),

    LWW_FIELDS = Set("title", "tag"),
    EXACT_FIELDS = Set("notes"),

    VALUES = Set("a", "NULL", "EMPTY"),

    WALLS = Set(1000, 1004),

    SCHEMA_VERSIONS = Set(1),
    SCHEMA_HASHES = Set(1),

    MAX_PENDING = 1,
    CLIENT_RETRY_LIMIT = 1
  ).*
}

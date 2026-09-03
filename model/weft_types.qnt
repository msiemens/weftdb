

module weft_types {

  import basicSpells.* from "./basicSpells"

  type Hlc = { wall: int, ctr: int, wr: int }

  pure val NO_HLC: Hlc = { wall: -1, ctr: -1, wr: -1 }

  pure def hlcIsNull(h: Hlc): bool = h.wall == -1

  pure def hlcLt(a: Hlc, b: Hlc): bool =
    or {
      a.wall < b.wall,
      a.wall == b.wall and a.ctr < b.ctr,
      a.wall == b.wall and a.ctr == b.ctr and a.wr < b.wr,
    }

  pure def hlcGt(a: Hlc, b: Hlc): bool = hlcLt(b, a)

  pure def hlcMax(a: Hlc, b: Hlc): Hlc = if (hlcLt(a, b)) b else a

  type RowRef = { table: str, creator: int, cseq: int }

  pure val NO_ROW: RowRef = { table: "", creator: -1, cseq: -1 }

  type FieldKey = { row: RowRef, field: str }

  pure val NO_FIELD_KEY: FieldKey = { row: NO_ROW, field: "" }

  type FieldRec = { hlc: Hlc, value: str, sseq: int }

  pure val NO_FIELD: FieldRec = { hlc: NO_HLC, value: "", sseq: 0 }

  pure def valHash(v: str): str = v

  type RowRec = {
    live: bool,
    registerHlc: Hlc,
    tombSeq: int,
    tombAtMs: int,
    sseq: int,
  }

  pure def rowIsLive(r: RowRec): bool = r.live

  type Base =
    | BLww
    | BAbsent
    | BPresent({ hlc: Hlc, hash: str })

  type Op =

    | OpCreate({ row: RowRef, fields: str -> str, hlc: Hlc })

    | OpSet({ row: RowRef, field: str, value: str, hlc: Hlc, base: Base })

    | OpDelete({ row: RowRef, hlc: Hlc })
    | OpRestore({ row: RowRef, hlc: Hlc })

  pure def opRow(op: Op): RowRef =
    match op {
      | OpCreate(c)  => c.row
      | OpSet(s)     => s.row
      | OpDelete(d)  => d.row
      | OpRestore(r) => r.row
    }

  pure def opHlc(op: Op): Hlc =
    match op {
      | OpCreate(c)  => c.hlc
      | OpSet(s)     => s.hlc
      | OpDelete(d)  => d.hlc
      | OpRestore(r) => r.hlc
    }

  pure def opFieldKeys(op: Op): Set[FieldKey] =
    match op {
      | OpCreate(c)  => c.fields.keys().map(f => { row: c.row, field: f })
      | OpSet(s)     => Set({ row: s.row, field: s.field })
      | OpDelete(_d) => Set()
      | OpRestore(_r) => Set()
    }

  pure def opWithHlc(op: Op, h: Hlc): Op =
    match op {
      | OpCreate(c)  => OpCreate({ ...c, hlc: h })
      | OpSet(s)     => OpSet({ ...s, hlc: h })
      | OpDelete(d)  => OpDelete({ ...d, hlc: h })
      | OpRestore(r) => OpRestore({ ...r, hlc: h })
    }

  pure def opWithBase(op: Op, b: Base): Op =
    match op {
      | OpSet(s) => OpSet({ ...s, base: b })
      | _        => op
    }

  type Src = { kind: str, dseq: int, opIdx: int }

  pure val SRC_RELAY: Src  = { kind: "RELAY",  dseq: 0, opIdx: 0 }
  pure val SRC_ABSENT: Src = { kind: "ABSENT", dseq: 0, opIdx: 0 }
  pure def srcPending(d: int, i: int): Src = { kind: "PENDING", dseq: d, opIdx: i }

  type Body = {
    protocolVersion: int,
    writerId: int,
    dseq: int,
    txnId: int,
    attemptNo: int,
    authoredEpoch: int,
    authoredSchemaGen: int,
    ops: List[Op],
    isAbort: bool,
  }

  pure val NO_BODY: Body = {
    protocolVersion: 1, writerId: -1, dseq: -1, txnId: -1, attemptNo: -1,
    authoredEpoch: -1, authoredSchemaGen: -1,
    ops: List(), isAbort: false,
  }

  pure def bodyFieldKeys(b: Body): Set[FieldKey] =
    b.ops.foldl(Set(), (acc, op) => acc.union(opFieldKeys(op)))

  type Outcome =
    | OCommitted
    | ORejected(str)
    | OAborted
    | OMergeRequired
    | OClockSkew
    | OStampTooLow

  pure def outcomeTerminal(o: Outcome): bool =
    match o {
      | OCommitted          => true
      | ORejected(_r)       => true
      | OAborted            => true
      | OMergeRequired      => false
      | OClockSkew          => false
      | OStampTooLow        => false
    }

  pure def outcomeCommitted(o: Outcome): bool =
    match o { | OCommitted => true | _ => false }

  pure def outcomeIsMerge(o: Outcome): bool =
    match o { | OMergeRequired => true | _ => false }

  pure def outcomeIsSkew(o: Outcome): bool =
    match o { | OClockSkew => true | _ => false }

  pure def outcomeIsStampTooLow(o: Outcome): bool =
    match o { | OStampTooLow => true | _ => false }

  type Blob = {
    mergeKey: FieldKey,
    mergePresent: bool,
    mergeHlc: Hlc,
    mergeValue: str,
    relayTime: int,
    opIndex: int,
  }

  pure val NO_BLOB: Blob = {
    mergeKey: NO_FIELD_KEY, mergePresent: false, mergeHlc: NO_HLC,
    mergeValue: "", relayTime: 0, opIndex: -1,
  }

  pure def merge3(o: str, a: str, b: str): str =
    if (a == o) b
    else if (b == o) a
    else if (a == b) a
    else a

  type RKey = { writer: int, dseq: int, attemptNo: int }

  type Receipt = {
    txnId: int,
    hash: int,
    outcome: Outcome,
    terminal: bool,
    outcomeEpoch: int,
    blob: Blob,

    outcomeSeq: int,
  }

  pure val NO_RECEIPT: Receipt = {
    txnId: -1, hash: -1, outcome: OAborted, terminal: false,
    outcomeEpoch: -1, blob: NO_BLOB, outcomeSeq: 0,
  }

  type WriterRec = {

    installation: str,
    epoch: int,
    processedSeq: int,
    ackSeq: int,
    openTxnId: int,
    openAttemptNo: int,
    openAttemptHash: int,
    openRetryCount: int,
    maxCreatedRowSeq: int,
    fence: int,
    retired: bool,
  }

  pure def newWriter(inst: str, epoch: int): WriterRec = {
    installation: inst, epoch: epoch, processedSeq: 0, ackSeq: 0,
    openTxnId: 0, openAttemptNo: -1, openAttemptHash: -1, openRetryCount: 0,
    maxCreatedRowSeq: 0, fence: 0, retired: false,
  }

  type RelayState = {
    epoch: int,
    serverSeq: int,
    tombFloor: int,

    notifyPending: bool,

    schemaHash: int,
    schemaVersion: int,
    schemaGen: int,

    schemaRegistry: int -> { hash: int, firstGen: int },

    schemaPinned: bool,
    pinnedVersion: int,
    safeTime: int,
    gcPaused: bool,
    fields: FieldKey -> FieldRec,
    rows: RowRef -> RowRec,
    writers: int -> WriterRec,
    receipts: RKey -> Receipt,
  }

  pure def hasField(rl: RelayState, k: FieldKey): bool = rl.fields.keys().contains(k)
  pure def hasRow(rl: RelayState, k: RowRef): bool = rl.rows.keys().contains(k)

  type SimState = {
    fields: FieldKey -> FieldRec,
    rows: RowRef -> RowRec,
    maxRowSeq: int,
    changed: bool,
    failed: bool,
    outcome: Outcome,
    blob: Blob,
  }

  pure def simInit(rl: RelayState, maxRowSeq0: int): SimState = {
    fields: rl.fields, rows: rl.rows, maxRowSeq: maxRowSeq0,
    changed: false, failed: false, outcome: OCommitted, blob: NO_BLOB,
  }

  pure def simFail(st: SimState, o: Outcome): SimState =
    { ...st, failed: true, outcome: o }

  pure def applyOp(st: SimState, op: Op, wid: int, sseq: int, safeTime: int): SimState =
    if (st.failed) st else
    match op {

      | OpCreate(c) =>

          if (or { c.row.creator != wid,
                   c.row.cseq <= st.maxRowSeq,
                   st.rows.keys().contains(c.row) })
            simFail(st, ORejected("invalid_row_uid"))
          else
            val newRow: RowRec = {
              live: true, registerHlc: c.hlc,
              tombSeq: 0, tombAtMs: 0, sseq: sseq,
            }

            val nf = c.fields.keys().fold(st.fields, (acc, f) =>
              acc.put({ row: c.row, field: f },
                      { hlc: c.hlc, value: c.fields.get(f), sseq: sseq }))
            { ...st, rows: st.rows.put(c.row, newRow), fields: nf,
                     maxRowSeq: c.row.cseq, changed: true }

      | OpSet(s) =>
          // §8.23: field write only. Does not CAS or mutate liveness / tomb generation.
          val k: FieldKey = { row: s.row, field: s.field }
          if (not(st.rows.keys().contains(s.row)))
            simFail(st, ORejected("missing_row"))
          else
            val present = st.fields.keys().contains(k)
            val cur = if (present) st.fields.get(k) else NO_FIELD
            val adopt = { ...st, changed: true,
                          fields: st.fields.put(k, { hlc: s.hlc, value: s.value, sseq: sseq }) }
            val mergeBlob: Blob = {
              mergeKey: k, mergePresent: present,
              mergeHlc: if (present) cur.hlc else NO_HLC,
              mergeValue: if (present) cur.value else "",
              relayTime: safeTime, opIndex: -1,
            }
            match s.base {

              | BLww =>
                  if (not(present)) adopt
                  else if (hlcGt(s.hlc, cur.hlc)) adopt
                  else if (hlcLt(s.hlc, cur.hlc)) st
                  else if (cur.value == s.value) st
                  else simFail(st, ORejected("hlc_reuse"))

              | BAbsent =>
                  if (present) { ...simFail(st, OMergeRequired), blob: mergeBlob }
                  else adopt

              | BPresent(b) =>
                  if (not(present)) { ...simFail(st, OMergeRequired), blob: mergeBlob }

                  else if (cur.hlc != b.hlc or valHash(cur.value) != b.hash)
                    { ...simFail(st, OMergeRequired), blob: mergeBlob }

                  else if (not(hlcGt(s.hlc, cur.hlc)))
                    { ...simFail(st, OStampTooLow), blob: mergeBlob }
                  else adopt
            }

      | OpDelete(d) =>
          if (not(st.rows.keys().contains(d.row)))
            simFail(st, ORejected("missing_row"))
          else
            val row = st.rows.get(d.row)
            if (hlcGt(d.hlc, row.registerHlc))
              if (rowIsLive(row))

                { ...st, changed: true, rows: st.rows.put(d.row, {
                    ...row, live: false, registerHlc: d.hlc,
                    tombSeq: sseq, tombAtMs: safeTime, sseq: sseq }) }
              else

                { ...st, changed: true, rows: st.rows.put(d.row, {
                    ...row, live: false, registerHlc: d.hlc, sseq: sseq }) }
            else if (d.hlc == row.registerHlc)
              if (not(rowIsLive(row))) st
              else simFail(st, ORejected("hlc_reuse"))
            else st

      | OpRestore(r) =>
          if (not(st.rows.keys().contains(r.row)))
            simFail(st, ORejected("missing_row"))
          else
            val row = st.rows.get(r.row)
            if (hlcGt(r.hlc, row.registerHlc))
              { ...st, changed: true, rows: st.rows.put(r.row, {
                  ...row, live: true, registerHlc: r.hlc,
                  tombSeq: 0, tombAtMs: 0, sseq: sseq }) }
            else if (r.hlc == row.registerHlc)
              if (rowIsLive(row)) st
              else simFail(st, ORejected("hlc_reuse"))
            else st
    }

  pure def simPrefix(rl: RelayState, b: Body, n: int, wid: int,
                     maxRowSeq0: int, sseq: int, safeTime: int): SimState =
    range(0, n).foldl(simInit(rl, maxRowSeq0), (st, i) =>
      if (st.failed) st else applyOp(st, b.ops.nth(i), wid, sseq, safeTime))

  pure def evalAttempt(rl: RelayState, b: Body, wid: int, skew: int,
                       maxRowSeq0: int): SimState =
    val st0 = simInit(rl, maxRowSeq0)
    val sseq = rl.serverSeq + 1

    val skewBad = b.ops.foldl(false, (acc, op) => acc or opHlc(op).wall > rl.safeTime + skew)
    if (skewBad)
      { ...simFail(st0, OClockSkew), blob: { ...NO_BLOB, relayTime: rl.safeTime } }
    else
      range(0, b.ops.length()).foldl(st0, (st, i) =>
        if (st.failed) st
        else
          val st2 = applyOp(st, b.ops.nth(i), wid, sseq, rl.safeTime)
          if (st2.failed) { ...st2, blob: { ...st2.blob, opIndex: i } } else st2)

  // §8.23: a field `set` must not change liveness or tombstone generation.
  // A `set` against a missing row must reject.
  pure def setsPreservedLiveness(rl: RelayState, b: Body, maxRowSeq0: int): bool =
    b.ops.indices().forall(i =>
      match b.ops.nth(i) {
        | OpSet(s) =>
            val st = simPrefix(rl, b, i, b.writerId, maxRowSeq0,
                               rl.serverSeq + 1, rl.safeTime)
            val st2 = applyOp(st, b.ops.nth(i), b.writerId,
                              rl.serverSeq + 1, rl.safeTime)
            if (not(st.rows.keys().contains(s.row)))
              st2.failed
            else
              val pre = st.rows.get(s.row)
              val post = st2.rows.get(s.row)
              and { post.live == pre.live,
                    post.registerHlc == pre.registerHlc,
                    post.tombSeq == pre.tombSeq,
                    post.tombAtMs == pre.tombAtMs }
        | _ => true
      })

  pure def exactBasesWereExact(rl: RelayState, b: Body, maxRowSeq0: int): bool =
    b.ops.indices().forall(i =>
      match b.ops.nth(i) {
        | OpSet(s) =>
            val st = simPrefix(rl, b, i, b.writerId, maxRowSeq0,
                               rl.serverSeq + 1, rl.safeTime)
            val k: FieldKey = { row: s.row, field: s.field }
            val present = st.fields.keys().contains(k)
            match s.base {
              | BPresent(bb) =>
                  and { present, st.fields.get(k).hlc == bb.hlc,
                        valHash(st.fields.get(k).value) == bb.hash }
              | BAbsent => not(present)
              | BLww => true
            }
        | _ => true
      })

  pure def noEqualHlcContradiction(rl: RelayState, b: Body, maxRowSeq0: int): bool =
    b.ops.indices().forall(i =>
      val op = b.ops.nth(i)
      val st = simPrefix(rl, b, i, b.writerId, maxRowSeq0,
                         rl.serverSeq + 1, rl.safeTime)
      match op {
        | OpSet(s) =>
            val k: FieldKey = { row: s.row, field: s.field }
            not(st.fields.keys().contains(k)) or st.fields.get(k).hlc != s.hlc
              or st.fields.get(k).value == s.value
        | OpDelete(d) =>
            not(st.rows.keys().contains(d.row))
              or st.rows.get(d.row).registerHlc != d.hlc
              or not(rowIsLive(st.rows.get(d.row)))
        | OpRestore(r) =>
            not(st.rows.keys().contains(r.row))
              or st.rows.get(r.row).registerHlc != r.hlc
              or rowIsLive(st.rows.get(r.row))
        | OpCreate(_c) => true
      })

  pure def pullCarriesEligible(rl: RelayState, q: PullReq, r: PullResp): bool =
    and {
      rl.fields.keys().forall(k =>
        rl.fields.get(k).sseq <= q.fromSeq
          or (r.fields.keys().contains(k) and r.fields.get(k) == rl.fields.get(k))),
      rl.rows.keys().forall(k =>
        rl.rows.get(k).sseq <= q.fromSeq
          or (r.rows.keys().contains(k) and r.rows.get(k) == rl.rows.get(k))),
    }

  pure def authoritativeSetChanged(pre: RelayState, post: RelayState): bool =
    or {
      pre.fields.keys() != post.fields.keys(),
      pre.rows.keys() != post.rows.keys(),
      post.fields.keys().exists(k =>
        not(pre.fields.keys().contains(k)) or pre.fields.get(k) != post.fields.get(k)),
      post.rows.keys().exists(k =>
        not(pre.rows.keys().contains(k)) or pre.rows.get(k) != post.rows.get(k)),
    }

  pure def oneSeqPerTransaction(pre: RelayState, post: RelayState): bool =
    val changed = authoritativeSetChanged(pre, post)
    and {

      (post.serverSeq != pre.serverSeq) == changed,

      post.serverSeq == pre.serverSeq or post.serverSeq == pre.serverSeq + 1,

      post.fields.keys().forall(k =>
        val s = post.fields.get(k).sseq
        if (not(pre.fields.keys().contains(k)) or pre.fields.get(k) != post.fields.get(k))
          s == post.serverSeq
        else s <= pre.serverSeq),
      post.rows.keys().forall(k =>
        val s = post.rows.get(k).sseq
        if (not(pre.rows.keys().contains(k)) or pre.rows.get(k) != post.rows.get(k))
          s == post.serverSeq
        else s <= pre.serverSeq),
    }

  pure def receiptsImmutable(pre: RelayState, post: RelayState): bool =
    pre.receipts.keys().forall(k =>
      not(post.receipts.keys().contains(k))
        or post.receipts.get(k) == pre.receipts.get(k))

  pure def abortSim(rl: RelayState, maxRowSeq0: int): SimState =
    simFail(simInit(rl, maxRowSeq0), OAborted)

  pure def commitAttempt(rl: RelayState, wid: int, b: Body, hash: int,
                         st: SimState): RelayState =
    val w = rl.writers.get(wid)
    val terminal = outcomeTerminal(st.outcome)
    val sseq = rl.serverSeq + 1
    val rec: Receipt = {
      txnId: b.txnId, hash: hash, outcome: st.outcome, terminal: terminal,
      outcomeEpoch: rl.epoch, blob: st.blob,

      outcomeSeq: if (st.changed and not(st.failed)) sseq else rl.serverSeq,
    }
    val rk: RKey = { writer: wid, dseq: b.dseq, attemptNo: b.attemptNo }
    val w2 =
      if (terminal)

        { ...w, processedSeq: w.processedSeq + 1,
                openTxnId: 0, openAttemptNo: -1, openAttemptHash: -1,
                openRetryCount: 0,
                maxCreatedRowSeq: if (st.failed) w.maxCreatedRowSeq else st.maxRowSeq }
      else

        { ...w, openTxnId: b.txnId, openAttemptNo: b.attemptNo,
                openAttemptHash: hash, openRetryCount: w.openRetryCount + 1 }
    {
      ...rl,

      serverSeq: if (st.changed and not(st.failed)) sseq else rl.serverSeq,

      notifyPending:
        if (st.changed and not(st.failed)) true else rl.notifyPending,
      fields:    if (st.failed) rl.fields else st.fields,
      rows:      if (st.failed) rl.rows   else st.rows,
      writers:   rl.writers.set(wid, w2),
      receipts:  rl.receipts.put(rk, rec),
    }

  type PushReq = {
    sessionId: int,
    requestId: int,
    from: str,
    fence: int,
    hash: int,
    body: Body,

    ackSeq: int,
  }

  type PushResp = {
    sessionId: int,
    requestId: int,
    to: str,
    wid: int,
    dseq: int,
    attemptNo: int,
    hash: int,
    ok: bool,
    err: str,
    receipt: Receipt,
  }

  pure def perr(p: PushReq, e: str): PushResp = {
    sessionId: p.sessionId, requestId: p.requestId, to: p.from,
    wid: p.body.writerId, dseq: p.body.dseq, attemptNo: p.body.attemptNo,
    hash: p.hash, ok: false, err: e, receipt: NO_RECEIPT,
  }

  pure def pok(p: PushReq, r: Receipt): PushResp =
    { ...perr(p, ""), ok: true, receipt: r }

  type Auth = {
    known: bool,
    w: WriterRec,
    epoch: int,
    schemaGen: int,
  }

  pure def authOf(rl: RelayState, wid: int): Auth = {
    known: rl.writers.keys().contains(wid),
    w: if (rl.writers.keys().contains(wid)) rl.writers.get(wid)
       else newWriter("", -1),
    epoch: rl.epoch,
    schemaGen: rl.schemaGen,
  }

  pure def relayPush(rl: RelayState, p: PushReq, rcap: int, wmax: int,
                     skew: int): (RelayState, PushResp) =
    relayPushWith(rl, authOf(rl, p.body.writerId), true, p, rcap, wmax, skew)

  pure def applyAckWatermark(rl: RelayState, wid: int, ack: int): RelayState =
    val w = rl.writers.get(wid)
    { ...rl,
      writers: rl.writers.set(wid, { ...w, ackSeq: ack }),
      receipts: rl.receipts.mapRemoveAll(
        rl.receipts.keys().filter(k => k.writer == wid and k.dseq <= ack)) }

  pure def relayPushWith(rl0: RelayState, auth: Auth, recheckReceipts: bool,
                         p: PushReq, rcap: int, wmax: int,
                         skew: int): (RelayState, PushResp) =
    val b = p.body
    val wid = b.writerId
    val rk: RKey = { writer: wid, dseq: b.dseq, attemptNo: b.attemptNo }
    if (not(auth.known))
      (rl0, perr(p, "unknown_writer"))
    else

      val w = auth.w
      val cw0 = if (rl0.writers.keys().contains(wid)) rl0.writers.get(wid) else w

      val ackValid = and {
        p.ackSeq > 0, p.ackSeq > cw0.ackSeq, p.ackSeq <= cw0.processedSeq,
        p.fence == cw0.fence, not(cw0.retired), cw0.epoch == auth.epoch,
      }
      val rl = if (ackValid) applyAckWatermark(rl0, wid, p.ackSeq) else rl0

      val cw = if (rl.writers.keys().contains(wid)) rl.writers.get(wid) else w

      if (recheckReceipts and rl0.receipts.keys().contains(rk))
        val r = rl0.receipts.get(rk)

        if (r.hash == p.hash) (rl, pok(p, r))

        else (rl, perr(p, "attempt_identity_conflict"))
      else if (w.retired)
        (rl, perr(p, "writer_retired"))
      else if (w.epoch != auth.epoch or b.authoredEpoch != auth.epoch)
        (rl, perr(p, "epoch_mismatch"))
      else if (p.fence != w.fence)
        (rl, perr(p, "stale_fence"))
      else if (b.authoredSchemaGen != auth.schemaGen)
        (rl, perr(p, "schema_mismatch"))
      else if (b.dseq <= w.processedSeq)
        (rl, perr(p, "slot_already_terminal"))
      else if (b.dseq > w.processedSeq + 1)
        (rl, perr(p, "missing_predecessor"))
      else

        val bound = w.openTxnId != 0
        if (bound and b.txnId != w.openTxnId)
          (rl, perr(p, "slot_identity_conflict"))
        else if (bound and b.attemptNo != w.openAttemptNo + 1)
          (rl, perr(p, "invalid_attempt_progression"))

        else if (not(bound) and cw.processedSeq - cw.ackSeq >= wmax)
          (rl, perr(p, "receipt_window_full"))
        else

          val st0 = if (b.isAbort) abortSim(rl, cw.maxCreatedRowSeq)
                    else evalAttempt(rl, b, wid, skew, cw.maxCreatedRowSeq)

          val st = if (w.openRetryCount >= rcap and not(outcomeTerminal(st0.outcome)))
                     { ...st0, failed: true,
                       outcome: ORejected("protocol_retry_cap_exceeded") }
                   else st0
          val rl2 = commitAttempt(rl, wid, b, p.hash, st)
          (rl2, pok(p, rl2.receipts.get(rk)))

  type PullReq = {
    sessionId: int,
    requestId: int,
    from: str,
    epoch: int,
    schemaGen: int,
    fromSeq: int,
  }

  type PullResp = {
    sessionId: int,
    requestId: int,
    to: str,
    ok: bool,
    err: str,
    epoch: int,
    schemaGen: int,
    fromSeq: int,
    throughSeq: int,
    floor: int,
    fields: FieldKey -> FieldRec,
    rows: RowRef -> RowRec,
  }

  pure def relayPull(rl: RelayState, q: PullReq): PullResp =

    val through = rl.serverSeq
    val floor = rl.tombFloor
    val base: PullResp = {
      sessionId: q.sessionId, requestId: q.requestId, to: q.from,
      ok: false, err: "", epoch: rl.epoch, schemaGen: rl.schemaGen,
      fromSeq: q.fromSeq, throughSeq: through, floor: floor,
      fields: Map(), rows: Map(),
    }
    if (q.epoch != rl.epoch) { ...base, err: "epoch_mismatch" }
    else if (q.schemaGen != rl.schemaGen) { ...base, err: "schema_mismatch" }
    else if (q.fromSeq > through) { ...base, err: "cursor_ahead" }

    else if (q.fromSeq < floor) { ...base, err: "cursor_below_tombstone_floor" }
    else

      val fk = rl.fields.keys().filter(k => rl.fields.get(k).sseq > q.fromSeq)
      val rk = rl.rows.keys().filter(k => rl.rows.get(k).sseq > q.fromSeq)
      { ...base, ok: true,
        fields: fk.mapBy(k => rl.fields.get(k)),
        rows: rk.mapBy(k => rl.rows.get(k)) }

  type SchemaVerdict = {
    ok: bool,
    err: str,
    adopt: bool,
    register: bool,
    bumpGen: bool,
  }

  pure val SCHEMA_OK: SchemaVerdict =
    { ok: true, err: "", adopt: false, register: false, bumpGen: false }

  pure def schemaErr(e: str): SchemaVerdict =
    { ok: false, err: e, adopt: false, register: false, bumpGen: false }

  pure def schemaHandshake(rl: RelayState, ver: int, hash: int): SchemaVerdict =
    val bound = rl.schemaRegistry.keys().contains(ver)
    if (bound and rl.schemaRegistry.get(ver).hash != hash)

      schemaErr("schema_hash_mismatch")
    else if (rl.schemaVersion == 0)

      { ...SCHEMA_OK, adopt: true, register: not(bound) }
    else if (ver == rl.schemaVersion)

      SCHEMA_OK
    else if (ver < rl.schemaVersion)

      schemaErr("schema_mismatch")
    else if (rl.schemaPinned)

      schemaErr("schema_upgrade_blocked")
    else

      { ...SCHEMA_OK, adopt: true, register: not(bound), bumpGen: true }

  type SnapReq = {
    sessionId: int, requestId: int, from: str,
    targetEpoch: int, targetGen: int,
  }

  type SnapResp = {
    sessionId: int, requestId: int, to: str,
    epoch: int, schemaGen: int, schemaHash: int,
    throughSeq: int, floor: int,
    fields: FieldKey -> FieldRec,
    rows: RowRef -> RowRec,
  }

  pure def relaySnapshot(rl: RelayState, q: SnapReq): SnapResp = {
    sessionId: q.sessionId, requestId: q.requestId,
    to: q.from, epoch: rl.epoch, schemaGen: rl.schemaGen,
    schemaHash: rl.schemaHash, throughSeq: rl.serverSeq, floor: rl.tombFloor,
    fields: rl.fields, rows: rl.rows,
  }

  type TxnState =
    | TxPending
    | TxTerminal
    | TxFinalized
    | TxQuarantined(str)
    | TxHeld

  pure def txIsOpen(t: TxnState): bool =
    match t { | TxPending => true | _ => false }

  pure def txIsTerminal(t: TxnState): bool =
    match t { | TxTerminal => true | _ => false }

  pure def txIsQuarantined(t: TxnState): bool =
    match t { | TxQuarantined(_r) => true | _ => false }

  pure def txIsHeld(t: TxnState): bool =
    match t { | TxHeld => true | _ => false }

  type DraftOp = {
    kind: str,
    table: str,
    row: RowRef,
    createdIdx: int,
    field: str,
    value: str,
  }

  pure val NO_DRAFT: DraftOp = {
    kind: "", table: "", row: NO_ROW,
    createdIdx: -1, field: "", value: "",
  }

  type OpenCt = {
    open: bool,
    ops: List[DraftOp],
  }

  pure val EMPTY_CT: OpenCt = { open: false, ops: List() }

  type ClientTxn = {

    localId: int,
    logicalId: int,
    dseq: int,
    txnId: int,
    attemptNo: int,
    hashId: int,
    body: Body,

    rebaseAttempts: int,
    skewAttempts: int,
    state: TxnState,

    explicitlyRecovered: bool,

    hasOutcome: bool,
    outcome: Outcome,
    outcomeBlob: Blob,

    outcomeSeq: int,
    lastErr: str,

    latestEvaluatedAttemptNo: int,

    baseSrc: int -> Src,

    classification: str,

    drafts: List[DraftOp],
    deferredMat: bool,
  }

  type ClientState = {
    active: bool,
    installation: str,
    writerId: int,
    fence: int,

    writerEpoch: int,
    sessionId: int,

    paused: bool,
    authorPaused: bool,

    shadowEpoch: int,
    lastServerSeq: int,
    floor: int,
    shadowFields: FieldKey -> FieldRec,
    shadowRows: RowRef -> RowRec,

    appFields: FieldKey -> str,

    nextLocalTxnId: int,
    nextLogicalId: int,
    nextWriterSeq: int,
    nextRowSeq: int,
    txns: int -> ClientTxn,

    ackSeq: int -> int,

    observedFloorHlc: Hlc,
    lastEmittedHlc: Hlc,
    blockedClock: bool,

    knownServerSeq: int,

    lastPullSafeTime: int,

    activePull: int,
    activePush: int,
    activeSnap: int,

    snapTargetEpoch: int,
    snapTargetGen: int,

    mustResync: bool,

    schemaGen: int,
    schemaVersion: int,
    schemaHash: int,
    lastSchemaErr: str,

    openCt: OpenCt,
  }

  pure def emitHlc(c: ClientState, wall: int): Hlc =
    val base = hlcMax(c.observedFloorHlc, c.lastEmittedHlc)
    if (wall > base.wall) { wall: wall, ctr: 0, wr: c.writerId }
    else { wall: base.wall, ctr: base.ctr + 1, wr: c.writerId }

  pure def emitCorrectedHlc(c: ClientState, prev: Hlc, relayTime: int): Hlc =
    val base = hlcMax(c.observedFloorHlc, prev)
    if (relayTime > base.wall) { wall: relayTime, ctr: 0, wr: c.writerId }
    else { wall: base.wall, ctr: base.ctr + 1, wr: c.writerId }

  pure def pullAgreesOnTies(c: ClientState, r: PullResp): bool =
    and {
      r.fields.keys().forall(k =>
        or { not(c.shadowFields.keys().contains(k)),
             c.shadowFields.get(k).hlc != r.fields.get(k).hlc,
             c.shadowFields.get(k).value == r.fields.get(k).value }),
      r.rows.keys().forall(k =>
        or { not(c.shadowRows.keys().contains(k)),
             c.shadowRows.get(k).sseq != r.rows.get(k).sseq,
             c.shadowRows.get(k) == r.rows.get(k) }),
    }

  pure def authoritativeValue(fs: FieldKey -> FieldRec, k: FieldKey): str =
    if (fs.keys().contains(k)) fs.get(k).value else ""

  pure def draftFieldKeys(d: DraftOp): Set[FieldKey] =
    if (d.kind == "create" or d.kind == "set")
      if (d.createdIdx >= 0 or d.row == NO_ROW) Set()
      else Set({ row: d.row, field: d.field })
    else Set()

  pure def openLocalKeys(c: ClientState): Set[FieldKey] =
    c.txns.keys().fold(Set(), (acc, d) =>
      val t = c.txns.get(d)
      val settled = match t.state {
        | TxFinalized => true | TxQuarantined(_r) => true | _ => false }
      if (settled) acc
      else if (txIsHeld(t.state) and t.deferredMat) acc
      else if (txIsHeld(t.state))
        acc.union(t.drafts.foldl(Set(), (a, op) => a.union(draftFieldKeys(op))))
      else acc.union(bodyFieldKeys(t.body)))

  pure def applyPullShadow(c: ClientState, r: PullResp): ClientState =

    val f1 = r.fields.keys().fold(c.shadowFields, (acc, k) =>
      val inc = r.fields.get(k)
      if (not(acc.keys().contains(k))) acc.put(k, inc)
      else if (hlcLt(acc.get(k).hlc, inc.hlc)) acc.put(k, inc)
      else acc)

    val w1 = r.rows.keys().fold(c.shadowRows, (acc, k) =>
      val inc = r.rows.get(k)
      if (not(acc.keys().contains(k))) acc.put(k, inc)
      else if (acc.get(k).sseq < inc.sseq) acc.put(k, inc)
      else acc)

    val purgeable = w1.keys().filter(k =>
      not(w1.get(k).live) and w1.get(k).tombSeq <= r.floor)
    val w3 = w1.mapRemoveAll(purgeable)
    val f4 = f1.mapRemoveAll(f1.keys().filter(k => purgeable.contains(k.row)))

    val a1 = f4.keys().fold(c.appFields, (acc, k) =>
      if (openLocalKeys(c).contains(k)) acc
      else acc.put(k, f4.get(k).value))

    val a2 = a1.mapRemoveAll(a1.keys().filter(k =>
      and { not(f4.keys().contains(k)), not(openLocalKeys(c).contains(k)) }))
    {
      ...c,
      shadowFields: f4,
      shadowRows: w3,
      appFields: a2,
      lastServerSeq: r.throughSeq,
      floor: r.floor,

      observedFloorHlc: f4.keys().fold(c.observedFloorHlc, (h, k) => hlcMax(h, f4.get(k).hlc)),

      knownServerSeq: max(c.knownServerSeq, r.throughSeq),
      activePull: 0,
    }

  pure def applySnapshotShadow(c: ClientState, r: SnapResp): ClientState = {
    ...c,
    shadowEpoch: r.epoch,
    shadowFields: r.fields,
    shadowRows: r.rows,

    appFields: r.fields.keys().fold(
      c.appFields.mapRemoveAll(c.appFields.keys().filter(k =>
        and { not(r.fields.keys().contains(k)),
              not(openLocalKeys(c).contains(k)) })),
      (acc, k) =>
        if (openLocalKeys(c).contains(k)) acc else acc.put(k, r.fields.get(k).value)),
    lastServerSeq: r.throughSeq,

    knownServerSeq: max(c.knownServerSeq, r.throughSeq),
    floor: r.floor,
    schemaGen: r.schemaGen,
    observedFloorHlc:
      if (r.epoch != c.shadowEpoch)

        r.fields.keys().fold(NO_HLC, (h, k) => hlcMax(h, r.fields.get(k).hlc))
      else
        r.fields.keys().fold(c.observedFloorHlc, (h, k) => hlcMax(h, r.fields.get(k).hlc)),
    activeSnap: 0, snapTargetEpoch: -1, snapTargetGen: -1,

    mustResync: false,
  }

  pure def gcCutoff(rl: RelayState, ttl: int): int =
    rl.rows.keys().fold(0, (acc, k) =>
      val r = rl.rows.get(k)
      if (not(rowIsLive(r)) and r.tombAtMs + ttl <= rl.safeTime and r.tombSeq > acc)
        r.tombSeq
      else acc)

  pure def relayGc(rl: RelayState, ttl: int): RelayState =
    val cutoff = gcCutoff(rl, ttl)
    if (rl.gcPaused or cutoff == 0) rl
    else

      val doomed = rl.rows.keys().filter(k =>
        not(rowIsLive(rl.rows.get(k))) and rl.rows.get(k).tombSeq <= cutoff)
      if (doomed.size() == 0) { ...rl, tombFloor: cutoff }
      else
        val rows2 = rl.rows.mapRemoveAll(doomed)
        val fields2 = rl.fields.mapRemoveAll(
          rl.fields.keys().filter(k => doomed.contains(k.row)))

        { ...rl, rows: rows2, fields: fields2,
                 serverSeq: rl.serverSeq + 1, tombFloor: cutoff,
                 notifyPending: true }

  pure def gcDoomed(rl: RelayState, ttl: int): Set[RowRef] =
    val cutoff = gcCutoff(rl, ttl)
    if (rl.gcPaused or cutoff == 0) Set()
    else rl.rows.keys().filter(k =>
      not(rowIsLive(rl.rows.get(k))) and rl.rows.get(k).tombSeq <= cutoff)
}



module weftTests {
  import basicSpells.* from "./basicSpells"
  import weft_types.* from "./weft_types"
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
  ).* from "./weft"

  pure def rowOf(w: int, n: int): RowRef = { table: "t", creator: w, cseq: n }

  val R1: RowRef = rowOf(1, 1)
  val R1b: RowRef = rowOf(1, 2)

  def wr(w: int): WriterRec = relay.writers.get(w)
  def cl(c: str): ClientState = clients.get(c)

  pure def fk(r: RowRef, f: str): FieldKey = { row: r, field: f }
  def relayField(k: FieldKey): FieldRec = relay.fields.get(k)

  def receiptAt(w: int, d: int, a: int): Receipt =
    relay.receipts.get({ writer: w, dseq: d, attemptNo: a })
  def hasReceiptAt(w: int, d: int, a: int): bool =
    relay.receipts.has({ writer: w, dseq: d, attemptNo: a })

  def pushRespHasErr(rid: int, e: str): bool =
    net.pushResps.exists(m => m.requestId == rid and m.err == e)

  run createCommitsAndPullsBackTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .expect(and {
        relay.serverSeq == 1,
        relay.rows.has(R1),
        rowIsLive(relay.rows.get(R1)),
        relayField(fk(R1, "title")).value == "a",
        wr(1).processedSeq == 1,
        wr(1).openTxnId == 0,
        wr(1).maxCreatedRowSeq == 1,
        receiptAt(1, 1, 0).terminal,
      })
      .then(clientAdmitPushRespReq("c1", 1))
      .expect(txIsTerminal(cl("c1").txns.get(1).state))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))
      .expect(and {
        cl("c1").lastServerSeq == 1,
        cl("c1").shadowRows.has(R1),
        cl("c1").shadowFields.get(fk(R1, "title")).value == "a",

        cl("c1").txns.get(1).state == TxFinalized,
        inv_converged,
      })

  run duplicateRequestIsIdempotentTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .expect(relay.serverSeq == 1)
      .then(relayHandlePushReq(1))
      .expect(and {
        relay.serverSeq == 1,
        wr(1).processedSeq == 1,
        relay.receipts.keys().size() == 1,
      })

  run staleFenceCannotExecuteTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(clientClone("c1", "c3"))
      .then(clientHandshake("c3"))
      .expect(wr(1).fence == 2)
      .then(relayHandlePushReq(1))
      .expect(and {
        relay.serverSeq == 0,
        relay.rows.keys().size() == 0,
        wr(1).processedSeq == 0,
        relay.receipts.keys().size() == 0,
        pushRespHasErr(1, "stale_fence"),

        net.pushResps.forall(m => m.sessionId != cl("c3").sessionId),
      })

  run missingPredecessorTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientTxnCreateP("c1", "t", "title", "b", 1000))
      .then(clientSendSlot("c1", 2))
      .then(relayHandlePushReq(1))
      .expect(and {
        pushRespHasErr(1, "missing_predecessor"),
        wr(1).processedSeq == 0,
        relay.receipts.keys().size() == 0,
        relay.rows.keys().size() == 0,
        relay.serverSeq == 0,
      })

  run lowerHlcLosesButCommitsTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))

      .then(clientTxnSetP("c1", R1, "title", "b", 1000))

      .then(tsRelayForceField(fk(R1, "title"), "EMPTY", 1004))
      .expect(relay.serverSeq == 2)
      .then(clientSend("c1"))
      .then(relayHandlePushReq(3))
      .expect(and {

        receiptAt(1, 2, 0).terminal,
        outcomeCommitted(receiptAt(1, 2, 0).outcome),
        wr(1).processedSeq == 2,

        relayField(fk(R1, "title")).value == "EMPTY",
        relay.serverSeq == 2,

        receiptAt(1, 2, 0).outcomeSeq == 2,
        w_losing_candidate,
      })
      .then(clientAdmitPushRespReq("c1", 3))
      .expect(and {
        cl("c1").txns.get(2).outcomeSeq == 2,

        cl("c1").lastServerSeq == 1,
        cl("c1").shadowFields.get(fk(R1, "title")).value == "a",
        cl("c1").txns.get(2).state == TxTerminal,
      })

      .then(clientPull("c1"))
      .then(relayHandlePullReq(4))
      .then(clientApplyPullReq("c1", 4))
      .expect(and {
        cl("c1").lastServerSeq == 2,
        cl("c1").txns.get(2).state == TxFinalized,

        cl("c1").appFields.get(fk(R1, "title")) == "EMPTY",
        inv_overlay_matches_authoritative,
      })

  run hlcReuseIsRejectedTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))

      .then(tsClientRollbackClock("c1"))
      .then(clientTxnSetP("c1", R1, "title", "b", 1000))
      .expect(opHlc(cl("c1").txns.get(2).body.ops.nth(0))
                == relayField(fk(R1, "title")).hlc)
      .then(clientSend("c1"))
      .then(relayHandlePushReq(3))
      .expect(and {
        receiptAt(1, 2, 0).terminal,
        receiptAt(1, 2, 0).outcome == ORejected("hlc_reuse"),
        relayField(fk(R1, "title")).value == "a",

        w_ante_8_9b,
        thm_8_9,
      })

  run eventLogSetIsOrdinaryLwwTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))
      .then(clientTxnSetP("c1", R1, "title", "b", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(3))
      .expect(and {
        outcomeCommitted(receiptAt(1, 2, 0).outcome),
        receiptAt(1, 2, 0).terminal,
        relayField(fk(R1, "title")).value == "b",
      })

  run staleSetCannotCrossDeleteTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))

      .then(clientTxnSetP("c1", R1, "title", "b", 1000))
      .then(tsRelayForceDelete(R1, 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(3))
      .expect(and {
        outcomeCommitted(receiptAt(1, 2, 0).outcome),
        receiptAt(1, 2, 0).terminal,
        wr(1).processedSeq == 2,
        not(rowIsLive(relay.rows.get(R1))),
        relay.rows.get(R1).tombSeq == 2,
        relayField(fk(R1, "title")).value == "b",
        thm_8_23,
      })

      .then(clientAdmitPushRespReq("c1", 3))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(4))
      .then(clientApplyPullReq("c1", 4))
      .then(clientTxnRestoreP("c1", R1, 1004))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(5))
      .expect(and {
        outcomeCommitted(receiptAt(1, 3, 0).outcome),
        rowIsLive(relay.rows.get(R1)),
        relayField(fk(R1, "title")).value == "b",
      })

  run setAfterHardPurgeIsMissingRowTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))

      .then(clientTxnSetP("c1", R1, "title", "b", 1000))
      .then(tsRelayForceDelete(R1, 1000))
      .then(tsRelayForcePurge(R1))
      .expect(not(relay.rows.has(R1)))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(3))
      .expect(and {
        receiptAt(1, 2, 0).outcome == ORejected("missing_row"),
        receiptAt(1, 2, 0).terminal,
        wr(1).processedSeq == 2,
        not(relay.rows.has(R1)),
        w_missing_row,
        inv_conflicts_are_terminal,
      })

      .then(clientAdmitPushRespReq("c1", 3))
      .then(clientSnapshot("c1"))
      .then(relayHandleSnapReq(4))
      .then(clientApplySnapReq("c1", 4))
      .expect(cl("c1").txns.get(2).state == TxQuarantined("rejected"))

  run exactBaseMergeAndRebaseTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "notes", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))

      .then(clientTxnSetP("c1", R1, "notes", "b", 1000))

      .then(tsRelayForceField(fk(R1, "notes"), "EMPTY", 1004))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(3))
      .expect(and {
        receiptAt(1, 2, 0).outcome == OMergeRequired,
        not(receiptAt(1, 2, 0).terminal),
        receiptAt(1, 2, 0).blob.mergePresent,
        receiptAt(1, 2, 0).blob.mergeValue == "EMPTY",
        wr(1).openRetryCount == 1,
      })
      .then(clientAdmitPushRespReq("c1", 3))
      .expect(cl("c1").txns.get(2).latestEvaluatedAttemptNo == 0)
      .then(clientRetryMergeP("c1", 2, "a", 0))
      .expect(and {
        cl("c1").txns.get(2).attemptNo == 1,

        cl("c1").txns.get(2).body.attemptNo == 1,
        cl("c1").txns.get(2).rebaseAttempts == 1,
      })
      .then(clientSend("c1"))
      .then(relayHandlePushReq(4))
      .expect(and {
        receiptAt(1, 2, 1).terminal,
        outcomeCommitted(receiptAt(1, 2, 1).outcome),
        relayField(fk(R1, "notes")).value == "a",
        wr(1).processedSeq == 2,
        wr(1).openTxnId == 0,
      })

  run clientRetryBudgetThenAbortTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "notes", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))
      .then(clientTxnSetP("c1", R1, "notes", "b", 1000))
      .then(tsRelayForceField(fk(R1, "notes"), "EMPTY", 1002))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(3))
      .expect(and { wr(1).openRetryCount == 1,
                    cl("c1").txns.get(2).rebaseAttempts == 0 })
      .then(clientAdmitPushRespReq("c1", 3))
      .then(clientRetryMergeP("c1", 2, "a", 0))
      .expect(cl("c1").txns.get(2).rebaseAttempts == 1)
      .then(tsRelayForceField(fk(R1, "notes"), "NULL", 1004))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(4))
      .expect(wr(1).openRetryCount == 2)
      .then(clientAdmitPushRespReq("c1", 4))
      .then(clientRetryMergeP("c1", 2, "b", 0))
      .expect(and {

        cl("c1").txns.get(2).rebaseAttempts == CLIENT_RETRY_LIMIT,
        cl("c1").txns.get(2).latestEvaluatedAttemptNo == 1,
      })
      .then(tsRelayForceField(fk(R1, "notes"), "a", 1005))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(5))
      .then(clientAdmitPushRespReq("c1", 5))

      .then(clientAbortSlotP("c1", 2))
      .expect(and {
        cl("c1").txns.get(2).body.isAbort,
        cl("c1").txns.get(2).body.attemptNo == 3,
      })
      .then(clientSend("c1"))
      .then(relayHandlePushReq(6))
      .expect(and {
        wr(1).processedSeq == 2,
        wr(1).openTxnId == 0,
        wr(1).openRetryCount == 0,
        relayField(fk(R1, "notes")).value == "a",
        inv_retryable_set_is_narrow,
      })

  run relayRetryCapConvertsToTerminalTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "notes", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))
      .then(clientTxnSetP("c1", R1, "notes", "b", 1000))
      .then(tsRelayForceField(fk(R1, "notes"), "EMPTY", 1002))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(3))
      .then(clientAdmitPushRespReq("c1", 3))
      .then(tsClientRetryIgnoringPolicy("c1", 2, "a"))
      .then(tsRelayForceField(fk(R1, "notes"), "NULL", 1003))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(4))
      .then(clientAdmitPushRespReq("c1", 4))
      .then(tsClientRetryIgnoringPolicy("c1", 2, "b"))
      .then(tsRelayForceField(fk(R1, "notes"), "a", 1004))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(5))
      .expect(and {
        wr(1).openRetryCount == 3,
        wr(1).openRetryCount == R,
        wr(1).processedSeq == 1,
        not(receiptAt(1, 2, 2).terminal),
      })
      .then(clientAdmitPushRespReq("c1", 5))

      .then(tsClientRetryIgnoringPolicy("c1", 2, "b"))
      .then(tsRelayForceField(fk(R1, "notes"), "EMPTY", 1005))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(6))
      .expect(and {

        receiptAt(1, 2, 3).outcome == ORejected("protocol_retry_cap_exceeded"),
        receiptAt(1, 2, 3).terminal,
        wr(1).processedSeq == 2,
        wr(1).openTxnId == 0,
        wr(1).openRetryCount == 0,

        relayField(fk(R1, "notes")).value == "EMPTY",

        inv_retryable_receipts_per_slot,
        inv_receipt_bound,
        inv_retry_budget,
      })

  run finalPermittedAttemptMayStillCommitTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "notes", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))
      .then(clientTxnSetP("c1", R1, "notes", "b", 1000))
      .then(tsRelayForceField(fk(R1, "notes"), "EMPTY", 1002))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(3))
      .then(clientAdmitPushRespReq("c1", 3))
      .then(tsClientRetryIgnoringPolicy("c1", 2, "a"))
      .then(tsRelayForceField(fk(R1, "notes"), "NULL", 1003))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(4))
      .then(clientAdmitPushRespReq("c1", 4))
      .then(tsClientRetryIgnoringPolicy("c1", 2, "b"))
      .then(tsRelayForceField(fk(R1, "notes"), "a", 1004))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(5))
      .expect(wr(1).openRetryCount == R)
      .then(clientAdmitPushRespReq("c1", 5))

      .then(tsClientRetryIgnoringPolicy("c1", 2, "b"))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(6))
      .expect(and {
        outcomeCommitted(receiptAt(1, 2, 3).outcome),
        receiptAt(1, 2, 3).terminal,
        relayField(fk(R1, "notes")).value == "b",
        wr(1).processedSeq == 2,
        wr(1).openTxnId == 0,
        inv_retryable_receipts_per_slot,
      })

  run stampTooLowIsRetryableTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "notes", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))

      .then(tsClientRollbackClock("c1"))
      .then(clientTxnSetP("c1", R1, "notes", "b", 1000))
      .expect(opHlc(cl("c1").txns.get(2).body.ops.nth(0))
                == relayField(fk(R1, "notes")).hlc)
      .then(clientSend("c1"))
      .then(relayHandlePushReq(3))
      .expect(and {

        receiptAt(1, 2, 0).outcome == OStampTooLow,
        not(receiptAt(1, 2, 0).terminal),
        wr(1).openRetryCount == 1,
        wr(1).processedSeq == 1,
        relayField(fk(R1, "notes")).value == "a",
      })
      .then(clientAdmitPushRespReq("c1", 3))
      .then(clientRestampP("c1", 2))
      .expect(and {
        cl("c1").txns.get(2).attemptNo == 1,
        cl("c1").txns.get(2).body.attemptNo == 1,
      })
      .then(clientSend("c1"))
      .then(relayHandlePushReq(4))
      .expect(and {
        outcomeCommitted(receiptAt(1, 2, 1).outcome),
        relayField(fk(R1, "notes")).value == "b",
        wr(1).processedSeq == 2,
      })

  run cloneSlotIdentityConflictTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "notes", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))

      .then(clientClone("c1", "c3"))
      .expect(and { cl("c3").writerId == 1, cl("c3").nextLocalTxnId == 2 })

      .then(clientTxnSetP("c1", R1, "notes", "b", 1000))
      .then(tsRelayForceField(fk(R1, "notes"), "EMPTY", 1004))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(3))
      .expect(and { wr(1).openTxnId != 0, wr(1).openRetryCount == 1 })

      .then(clientTxnCreateP("c3", "t", "title", "b", 1000))
      .expect(and { cl("c3").txns.get(2).dseq == 2,
                    cl("c3").txns.get(2).attemptNo == 0 })
      .then(clientSend("c3"))
      .then(relayHandlePushReq(4))
      .expect(and {
        pushRespHasErr(4, "attempt_identity_conflict"),

        wr(1).openTxnId != 0,
        wr(1).openRetryCount == 1,
        wr(1).processedSeq == 1,
        relay.rows.keys().size() == 1,

        relay.receipts.keys().contains({ writer: 1, dseq: 2, attemptNo: 0 }),
        wr(1).ackSeq == 1,
      })

  run cloneSlotIdentityForgedTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "notes", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))
      .then(clientClone("c1", "c3"))
      .then(clientTxnSetP("c1", R1, "notes", "b", 1000))
      .then(tsRelayForceField(fk(R1, "notes"), "EMPTY", 1004))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(3))
      .then(clientAdmitPushRespReq("c1", 3))
      .expect(cl("c1").txns.get(2).latestEvaluatedAttemptNo == 0)

      .then(clientTxnCreateP("c3", "t", "title", "b", 1000))
      .then(tsClientForgeAttempt("c3", 2, 1))
      .expect(cl("c3").txns.get(2).txnId != cl("c1").txns.get(2).txnId)
      .then(clientSendSlot("c3", 2))
      .then(relayHandlePushReq(4))
      .expect(and {
        pushRespHasErr(4, "slot_identity_conflict"),
        wr(1).openTxnId == cl("c1").txns.get(2).txnId,
        wr(1).openRetryCount == 1,
        wr(1).processedSeq == 1,
        not(hasReceiptAt(1, 2, 1)),
        relay.rows.keys().size() == 1,
      })

  run clockSkewRepairTest =
    init
      .then(clientHandshake("c1"))

      .then(clientTxnCreateP("c1", "t", "title", "a", 1020))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .expect(and {
        receiptAt(1, 1, 0).outcome == OClockSkew,
        not(receiptAt(1, 1, 0).terminal),
        receiptAt(1, 1, 0).blob.relayTime == 1000,
        relay.rows.keys().size() == 0,

        wr(1).processedSeq == 0,
      })
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientSetFullyPausedP("c1", true))
      .then(clientSkewRepair("c1"))
      .expect(and {
        cl("c1").fence == 2,
        wr(1).fence == 2,
        cl("c1").txns.get(1).attemptNo == 1,
        cl("c1").txns.get(1).body.attemptNo == 1,
        cl("c1").txns.get(1).skewAttempts == 1,

        opHlc(cl("c1").txns.get(1).body.ops.nth(0)).wall <= 1000,
      })
      .then(clientSetPausedP("c1", false))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(2))
      .expect(and {
        outcomeCommitted(receiptAt(1, 1, 1).outcome),
        relay.rows.has(R1),
      })

  run tombstoneGcAndFloorTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))
      .then(clientTxnDeleteP("c1", R1, 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(3))
      .expect(and {
        not(rowIsLive(relay.rows.get(R1))),
        relay.rows.get(R1).tombSeq == 2,
        relay.rows.get(R1).tombAtMs == 1000,

        relay.rows.get(R1).registerHlc.wall == 1000,
        relay.fields.has(fk(R1, "title")),
      })
      .then(clientAdmitPushRespReq("c1", 3))

      .then(clientPull("c1"))
      .then(relayHandlePullReq(4))
      .then(clientApplyPullReq("c1", 4))
      .expect(and { cl("c1").lastServerSeq == 2,
                    cl("c1").shadowRows.get(R1).tombSeq == 2 })
      .then(relayTick)
      .then(relayGcStep)
      .expect(and {
        not(relay.rows.has(R1)),
        not(relay.fields.has(fk(R1, "title"))),
        relay.tombFloor == 2,
        relay.serverSeq == 3,
        inv_tombstone_floor,
      })
      .then(clientPull("c1"))
      .then(relayHandlePullReq(5))
      .then(clientApplyPullReq("c1", 5))
      .expect(and {

        not(cl("c1").shadowRows.has(R1)),
        not(cl("c1").shadowFields.has(fk(R1, "title"))),
        cl("c1").floor == 2,
        inv_converged,

        net.pullResps.exists(m => m.requestId == 2),
        net.pullResps.filter(m => m.requestId == 2)
                     .forall(m => m.requestId != cl("c1").activePull),
      })

  run laterRestoreWinsTest =
    init
      .then(clientHandshake("c1"))
      .then(clientHandshake("c2"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))

      .then(clientTxnDeleteP("c1", R1, 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(3))
      .then(clientAdmitPushRespReq("c1", 3))
      .expect(and {
        not(rowIsLive(relay.rows.get(R1))),
        outcomeCommitted(receiptAt(1, 2, 0).outcome),
      })

      .then(clientTxnRestoreP("c2", R1, 1004))
      .then(clientSend("c2"))
      .then(relayHandlePushReq(4))
      .expect(and {
        outcomeCommitted(receiptAt(2, 1, 0).outcome),
        receiptAt(2, 1, 0).terminal,
        rowIsLive(relay.rows.get(R1)),
        relay.rows.get(R1).registerHlc.wall == 1004,
      })

  run atomicMultiOpTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(2))
      .then(clientAdmitPushRespReq("c1", 2))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(3))
      .then(clientApplyPullReq("c1", 3))
      .expect(cl("c1").shadowRows.keys().size() == 2)
      .then(clientAck("c1"))
      .then(clientTxnMultiP("c1", R1, R1b, "title", "b", 1000))

      .then(tsRelayForceDelete(R1b, 1004))
      .then(tsRelayForcePurge(R1b))
      .expect(not(relay.rows.has(R1b)))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(4))
      .expect(and {
        receiptAt(1, 3, 0).outcome == ORejected("missing_row"),
        receiptAt(1, 3, 0).terminal,

        relayField(fk(R1, "title")).value == "a",
      })

      .then(clientAdmitPushRespReq("c1", 4))
      .then(clientSnapshot("c1"))
      .then(relayHandleSnapReq(5))
      .then(clientApplySnapReq("c1", 5))
      .expect(cl("c1").txns.get(3).state == TxQuarantined("rejected"))

  run provenUnprocessedRecoveryTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .expect(net.pushes.exists(m => m.body.writerId == 1 and m.body.dseq == 1))
      .then(clientSetPausedP("c1", true))
      .then(clientFencedStatusScan("c1"))
      .expect(and {

        cl("c1").fence == 2,
        cl("c1").txns.get(1).classification == "PROVEN_UNPROCESSED",
        ghost.proofs.size() == 1,
        inv_fence_revokes_transmitted_copies,
      })

      .then(relayHandlePushReq(1))
      .expect(and {
        relay.serverSeq == 0,
        relay.receipts.keys().size() == 0,
        pushRespHasErr(1, "stale_fence"),
        inv_fence_revokes_transmitted_copies,
        inv_no_executable_stale_copy,
      })
      .then(clientRetireWriter("c1"))
      .expect(and { wr(1).retired, not(cl("c1").active) })
      .then(clientNewWriter("c1"))
      .expect(and {
        cl("c1").writerId == 3,
        cl("c1").nextWriterSeq == 1,

        cl("c1").nextLocalTxnId == 2,
        cl("c1").txns.get(1).body.writerId == 1,
        cl("c1").nextRowSeq == 1,
        cl("c1").lastEmittedHlc == NO_HLC,
      })
      .then(clientHandshake("c1"))
      .then(clientInboxUnresolvedP("c1", 1))
      .expect(and {

        cl("c1").txns.get(1).body.writerId == 1,
        cl("c1").txns.get(1).body.dseq == 1,
        txIsQuarantined(cl("c1").txns.get(1).state),
        not(cl("c1").txns.keys().contains(2)),
        cl("c1").nextLocalTxnId == 2,
        cl("c1").nextWriterSeq == 1,
        not(relay.rows.has(R1)),
        not(relay.rows.has(rowOf(3, 1))),
        thm_8_18,
      })
      .then(clientRecoverAmbiguousP("c1", 1, 1000))
      .expect(and {
        cl("c1").txns.get(1).explicitlyRecovered,
        cl("c1").txns.get(2).body.writerId == 3,
        cl("c1").txns.get(2).body.dseq == 1,
        cl("c1").txns.get(2).logicalId != cl("c1").txns.get(1).logicalId,
        opRow(cl("c1").txns.get(2).body.ops.nth(0)) == rowOf(3, 1),
      })
      .then(clientSend("c1"))
      .then(relayHandlePushReq(2))
      .expect(and {
        relay.rows.has(rowOf(3, 1)),
        not(relay.rows.has(R1)),
        wr(3).processedSeq == 1,
      })

  run doomedTransactionAbortedBeforeSendTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))

      .then(clientTxnSetP("c1", R1, "title", "b", 1000))
      .expect(not(net.pushes.exists(m => m.body.dseq == 2)))

      .then(clientSetPausedP("c1", true))
      .then(clientFencedStatusScan("c1"))
      .expect(and {
        cl("c1").txns.get(2).classification == "PROVEN_UNPROCESSED",
        cl("c1").fence == 2,
      })
      .then(clientSetPausedP("c1", false))
      .then(clientHandshake("c1"))

      .then(tsRelayForceDelete(R1, 1004))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(3))
      .then(clientApplyPullReq("c1", 3))
      .expect(and {
        not(rowIsLive(cl("c1").shadowRows.get(R1))),
        not(doomedAgainstShadow(cl("c1"), cl("c1").txns.get(2))),
      })
      .then(relayTick)
      .then(relayGcStep)
      .then(clientPull("c1"))
      .then(relayHandlePullReq(4))
      .then(clientApplyPullReq("c1", 4))
      .expect(and {
        not(cl("c1").shadowRows.has(R1)),
        doomedAgainstShadow(cl("c1"), cl("c1").txns.get(2)),
      })

      .then(clientAbortDoomedP("c1", 2))
      .expect(cl("c1").txns.get(2).body.isAbort)
      .then(clientSend("c1"))
      .then(relayHandlePushReq(5))
      .expect(and {

        receiptAt(1, 2, 0).outcome == OAborted,
        receiptAt(1, 2, 0).terminal,
        wr(1).processedSeq == 2,
        wr(1).openTxnId == 0,
        not(relay.rows.has(R1)),
      })

      .then(clientAdmitPushRespReq("c1", 5))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(6))
      .then(clientApplyPullReq("c1", 6))
      .expect(cl("c1").txns.get(2).state == TxQuarantined("rejected"))

  run epochReplacementQuarantinesTest =
    init
      .then(clientHandshake("c1"))
      .then(relayTakeBackup)
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .expect(relay.rows.has(R1))
      .then(clientAdmitPushRespReq("c1", 1))

      .then(relayRestoreBackup)
      .expect(and {
        relay.epoch == 2,
        not(relay.rows.has(R1)),
        relay.receipts.keys().size() == 0,
        wr(1).epoch == 1,
      })
      .then(clientSnapshot("c1"))
      .then(relayHandleSnapReq(2))
      .then(clientApplySnapReq("c1", 2))
      .expect(and {
        cl("c1").shadowEpoch == 2,
        cl("c1").shadowRows.keys().size() == 0,

        cl("c1").txns.get(1).classification == "HISTORICALLY_AMBIGUOUS",

        cl("c1").txns.get(1).state == TxQuarantined("lineage_uncertain"),
        inv_ambiguous_quarantined,
      })

  run epochReplacementRevertsOverlayTest =
    init
      .then(clientHandshake("c1"))
      .then(relayTakeBackup)
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))
      .then(clientTxnSetP("c1", R1, "notes", "EMPTY", 1000))
      .expect(cl("c1").appFields.get(fk(R1, "notes")) == "EMPTY")
      .then(relayRestoreBackup)
      .then(clientSnapshot("c1"))
      .then(relayHandleSnapReq(3))
      .then(clientApplySnapReq("c1", 3))
      .expect(and {
        cl("c1").shadowEpoch == 2,
        cl("c1").txns.get(2).classification == "HISTORICALLY_AMBIGUOUS",
        cl("c1").txns.get(2).state == TxQuarantined("lineage_uncertain"),
        not(cl("c1").appFields.keys().contains(fk(R1, "notes"))),
        inv_ambiguous_quarantined,
      })
      .then(clientNewWriter("c1"))
      .expect(and {
        cl("c1").active,
        cl("c1").shadowEpoch == relay.epoch,
        cl("c1").lastServerSeq == relay.serverSeq,
        not(cl("c1").appFields.keys().contains(fk(R1, "notes"))),
        inv_overlay_matches_authoritative,
      })

  run ambiguousIntentExplicitlyRecoveredTest =
    epochReplacementQuarantinesTest

      .then(clientNewWriter("c1"))
      .then(clientHandshake("c1"))
      .expect(and { cl("c1").writerId != 1, cl("c1").fence > 0 })
      .then(clientRecoverAmbiguousP("c1", 1, 1000))
      .expect(and {

        cl("c1").txns.get(1).explicitlyRecovered,
        cl("c1").txns.get(1).state == TxFinalized,

        cl("c1").txns.get(2).logicalId != cl("c1").txns.get(1).logicalId,

        cl("c1").txns.get(2).body.ops.nth(0).opRow().creator == cl("c1").writerId,
        cl("c1").txns.get(2).body.ops.nth(0).opRow() != R1,
        w_ambiguous_recovered,

        inv_ambiguous_quarantined,
      })

  run receiptWindowFullTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(2))
      .then(clientAdmitPushRespReq("c1", 2))
      .expect(and { wr(1).processedSeq == 2, wr(1).ackSeq == 0,
                    wr(1).processedSeq - wr(1).ackSeq == W })

      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(3))
      .expect(and {
        pushRespHasErr(3, "receipt_window_full"),
        not(hasReceiptAt(1, 3, 0)),
        wr(1).processedSeq == 2,
        relay.rows.keys().size() == 2,
      })

      .then(clientPull("c1"))
      .then(relayHandlePullReq(4))
      .then(clientApplyPullReq("c1", 4))
      .then(clientAck("c1"))
      .expect(and { wr(1).ackSeq == 2,
                    wr(1).processedSeq - wr(1).ackSeq < W })
      .then(clientSend("c1"))
      .then(relayHandlePushReq(5))
      .expect(and {
        wr(1).processedSeq == 3,
        relay.rows.keys().size() == 3,
        inv_ack_window,
        inv_receipt_bound,
      })

  run cursorBelowFloorForcesSnapshotTest =
    init
      .then(clientHandshake("c1"))

      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1")).then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1")).then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2)).then(clientAck("c1"))
      .then(clientTxnDeleteP("c1", R1, 1000))
      .then(clientSend("c1")).then(relayHandlePushReq(3))
      .then(clientAdmitPushRespReq("c1", 3))
      .then(clientPull("c1")).then(relayHandlePullReq(4))
      .then(clientApplyPullReq("c1", 4)).then(clientAck("c1"))
      .expect(and { cl("c1").lastServerSeq == 2, relay.serverSeq == 2,
                    relay.rows.get(R1).tombSeq == 2 })

      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1")).then(relayHandlePushReq(5))
      .then(clientAdmitPushRespReq("c1", 5))
      .then(clientTxnDeleteP("c1", R1b, 1000))
      .then(clientSend("c1")).then(relayHandlePushReq(6))
      .then(clientAdmitPushRespReq("c1", 6))
      .then(relayTick).then(relayGcStep)
      .expect(and { relay.tombFloor == 4, cl("c1").lastServerSeq == 2 })

      .then(clientPull("c1")).then(relayHandlePullReq(7))
      .expect(net.pullResps.exists(r =>
        r.requestId == 7 and not(r.ok)
          and r.err == "cursor_below_tombstone_floor"))
      .then(clientAdmitPullErrorReq("c1", 7))
      .expect(and { cl("c1").mustResync, cl("c1").activePull == 0,
                    w_below_floor_refused })

      .then(clientSnapshot("c1")).then(relayHandleSnapReq(8))
      .then(clientApplySnapReq("c1", 8))
      .expect(and { not(cl("c1").mustResync),

                    cl("c1").lastServerSeq == 5,
                    cl("c1").floor == 4,
                    inv_below_floor_needs_snapshot })

  run cursorAtFloorAdmitsAndDropsTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1")).then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientTxnDeleteP("c1", R1, 1000))
      .then(clientSend("c1")).then(relayHandlePushReq(2))
      .then(clientAdmitPushRespReq("c1", 2))

      .then(clientPull("c1")).then(relayHandlePullReq(3))
      .then(clientApplyPullReq("c1", 3)).then(clientAck("c1"))
      .expect(and { cl("c1").lastServerSeq == 2,
                    cl("c1").shadowRows.has(R1),
                    not(rowIsLive(cl("c1").shadowRows.get(R1))) })
      .then(relayTick).then(relayGcStep)
      .expect(and { relay.tombFloor == 2, not(relay.rows.has(R1)) })

      .then(clientPull("c1")).then(relayHandlePullReq(4))
      .expect(net.pullResps.exists(r => r.requestId == 4 and r.ok))
      .then(clientApplyPullReq("c1", 4))
      .expect(and { not(cl("c1").mustResync),

                    not(cl("c1").shadowRows.has(R1)),
                    cl("c1").floor == 2,
                    inv_below_floor_needs_snapshot,
                    inv_converged })

  run restoreBeforeFloorTest =
    init
      .then(clientHandshake("c1"))

      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1")).then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1")).then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2)).then(clientAck("c1"))
      .then(clientTxnDeleteP("c1", R1, 1000))
      .then(clientSend("c1")).then(relayHandlePushReq(3))
      .then(clientAdmitPushRespReq("c1", 3))
      .then(clientPull("c1")).then(relayHandlePullReq(4))
      .then(clientApplyPullReq("c1", 4)).then(clientAck("c1"))
      .expect(and { relay.rows.get(R1).tombSeq == 2,
                    cl("c1").shadowRows.get(R1).tombSeq == 2 })

      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1")).then(relayHandlePushReq(5))
      .then(clientAdmitPushRespReq("c1", 5))
      .then(clientPull("c1")).then(relayHandlePullReq(6))
      .then(clientApplyPullReq("c1", 6)).then(clientAck("c1"))
      .then(clientTxnDeleteP("c1", R1b, 1000))
      .then(clientSend("c1")).then(relayHandlePushReq(7))
      .then(clientAdmitPushRespReq("c1", 7))
      .then(clientPull("c1")).then(relayHandlePullReq(8))
      .then(clientApplyPullReq("c1", 8)).then(clientAck("c1"))
      .expect(and { cl("c1").lastServerSeq == 4,
                    relay.rows.get(R1b).tombSeq == 4 })

      .then(clientTxnRestoreP("c1", R1, 1000))
      .then(clientSend("c1")).then(relayHandlePushReq(9))
      .then(clientAdmitPushRespReq("c1", 9))
      .expect(and { rowIsLive(relay.rows.get(R1)),
                    relay.rows.get(R1).tombSeq == 0,
                    relay.serverSeq == 5 })

      .then(relayTick).then(relayGcStep)
      .expect(and { relay.tombFloor == 4, not(relay.rows.has(R1b)) })

      .then(clientPull("c1")).then(relayHandlePullReq(10))
      .then(clientApplyPullReq("c1", 10))
      .expect(and {

        cl("c1").shadowRows.has(R1),
        rowIsLive(cl("c1").shadowRows.get(R1)),
        cl("c1").shadowFields.get(fk(R1, "title")).value == "a",

        not(cl("c1").shadowRows.has(R1b)),
        cl("c1").floor == 4,

        w_ante_8_16,
        thm_8_16,
        inv_converged,
      })

  run siblingRetryBranchTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "notes", "a", 1000))
      .then(clientSend("c1")).then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1")).then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))
      .then(clientTxnSetP("c1", R1, "notes", "a", 1000))
      .then(tsRelayForceField(fk(R1, "notes"), "EMPTY", 1002))
      .then(clientSend("c1")).then(relayHandlePushReq(3))
      .then(clientAdmitPushRespReq("c1", 3))
      .expect(and { cl("c1").txns.get(2).latestEvaluatedAttemptNo == 0,
                    wr(1).openAttemptNo == 0 })

      .then(clientRetryMergeP("c1", 2, "a", 0))
      .then(tsRelayForceField(fk(R1, "notes"), "NULL", 1004))
      .then(clientSend("c1")).then(relayHandlePushReq(4))
      .expect(and {
        wr(1).openAttemptNo == 1,
        wr(1).openRetryCount == 2,
      })

      .then(tsClientForgeBranch("c1", 2, 3))
      .expect(cl("c1").txns.get(2).txnId == wr(1).openTxnId)
      .then(clientSend("c1")).then(relayHandlePushReq(5))
      .expect(and {
        pushRespHasErr(5, "invalid_attempt_progression"),
        not(hasReceiptAt(1, 2, 3)),
        wr(1).openAttemptNo == 1,
        wr(1).openRetryCount == 2,
        wr(1).processedSeq == 1,
        thm_8_35,
      })

  run exactBaseAbaTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "notes", "a", 1000))
      .then(clientSend("c1")).then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1")).then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))

      .then(clientTxnSetP("c1", R1, "notes", "EMPTY", 1000))

      .then(tsRelayForceField(fk(R1, "notes"), "NULL", 1002))
      .then(tsRelayForceField(fk(R1, "notes"), "a", 1004))
      .expect(and { relayField(fk(R1, "notes")).value == "a",
                    relayField(fk(R1, "notes")).hlc.wall == 1004 })
      .then(clientSend("c1")).then(relayHandlePushReq(3))
      .expect(and {

        receiptAt(1, 2, 0).outcome == OMergeRequired,
        not(receiptAt(1, 2, 0).terminal),
        relayField(fk(R1, "notes")).value == "a",
        relayField(fk(R1, "notes")).hlc.wall == 1004,
        thm_8_22,
      })

  run deleteWhileDeletedKeepsGenerationTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1")).then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1")).then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))
      .then(clientTxnDeleteP("c1", R1, 1000))
      .then(clientSend("c1")).then(relayHandlePushReq(3))
      .expect(and { relay.rows.get(R1).tombSeq == 2,
                    relay.rows.get(R1).tombAtMs == 1000 })

      .then(relayTick)
      .then(tsRelayForceDelete(R1, 1004))
      .expect(and {
        not(rowIsLive(relay.rows.get(R1))),
        relay.rows.get(R1).registerHlc.wall == 1004,
        relay.rows.get(R1).sseq == 3,
        relay.rows.get(R1).tombSeq == 2,
        relay.rows.get(R1).tombAtMs == 1000,
        thm_8_26,
        thm_8_28,
      })

  run snapshotKeepsPendingCreateTest =
    init
      .then(clientHandshake("c1"))

      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSetPausedP("c1", true))
      .then(clientFencedStatusScan("c1"))
      .expect(cl("c1").txns.get(1).classification == "PROVEN_UNPROCESSED")
      .then(clientSetPausedP("c1", false))
      .then(clientHandshake("c1"))
      .then(clientSnapshot("c1")).then(relayHandleSnapReq(1))
      .then(clientApplySnapReq("c1", 1))
      .expect(and {

        cl("c1").shadowRows.keys().size() == 0,
        cl("c1").shadowEpoch == relay.epoch,

        txIsOpen(cl("c1").txns.get(1).state),
        cl("c1").txns.get(1).classification == "PROVEN_UNPROCESSED",
        thm_8_18,
      })

  run writerRotationKeepsBothRecordsTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .expect(and { cl("c1").txns.get(1).localId == 1,
                    cl("c1").txns.get(1).body.writerId == 1,
                    cl("c1").txns.get(1).body.dseq == 1 })
      .then(clientSetPausedP("c1", true))
      .then(clientFencedStatusScan("c1"))
      .then(clientRetireWriter("c1"))
      .then(clientNewWriter("c1"))
      .then(clientHandshake("c1"))

      .expect(and { cl("c1").writerId == 3, cl("c1").nextWriterSeq == 1 })
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .expect(and {

        cl("c1").txns.keys().size() == 2,
        cl("c1").txns.get(1).localId == 1,
        cl("c1").txns.get(2).localId == 2,

        cl("c1").txns.get(1).body.writerId == 1,
        cl("c1").txns.get(1).body.dseq == 1,
        cl("c1").txns.get(2).body.writerId == 3,
        cl("c1").txns.get(2).body.dseq == 1,
        inv_local_identity_independent,
      })

  run oldWriterRecordNotTransmittedTest =
    init
      .then(clientHandshake("c1"))

      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .expect(cl("c1").txns.get(1).classification == "")
      .then(clientRetireWriter("c1"))
      .then(clientNewWriter("c1"))
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))

      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .expect(and {
        net.pushes.forall(m => m.body.writerId == 3),
        relay.rows.has(rowOf(3, 1)),
        not(relay.rows.has(R1)),
        wr(3).processedSeq == 1,
        wr(1).processedSeq == 0,
        inv_only_current_writer_transmits,
      })

  run pendingDependencyBlocksLocalGcTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "notes", "a", 1000))

      .then(clientTxnSetPendingP("c1",
              { dseq: 1, opIdx: 0, row: R1,
                hlc: opHlc(cl("c1").txns.get(1).body.ops.nth(0)) },
              "notes", "b", 1000))
      .expect(and {
        cl("c1").txns.get(2).baseSrc.get(0).kind == "PENDING",
        cl("c1").txns.get(2).baseSrc.get(0).dseq == 1,
      })

      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))
      .expect(and {
        txSettled(cl("c1").txns.get(1)),

        pendingTargets(cl("c1")).contains(1),
        cl("c1").txns.keys().contains(1),
        inv_pending_targets_retained,

        thm_8_25,
      })

  run inboxRecoverableSetDoesNotRewriteDependentsTest =
    init
      .then(clientHandshake("c1"))

      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))

      .then(clientTxnSetPendingP("c1",
              { dseq: 1, opIdx: 0, row: R1,
                hlc: opHlc(cl("c1").txns.get(1).body.ops.nth(0)) },
              "title", "b", 1000))
      .expect(and {
        opRow(cl("c1").txns.get(2).body.ops.nth(0)) == R1,
      })
      .then(clientSetPausedP("c1", true))
      .then(clientFencedStatusScan("c1"))
      .expect(and { cl("c1").txns.get(1).classification == "PROVEN_UNPROCESSED",
                    cl("c1").txns.get(2).classification == "PROVEN_UNPROCESSED" })
      .then(clientSetPausedP("c1", false))
      .then(clientRetireWriter("c1"))
      .then(clientNewWriter("c1"))
      .then(clientHandshake("c1"))
      .then(clientInboxRecoverableSetP("c1"))
      .expect(and {
        txIsQuarantined(cl("c1").txns.get(1).state),
        txIsQuarantined(cl("c1").txns.get(2).state),
        not(cl("c1").txns.keys().contains(3)),
        cl("c1").nextWriterSeq == 1,
        recoverSafe(cl("c1").txns.get(1), cl("c1")),
        not(recoverSafe(cl("c1").txns.get(2), cl("c1"))),
        thm_8_18,
      })
      .then(clientRecoverAmbiguousP("c1", 1, 1000))
      .expect(and {
        cl("c1").txns.get(3).body.writerId == 3,
        cl("c1").txns.get(3).logicalId != cl("c1").txns.get(1).logicalId,
        opRow(cl("c1").txns.get(3).body.ops.nth(0)) == rowOf(3, 1),
        not(recoverSafe(cl("c1").txns.get(2), cl("c1"))),
        inv_local_identity_independent,
      })

  run authorityRereadOnCommitTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))

      .then(relayPreparePushReq(1))
      .expect(net.prepared.exists(e =>
        and { e.req.requestId == 1, e.auth.w.fence == 1 }))

      .then(clientClone("c1", "c3"))
      .then(clientHandshake("c3"))
      .expect(wr(1).fence == 2)

      .then(relayCommitPushReq(1))
      .expect(and {
        pushRespHasErr(1, "stale_fence"),
        relay.serverSeq == 0,
        relay.receipts.keys().size() == 0,
        wr(1).processedSeq == 0,
        thm_8_4,
      })

  run staleAuthorityIsDetectedTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayPreparePushReq(1))
      .then(clientClone("c1", "c3"))
      .then(clientHandshake("c3"))
      .expect(and { wr(1).fence == 2, thm_8_4 })

      .then(tsRelayCommitStaleReq(1))
      .expect(and {

        relay.serverSeq == 1,
        relay.rows.has(R1),
        wr(1).processedSeq == 1,

        ghost.thm.staleFenceExecuted,
        not(thm_8_4),
      })

  run duplicateRepeatsLookupUnderLockTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))

      .then(relayPreparePushReq(1))
      .expect(net.prepared.exists(e =>
        and { e.req.requestId == 1, not(e.sawReceipt) }))

      .then(relayCommitPushReq(1))
      .expect(and { relay.serverSeq == 1, relay.rows.has(R1),
                    receiptAt(1, 1, 0).terminal })

      .then(relayCommitPushReq(1))
      .expect(and {
        relay.serverSeq == 1,
        relay.receipts.keys().size() == 1,
        wr(1).processedSeq == 1,
        thm_8_2,
      })

  run duplicateWithoutRelookupIsDetectedTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayPreparePushReq(1))
      .then(relayCommitPushReq(1))
      .expect(and { relay.serverSeq == 1, thm_8_2 })

      .then(tsRelayCommitStaleReq(1))
      .expect(and {

        receiptAt(1, 1, 0).outcome == ORejected("invalid_row_uid"),
        relay.serverSeq == 1,
        relay.rows.keys().size() == 1,

        ghost.thm.duplicateExecuted,
        ghost.thm.receiptMutated,
        not(thm_8_2),
      })

  run schemaHandshakeTableTest =
    init
      .expect(and { relay.schemaVersion == 1, relay.schemaHash == 1,
                    relay.schemaGen == 1 })

      .then(clientSchemaHandshakeP("c1", 1, 1))
      .expect(and {
        cl("c1").lastSchemaErr == "",
        relay.schemaVersion == 1, relay.schemaHash == 1, relay.schemaGen == 1,
      })

      .then(clientSchemaHandshakeP("c1", 1, 2))
      .expect(and {
        cl("c1").lastSchemaErr == "schema_hash_mismatch",
        relay.schemaVersion == 1, relay.schemaHash == 1, relay.schemaGen == 1,
        inv_schema_version_binds_one_hash,
      })

      .then(clientSchemaHandshakeP("c2", 2, 2))
      .expect(and {
        cl("c2").lastSchemaErr == "",
        relay.schemaVersion == 2, relay.schemaHash == 2,
        relay.schemaGen == 2,
        cl("c2").schemaGen == 2,
        inv_schema_generation_monotone,
      })

      .then(clientSchemaHandshakeP("c1", 1, 1))
      .expect(and {
        cl("c1").lastSchemaErr == "schema_mismatch",
        relay.schemaVersion == 2, relay.schemaHash == 2, relay.schemaGen == 2,
      })

  run schemaAdoptedOnFreshScopeTest =
    init
      .then(tsRelayClearSchema)
      .expect(relay.schemaVersion == 0)
      .then(clientSchemaHandshakeP("c1", 2, 2))
      .expect(and {
        relay.schemaVersion == 2, relay.schemaHash == 2,
        relay.schemaGen == 1,
        cl("c1").lastSchemaErr == "",
      })

  run schemaGenerationFencesInFlightTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .expect(cl("c1").txns.get(1).body.authoredSchemaGen == 1)

      .then(clientSchemaHandshakeP("c2", 2, 2))
      .expect(relay.schemaGen == 2)
      .then(relayHandlePushReq(1))
      .expect(and {

        pushRespHasErr(1, "schema_mismatch"),
        relay.serverSeq == 0,
        relay.receipts.keys().size() == 0,
        wr(1).processedSeq == 0,
        inv_schema_generation_fencing,
      })

  run schemaOldGenerationReceiptStillRetrievableTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .expect(and { receiptAt(1, 1, 0).terminal, relay.serverSeq == 1 })
      .then(clientSchemaHandshakeP("c2", 2, 2))
      .expect(relay.schemaGen == 2)

      .then(relayHandlePushReq(1))
      .expect(and {
        net.pushResps.exists(m =>
          and { m.requestId == 1, m.ok, m.receipt.terminal,
                outcomeCommitted(m.receipt.outcome) }),
        relay.serverSeq == 1,
        relay.receipts.keys().size() == 1,
        inv_schema_generation_fencing,
      })

  run schemaRollbackTest =
    init
      .then(clientSchemaHandshakeP("c1", 2, 2))
      .expect(and { relay.schemaVersion == 2, relay.schemaGen == 2 })
      .then(relaySchemaRollbackP(1, 1))
      .expect(and {
        relay.schemaVersion == 1, relay.schemaHash == 1,
        relay.schemaGen == 3,
        inv_schema_generation_monotone,
        inv_schema_version_binds_one_hash,
      })

  run schemaVersionBindingSurvivesRollbackTest =
    init
      .then(clientSchemaHandshakeP("c1", 2, 2))
      .expect(and { relay.schemaVersion == 2, relay.schemaHash == 2,
                    relay.schemaRegistry.get(2).hash == 2 })
      .then(relaySchemaRollbackP(1, 1))
      .expect(and { relay.schemaVersion == 1,
                    relay.schemaRegistry.get(2).hash == 2 })

      .then(clientSchemaHandshakeP("c2", 2, 1))
      .expect(and {
        cl("c2").lastSchemaErr == "schema_hash_mismatch",
        relay.schemaVersion == 1,
        relay.schemaRegistry.get(2).hash == 2,
        inv_schema_version_binds_one_hash,
        inv_schema_registry_append_only,
      })

  run schemaPinBlocksUpgradeTest =
    init
      .then(clientSchemaHandshakeP("c1", 2, 2))
      .then(relaySchemaRollbackP(1, 1))
      .expect(and { relay.schemaPinned, relay.pinnedVersion == 1,
                    relay.schemaGen == 3 })

      .then(clientSchemaHandshakeP("c2", 2, 2))
      .expect(and {
        cl("c2").lastSchemaErr == "schema_upgrade_blocked",
        relay.schemaVersion == 1,
        relay.schemaGen == 3,
        inv_pinned_selection_stable,
      })

      .then(clientSchemaHandshakeP("c1", 1, 1))
      .expect(and { cl("c1").lastSchemaErr == "", relay.schemaVersion == 1 })

  run schemaUnpinRestoresAdvancementTest =
    init
      .then(clientSchemaHandshakeP("c1", 2, 2))
      .then(relaySchemaRollbackP(1, 1))
      .then(clientSchemaHandshakeP("c2", 2, 2))
      .expect(cl("c2").lastSchemaErr == "schema_upgrade_blocked")
      .then(relaySchemaUnpin)
      .expect(not(relay.schemaPinned))
      .then(clientSchemaHandshakeP("c2", 2, 2))
      .expect(and {
        cl("c2").lastSchemaErr == "",
        relay.schemaVersion == 2, relay.schemaHash == 2,
        relay.schemaGen == 4,
        inv_schema_version_binds_one_hash,
      })

      .then(clientSchemaHandshakeP("c1", 2, 1))
      .expect(and { cl("c1").lastSchemaErr == "schema_hash_mismatch",
                    relay.schemaHash == 2 })

  run schemaRollbackRejectsWrongHashTest =
    init
      .then(clientSchemaHandshakeP("c1", 2, 2))
      .expect(and {
        relay.schemaRegistry.get(1).hash == 1,

        not(schemaRollbackAdmissible(1, 2)),

        schemaRollbackAdmissible(1, 1),

        not(schemaRollbackAdmissible(3, 1)),
      })

      .then(relaySchemaRollbackP(1, 1))
      .expect(and {
        relay.schemaVersion == 1, relay.schemaHash == 1,
        relay.schemaRegistry.get(2).hash == 2,
        inv_schema_version_binds_one_hash,
        inv_schema_registry_append_only,
      })

  run relayIsBlindToMergeDeclarationTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "notes", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))

      .then(tsClientSetWithBase("c1", R1, "notes", "b", 1000, BLww))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(3))
      .expect(and {

        outcomeCommitted(receiptAt(1, 2, 0).outcome),
        relayField(fk(R1, "notes")).value == "b",
        inv_relay_is_schema_blind,
      })

  run receiptGcTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))
      .expect(cl("c1").txns.get(1).state == TxFinalized)
      .then(clientAck("c1"))
      .expect(and {
        wr(1).ackSeq == 1,
        wr(1).processedSeq == 1,
        relay.receipts.keys().size() == 0,
      })

      .then(relayHandlePushReq(1))
      .expect(and {
        pushRespHasErr(1, "slot_already_terminal"),
        relay.serverSeq == 1,
        relay.rows.keys().size() == 1,
      })

  run relayNotifyCoalescesTest =
    init
      .then(clientHandshake("c1"))
      .then(clientHandshake("c2"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .expect(and {
        relay.serverSeq == 1,
        relay.notifyPending,
        ghost.notifyCoalesceCount == 0,
        thm_notify_1,
      })
      .then(clientTxnCreateP("c2", "t", "title", "b", 1000))
      .then(clientSend("c2"))
      .then(relayHandlePushReq(2))
      .expect(and {
        relay.serverSeq == 2,
        relay.notifyPending,
        ghost.notifyCoalesceCount == 1,
        thm_notify_1,
      })

      .then(relayNotify)
      .expect(and {
        not(relay.notifyPending),
        relay.serverSeq == 2,
        thm_notify_1,
      })

  run pullGateSettlesTerminalOutcomeTest =
    init
      .then(clientHandshake("c1"))
      .expect(not(pullDue(cl("c1"), relay.safeTime)))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .expect(and {
        txIsTerminal(cl("c1").txns.get(1).state),
        pullWouldSettleWork(cl("c1")),
        pullDue(cl("c1"), relay.safeTime),
      })
      .then(clientPullGated("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))
      .expect(and {
        cl("c1").txns.get(1).state == TxFinalized,
        not(pullWouldSettleWork(cl("c1"))),
        not(pullDue(cl("c1"), relay.safeTime)),
        inv_converged,
      })

  run pullGateNeedsHandshakeEvidenceTest =
    init
      .then(clientHandshake("c1"))
      .then(clientHandshake("c2"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .expect(and {
        relay.serverSeq == 1,
        cl("c2").txns.keys().size() == 0,
        not(pullWouldSettleWork(cl("c2"))),
        not(pullDue(cl("c2"), relay.safeTime)),
      })

      .then(clientSetPausedP("c2", true))
      .then(clientFencedStatusScan("c2"))
      .then(clientSetPausedP("c2", false))
      .then(clientHandshake("c2"))
      .expect(and {
        cl("c2").knownServerSeq == 1,
        cl("c2").lastServerSeq == 0,
        pullDue(cl("c2"), relay.safeTime),
      })
      .then(clientPullGated("c2"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c2", 2))
      .expect(and {
        cl("c2").lastServerSeq == 1,
        cl("c2").shadowFields.get(fk(R1, "title")).value == "a",
        not(pullDue(cl("c2"), relay.safeTime)),
      })

  run pullGateBackstopClosesConvergenceGapTest =
    init
      .then(clientHandshake("c1"))
      .then(clientHandshake("c2"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .expect(and {
        relay.serverSeq == 1,
        not(pullDue(cl("c2"), relay.safeTime)),
      })

      .then(relayTick)
      .expect(and {
        cl("c2").knownServerSeq == 0,
        pullDue(cl("c2"), relay.safeTime),
      })
      .then(clientPullGated("c2"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c2", 2))
      .expect(and {
        cl("c2").lastServerSeq == 1,
        cl("c2").shadowFields.get(fk(R1, "title")).value == "a",
        not(pullDue(cl("c2"), relay.safeTime)),
      })

  run genesisEpochAuthoringHeldTest =
    init
      .then(clientNewWriter("c3"))
      .expect(and {
        cl("c3").active, cl("c3").writerId != 0,
        cl("c3").writerEpoch == 0,
        not(canAuthor(cl("c3"))),
        w_ante_8_38,
      })
      .then(clientHandshake("c3"))
      .expect(and {
        cl("c3").writerEpoch == relay.epoch,
        canAuthor(cl("c3")),
      })
      .then(clientTxnCreateP("c3", "t", "title", "a", 1000))
      .expect(cl("c3").txns.get(1).body.authoredEpoch == relay.epoch)
      .then(clientSend("c3"))
      .then(relayHandlePushReq(1))
      .expect(and {
        receiptAt(3, 1, 0).terminal,
        outcomeCommitted(receiptAt(3, 1, 0).outcome),
        inv_no_ungrounded_epoch_stamp,
      })
      .then(clientAdmitPushRespReq("c3", 1))
      .then(clientPull("c3"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c3", 2))
      .expect(and {
        cl("c3").txns.get(1).state == TxFinalized,
        cl("c3").shadowFields.get(fk(rowOf(3, 1), "title")).value == "a",
        inv_no_ungrounded_epoch_stamp,
        thm_8_38,
      })

  run genesisSchemaGenerationAuthoringHeldTest =
    init
      .then(clientNewWriter("c3"))
      .expect(and {
        cl("c3").active, cl("c3").writerId != 0,
        cl("c3").schemaGen == 0,
      })

      .then(clientSchemaHandshakeP("c3", 1, 2))
      .expect(and {
        cl("c3").lastSchemaErr == "schema_hash_mismatch",
        cl("c3").schemaGen == 0,
      })

      .then(clientHandshake("c3"))
      .expect(and {
        cl("c3").fence == 0,
        cl("c3").writerEpoch == relay.epoch,
        cl("c3").schemaGen == 0,
        w_ante_8_39,
        thm_8_38,
        thm_8_40,
        not(canAuthor(cl("c3"))),
      })

      .then(clientSchemaHandshakeP("c3", 1, 1))
      .expect(and {
        cl("c3").lastSchemaErr == "",
        cl("c3").schemaGen == relay.schemaGen,
        not(w_ante_8_39),
        canAuthor(cl("c3")),
      })

      .then(clientRestart("c3"))
      .then(clientHandshake("c3"))
      .expect(cl("c3").fence == relay.writers.get(cl("c3").writerId).fence)
      .then(clientTxnCreateP("c3", "t", "title", "a", 1000))
      .expect(and {
        cl("c3").txns.get(1).body.authoredSchemaGen == relay.schemaGen,
        inv_no_ungrounded_schema_stamp,
      })
      .then(clientSend("c3"))
      .then(relayHandlePushReq(1))
      .expect(and {
        receiptAt(3, 1, 0).terminal,
        outcomeCommitted(receiptAt(3, 1, 0).outcome),
        inv_no_ungrounded_schema_stamp,
      })
      .then(clientAdmitPushRespReq("c3", 1))
      .then(clientPull("c3"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c3", 2))
      .expect(and {
        cl("c3").txns.get(1).state == TxFinalized,
        cl("c3").shadowFields.get(fk(rowOf(3, 1), "title")).value == "a",
        inv_no_ungrounded_schema_stamp,
        thm_8_39,
      })

  run schemaRefusedHandshakeCannotStompPeerTest =
    init

      .then(clientHandshake("c1"))
      .expect(cl("c1").fence == relay.writers.get(1).fence)
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .expect(outcomeCommitted(receiptAt(1, 1, 0).outcome))

      .then(clientClone("c1", "c3"))
      .expect(and {
        cl("c3").active,
        cl("c3").writerId == cl("c1").writerId,
      })

      .then(clientSchemaHandshakeP("c1", 2, 2))
      .expect(and {
        relay.schemaVersion == 2, relay.schemaGen == 2,
        cl("c1").schemaGen == relay.schemaGen,

        not(schemaHandshake(relay, cl("c3").schemaVersion, cl("c3").schemaHash).ok),
      })

      .then(clientTxnCreateP("c3", "t", "label", "b", 1004))

      .then(clientRestart("c1"))
      .then(clientHandshake("c1"))
      .expect(and {
        cl("c1").fence == relay.writers.get(1).fence,
        w_ante_8_40,
      })

      .then(clientHandshake("c3"))
      .expect(and {
        cl("c1").fence == relay.writers.get(1).fence,
        cl("c3").fence == 0,
        cl("c3").sessionId != 0,
        cl("c3").writerEpoch == relay.epoch,
        thm_8_40,
      })

      .then(clientRestart("c3"))
      .then(clientHandshake("c3"))
      .then(clientRestart("c3"))
      .then(clientHandshake("c3"))
      .expect(and {
        cl("c1").fence == relay.writers.get(1).fence,
        ghost.unusableFenceGrants == 0,
        thm_8_40,
      })

      .then(clientTxnCreateP("c1", "t", "tag", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(2))
      .expect(and {
        receiptAt(1, 2, 0).terminal,
        outcomeCommitted(receiptAt(1, 2, 0).outcome),
        thm_8_40,
      })

      .then(clientSetPausedP("c3", true))
      .expect(entitledToFence(cl("c3"), relay))
      .then(clientFencedStatusScan("c3"))
      .expect(and {
        cl("c3").fence == relay.writers.get(1).fence,

        cl("c3").txns.get(2).classification == "PROVEN_FOREIGN",
        thm_8_40,
      })

      .then(clientRetireWriter("c3"))
      .expect(and {
        relay.writers.get(1).retired,
        thm_8_40,
        inv_fence_grant_needs_authority,
      })

  run clientTxnSeveralMutatorsOneSlotTest =
    init
      .then(clientHandshake("c1"))
      .then(clientBeginCt("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientTxnSetP("c1", rowOf(1, 1), "title", "b", 1000))
      .expect(and {
        cl("c1").openCt.open,
        cl("c1").openCt.ops.length() == 2,
        cl("c1").txns.keys().size() == 0,
        cl("c1").nextWriterSeq == 1,
        cl("c1").lastEmittedHlc == NO_HLC,
      })
      .then(clientCommitCtP("c1", 1000))
      .expect(and {
        not(cl("c1").openCt.open),
        cl("c1").txns.keys().size() == 1,
        cl("c1").txns.get(1).body.ops.length() == 2,
        cl("c1").nextWriterSeq == 2,
        cl("c1").appFields.get(fk(rowOf(1, 1), "title")) == "b",
      })
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .expect(and {
        receiptAt(1, 1, 0).terminal,
        outcomeCommitted(receiptAt(1, 1, 0).outcome),
        wr(1).processedSeq == 1,
        wr(1).openTxnId == 0,
        relayField(fk(rowOf(1, 1), "title")).value == "b",
      })

  run twoSetsOutsideClientTxnAreTwoSlotsTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))
      .then(clientTxnSetP("c1", R1, "title", "b", 1000))
      .then(clientTxnSetP("c1", R1, "title", "c", 1000))
      .expect(and {
        cl("c1").nextWriterSeq == 4,
        cl("c1").txns.keys().size() == 3,
        cl("c1").txns.get(2).body.ops.length() == 1,
        cl("c1").txns.get(3).body.ops.length() == 1,
      })

  run clientTxnRollbackLeavesNoIdentityTest =
    init
      .then(clientHandshake("c1"))
      .then(clientBeginCt("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientRollbackCt("c1"))
      .expect(and {
        not(cl("c1").openCt.open),
        cl("c1").txns.keys().size() == 0,
        cl("c1").nextWriterSeq == 1,
        cl("c1").nextLocalTxnId == 1,
        cl("c1").nextLogicalId == 1,
        cl("c1").nextRowSeq == 1,
        cl("c1").lastEmittedHlc == NO_HLC,
        ghost.emitCount == 0,
      })

  run clientTxnEmptyCommitIsNoOpTest =
    init
      .then(clientHandshake("c1"))
      .then(clientBeginCt("c1"))
      .then(clientCommitCtP("c1", 1000))
      .expect(and {
        not(cl("c1").openCt.open),
        cl("c1").txns.keys().size() == 0,
        cl("c1").nextWriterSeq == 1,
        cl("c1").nextLocalTxnId == 1,
        cl("c1").nextLogicalId == 1,
      })

  run clientTxnPullWaitsForCommitTest =
    init
      .then(clientHandshake("c1"))
      .then(clientBeginCt("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(1))
      .expect(and {
        cl("c1").openCt.open,
        cl("c1").activePull != 0,
        cl("c1").lastServerSeq == 0,
      })
      .then(clientCommitCtP("c1", 1000))
      .then(clientApplyPullReq("c1", 1))
      .expect(and {
        not(cl("c1").openCt.open),
        cl("c1").lastServerSeq == 0,
        cl("c1").activePull == 0,
      })

  run sequentialExactBasePrefixTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "notes", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))
      .then(clientBeginCt("c1"))
      .then(clientTxnSetP("c1", R1, "notes", "b", 1000))
      .then(clientTxnSetP("c1", R1, "notes", "c", 1000))
      .then(clientCommitCtP("c1", 1000))
      .expect(and {
        cl("c1").txns.get(2).body.ops.length() == 2,
        cl("c1").txns.get(2).baseSrc.get(1).kind == "PENDING",
        cl("c1").txns.get(2).baseSrc.get(1).dseq == 2,
        cl("c1").txns.get(2).baseSrc.get(1).opIdx == 0,
        cl("c1").nextWriterSeq == 3,
      })
      .then(clientSend("c1"))
      .then(relayHandlePushReq(3))
      .expect(and {
        receiptAt(1, 2, 0).terminal,
        outcomeCommitted(receiptAt(1, 2, 0).outcome),
        relayField(fk(R1, "notes")).value == "c",
        wr(1).processedSeq == 2,
      })

  run intraAttemptMergeNamesOpIndexTest =
    init
      .then(clientHandshake("c1"))
      .then(clientTxnCreateP("c1", "t", "notes", "a", 1000))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .then(clientAdmitPushRespReq("c1", 1))
      .then(clientPull("c1"))
      .then(relayHandlePullReq(2))
      .then(clientApplyPullReq("c1", 2))
      .then(clientBeginCt("c1"))
      .then(clientTxnSetP("c1", R1, "notes", "b", 1000))
      .then(clientTxnSetP("c1", R1, "notes", "c", 1000))
      .then(clientCommitCtP("c1", 1000))
      .then(tsRelayForceField(fk(R1, "notes"), "EMPTY", 1004))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(3))
      .expect(and {
        receiptAt(1, 2, 0).outcome == OMergeRequired,
        not(receiptAt(1, 2, 0).terminal),
        receiptAt(1, 2, 0).blob.opIndex == 0,
      })
      .then(clientAdmitPushRespReq("c1", 3))
      .then(clientRetryMergeP("c1", 2, "a", 0))
      .expect(and {
        cl("c1").txns.get(2).attemptNo == 1,
        cl("c1").txns.get(2).body.ops.length() == 2,
        cl("c1").txns.get(2).baseSrc.get(0).kind == "RELAY",
        cl("c1").txns.get(2).baseSrc.get(1).kind == "PENDING",
      })

  run abortSelfDependentSlotTest =
    intraAttemptMergeNamesOpIndexTest
      .then(tsRelayForceField(fk(R1, "notes"), "NULL", 1005))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(4))
      .then(clientAdmitPushRespReq("c1", 4))
      .then(clientRetryMergeP("c1", 2, "b", 0))
      .expect(and {
        cl("c1").txns.get(2).rebaseAttempts == CLIENT_RETRY_LIMIT,
        not(hasPendingDependents(cl("c1"), 2)),
      })
      .then(tsRelayForceField(fk(R1, "notes"), "a", 1006))
      .then(clientSend("c1"))
      .then(relayHandlePushReq(5))
      .then(clientAdmitPushRespReq("c1", 5))
      .then(clientAbortSlotP("c1", 2))
      .expect(cl("c1").txns.get(2).body.isAbort)
      .then(clientSend("c1"))
      .then(relayHandlePushReq(6))
      .expect(and {
        receiptAt(1, 2, 3).outcome == OAborted,
        receiptAt(1, 2, 3).terminal,
        wr(1).processedSeq == 2,
        wr(1).openTxnId == 0,
      })

  run commitBeforePauseIsRecoverableTest =
    init
      .then(clientHandshake("c1"))
      .then(clientBeginCt("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientCommitCtP("c1", 1000))
      .expect(and {
        txIsOpen(cl("c1").txns.get(1).state),
        cl("c1").txns.get(1).body.writerId == 1,
        cl("c1").nextWriterSeq == 2,
      })
      .then(clientSetFullyPausedP("c1", true))
      .then(clientFencedStatusScan("c1"))
      .expect(and {
        cl("c1").txns.get(1).classification == "PROVEN_UNPROCESSED",
        not(txIsHeld(cl("c1").txns.get(1).state)),
      })

  run pauseThenCommitIsHeldIntentTest =
    init
      .then(clientHandshake("c1"))
      .then(clientBeginCt("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientTxnSetP("c1", rowOf(1, 1), "title", "b", 1000))
      .then(clientSetFullyPausedP("c1", true))
      .then(clientCommitCtP("c1", 1000))
      .expect(and {
        txIsHeld(cl("c1").txns.get(1).state),
        cl("c1").txns.get(1).deferredMat,
        cl("c1").txns.get(1).drafts.length() == 2,
        cl("c1").txns.get(1).drafts.nth(0).kind == "create",
        cl("c1").txns.get(1).drafts.nth(0).createdIdx == 0,
        cl("c1").txns.get(1).drafts.nth(0).row == NO_ROW,
        cl("c1").txns.get(1).drafts.nth(1).createdIdx == 0,
        cl("c1").nextWriterSeq == 1,
        cl("c1").nextRowSeq == 1,
        not(cl("c1").appFields.keys().contains(fk(rowOf(1, 1), "title"))),
        inv_g26_held_created_handles,
      })
      .then(clientFencedStatusScan("c1"))
      .expect(and {
        txIsHeld(cl("c1").txns.get(1).state),
        cl("c1").txns.get(1).classification == "",
        inv_g26_held_unclassified,
      })
      .then(clientRetireWriter("c1"))
      .then(clientNewWriter("c1"))
      .then(clientHandshake("c1"))
      .then(clientAuthorHeldP("c1", 1, 1000))
      .expect(and {
        txIsOpen(cl("c1").txns.get(1).state),
        cl("c1").txns.get(1).body.writerId == 3,
        cl("c1").txns.get(1).body.ops.length() == 2,
        opRow(cl("c1").txns.get(1).body.ops.nth(0)) == rowOf(3, 1),
        cl("c1").appFields.get(fk(rowOf(3, 1), "title")) == "b",
        cl("c1").nextWriterSeq == 2,
      })
      .then(clientSend("c1"))
      .then(relayHandlePushReq(1))
      .expect(and {
        relay.rows.has(rowOf(3, 1)),
        not(relay.rows.has(R1)),
        relayField(fk(rowOf(3, 1), "title")).value == "b",
        wr(3).processedSeq == 1,
      })

  run retireThenCommitIsHeldIntentTest =
    init
      .then(clientHandshake("c1"))
      .then(clientBeginCt("c1"))
      .then(clientTxnCreateP("c1", "t", "title", "a", 1000))
      .then(clientRetireWriter("c1"))
      .expect(and {
        cl("c1").openCt.open,
        not(cl("c1").active),
        not(canAuthor(cl("c1"))),
        genesisOrPaused(cl("c1")),
      })
      .then(clientCommitCtP("c1", 1000))
      .expect(and {
        txIsHeld(cl("c1").txns.get(1).state),
        cl("c1").txns.get(1).deferredMat,
        cl("c1").txns.get(1).drafts.length() == 1,
        cl("c1").txns.get(1).drafts.nth(0).kind == "create",
        cl("c1").txns.get(1).drafts.nth(0).createdIdx == 0,
        cl("c1").txns.get(1).drafts.nth(0).row == NO_ROW,
        cl("c1").nextWriterSeq == 1,
        not(cl("c1").openCt.open),
        inv_g26_held_created_handles,
        inv_g26_held_unclassified,
      })
      .then(clientNewWriter("c1"))
      .then(clientHandshake("c1"))
      .then(clientAuthorHeldP("c1", 1, 1000))
      .expect(and {
        txIsOpen(cl("c1").txns.get(1).state),
        cl("c1").txns.get(1).body.writerId == 3,
        opRow(cl("c1").txns.get(1).body.ops.nth(0)) == rowOf(3, 1),
        cl("c1").appFields.get(fk(rowOf(3, 1), "title")) == "a",
      })
}

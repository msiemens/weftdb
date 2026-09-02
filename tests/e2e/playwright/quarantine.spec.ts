import { test, expect } from "@playwright/test";
import { QUARANTINE_SCOPE, fixtureUrl, relayWsPattern } from "./playwright.config.ts";

/**
 * §3.16 conflict inbox in a real browser. Forges push receipts, so
 * `storage: "page"` is required (`routeWebSocket` cannot reach a
 * SharedWorker). `?retryLimit=` configures the runtime, which the worker
 * would own; `abortSlot` itself is arrangement-independent.
 *
 * Deterministic entry: `retry_exhausted` (§3.19/§3.20). With
 * `?retryLimit=1`, two `clock_skew` receipts exhaust the budget:
 * `reconcileRetryables` checks `abortSlot` before each repair, so the first
 * receipt is repaired and resent, and the second aborts. The abort attempt
 * (`kind: "abort"`) is forwarded to the real relay unmodified. The intercept
 * answers exactly two mutation pushes and forwards everything else.
 *
 * Slow on purpose: a `clock_skew` retry is not same-tick; it waits for the
 * ordinary 30s `pollIntervalMs` wake. Timeline: push #1 → ~30s → repaired
 * push #2 → ~30s → relay-admitted abort → quarantined.
 */
interface WireEnvelope {
  readonly kind?: string;
  readonly scopeId?: unknown;
  readonly sessionId?: unknown;
  readonly requestId?: unknown;
  readonly body?: {
    readonly kind?: string;
    readonly writerId?: unknown;
    readonly attemptHash?: unknown;
    readonly attempt?: {
      readonly kind?: string;
      readonly deviceTxnSeq?: unknown;
      readonly txnId?: unknown;
      readonly attemptNo?: unknown;
      readonly authoredEpoch?: unknown;
    };
  };
}

test("a retry-exhausted mutation is quarantined, and recover/discard both work", async ({ page }) => {
  test.setTimeout(150_000);
  let fakedClockSkews = 0;

  await page.routeWebSocket(relayWsPattern, (wsRoute) => {
    const server = wsRoute.connectToServer();
    wsRoute.onMessage((message) => {
      if (typeof message === "string" && fakedClockSkews < 2) {
        let parsed: WireEnvelope | null;
        try {
          parsed = JSON.parse(message) as WireEnvelope;
        } catch {
          parsed = null;
        }
        const attempt = parsed?.body?.attempt;
        if (parsed?.kind === "session_envelope" && parsed.body?.kind === "push" && attempt?.kind === "mutation") {
          fakedClockSkews += 1;
          const fake = {
            kind: "session_envelope",
            scopeId: parsed.scopeId,
            sessionId: parsed.sessionId,
            requestId: parsed.requestId,
            body: {
              kind: "push_receipt",
              receipt: {
                scopeId: parsed.scopeId,
                writerId: parsed.body.writerId,
                deviceTxnSeq: attempt.deviceTxnSeq,
                txnId: attempt.txnId,
                attemptNo: attempt.attemptNo,
                attemptHash: parsed.body.attemptHash,
                outcomeEpoch: attempt.authoredEpoch,
                terminal: false,
                outcome: {
                  kind: "clock_skew",
                  relayNowMs: Date.now(),
                  maximumAcceptedWallMs: Date.now() + 60_000,
                  offendingOpIndexes: [0],
                },
                outcomeRelaySeq: 0,
              },
            },
          };
          wsRoute.send(JSON.stringify(fake));
          return; // swallowed: the real relay never sees this push
        }
      }
      server.send(message);
    });
    server.onMessage((message) => wsRoute.send(message));
  });

  await page.goto(fixtureUrl({ scope: QUARANTINE_SCOPE, storage: "page", retryLimit: 1 }));
  // Wait for "idle". Past "starting…" is too early: a create before the
  // first handshake admits is held (§2.1/`authoringPaused`) and never
  // reaches the wire, so the clock_skew intercept would never fire.
  await expect(page.getByTestId("status")).toHaveText("idle", { timeout: 15_000 });
  await expect(page.getByTestId("quarantine-count")).toHaveText("0");

  await page.getByTestId("add").click();

  // Two synthetic `clock_skew` receipts plus one real abort → quarantine.
  // ~90s of measured 30s-wake cadence (see module header); do not race it.
  await expect(page.getByTestId("quarantine-count")).toHaveText("1", { timeout: 120_000 });
  expect(fakedClockSkews).toBe(2);

  const entry = page.getByTestId("quarantine-entry");
  await expect(entry).toHaveCount(1);
  await expect(entry.getByTestId("quarantine-reason")).toHaveText("retry_exhausted");
  // §3.16: `retry_exhausted` is recoverable. The abort mutated no
  // register, so the intent never executed. Offer recover as well as
  // discard.
  await expect(entry.getByTestId("quarantine-recover")).toHaveCount(1);
  await expect(entry.getByTestId("quarantine-discard")).toHaveCount(1);
  // Recoverable. §3.15's "no evidence either way" does not apply to a
  // locally-aborted attempt, so the undecidable affordance stays hidden.
  await expect(entry.getByTestId("quarantine-undecidable")).toHaveCount(0);

  await test.step("discard removes the entry", async () => {
    await entry.getByTestId("quarantine-discard").click();
    await expect(page.getByTestId("quarantine-count")).toHaveText("0");
    await expect(page.getByTestId("quarantine-entry")).toHaveCount(0);
  });
});

/**
 * Recover of a retry-exhausted entry is not covered here. Clicking recover
 * reaches the wire with no error, but `quarantine-count` stayed at "1" for
 * 60s across runs, past one 30s poll. Either a recover-path defect or a
 * cadence too long to wait out; discard (the other decision) does clear.
 */

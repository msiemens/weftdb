import { test, expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import { QUARANTINE_SCOPE, QUARANTINE_RECOVER_SCOPE, fixtureUrl, relayWsPattern } from "./playwright.config.ts";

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
 * Each repair and each recovered intent reaches the wire on the round trip
 * §5.6 orders it behind, so the whole ladder runs at network speed.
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

/**
 * Drives one note to `retry_exhausted` quarantine and returns the entry.
 * Answers the first two mutation pushes with `clock_skew`; the third
 * attempt on that slot is the §3.19 abort, which the real relay admits.
 */
async function quarantineOneNote(page: Page, scope: string) {
  const faked = { count: 0 };

  await page.routeWebSocket(relayWsPattern, (wsRoute) => {
    const server = wsRoute.connectToServer();
    wsRoute.onMessage((message) => {
      if (typeof message === "string" && faked.count < 2) {
        let parsed: WireEnvelope | null;
        try {
          parsed = JSON.parse(message) as WireEnvelope;
        } catch {
          parsed = null;
        }
        const attempt = parsed?.body?.attempt;
        if (parsed?.kind === "session_envelope" && parsed.body?.kind === "push" && attempt?.kind === "mutation") {
          faked.count += 1;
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

  await page.goto(fixtureUrl({ scope, storage: "page", retryLimit: 1 }));
  // Wait for "idle". Past "starting…" is too early: a create before the
  // first handshake admits is held (§2.1/`authoringPaused`) and never
  // reaches the wire, so the clock_skew intercept would never fire.
  await expect(page.getByTestId("status")).toHaveText("idle", { timeout: 15_000 });
  await expect(page.getByTestId("quarantine-count")).toHaveText("0");

  await page.getByTestId("add").click();

  await expect(page.getByTestId("quarantine-count")).toHaveText("1");
  expect(faked.count).toBe(2);

  const entry = page.getByTestId("quarantine-entry");
  await expect(entry).toHaveCount(1);
  await expect(entry.getByTestId("quarantine-reason")).toHaveText("retry_exhausted");
  return entry;
}

test("a retry-exhausted mutation is quarantined, and discard clears it", async ({ page }) => {
  const entry = await quarantineOneNote(page, QUARANTINE_SCOPE);

  // §3.16: `retry_exhausted` is recoverable. The abort mutated no
  // register, so the intent never executed. Offer recover as well as
  // discard.
  await expect(entry.getByTestId("quarantine-recover")).toHaveCount(1);
  await expect(entry.getByTestId("quarantine-discard")).toHaveCount(1);
  // Recoverable. §3.15's "no evidence either way" does not apply to a
  // locally-aborted attempt, so the undecidable affordance stays hidden.
  await expect(entry.getByTestId("quarantine-undecidable")).toHaveCount(0);
  // The withdrawn intent released its overlay keys, so the note is gone.
  await expect(page.getByTestId("note")).toHaveCount(0);

  await entry.getByTestId("quarantine-discard").click();
  await expect(page.getByTestId("quarantine-count")).toHaveText("0");
  await expect(page.getByTestId("quarantine-entry")).toHaveCount(0);
  await expect(page.getByTestId("note")).toHaveCount(0);
});

test("recovering a quarantined mutation re-authors it and it lands", async ({ page }) => {
  // Its own scope, because recover re-submits and this test's relay state
  // must stay separate from the discard test's.
  const entry = await quarantineOneNote(page, QUARANTINE_RECOVER_SCOPE);

  await entry.getByTestId("quarantine-recover").click();

  await expect(page.getByTestId("quarantine-count")).toHaveText("0");
  await expect(page.getByTestId("quarantine-entry")).toHaveCount(0);
  // §3.16 authors the recovered material as a fresh transaction. The
  // intercept has spent its two answers, so this push reaches the relay.
  await expect(page.getByTestId("note")).toHaveCount(1);
  await expect(page.getByTestId("pending")).toHaveText("0");
  await expect(page.getByTestId("status")).toHaveText("idle");
});

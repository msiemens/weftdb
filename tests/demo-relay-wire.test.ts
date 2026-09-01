/**
 * The line a storage worker syncs over, and who the demo relay lets in.
 *
 * The line forwards envelopes without reading them, so these drive it with
 * stand-ins. Whether a real envelope round-trips is what `demo-todo.test.ts`
 * covers, by running a real client against the real relay.
 */

import { MessageChannel } from "node:worker_threads";
import { expect, test } from "vitest";
import type { ClientEnvelope, RelayEnvelope, ScopeId } from "weftdb/core/protocol";
import { demoAuthenticator, demoToken } from "weftdb-demo-shared/auth";
import { DemoRelayLine, DemoRelayUnreachable, RELAY_WIRE, type RelayWireMessage } from "weftdb-demo-shared/relay-port";
import { PortEndpoint, eventually } from "./demo-fixtures.ts";

const SCOPE = "line-scope" as ScopeId;
const envelope = (id: string): ClientEnvelope => ({ requestId: id }) as unknown as ClientEnvelope;

/** The two ends of a line, with what the far end received. */
function wire() {
  const channel = new MessageChannel();
  const near = new PortEndpoint(channel.port1);
  const far = new PortEndpoint(channel.port2);
  const received: RelayWireMessage[] = [];
  far.addEventListener("message", (event) => received.push(event.data as RelayWireMessage));
  far.start();
  return { near, far, received };
}

// ---------------------------------------------------------------------------
// Who the relay lets in
// ---------------------------------------------------------------------------

test("a demo token names one device inside one scope", async () => {
  const context = await demoAuthenticator.authenticate(demoToken("scope-a", "device-1"));
  expect(context.subject).toBe("device-1");
  expect([...context.authorizedScopes]).toEqual(["scope-a"]);
});

test.each([
  ["", "empty"],
  ["demo", "prefix only"],
  ["demo.scope", "no device"],
  ["other.s.d", "wrong prefix"],
])("the relay refuses %o, which is %s", async (token) => {
  await expect(demoAuthenticator.authenticate(token)).rejects.toThrow(/does not recognise the token/u);
});

test("a token names no scope but its own, so one visitor cannot reach another's", async () => {
  const context = await demoAuthenticator.authenticate(demoToken("mine", "device-1"));
  expect(context.authorizedScopes.has("theirs" as ScopeId)).toBe(false);
});

// ---------------------------------------------------------------------------
// The line
// ---------------------------------------------------------------------------

test("a send before the page hands over a port fails instead of being dropped", () => {
  const line = new DemoRelayLine();
  expect(line.reachable).toBe(false);
  expect(() => line.send("token", envelope("r1"))).toThrow(DemoRelayUnreachable);
});

test("a device with no credential yet sends nothing, because an empty one is refused", async () => {
  const line = new DemoRelayLine();
  const { near } = wire();
  line.adopt(near);

  // Rejects rather than throws: a synchronous throw escapes whatever the
  // runtime wrapped the await in, and wedges its loop.
  await expect(line.transport(() => null).send(envelope("r1"))).rejects.toThrow(/no credential/u);
  await expect(line.transport(() => "demo.s.d").send(envelope("r2"))).resolves.toBeUndefined();
});

test("adopting a port settles the redial and wakes the devices on the line", async () => {
  const line = new DemoRelayLine();
  let woken = 0;
  line.onAdopted(() => {
    woken += 1;
  });

  let redialed = false;
  void line.awaitPort().then(() => {
    redialed = true;
  });
  expect(redialed).toBe(false);

  const { near } = wire();
  line.adopt(near);

  await eventually(() => redialed, "the redial never settled once a port arrived");
  expect(woken).toBe(1);
});

test("every subscriber on the line hears a response", async () => {
  const line = new DemoRelayLine();
  const { near, far } = wire();
  line.adopt(near);

  // §5.22 has no request id, so the union does not carry one; these are
  // stand-ins the line forwards without reading.
  const idOf = (reply: RelayEnvelope): string => ("requestId" in reply ? String(reply.requestId) : reply.kind);

  const seen: string[] = [];
  line.subscribe((reply) => seen.push(`a:${idOf(reply)}`));
  line.subscribe((reply) => seen.push(`b:${idOf(reply)}`));

  far.postMessage({
    weft: RELAY_WIRE,
    kind: "response",
    envelope: { requestId: "r1" } as unknown as RelayEnvelope,
  } satisfies RelayWireMessage);

  await eventually(() => seen.length === 2, `both transports did not hear the response: ${seen.join(",")}`);
  expect(seen.sort()).toEqual(["a:r1", "b:r1"]);
});

test("a §5.22 notice reaches the device as an ordinary envelope", async () => {
  const line = new DemoRelayLine();
  const { near, far } = wire();
  line.adopt(near);

  // The notice needs no message of its own on this wire, because it is a
  // `RelayEnvelope`. It takes the path a response takes and the client core
  // admits it there.
  const seen: RelayEnvelope[] = [];
  line.subscribe((envelope) => seen.push(envelope));

  far.postMessage({
    weft: RELAY_WIRE,
    kind: "response",
    envelope: { kind: "advance_envelope", scopeId: SCOPE },
  } satisfies RelayWireMessage);

  await eventually(() => seen.length === 1, "the advance notice never arrived");
  const [notice] = seen;
  expect(notice?.kind).toBe("advance_envelope");
  if (notice?.kind === "advance_envelope") expect(notice.scopeId).toBe(SCOPE);
});

test("a request reaches the far end carrying the credential the relay reads", async () => {
  const line = new DemoRelayLine();
  const { near, received } = wire();
  line.adopt(near);

  await line.transport(() => "demo.scope-a.device-1").send(envelope("r7"));

  await eventually(() => received.length === 1, "the request never crossed the port");
  const [sent] = received;
  expect(sent?.kind).toBe("request");
  if (sent?.kind === "request") {
    expect(sent.token).toBe("demo.scope-a.device-1");
    expect(sent.envelope.requestId).toBe("r7");
  }
});

test("adopting a second port replaces the first, because the newest is the live one", async () => {
  const line = new DemoRelayLine();
  const first = wire();
  const second = wire();
  line.adopt(first.near);
  line.adopt(second.near);

  await line.transport(() => "demo.s.d").send(envelope("r1"));

  await eventually(() => second.received.length === 1, "the newest port received nothing");
  expect(first.received).toHaveLength(0);
});

test("a closed line stops delivering, so a stopped worker leaves nothing listening", async () => {
  const line = new DemoRelayLine();
  const { near, far } = wire();
  line.adopt(near);
  const seen: string[] = [];
  line.subscribe(() => seen.push("heard"));

  line.close();
  far.postMessage({
    weft: RELAY_WIRE,
    kind: "response",
    envelope: { requestId: "r1" } as unknown as RelayEnvelope,
  } satisfies RelayWireMessage);

  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(seen).toHaveLength(0);
});

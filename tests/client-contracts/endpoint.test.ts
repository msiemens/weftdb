/**
 * Runs the shared `Endpoint` conformance suite against a real
 * `node:worker_threads` `MessageChannel` and the strict paired fake.
 */
import { runEndpointContract, pairedFakeEndpoints } from "./endpoint.ts";

runEndpointContract("MessageChannel", {
  pair: () => {
    const { port1, port2 } = new MessageChannel();
    return { a: port1, b: port2 };
  },
});

runEndpointContract("pairedFakeEndpoints", {
  pair: () => pairedFakeEndpoints(),
});

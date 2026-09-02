/**
 * Where weftdb says what it is doing.
 *
 * Two levels, and they are not the same decision. `debug` is opt-in through
 * `open({ debug: true })` and carries wire traffic and phase changes. `error`
 * is unconditional: a refusal that leaves a tab sitting still with no work in
 * flight has to reach someone, because nothing else in the runtime surfaces
 * it. An application that wants silence, or its own sink, replaces the logger.
 */

export type WeftLogLevel = "debug" | "error";

export interface WeftLogEvent {
  readonly level: WeftLogLevel;
  readonly atMs: number;
  /** `wire`, `auth`, `schema`, `commit`, `connection`, `phase`. */
  readonly topic: string;
  readonly message: string;
  readonly detail?: unknown;
}

export type WeftLogger = (event: WeftLogEvent) => void;

const PREFIX = "[weft]";

export const consoleLogger: WeftLogger = (event) => {
  const line = `${PREFIX} ${event.topic}: ${event.message}`;
  if (event.level === "error") {
    if (event.detail === undefined) console.error(line);
    else console.error(line, event.detail);
    return;
  }
  if (event.detail === undefined) console.debug(line);
  else console.debug(line, event.detail);
};

let sink: WeftLogger = consoleLogger;

/** Replaces the sink. `null` restores the console. */
export function setWeftLogger(next: WeftLogger | null): void {
  sink = next ?? consoleLogger;
}

/**
 * A failure the runtime will not otherwise mention. Reported whether or not
 * `debug` is set: the alternative is a tab that has stopped for a reason the
 * application cannot see.
 */
export function reportWeftFailure(topic: string, message: string, detail?: unknown): void {
  sink({ level: "error", atMs: Date.now(), topic, message, detail });
}

/** Only reaches the sink when the caller was opened with `debug: true`. */
export function reportWeftDebug(topic: string, message: string, detail?: unknown): void {
  sink({ level: "debug", atMs: Date.now(), topic, message, detail });
}

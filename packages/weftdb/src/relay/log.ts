/**
 * Structured logger for the relay transport layer.
 * One `key=value` line per call so a line can be grepped by field without a
 * JSON library. Never log a token, credential, JWT, or field/canonical value;
 * log scope/writer/client/request ids, envelope kinds, and outcome codes.
 */

/** Severity, most to least severe. `WEFT_LOG` is the lowest level still shown. */
export type LogLevel = "error" | "warn" | "info" | "debug";

/** Severity order; index is the rank used for the threshold. */
const LOG_LEVELS: readonly LogLevel[] = ["error", "warn", "info", "debug"];

/** Key-value payload. `undefined` fields are omitted, not printed empty. */
export interface LogFields {
  readonly [key: string]: string | number | boolean | null | undefined;
}

export interface Logger {
  error(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  debug(event: string, fields?: LogFields): void;
}

export interface CreateLoggerOptions {
  /** Drop calls below this level. Defaults to `levelFromEnv()`. */
  readonly level?: LogLevel;
  /** Env map for `WEFT_LOG` when `level` is omitted. Defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** One formatted line per call that passes the threshold, with no trailing newline. */
  readonly write?: (line: string) => void;
  readonly nowMs?: () => number;
}

/** Read `WEFT_LOG` (case-insensitive). Unset or unrecognized values become `"info"`. */
export function levelFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): LogLevel {
  const raw = env["WEFT_LOG"]?.trim().toLowerCase();
  return raw !== undefined && isLogLevel(raw) ? raw : "info";
}

function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const threshold = options.level ?? levelFromEnv(options.env);
  const thresholdRank = LOG_LEVELS.indexOf(threshold);
  const write = options.write ?? defaultWrite;
  const nowMs = options.nowMs ?? Date.now;

  const log = (level: LogLevel, event: string, fields?: LogFields): void => {
    if (LOG_LEVELS.indexOf(level) > thresholdRank) return;
    write(formatLine(nowMs(), level, event, fields));
  };

  return {
    error: (event, fields) => log("error", event, fields),
    warn: (event, fields) => log("warn", event, fields),
    info: (event, fields) => log("info", event, fields),
    debug: (event, fields) => log("debug", event, fields),
  };
}

function defaultWrite(line: string): void {
  process.stderr.write(`${line}\n`);
}

function formatLine(nowMs: number, level: LogLevel, event: string, fields: LogFields | undefined): string {
  const parts = [`time=${new Date(nowMs).toISOString()}`, `level=${level}`, `event=${formatValue(event)}`];
  if (fields !== undefined) {
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      parts.push(`${key}=${formatValue(value)}`);
    }
  }
  return parts.join(" ");
}

/** Quote and escape only when needed so the common case stays unquoted and greppable. */
function formatValue(value: string | number | boolean | null): string {
  if (value === null) return "null";
  if (typeof value !== "string") return String(value);
  if (value.length === 0 || /[\s="]/u.test(value)) {
    return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  }
  return value;
}

/** Default logger: `WEFT_LOG` (or `info`) and above, one line per call on stderr. */
export const stderrLogger: Logger = createLogger();

/** A caught value's message for a log field; never a stack trace or field value. */
export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

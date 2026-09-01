import { describe, expect, it } from "vitest";
import { createLogger, levelFromEnv } from "./log.ts";

describe("levelFromEnv", () => {
  it("defaults to info when WEFT_LOG is unset or unrecognized", () => {
    expect(levelFromEnv({})).toBe("info");
    expect(levelFromEnv({ WEFT_LOG: "" })).toBe("info");
    expect(levelFromEnv({ WEFT_LOG: "verbose" })).toBe("info");
  });

  it("accepts each level, case-insensitively and trimmed", () => {
    expect(levelFromEnv({ WEFT_LOG: "debug" })).toBe("debug");
    expect(levelFromEnv({ WEFT_LOG: " WARN " })).toBe("warn");
    expect(levelFromEnv({ WEFT_LOG: "Error" })).toBe("error");
  });
});

describe("createLogger", () => {
  it("only emits calls at or above the configured threshold", () => {
    const lines: string[] = [];
    const logger = createLogger({ level: "warn", write: (line) => lines.push(line) });

    logger.debug("debug_event");
    logger.info("info_event");
    logger.warn("warn_event");
    logger.error("error_event");

    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("event=warn_event");
    expect(lines[1]).toContain("event=error_event");
  });

  it("defaults its threshold to WEFT_LOG from the given env map", () => {
    const lines: string[] = [];
    const logger = createLogger({ env: { WEFT_LOG: "error" }, write: (line) => lines.push(line) });
    logger.warn("warn_event");
    logger.error("error_event");
    expect(lines).toEqual([expect.stringContaining("event=error_event")]);
  });

  it("renders one greppable key=value line per call, in call order", () => {
    const lines: string[] = [];
    const logger = createLogger({ level: "debug", write: (line) => lines.push(line), nowMs: () => 0 });

    logger.info("envelope_received", {
      clientId: "abc-123",
      scope: "example scope",
      count: 3,
      ok: true,
      missing: undefined,
    });

    expect(lines).toEqual([
      'time=1970-01-01T00:00:00.000Z level=info event=envelope_received clientId=abc-123 scope="example scope" count=3 ok=true',
    ]);
  });

  it("quotes and escapes values only when they need it", () => {
    const lines: string[] = [];
    const logger = createLogger({ level: "debug", write: (line) => lines.push(line) });

    logger.warn("thing", { plain: "fine", empty: "", quoted: 'has "quotes"', nullish: null });

    const [line] = lines;
    expect(line).toContain("plain=fine");
    expect(line).toContain('empty=""');
    expect(line).toContain('quoted="has \\"quotes\\""');
    expect(line).toContain("nullish=null");
  });

  it("omits undefined fields rather than printing them empty", () => {
    const lines: string[] = [];
    const logger = createLogger({ level: "debug", write: (line) => lines.push(line) });
    logger.warn("thing", { present: "yes", absent: undefined });
    expect(lines[0]).not.toContain("absent");
  });
});

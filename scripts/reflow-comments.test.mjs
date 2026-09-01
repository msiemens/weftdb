import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { commentRegions, printWidthFrom, reflowContent, reflowSource } from "./reflow-comments.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "reflow-comments.mjs");

const WIDTH = 60;

const lines = (...parts) => parts.join("\n");

function once(source, width = WIDTH) {
  return reflowSource(source, width).text;
}

function stable(source, width = WIDTH) {
  const first = once(source, width);
  return once(first, width) === first;
}

describe("paragraph rewrapping", () => {
  it("joins a paragraph whose lines are shorter than the width", () => {
    const source = lines("/**", " * Alpha beta gamma", " * delta epsilon zeta.", " */");
    expect(once(source)).toBe(lines("/**", " * Alpha beta gamma delta epsilon zeta.", " */"));
  });

  it("splits a paragraph whose line runs past the width", () => {
    const source = lines(
      "/**",
      " * Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho.",
      " */",
    );
    expect(once(source)).toBe(
      lines(
        "/**",
        " * Alpha beta gamma delta epsilon zeta eta theta iota kappa",
        " * lambda mu nu xi omicron pi rho.",
        " */",
      ),
    );
  });

  it("keeps a blank comment line between two paragraphs", () => {
    const source = lines("/**", " * Alpha beta", " * gamma.", " *", " * Delta epsilon", " * zeta.", " */");
    expect(once(source)).toBe(lines("/**", " * Alpha beta gamma.", " *", " * Delta epsilon zeta.", " */"));
  });

  it("reports the line each rewrapped comment starts on", () => {
    const source = lines("const a = 1;", "/**", " * Alpha", " * beta.", " */", "const b = 2;");
    expect(reflowSource(source, WIDTH).changed).toEqual([{ line: 2, kind: "block" }]);
  });

  it("reports nothing for a comment that is already wrapped", () => {
    const source = lines("/**", " * Alpha beta gamma.", " */");
    expect(reflowSource(source, WIDTH).changed).toEqual([]);
  });
});

describe("shapes that must survive untouched", () => {
  it("leaves the body of a fenced code block alone", () => {
    const source = lines(
      "/**",
      " * Alpha beta",
      " * gamma.",
      " *",
      " * ```ts",
      " * const value = compute(first, second, third, fourth, fifth, sixth, seventh);",
      " * const other = value;",
      " * ```",
      " */",
    );
    expect(once(source)).toBe(
      lines(
        "/**",
        " * Alpha beta gamma.",
        " *",
        " * ```ts",
        " * const value = compute(first, second, third, fourth, fifth, sixth, seventh);",
        " * const other = value;",
        " * ```",
        " */",
      ),
    );
  });

  it("leaves an indented code sample alone", () => {
    const source = lines(
      "/**",
      " * Alpha.",
      " *",
      "  *     const value = compute(first, second, third, fourth, fifth, sixth);",
      " */",
    );
    expect(once(source)).toContain("    const value = compute(first, second, third, fourth, fifth, sixth);");
  });

  it("leaves a markdown table alone", () => {
    const row = " * | column one | column two | column three | column four | column five |";
    const rule = " * | --- | --- | --- | --- | --- |";
    const source = lines("/**", " * Alpha.", " *", row, rule, " */");
    expect(once(source)).toBe(lines("/**", " * Alpha.", " *", row, rule, " */"));
  });

  it("leaves list items alone", () => {
    const bullet = " * - alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu.";
    const dash = " * * another one that also runs past the configured width by a fair margin.";
    const number = " * 1. and a numbered one that also runs past the configured width here.";
    const source = lines("/**", bullet, dash, number, " */");
    expect(once(source)).toBe(lines("/**", bullet, dash, number, " */"));
  });

  it("leaves a JSDoc tag and its description alone", () => {
    const tag = " * @param alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu.";
    const wrapped = " *   xi omicron pi rho sigma.";
    const source = lines("/**", " * Alpha beta", " * gamma.", " *", tag, wrapped, " */");
    expect(once(source)).toBe(lines("/**", " * Alpha beta gamma.", " *", tag, wrapped, " */"));
  });

  it("leaves a lone token that is longer than the width on its own line", () => {
    const url = " * https://example.com/one/two/three/four/five/six/seven/eight/nine/ten/eleven/twelve";
    const source = lines("/**", " * Alpha beta.", url, " * Gamma delta.", " */");
    expect(once(source)).toBe(lines("/**", " * Alpha beta.", url, " * Gamma delta.", " */"));
  });

  it("keeps a long token on a line with a neighbour so the paragraph stays one paragraph", () => {
    const url = "https://example.com/one/two/three/four/five/six/seven/eight/nine";
    const source = lines("/**", ` * Alpha beta gamma delta epsilon ${url} zeta eta theta.`, " */");
    expect(once(source)).toBe(
      lines("/**", " * Alpha beta gamma delta epsilon", ` * ${url} zeta`, " * eta theta.", " */"),
    );
  });

  it("keeps a wrapped line from opening with a list marker", () => {
    const source = lines("/**", " * Alpha beta gamma delta epsilon zeta eta theta iota kappa - one two three.", " */");
    for (const line of once(source).split("\n").slice(1, -1)) {
      expect(/^ \* (?:[-*+]|\d+\.)\s/.test(line)).toBe(false);
    }
    expect(stable(source)).toBe(true);
  });

  it("never breaks inside a backtick code span", () => {
    const source = lines("/**", " * Alpha beta gamma delta `one two three four five six seven` epsilon zeta.", " */");
    for (const line of once(source).split("\n")) {
      expect(line.split("`").length % 2).toBe(1);
    }
  });

  it("leaves a linter directive alone", () => {
    const source = lines(
      "// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment because it is untyped",
      "const a = 1;",
    );
    expect(once(source)).toBe(source);
  });

  it("leaves a trailing comment alone", () => {
    const source = "const a = 1; // alpha beta gamma delta epsilon zeta eta theta iota kappa lambda.";
    expect(once(source)).toBe(source);
    expect(commentRegions(source)).toEqual([]);
  });

  it("reads text inside a template literal as code", () => {
    const source = lines("const s = `", "// alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu.", "`;");
    expect(once(source)).toBe(source);
  });
});

describe("prefix and indentation", () => {
  it("keeps the indentation and marker of a run of line comments", () => {
    const source = lines(
      "  // alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron.",
      "  const a = 1;",
    );
    expect(once(source)).toBe(
      lines(
        "  // alpha beta gamma delta epsilon zeta eta theta iota",
        "  // kappa lambda mu nu xi omicron.",
        "  const a = 1;",
      ),
    );
  });

  it("keeps the indentation of a nested block comment", () => {
    const source = lines(
      "  /**",
      "   * Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi.",
      "   */",
    );
    expect(once(source)).toBe(
      lines(
        "  /**",
        "   * Alpha beta gamma delta epsilon zeta eta theta iota",
        "   * kappa lambda mu nu xi omicron pi.",
        "   */",
      ),
    );
  });

  it("keeps a block that carries no star prefix", () => {
    const source = lines(
      "  /*",
      "    alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi.",
      "  */",
    );
    expect(once(source)).toBe(
      lines("  /*", "    alpha beta gamma delta epsilon zeta eta theta iota kappa", "    lambda mu nu xi.", "  */"),
    );
  });

  it("keeps a single-line block on one line when it fits", () => {
    const source = "/** Alpha beta gamma. */";
    expect(once(source)).toBe(source);
  });

  it("opens out a single-line block whose one-line form runs past the width", () => {
    const source = "/** Alpha beta gamma delta epsilon zeta eta theta iota kappa */";
    expect(source.length).toBeGreaterThan(WIDTH);
    expect(once(source)).toBe(lines("/**", " * Alpha beta gamma delta epsilon zeta eta theta iota kappa", " */"));
  });

  it("opens out a single-line block whose prose needs more than one line", () => {
    const source = "/** Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi. */";
    expect(once(source)).toBe(
      lines("/**", " * Alpha beta gamma delta epsilon zeta eta theta iota kappa", " * lambda mu nu xi.", " */"),
    );
  });
});

describe("idempotency", () => {
  const sources = [
    lines("/**", " * Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron.", " */"),
    lines("/**", " * Alpha", " * beta.", " *", " * Gamma", " * delta.", " */"),
    lines("/**", " * Alpha.", " *", " * ```ts", " * const value = 1;", " * ```", " *", " * Beta.", " */"),
    lines("/**", " * Alpha.", " *", " * - one", " * - two", " *", " * @param x beta", " */"),
    lines(
      "/**",
      " * Alpha beta gamma delta epsilon https://example.com/one/two/three/four/five/six/seven/eight/nine zeta.",
      " */",
    ),
    lines("  // alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron.", "  const a = 1;"),
    "/** Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi. */",
  ];

  for (const [index, source] of sources.entries()) {
    it(`settles after one pass on sample ${String(index)}`, () => {
      expect(stable(source)).toBe(true);
    });
  }
});

describe("configuration", () => {
  it("takes the print width from the prettier configuration it is pointed at", () => {
    const path = join(tmpdir(), `weft-reflow-width-${String(process.pid)}.json`);
    writeFileSync(path, JSON.stringify({ printWidth: 88, semi: true }));
    try {
      expect(printWidthFrom(path)).toBe(88);
    } finally {
      rmSync(path);
    }
  });

  it("falls back to 120 when there is no configuration to read", () => {
    expect(printWidthFrom("no-such-file.json")).toBe(120);
  });

  it("falls back to 120 when the configuration sets no print width", () => {
    const path = join(tmpdir(), `weft-reflow-empty-${String(process.pid)}.json`);
    writeFileSync(path, JSON.stringify({ semi: true }));
    try {
      expect(printWidthFrom(path)).toBe(120);
    } finally {
      rmSync(path);
    }
  });

  it("wraps content to the width it is given", () => {
    const content = ["alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron"];
    for (const line of reflowContent(content, 20)) {
      expect(line.length).toBeLessThanOrEqual(20);
    }
  });
});

describe("the command line", () => {
  const ragged = lines(
    "/**",
    " * Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega.",
    " */",
    "export const a = 1;",
  );

  let counter = 0;

  function scratch(body) {
    counter += 1;
    const path = join(tmpdir(), `weft-reflow-cli-${String(process.pid)}-${String(counter)}.ts`);
    writeFileSync(path, body);
    return path;
  }

  function run(args) {
    return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
  }

  it("reports a ragged comment and exits non-zero without writing", () => {
    const path = scratch(ragged);
    try {
      const result = run([path]);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("block comment");
      expect(readFileSync(path, "utf8")).toBe(ragged);
    } finally {
      rmSync(path);
    }
  });

  it("rewrites the file and exits zero under --write", () => {
    const path = scratch(ragged);
    try {
      const result = run(["--write", path]);
      expect(result.status).toBe(0);
      expect(readFileSync(path, "utf8")).toBe(reflowSource(ragged, 120).text);
      expect(run([path]).status).toBe(0);
    } finally {
      rmSync(path);
    }
  });

  it("exits zero on a file that needs nothing", () => {
    const path = scratch(lines("/** Alpha beta gamma. */", "export const a = 1;"));
    try {
      expect(run([path]).status).toBe(0);
    } finally {
      rmSync(path);
    }
  });
});

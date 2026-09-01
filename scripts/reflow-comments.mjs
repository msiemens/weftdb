// Rewraps the prose inside a comment to the print width `.prettierrc.json` sets.
//
//   node scripts/reflow-comments.mjs packages/weftdb/src/client/open.ts ...
//   node scripts/reflow-comments.mjs --all
//   node scripts/reflow-comments.mjs --write packages/weftdb/src/client/open.ts
//
// Prettier has no opinion about comment prose, so an edited sentence inside a `/** */` block leaves
// the paragraph ragged behind it. Without `--write` the script reports what would change and exits
// 1, which is the shape `prettier --check` has.
//
// A fenced or indented code sample, a markdown table, a list item, a JSDoc tag with its
// description, a linter directive, and a line holding one token too long to fit all reach the
// output as they arrived. A backtick span counts as one word, so no wrap lands inside one.
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_PRINT_WIDTH = 120;

const BACKTICK = String.fromCharCode(96);

const DIRECTIVE = /^(?:eslint-|eslint |@ts-|prettier-ignore|c8 |v8 |istanbul |biome-|oxlint-|NOSONAR|#(?:end)?region)/;

const REGEX_PRECEDERS = new Set([
  "(",
  ",",
  "=",
  ":",
  "[",
  "!",
  "&",
  "|",
  "?",
  "{",
  "}",
  ";",
  "+",
  "-",
  "*",
  "%",
  "^",
  "~",
  "<",
  ">",
]);

const REGEX_KEYWORDS = /(?:^|[^\w$])(return|typeof|instanceof|in|of|new|delete|void|case|do|else|yield|await)$/;

export function printWidthFrom(path = ".prettierrc.json") {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return typeof parsed.printWidth === "number" ? parsed.printWidth : DEFAULT_PRINT_WIDTH;
  } catch {
    return DEFAULT_PRINT_WIDTH;
  }
}

function skipRegex(source, index) {
  let cursor = index - 1;
  while (cursor >= 0 && /\s/.test(source[cursor])) cursor -= 1;
  const prev = cursor < 0 ? "" : source[cursor];
  const opens = cursor < 0 || REGEX_PRECEDERS.has(prev) || REGEX_KEYWORDS.test(source.slice(0, cursor + 1));
  if (!opens) return index + 1;
  let scan = index + 1;
  let klass = false;
  while (scan < source.length) {
    const ch = source[scan];
    if (ch === "\n") return index + 1;
    if (ch === "\\") {
      scan += 2;
      continue;
    }
    if (ch === "[") klass = true;
    else if (ch === "]") klass = false;
    else if (ch === "/" && !klass) return scan + 1;
    scan += 1;
  }
  return index + 1;
}

export function commentTokens(source) {
  const tokens = [];
  let index = 0;
  let state = "code";
  let start = 0;
  while (index < source.length) {
    const ch = source[index];
    const next = source[index + 1];
    if (state === "code") {
      if (ch === "/" && next === "/") {
        state = "line";
        start = index;
        index += 2;
      } else if (ch === "/" && next === "*") {
        state = "block";
        start = index;
        index += 2;
      } else if (ch === "/") {
        index = skipRegex(source, index);
      } else if (ch === '"' || ch === "'" || ch === BACKTICK) {
        state = ch === '"' ? "double" : ch === "'" ? "single" : "template";
        index += 1;
      } else index += 1;
      continue;
    }
    if (state === "line") {
      if (ch === "\n") {
        tokens.push({ kind: "line", start, end: index });
        state = "code";
      }
      index += 1;
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") {
        tokens.push({ kind: "block", start, end: index + 2 });
        state = "code";
        index += 2;
      } else index += 1;
      continue;
    }
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "\n" && state !== "template") {
      state = "code";
      index += 1;
      continue;
    }
    if (
      (state === "double" && ch === '"') ||
      (state === "single" && ch === "'") ||
      (state === "template" && ch === BACKTICK)
    ) {
      state = "code";
    }
    index += 1;
  }
  if (state === "line") tokens.push({ kind: "line", start, end: source.length });
  return tokens;
}

function lineIndex(source) {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "\n") starts.push(index + 1);
  }
  return starts;
}

function lineOf(starts, offset) {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (starts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return low;
}

export function commentRegions(source) {
  const lines = source.split("\n");
  const starts = lineIndex(source);
  const regions = [];
  let run = null;
  for (const token of commentTokens(source)) {
    const first = lineOf(starts, token.start);
    const column = token.start - starts[first];
    const before = lines[first].slice(0, column);
    if (before.trim() !== "") {
      run = null;
      continue;
    }
    if (token.kind === "block") {
      run = null;
      const last = lineOf(starts, token.end - 1);
      if (lines[last].slice(token.end - starts[last]).trim() !== "") continue;
      regions.push({ kind: "block", first, last, indent: before });
      continue;
    }
    if (run !== null && run.last === first - 1 && run.indent === before) {
      run.last = first;
      continue;
    }
    run = { kind: "line", first, last: first, indent: before };
    regions.push(run);
  }
  return regions;
}

function wordsOf(text) {
  const out = [];
  let buffer = "";
  let span = false;
  for (const ch of text) {
    if (ch === BACKTICK) {
      span = !span;
      buffer += ch;
      continue;
    }
    if (!span && /\s/.test(ch)) {
      if (buffer !== "") out.push(buffer);
      buffer = "";
      continue;
    }
    buffer += ch;
  }
  if (buffer !== "") out.push(buffer);
  return out;
}

function opensAParagraphElement(word) {
  return (
    /^(?:[-*+>]|\d+\.)$/.test(word) ||
    word.startsWith("@") ||
    word.startsWith("|") ||
    word.startsWith(BACKTICK.repeat(3))
  );
}

function joinable(words) {
  const out = [];
  for (const word of words) {
    if (out.length > 0 && opensAParagraphElement(word)) out[out.length - 1] += ` ${word}`;
    else out.push(word);
  }
  return out;
}

function wrap(words, width) {
  const out = [];
  let current = "";
  for (const word of words) {
    if (current === "") {
      current = word;
      continue;
    }
    if (current.length + 1 + word.length <= width) {
      current += ` ${word}`;
      continue;
    }
    if (current.length > width) {
      out.push(`${current} ${word}`);
      current = "";
      continue;
    }
    out.push(current);
    current = word;
  }
  if (current !== "") out.push(current);
  return out;
}

function classify(line, width) {
  const trimmed = line.trim();
  if (trimmed === "") return "blank";
  if (trimmed.startsWith(BACKTICK.repeat(3))) return "fence";
  if (/^\s{4,}/.test(line)) return "verbatim";
  if (trimmed.startsWith("|")) return "verbatim";
  if (/^(?:[-*+]|\d+\.)\s/.test(trimmed)) return "verbatim";
  if (DIRECTIVE.test(trimmed)) return "verbatim";
  if (/^@\w/.test(trimmed)) return "tag";
  if (!/\s/.test(trimmed) && trimmed.length > width) return "verbatim";
  return "prose";
}

export function reflowContent(content, width) {
  const out = [];
  let paragraph = [];
  let fenced = false;
  let tagged = false;
  const flush = () => {
    if (paragraph.length === 0) return;
    out.push(...wrap(joinable(wordsOf(paragraph.join(" "))), width));
    paragraph = [];
  };
  for (const line of content) {
    const kind = classify(line, width);
    if (fenced) {
      out.push(line);
      if (kind === "fence") fenced = false;
      continue;
    }
    if (kind === "fence") {
      flush();
      out.push(line);
      fenced = true;
      continue;
    }
    if (kind === "blank") {
      flush();
      tagged = false;
      out.push("");
      continue;
    }
    if (tagged) {
      out.push(line);
      continue;
    }
    if (kind === "tag") {
      flush();
      tagged = true;
      out.push(line);
      continue;
    }
    if (kind === "verbatim") {
      flush();
      out.push(line);
      continue;
    }
    paragraph.push(line.trim());
  }
  flush();
  while (out.length > 0 && out[0] === "") out.shift();
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out;
}

function rewriteBlock(lines, region, width) {
  const body = lines.slice(region.first, region.last + 1).join("\n");
  const open = body.startsWith(`${region.indent}/**`) ? "/**" : "/*";
  const inner = body.slice(region.indent.length + open.length, body.length - 2);
  const raw = inner.split("\n");
  const head = raw[0].trim();
  const middle = raw.slice(1, Math.max(1, raw.length - 1));
  const tail = raw.length > 1 ? raw[raw.length - 1] : "";
  const filled = middle.filter((line) => line.trim() !== "");
  const stars = filled.length === 0 || filled.every((line) => /^\s*\*/.test(line));
  const common = filled.reduce((shortest, line) => {
    const lead = /^\s*/.exec(line)[0];
    return lead.length < shortest.length ? lead : shortest;
  }, `${region.indent}  `);
  const strip = (line) =>
    stars
      ? (/^\s*\*( ?)(.*)$/.exec(line)?.[2] ?? line.trim())
      : line.slice(Math.min(common.length, /^\s*/.exec(line)[0].length));
  const content = [];
  if (head !== "") content.push(head);
  for (const line of middle) content.push(strip(line));
  if (raw.length > 1 && !/^\s*\*?\s*$/.test(tail)) content.push(strip(tail));

  const prefix = stars ? `${region.indent} * ` : common;
  const blank = stars ? `${region.indent} *` : "";
  const closer = stars ? `${region.indent} */` : `${region.indent}*/`;
  const wrapped = reflowContent(content, width - prefix.length);

  if (region.first === region.last && wrapped.length === 1) {
    const single = `${region.indent}${open} ${wrapped[0]} */`;
    if (single.length <= width) return [single];
  }
  return [`${region.indent}${open}`, ...wrapped.map((line) => (line === "" ? blank : prefix + line)), closer];
}

function rewriteRun(lines, region, width) {
  const prefix = `${region.indent}// `;
  const content = lines
    .slice(region.first, region.last + 1)
    .map((line) => line.slice(region.indent.length).replace(/^\/\/+ ?/, ""));
  const wrapped = reflowContent(content, width - prefix.length);
  return wrapped.map((line) => (line === "" ? `${region.indent}//` : prefix + line));
}

export function reflowSource(source, width) {
  const lines = source.split("\n");
  const regions = commentRegions(source);
  const changed = [];
  const out = [];
  let cursor = 0;
  for (const region of regions) {
    while (cursor < region.first) out.push(lines[cursor++]);
    const before = lines.slice(region.first, region.last + 1);
    const after = region.kind === "block" ? rewriteBlock(lines, region, width) : rewriteRun(lines, region, width);
    if (after.join("\n") !== before.join("\n")) changed.push({ line: region.first + 1, kind: region.kind });
    out.push(...after);
    cursor = region.last + 1;
  }
  while (cursor < lines.length) out.push(lines[cursor++]);
  return { text: out.join("\n"), changed };
}

export function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry === "node_modules" || entry === "dist" || entry === "generated" || entry === ".astro") continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) walk(path, out);
    else if ([".ts", ".tsx", ".mjs"].includes(extname(path)) && !path.includes("bughunt-")) out.push(path);
  }
  return out;
}

function main(argv) {
  const write = argv.includes("--write");
  const files = argv.includes("--all")
    ? ["packages", "demos", "bench", "tests", "scripts"].flatMap((dir) => walk(dir))
    : argv.filter((entry) => !entry.startsWith("--"));
  const width = printWidthFrom();

  let comments = 0;
  let touched = 0;
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const { text, changed } = reflowSource(source, width);
    if (changed.length === 0) continue;
    comments += changed.length;
    touched += 1;
    console.log(`\n${file}`);
    for (const hit of changed) console.log(`  ${String(hit.line).padStart(5)}  ${hit.kind} comment`);
    if (write) writeFileSync(file, text);
  }

  const verb = write ? "rewrapped" : "would be rewrapped";
  console.log(`\n${comments} comment(s) across ${touched} file(s) ${verb}`);
  return write || touched === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}

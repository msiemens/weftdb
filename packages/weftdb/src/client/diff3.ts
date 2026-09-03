/**
 * Text diff3 merge for §4.9 rebases after `merge_required`.
 *
 * `MergeResolver` is one function for the whole schema and sees only
 * `CanonicalBytes`, so it cannot consult a per-field codec. Codegen encodes
 * every diff3 field as raw UTF-8 (`diff3FieldCodec`), which is why a plain
 * `TextDecoder` is enough. Conflicts are embedded as markers in the returned
 * value: there is no separate conflicted channel.
 */

import type { MergeInput, MergeResolver } from "../core/client/types.ts";

export interface Diff3Result {
  readonly value: string;
  readonly conflicted: boolean;
}

export function diff3(base: string, local: string, remote: string): Diff3Result {
  if (local === remote) return { value: local, conflicted: false };
  if (base === local) return { value: remote, conflicted: false };
  if (base === remote) return { value: local, conflicted: false };

  const baseLines = base.split("\n");
  const localLines = local.split("\n");
  const remoteLines = remote.split("\n");
  if (baseLines.length === localLines.length && baseLines.length === remoteLines.length) {
    // Independent line edits merge; overlapping edits get conflict markers.
    const merged = baseLines.map((line, index) => {
      const localLine = localLines[index] ?? "";
      const remoteLine = remoteLines[index] ?? "";
      const localChanged = localLine !== line;
      const remoteChanged = remoteLine !== line;
      if (localChanged && !remoteChanged) return localLine;
      if (!localChanged && remoteChanged) return remoteLine;
      if (!localChanged && !remoteChanged) return line;
      if (localLine === remoteLine) return localLine;
      return conflictBlock(localLine, remoteLine);
    });
    return { value: merged.join("\n"), conflicted: merged.some((line) => line.includes("<<<<<<< WEFT_LOCAL")) };
  }

  const { lines, conflicted } = mergeByAnchors(baseLines, localLines, remoteLines);
  return { value: lines.join("\n"), conflicted };
}

export function hasConflictMarkers(value: string): boolean {
  return value.includes("<<<<<<< WEFT_LOCAL") && value.includes(">>>>>>> WEFT_REMOTE");
}

function conflictBlock(local: string, remote: string): string {
  return `<<<<<<< WEFT_LOCAL\n${local}\n=======\n${remote}\n>>>>>>> WEFT_REMOTE`;
}

function linesEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((line, index) => line === b[index]);
}

/**
 * Longest-common-subsequence match from `a` indices to `b` indices, by line
 * content. Used to find the base lines an edited side left untouched, so a
 * line-count-changing edit does not lose the correspondence.
 */
function lcsMatches(a: readonly string[], b: readonly string[]): Map<number, number> {
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const matches = new Map<number, number>();
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      matches.set(i, j);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return matches;
}

interface Anchor {
  readonly base: number;
  readonly local: number;
  readonly remote: number;
}

/**
 * Three-way merge for a base/local/remote of differing line counts. A base
 * line anchors the merge only where both sides left it untouched; between
 * two anchors each side's own chunk is compared against the other two, so
 * two independent line-count-changing edits get their own conflict markers
 * instead of one block spanning the whole value.
 */
function mergeByAnchors(
  baseLines: readonly string[],
  localLines: readonly string[],
  remoteLines: readonly string[],
): { lines: string[]; conflicted: boolean } {
  const localMatches = lcsMatches(baseLines, localLines);
  const remoteMatches = lcsMatches(baseLines, remoteLines);
  const anchors: Anchor[] = [];
  for (let index = 0; index < baseLines.length; index++) {
    const local = localMatches.get(index);
    const remote = remoteMatches.get(index);
    if (local !== undefined && remote !== undefined) anchors.push({ base: index, local, remote });
  }
  const points: Anchor[] = [
    { base: -1, local: -1, remote: -1 },
    ...anchors,
    { base: baseLines.length, local: localLines.length, remote: remoteLines.length },
  ];

  const outLines: string[] = [];
  let conflicted = false;
  for (let k = 1; k < points.length; k++) {
    const prev = points[k - 1];
    const cur = points[k];
    const baseChunk = baseLines.slice(prev.base + 1, cur.base);
    const localChunk = localLines.slice(prev.local + 1, cur.local);
    const remoteChunk = remoteLines.slice(prev.remote + 1, cur.remote);
    if (linesEqual(localChunk, remoteChunk)) {
      outLines.push(...localChunk);
    } else if (linesEqual(localChunk, baseChunk)) {
      outLines.push(...remoteChunk);
    } else if (linesEqual(remoteChunk, baseChunk)) {
      outLines.push(...localChunk);
    } else {
      conflicted = true;
      outLines.push(...conflictBlock(localChunk.join("\n"), remoteChunk.join("\n")).split("\n"));
    }
    if (cur.base < baseLines.length) outLines.push(baseLines[cur.base]);
  }
  return { lines: outLines, conflicted };
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();

/**
 * Maps absent base or current values to empty text. §2.10 absence is a real
 * state; diff3 has no third value for it.
 */
export const diff3MergeResolver: MergeResolver = ({ local, base, current }: MergeInput) => {
  const localText = decoder.decode(local);
  const baseText = base === null ? "" : decoder.decode(base);
  const currentText = current.kind === "absent" ? "" : decoder.decode(current.record.value);
  const { value } = diff3(baseText, localText, currentText);
  return encoder.encode(value);
};

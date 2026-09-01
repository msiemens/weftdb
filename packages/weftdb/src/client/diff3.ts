/**
 * Text diff3 merge for §4.9 rebases after `merge_required`.
 *
 * `MergeResolver` is one function for the whole schema and sees only
 * `CanonicalBytes`, so it cannot consult a per-field codec. Codegen encodes
 * every diff3 field as raw UTF-8 (`diff3FieldCodec`), which is why a plain
 * `TextDecoder` is enough. Conflicts are embedded as markers in the returned
 * value: there is no separate conflicted channel.
 */

import type { MergeInput, MergeResolver } from "../core/client/retry.ts";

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

  return { value: conflictBlock(local, remote), conflicted: true };
}

export function hasConflictMarkers(value: string): boolean {
  return value.includes("<<<<<<< WEFT_LOCAL") && value.includes(">>>>>>> WEFT_REMOTE");
}

function conflictBlock(local: string, remote: string): string {
  return `<<<<<<< WEFT_LOCAL\n${local}\n=======\n${remote}\n>>>>>>> WEFT_REMOTE`;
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

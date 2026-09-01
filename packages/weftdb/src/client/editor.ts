/**
 * Holds relay-confirmed field edits while the local editor has focus, so a
 * live keystroke is not overwritten. Decides when a remote edit is safe to
 * apply; does not call `TableMutations.set()`.
 */
import type { FieldName, RowUid, TableName } from "../core/protocol/index.ts";

export interface BufferedRemoteEdit {
  readonly tableName: TableName;
  readonly rowUid: RowUid;
  readonly fieldName: FieldName;
  readonly value: string;
}

export class Diff3EditorBuffer {
  #focused = false;
  readonly #pending: BufferedRemoteEdit[] = [];

  focus(): void {
    this.#focused = true;
  }

  /** Releases every edit held while focused. */
  blur(): readonly BufferedRemoteEdit[] {
    this.#focused = false;
    return this.flush();
  }

  /** Holds the edit while focused; otherwise returns it immediately. */
  receiveRemote(edit: BufferedRemoteEdit): readonly BufferedRemoteEdit[] {
    if (this.#focused) {
      this.#pending.push(edit);
      return [];
    }
    return [edit];
  }

  flush(): readonly BufferedRemoteEdit[] {
    const edits = [...this.#pending];
    this.#pending.length = 0;
    return edits;
  }
}

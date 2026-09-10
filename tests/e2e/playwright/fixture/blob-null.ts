import { adoptWaSqlite, waSqliteExecutor } from "../../../../packages/weftdb/src/client/storage/wasm-sqlite.ts";
import type { SqlRow } from "../../../../packages/weftdb/src/shared/sql/executor.ts";

interface Shape {
  readonly ty: string;
  readonly len: number | null;
}

async function main(): Promise<void> {
  const [{ default: factory }, SQLite] = await Promise.all([
    import("wa-sqlite/dist/wa-sqlite-async.mjs"),
    import("wa-sqlite"),
  ]);
  const module = await factory();
  const sqlite3 = adoptWaSqlite(SQLite.Factory(module));
  const handle = await sqlite3.open_v2(":memory:");
  const executor = waSqliteExecutor(sqlite3, handle);

  await executor.run({ sql: "CREATE TABLE b (k TEXT PRIMARY KEY, v BLOB)", parameters: [] });
  await executor.run({ sql: "INSERT INTO b (k, v) VALUES (?, ?)", parameters: ["empty", new Uint8Array(0)] });
  await executor.run({ sql: "INSERT INTO b (k, v) VALUES (?, ?)", parameters: ["full", new Uint8Array([1, 2, 3])] });

  const shape = (k: string): Promise<Shape | undefined> =>
    executor.get({
      sql: "SELECT typeof(v) AS ty, length(v) AS len FROM b WHERE k = ?",
      parameters: [k],
      decode: (row: SqlRow): Shape => ({
        ty: String(row["ty"]),
        len: row["len"] === null || row["len"] === undefined ? null : Number(row["len"]),
      }),
    });

  const result = { empty: await shape("empty"), full: await shape("full") };
  const el = document.querySelector("#result");
  if (el !== null) el.textContent = JSON.stringify(result);
}

main().catch((error: unknown) => {
  const el = document.querySelector("#result");
  if (el !== null) el.textContent = `error: ${String(error)}`;
});

/**
 * `generateRelayDdl`: every §2.14 table is present, and `fields` has no
 * `txn_id` (unlike `txn_attempt_receipts`).
 */
import { describe, expect, it } from "vitest";

import { generateRelayDdl } from "./ddl.ts";

describe("generateRelayDdl", () => {
  it("generates relay DDL for every §2.14 table and no txn_id on fields", () => {
    const ddl = generateRelayDdl();
    for (const table of ["fields", "rows", "scope_state", "schema_versions", "writers", "txn_attempt_receipts"]) {
      expect(ddl).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    const fieldsTable = ddl.slice(
      ddl.indexOf("CREATE TABLE IF NOT EXISTS fields"),
      ddl.indexOf("CREATE TABLE IF NOT EXISTS rows"),
    );
    expect(fieldsTable).not.toContain("txn_id");
  });
});

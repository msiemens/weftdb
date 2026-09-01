/**
 * Splits a DDL script on statement-ending semicolons.
 * Semicolons inside `'`/`"` literals are ignored; escaped quotes (`''`, `""`)
 * are not treated as closers.
 */
export function splitSql(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;

  /** Open quote character, or undefined outside a literal or identifier. */
  let quote: string | undefined;

  for (let index = 0; index < sql.length; index += 1) {
    const character = sql[index];

    if (quote !== undefined) {
      if (character !== quote) continue;
      if (sql[index + 1] === quote) {
        // Escaped quote: skip the pair.
        index += 1;
        continue;
      }
      quote = undefined;
      continue;
    }

    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }

    if (character === ";") {
      statements.push(sql.slice(start, index));
      start = index + 1;
    }
  }

  statements.push(sql.slice(start));
  return statements.map((statement) => statement.trim()).filter((statement) => statement.length > 0);
}

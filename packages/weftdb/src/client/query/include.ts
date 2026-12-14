import type { TableName } from "../../core/protocol/index.ts";
import type { RowUidQuery } from "./kysely.ts";
import { useWeftQuerySnapshot, type ExternalStore, type QueryContext } from "./source.ts";
import { reactiveSqlQuery, type MaterializedRow, type ReactiveSqlQuery } from "./subscriptions.ts";

const ROW_UID_COLUMN = "_weft_row_uid";

export interface IncludeRelationship {
  readonly table: string;
  readonly many: boolean;
  readonly localField: string;
  readonly foreignField: string;
}

export interface IncludeTable {
  readonly name: string;
  readonly decode: (row: MaterializedRow) => object;
  readonly select: () => AnyRowUidQuery;
  readonly relationships: Readonly<Record<string, IncludeRelationship>>;
}

export type IncludeTables = Readonly<Record<string, IncludeTable>>;

interface AnyRowUidQuery {
  where(column: string, operator: "in", value: unknown): AnyRowUidQuery;
  orderBy(column: string): AnyRowUidQuery;
  clearSelect(): { select(column: string): unknown };
  toOperationNode(): { readonly limit?: unknown; readonly offset?: unknown };
  compile(): { readonly sql: string; readonly parameters: readonly unknown[] };
}

type Narrow = (query: AnyRowUidQuery) => AnyRowUidQuery;

interface LooseIncludeOptions {
  readonly query?: Narrow;
  readonly include?: Readonly<Record<string, LooseIncludeValue>>;
}

type LooseIncludeValue = true | Narrow | LooseIncludeOptions;

export interface RelationType {
  readonly many: boolean;
  readonly target: string;
}

export interface TableType {
  readonly row: object;
  readonly relationships: Readonly<Record<string, RelationType>>;
}

export type SchemaTypes = Readonly<Record<string, TableType>>;

export type NarrowFor<DB, Table extends string> = Table extends keyof DB & string
  ? (query: RowUidQuery<DB, Table>) => RowUidQuery<DB, Table>
  : never;

export type IncludeValue<M extends SchemaTypes, DB, Table extends keyof M & string> =
  true | NarrowFor<DB, Table> | { readonly query?: NarrowFor<DB, Table>; readonly include?: IncludeMap<M, DB, Table> };

export type IncludeMap<M extends SchemaTypes, DB, Table extends keyof M & string> = {
  readonly [R in keyof M[Table]["relationships"] & string]?: IncludeValue<
    M,
    DB,
    M[Table]["relationships"][R]["target"] & keyof M & string
  >;
};

export type StrictInclude<M extends SchemaTypes, Table extends keyof M & string, I> = {
  readonly [K in Exclude<keyof I, keyof M[Table]["relationships"]>]: never;
} & {
  readonly [K in keyof I & keyof M[Table]["relationships"]]?: StrictNested<
    M,
    M[Table]["relationships"][K]["target"] & keyof M & string,
    I[K]
  >;
};

type StrictNested<M extends SchemaTypes, Target extends keyof M & string, V> = V extends {
  readonly include: infer N;
}
  ? { readonly include: StrictInclude<M, Target, N> }
  : unknown;

export interface WatchOptions<M extends SchemaTypes, DB, Table extends keyof M & string, I> {
  readonly query?: NarrowFor<DB, Table>;
  readonly include?: IncludeMap<M, DB, Table> & I & StrictInclude<M, Table, I>;
}

export type IncludedRow<M extends SchemaTypes, Table extends keyof M & string, I> = M[Table]["row"] & {
  readonly [R in keyof I & keyof M[Table]["relationships"]]: IncludedValue<M, M[Table]["relationships"][R], I[R]>;
};

type IncludedValue<M extends SchemaTypes, Rel extends RelationType, V> = Rel["many"] extends true
  ? readonly IncludedTarget<M, Rel["target"], V>[]
  : IncludedTarget<M, Rel["target"], V> | undefined;

type IncludedTarget<M extends SchemaTypes, Target extends string, V> = Target extends keyof M & string
  ? V extends { readonly include: infer N }
    ? IncludedRow<M, Target, N>
    : M[Target]["row"]
  : never;

interface StatementNode {
  readonly name: string;
  readonly relationship: IncludeRelationship | undefined;
  readonly table: IncludeTable;
  readonly statement: ReactiveSqlQuery;
  readonly children: readonly StatementNode[];
  readonly builder: AnyRowUidQuery;
}

const storesByContext = new WeakMap<
  QueryContext,
  WeakMap<IncludeTables, Map<string, ExternalStore<readonly object[] | undefined>>>
>();

export function watchWithIncludes<Row extends object>(
  context: QueryContext,
  tables: IncludeTables,
  tableName: string,
  watchOptions: { readonly query?: unknown; readonly include?: unknown } | undefined,
): ExternalStore<readonly Row[] | undefined> {
  const table = tables[tableName];
  if (table === undefined) throw new Error(`unknown table ${JSON.stringify(tableName)}`);
  const options = watchOptions as LooseIncludeOptions | undefined;
  const root = buildNode(tables, "", table, undefined, undefined, options?.query, options?.include);
  const key = `${tableName}\0${treeKey(root)}`;

  let byTables = storesByContext.get(context);
  if (byTables === undefined) {
    byTables = new WeakMap();
    storesByContext.set(context, byTables);
  }
  let byKey = byTables.get(tables);
  if (byKey === undefined) {
    byKey = new Map();
    byTables.set(tables, byKey);
  }
  const existing = byKey.get(key);
  if (existing !== undefined) return existing as ExternalStore<readonly Row[] | undefined>;
  const store = createStore(context, root);
  byKey.set(key, store);
  return store as ExternalStore<readonly Row[] | undefined>;
}

function treeKey(node: StatementNode): string {
  return JSON.stringify([node.statement.cacheKey, node.children.map((child) => [child.name, treeKey(child)])]);
}

function buildNode(
  tables: IncludeTables,
  name: string,
  table: IncludeTable,
  relationship: IncludeRelationship | undefined,
  parent: StatementNode | undefined,
  narrow: Narrow | undefined,
  include: Readonly<Record<string, LooseIncludeValue>> | undefined,
): StatementNode {
  let builder = table.select();
  if (parent !== undefined && relationship !== undefined) {
    builder = builder.where(
      relationship.foreignField,
      "in",
      parent.builder.clearSelect().select(relationship.localField),
    );
  }
  if (narrow !== undefined) builder = narrow(builder);
  if (parent !== undefined) {
    const node = builder.toOperationNode();
    if (node.limit !== undefined || node.offset !== undefined) {
      throw new Error(`include ${JSON.stringify(name)} sets limit or offset; per-parent limits are not supported`);
    }
  }
  builder = builder.orderBy(ROW_UID_COLUMN);
  const statement = reactiveSqlQuery({ tableName: table.name as TableName, query: builder.compile() });

  const children: StatementNode[] = [];
  const node: StatementNode = { name, relationship, table, statement, builder, children };
  for (const [childName, value] of Object.entries(include ?? {})) {
    const childRelationship = table.relationships[childName];
    if (childRelationship === undefined) {
      throw new Error(`${JSON.stringify(table.name)} has no relationship ${JSON.stringify(childName)}`);
    }
    const target = tables[childRelationship.table];
    if (target === undefined) throw new Error(`unknown table ${JSON.stringify(childRelationship.table)}`);
    const options: LooseIncludeOptions = value === true ? {} : typeof value === "function" ? { query: value } : value;
    children.push(buildNode(tables, childName, target, childRelationship, node, options.query, options.include));
  }
  return node;
}

function flatten(node: StatementNode): readonly StatementNode[] {
  return [node, ...node.children.flatMap(flatten)];
}

const NO_ROWS: readonly never[] = [];

interface NodeState {
  previous: Map<string, { readonly decoded: object; readonly parts: readonly unknown[]; readonly output: object }>;
  readonly decoded: WeakMap<MaterializedRow, object>;
}

function createStore(context: QueryContext, root: StatementNode): ExternalStore<readonly object[] | undefined> {
  const nodes = flatten(root);
  const sources = nodes.map((node) => useWeftQuerySnapshot(context, node.statement));
  const states = new Map<StatementNode, NodeState>(
    nodes.map((node) => [node, { previous: new Map(), decoded: new WeakMap() }]),
  );

  const decodeRow = (node: StatementNode, row: MaterializedRow): object => {
    const state = states.get(node) as NodeState;
    let decoded = state.decoded.get(row);
    if (decoded === undefined) {
      decoded = node.table.decode(row);
      state.decoded.set(row, decoded);
    }
    return decoded;
  };

  const assemble = (node: StatementNode, inputs: ReadonlyMap<StatementNode, readonly MaterializedRow[]>) => {
    const state = states.get(node) as NodeState;
    const rows = inputs.get(node) ?? NO_ROWS;
    const related = node.children.map((child) => {
      const relationship = child.relationship as IncludeRelationship;
      const foreignKey = decodedKey(relationship.foreignField);
      const groups = new Map<string, object[]>();
      for (const output of assemble(child, inputs)) {
        const key = joinValue((output as Record<string, unknown>)[foreignKey]);
        if (key === undefined) continue;
        const bucket = groups.get(key);
        if (bucket === undefined) groups.set(key, [output]);
        else bucket.push(output);
      }
      return { child, relationship, groups, localKey: decodedKey(relationship.localField) };
    });

    const previous = state.previous;
    const next: NodeState["previous"] = new Map();
    const outputs = rows.map((row) => {
      const decoded = decodeRow(node, row);
      if (related.length === 0) return decoded;
      const prior = previous.get(String(row.rowUid));
      const parts = related.map(({ relationship, groups, localKey }, index) => {
        const key = joinValue((decoded as Record<string, unknown>)[localKey]);
        const bucket = key === undefined ? undefined : groups.get(key);
        if (!relationship.many) return bucket?.[0];
        const before = prior?.parts[index] as readonly unknown[] | undefined;
        if (before !== undefined && sameElements(before, bucket ?? NO_ROWS)) return before;
        return bucket ?? NO_ROWS;
      });
      if (
        prior !== undefined &&
        prior.decoded === decoded &&
        parts.every((part, index) => part === prior.parts[index])
      ) {
        next.set(String(row.rowUid), prior);
        return prior.output;
      }
      const output: Record<string, unknown> = { ...decoded };
      related.forEach(({ child }, index) => {
        output[child.name] = parts[index];
      });
      next.set(String(row.rowUid), { decoded, parts, output });
      return output;
    });
    state.previous = next;
    return outputs;
  };

  let lastInputs: readonly (readonly MaterializedRow[] | undefined)[] | undefined;
  let lastOutput: readonly object[] | undefined;
  return {
    subscribe: (onStoreChange) => {
      const unsubscribers = sources.map((source) => source.subscribe(onStoreChange));
      return () => {
        for (const unsubscribe of unsubscribers) unsubscribe();
      };
    },
    getSnapshot: () => {
      const inputs = sources.map((source) => source.getSnapshot());
      if (lastInputs !== undefined && inputs.every((input, index) => input === lastInputs?.[index])) {
        return lastOutput;
      }
      lastInputs = inputs;
      if (inputs.some((input) => input === undefined)) {
        lastOutput = undefined;
        return lastOutput;
      }
      const output = assemble(root, new Map(nodes.map((node, index) => [node, inputs[index] ?? NO_ROWS])));
      if (lastOutput === undefined || !sameElements(lastOutput, output)) lastOutput = output;
      return lastOutput;
    },
  };
}

/** §2.6 */
function decodedKey(field: string): string {
  return field === ROW_UID_COLUMN ? "rowUid" : field;
}

function joinValue(value: unknown): string | undefined {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : undefined;
}

function sameElements(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((element, index) => element === b[index]);
}

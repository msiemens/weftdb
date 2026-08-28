import {
  AliasNode,
  BinaryOperationNode,
  ColumnNode,
  DummyDriver,
  IdentifierNode,
  Kysely,
  OperationNodeTransformer,
  OperatorNode,
  QueryNode,
  ReferenceNode,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  TableNode,
  ValueNode,
} from "kysely";
import type { KyselyPlugin, OperationNode, PluginTransformQueryArgs, PluginTransformResultArgs } from "kysely";
import type { SelectQueryBuilder } from "kysely";

/**
 * A statement over one collection that is already scoped and already selects `id`, which is what
 * the engine needs of it and what a generated query builder hands to a caller to chain onto.
 * Named here so generated code has no import of its own from `kysely`: an application that never
 * declared the dependency still resolves this through `weftdb`.
 */
export type ScopedRowQuery<DB, TB extends keyof DB & string> = SelectQueryBuilder<DB, TB, { id: string }>;

/** The liveness register a deleted row carries (§5.9). NULL is live. */
export const DELETED_HLC_COLUMN = "_weft_deleted_hlc";

/**
 * Adds `<table>._weft_deleted_hlc is null` to every table a select reads, at the top level of that
 * select's `where`.
 *
 * §5.9 makes deletion a row-level register, so a deleted row is still in the table a statement runs
 * against and a statement saying nothing about the register matches it. Qualified by table because
 * a join reads two of them, and bare `_weft_deleted_hlc` is ambiguous the moment there is a second.
 *
 * ANDed at the top level after the caller's own predicates, so an `or` group the caller built stays
 * parenthesised inside it, and `limit` counts rows that survived the filter.
 */
class LivenessTransformer extends OperationNodeTransformer {
  protected override transformSelectQuery(node: Parameters<OperationNodeTransformer["transformSelectQuery"]>[0]) {
    const transformed = super.transformSelectQuery(node);
    return readTables(transformed).reduce(
      (query, table) =>
        QueryNode.cloneWithWhere(
          query,
          BinaryOperationNode.create(
            ReferenceNode.create(ColumnNode.create(DELETED_HLC_COLUMN), TableNode.create(table)),
            OperatorNode.create("is"),
            ValueNode.createImmediate(null),
          ),
        ),
      transformed,
    );
  }
}

/** The tables a select reads, in `from` and in every join, by the name a column reference uses. */
function readTables(node: ReturnType<OperationNodeTransformer["transformSelectQuery"]>): readonly string[] {
  const sources: OperationNode[] = [...(node.from?.froms ?? []), ...(node.joins ?? []).map((join) => join.table)];
  const names: string[] = [];
  for (const source of sources) {
    // An alias is what a column reference has to name, so the alias wins where there is one.
    const named = AliasNode.is(source) ? source.alias : source;
    if (TableNode.is(named)) names.push(named.table.identifier.name);
    else if (IdentifierNode.is(named)) names.push(named.name);
  }
  return names;
}

const livenessPlugin: KyselyPlugin = {
  transformQuery: (args: PluginTransformQueryArgs) => new LivenessTransformer().transformNode(args.node),
  transformResult: (args: PluginTransformResultArgs) => Promise.resolve(args.result),
};

/**
 * A Kysely instance that can build and `.compile()` queries but never runs one. `DummyDriver`
 * refuses every connection/transaction call, so the only thing this is good for is producing
 * `{sql, parameters}`, which is exactly what §3.2 wants. The builder lives on the main thread, and
 * only the compiled query crosses to the worker, where a `SqlExecutor` is the one thing that
 * actually runs SQL. The `Sqlite*` adapter/introspector/compiler pair is Kysely's own documented
 * recipe for "compile-only" use and matches the local SQLite dialect this project targets.
 *
 * Every statement compiled here carries the liveness filter, which is why it is the boundary: a
 * query author never writes the predicate and cannot leave it out, and `reactiveSqlQuery` refuses
 * a compiled statement that arrived without one.
 */
export function compileOnlyKysely<DB>(): Kysely<DB> {
  return new Kysely<DB>({
    dialect: {
      createAdapter: () => new SqliteAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new SqliteIntrospector(db),
      createQueryCompiler: () => new SqliteQueryCompiler(),
    },
  }).withPlugin(livenessPlugin);
}

import {
  AliasNode,
  BinaryOperationNode,
  CaseNode,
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
  WhenNode,
} from "kysely";
import type { KyselyPlugin, OperationNode, PluginTransformQueryArgs, PluginTransformResultArgs } from "kysely";
import type { SelectQueryBuilder } from "kysely";

/**
 * Select builder that includes `_weft_row_uid`: physical identity (§2.6),
 * not the domain `id` field. Exported so callers need no Kysely dependency.
 */
export type RowUidQuery<DB, TB extends keyof DB & string> = SelectQueryBuilder<DB, TB, { _weft_row_uid: string }>;

/**
 * §7.11 visible liveness column. Reflects an unsettled local delete/restore
 * optimistically; this plugin never reads `_weft_relay_liveness_state`.
 */
export const LIVENESS_STATE_COLUMN = "_weft_liveness_state";

/**
 * Appends `<table>._weft_liveness_state = 'live'` for every FROM/JOIN table.
 * Qualified by table name so joins stay unambiguous.
 */
class LivenessTransformer extends OperationNodeTransformer {
  protected override transformSelectQuery(node: Parameters<OperationNodeTransformer["transformSelectQuery"]>[0]) {
    const transformed = super.transformSelectQuery(node);
    return readTables(transformed).reduce(
      (query, table) =>
        QueryNode.cloneWithWhere(
          query,
          BinaryOperationNode.create(
            ReferenceNode.create(ColumnNode.create(LIVENESS_STATE_COLUMN), TableNode.create(table)),
            OperatorNode.create("="),
            ValueNode.createImmediate("live"),
          ),
        ),
      transformed,
    );
  }
}

/** FROM/JOIN table names; prefers aliases when present. */
function readTables(node: ReturnType<OperationNodeTransformer["transformSelectQuery"]>): readonly string[] {
  const sources: OperationNode[] = [...(node.from?.froms ?? []), ...(node.joins ?? []).map((join) => join.table)];
  const names: string[] = [];
  for (const source of sources) {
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

/** `table.column` → declared read-time default for an absent value. */
type FieldDefaults = ReadonlyMap<string, unknown>;

/**
 * Rewrites a defaulted column reference in a predicate to
 * `CASE WHEN "_weft_present_<column>" = 0 THEN default ELSE column END`.
 *
 * §2.10 keeps a stored null under this rewrite; only ABSENT gets the default.
 * §8.21: the default is never persisted.
 */
class DefaultsTransformer extends OperationNodeTransformer {
  constructor(private readonly defaults: FieldDefaults) {
    super();
  }

  /**
   * Rewrite predicates only. Selected values come from the decoded cache, so
   * comparison is the only place SQL and the reader can disagree. Operands
   * are plain `OperationNode`s and can be wrapped; a `ReferenceNode` cannot.
   */
  protected override transformBinaryOperation(
    node: Parameters<OperationNodeTransformer["transformBinaryOperation"]>[0],
  ) {
    const transformed = super.transformBinaryOperation(node);
    return {
      ...transformed,
      leftOperand: this.#gated(transformed.leftOperand),
      rightOperand: this.#gated(transformed.rightOperand),
    };
  }

  #gated(operand: OperationNode): OperationNode {
    if (!ReferenceNode.is(operand) || !ColumnNode.is(operand.column)) return operand;
    const column = operand.column.column.name;
    const tableNode = operand.table !== undefined && TableNode.is(operand.table) ? operand.table : undefined;
    const table = tableNode === undefined ? null : tableNode.table.identifier.name;
    const fallback =
      (table === null ? undefined : this.defaults.get(`${table}.${column}`)) ?? this.defaults.get(column);
    if (fallback === undefined) return operand;
    const isAbsent = BinaryOperationNode.create(
      ReferenceNode.create(ColumnNode.create(`_weft_present_${column}`), tableNode),
      OperatorNode.create("="),
      ValueNode.createImmediate(0),
    );
    const when = WhenNode.cloneWithResult(WhenNode.create(isAbsent), ValueNode.createImmediate(fallback));
    return CaseNode.cloneWith(CaseNode.cloneWithWhen(CaseNode.create(), when), { else: operand });
  }
}

/**
 * `compileOnlyKysely` plus declared read-time defaults. A separate entry so
 * a caller without a schema cannot silently compile predicates that disagree
 * with decoded rows.
 */
export function compileOnlyKyselyWithDefaults<DB>(defaults: FieldDefaults): Kysely<DB> {
  const plugin: KyselyPlugin = {
    transformQuery: (args: PluginTransformQueryArgs) => new DefaultsTransformer(defaults).transformNode(args.node),
    transformResult: (args: PluginTransformResultArgs) => Promise.resolve(args.result),
  };
  return compileOnlyKysely<DB>().withPlugin(plugin);
}

/**
 * Compile-only Kysely (`DummyDriver`). Produces SQL on the main thread for a
 * separate executor, and always applies the liveness filter.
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

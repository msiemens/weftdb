/**
 * Parser for `quint run --mbt --out-itf` output (notes/quint-design.md §1
 * "Method"). Turns the ITF wire encoding (`#bigint`, `#tup`, `#set`, `#map`,
 * `{tag,value}` options) into plain JS values a translator can pattern-match
 * on, without a static type for every Quint record shape.
 */

export type ItfValue = string | number | boolean | readonly ItfValue[] | ItfMap | ItfRecord | null;

/** A Quint `a -> b` map, kept as entries: a record key is not a JS string. */
export type ItfMap = { readonly kind: "map"; readonly entries: ReadonlyArray<readonly [ItfValue, ItfValue]> };

/** A plain Quint record (`{ field: ... }`), decoded fields by name. */
export type ItfRecord = { readonly kind: "record"; readonly fields: Readonly<Record<string, ItfValue>> };

export function isItfRecord(value: ItfValue): value is ItfRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value) && (value as ItfRecord).kind === "record";
}

export function isItfMap(value: ItfValue): value is ItfMap {
  return typeof value === "object" && value !== null && !Array.isArray(value) && (value as ItfMap).kind === "map";
}

/** Field access that throws with a useful message rather than returning `undefined`. */
export function field(value: ItfValue, name: string): ItfValue {
  if (!isItfRecord(value)) {
    throw new Error(`expected an ITF record to read field "${name}", got ${JSON.stringify(value)}`);
  }
  if (!(name in value.fields)) {
    throw new Error(`ITF record has no field "${name}": ${JSON.stringify(Object.keys(value.fields))}`);
  }
  return value.fields[name];
}

export function hasField(value: ItfValue, name: string): boolean {
  return isItfRecord(value) && name in value.fields;
}

export function asNumber(value: ItfValue): number {
  if (typeof value !== "number") throw new Error(`expected a number, got ${JSON.stringify(value)}`);
  return value;
}

export function asString(value: ItfValue): string {
  if (typeof value !== "string") throw new Error(`expected a string, got ${JSON.stringify(value)}`);
  return value;
}

export function asBool(value: ItfValue): boolean {
  if (typeof value !== "boolean") throw new Error(`expected a boolean, got ${JSON.stringify(value)}`);
  return value;
}

/** A primitive ITF value rendered as a string, for building keys and ids. Throws on a record/map/array. */
export function primitiveString(value: ItfValue): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  throw new Error(`expected a primitive ITF value, got ${JSON.stringify(value)}`);
}

export function mapGet(map: ItfValue, key: ItfValue): ItfValue | undefined {
  if (!isItfMap(map)) throw new Error(`expected an ITF map, got ${JSON.stringify(map)}`);
  const needle = JSON.stringify(key);
  for (const [k, v] of map.entries) {
    if (JSON.stringify(k) === needle) return v;
  }
  return undefined;
}

/** Raw JSON shapes `quint --out-itf` emits for one value. */
type RawItf =
  | string
  | number
  | boolean
  | { readonly "#bigint": string }
  | { readonly "#tup": readonly RawItf[] }
  | { readonly "#set": readonly RawItf[] }
  | { readonly "#map": ReadonlyArray<readonly [RawItf, RawItf]> }
  | { readonly "#unserializable": string }
  | { readonly tag: "Some" | "None"; readonly value: RawItf }
  | { readonly [field: string]: RawItf };

/**
 * Unwraps one ITF-encoded value. A bare JSON object with no recognized tag
 * key is a Quint record: every own key is a field. `#bigint` narrows to
 * `number` (every quantity in this model is small); a value outside
 * `Number.isSafeInteger` throws rather than silently losing precision.
 */
export function unwrapItf(raw: RawItf): ItfValue {
  if (raw === null || typeof raw === "string" || typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw;
  if (Array.isArray(raw)) return raw.map(unwrapItf);

  const obj = raw as Record<string, RawItf>;
  if ("#bigint" in obj) {
    const n = Number(obj["#bigint"]);
    if (!Number.isSafeInteger(n)) {
      throw new Error(`ITF #bigint ${JSON.stringify(obj["#bigint"])} is not representable as a safe integer`);
    }
    return n;
  }
  if ("#tup" in obj) return (obj["#tup"] as unknown as readonly RawItf[]).map(unwrapItf);
  if ("#set" in obj) return (obj["#set"] as unknown as readonly RawItf[]).map(unwrapItf);
  if ("#map" in obj) {
    const entries = (obj["#map"] as unknown as ReadonlyArray<readonly [RawItf, RawItf]>).map(
      ([k, v]) => [unwrapItf(k), unwrapItf(v)] as const,
    );
    return { kind: "map", entries };
  }
  if ("#unserializable" in obj) return obj["#unserializable"] as unknown as string;
  if ("tag" in obj && "value" in obj && (obj.tag === "Some" || obj.tag === "None")) {
    // An Option surfaces here only when a field of some record happens to be
    // one; `nondetPicks` is unwrapped separately by `readNondetPicks`.
    return obj.tag === "None" ? null : unwrapItf(obj.value);
  }
  const fields: Record<string, ItfValue> = {};
  for (const key of Object.keys(obj)) fields[key] = unwrapItf(obj[key]);
  return { kind: "record", fields };
}

/** One `Some`/`None`-tagged `nondet` binding, as recorded by `--mbt`. */
export interface NondetPick {
  readonly some: boolean;
  readonly value: ItfValue;
}

export interface QuintItfState {
  readonly index: number;
  readonly actionTaken: string;
  readonly picks: Readonly<Record<string, NondetPick>>;
  /** Every `<module>::<var>` state variable at this state, unwrapped. */
  readonly vars: Readonly<Record<string, ItfValue>>;
}

export interface QuintItfTrace {
  readonly states: readonly QuintItfState[];
}

interface RawItfFile {
  readonly "#meta"?: unknown;
  readonly vars: readonly string[];
  readonly states: ReadonlyArray<Record<string, unknown>>;
}

function readNondetPicks(raw: unknown): Readonly<Record<string, NondetPick>> {
  const out: Record<string, NondetPick> = {};
  if (raw === undefined || raw === null) return out;
  const obj = raw as Record<string, { readonly tag: "Some" | "None"; readonly value: RawItf }>;
  for (const key of Object.keys(obj)) {
    const entry = obj[key];
    out[key] = { some: entry.tag === "Some", value: entry.tag === "Some" ? unwrapItf(entry.value) : null };
  }
  return out;
}

/**
 * Parses one `quint run --mbt --out-itf` JSON document. `vars` names every
 * `<module>::<qualified-var>` key so a caller can look up state by its
 * unqualified name (`clients`, `relay`, `net`, `ghost`) without hardcoding
 * the `weftSmall::weft::` prefix, which changes with `--main`.
 */
export function parseItfTrace(raw: unknown): QuintItfTrace {
  const doc = raw as RawItfFile;
  const states: QuintItfState[] = doc.states.map((rawState, index) => {
    const actionTaken = rawState["mbt::actionTaken"];
    if (typeof actionTaken !== "string") {
      throw new Error(`state ${index} has no "mbt::actionTaken" string; was this run produced with --mbt?`);
    }
    const picks = readNondetPicks(rawState["mbt::nondetPicks"]);
    const vars: Record<string, ItfValue> = {};
    for (const key of Object.keys(rawState)) {
      if (key === "mbt::actionTaken" || key === "mbt::nondetPicks" || key === "#meta") continue;
      const unqualified = key.slice(key.lastIndexOf("::") + 2);
      vars[unqualified] = unwrapItf(rawState[key] as RawItf);
    }
    return { index, actionTaken, picks, vars };
  });
  return { states };
}

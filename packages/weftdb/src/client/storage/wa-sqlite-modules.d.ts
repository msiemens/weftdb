/** Minimal typings for wa-sqlite. */

declare module "wa-sqlite/dist/wa-sqlite-async.mjs" {
  const factory: () => Promise<object>;
  export default factory;
}

declare module "wa-sqlite/dist/wa-sqlite.mjs" {
  const factory: (config?: { readonly wasmBinary?: ArrayBufferView }) => Promise<object>;
  export default factory;
}

declare module "wa-sqlite" {
  export function Factory(module: object): unknown;
}

declare module "wa-sqlite/src/examples/IDBBatchAtomicVFS.js" {
  export class IDBBatchAtomicVFS {
    static create(name: string, module: object): Promise<{ close(): unknown }>;
  }
}

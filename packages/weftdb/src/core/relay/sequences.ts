import type {
  CreatorRowSeq,
  DeviceTxnSeq,
  RelaySeq,
  SchemaGeneration,
  TombstoneSeq,
  WriterFence,
} from "../protocol/index.ts";

export const asRelaySeq = (n: number): RelaySeq => n as RelaySeq;
export const asTombstoneSeq = (n: number): TombstoneSeq => n as TombstoneSeq;
export const asCreatorRowSeq = (n: number): CreatorRowSeq => n as CreatorRowSeq;
export const asDeviceTxnSeq = (n: number): DeviceTxnSeq => n as DeviceTxnSeq;
export const asSchemaGeneration = (n: number): SchemaGeneration => n as SchemaGeneration;
export const asWriterFence = (n: number): WriterFence => n as WriterFence;

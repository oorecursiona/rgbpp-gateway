import { ccc } from "@ckb-ccc/shell";
import { cccA } from "@ckb-ccc/shell/advanced";

/** CKB JSON-RPC transaction format, the storage and wire form of virtual txs (§10). */
export type JsonRpcTransaction = cccA.JsonRpcTransaction;

export function txToJson(tx: ccc.TransactionLike): JsonRpcTransaction {
  return cccA.JsonRpcTransformers.transactionFrom(tx);
}

export function txFromJson(json: JsonRpcTransaction): ccc.Transaction {
  return cccA.JsonRpcTransformers.transactionTo(json);
}

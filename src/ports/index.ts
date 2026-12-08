import type { ccc } from "@ckb-ccc/shell";
import type { components } from "../adapters/indexer/openapi.js";

// ---------------------------------------------------------------------------
// rgbpp-indexer (§2.1). Types are generated from its committed OpenAPI spec, so
// contract drift surfaces at compile time.
// ---------------------------------------------------------------------------

export type IndexerSchemas = components["schemas"];
export type CellDto = IndexerSchemas["CellDto"];
export type IndexerStatus = IndexerSchemas["StatusDto"];
export type AddressAssets = IndexerSchemas["AddressAssetsResponse"];
export type TransactionStatus = IndexerSchemas["TransactionStatusResponse"];
export type TransitionResolution = IndexerSchemas["TransitionResolutionDto"];
export type TransitionDto = IndexerSchemas["TransitionDto"];
export type SpendStatus = IndexerSchemas["SpendStatusDto"];

export interface IndexerClient {
  status(): Promise<IndexerStatus>;
  assetsByBtcAddress(address: string, opts?: { reconcile?: boolean }): Promise<AddressAssets>;
  /** `cells[i]` holds the cells bound to `outpoints[i]`. */
  cellsBatch(outpoints: string[]): Promise<CellDto[][]>;
  cellsByBtcTxid(txid: string): Promise<CellDto[]>;
  /** null when the indexer answers 404. */
  transaction(btcTxid: string): Promise<TransactionStatus | null>;
  transition(ckbTxHash: string): Promise<TransitionDto | null>;
  refresh(outpoints: string[]): Promise<{ outpoint: string; status: SpendStatus }[]>;
  /** Verbatim passthrough for the read-only routes of §8. */
  forward(req: { method: "GET" | "POST"; path: string; query?: string; body?: unknown }): Promise<{
    status: number;
    body: unknown;
  }>;
}

// ---------------------------------------------------------------------------
// BTC data source (§2.2, §8). Shapes are Esplora-like and backend independent.
// ---------------------------------------------------------------------------

export interface BtcTxStatus {
  confirmed: boolean;
  block_height?: number;
  block_hash?: string;
  block_time?: number;
}

export interface BtcTxVin {
  txid: string;
  vout: number;
  sequence: number;
  prevout?: { scriptpubkey: string; scriptpubkey_address?: string; value: number } | null;
  witness?: string[];
  is_coinbase?: boolean;
}

export interface BtcTxVout {
  scriptpubkey: string;
  scriptpubkey_address?: string;
  scriptpubkey_type?: string;
  value: number;
}

export interface BtcTx {
  txid: string;
  version: number;
  locktime: number;
  vin: BtcTxVin[];
  vout: BtcTxVout[];
  weight?: number;
  fee?: number;
  status: BtcTxStatus;
}

export interface BtcUtxo {
  txid: string;
  vout: number;
  value: number;
  status: BtcTxStatus;
}

/** `unknown` is a first-class answer: never turned into `unspent` (§8). */
export type BtcOutspend =
  | { status: "unspent" }
  | { status: "spent"; txid: string; vin: number; confirmed: boolean; block_height?: number; block_hash?: string }
  | { status: "unknown" };

export interface BtcFeeRates {
  fastest: number | null;
  half_hour: number | null;
  hour: number | null;
  economy: number | null;
}

export interface BtcSource {
  readonly name: string;
  tip(): Promise<{ height: number; hash: string }>;
  blockHashAt(height: number): Promise<string>;
  /** null when the source definitively does not know the tx (404). */
  getTx(txid: string): Promise<BtcTx | null>;
  getTxHex(txid: string): Promise<string | null>;
  getTxStatus(txid: string): Promise<BtcTxStatus | null>;
  /** Position of the tx in its block, for SPV proofs. */
  getTxIndexInBlock(txid: string): Promise<number>;
  outspend(txid: string, vout: number): Promise<BtcOutspend>;
  outspends(txid: string): Promise<BtcOutspend[]>;
  addressUtxos(address: string): Promise<BtcUtxo[]>;
  addressTxs(address: string, afterTxid?: string): Promise<BtcTx[]>;
  addressBalance(address: string): Promise<{ confirmed: bigint; unconfirmed: bigint; utxoCount: number }>;
  feeRates(): Promise<BtcFeeRates>;
  /** Returns the txid. */
  broadcast(txHex: string): Promise<string>;
}

// ---------------------------------------------------------------------------
// SPV service (§2.2): the hard dependency for unlocking the RGB++ lock.
// ---------------------------------------------------------------------------

export interface SpvProof {
  proof: ccc.Hex;
  spvClientOutPoint: ccc.OutPoint;
}

/**
 * `pending`: the service will produce this proof once it catches up (headers, on-chain
 * client, indexer). `rejected`: it refuses the request as asked (bad index, unusable
 * txoutproof, an unrecognised error); waiting may not help. Transport failures throw.
 */
export type SpvProofResult =
  | { kind: "ready"; proof: SpvProof }
  | { kind: "pending"; code?: number; message: string }
  | { kind: "rejected"; code?: number; message: string };

export interface SpvProofProvider {
  getTxProof(txid: string, indexInBlock: number, confirmations: number): Promise<SpvProofResult>;
}

// ---------------------------------------------------------------------------
// CKB node, via ccc. A narrow port so the tracker and builder are testable.
// ---------------------------------------------------------------------------

export interface CkbTxObservation {
  status: ccc.TransactionStatus;
  blockNumber?: bigint;
  blockHash?: ccc.Hex;
  reason?: string;
}

export interface CkbNode {
  readonly client: ccc.Client;
  tipNumber(): Promise<bigint>;
  /** Tip of the node's indexer module; findCells answers are only as fresh as this. */
  indexerTipNumber(): Promise<bigint>;
  getCellLive(outPoint: ccc.OutPointLike): Promise<ccc.Cell | undefined>;
  /**
   * All live cells under `lock` (all pages). Throws instead of returning a partial
   * answer, and when the indexer is behind the node (§5.6 check 3).
   */
  findAllCellsByLock(lock: ccc.ScriptLike): Promise<ccc.Cell[]>;
  getTransaction(hash: ccc.HexLike): Promise<CkbTxObservation | undefined>;
  getBlockHash(number: bigint): Promise<ccc.Hex | undefined>;
  sendTransaction(tx: ccc.Transaction): Promise<ccc.Hex>;
  estimateCycles(tx: ccc.Transaction): Promise<bigint>;
  feeRate(): Promise<bigint>;
}

// ---------------------------------------------------------------------------
// Keys (§7.6). Only worker processes hold one.
// ---------------------------------------------------------------------------

export interface KeyProvider {
  paymasterSigner(client: ccc.Client): Promise<ccc.Signer>;
}

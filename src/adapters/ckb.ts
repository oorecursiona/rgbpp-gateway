import { ccc } from "@ckb-ccc/shell";
import { ckbChainOf, type Network } from "../config.js";
import { UpstreamError } from "../errors.js";
import type { CkbNode, CkbTxObservation, KeyProvider } from "../ports/index.js";

const UP = "ckb";

function wrap<T>(what: string, p: Promise<T>): Promise<T> {
  return p.catch((e: unknown) => {
    if (e instanceof UpstreamError) throw e;
    throw new UpstreamError(UP, `${what}: ${e instanceof Error ? e.message : String(e)}`);
  });
}

export function openCkbClient(network: Network, rpcUrl: string): ccc.Client {
  return ckbChainOf(network) === "mainnet" ? new ccc.ClientPublicMainnet({ url: rpcUrl }) : new ccc.ClientPublicTestnet({ url: rpcUrl });
}

/** The CKB node, through ccc. Reads bypass ccc's cache: assembly needs the tip view. */
export class CccCkbNode implements CkbNode {
  constructor(readonly client: ccc.Client) {}

  private get rpc(): ccc.ClientJsonRpc {
    return this.client as ccc.ClientJsonRpc;
  }

  async tipNumber(): Promise<bigint> {
    return wrap("get_tip_block_number", this.client.getTip());
  }

  async indexerTipNumber(): Promise<bigint> {
    const r = (await wrap("get_indexer_tip", this.rpc.requestor.request("get_indexer_tip", []))) as {
      block_number: string;
    } | null;
    if (!r) throw new UpstreamError(UP, "indexer has no tip");
    return BigInt(r.block_number);
  }

  getCellLive(outPoint: ccc.OutPointLike): Promise<ccc.Cell | undefined> {
    return wrap("get_live_cell", this.client.getCellLiveNoCache(outPoint, true, false));
  }

  /**
   * Reads every page, and refuses to answer while the node's indexer lags the node
   * or the tip moved underneath the scan: an incomplete answer is not "no cells".
   */
  async findAllCellsByLock(lock: ccc.ScriptLike): Promise<ccc.Cell[]> {
    const [tip, idxTip] = await Promise.all([this.tipNumber(), this.indexerTipNumber()]);
    if (idxTip < tip) throw new UpstreamError(UP, `CKB indexer behind node (${idxTip} < ${tip})`);
    const cells: ccc.Cell[] = [];
    await wrap(
      "get_cells",
      (async () => {
        for await (const c of this.client.findCellsByLock(lock, undefined, true, "asc", 200)) cells.push(c);
      })(),
    );
    const idxAfter = await this.indexerTipNumber();
    if (idxAfter < tip) throw new UpstreamError(UP, "CKB indexer regressed during scan");
    return cells;
  }

  async getTransaction(hash: ccc.HexLike): Promise<CkbTxObservation | undefined> {
    const r = await wrap("get_transaction", this.client.getTransactionNoCache(hash));
    if (!r) return undefined;
    return { status: r.status, blockNumber: r.blockNumber, blockHash: r.blockHash, reason: r.reason };
  }

  async getBlockHash(number: bigint): Promise<ccc.Hex | undefined> {
    const h = await wrap("get_header_by_number", this.client.getHeaderByNumberNoCache(number));
    return h?.hash;
  }

  sendTransaction(tx: ccc.Transaction): Promise<ccc.Hex> {
    // The paymaster has already bounded the fee; the node is the final judge of the
    // rate, so the client-side cap is lifted here rather than duplicated.
    return wrap("send_transaction", this.client.sendTransaction(tx, "passthrough", { maxFeeRate: 0 }));
  }

  estimateCycles(tx: ccc.Transaction): Promise<bigint> {
    return wrap("estimate_cycles", this.client.estimateCycles(tx));
  }

  feeRate(): Promise<bigint> {
    return wrap("get_fee_rate_statistics", this.client.getFeeRate());
  }
}

/** First phase of §7.6: a private key injected into worker processes only. */
export class EnvKeyProvider implements KeyProvider {
  constructor(private readonly privateKey: string | undefined) {}

  async paymasterSigner(client: ccc.Client): Promise<ccc.Signer> {
    if (!this.privateKey) throw new Error("PAYMASTER_PRIVATE_KEY is not set in this process");
    return new ccc.SignerCkbPrivateKey(client, this.privateKey);
  }
}

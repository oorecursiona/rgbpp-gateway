import { ccc } from "@ckb-ccc/shell";
import { UpstreamError } from "../errors.js";
import type { SpvProofProvider, SpvProofResult } from "../ports/index.js";
import { httpRequest, parseJson } from "../util/http.js";

const UP = "spv";

interface RpcResponse {
  result?: { proof: string; spv_client: { tx_hash: string; index: string | number } };
  error?: { code: number; message: string };
}

/**
 * Error codes ckb-bitcoin-spv-service returns while it is still catching up
 * (rgbpp-testnet4-deployment, testnet4/spv-service/README.md §5):
 *   23101 / 23102  tx newer than the local headers / not enough confirmations yet
 *   25101          the on-chain client does not cover the confirmations yet
 *   25102          the returned client cell was spent and the CKB indexer lags
 *   25901          local headers forked from the on-chain instance; a reorg is pending
 * Anything else, e.g. 21101 (unusable txoutproof) or InvalidParams (wrong index in
 * block), is a refusal of the request as asked.
 */
export const SPV_PENDING_CODES: ReadonlySet<number> = new Set([23101, 23102, 25101, 25102, 25901]);

/**
 * ckb-bitcoin-spv-service, JSON-RPC `getTxProof(txid, tx_index_in_block, confirmations)`.
 * txid without `0x`. Matches fghdotio/ckb-bitcoin-spv-service@feat/testnet4 (290b0f3);
 * the mainnet deployment is still to be re-verified (§16 #2). Transport failures throw.
 */
export class SpvServiceClient implements SpvProofProvider {
  private id = 0;
  constructor(
    private readonly url: string,
    private readonly timeoutMs: number,
  ) {}

  async getTxProof(txid: string, indexInBlock: number, confirmations: number): Promise<SpvProofResult> {
    const res = await httpRequest(UP, this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method: "getTxProof", params: [txid.replace(/^0x/, ""), indexInBlock, confirmations] }),
      timeoutMs: this.timeoutMs,
    });
    if (res.status !== 200) throw new UpstreamError(UP, `getTxProof -> ${res.status}`, res.status);
    const body = parseJson<RpcResponse>(UP, res.text);
    if (body.error) {
      const { code, message } = body.error;
      return { kind: SPV_PENDING_CODES.has(code) ? "pending" : "rejected", code, message };
    }
    if (!body.result) throw new UpstreamError(UP, "getTxProof: neither result nor error");
    return {
      kind: "ready",
      proof: {
        proof: ccc.hexFrom(body.result.proof),
        spvClientOutPoint: ccc.OutPoint.from({
          txHash: body.result.spv_client.tx_hash,
          index: body.result.spv_client.index,
        }),
      },
    };
  }
}

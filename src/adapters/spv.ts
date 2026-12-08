import { ccc } from "@ckb-ccc/shell";
import { UpstreamError } from "../errors.js";
import type { SpvProof, SpvProofProvider } from "../ports/index.js";
import { httpRequest, parseJson } from "../util/http.js";

const UP = "spv";

interface RpcResponse {
  result?: { proof: string; spv_client: { tx_hash: string; index: string | number } };
  error?: { code: number; message: string };
}

/**
 * ckb-bitcoin-spv-service, JSON-RPC `getTxProof(txid, tx_index_in_block, confirmations)`.
 *
 * Interface to be re-verified against the target deployment before mainnet (§16 #2).
 * A JSON-RPC error is read as "proof not ready yet"; transport failures throw.
 */
export class SpvServiceClient implements SpvProofProvider {
  private id = 0;
  constructor(
    private readonly url: string,
    private readonly timeoutMs: number,
  ) {}

  async getTxProof(txid: string, indexInBlock: number, confirmations: number): Promise<SpvProof | null> {
    const res = await httpRequest(UP, this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method: "getTxProof", params: [txid, indexInBlock, confirmations] }),
      timeoutMs: this.timeoutMs,
    });
    if (res.status !== 200) throw new UpstreamError(UP, `getTxProof -> ${res.status}`, res.status);
    const body = parseJson<RpcResponse>(UP, res.text);
    if (body.error || !body.result) return null;
    return {
      proof: ccc.hexFrom(body.result.proof),
      spvClientOutPoint: ccc.OutPoint.from({
        txHash: body.result.spv_client.tx_hash,
        index: body.result.spv_client.index,
      }),
    };
  }
}

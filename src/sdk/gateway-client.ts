import { randomUUID } from "node:crypto";
import { bitcoin, btcNetwork } from "../btc/bitcoin.js";
import type { Network } from "../config.js";
import type { BtcWallet } from "./btc-wallet.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface TxView {
  id: string;
  state: string;
  waiting_for: unknown;
  btc: { txid: string | null; confirmations: number };
  ckb: { tx_hash: string | null };
  error: unknown;
  psbt?: { base64: string };
  summary?: unknown;
}

const FINAL = new Set(["completed", "expired", "cancelled", "conflicted", "failed", "needs_attention"]);

/** The gateway's own HTTP API: assembly, submit, status (docs/openapi.json). */
export class GatewayClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
  ) {}

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl.replace(/\/$/, "")}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        ...(body === undefined ? {} : { "content-type": "application/json", "idempotency-key": randomUUID() }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 500)}`);
    return JSON.parse(text) as T;
  }

  get(id: string): Promise<TxView> {
    return this.call("GET", `/v1/transactions/${id}`);
  }

  /**
   * xUDT transfer through the gateway: it assembles and sponsors the CKB fee; the
   * wallet signs the PSBT locally. Returns once the transaction reaches a final state
   * (or `until`, e.g. "btc_pending" to stop after broadcast).
   */
  async transfer(o: {
    wallet: BtcWallet;
    network: Network;
    typeHash: string;
    to: { address: string; amount: bigint }[];
    feeRate?: number;
    until?: string;
    log: (m: string) => void;
    pollMs?: number;
  }): Promise<TxView> {
    const built = await this.call<TxView>("POST", "/v1/transactions", {
      kind: "udt_transfer",
      from: { btc_address: o.wallet.address },
      asset: { type_hash: o.typeHash },
      to: o.to.map((t) => ({ btc_address: t.address, amount: t.amount.toString() })),
      ...(o.feeRate ? { btc: { fee_rate: o.feeRate } } : {}),
    });
    o.log(`built ${built.id}: ${JSON.stringify(built.summary)}`);
    const psbt = bitcoin.Psbt.fromBase64(built.psbt!.base64, { network: btcNetwork(o.network) });
    o.wallet.signPsbt(psbt);
    const submitted = await this.call<TxView>("POST", `/v1/transactions/${built.id}/submit`, { signed_psbt: psbt.toBase64() });
    o.log(`submitted: state ${submitted.state}, BTC ${submitted.btc.txid}`);
    return this.follow(built.id, o.log, o.until, o.pollMs);
  }

  /** Poll until a final state (or `until`), logging every change. */
  async follow(id: string, log: (m: string) => void, until?: string, pollMs = 15_000): Promise<TxView> {
    let last = "";
    for (;;) {
      const v = await this.get(id);
      const line = `${v.state} btc=${v.btc.txid ?? "-"} conf=${v.btc.confirmations} ckb=${v.ckb.tx_hash ?? "-"}${v.waiting_for ? ` waiting_for=${JSON.stringify(v.waiting_for)}` : ""}${v.error ? ` error=${JSON.stringify(v.error)}` : ""}`;
      if (line !== last) log(line);
      last = line;
      if (FINAL.has(v.state) || v.state === until) return v;
      await sleep(pollMs);
    }
  }
}

import { UpstreamError } from "../errors.js";
import type { BtcFeeRates, BtcOutspend, BtcSource, BtcTx, BtcTxStatus, BtcUtxo } from "../ports/index.js";
import { httpRequest, parseJson, rejectHtml, Semaphore } from "../util/http.js";

const UP = "btc";
const HEIGHT = /^\d+$/;
const HASH = /^[0-9a-f]{64}$/;
const RAW_TX = /^(?:[0-9a-f]{2})+$/;

interface EsploraOutspend {
  spent: boolean;
  txid?: string;
  vin?: number;
  status?: BtcTxStatus;
}

/**
 * Esplora (mempool.space, blockstream/electrs, self-hosted electrs).
 *
 * This adapter never answers from cache: callers that want caching layer it on top
 * (the passthrough does; assembly and submit validation do not).
 */
export class EsploraBtcSource implements BtcSource {
  readonly name = "esplora";
  private readonly sem: Semaphore;

  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
    maxConcurrency = 16,
  ) {
    this.sem = new Semaphore(maxConcurrency);
  }

  private async raw(method: string, path: string, body?: string): Promise<{ status: number; text: string }> {
    return this.sem.run(() =>
      httpRequest(UP, `${this.baseUrl.replace(/\/$/, "")}${path}`, {
        method,
        body,
        headers: body === undefined ? {} : { "content-type": "text/plain" },
        timeoutMs: this.timeoutMs,
      }),
    );
  }

  private async get<T>(path: string, opts: { allow404?: boolean; text?: boolean } = {}): Promise<T | null> {
    const res = await this.raw("GET", path);
    if (res.status === 404 && opts.allow404) return null;
    if (res.status === 400 && opts.allow404 && /not found|invalid/i.test(res.text)) return null;
    // 2xx, not just 200: mempool.space serves /fee-estimates as 203.
    if (res.status < 200 || res.status > 299) throw new UpstreamError(UP, `GET ${path} -> ${res.status}: ${res.text.slice(0, 200)}`, res.status);
    rejectHtml(UP, path, res.text, "Esplora");
    return (opts.text ? res.text.trim() : parseJson<T>(UP, res.text)) as T;
  }

  /** Plain-text answers are checked too: a wrong endpoint must fail, not leak into data. */
  private async text(path: string, valid: RegExp, what: string, opts: { allow404?: boolean } = {}): Promise<string | null> {
    const t = await this.get<string>(path, { ...opts, text: true });
    if (t === null) return null;
    if (!valid.test(t)) throw new UpstreamError(UP, `GET ${path}: not ${what}: ${t.slice(0, 80)}`);
    return t;
  }

  async tip(): Promise<{ height: number; hash: string }> {
    const [h, hash] = await Promise.all([
      this.text("/blocks/tip/height", HEIGHT, "a block height"),
      this.text("/blocks/tip/hash", HASH, "a block hash"),
    ]);
    return { height: Number(h), hash: hash! };
  }

  async blockHashAt(height: number): Promise<string> {
    return (await this.text(`/block-height/${height}`, HASH, "a block hash"))!;
  }

  getTx(txid: string): Promise<BtcTx | null> {
    return this.get<BtcTx>(`/tx/${txid}`, { allow404: true });
  }

  getTxHex(txid: string): Promise<string | null> {
    return this.text(`/tx/${txid}/hex`, RAW_TX, "a raw transaction", { allow404: true });
  }

  getTxStatus(txid: string): Promise<BtcTxStatus | null> {
    return this.get<BtcTxStatus>(`/tx/${txid}/status`, { allow404: true });
  }

  async getTxIndexInBlock(txid: string): Promise<number> {
    const p = await this.get<{ pos: number }>(`/tx/${txid}/merkle-proof`);
    return p!.pos;
  }

  private mapOutspend(o: EsploraOutspend): BtcOutspend {
    if (!o.spent) return { status: "unspent" };
    if (!o.txid) return { status: "unknown" };
    return {
      status: "spent",
      txid: o.txid,
      vin: o.vin ?? 0,
      confirmed: o.status?.confirmed ?? false,
      block_height: o.status?.block_height,
      block_hash: o.status?.block_hash,
    };
  }

  /**
   * Esplora answers `{spent:false}` even for outputs it has never seen, so "unspent"
   * is only reported once the funding transaction is known to have that output.
   */
  async outspend(txid: string, vout: number): Promise<BtcOutspend> {
    try {
      const tx = await this.getTx(txid);
      if (!tx || vout >= tx.vout.length) return { status: "unknown" };
      const o = await this.get<EsploraOutspend>(`/tx/${txid}/outspend/${vout}`);
      return this.mapOutspend(o!);
    } catch (e) {
      if (e instanceof UpstreamError) return { status: "unknown" };
      throw e;
    }
  }

  async outspends(txid: string): Promise<BtcOutspend[]> {
    const tx = await this.getTx(txid);
    if (!tx) return [];
    const list = await this.get<EsploraOutspend[]>(`/tx/${txid}/outspends`);
    return list!.map((o) => this.mapOutspend(o));
  }

  async addressUtxos(address: string): Promise<BtcUtxo[]> {
    return (await this.get<BtcUtxo[]>(`/address/${address}/utxo`))!;
  }

  async addressTxs(address: string, afterTxid?: string): Promise<BtcTx[]> {
    const path = afterTxid ? `/address/${address}/txs/chain/${afterTxid}` : `/address/${address}/txs`;
    return (await this.get<BtcTx[]>(path))!;
  }

  async addressBalance(address: string) {
    const a = (await this.get<{
      chain_stats: { funded_txo_sum: number; spent_txo_sum: number; funded_txo_count: number; spent_txo_count: number };
      mempool_stats: { funded_txo_sum: number; spent_txo_sum: number; funded_txo_count: number; spent_txo_count: number };
    }>(`/address/${address}`))!;
    const c = a.chain_stats;
    const m = a.mempool_stats;
    return {
      confirmed: BigInt(c.funded_txo_sum - c.spent_txo_sum),
      unconfirmed: BigInt(m.funded_txo_sum - m.spent_txo_sum),
      utxoCount: c.funded_txo_count - c.spent_txo_count + m.funded_txo_count - m.spent_txo_count,
    };
  }

  /** Each tier is a fixed confirmation target; a missing tier stays null (§8). */
  async feeRates(): Promise<BtcFeeRates> {
    const est = (await this.get<Record<string, number>>("/fee-estimates"))!;
    const at = (n: number) => (typeof est[String(n)] === "number" ? Math.ceil(est[String(n)]!) : null);
    return { fastest: at(1), half_hour: at(3), hour: at(6), economy: at(144) };
  }

  async broadcast(txHex: string): Promise<string> {
    const res = await this.raw("POST", "/tx", txHex);
    if (res.status < 200 || res.status > 299) throw new UpstreamError(UP, `broadcast -> ${res.status}: ${res.text.slice(0, 300)}`, res.status);
    rejectHtml(UP, "/tx", res.text, "Esplora");
    const txid = res.text.trim();
    if (!HASH.test(txid)) throw new UpstreamError(UP, `broadcast: not a txid: ${txid.slice(0, 80)}`);
    return txid;
  }
}

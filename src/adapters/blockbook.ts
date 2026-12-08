import { UpstreamError } from "../errors.js";
import type { BtcFeeRates, BtcOutspend, BtcSource, BtcTx, BtcTxStatus, BtcUtxo } from "../ports/index.js";
import { httpRequest, parseJson, rejectHtml, Semaphore } from "../util/http.js";

const UP = "btc";

/** How many address-history pages to walk looking for a mempool spender. */
const MAX_HISTORY_PAGES = 5;
/** Address history page size; Blockbook caps it at 1000. */
const HISTORY_PAGE_SIZE = 1000;
/** Esplora-compatible page size for `addressTxs`. */
const ADDRESS_TXS_PAGE = 25;

// Blockbook v2 JSON. Fields with Go `omitempty` are absent when zero: an input
// spending output 0 has no `vout`, a version-0 tx has no `version`, and so on.
interface BbVin {
  txid?: string;
  vout?: number;
  sequence?: number;
  n: number;
  addresses?: string[];
  isAddress?: boolean;
  value?: string;
  coinbase?: string;
}
interface BbVout {
  value?: string;
  n: number;
  spent?: boolean;
  spentTxId?: string;
  spentIndex?: number;
  spentHeight?: number;
  hex?: string;
  addresses?: string[];
  isAddress?: boolean;
  type?: string;
}
interface BbTx {
  txid: string;
  version?: number;
  lockTime?: number;
  vin: BbVin[];
  vout: BbVout[];
  blockHash?: string;
  blockHeight: number;
  confirmations: number;
  blockTime?: number;
  size?: number;
  vsize?: number;
  fees?: string;
  hex?: string;
}
interface BbUtxo {
  txid: string;
  vout: number;
  value: string;
  height?: number;
  confirmations: number;
}
interface BbAddress {
  page?: number;
  totalPages?: number;
  balance: string;
  unconfirmedBalance: string;
  txs?: number;
  transactions?: BbTx[];
}
interface BbBlock {
  page?: number;
  totalPages?: number;
  itemsOnPage?: number;
  hash: string;
  height: number;
  txs?: { txid: string }[];
}

const sats = (s: string | undefined) => (s ? Number(s) : 0);

/**
 * Trezor Blockbook (v2 API), e.g. a self-hosted instance next to bitcoind.
 *
 * Blockbook's transaction view only knows confirmed spends: `vout[].spent` comes
 * from its block index, and `?spending=true` names the spender. A spend still in the
 * mempool shows up only as the output missing from the owning address's UTXO list,
 * so `outspend` checks both, and finds a mempool spender in the address history.
 * Anything it cannot establish is `unknown`, never `unspent`.
 *
 * Like the Esplora adapter, this never answers from cache.
 */
export class BlockbookBtcSource implements BtcSource {
  readonly name = "blockbook";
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

  /** Blockbook answers "not found" with 404, or with 400 and an `error` body. */
  private async get<T>(path: string, opts: { allow404?: boolean } = {}): Promise<T | null> {
    const res = await this.raw("GET", path);
    if (res.status === 404 && opts.allow404) return null;
    if (res.status < 200 || res.status > 299) {
      if (opts.allow404 && res.status === 400 && /not found/i.test(res.text)) return null;
      throw new UpstreamError(UP, `GET ${path} -> ${res.status}: ${res.text.slice(0, 200)}`, res.status);
    }
    rejectHtml(UP, path, res.text, "Blockbook");
    return parseJson<T>(UP, res.text);
  }

  private bbTx(txid: string, spending = false): Promise<BbTx | null> {
    return this.get<BbTx>(`/api/v2/tx/${txid}${spending ? "?spending=true" : ""}`, { allow404: true });
  }

  private static status(t: BbTx): BtcTxStatus {
    return t.blockHeight > 0 && t.blockHash
      ? { confirmed: true, block_height: t.blockHeight, block_hash: t.blockHash, block_time: t.blockTime }
      : { confirmed: false };
  }

  /** Esplora's shape, which the rest of the gateway and the passthrough speak. */
  private static toEsplora(t: BbTx): BtcTx {
    return {
      txid: t.txid,
      version: t.version ?? 0,
      locktime: t.lockTime ?? 0,
      vin: t.vin.map((i) =>
        i.coinbase !== undefined || !i.txid
          ? { txid: "0".repeat(64), vout: 0xffffffff, sequence: i.sequence ?? 0, prevout: null, is_coinbase: true }
          : {
              txid: i.txid,
              vout: i.vout ?? 0,
              sequence: i.sequence ?? 0,
              // Blockbook gives the spent output's address and value, not its script.
              prevout: null,
              is_coinbase: false,
            },
      ),
      vout: t.vout.map((o) => ({
        scriptpubkey: o.hex ?? "",
        scriptpubkey_address: o.isAddress ? o.addresses?.[0] : undefined,
        value: sats(o.value),
      })),
      weight: t.vsize === undefined ? undefined : t.vsize * 4,
      fee: t.fees === undefined ? undefined : sats(t.fees),
      status: BlockbookBtcSource.status(t),
    };
  }

  async tip(): Promise<{ height: number; hash: string }> {
    // Height and hash from the same index, so the pair is consistent.
    const s = (await this.get<{ blockbook?: { bestHeight?: number } }>("/api/"))!;
    const height = s.blockbook?.bestHeight;
    if (!Number.isInteger(height) || height! < 0) throw new UpstreamError(UP, "GET /api/: no blockbook.bestHeight; is this a Blockbook?");
    return { height: height!, hash: await this.blockHashAt(height!) };
  }

  async blockHashAt(height: number): Promise<string> {
    const h = (await this.get<{ blockHash?: string }>(`/api/v2/block-index/${height}`))!.blockHash;
    if (!h || !/^[0-9a-f]{64}$/.test(h)) throw new UpstreamError(UP, `GET /api/v2/block-index/${height}: not a block hash`);
    return h;
  }

  async getTx(txid: string): Promise<BtcTx | null> {
    const t = await this.bbTx(txid);
    return t && BlockbookBtcSource.toEsplora(t);
  }

  async getTxHex(txid: string): Promise<string | null> {
    const t = await this.bbTx(txid);
    if (!t) return null;
    if (t.hex) return t.hex;
    const s = await this.get<{ hex?: string }>(`/api/v2/tx-specific/${txid}`, { allow404: true });
    if (!s?.hex) throw new UpstreamError(UP, `no raw hex for ${txid}`);
    return s.hex;
  }

  async getTxStatus(txid: string): Promise<BtcTxStatus | null> {
    const t = await this.bbTx(txid);
    return t && BlockbookBtcSource.status(t);
  }

  async getTxIndexInBlock(txid: string): Promise<number> {
    const t = await this.bbTx(txid);
    if (!t || !(t.blockHeight > 0) || !t.blockHash) throw new UpstreamError(UP, `${txid} is not confirmed`);
    for (let page = 1; ; page++) {
      const b = (await this.get<BbBlock>(`/api/v2/block/${t.blockHash}?page=${page}`))!;
      const txs = b.txs ?? [];
      const i = txs.findIndex((x) => x.txid === txid);
      if (i >= 0) return (page - 1) * (b.itemsOnPage ?? txs.length) + i;
      if (!b.totalPages || page >= b.totalPages) throw new UpstreamError(UP, `${txid} not found in block ${t.blockHash}`);
    }
  }

  /**
   * Spend status of one output of an already-fetched tx.
   * `utxosOf` memoises the address UTXO lookup across outputs of the same tx.
   */
  private async spendOf(t: BbTx, o: BbVout, utxosOf: (address: string) => Promise<BbUtxo[]>): Promise<BtcOutspend> {
    if (o.spent) {
      if (!o.spentTxId) return { status: "unknown" };
      const height = o.spentHeight && o.spentHeight > 0 ? o.spentHeight : undefined;
      return { status: "spent", txid: o.spentTxId, vin: o.spentIndex ?? 0, confirmed: height !== undefined, block_height: height };
    }
    // Not spent in a block. Unspent only if the address still lists it, which
    // accounts for spends in the mempool. Outputs without an address cannot be
    // checked that way.
    const address = o.isAddress ? o.addresses?.[0] : undefined;
    if (!address) return { status: "unknown" };
    const utxos = await utxosOf(address);
    if (utxos.some((u) => u.txid === t.txid && u.vout === o.n)) return { status: "unspent" };
    return this.findSpender(address, t.txid, o.n);
  }

  /** Walk the address history, newest (mempool) first, for the tx spending txid:vout. */
  private async findSpender(address: string, txid: string, vout: number): Promise<BtcOutspend> {
    for (let page = 1; page <= MAX_HISTORY_PAGES; page++) {
      const a = await this.get<BbAddress>(`/api/v2/address/${address}?details=txs&page=${page}&pageSize=${HISTORY_PAGE_SIZE}`, { allow404: true });
      for (const t of a?.transactions ?? []) {
        const vin = t.vin.findIndex((i) => i.txid === txid && (i.vout ?? 0) === vout);
        if (vin >= 0) {
          const s = BlockbookBtcSource.status(t);
          return { status: "spent", txid: t.txid, vin, confirmed: s.confirmed, block_height: s.block_height, block_hash: s.block_hash };
        }
      }
      if (!a?.totalPages || page >= a.totalPages) break;
    }
    return { status: "unknown" };
  }

  private memoUtxos(): (address: string) => Promise<BbUtxo[]> {
    const memo = new Map<string, Promise<BbUtxo[]>>();
    return (address) => {
      let p = memo.get(address);
      if (!p) {
        p = this.get<BbUtxo[]>(`/api/v2/utxo/${address}`).then((u) => u ?? []);
        memo.set(address, p);
      }
      return p;
    };
  }

  async outspend(txid: string, vout: number): Promise<BtcOutspend> {
    try {
      const t = await this.bbTx(txid, true);
      const o = t?.vout.find((x) => x.n === vout);
      if (!t || !o) return { status: "unknown" };
      return await this.spendOf(t, o, this.memoUtxos());
    } catch (e) {
      if (e instanceof UpstreamError) return { status: "unknown" };
      throw e;
    }
  }

  async outspends(txid: string): Promise<BtcOutspend[]> {
    const t = await this.bbTx(txid, true);
    if (!t) return [];
    const utxosOf = this.memoUtxos();
    const out: BtcOutspend[] = [];
    for (const o of [...t.vout].sort((a, b) => a.n - b.n)) {
      out.push(await this.spendOf(t, o, utxosOf).catch((e: unknown) => {
        if (e instanceof UpstreamError) return { status: "unknown" } as const;
        throw e;
      }));
    }
    return out;
  }

  async addressUtxos(address: string): Promise<BtcUtxo[]> {
    const list = (await this.get<BbUtxo[]>(`/api/v2/utxo/${address}`)) ?? [];
    // Blockbook lists no block hash for a UTXO; callers that need it fetch the tx.
    return list.map((u) => ({
      txid: u.txid,
      vout: u.vout ?? 0,
      value: sats(u.value),
      status: u.confirmations > 0 && u.height ? { confirmed: true, block_height: u.height } : { confirmed: false },
    }));
  }

  /**
   * Esplora semantics: without a cursor, mempool txs plus the newest confirmed page;
   * with `afterTxid`, the confirmed txs that follow it. Blockbook pages by number, so
   * the cursor is found by walking pages.
   */
  async addressTxs(address: string, afterTxid?: string): Promise<BtcTx[]> {
    const page = (n: number) =>
      this.get<BbAddress>(`/api/v2/address/${address}?details=txs&page=${n}&pageSize=${HISTORY_PAGE_SIZE}`, { allow404: true });
    if (!afterTxid) {
      const a = await page(1);
      const txs = (a?.transactions ?? []).map(BlockbookBtcSource.toEsplora);
      const mempool = txs.filter((t) => !t.status.confirmed);
      return [...mempool, ...txs.filter((t) => t.status.confirmed).slice(0, ADDRESS_TXS_PAGE)];
    }
    const confirmed: BtcTx[] = [];
    let found = false;
    for (let n = 1; n <= MAX_HISTORY_PAGES; n++) {
      const a = await page(n);
      for (const t of a?.transactions ?? []) {
        if (!(t.blockHeight > 0)) continue;
        if (found) confirmed.push(BlockbookBtcSource.toEsplora(t));
        else if (t.txid === afterTxid) found = true;
        if (confirmed.length >= ADDRESS_TXS_PAGE) return confirmed;
      }
      if (!a?.totalPages || n >= a.totalPages) break;
    }
    return confirmed;
  }

  async addressBalance(address: string) {
    const [a, utxos] = await Promise.all([
      this.get<BbAddress>(`/api/v2/address/${address}?details=basic`),
      this.get<BbUtxo[]>(`/api/v2/utxo/${address}`),
    ]);
    return { confirmed: BigInt(a!.balance), unconfirmed: BigInt(a!.unconfirmedBalance), utxoCount: utxos?.length ?? 0 };
  }

  /**
   * Same tiers as the Esplora adapter. Blockbook returns bitcoind's estimate in BTC
   * per kvB as a decimal string; sat/vB = BTC/kvB × 1e8 / 1000.
   */
  async feeRates(): Promise<BtcFeeRates> {
    const at = async (blocks: number) => {
      try {
        const r = await this.get<{ result: string }>(`/api/v2/estimatefee/${blocks}`);
        const btcPerKvb = Number(r?.result);
        return Number.isFinite(btcPerKvb) && btcPerKvb > 0 ? Math.ceil(btcPerKvb * 1e5) : null;
      } catch (e) {
        if (e instanceof UpstreamError) return null;
        throw e;
      }
    };
    const [fastest, half_hour, hour, economy] = await Promise.all([at(1), at(3), at(6), at(144)]);
    return { fastest, half_hour, hour, economy };
  }

  async broadcast(txHex: string): Promise<string> {
    const res = await this.raw("POST", "/api/v2/sendtx/", txHex);
    const body = (() => {
      try {
        return JSON.parse(res.text) as { result?: string; error?: string | { message?: string } };
      } catch {
        return {};
      }
    })();
    if (res.status < 200 || res.status > 299 || !body.result) {
      const e = typeof body.error === "string" ? body.error : (body.error?.message ?? res.text.slice(0, 300));
      throw new UpstreamError(UP, `broadcast -> ${res.status}: ${e}`, res.status);
    }
    return body.result;
  }
}

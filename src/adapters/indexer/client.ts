import { UpstreamError } from "../../errors.js";
import type {
  AddressAssets,
  CellDto,
  IndexerClient,
  IndexerSchemas,
  IndexerStatus,
  SpendStatus,
  TransactionStatus,
  TransitionDto,
} from "../../ports/index.js";
import { httpRequest, parseJson } from "../../util/http.js";

const UP = "indexer";

export class HttpIndexerClient implements IndexerClient {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
  ) {}

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown, allow404 = false): Promise<T | null> {
    const res = await httpRequest(UP, `${this.baseUrl.replace(/\/$/, "")}${path}`, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: body === undefined ? {} : { "content-type": "application/json" },
      timeoutMs: this.timeoutMs,
    });
    if (res.status === 404 && allow404) return null;
    if (res.status < 200 || res.status >= 300) {
      throw new UpstreamError(UP, `${method} ${path} -> ${res.status}: ${res.text.slice(0, 200)}`, res.status);
    }
    return parseJson<T>(UP, res.text);
  }

  async status(): Promise<IndexerStatus> {
    return (await this.call<IndexerStatus>("GET", "/status"))!;
  }

  async assetsByBtcAddress(address: string, opts?: { reconcile?: boolean }): Promise<AddressAssets> {
    const q = opts?.reconcile === false ? "?reconcile=false" : "";
    return (await this.call<AddressAssets>("GET", `/v1/rgbpp/assets/by-btc-address/${encodeURIComponent(address)}${q}`))!;
  }

  async cellsBatch(outpoints: string[]): Promise<CellDto[][]> {
    if (outpoints.length === 0) return [];
    const res = (await this.call<IndexerSchemas["CellsBatchResponse"]>("POST", "/v1/rgbpp/cells:batch", {
      btc_outpoints: outpoints,
    }))!;
    if (res.cells.length !== outpoints.length) {
      throw new UpstreamError(UP, `cells:batch returned ${res.cells.length} groups for ${outpoints.length} outpoints`);
    }
    return res.cells;
  }

  async cellsByBtcTxid(txid: string): Promise<CellDto[]> {
    const res = await this.call<{ cells: CellDto[] }>("GET", `/v1/rgbpp/cells/by-btc-txid/${txid}`, undefined, true);
    return res?.cells ?? [];
  }

  async transaction(btcTxid: string): Promise<TransactionStatus | null> {
    return this.call<TransactionStatus>("GET", `/v1/rgbpp/transactions/${btcTxid}`, undefined, true);
  }

  async transition(ckbTxHash: string): Promise<TransitionDto | null> {
    return this.call<TransitionDto>("GET", `/v1/rgbpp/transitions/${ckbTxHash}`, undefined, true);
  }

  async refresh(outpoints: string[]): Promise<{ outpoint: string; status: SpendStatus }[]> {
    const res = (await this.call<IndexerSchemas["RefreshResponse"]>("POST", "/v1/rgbpp/refresh", {
      outpoints,
      synchronous: true,
    }))!;
    return (res.refreshed ?? []).map((r) => ({ outpoint: `${r.outpoint.txid}:${r.outpoint.vout}`, status: r.status }));
  }

  async forward(req: { method: "GET" | "POST"; path: string; query?: string; body?: unknown }) {
    const url = `${this.baseUrl.replace(/\/$/, "")}${req.path}${req.query ? `?${req.query}` : ""}`;
    const res = await httpRequest(UP, url, {
      method: req.method,
      body: req.body === undefined ? undefined : JSON.stringify(req.body),
      headers: req.body === undefined ? {} : { "content-type": "application/json" },
      timeoutMs: this.timeoutMs,
    });
    return { status: res.status, body: res.text ? parseJson<unknown>(UP, res.text) : null };
  }
}

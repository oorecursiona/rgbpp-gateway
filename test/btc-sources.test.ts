import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BlockbookBtcSource } from "../src/adapters/blockbook.js";
import { EsploraBtcSource } from "../src/adapters/esplora.js";
import { configFromToml, loadConfig } from "../src/config.js";

// Response shapes follow Blockbook's api/types.go: amounts are decimal strings in
// satoshis, and Go `omitempty` drops zero fields (an input spending output 0 has no
// `vout`; a mempool tx has blockHeight -1 and no blockHash).

const A = "a".repeat(64); // funding tx
const B = "b".repeat(64); // confirmed spender of A:1
const C = "c".repeat(64); // mempool spender of A:2
const D = "d".repeat(64); // unrelated tx in the address history
const BLOCK = "0".repeat(8) + "f".repeat(56);
const ADDR = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const SCRIPT = "0014751e76e8199196d454941c45d1b3a323f1433bd6";

const txA = {
  txid: A,
  version: 2,
  vin: [{ txid: D, n: 0, sequence: 4294967293, addresses: [ADDR], isAddress: true, value: "90000" }],
  vout: [
    { value: "0", n: 0, hex: `6a20${"11".repeat(32)}`, addresses: ["OP_RETURN 11…"], isAddress: false },
    { value: "546", n: 1, spent: true, spentTxId: B, spentIndex: 1, spentHeight: 120, hex: SCRIPT, addresses: [ADDR], isAddress: true },
    { value: "546", n: 2, hex: SCRIPT, addresses: [ADDR], isAddress: true },
    { value: "80000", n: 3, hex: SCRIPT, addresses: [ADDR], isAddress: true },
  ],
  blockHash: BLOCK,
  blockHeight: 110,
  confirmations: 15,
  blockTime: 1_700_000_000,
  size: 250,
  vsize: 168,
  value: "81092",
  fees: "8908",
  hex: "02000000deadbeef",
};
// C spends A:2 (as its second input) and D:0 (as its first, `vout` omitted).
const txC = {
  txid: C,
  vin: [
    { txid: D, n: 0, addresses: [ADDR], isAddress: true, value: "1000" },
    { txid: A, vout: 2, n: 1, addresses: [ADDR], isAddress: true, value: "546" },
  ],
  vout: [{ value: "1200", n: 0, hex: SCRIPT, addresses: [ADDR], isAddress: true }],
  blockHeight: -1,
  confirmations: 0,
  blockTime: 1_700_000_900,
};
const txD = { txid: D, vin: [], vout: [], blockHash: BLOCK, blockHeight: 100, confirmations: 25 };

type Reply = { status?: number; body: unknown };

let server: Server | undefined;
afterEach(() => server?.close());

async function blockbook(route: (method: string, path: string, body: string) => Reply | undefined) {
  const calls: string[] = [];
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls.push(`${req.method} ${req.url}`);
      const r = route(req.method!, req.url!, body) ?? { status: 400, body: { error: `Transaction '${req.url}' not found` } };
      res.statusCode = r.status ?? 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  return { bb: new BlockbookBtcSource(url, 5000), calls };
}

/** A Blockbook holding A, C (mempool) and D, with A:2 spent by C and A:3 unspent. */
const standard = (method: string, path: string): Reply | undefined => {
  const u = new URL(path, "http://x");
  if (u.pathname === `/api/v2/tx/${A}`) return { body: txA };
  if (u.pathname === `/api/v2/tx/${C}`) return { body: txC };
  if (u.pathname === `/api/v2/tx/${D}`) return { body: txD };
  if (u.pathname === `/api/v2/utxo/${ADDR}`) return { body: [{ txid: A, vout: 3, value: "80000", height: 110, confirmations: 15 }, { txid: C, vout: 0, value: "1200", confirmations: 0 }] };
  if (u.pathname === `/api/v2/address/${ADDR}` && u.searchParams.get("details") === "txs") {
    return { body: { page: 1, totalPages: 1, balance: "81200", unconfirmedBalance: "-346", transactions: [txC, txA, txD] } };
  }
  if (u.pathname === `/api/v2/address/${ADDR}`) return { body: { balance: "81746", unconfirmedBalance: "-546", txs: 3 } };
  return undefined;
};

describe("Blockbook adapter", () => {
  it("maps transactions to the Esplora shape, filling omitted zero fields", async () => {
    const { bb } = await blockbook(standard);
    const a = (await bb.getTx(A))!;
    expect(a).toMatchObject({ txid: A, version: 2, locktime: 0, fee: 8908, weight: 672 });
    expect(a.status).toEqual({ confirmed: true, block_height: 110, block_hash: BLOCK, block_time: 1_700_000_000 });
    expect(a.vout[1]).toEqual({ scriptpubkey: SCRIPT, scriptpubkey_address: ADDR, value: 546 });
    expect(a.vout[0]!.scriptpubkey_address).toBeUndefined();
    const c = (await bb.getTx(C))!;
    expect(c.vin[0]).toMatchObject({ txid: D, vout: 0, sequence: 0 });
    expect(c.status).toEqual({ confirmed: false });
    expect(await bb.getTx("e".repeat(64))).toBeNull();
    expect(await bb.getTxHex(A)).toBe("02000000deadbeef");
  });

  it("reports a spend confirmed in a block, with the spending input", async () => {
    const { bb } = await blockbook(standard);
    expect(await bb.outspend(A, 1)).toEqual({ status: "spent", txid: B, vin: 1, confirmed: true, block_height: 120 });
  });

  it("finds a spend that is only in the mempool", async () => {
    const { bb } = await blockbook(standard);
    // Blockbook's tx view says A:2 is not spent; the address no longer lists it.
    expect(await bb.outspend(A, 2)).toEqual({ status: "spent", txid: C, vin: 1, confirmed: false, block_height: undefined, block_hash: undefined });
  });

  it("calls an output unspent only when its address still lists it", async () => {
    const { bb } = await blockbook(standard);
    expect(await bb.outspend(A, 3)).toEqual({ status: "unspent" });
  });

  it("answers unknown rather than unspent when it cannot tell", async () => {
    const { bb } = await blockbook((m, p) => {
      const u = new URL(p, "http://x");
      // Missing from the UTXO list, but no spender in the history: not provably unspent.
      if (u.pathname === `/api/v2/address/${ADDR}`) return { body: { page: 1, totalPages: 1, balance: "0", unconfirmedBalance: "0", transactions: [txA] } };
      if (u.pathname === `/api/v2/utxo/${ADDR}`) return { body: [] };
      return standard(m, p);
    });
    expect(await bb.outspend(A, 3)).toEqual({ status: "unknown" });
    expect(await bb.outspend(A, 0)).toEqual({ status: "unknown" }); // OP_RETURN: no address
    expect(await bb.outspend(A, 9)).toEqual({ status: "unknown" }); // no such output
    expect(await bb.outspend("e".repeat(64), 0)).toEqual({ status: "unknown" }); // no such tx
  });

  it("answers unknown when Blockbook itself fails", async () => {
    const { bb } = await blockbook((m, p) => (p.startsWith("/api/v2/utxo/") ? { status: 503, body: { error: "backend down" } } : standard(m, p)));
    expect(await bb.outspend(A, 3)).toEqual({ status: "unknown" });
  });

  it("resolves every output of a tx with one UTXO lookup per address", async () => {
    const { bb, calls } = await blockbook(standard);
    const all = await bb.outspends(A);
    expect(all.map((o) => o.status)).toEqual(["unknown", "spent", "spent", "unspent"]);
    expect(calls.filter((c) => c.includes("/api/v2/utxo/"))).toHaveLength(1);
  });

  it("finds a tx's position in its block across pages", async () => {
    const { bb } = await blockbook((m, p) => {
      if (p === `/api/v2/block/${BLOCK}?page=1`) return { body: { page: 1, totalPages: 2, itemsOnPage: 2, hash: BLOCK, height: 110, txs: [{ txid: D }, { txid: B }] } };
      if (p === `/api/v2/block/${BLOCK}?page=2`) return { body: { page: 2, totalPages: 2, itemsOnPage: 2, hash: BLOCK, height: 110, txs: [{ txid: A }] } };
      return standard(m, p);
    });
    expect(await bb.getTxIndexInBlock(A)).toBe(2);
    await expect(bb.getTxIndexInBlock(C)).rejects.toThrow(/not confirmed/);
  });

  it("takes height and hash from the same index for the tip", async () => {
    const { bb } = await blockbook((m, p) => {
      if (p === "/api/") return { body: { blockbook: { bestHeight: 130 }, backend: { blocks: 131, bestBlockHash: "9".repeat(64) } } };
      if (p === "/api/v2/block-index/130") return { body: { blockHash: BLOCK } };
      return standard(m, p);
    });
    expect(await bb.tip()).toEqual({ height: 130, hash: BLOCK });
  });

  it("converts fee estimates from BTC/kvB to sat/vB and drops missing ones", async () => {
    const { bb } = await blockbook((m, p) => {
      const est: Record<string, string> = { "1": "0.00012345", "3": "0.00002", "6": "0.00001", "144": "-0.00000001" };
      const n = /\/api\/v2\/estimatefee\/(\d+)/.exec(p)?.[1];
      return n ? { body: { result: est[n] } } : standard(m, p);
    });
    expect(await bb.feeRates()).toEqual({ fastest: 13, half_hour: 2, hour: 1, economy: null });
  });

  it("broadcasts by POST and surfaces the node's rejection", async () => {
    let sent = "";
    const { bb } = await blockbook((m, p, body) => {
      if (m !== "POST" || p !== "/api/v2/sendtx/") return standard(m, p);
      sent = body;
      return body === "00" ? { status: 400, body: { error: "-26: txn-mempool-conflict" } } : { body: { result: A } };
    });
    expect(await bb.broadcast("0200")).toBe(A);
    expect(sent).toBe("0200");
    await expect(bb.broadcast("00")).rejects.toThrow(/txn-mempool-conflict/);
  });

  it("lists UTXOs, balance and history in the Esplora shape", async () => {
    const { bb } = await blockbook(standard);
    expect(await bb.addressUtxos(ADDR)).toEqual([
      { txid: A, vout: 3, value: 80000, status: { confirmed: true, block_height: 110 } },
      { txid: C, vout: 0, value: 1200, status: { confirmed: false } },
    ]);
    expect(await bb.addressBalance(ADDR)).toEqual({ confirmed: 81746n, unconfirmed: -546n, utxoCount: 2 });
    expect((await bb.addressTxs(ADDR)).map((t) => t.txid)).toEqual([C, A, D]);
    expect((await bb.addressTxs(ADDR, A)).map((t) => t.txid)).toEqual([D]);
  });
});

describe("Esplora adapter", () => {
  it("accepts any 2xx: mempool.space serves fee estimates as 203", async () => {
    server = createServer((_req, res) => {
      res.statusCode = 203;
      res.end(JSON.stringify({ "1": 1, "3": 0.5, "6": 0.1, "144": 0.1 }));
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const esplora = new EsploraBtcSource(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`, 5000);
    expect(await esplora.feeRates()).toEqual({ fastest: 1, half_hour: 1, hour: 1, economy: 1 });
  });
});

describe("wrong kind of BTC service", () => {
  const PAGE = "<!doctype html><html><head><title>Trezor Bitcoin Testnet4 Explorer</title></head><body>…</body></html>";
  async function serveText(reply: (path: string) => string) {
    server = createServer((req, res) => res.end(reply(req.url!)));
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  }

  it("Esplora adapter pointed at a Blockbook explorer page fails loudly", async () => {
    const esplora = new EsploraBtcSource(await serveText(() => PAGE), 5000);
    await expect(esplora.tip()).rejects.toThrow(/HTML page, not the Esplora API; check btc.source/);
    await expect(esplora.getTx(A)).rejects.toThrow(/HTML page/);
    await expect(esplora.feeRates()).rejects.toThrow(/HTML page/);
    expect(await esplora.outspend(A, 0)).toEqual({ status: "unknown" });
  });

  it("Esplora adapter refuses plain-text answers that are not what was asked", async () => {
    const esplora = new EsploraBtcSource(await serveText((p) => (p.endsWith("/height") ? "165440" : p.endsWith("/hex") ? "zz" : "not-a-hash")), 5000);
    await expect(esplora.tip()).rejects.toThrow(/not a block hash/);
    await expect(esplora.blockHashAt(1)).rejects.toThrow(/not a block hash/);
    await expect(esplora.getTxHex(A)).rejects.toThrow(/not a raw transaction/);
  });

  it("Blockbook adapter pointed at something else fails loudly", async () => {
    const html = new BlockbookBtcSource(await serveText(() => PAGE), 5000);
    await expect(html.tip()).rejects.toThrow(/HTML page, not the Blockbook API/);
    server!.close();
    const esploraLike = new BlockbookBtcSource(await serveText(() => "{}"), 5000);
    await expect(esploraLike.tip()).rejects.toThrow(/no blockbook.bestHeight/);
  });
});

describe("btc.source config", () => {
  const base = loadConfig("config/testnet4.toml", {});
  const withBtc = (btc: Record<string, unknown>) =>
    configFromToml({
      general: { network: "testnet4" },
      btc,
      protocol: {
        rgbpp_lock: { code_hash: base.protocol.rgbppLock.codeHash, hash_type: "type", cell_dep: { tx_hash: `0x${"01".repeat(32)}`, index: 0 }, config_cell_dep: { tx_hash: `0x${"01".repeat(32)}`, index: 1 } },
        btc_time_lock: { code_hash: base.protocol.btcTimeLock.codeHash, hash_type: "type", cell_dep: { tx_hash: `0x${"02".repeat(32)}`, index: 0 }, config_cell_dep: { tx_hash: `0x${"02".repeat(32)}`, index: 1 } },
      },
    }, {});

  it("defaults to esplora and accepts blockbook with an explicit URL", () => {
    expect(withBtc({}).btc.source).toBe("esplora");
    expect(withBtc({ source: "blockbook", base_url: "http://127.0.0.1:19129" }).btc).toMatchObject({ source: "blockbook", baseUrl: "http://127.0.0.1:19129" });
  });

  it("refuses blockbook without a URL and unknown sources", () => {
    expect(() => withBtc({ source: "blockbook" })).toThrow(/needs btc.base_url/);
    expect(() => withBtc({ source: "electrum" })).toThrow(/unknown btc.source electrum/);
  });
});

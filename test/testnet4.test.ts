import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { SpvServiceClient } from "../src/adapters/spv.js";
import { addressToScript } from "../src/btc/bitcoin.js";
import { ckbChainOf, configFromToml, loadConfig } from "../src/config.js";
import { GatewayError } from "../src/errors.js";
import { setup, step } from "./e2e.test.js";
import { signPsbt } from "./helpers/world.js";

const T4 = { general: { network: "testnet4" } };

describe("testnet4", () => {
  it("loads config/testnet4.toml as its own deployment on CKB testnet", () => {
    const c = loadConfig("config/testnet4.toml", {});
    expect(c.network).toBe("testnet4");
    expect(ckbChainOf(c.network)).toBe("testnet");
    expect(c.protocol.deploymentId).toBe("rgbpp-testnet4");
    expect(c.protocol.rgbppLock.codeHash).toBe("0x633d6d41e668c86960f85f50bcebbf59d08a281ced4ecf329e82ac6bda4d07ab");
    expect(c.protocol.btcTimeLock.codeHash).toBe("0xa9899b3b247b0486e264e0b6a71714cd22eee237ea1d6f6276d102ddc993a6c6");
    expect(c.btc.baseUrl).toBe("https://mempool.space/testnet4/api");
    // testnet3 is a different deployment: same xUDT, different locks.
    const t3 = loadConfig("config/testnet.toml", {});
    expect(c.protocol.xudt[0]!.codeHash).toBe(t3.protocol.xudt[0]!.codeHash);
    expect(c.protocol.rgbppLock.codeHash).not.toBe(t3.protocol.rgbppLock.codeHash);
  });

  it("defaults the BTC source per network and rejects unknown networks", () => {
    const base = loadConfig("config/testnet4.toml", {});
    const minimal = (network: string) =>
      configFromToml({
        general: { network },
        protocol: {
          rgbpp_lock: { code_hash: base.protocol.rgbppLock.codeHash, hash_type: "type", cell_dep: { tx_hash: `0x${"01".repeat(32)}`, index: 0 }, config_cell_dep: { tx_hash: `0x${"01".repeat(32)}`, index: 1 } },
          btc_time_lock: { code_hash: base.protocol.btcTimeLock.codeHash, hash_type: "type", cell_dep: { tx_hash: `0x${"02".repeat(32)}`, index: 0 }, config_cell_dep: { tx_hash: `0x${"02".repeat(32)}`, index: 1 } },
        },
      }, {});
    expect(minimal("testnet4").btc.baseUrl).toBe("https://mempool.space/testnet4/api");
    expect(minimal("testnet").btc.baseUrl).toBe("https://mempool.space/testnet/api");
    expect(() => minimal("signet")).toThrow(/unknown network signet/);
  });

  it("takes test addresses and refuses mainnet ones", () => {
    expect(addressToScript("tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", "testnet4")).toHaveLength(22);
    expect(() => addressToScript("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", "testnet4")).toThrow(/not a testnet4 bitcoin address/);
  });

  it("takes a transfer from built to completed", async () => {
    const { w, service, tracker } = await setup(T4);
    w.seal([{ amount: 600n, capacityCkb: 300n }]);
    w.seal([{ amount: 400n, capacityCkb: 300n }]);
    w.btc.fund([{ script: w.sender.script, value: 100_000 }]);
    const res = await service.create(w.app, "k", {
      kind: "udt_transfer",
      from: { btc_address: w.sender.address },
      asset: { type_hash: w.xudtType.hash() },
      to: [{ btc_address: w.recipient.address, amount: "700" }],
      btc: { fee_rate: 2 },
    });
    expect(res.status).toBe(201);
    const id = (res.body as any).id;
    await service.submit(w.app, id, "s", { signed_psbt: signPsbt((res.body as any).psbt.hex, w.sender.key) });
    await step(w, tracker, id);
    w.btc.mine();
    await step(w, tracker, id);
    expect((await step(w, tracker, id)).state).toBe("ckb_pending");
    w.ckb.commitPending();
    await step(w, tracker, id);
    w.ckb.tip += 5n;
    const rec = await step(w, tracker, id);
    expect(rec.state).toBe("completed");
    expect(rec.network).toBe("testnet4");
  });

  it("refuses to build against an indexer that follows testnet3", async () => {
    const { w, service } = await setup(T4);
    w.seal([{ amount: 1000n, capacityCkb: 300n }]);
    w.btc.fund([{ script: w.sender.script, value: 100_000 }]);
    w.indexer.network = "testnet";
    const e = await service
      .create(w.app, "k", {
        kind: "udt_transfer",
        from: { btc_address: w.sender.address },
        asset: { type_hash: w.xudtType.hash() },
        to: [{ btc_address: w.recipient.address, amount: "700" }],
        btc: { fee_rate: 2 },
      })
      .then(() => undefined, (e: unknown) => e);
    expect(e).toBeInstanceOf(GatewayError);
    expect((e as GatewayError).message).toMatch(/indexer follows testnet, gateway is testnet4/);
  });
});

describe("SPV service client", () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  async function serve(reply: (params: unknown[]) => object): Promise<{ url: string; calls: unknown[][] }> {
    const calls: unknown[][] = [];
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const { id, params } = JSON.parse(body);
        calls.push(params);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id, ...reply(params) }));
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    return { url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, calls };
  }

  const TXID = "ab".repeat(32);

  it("sends the txid without 0x and parses a proof", async () => {
    const s = await serve(() => ({ result: { proof: "0x0102", spv_client: { tx_hash: `0x${"5a".repeat(32)}`, index: "0x3" } } }));
    const r = await new SpvServiceClient(s.url, 5000).getTxProof(`0x${TXID}`, 7, 1);
    expect(s.calls).toEqual([[TXID, 7, 1]]);
    expect(r.kind).toBe("ready");
    if (r.kind !== "ready") return;
    expect(r.proof.proof).toBe("0x0102");
    expect(r.proof.spvClientOutPoint.index).toBe(3n);
  });

  it.each([23101, 23102, 25101, 25102, 25901])("reads error %i as not ready yet", async (code) => {
    const s = await serve(() => ({ error: { code, message: "later" } }));
    expect(await new SpvServiceClient(s.url, 5000).getTxProof(TXID, 0, 1)).toEqual({ kind: "pending", code, message: "later" });
  });

  it.each([21101, -32602, 99999])("reads error %i as a refusal", async (code) => {
    const s = await serve(() => ({ error: { code, message: "no" } }));
    expect(await new SpvServiceClient(s.url, 5000).getTxProof(TXID, 0, 1)).toEqual({ kind: "rejected", code, message: "no" });
  });
});

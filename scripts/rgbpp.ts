/**
 * RGB++ test client: issue an xUDT, transfer it through the gateway, leap it both ways.
 * Built on the gateway's own code (src/sdk); no rgbpp-sdk, no btc-assets-api.
 *
 *   npx tsx scripts/rgbpp.ts <command> [options]      (see docs/rgbpp-cli.md)
 *
 * Keys and gateway credentials come from the environment, or from an env file
 * (--env, default .rgbpp.env): BTC_PRIVATE_KEY, CKB_PRIVATE_KEY, GATEWAY_URL,
 * GATEWAY_API_KEY.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { ccc } from "@ckb-ccc/shell";
import { openBtcSource } from "../src/adapters/btc-source.js";
import { openCkbClient } from "../src/adapters/ckb.js";
import { HttpIndexerClient } from "../src/adapters/indexer/client.js";
import { SpvServiceClient } from "../src/adapters/spv.js";
import { addressToScript } from "../src/btc/bitcoin.js";
import { loadConfig } from "../src/config.js";
import { BtcWallet } from "../src/sdk/btc-wallet.js";
import { GatewayClient } from "../src/sdk/gateway-client.js";
import { udtAmount } from "../src/sdk/layouts.js";
import { RgbppSdk } from "../src/sdk/rgbpp.js";

const USAGE = `usage: npx tsx scripts/rgbpp.ts <command> [--config config/testnet4.toml] [--env .rgbpp.env] [--fee-rate <sat/vB>]

  keygen        [--out .rgbpp.env]                    write fresh BTC and CKB test keys
  info                                                addresses, balances, RGB++ assets, pending ops
  make-seal                                           create a dust-sized BTC UTXO to bind cells to
  launch        --name N --symbol S --decimals D --amount A [--seal txid:vout] [--xudt-capacity CKB]
  transfer      --type-hash H --to <btc-addr>:<amount> [--to …]          (through the gateway)
  leap-to-ckb   --type-hash H --amount A [--to-ckb <ckb-addr>] [--unlock]
  unlock        --btc-txid T [--ckb-tx H]                                 release BTC time cells
  leap-to-btc   --type-hash H --amount A [--seal txid:vout]
  resume        [--btc-txid T]                        finish interrupted launch / leap-to-ckb runs

Amounts are raw xUDT units (no decimals applied).`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string", default: "config/testnet4.toml" },
    env: { type: "string", default: ".rgbpp.env" },
    out: { type: "string" },
    "fee-rate": { type: "string" },
    name: { type: "string" },
    symbol: { type: "string" },
    decimals: { type: "string", default: "8" },
    amount: { type: "string" },
    seal: { type: "string" },
    "xudt-capacity": { type: "string" },
    "type-hash": { type: "string" },
    to: { type: "string", multiple: true },
    "to-ckb": { type: "string" },
    unlock: { type: "boolean", default: false },
    "btc-txid": { type: "string" },
    "ckb-tx": { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});

const cmd = positionals[0];
if (!cmd || values.help) {
  console.log(USAGE);
  process.exit(cmd ? 0 : 1);
}

const log = (m: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
const need = (k: keyof typeof values): string => {
  const v = values[k];
  if (typeof v !== "string" || v === "") throw new Error(`--${k} is required for ${cmd}`);
  return v;
};
const amountOf = (s: string): bigint => {
  if (!/^[0-9]+$/.test(s) || BigInt(s) === 0n) throw new Error(`amount must be a positive integer: ${s}`);
  return BigInt(s);
};
const feeRate = values["fee-rate"] ? Number(values["fee-rate"]) : undefined;

async function main(): Promise<void> {
  if (cmd === "keygen") {
    const out = values.out ?? values.env!;
    if (existsSync(out)) throw new Error(`${out} exists; refusing to overwrite keys`);
    const lines = [
      `BTC_PRIVATE_KEY=0x${randomBytes(32).toString("hex")}`,
      `CKB_PRIVATE_KEY=0x${randomBytes(32).toString("hex")}`,
      "GATEWAY_URL=http://127.0.0.1:8090",
      "GATEWAY_API_KEY=",
      "",
    ];
    writeFileSync(out, lines.join("\n"), { mode: 0o600 });
    console.log(`wrote ${out} (mode 600). Fill in GATEWAY_API_KEY, then run: npx tsx scripts/rgbpp.ts info`);
    process.exit(0);
  }

  // Env file: KEY=VALUE lines; the real environment wins.
  if (existsSync(values.env!)) {
    for (const line of readFileSync(values.env!, "utf8").split("\n")) {
      const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
    }
  }
  const env = (k: string): string => {
    const v = process.env[k];
    if (!v) throw new Error(`${k} is not set (environment or ${values.env})`);
    return v;
  };

  const config = loadConfig(values.config!, {});
  const client = openCkbClient(config.network, config.ckb.rpcUrl);
  const btc = openBtcSource(config);
  const indexer = new HttpIndexerClient(config.indexer.baseUrl, config.indexer.timeoutMs);
  const btcWallet = BtcWallet.fromKey(env("BTC_PRIVATE_KEY"), config.network);
  const ckbSigner = new ccc.SignerCkbPrivateKey(client, env("CKB_PRIVATE_KEY"));
  const sdk = new RgbppSdk({
    config,
    client,
    btc,
    spv: new SpvServiceClient(config.spv.serviceUrl, config.spv.timeoutMs),
    indexer,
    btcWallet,
    ckbSigner,
    stateDir: process.env.RGBPP_STATE_DIR ?? ".rgbpp-state",
    log,
  });

  async function info(): Promise<void> {
    console.log(`network      ${config.network} (config ${values.config})`);
    console.log(`BTC address  ${btcWallet.address}`);
    const utxos = await btc.addressUtxos(btcWallet.address);
    const total = utxos.reduce((s, u) => s + BigInt(u.value), 0n);
    const free = await btcWallet.freeUtxos(btc, indexer, { minSats: config.btc.feeUtxoMinSats });
    console.log(`  ${utxos.length} UTXOs, ${total} sats; ${free.length} free for fees (${free.reduce((s, u) => s + u.value, 0n)} sats)`);
    const lock = await sdk.ckbLock();
    console.log(`CKB address  ${await ckbSigner.getRecommendedAddress()}`);
    console.log(`  ${ccc.fixedPointToString(await ckbSigner.getBalance())} CKB`);

    const assets = await indexer.assetsByBtcAddress(btcWallet.address);
    const rgbpp = new Map<string, { amount: bigint; cells: number }>();
    for (const c of assets.cells) {
      if (c.status !== "live") continue;
      const k = c.type_hash ?? "(no type)";
      const e = rgbpp.get(k) ?? { amount: 0n, cells: 0 };
      rgbpp.set(k, { amount: e.amount + BigInt(c.amount ?? "0"), cells: e.cells + 1 });
    }
    console.log("RGB++ assets on the BTC address (indexer):");
    if (rgbpp.size === 0) console.log("  none");
    for (const [k, v] of rgbpp) console.log(`  ${k}  amount ${v.amount}  in ${v.cells} cell(s)`);

    const onCkb = new Map<string, bigint>();
    for await (const c of client.findCellsByLock(lock, undefined, true)) {
      const t = c.cellOutput.type;
      if (!t || ccc.bytesFrom(c.outputData).length < 16) continue;
      onCkb.set(t.hash(), (onCkb.get(t.hash()) ?? 0n) + udtAmount(c.outputData));
    }
    console.log("UDTs on the CKB address:");
    if (onCkb.size === 0) console.log("  none");
    for (const [k, v] of onCkb) console.log(`  ${k}  amount ${v}`);

    const ops = sdk.list();
    if (ops.length) {
      console.log("recorded operations:");
      for (const op of ops) {
        console.log(`  ${op.kind} btc=${op.btcTxid} ckb=${op.ckbTxHash ?? "-"}${op.unlockCkbTxHash ? ` unlocked=${op.unlockCkbTxHash}` : ""} ${op.note ?? ""}`);
      }
    }
  }

  switch (cmd) {
    case "info":
      await info();
      break;
    case "make-seal": {
      const s = await sdk.makeSeal(feeRate);
      console.log(`seal ${s.txid}:${s.vout}`);
      break;
    }
    case "launch": {
      const { op, typeScript } = await sdk.launch({
        seal: values.seal,
        info: { name: need("name"), symbol: need("symbol"), decimals: Number(values.decimals) },
        amount: amountOf(need("amount")),
        xudtCapacityCkb: values["xudt-capacity"] ? BigInt(values["xudt-capacity"]) : undefined,
        feeRate,
      });
      console.log(`launched: type_hash ${typeScript.hash()}`);
      console.log(`  type script ${JSON.stringify({ code_hash: typeScript.codeHash, hash_type: typeScript.hashType, args: typeScript.args })}`);
      console.log(`  BTC ${op.btcTxid}  CKB ${op.ckbTxHash}`);
      break;
    }
    case "transfer": {
      const to = (values.to ?? []).map((t) => {
        const i = t.lastIndexOf(":");
        if (i < 0) throw new Error(`--to must be <btc-address>:<amount>: ${t}`);
        const address = t.slice(0, i);
        addressToScript(address, config.network);
        return { address, amount: amountOf(t.slice(i + 1)) };
      });
      if (to.length === 0) throw new Error("--to <btc-address>:<amount> is required");
      const gw = new GatewayClient(process.env.GATEWAY_URL ?? "http://127.0.0.1:8090", env("GATEWAY_API_KEY"));
      const v = await gw.transfer({ wallet: btcWallet, network: config.network, typeHash: need("type-hash"), to, feeRate, log });
      console.log(`transfer ${v.id}: ${v.state}`);
      if (v.state !== "completed") process.exitCode = 1;
      break;
    }
    case "leap-to-ckb": {
      const op = await sdk.leapToCkb({ typeHash: need("type-hash"), amount: amountOf(need("amount")), toCkbAddress: values["to-ckb"], feeRate });
      console.log(`leapt: BTC ${op.btcTxid}  CKB ${op.ckbTxHash}`);
      if (values.unlock) {
        const h = await sdk.unlock({ btcTxid: op.btcTxid });
        console.log(`unlocked: CKB ${h}`);
      } else {
        console.log(`the xUDT is in a BTC time cell; after ${config.protocol.btcTimeLock.defaultAfter} BTC confirmations run:`);
        console.log(`  npx tsx scripts/rgbpp.ts unlock --btc-txid ${op.btcTxid}`);
      }
      break;
    }
    case "unlock": {
      const h = await sdk.unlock({ btcTxid: need("btc-txid"), ckbTxHash: values["ckb-tx"] });
      console.log(`unlocked: CKB ${h}`);
      break;
    }
    case "leap-to-btc": {
      const r = await sdk.leapToBtc({ typeHash: need("type-hash"), amount: amountOf(need("amount")), seal: values.seal, feeRate });
      console.log(`leapt to seal ${r.seal.txid}:${r.seal.vout}: CKB ${r.hash}`);
      break;
    }
    case "resume": {
      const ops = values["btc-txid"] ? [sdk.load(values["btc-txid"])].filter((o) => o !== undefined) : sdk.list();
      if (ops.length === 0) console.log("nothing recorded");
      for (const op of ops) await sdk.complete(op);
      break;
    }
    default:
      console.log(USAGE);
      process.exit(1);
  }
}

main().catch((e: unknown) => {
  console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});

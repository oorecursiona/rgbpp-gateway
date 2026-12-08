/**
 * Read every configured cell dep off chain and check it deploys the configured code
 * hash (§13: a wrong code hash "starts cleanly and finds nothing").
 *   tsx scripts/verify-deployment.ts config/testnet.toml
 */
import { ccc } from "@ckb-ccc/shell";
import { openCkbClient } from "../src/adapters/ckb.js";
import { loadConfig } from "../src/config.js";

const cfg = loadConfig(process.argv[2] ?? "config/testnet.toml", {});
const client = openCkbClient(cfg.network, cfg.ckb.rpcUrl);

async function check(name: string, dep: ccc.CellDep, codeHash: string, hashType: string) {
  const cell = await client.getCellLiveNoCache(dep.outPoint, true, false);
  if (!cell) return console.log(`✗ ${name}: ${dep.outPoint.txHash}:${dep.outPoint.index} is not live`);
  const actual = hashType === "type" ? cell.cellOutput.type?.hash() : ccc.hashCkb(cell.outputData);
  console.log(`${actual === codeHash ? "✓" : "✗"} ${name}: ${dep.outPoint.txHash}:${dep.outPoint.index} -> ${actual}`);
}

async function live(name: string, dep: ccc.CellDep) {
  const cell = await client.getCellLiveNoCache(dep.outPoint, false, false);
  console.log(`${cell ? "✓" : "✗"} ${name}: ${dep.outPoint.txHash}:${dep.outPoint.index} ${cell ? "live" : "not live"}`);
}

const p = cfg.protocol;
await check("rgbpp_lock", p.rgbppLock.cellDep, p.rgbppLock.codeHash, p.rgbppLock.hashType);
await live("rgbpp_lock config", p.rgbppLock.configCellDep);
await check("btc_time_lock", p.btcTimeLock.cellDep, p.btcTimeLock.codeHash, p.btcTimeLock.hashType);
await live("btc_time_lock config", p.btcTimeLock.configCellDep);
// The two locks must point at the same SPV instance, and the RGB++ lock at this BTC
// time lock: rgbpp config = version u16 | btc_lc_type_hash | btc_time_lock_type_hash,
// btc time lock config = btc_lc_type_hash.
const rgbppCfg = (await client.getCellLiveNoCache(p.rgbppLock.configCellDep.outPoint, true, false))?.outputData;
const timeCfg = (await client.getCellLiveNoCache(p.btcTimeLock.configCellDep.outPoint, true, false))?.outputData;
if (rgbppCfg && timeCfg) {
  const spv = `0x${rgbppCfg.slice(6, 70)}`;
  const timeLock = `0x${rgbppCfg.slice(70, 134)}`;
  console.log(`${timeLock === p.btcTimeLock.codeHash ? "✓" : "✗"} rgbpp_lock config names btc_time_lock ${timeLock}`);
  console.log(`${timeCfg === spv ? "✓" : "✗"} both locks prove against SPV instance ${spv}`);
}
for (const [i, x] of p.xudt.entries()) await check(`xudt[${i}]`, x.cellDep, x.codeHash, x.hashType);
process.exit(0);

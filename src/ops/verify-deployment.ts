import { ccc } from "@ckb-ccc/shell";
import type { Config } from "../config.js";

/**
 * Read every configured cell dep off chain and check it deploys the configured code
 * hash (§13: a wrong code hash "starts cleanly and finds nothing"). Also checks the
 * two locks agree: rgbpp config = version u16 | btc_lc_type_hash | btc_time_lock
 * type hash, btc time lock config = btc_lc_type_hash.
 *
 * Returns one line per check; `ok` is false if any check failed.
 */
export async function verifyDeployment(client: ccc.Client, cfg: Config): Promise<{ ok: boolean; lines: string[] }> {
  const lines: string[] = [];
  let ok = true;
  const report = (pass: boolean, line: string) => {
    ok &&= pass;
    lines.push(`${pass ? "✓" : "✗"} ${line}`);
  };
  const at = (dep: ccc.CellDep) => `${dep.outPoint.txHash}:${dep.outPoint.index}`;

  const code = async (name: string, dep: ccc.CellDep, codeHash: string, hashType: string) => {
    const cell = await client.getCellLiveNoCache(dep.outPoint, true, false);
    if (!cell) return report(false, `${name}: ${at(dep)} is not live`);
    const actual = hashType === "type" ? cell.cellOutput.type?.hash() : ccc.hashCkb(cell.outputData);
    report(actual === codeHash, `${name}: ${at(dep)} -> ${actual}${actual === codeHash ? "" : ` (expected ${codeHash})`}`);
  };
  const config = async (name: string, dep: ccc.CellDep) => {
    const cell = await client.getCellLiveNoCache(dep.outPoint, true, false);
    report(!!cell, `${name}: ${at(dep)} ${cell ? "live" : "not live"}`);
    return cell?.outputData;
  };

  const p = cfg.protocol;
  await code("rgbpp_lock", p.rgbppLock.cellDep, p.rgbppLock.codeHash, p.rgbppLock.hashType);
  const rgbppCfg = await config("rgbpp_lock config", p.rgbppLock.configCellDep);
  await code("btc_time_lock", p.btcTimeLock.cellDep, p.btcTimeLock.codeHash, p.btcTimeLock.hashType);
  const timeCfg = await config("btc_time_lock config", p.btcTimeLock.configCellDep);
  if (rgbppCfg && timeCfg) {
    const spv = `0x${rgbppCfg.slice(6, 70)}`;
    const timeLock = `0x${rgbppCfg.slice(70, 134)}`;
    report(timeLock === p.btcTimeLock.codeHash, `rgbpp_lock config names btc_time_lock ${timeLock}`);
    report(timeCfg === spv, `both locks prove against SPV instance ${spv}`);
  }
  for (const [i, x] of p.xudt.entries()) await code(`xudt[${i}]`, x.cellDep, x.codeHash, x.hashType);
  return { ok, lines };
}

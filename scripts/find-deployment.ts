/**
 * Locate the live code cells (and their config cells) for type-hashed scripts by
 * following the Type ID from a known transaction's cell deps.
 *   tsx scripts/find-deployment.ts <network> <rpc_url> <tx_hash> <code_hash>...
 */
import { ccc } from "@ckb-ccc/shell";
import { openCkbClient } from "../src/adapters/ckb.js";
import type { Network } from "../src/config.js";

const [network, rpc, txHash, ...codeHashes] = process.argv.slice(2);
const client = openCkbClient(network as Network, rpc!);
const res = await client.getTransactionNoCache(txHash!);
if (!res) throw new Error("tx not found");
const deps: ccc.CellDep[] = [];
for (const d of res.transaction.cellDeps) {
  if (d.depType === "depGroup") {
    const g = await client.getTransactionNoCache(d.outPoint.txHash);
    const data = g!.transaction.outputsData[Number(d.outPoint.index)]!;
    for (const op of ccc.mol.vector(ccc.OutPoint).decode(data)) deps.push(ccc.CellDep.from({ outPoint: op, depType: "code" }));
  } else deps.push(d);
}
for (const codeHash of codeHashes) {
  let found = false;
  for (const d of deps) {
    const t = await client.getTransactionNoCache(d.outPoint.txHash);
    const out = t?.transaction.outputs[Number(d.outPoint.index)];
    if (out?.type?.hash() !== codeHash) continue;
    found = true;
    // The code cell is a Type ID cell; the live one carries the same type script.
    for await (const c of client.findCells({ script: out.type, scriptType: "type", scriptSearchMode: "exact" })) {
      const cfg = ccc.OutPoint.from({ txHash: c.outPoint.txHash, index: Number(c.outPoint.index) + 1 });
      const cfgLive = await client.getCellLiveNoCache(cfg, false, false);
      console.log(`${codeHash}\n  code   ${c.outPoint.txHash}:${Number(c.outPoint.index)}\n  config ${cfg.txHash}:${Number(cfg.index)} ${cfgLive ? "live" : "NOT LIVE"}`);
    }
  }
  if (!found) console.log(`${codeHash}: not among the cell deps of ${txHash}`);
}
process.exit(0);

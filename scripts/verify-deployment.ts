/**
 * Check the configured cell deps on chain (see src/ops/verify-deployment.ts).
 *   tsx scripts/verify-deployment.ts config/testnet.toml
 * Same as `node dist/main.js verify-deployment --config <path>`, which also works in
 * the container image.
 */
import { openCkbClient } from "../src/adapters/ckb.js";
import { loadConfig } from "../src/config.js";
import { verifyDeployment } from "../src/ops/verify-deployment.js";

const cfg = loadConfig(process.argv[2] ?? "config/testnet.toml", {});
const { ok, lines } = await verifyDeployment(openCkbClient(cfg.network, cfg.ckb.rpcUrl), cfg);
for (const l of lines) console.log(l);
process.exit(ok ? 0 : 1);

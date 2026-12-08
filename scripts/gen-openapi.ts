/**
 * Writes docs/openapi.json from the route definitions. CI compares the committed file
 * with a fresh run, the same idea as the indexer's committed_spec_is_current.
 *
 *   npx tsx scripts/gen-openapi.ts [--check]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildApp, type AppContext } from "../src/api/app.js";
import { loadConfig } from "../src/config.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const out = `${root}docs/openapi.json`;

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v as Record<string, unknown>)
        .sort()
        .map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}

export async function generateSpec(): Promise<string> {
  const config = loadConfig(`${root}config/testnet.toml`, {});
  const stub = new Proxy({}, { get: () => () => Promise.reject(new Error("stub")) });
  const ctx = { config, db: stub, indexer: stub, btc: { name: "stub" }, ckb: stub, service: stub } as unknown as AppContext;
  const app = await buildApp(ctx);
  await app.ready();
  const spec = JSON.stringify(sortKeys(app.swagger()), null, 2) + "\n";
  await app.close();
  return spec;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const spec = await generateSpec();
  if (process.argv.includes("--check")) {
    let current = "";
    try {
      current = readFileSync(out, "utf8");
    } catch {
      // missing counts as stale
    }
    if (current !== spec) {
      process.stderr.write("docs/openapi.json is stale; run `npm run gen:openapi`\n");
      process.exit(1);
    }
  } else {
    writeFileSync(out, spec);
    process.stdout.write(`wrote ${out}\n`);
  }
}

#!/usr/bin/env node
import { parseArgs } from "node:util";
import { CccCkbNode, EnvKeyProvider, openCkbClient } from "./adapters/ckb.js";
import { BlockbookBtcSource } from "./adapters/blockbook.js";
import { EsploraBtcSource } from "./adapters/esplora.js";
import { HttpIndexerClient } from "./adapters/indexer/client.js";
import { SpvServiceClient } from "./adapters/spv.js";
import { buildApp } from "./api/app.js";
import type { Logger } from "./api/context.js";
import type { Deps } from "./builder/checks.js";
import { ckbChainOf, loadConfig, type Config } from "./config.js";
import { btcCheck } from "./ops/btc-check.js";
import { verifyDeployment } from "./ops/verify-deployment.js";
import type { BtcSource } from "./ports/index.js";
import { PaymasterPool } from "./paymaster/pool.js";
import { TransactionService } from "./service/transactions.js";
import { createApp } from "./store/apps.js";
import { migrate, PgDb } from "./store/db.js";
import { operatorAction, Tracker } from "./tracker/tracker.js";

const USAGE = `rgbpp-gateway [command] --config <path>

commands:
  serve (default)          --role api|worker|all
  migrate                  apply database migrations
  create-app               --id <id> --name <name>   (prints the API key once)
  verify-deployment        check the configured cell deps on chain (exit 1 on any failure)
  paymaster-address        print the CKB address of PAYMASTER_PRIVATE_KEY (fund this)
  btc-check                [--txid <txid>]  read-only check of the configured BTC source
  pool-sync                import / retire paymaster cells from the chain
  pool-refill              --count <n>               split a funding cell into pool cells
  operator resume|fail <tx-id> --version <n> --operator <name> --reason <text>
`;

/** CKB genesis hashes; both testnets live on CKB testnet. */
const KNOWN_GENESIS: Record<"mainnet" | "testnet", string> = {
  mainnet: "0x92b197aa1fba0f63633922c61c92375c9c074a93e85963554f5499fe1450d0e5",
  testnet: "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606",
};

function openBtcSource(config: Config): BtcSource {
  return config.btc.source === "blockbook"
    ? new BlockbookBtcSource(config.btc.baseUrl, config.btc.timeoutMs)
    : new EsploraBtcSource(config.btc.baseUrl, config.btc.timeoutMs);
}

/** Structured one-line JSON logs for non-HTTP work. */
function jsonLogger(component: string): Logger {
  const emit = (level: string) => (o: object, msg?: string) =>
    process.stdout.write(`${JSON.stringify({ level, time: new Date().toISOString(), component, msg, ...o })}\n`);
  return { info: emit("info"), warn: emit("warn"), error: emit("error") };
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: "string", default: process.env.RGBPP_GATEWAY_CONFIG ?? "config/testnet.toml" },
      role: { type: "string", default: "all" },
      id: { type: "string" },
      name: { type: "string" },
      count: { type: "string" },
      version: { type: "string" },
      operator: { type: "string" },
      reason: { type: "string" },
      txid: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  const command = positionals[0] ?? "serve";
  const role = values.role as "api" | "worker" | "all";
  if (!["api", "worker", "all"].includes(role)) throw new Error(`unknown role ${role}`);

  // The API process never holds the paymaster key (§7.6).
  const needsKey =
    command === "pool-refill" || command === "pool-sync" || command === "paymaster-address" || (command === "serve" && role !== "api");
  const env = { ...process.env };
  if (!needsKey) {
    delete env.PAYMASTER_PRIVATE_KEY;
    delete process.env.PAYMASTER_PRIVATE_KEY;
  }
  const config = loadConfig(values.config!, env);
  const log = jsonLogger(command === "serve" ? role : command);

  // Commands that touch neither the database nor the other upstreams.
  if (command === "verify-deployment") {
    const { ok, lines } = await verifyDeployment(openCkbClient(config.network, config.ckb.rpcUrl), config);
    process.stdout.write(`${lines.join("\n")}\n`);
    if (!ok) process.exitCode = 1;
    return;
  }
  if (command === "btc-check") {
    const { ok, lines } = await btcCheck(openBtcSource(config), values.txid);
    process.stdout.write(`${lines.join("\n")}\n`);
    if (!ok) process.exitCode = 1;
    return;
  }
  if (command === "paymaster-address") {
    const signer = await new EnvKeyProvider(config.paymaster.privateKey).paymasterSigner(openCkbClient(config.network, config.ckb.rpcUrl));
    process.stdout.write(`${(await signer.getRecommendedAddressObj()).toString()}\n`);
    return;
  }

  const db = new PgDb(config.database.url, config.database.maxConnections);
  try {
    if (command === "migrate" || config.database.autoMigrate) {
      const applied = await migrate(db);
      if (applied.length) log.info({ applied }, "migrations applied");
      if (command === "migrate") return;
    }

    if (command === "create-app") {
      if (!values.id || !values.name) throw new Error("create-app needs --id and --name");
      const key = await createApp(db, { id: values.id, name: values.name });
      process.stdout.write(`app ${values.id} created. API key (shown once):\n${key}\n`);
      return;
    }

    const ckbClient = openCkbClient(config.network, config.ckb.rpcUrl);
    const deps: Deps = {
      config,
      db,
      indexer: new HttpIndexerClient(config.indexer.baseUrl, config.indexer.timeoutMs),
      btc: openBtcSource(config),
      ckb: new CccCkbNode(ckbClient),
    };
    const pool = new PaymasterPool(db, config.network);
    const minPoolCell = config.paymaster.maxFeePerTx + 62n * 100_000_000n;

    if (command === "operator") {
      const action = positionals[1];
      const id = positionals[2];
      if ((action !== "resume" && action !== "fail") || !id || !values.version || !values.operator || !values.reason) {
        throw new Error("usage: operator resume|fail <tx-id> --version <n> --operator <name> --reason <text>");
      }
      await operatorAction(deps, id, Number(values.version), action, values.operator, values.reason);
      log.info({ id, action, operator: values.operator }, "operator action recorded");
      return;
    }

    if (command === "pool-sync" || command === "pool-refill") {
      const signer = await new EnvKeyProvider(config.paymaster.privateKey).paymasterSigner(ckbClient);
      if (command === "pool-sync") {
        const lock = (await signer.getRecommendedAddressObj()).script;
        log.info(await pool.sync(deps.ckb, lock, minPoolCell), "pool synced");
      } else {
        const count = Number(values.count ?? config.paymaster.poolTarget);
        if (!Number.isInteger(count) || count < 1 || count > 500) throw new Error("--count must be 1..500");
        const hash = await pool.refill(signer, count, config.paymaster.cellCapacity);
        log.info({ tx_hash: hash, count }, "refill sent; run pool-sync once it commits");
      }
      return;
    }

    if (command !== "serve") throw new Error(`unknown command ${command}\n${USAGE}`);
    await selfCheck(deps, log);

    const stops: (() => Promise<void>)[] = [];
    if (role === "api" || role === "all") {
      const service = new TransactionService(deps);
      const app = await buildApp({ ...deps, service, pool, log }, { logger: { level: process.env.LOG_LEVEL ?? "info" } });
      await app.listen({ host: config.api.bind, port: config.api.port });
      stops.push(() => app.close());
    }
    if (role === "worker" || role === "all") {
      const keys = new EnvKeyProvider(config.paymaster.privateKey);
      const tracker = new Tracker({ ...deps, spv: new SpvServiceClient(config.spv.serviceUrl, config.spv.timeoutMs), keys, log });
      const running = tracker.runForever();
      stops.push(async () => {
        tracker.stop();
        await running;
      });
      const reconcile = setInterval(() => void poolReconcile(deps, pool, keys, minPoolCell, log), 10 * 60_000);
      void poolReconcile(deps, pool, keys, minPoolCell, log);
      stops.push(async () => clearInterval(reconcile));
    }

    await new Promise<void>((resolve) => {
      const shutdown = (sig: string) => {
        log.info({ signal: sig }, "shutting down");
        resolve();
      };
      process.once("SIGTERM", () => shutdown("SIGTERM"));
      process.once("SIGINT", () => shutdown("SIGINT"));
    });
    for (const stop of stops) await stop().catch((e: unknown) => log.error({ err: String(e) }, "shutdown step failed"));
  } finally {
    await db.close();
  }
}

/** §13: refuse to run against the wrong network; warn when an upstream is unreachable. */
async function selfCheck(deps: Deps, log: Logger): Promise<void> {
  const { config } = deps;
  try {
    const s = await deps.indexer.status();
    if (s.network !== config.network) throw new Error(`indexer follows ${s.network}, gateway is configured for ${config.network}`);
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("indexer follows")) throw e;
    log.warn({ err: String(e) }, "indexer unreachable at startup");
  }
  try {
    const genesis = await deps.ckb.getBlockHash(0n);
    if (genesis && genesis !== KNOWN_GENESIS[ckbChainOf(config.network)]) {
      log.warn({ genesis, expected: KNOWN_GENESIS[ckbChainOf(config.network)] }, "CKB genesis does not match the configured network (dev chain?)");
    }
  } catch (e) {
    log.warn({ err: String(e) }, "CKB node unreachable at startup");
  }
  if (config.btc.requiredConfirmations < 1) throw new Error("btc.required_confirmations must be >= 1");
}

async function poolReconcile(deps: Deps, pool: PaymasterPool, keys: EnvKeyProvider, minCell: bigint, log: Logger): Promise<void> {
  try {
    const signer = await keys.paymasterSigner(deps.ckb.client);
    const lock = (await signer.getRecommendedAddressObj()).script;
    const r = await pool.sync(deps.ckb, lock, minCell);
    const stats = await pool.stats();
    const free = stats.free?.count ?? 0;
    if (free < deps.config.paymaster.poolLowWatermark) log.warn({ free, watermark: deps.config.paymaster.poolLowWatermark }, "paymaster pool below low watermark");
    if (r.added || r.retired) log.info(r, "paymaster pool reconciled");
  } catch (e) {
    log.warn({ err: String(e) }, "paymaster pool reconcile failed");
  }
}

main().catch((e: unknown) => {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});

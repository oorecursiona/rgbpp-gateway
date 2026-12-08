import { ccc } from "@ckb-ccc/shell";
import { readFileSync } from "node:fs";
import { parse } from "smol-toml";
import type { LockDeployment, ProtocolDeployment, ScriptDeployment } from "./protocol/deployment.js";

/**
 * The deployment this gateway serves. It names the Bitcoin network, which is what
 * tells RGB++ deployments apart: `testnet` (testnet3) and `testnet4` share CKB
 * testnet and Bitcoin's test address formats, but each has its own SPV instance and
 * its own pair of locks. The value must equal the indexer's `general.network`, and it
 * keys every database row, so the two testnets never mix.
 */
export type Network = "mainnet" | "testnet" | "testnet4";
export type BtcSourceKind = "esplora" | "blockbook";
const BTC_SOURCES: readonly BtcSourceKind[] = ["esplora", "blockbook"];
export const NETWORKS: readonly Network[] = ["mainnet", "testnet", "testnet4"];

/** The CKB chain a deployment lives on. */
export function ckbChainOf(network: Network): "mainnet" | "testnet" {
  return network === "mainnet" ? "mainnet" : "testnet";
}

const DEFAULT_BTC_BASE_URL: Record<Network, string> = {
  mainnet: "https://mempool.space/api",
  testnet: "https://mempool.space/testnet/api",
  testnet4: "https://mempool.space/testnet4/api",
};

export interface Config {
  network: Network;
  database: { url: string; maxConnections: number; autoMigrate: boolean };
  api: { bind: string; port: number; requestBodyLimit: number };
  indexer: { baseUrl: string; maxIndexGap: number; maxStatusAgeSecs: number; timeoutMs: number };
  ckb: { rpcUrl: string; indexerRpcUrl?: string; successConfirmations: number; maxTxBytes: number };
  btc: {
    /** Esplora API (mempool.space, electrs) or Trezor Blockbook v2. */
    source: BtcSourceKind;
    baseUrl: string;
    timeoutMs: number;
    requiredConfirmations: number;
    successConfirmations: number;
    postCompletionWatch: number;
    feeUtxoMinSats: number;
    feeUtxoConfirmedOnly: boolean;
    rgbppDustSats: number;
    maxFeeRate: number;
  };
  spv: { serviceUrl: string; maxProofBytes: number; timeoutMs: number };
  protocol: ProtocolDeployment;
  builder: {
    buildTtlSecs: number;
    expiredWatchSecs: number;
    maxActiveBuildsPerAddress: number;
    maxActiveBuildsPerApp: number;
    minRgbppCellCapacity: bigint;
  };
  paymaster: {
    enabled: boolean;
    cellCapacity: bigint;
    poolTarget: number;
    poolLowWatermark: number;
    maxFeePerTx: bigint;
    maxFeeRate: bigint;
    dailyTxLimit: number;
    /** Hex private key; injected only into worker processes (§7.6). */
    privateKey?: string;
  };
  tracker: {
    batchSize: number;
    leaseSecs: number;
    pollIntervalMs: number;
    concurrency: number;
  };
}

type Toml = Record<string, any>;

function cellDep(v: Toml | undefined, what: string): ccc.CellDep {
  if (!v) throw new Error(`config: missing ${what}`);
  return ccc.CellDep.from({
    outPoint: { txHash: v.tx_hash, index: v.index },
    depType: v.dep_type === "dep_group" ? "depGroup" : (v.dep_type ?? "code"),
  });
}

function scriptDep(v: Toml | undefined, what: string): ScriptDeployment {
  if (!v) throw new Error(`config: missing ${what}`);
  return {
    codeHash: ccc.hexFrom(v.code_hash),
    hashType: ccc.hashTypeFrom(v.hash_type),
    cellDep: cellDep(v.cell_dep, `${what}.cell_dep`),
  };
}

function lockDep(v: Toml | undefined, what: string): LockDeployment {
  return { ...scriptDep(v, what), configCellDep: cellDep(v?.config_cell_dep, `${what}.config_cell_dep`) };
}

const CKB = 100_000_000n;

export function configFromToml(t: Toml, env: NodeJS.ProcessEnv = process.env): Config {
  const g = t.general ?? {};
  const network = (g.network ?? "testnet") as Network;
  if (!NETWORKS.includes(network)) throw new Error(`config: unknown network ${network} (expected ${NETWORKS.join(", ")})`);
  const p = t.protocol ?? {};
  const bind: string = t.api?.bind ?? "0.0.0.0:8090";
  const [host, port] = bind.split(":");
  const btcRequired = t.btc?.required_confirmations ?? 1;
  const btcSource = (t.btc?.source ?? "esplora") as BtcSourceKind;
  if (!BTC_SOURCES.includes(btcSource)) throw new Error(`config: unknown btc.source ${btcSource} (expected ${BTC_SOURCES.join(", ")})`);
  if (btcSource !== "esplora" && t.btc?.base_url === undefined) throw new Error(`config: btc.source = "${btcSource}" needs btc.base_url`);
  if (btcRequired < 1) throw new Error("config: btc.required_confirmations must be >= 1");

  return {
    network,
    database: {
      url: env.DATABASE_URL ?? t.database?.url ?? "postgres://rgbpp:rgbpp@localhost:5432/rgbpp_gateway",
      maxConnections: t.database?.max_connections ?? 16,
      autoMigrate: t.database?.auto_migrate ?? true,
    },
    api: { bind: host ?? "0.0.0.0", port: Number(port ?? 8090), requestBodyLimit: t.api?.request_body_limit ?? 1_048_576 },
    indexer: {
      baseUrl: t.indexer?.base_url ?? "http://localhost:8080",
      maxIndexGap: t.indexer?.max_index_gap ?? 50,
      maxStatusAgeSecs: t.indexer?.max_status_age_secs ?? 120,
      timeoutMs: t.indexer?.timeout_ms ?? 20_000,
    },
    ckb: {
      rpcUrl: t.ckb?.rpc_url ?? "https://testnet.ckb.dev/rpc",
      indexerRpcUrl: t.ckb?.indexer_rpc_url,
      successConfirmations: t.ckb?.success_confirmations ?? 24,
      maxTxBytes: t.ckb?.max_tx_bytes ?? 500_000,
    },
    btc: {
      source: btcSource,
      baseUrl: t.btc?.base_url ?? DEFAULT_BTC_BASE_URL[network],
      timeoutMs: t.btc?.timeout_ms ?? 20_000,
      requiredConfirmations: btcRequired,
      successConfirmations: t.btc?.success_confirmations ?? 1,
      postCompletionWatch: t.btc?.post_completion_watch ?? 6,
      feeUtxoMinSats: t.btc?.fee_utxo_min_sats ?? 1000,
      feeUtxoConfirmedOnly: t.btc?.fee_utxo_confirmed_only ?? true,
      rgbppDustSats: t.btc?.rgbpp_dust_sats ?? 546,
      maxFeeRate: t.btc?.max_fee_rate ?? 1000,
    },
    spv: {
      serviceUrl: t.spv?.service_url ?? "http://localhost:8083",
      maxProofBytes: t.spv?.max_proof_bytes ?? 4096,
      timeoutMs: t.spv?.timeout_ms ?? 20_000,
    },
    protocol: {
      deploymentId: p.deployment_id ?? `rgbpp-${network}`,
      rgbppLock: lockDep(p.rgbpp_lock, "protocol.rgbpp_lock"),
      btcTimeLock: { ...lockDep(p.btc_time_lock, "protocol.btc_time_lock"), defaultAfter: p.btc_time_lock?.default_after ?? 6 },
      xudt: ((t.assets?.xudt ?? []) as Toml[]).map((x, i) => scriptDep(x, `assets.xudt[${i}]`)),
    },
    builder: {
      buildTtlSecs: t.builder?.build_ttl_secs ?? 1800,
      expiredWatchSecs: t.builder?.expired_watch_secs ?? 604_800,
      maxActiveBuildsPerAddress: t.builder?.max_active_builds_per_address ?? 5,
      maxActiveBuildsPerApp: t.builder?.max_active_builds_per_app ?? 500,
      minRgbppCellCapacity: BigInt(t.builder?.min_rgbpp_cell_capacity_ckb ?? 254) * CKB,
    },
    paymaster: {
      enabled: t.paymaster?.enabled ?? true,
      cellCapacity: BigInt(t.paymaster?.cell_capacity_ckb ?? 300) * CKB,
      poolTarget: t.paymaster?.pool_target ?? 50,
      poolLowWatermark: t.paymaster?.pool_low_watermark ?? 10,
      maxFeePerTx: BigInt(t.paymaster?.max_fee_per_tx_shannons ?? 100_000_000),
      maxFeeRate: BigInt(t.paymaster?.max_fee_rate ?? 10_000),
      dailyTxLimit: t.paymaster?.daily_tx_limit ?? 10_000,
      privateKey: env.PAYMASTER_PRIVATE_KEY,
    },
    tracker: {
      batchSize: t.tracker?.batch_size ?? 20,
      leaseSecs: t.tracker?.lease_secs ?? 120,
      pollIntervalMs: t.tracker?.poll_interval_ms ?? 2000,
      concurrency: t.tracker?.concurrency ?? 8,
    },
  };
}

export function loadConfig(path: string, env: NodeJS.ProcessEnv = process.env): Config {
  return configFromToml(parse(readFileSync(path, "utf8")) as Toml, env);
}

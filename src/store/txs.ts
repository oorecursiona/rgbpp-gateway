import type { TxRecord, TxState } from "../domain.js";
import type { Db, Queryable } from "./db.js";

const JSON_COLUMNS = new Set([
  "ckb_virtual_tx",
  "btc_template",
  "build_summary",
  "btc_observation",
  "ckb_observation",
  "indexer_observation",
  "settlement",
  "waiting_for",
  "action_required",
  "error",
]);

function rowToRecord(r: Record<string, any>): TxRecord {
  return {
    ...r,
    commitment: Buffer.from(r.commitment).toString("hex"),
    psbt_unsigned: Uint8Array.from(r.psbt_unsigned),
    btc_raw_tx: r.btc_raw_tx ? Uint8Array.from(r.btc_raw_tx) : null,
    sponsor_fee_cap: String(r.sponsor_fee_cap),
    capacity_delta: String(r.capacity_delta),
    btc_max_fee: String(r.btc_max_fee),
    parent_tx_ids: r.parent_tx_ids ?? [],
    expires_at: new Date(r.expires_at),
    watch_until: r.watch_until ? new Date(r.watch_until) : null,
    next_check_at: new Date(r.next_check_at),
    lease_until: r.lease_until ? new Date(r.lease_until) : null,
    created_at: new Date(r.created_at),
    updated_at: new Date(r.updated_at),
  } as TxRecord;
}

function encode(col: string, v: unknown): unknown {
  if (v === undefined) return null;
  if (JSON_COLUMNS.has(col)) return v === null ? null : JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
  if (v instanceof Uint8Array) return Buffer.from(v);
  return v;
}

export async function insertTx(q: Queryable, rec: Partial<TxRecord> & { commitment: string }): Promise<void> {
  const cols = Object.keys(rec).filter((k) => (rec as any)[k] !== undefined);
  const vals = cols.map((c) => (c === "commitment" ? Buffer.from(rec.commitment, "hex") : encode(c, (rec as any)[c])));
  await q.query(
    `INSERT INTO rgbpp_txs (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
    vals,
  );
}

export async function getTx(q: Queryable, id: string, appId?: string): Promise<TxRecord | undefined> {
  const r = appId
    ? await q.query("SELECT * FROM rgbpp_txs WHERE id = $1 AND app_id = $2", [id, appId])
    : await q.query("SELECT * FROM rgbpp_txs WHERE id = $1", [id]);
  return r.rows[0] ? rowToRecord(r.rows[0]) : undefined;
}

export async function getTxForUpdate(q: Queryable, id: string): Promise<TxRecord | undefined> {
  const r = await q.query("SELECT * FROM rgbpp_txs WHERE id = $1 FOR UPDATE", [id]);
  return r.rows[0] ? rowToRecord(r.rows[0]) : undefined;
}

export async function getByBtcTxid(q: Queryable, network: string, txid: string, appId?: string): Promise<TxRecord | undefined> {
  const r = appId
    ? await q.query("SELECT * FROM rgbpp_txs WHERE network = $1 AND btc_txid = $2 AND app_id = $3 ORDER BY created_at DESC LIMIT 1", [network, txid, appId])
    : await q.query("SELECT * FROM rgbpp_txs WHERE network = $1 AND btc_txid = $2 ORDER BY created_at DESC LIMIT 1", [network, txid]);
  return r.rows[0] ? rowToRecord(r.rows[0]) : undefined;
}

export async function getByCommitment(q: Queryable, network: string, commitment: string): Promise<TxRecord | undefined> {
  const r = await q.query(
    `SELECT * FROM rgbpp_txs WHERE network = $1 AND commitment = $2
      ORDER BY (state IN ('cancelled', 'expired', 'conflicted', 'failed')), created_at DESC LIMIT 1`,
    [network, Buffer.from(commitment, "hex")],
  );
  return r.rows[0] ? rowToRecord(r.rows[0]) : undefined;
}

export async function listTxs(
  q: Queryable,
  appId: string,
  f: { btcAddress?: string; states?: string[]; kind?: string; limit: number; cursor?: { at: string; id: string } },
): Promise<TxRecord[]> {
  const where = ["app_id = $1"];
  const params: unknown[] = [appId];
  if (f.btcAddress) {
    params.push(f.btcAddress);
    where.push(`sender_btc_address = $${params.length}`);
  }
  if (f.states?.length) {
    params.push(f.states);
    where.push(`state = ANY($${params.length})`);
  }
  if (f.kind) {
    params.push(f.kind);
    where.push(`kind = $${params.length}`);
  }
  if (f.cursor) {
    params.push(f.cursor.at, f.cursor.id);
    where.push(`(created_at, id) < ($${params.length - 1}::timestamptz, $${params.length})`);
  }
  params.push(f.limit);
  const r = await q.query(
    `SELECT * FROM rgbpp_txs WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
    params,
  );
  return r.rows.map(rowToRecord);
}

/**
 * Compare-and-set on `version` (§6.2 write-back). Returns false when another worker
 * advanced the row first; the caller then discards its result.
 */
export async function casUpdate(
  q: Queryable,
  id: string,
  version: number,
  patch: Partial<Record<keyof TxRecord, unknown>>,
): Promise<boolean> {
  const cols = Object.keys(patch).filter((k) => (patch as any)[k] !== undefined);
  const sets = cols.map((c, i) => `${c} = $${i + 3}`);
  const r = await q.query(
    `UPDATE rgbpp_txs SET ${[...sets, "version = version + 1", "updated_at = now()"].join(", ")}
      WHERE id = $1 AND version = $2`,
    [id, version, ...cols.map((c) => encode(c, (patch as any)[c]))],
  );
  return r.rowCount === 1;
}

export async function appendEvent(
  q: Queryable,
  txId: string,
  from: TxState | null,
  to: TxState,
  detail: Record<string, unknown> = {},
): Promise<number> {
  const r = await q.query<{ seq: number }>(
    `INSERT INTO tx_events (tx_id, seq, from_state, to_state, detail)
     VALUES ($1, COALESCE((SELECT max(seq) FROM tx_events WHERE tx_id = $1), 0) + 1, $2, $3, $4)
     RETURNING seq`,
    [txId, from, to, JSON.stringify(detail)],
  );
  return r.rows[0]!.seq;
}

export async function listEvents(q: Queryable, txId: string) {
  const r = await q.query("SELECT seq, from_state, to_state, detail, at FROM tx_events WHERE tx_id = $1 ORDER BY seq", [txId]);
  return r.rows.map((e) => ({ seq: e.seq, from: e.from_state, to: e.to_state, at: new Date(e.at).toISOString(), detail: e.detail }));
}

/**
 * Claim due rows (§6.2 step 1). Backoff is written at claim time, so a worker dying
 * mid-step leaves no hot row behind.
 */
export async function claimDue(
  db: Db,
  states: TxState[],
  batch: number,
  leaseSecs: number,
): Promise<{ id: string; state: TxState; version: number; check_failures: number }[]> {
  const r = await db.query<{ id: string; state: TxState; version: number; check_failures: number }>(
    `UPDATE rgbpp_txs
        SET lease_until = now() + make_interval(secs => $3),
            next_check_at = now() + make_interval(secs => LEAST(3600, 5 * power(2, LEAST(check_failures, 10)))),
            check_failures = check_failures + 1
      WHERE id IN (SELECT id FROM rgbpp_txs
                    WHERE state = ANY($1) AND next_check_at <= now()
                      AND (lease_until IS NULL OR lease_until < now())
                    ORDER BY next_check_at
                    FOR UPDATE SKIP LOCKED
                    LIMIT $2)
      RETURNING id, state, version, check_failures`,
    [states, batch, leaseSecs],
  );
  return r.rows;
}

// ---------------------------------------------------------------------------
// Reservations (§5.9)
// ---------------------------------------------------------------------------

export interface ReservationRow {
  chain: "btc" | "ckb";
  outpoint: string;
  role: "seal" | "fee_utxo" | "rgbpp_cell" | "paymaster_cell";
}

export async function activeReservations(
  q: Queryable,
  appId: string,
  network: string,
  chain: "btc" | "ckb",
  outpoints: string[],
): Promise<Set<string>> {
  if (outpoints.length === 0) return new Set();
  const r = await q.query<{ outpoint: string }>(
    "SELECT outpoint FROM reservations WHERE active AND app_id = $1 AND network = $2 AND chain = $3 AND outpoint = ANY($4)",
    [appId, network, chain, outpoints],
  );
  return new Set(r.rows.map((x) => x.outpoint));
}

/** Insert in a stable order so concurrent builds lock in the same sequence (§10). */
export async function insertReservations(
  q: Queryable,
  appId: string,
  network: string,
  txId: string,
  rows: ReservationRow[],
  expiresAt: Date | null,
): Promise<void> {
  const sorted = [...rows].sort((a, b) => `${a.chain}${a.outpoint}`.localeCompare(`${b.chain}${b.outpoint}`));
  for (const r of sorted) {
    await q.query(
      `INSERT INTO reservations (network, chain, outpoint, role, app_id, tx_id, active, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, true, $7)`,
      [network, r.chain, r.outpoint, r.role, appId, txId, expiresAt],
    );
  }
}

export async function releaseReservations(q: Queryable, txId: string, roles?: ReservationRow["role"][]): Promise<void> {
  if (roles) {
    await q.query("UPDATE reservations SET active = false, released_at = now() WHERE tx_id = $1 AND active AND role = ANY($2)", [txId, roles]);
  } else {
    await q.query("UPDATE reservations SET active = false, released_at = now() WHERE tx_id = $1 AND active", [txId]);
  }
}

/** Once broadcast, the reservation outlives `expires_at` (§5.9). */
export async function pinReservations(q: Queryable, txId: string): Promise<void> {
  await q.query("UPDATE reservations SET expires_at = NULL WHERE tx_id = $1 AND active", [txId]);
}

export async function countActiveBuilds(q: Queryable, appId: string, network: string, address?: string): Promise<number> {
  const r = address
    ? await q.query<{ n: string }>("SELECT count(*) AS n FROM rgbpp_txs WHERE app_id = $1 AND network = $2 AND state = 'built' AND sender_btc_address = $3", [appId, network, address])
    : await q.query<{ n: string }>("SELECT count(*) AS n FROM rgbpp_txs WHERE app_id = $1 AND network = $2 AND state = 'built'", [appId, network]);
  return Number(r.rows[0]!.n);
}

// ---------------------------------------------------------------------------
// Local overlay (§5.3) and in-flight bindings (§5.6 check 2)
// ---------------------------------------------------------------------------

export interface OverlayCell {
  tx_id: string;
  ckb_tx_hash: string;
  btc_txid: string;
  idx: number;
  btc_vout: number;
  type_hash: string | null;
  amount: string | null;
  capacity: string;
  data: string;
  type_script: unknown;
}

/** Outputs of our own committed-but-not-yet-indexed txs, bound to `address`. */
export async function overlayCells(q: Queryable, network: string, address: string): Promise<OverlayCell[]> {
  const r = await q.query<OverlayCell>(
    `SELECT t.id AS tx_id, t.ckb_tx_hash, t.btc_txid, o.idx, o.btc_vout, o.type_hash, o.amount::text, o.capacity::text, o.data, o.type_script
       FROM rgbpp_tx_outputs o JOIN rgbpp_txs t ON t.id = o.tx_id
      WHERE t.network = $1 AND t.state = 'ckb_committed' AND o.btc_address = $2 AND o.lock_kind = 'rgbpp'
        AND t.ckb_tx_hash IS NOT NULL AND t.btc_txid IS NOT NULL`,
    [network, address],
  );
  return r.rows;
}

/**
 * Is `txid:vout` a binding output of any transaction this gateway handles? Returns
 * the record's view of that vout, or undefined when the txid is not ours.
 */
export async function gatewayVoutRole(
  q: Queryable,
  network: string,
  txid: string,
  vout: number,
): Promise<"binding" | "change" | "other" | undefined> {
  const r = await q.query<{ btc_template: any; state: string }>(
    "SELECT btc_template, state FROM rgbpp_txs WHERE network = $1 AND btc_txid = $2 AND state NOT IN ('failed')",
    [network, txid],
  );
  if (r.rows.length === 0) return undefined;
  const t = typeof r.rows[0]!.btc_template === "string" ? JSON.parse(r.rows[0]!.btc_template) : r.rows[0]!.btc_template;
  const role = t.outputs?.[vout]?.role;
  if (role === "binding") return "binding";
  if (role === "change") return "change";
  return "other";
}

/** A BTC outpoint promised as a seal by one of our in-flight txs whose BTC tx may not exist yet. */
export async function isInFlightSeal(q: Queryable, network: string, outpoint: string): Promise<boolean> {
  const r = await q.query("SELECT 1 FROM reservations WHERE network = $1 AND chain = 'btc' AND outpoint = $2 AND active AND role = 'seal' LIMIT 1", [network, outpoint]);
  return r.rows.length > 0;
}

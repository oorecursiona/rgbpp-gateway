import { createHash } from "node:crypto";
import { ulid } from "ulid";
import { btcNetwork, parseTxHex, type bitcoin } from "../btc/bitcoin.js";
import { txFromSignedPsbt, validateBtcTx } from "../btc/template.js";
import type { Deps } from "../builder/checks.js";
import { UdtTransferBuilder, type AppPolicy, type BuildPlan, type UdtTransferRequest } from "../builder/udt-transfer.js";
import { type TxRecord, type TxState } from "../domain.js";
import { err, GatewayError } from "../errors.js";
import { parseBtcOutPoint, rgbppLockScript } from "../protocol/locks.js";
import { listAttempts } from "../store/attempts.js";
import { isUniqueViolation, type Queryable } from "../store/db.js";
import {
  appendEvent,
  casUpdate,
  countActiveBuilds,
  getTx,
  getTxForUpdate,
  insertReservations,
  insertTx,
  pinReservations,
  releaseReservations,
} from "../store/txs.js";
import { bytesToHex } from "../util/bytes.js";
import { txView, type TxView } from "./views.js";

export type CreateRequest = UdtTransferRequest | { kind: string; [k: string]: unknown };

export type SubmitRequest = { signed_psbt: string } | { btc_tx_hex: string } | { btc_txid: string };

function digest(v: unknown): Buffer {
  return createHash("sha256").update(JSON.stringify(v)).digest();
}

export class TransactionService {
  private readonly udt: UdtTransferBuilder;

  constructor(private readonly deps: Deps) {
    this.udt = new UdtTransferBuilder(deps);
  }

  // ---------------------------------------------------------------------------
  // POST /v1/transactions
  // ---------------------------------------------------------------------------

  async create(app: AppPolicy, idempotencyKey: string, req: CreateRequest): Promise<{ status: number; body: unknown }> {
    const route = "create";
    const replay = await this.idempotent(app.id, route, idempotencyKey, req);
    if (replay) return { status: 201, body: await this.buildResponse(replay) };

    if (req.kind !== "udt_transfer") {
      throw err("bad_request", `kind ${req.kind} is not supported yet`, { supported: ["udt_transfer"] });
    }
    const { config } = this.deps;
    const sender = (req as UdtTransferRequest).from?.btc_address;
    if ((await countActiveBuilds(this.deps.db, app.id, config.network, sender)) >= config.builder.maxActiveBuildsPerAddress) {
      throw err("policy_denied", "too many unsigned builds for this address; sign, submit or cancel some first");
    }
    if ((await countActiveBuilds(this.deps.db, app.id, config.network)) >= config.builder.maxActiveBuildsPerApp) {
      throw err("policy_denied", "too many unsigned builds for this application");
    }

    // All upstream reads happen here, outside any database transaction (§10).
    const plan = await this.udt.build(app, req as UdtTransferRequest);
    const id = ulid();
    try {
      await this.persist(app, id, plan, idempotencyKey, digest(req));
    } catch (e) {
      if (isUniqueViolation(e, "reservations_active") || isUniqueViolation(e, "rgbpp_txs_commitment_live")) {
        throw err("conflict", "an input was reserved by another build while this one was assembled; retry");
      }
      if (isUniqueViolation(e, "idempotency_keys_pkey")) {
        const again = await this.idempotent(app.id, route, idempotencyKey, req);
        if (again) return { status: 201, body: await this.buildResponse(again) };
      }
      throw e;
    }
    return { status: 201, body: await this.buildResponse(id) };
  }

  /** Records, reservations, budget and idempotency key commit together — or not at all. */
  private async persist(app: AppPolicy, id: string, plan: BuildPlan, idemKey: string, reqDigest: Buffer): Promise<void> {
    const { config } = this.deps;
    const expiresAt = new Date(Date.now() + config.builder.buildTtlSecs * 1000);
    await this.deps.db.tx(async (q) => {
      // Serialise budget decisions per app (§7.5): "settled + reserved" is checked atomically.
      await q.query("SELECT id FROM apps WHERE id = $1 FOR UPDATE", [app.id]);
      const used = await q.query<{ n: string }>(
        "SELECT count(*) AS n FROM paymaster_ledger WHERE app_id = $1 AND period = current_date AND (reserved OR settled_fee IS NOT NULL)",
        [app.id],
      );
      if (Number(used.rows[0]!.n) >= app.daily_tx_limit) {
        throw new GatewayError("sponsor_unavailable", "daily sponsorship quota used up", { daily_tx_limit: app.daily_tx_limit }, 3600);
      }
      const pool = await q.query<{ n: string }>(
        "SELECT count(*) AS n FROM paymaster_cells WHERE network = $1 AND state IN ('free', 'leased', 'pending')",
        [config.network],
      );
      if (Number(pool.rows[0]!.n) === 0) {
        throw new GatewayError("sponsor_unavailable", "the paymaster pool is empty", undefined, 300);
      }

      await insertTx(q, {
        id,
        app_id: app.id,
        network: config.network,
        kind: plan.kind,
        state: "built",
        sender_btc_address: plan.senderAddress,
        commitment: plan.commitment,
        deployment_id: config.protocol.deploymentId,
        ckb_virtual_tx: plan.virtualTx,
        psbt_unsigned: Uint8Array.from(Buffer.from(plan.psbt.toBuffer())),
        btc_template: plan.template,
        build_summary: plan.summary,
        required_confirmations: plan.requiredConfirmations,
        btc_success_confirmations: Math.max(config.btc.successConfirmations, plan.requiredConfirmations),
        ckb_success_confirmations: config.ckb.successConfirmations,
        sponsor_fee_cap: plan.feeCap.toString(),
        btc_max_fee: plan.btcMaxFee.toString(),
        parent_tx_ids: plan.parentTxIds,
        waiting_for: { what: "user_signature" },
        expires_at: expiresAt,
        next_check_at: new Date(Date.now() + 60_000),
      });
      for (const [i, inp] of plan.inputs.entries()) {
        await q.query(
          `INSERT INTO rgbpp_tx_inputs (tx_id, idx, ckb_out_point, btc_outpoint, type_hash, amount, capacity, carried)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [id, i, inp.ckbOutPoint, inp.btcOutPoint, inp.typeHash, inp.amount, inp.capacity, inp.carried],
        );
      }
      for (const o of plan.outputs) {
        await q.query(
          `INSERT INTO rgbpp_tx_outputs (tx_id, idx, btc_vout, btc_address, lock_kind, type_hash, type_script, amount, capacity, data, carried, change)
           VALUES ($1, $2, $3, $4, 'rgbpp', $5, $6, $7, $8, $9, $10, $11)`,
          [id, o.idx, o.btcVout, o.btcAddress, o.typeHash, JSON.stringify(o.typeScript), o.amount, o.capacity, o.data, o.carried, o.change],
        );
      }
      await insertReservations(
        q,
        app.id,
        config.network,
        id,
        [
          ...plan.seals.map((s) => ({ chain: "btc" as const, outpoint: s, role: "seal" as const })),
          ...plan.feeUtxos.map((s) => ({ chain: "btc" as const, outpoint: s, role: "fee_utxo" as const })),
          ...plan.inputs.map((c) => ({ chain: "ckb" as const, outpoint: c.ckbOutPoint, role: "rgbpp_cell" as const })),
        ],
        expiresAt,
      );
      await q.query(
        `INSERT INTO paymaster_ledger (app_id, tx_id, policy_version, period, fee_cap, reserved, capacity_delta)
         VALUES ($1, $2, $3, current_date, $4, true, 0)`,
        [app.id, id, app.policy_version, plan.feeCap.toString()],
      );
      await q.query(
        "INSERT INTO idempotency_keys (app_id, route, key, request_sha256, tx_id, status_code) VALUES ($1, $2, $3, $4, $5, 201)",
        [app.id, "create", idemKey, reqDigest, id],
      );
      await appendEvent(q, id, null, "built", {});
    });
  }

  private async idempotent(appId: string, route: string, key: string, req: unknown): Promise<string | undefined> {
    const r = await this.deps.db.query<{ request_sha256: Buffer; tx_id: string }>(
      "SELECT request_sha256, tx_id FROM idempotency_keys WHERE app_id = $1 AND route = $2 AND key = $3",
      [appId, route, key],
    );
    const hit = r.rows[0];
    if (!hit) return undefined;
    if (!Buffer.from(hit.request_sha256).equals(digest(req))) {
      throw err("conflict", "Idempotency-Key was already used with a different request");
    }
    return hit.tx_id;
  }

  private async buildResponse(id: string) {
    const rec = (await getTx(this.deps.db, id))!;
    const s = rec.build_summary;
    return {
      ...(await this.view(rec)),
      psbt: { hex: bytesToHex(rec.psbt_unsigned), base64: s.psbt_base64, inputs_to_sign: s.inputs_to_sign },
      summary: { rgbpp_inputs: s.rgbpp_inputs, rgbpp_outputs: s.rgbpp_outputs, btc: s.btc, capacity: s.capacity },
      commitment: rec.commitment,
      ckb_virtual_tx: rec.ckb_virtual_tx,
    };
  }

  // ---------------------------------------------------------------------------
  // POST /v1/transactions/{id}/submit
  // ---------------------------------------------------------------------------

  async submit(app: AppPolicy, id: string, idemKey: string, body: SubmitRequest): Promise<{ status: number; body: TxView }> {
    const { config } = this.deps;
    const rec = await getTx(this.deps.db, id, app.id);
    if (!rec) throw err("not_found", "transaction not found");

    let tx: bitcoin.Transaction;
    let alreadyBroadcast = false;
    if ("signed_psbt" in body) tx = txFromSignedPsbt(body.signed_psbt, btcNetwork(config.network));
    else if ("btc_tx_hex" in body) tx = parseTxHex(body.btc_tx_hex);
    else {
      const hex = await this.deps.btc.getTxHex(body.btc_txid);
      if (!hex) throw err("not_found", "the BTC data source does not know this transaction yet; retry shortly");
      tx = parseTxHex(hex);
      if (tx.getId() !== body.btc_txid) throw err("mismatch", "data source returned a different transaction");
      alreadyBroadcast = true;
    }
    const txid = tx.getId();

    if (rec.state !== "built") {
      if (rec.btc_txid === txid) return { status: 202, body: await this.view(rec) };
      throw err("conflict", `transaction is ${rec.state}; a different BTC transaction was already accepted`, { id: rec.id, btc_txid: rec.btc_txid });
    }

    await validateBtcTx(tx, rec.btc_template, { mode: "strict" });
    await this.recheckBindings(rec, txid);

    // Raw tx is committed before any broadcast (§5.7).
    const accepted = await this.deps.db.tx(async (q) => {
      const cur = await getTxForUpdate(q, id);
      if (!cur) throw err("not_found", "transaction not found");
      if (cur.state !== "built") {
        if (cur.btc_txid === txid) return false;
        throw err("conflict", `transaction is ${cur.state}`);
      }
      const ok = await casUpdate(q, id, cur.version, {
        state: "submitted",
        btc_txid: txid,
        btc_raw_tx: tx.toBuffer(),
        waiting_for: { what: "broadcast" },
        next_check_at: new Date(),
        check_failures: 0,
      });
      if (!ok) throw err("conflict", "transaction changed concurrently; retry");
      await pinReservations(q, id);
      await appendEvent(q, id, "built", "submitted", { btc_txid: txid, via: "submit" });
      await q.query(
        `INSERT INTO idempotency_keys (app_id, route, key, request_sha256, tx_id, status_code)
         VALUES ($1, 'submit', $2, $3, $4, 202) ON CONFLICT DO NOTHING`,
        [app.id, idemKey, digest({ id, txid }), id],
      );
      return true;
    });

    if (accepted && !alreadyBroadcast) {
      // A failure here is recoverable: the tracker rebroadcasts the same bytes.
      await this.deps.btc.broadcast(bytesToHex(tx.toBuffer())).catch(() => undefined);
    }
    const after = (await getTx(this.deps.db, id))!;
    return { status: 202, body: await this.view(after) };
  }

  /**
   * Re-check the binding closure and the seals right before accepting (§5.6). The
   * window between this and confirmation is the chain's to judge.
   */
  private async recheckBindings(rec: TxRecord, txid: string): Promise<void> {
    const { config } = this.deps;
    const inputs = await this.deps.db.query<{ ckb_out_point: string; btc_outpoint: string }>(
      "SELECT ckb_out_point, btc_outpoint FROM rgbpp_tx_inputs WHERE tx_id = $1",
      [rec.id],
    );
    const bySeal = new Map<string, Set<string>>();
    for (const r of inputs.rows) {
      if (!bySeal.has(r.btc_outpoint)) bySeal.set(r.btc_outpoint, new Set());
      bySeal.get(r.btc_outpoint)!.add(r.ckb_out_point);
    }
    for (const [seal, cells] of bySeal) {
      const op = parseBtcOutPoint(seal);
      const tip = await this.deps.ckb.findAllCellsByLock(rgbppLockScript(config.protocol, op));
      const tipKeys = new Set(tip.map((c) => `${c.outPoint.txHash}:${Number(c.outPoint.index)}`));
      for (const k of tipKeys) {
        if (!cells.has(k)) throw err("conflict", "a new cell was bound to a sealed UTXO since assembly; rebuild", { utxo: seal });
      }
      for (const k of cells) {
        if (!tipKeys.has(k)) throw err("conflict", "an input cell is no longer live; rebuild", { cell: k });
      }
      const spend = await this.deps.btc.outspend(op.txid, op.vout);
      if (spend.status === "spent" && spend.txid !== txid) {
        throw err("conflict", "a sealed UTXO was spent by another transaction", { utxo: seal, spender: spend.txid });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // POST /v1/transactions/{id}/cancel
  // ---------------------------------------------------------------------------

  async cancel(app: AppPolicy, id: string): Promise<TxView> {
    const { config } = this.deps;
    await this.deps.db.tx(async (q) => {
      const cur = await getTxForUpdate(q, id);
      if (!cur || cur.app_id !== app.id) throw err("not_found", "transaction not found");
      if (cur.state !== "built") throw err("conflict", `only built transactions can be cancelled; this one is ${cur.state}`);
      await casUpdate(q, id, cur.version, {
        state: "cancelled",
        waiting_for: null,
        watch_until: new Date(Date.now() + config.builder.expiredWatchSecs * 1000),
        next_check_at: new Date(Date.now() + 10 * 60_000),
      });
      await releaseReservations(q, id);
      await q.query("UPDATE paymaster_ledger SET reserved = false WHERE tx_id = $1", [id]);
      await appendEvent(q, id, "built", "cancelled", { via: "cancel" });
    });
    return this.view((await getTx(this.deps.db, id))!);
  }

  async view(rec: TxRecord): Promise<TxView> {
    return txView(rec, await listAttempts(this.deps.db, rec.id), this.deps.btc.name);
  }
}

export async function transition(
  q: Queryable,
  rec: TxRecord,
  to: TxState,
  patch: Partial<Record<keyof TxRecord, unknown>>,
  detail: Record<string, unknown> = {},
): Promise<boolean> {
  const ok = await casUpdate(q, rec.id, rec.version, { ...patch, state: to, check_failures: 0, lease_until: null });
  if (ok && to !== rec.state) await appendEvent(q, rec.id, rec.state, to, detail);
  return ok;
}

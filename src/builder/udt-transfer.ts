import { ccc } from "@ckb-ccc/shell";
import {
  addressToScript,
  assertSupportedSender,
  bitcoin,
  btcNetwork,
  dustLimit,
  estimateVsize,
  tapInternalKeyFor,
  type AddressType,
} from "../btc/bitcoin.js";
import type { BtcTemplate } from "../btc/template.js";
import { txToJson, type JsonRpcTransaction } from "../ckb/json.js";
import type { BuildSummary, SummaryInput, SummaryOutput } from "../domain.js";
import { err, GatewayError, UpstreamError } from "../errors.js";
import type { CellDto } from "../ports/index.js";
import { computeCommitment, MAX_COMMITTED, opReturnScript } from "../protocol/commitment.js";
import { findXudt } from "../protocol/deployment.js";
import { formatBtcOutPoint, parseBtcOutPoint, PLACEHOLDER_TXID, rgbppLockScript, type BtcOutPoint } from "../protocol/locks.js";
import { activeReservations, overlayCells } from "../store/txs.js";
import { bytesToHex, hexToBytes, readU128le, u128le } from "../util/bytes.js";
import { rgbppCellMinCapacity } from "./capacity.js";
import { checkFeeUtxo, indexerGate, type Deps } from "./checks.js";

export interface UdtTransferRequest {
  kind: "udt_transfer";
  from: { btc_address: string; btc_pubkey?: string };
  asset: { type_hash?: string; type_script?: { code_hash: string; hash_type: string; args: string } };
  to: { btc_address: string; amount: string }[];
  btc?: { fee_rate?: number; max_fee?: string; funding_outpoints?: string[]; change_address?: string };
  required_confirmations?: number;
}

export interface AppPolicy {
  id: string;
  policy_version: number;
  sponsor_enabled: boolean;
  max_fee_per_tx: bigint;
  daily_tx_limit: number;
  min_required_confirmations: number;
}

/** Everything a successful assembly produces; persisted atomically by the service. */
export interface BuildPlan {
  kind: "udt_transfer";
  senderAddress: string;
  commitment: string;
  virtualTx: JsonRpcTransaction;
  psbt: bitcoin.Psbt;
  template: BtcTemplate;
  summary: BuildSummary;
  inputs: { ckbOutPoint: string; btcOutPoint: string; typeHash: string | null; amount: string | null; capacity: string; carried: boolean }[];
  outputs: {
    idx: number;
    btcVout: number | null;
    btcAddress: string | null;
    typeHash: string | null;
    typeScript: unknown;
    amount: string | null;
    capacity: string;
    data: string;
    carried: boolean;
    change: boolean;
  }[];
  seals: string[];
  feeUtxos: string[];
  parentTxIds: string[];
  requiredConfirmations: number;
  feeCap: bigint;
  btcMaxFee: bigint;
}

interface Cell {
  outPoint: ccc.OutPoint;
  output: ccc.CellOutput;
  data: ccc.Hex;
  typeHash: string | null;
  amount: bigint | null;
}

interface Group {
  seal: BtcOutPoint;
  key: string;
  /** Cells known to be bound to `seal`; replaced by the tip view once verified. */
  cells: Cell[];
  verified: boolean;
  unusable?: "inconclusive" | "unsupported" | "unavailable";
  reason?: string;
  sealValue?: bigint;
  parents: Set<string>;
}

const SEQUENCE_RBF = 0xfffffffd;

function parseAmount(s: string, what: string): bigint {
  if (!/^\d+$/.test(s)) throw err("bad_request", `${what} must be a decimal string`);
  const v = BigInt(s);
  if (v <= 0n || v >= 1n << 128n) throw err("bad_request", `${what} out of range`);
  return v;
}

function cellFromDto(c: CellDto): Cell | undefined {
  if (!c.type_script) return undefined;
  const type = ccc.Script.from({ codeHash: c.type_script.code_hash, hashType: c.type_script.hash_type as ccc.HashType, args: c.type_script.args });
  return {
    outPoint: ccc.OutPoint.from({ txHash: c.ckb_out_point.tx_hash, index: c.ckb_out_point.index }),
    // Lock is rebuilt from the seal; capacity/data are re-read from the tip later.
    output: ccc.CellOutput.from({ capacity: BigInt(c.capacity), lock: { codeHash: "0x", hashType: "type", args: "0x" }, type }),
    data: ccc.hexFrom(c.data),
    typeHash: c.type_hash,
    amount: c.amount == null ? null : BigInt(c.amount),
  };
}

const opKey = (o: ccc.OutPointLike) => {
  const p = ccc.OutPoint.from(o);
  return `${p.txHash}:${Number(p.index)}`;
};

export class UdtTransferBuilder {
  constructor(private readonly deps: Deps) {}

  async build(app: AppPolicy, req: UdtTransferRequest): Promise<BuildPlan> {
    const { config } = this.deps;
    const network = config.network;
    const deployment = config.protocol;

    // ---- request semantics -------------------------------------------------
    const from = req.from.btc_address;
    const senderScript = addressToScript(from, network);
    const senderType = assertSupportedSender(senderScript, from);
    const tapKey = senderType === "p2tr" ? tapInternalKeyFor(from, req.from.btc_pubkey, network) : undefined;
    const changeAddress = req.btc?.change_address ?? from;
    const changeScript = addressToScript(changeAddress, network);
    if (req.to.length === 0) throw err("bad_request", "to must not be empty");
    if (req.to.length > MAX_COMMITTED - 1) throw err("bad_request", "too many recipients");
    const recipients = req.to.map((t, i) => ({
      address: t.btc_address,
      script: addressToScript(t.btc_address, network),
      amount: parseAmount(t.amount, `to[${i}].amount`),
    }));
    const total = recipients.reduce((s, r) => s + r.amount, 0n);

    const minConf = Math.max(config.btc.requiredConfirmations, app.min_required_confirmations);
    const requiredConfirmations = req.required_confirmations ?? minConf;
    if (requiredConfirmations < minConf) {
      throw err("bad_request", `required_confirmations must be at least ${minConf}`);
    }

    // ---- sponsorship gate (before any user-visible work, §7.5) -------------
    const feeCap = app.max_fee_per_tx < config.paymaster.maxFeePerTx ? app.max_fee_per_tx : config.paymaster.maxFeePerTx;
    if (!config.paymaster.enabled || !app.sponsor_enabled) {
      throw err("sponsor_unavailable", "CKB fee sponsorship is not available for this application");
    }

    // ---- indexer must be caught up (§2.3 #2) -------------------------------
    await indexerGate(this.deps);

    // ---- asset ------------------------------------------------------------
    let typeScript: ccc.Script | undefined;
    let typeHash: string;
    if (req.asset.type_script) {
      const ts = req.asset.type_script;
      typeScript = ccc.Script.from({ codeHash: ts.code_hash, hashType: ts.hash_type as ccc.HashType, args: ts.args });
      typeHash = typeScript.hash();
      if (req.asset.type_hash && req.asset.type_hash.toLowerCase() !== typeHash) {
        throw err("bad_request", "asset.type_hash does not match asset.type_script");
      }
    } else if (req.asset.type_hash && /^0x[0-9a-fA-F]{64}$/.test(req.asset.type_hash)) {
      typeHash = req.asset.type_hash.toLowerCase();
    } else {
      throw err("bad_request", "asset needs type_hash or type_script");
    }

    // ---- candidates (§5.3) -------------------------------------------------
    const assets = await this.deps.indexer.assetsByBtcAddress(from, { reconcile: true });
    const groups = new Map<string, Group>();
    const addCell = (seal: BtcOutPoint, cell: Cell, parent?: string) => {
      const key = formatBtcOutPoint(seal);
      let g = groups.get(key);
      if (!g) {
        g = { seal, key, cells: [], verified: false, parents: new Set() };
        groups.set(key, g);
      }
      if (!g.cells.some((c) => c.outPoint.eq(cell.outPoint))) g.cells.push(cell);
      if (parent) g.parents.add(parent);
    };
    for (const c of assets.cells) {
      if (c.lock_kind !== "rgbpp" || !c.btc_out_point) continue;
      // pending_ckb: the seal is already spent on Bitcoin.
      if (c.status !== "live") continue;
      const cell = cellFromDto(c);
      if (cell) addCell(c.btc_out_point, cell);
      else addCell(c.btc_out_point, { outPoint: ccc.OutPoint.from({ txHash: c.ckb_out_point.tx_hash, index: c.ckb_out_point.index }), output: ccc.CellOutput.from({ capacity: BigInt(c.capacity), lock: { codeHash: "0x", hashType: "type", args: "0x" } }), data: ccc.hexFrom(c.data), typeHash: null, amount: null });
    }
    for (const o of await overlayCells(this.deps.db, network, from)) {
      const ts = o.type_script as { codeHash: string; hashType: ccc.HashType; args: string } | null;
      addCell(
        { txid: o.btc_txid, vout: o.btc_vout },
        {
          outPoint: ccc.OutPoint.from({ txHash: o.ckb_tx_hash, index: o.idx }),
          output: ccc.CellOutput.from({ capacity: BigInt(o.capacity), lock: { codeHash: "0x", hashType: "type", args: "0x" }, type: ts ?? undefined }),
          data: ccc.hexFrom(o.data),
          typeHash: o.type_hash,
          amount: o.amount == null ? null : BigInt(o.amount),
        },
        o.tx_id,
      );
    }

    // Exclude anything already reserved by another build of this application.
    const reservedSeals = await activeReservations(this.deps.db, app.id, network, "btc", [...groups.keys()]);
    const reservedCells = await activeReservations(
      this.deps.db,
      app.id,
      network,
      "ckb",
      [...groups.values()].flatMap((g) => g.cells.map((c) => opKey(c.outPoint))),
    );
    let reservedAny = false;
    for (const [k, g] of groups) {
      if (reservedSeals.has(k) || g.cells.some((c) => reservedCells.has(opKey(c.outPoint)))) {
        if (g.cells.some((c) => c.typeHash === typeHash)) reservedAny = true;
        groups.delete(k);
      }
    }

    // ---- selection with verification (§5.3, §5.5) --------------------------
    const minCapFor = (type: ccc.ScriptLike | undefined) => rgbppCellMinCapacity(type, 16, config.builder.minRgbppCellCapacity);
    const selected = await this.select(groups, {
      typeHash,
      total,
      recipients: recipients.length,
      senderScript,
      minCapFor,
      getTypeScript: () => typeScript,
      setTypeScript: (s) => {
        typeScript = s;
      },
    });
    if ("error" in selected) {
      if (selected.error === "insufficient_asset" && reservedAny) {
        throw err("conflict", "the available cells are reserved by other pending builds", { available: selected.available });
      }
      throw selected.err;
    }
    if (!typeScript) throw err("unsupported_asset", "asset type script could not be resolved");
    if (!findXudt(deployment, typeScript)) throw err("unsupported_asset", "asset is not a configured xUDT");
    const minCap = minCapFor(typeScript);

    // ---- CKB virtual tx (§5.4) -------------------------------------------------
    const inputs: Cell[] = selected.groups.flatMap((g) => g.cells);
    const targetIn = inputs.filter((c) => c.typeHash === typeHash);
    const carriedIn = inputs.filter((c) => c.typeHash !== typeHash);
    const sumIn = targetIn.reduce((s, c) => s + (c.amount ?? 0n), 0n);
    const capIn = inputs.reduce((s, c) => s + c.output.capacity, 0n);
    const changeAmount = sumIn - total;
    const changeVout = recipients.length + 1;

    const outs: { output: ccc.CellOutput; data: ccc.Hex; vout: number; address: string; amount: bigint | null; typeHash: string | null; change: boolean; carried: boolean; absorbed?: bigint }[] = [];
    recipients.forEach((r, i) => {
      outs.push({
        output: ccc.CellOutput.from({ capacity: minCap, lock: rgbppLockScript(deployment, { txid: PLACEHOLDER_TXID, vout: i + 1 }), type: typeScript }),
        data: ccc.hexFrom(u128le(r.amount)),
        vout: i + 1,
        address: r.address,
        amount: r.amount,
        typeHash,
        change: false,
        carried: false,
      });
    });
    const carriedCap = carriedIn.reduce((s, c) => s + c.output.capacity, 0n);
    const recipientsCap = minCap * BigInt(recipients.length);
    const surplus = capIn - recipientsCap - carriedCap;
    if (changeAmount > 0n || surplus >= minCap) {
      if (surplus < minCap) {
        throw err("insufficient_capacity", "not enough CKB capacity for the change cell", { shortfall: (minCap - surplus).toString() });
      }
      outs.push({
        output: ccc.CellOutput.from({ capacity: surplus, lock: rgbppLockScript(deployment, { txid: PLACEHOLDER_TXID, vout: changeVout }), type: typeScript }),
        data: ccc.hexFrom(u128le(changeAmount)),
        vout: changeVout,
        address: from,
        amount: changeAmount,
        typeHash,
        change: true,
        carried: false,
      });
    } else if (surplus > 0n) {
      // Too small for a cell of its own: give it to the first recipient, never the paymaster.
      outs[0]!.output.capacity += surplus;
      outs[0]!.absorbed = surplus;
    } else if (surplus < 0n) {
      throw err("insufficient_capacity", "not enough CKB capacity in the selected cells", { shortfall: (-surplus).toString() });
    }
    for (const c of carriedIn) {
      outs.push({
        output: ccc.CellOutput.from({ capacity: c.output.capacity, lock: rgbppLockScript(deployment, { txid: PLACEHOLDER_TXID, vout: changeVout }), type: c.output.type }),
        data: c.data,
        vout: changeVout,
        address: from,
        amount: c.amount,
        typeHash: c.typeHash,
        change: false,
        carried: true,
      });
    }
    if (inputs.length > MAX_COMMITTED || outs.length > MAX_COMMITTED) {
      throw err("bad_request", "transaction exceeds 255 committed inputs or outputs");
    }

    const vtx = ccc.Transaction.from({
      version: 0,
      inputs: inputs.map((c) => ({ previousOutput: c.outPoint, since: 0 })),
      outputs: outs.map((o) => o.output),
      outputsData: outs.map((o) => o.data),
    });
    const depKeys = new Set<string>();
    for (const c of [typeScript, ...carriedIn.map((x) => x.output.type)]) {
      const d = c ? findXudt(deployment, c) : undefined;
      if (d && !depKeys.has(opKey(d.cellDep.outPoint))) {
        depKeys.add(opKey(d.cellDep.outPoint));
        vtx.addCellDeps(d.cellDep);
      }
    }
    const commitment = computeCommitment(deployment, {
      inputs: inputs.map((c) => c.outPoint),
      outputs: outs.map((o) => ({ cellOutput: o.output, data: o.data })),
    });

    // ---- BTC side (§5.6) -----------------------------------------------------
    const seals = selected.groups.map((g) => ({ ...g.seal, value: g.sealValue! }));
    const dust = BigInt(config.btc.rgbppDustSats);
    const btcOuts: { script: Uint8Array; value: bigint; role: "commitment" | "binding" | "change" }[] = [
      { script: opReturnScript(commitment), value: 0n, role: "commitment" },
      ...recipients.map((r) => ({ script: r.script, value: dust, role: "binding" as const })),
    ];
    if (outs.some((o) => o.vout === changeVout)) btcOuts.push({ script: senderScript, value: dust, role: "binding" });
    const dustTotal = btcOuts.reduce((s, o) => s + o.value, 0n);

    let feeRate = req.btc?.fee_rate;
    if (feeRate === undefined) {
      const rates = await this.deps.btc.feeRates();
      feeRate = rates.half_hour ?? rates.hour ?? rates.fastest ?? undefined;
      if (feeRate === undefined) throw new UpstreamError("btc", "no fee rate available; pass btc.fee_rate");
    }
    if (!(feeRate > 0) || feeRate > config.btc.maxFeeRate) throw err("bad_request", `btc.fee_rate must be in (0, ${config.btc.maxFeeRate}]`);

    const fee = await this.selectFeeUtxos(app.id, {
      from,
      senderScript,
      senderType,
      changeScript,
      seals,
      outputs: btcOuts,
      feeRate,
      fundingOutpoints: req.btc?.funding_outpoints,
    });
    const userMaxFee = req.btc?.max_fee ? parseAmount(req.btc.max_fee, "btc.max_fee") : undefined;
    if (userMaxFee !== undefined && fee.fee > userMaxFee) {
      throw err("bad_request", "the BTC miner fee would exceed btc.max_fee", { fee: fee.fee.toString(), max_fee: userMaxFee.toString() });
    }
    const btcMaxFee = userMaxFee ?? fee.fee * 4n;

    // ---- PSBT -----------------------------------------------------------------
    const net = btcNetwork(network);
    const psbt = new bitcoin.Psbt({ network: net });
    psbt.setVersion(2);
    psbt.setLocktime(0);
    const allIns = [
      ...seals.map((s) => ({ txid: s.txid, vout: s.vout, value: s.value, role: "seal" as const })),
      ...fee.utxos.map((u) => ({ txid: u.txid, vout: u.vout, value: u.value, role: "fee" as const })),
    ];
    for (const i of allIns) {
      psbt.addInput({
        hash: i.txid,
        index: i.vout,
        sequence: SEQUENCE_RBF,
        witnessUtxo: { script: senderScript, value: i.value },
        ...(tapKey ? { tapInternalKey: tapKey } : {}),
      });
    }
    const finalOuts = [...btcOuts];
    if (fee.change > 0n) finalOuts.push({ script: changeScript, value: fee.change, role: "change" });
    for (const o of finalOuts) psbt.addOutput({ script: o.script, value: o.value });

    const template: BtcTemplate = {
      version: 2,
      locktime: 0,
      inputs: allIns.map((i) => ({ txid: i.txid, vout: i.vout, sequence: SEQUENCE_RBF, value: i.value.toString(), script: bytesToHex(senderScript), role: i.role })),
      outputs: finalOuts.map((o) => ({ script: bytesToHex(o.script), value: o.value.toString(), role: o.role })),
      maxFee: btcMaxFee.toString(),
      commitment,
    };

    // ---- dry run of finalisation (§5.4) ----------------------------------------
    this.preflight(vtx, selected.groups.length, allIns.length, finalOuts, feeCap);

    // ---- summary ----------------------------------------------------------------
    const inputsToSign = allIns.map((_, index) => ({ index, address: from }));
    const summaryInputs: SummaryInput[] = inputs.map((c) => {
      const seal = selected.sealOf.get(opKey(c.outPoint))!;
      return {
        ckb_out_point: { tx_hash: c.outPoint.txHash, index: Number(c.outPoint.index) },
        btc_out_point: { txid: seal.txid, vout: seal.vout },
        type_hash: c.typeHash,
        amount: c.amount?.toString() ?? null,
        capacity: c.output.capacity.toString(),
        ...(c.typeHash !== typeHash ? { carried: true as const } : {}),
      };
    });
    const summaryOutputs: SummaryOutput[] = outs.map((o, index) => ({
      index,
      btc_vout: o.vout,
      btc_address: o.address,
      type_hash: o.typeHash,
      amount: o.amount?.toString() ?? null,
      capacity: o.output.capacity.toString(),
      ...(o.change ? { change: true as const } : {}),
      ...(o.carried ? { carried: true as const } : {}),
      ...(o.absorbed ? { absorbed_capacity: o.absorbed.toString() } : {}),
    }));
    const capOut = outs.reduce((s, o) => s + o.output.capacity, 0n);
    if (capOut !== capIn) throw err("internal", "capacity is not conserved"); // capacity-neutral (§5.5)

    return {
      kind: "udt_transfer",
      senderAddress: from,
      commitment,
      virtualTx: txToJson(vtx),
      psbt,
      template,
      summary: {
        rgbpp_inputs: summaryInputs,
        rgbpp_outputs: summaryOutputs,
        btc: {
          fee: fee.fee.toString(),
          fee_rate: feeRate,
          vsize: fee.vsize,
          dust_total: dustTotal.toString(),
          change: fee.change.toString(),
          max_fee: btcMaxFee.toString(),
        },
        capacity: { inputs: capIn.toString(), outputs: capOut.toString() },
        inputs_to_sign: inputsToSign,
        psbt_base64: psbt.toBase64(),
      },
      inputs: inputs.map((c, i) => ({
        ckbOutPoint: opKey(c.outPoint),
        btcOutPoint: formatBtcOutPoint(selected.sealOf.get(opKey(c.outPoint))!),
        typeHash: c.typeHash,
        amount: c.amount?.toString() ?? null,
        capacity: c.output.capacity.toString(),
        carried: summaryInputs[i]!.carried === true,
      })),
      outputs: outs.map((o, idx) => ({
        idx,
        btcVout: o.vout,
        btcAddress: o.address,
        typeHash: o.typeHash,
        typeScript: o.output.type ? { codeHash: o.output.type.codeHash, hashType: o.output.type.hashType, args: o.output.type.args } : null,
        amount: o.amount?.toString() ?? null,
        capacity: o.output.capacity.toString(),
        data: o.data,
        carried: o.carried,
        change: o.change,
      })),
      seals: seals.map((s) => formatBtcOutPoint(s)),
      feeUtxos: fee.utxos.map((u) => formatBtcOutPoint(u)),
      parentTxIds: [...new Set(selected.groups.flatMap((g) => [...g.parents]))],
      requiredConfirmations,
      feeCap,
      btcMaxFee,
    };
  }

  /**
   * Pick whole UTXO groups, verify each against the tip and Bitcoin, and repeat until
   * the verified selection satisfies both amount and capacity.
   */
  private async select(
    groups: Map<string, Group>,
    o: {
      typeHash: string;
      total: bigint;
      recipients: number;
      senderScript: Uint8Array;
      minCapFor: (t: ccc.ScriptLike | undefined) => bigint;
      getTypeScript: () => ccc.Script | undefined;
      setTypeScript: (s: ccc.Script) => void;
    },
  ): Promise<
    | { groups: Group[]; sealOf: Map<string, BtcOutPoint> }
    | { error: string; err: GatewayError; available?: string }
  > {
    const amountOf = (g: Group) => g.cells.filter((c) => c.typeHash === o.typeHash).reduce((s, c) => s + (c.amount ?? 0n), 0n);
    const capOf = (g: Group) => g.cells.reduce((s, c) => s + c.output.capacity, 0n);
    const carriedCapOf = (g: Group) => g.cells.filter((c) => c.typeHash !== o.typeHash).reduce((s, c) => s + c.output.capacity, 0n);
    const hasOthers = (g: Group) => g.cells.some((c) => c.typeHash !== o.typeHash);

    for (let round = 0; round < 8; round++) {
      const usable = [...groups.values()].filter((g) => !g.unusable && amountOf(g) > 0n);
      usable.sort((a, b) => Number(hasOthers(a)) - Number(hasOthers(b)) || (amountOf(b) > amountOf(a) ? 1 : amountOf(b) < amountOf(a) ? -1 : 0));
      const available = usable.reduce((s, g) => s + amountOf(g), 0n);
      if (available < o.total) {
        const bad = [...groups.values()].filter((g) => g.unusable && amountOf(g) > 0n);
        if (bad.some((g) => g.unusable === "inconclusive")) {
          return { error: "upstream", err: new UpstreamError("ckb/btc", "could not verify enough cells to cover the amount; retry later") };
        }
        if (bad.some((g) => g.unusable === "unsupported")) {
          return {
            error: "unsupported_asset",
            err: err("unsupported_asset", "the only UTXOs holding enough of this asset also carry unsupported assets", {
              utxos: bad.filter((g) => g.unusable === "unsupported").map((g) => ({ utxo: g.key, reason: g.reason })),
            }),
          };
        }
        return {
          error: "insufficient_asset",
          available: available.toString(),
          err: err("insufficient_asset", "not enough spendable RGB++ asset", { available: available.toString(), required: o.total.toString() }),
        };
      }
      const picked: Group[] = [];
      let amount = 0n;
      for (const g of usable) {
        if (amount >= o.total) break;
        picked.push(g);
        amount += amountOf(g);
      }
      // Capacity (§5.5 rule 1): add more same-asset groups until capacity suffices.
      const minCap = o.minCapFor(o.getTypeScript());
      const need = () => {
        const sum = picked.reduce((s, g) => s + amountOf(g), 0n);
        const carried = picked.reduce((s, g) => s + carriedCapOf(g), 0n);
        return minCap * BigInt(o.recipients) + carried + (sum > o.total ? minCap : 0n);
      };
      const have = () => picked.reduce((s, g) => s + capOf(g), 0n);
      const rest = usable.filter((g) => !picked.includes(g)).sort((a, b) => Number(hasOthers(a)) - Number(hasOthers(b)) || (capOf(b) - carriedCapOf(b) > capOf(a) - carriedCapOf(a) ? 1 : -1));
      while (have() < need() && rest.length) picked.push(rest.shift()!);
      if (have() < need()) {
        if (picked.every((g) => g.verified)) {
          return {
            error: "insufficient_capacity",
            err: err("insufficient_capacity", "not enough CKB capacity among the sender's cells", { shortfall: (need() - have()).toString() }),
          };
        }
      }

      const toVerify = picked.filter((g) => !g.verified);
      if (toVerify.length === 0) {
        const sealOf = new Map<string, BtcOutPoint>();
        for (const g of picked) for (const c of g.cells) sealOf.set(opKey(c.outPoint), g.seal);
        if (have() < need()) {
          return { error: "insufficient_capacity", err: err("insufficient_capacity", "not enough CKB capacity", { shortfall: (need() - have()).toString() }) };
        }
        return { groups: picked, sealOf };
      }
      await Promise.all(toVerify.map((g) => this.verifyGroup(g, o)));
    }
    return { error: "upstream", err: new UpstreamError("ckb/btc", "cell selection did not settle; retry") };
  }

  /**
   * Replace a group's cells with the tip view and prove the seal is spendable. Any
   * inconclusive answer marks the group unusable — "could not tell" is never "fine".
   */
  private async verifyGroup(g: Group, o: { typeHash: string; senderScript: Uint8Array; getTypeScript: () => ccc.Script | undefined; setTypeScript: (s: ccc.Script) => void }): Promise<void> {
    const { config } = this.deps;
    const deployment = config.protocol;
    try {
      // Every cell bound to this UTXO leaves together (§5.3).
      const tip = await this.deps.ckb.findAllCellsByLock(rgbppLockScript(deployment, g.seal));
      if (tip.length === 0) {
        g.unusable = "unavailable";
        g.reason = "no live cells on the CKB tip";
        return;
      }
      const cells: Cell[] = [];
      for (const t of tip) {
        const live = await this.deps.ckb.getCellLive(t.outPoint);
        if (!live) {
          g.unusable = "unavailable";
          g.reason = "cell not live";
          return;
        }
        const type = live.cellOutput.type;
        if (!type || !findXudt(deployment, type)) {
          g.unusable = "unsupported";
          g.reason = type ? `unsupported type ${type.codeHash}` : "cell without a type script";
          return;
        }
        const data = ccc.hexFrom(live.outputData);
        if (ccc.bytesFrom(data).length < 16) {
          g.unusable = "unsupported";
          g.reason = "xUDT cell data shorter than 16 bytes";
          return;
        }
        const th = type.hash();
        if (th === o.typeHash && !o.getTypeScript()) o.setTypeScript(type);
        cells.push({ outPoint: live.outPoint, output: live.cellOutput, data, typeHash: th, amount: readU128le(hexToBytes(data)) });
      }
      cells.sort((a, b) => opKey(a.outPoint).localeCompare(opKey(b.outPoint)));

      // The seal must be unspent and controlled by the sender.
      const funding = await this.deps.btc.getTx(g.seal.txid);
      const out = funding?.vout[g.seal.vout];
      if (!out) {
        g.unusable = "inconclusive";
        g.reason = "seal transaction not visible";
        return;
      }
      if (out.scriptpubkey !== bytesToHex(o.senderScript)) {
        g.unusable = "unavailable";
        g.reason = "seal is not owned by the sender";
        return;
      }
      const spend = await this.deps.btc.outspend(g.seal.txid, g.seal.vout);
      if (spend.status !== "unspent") {
        g.unusable = spend.status === "unknown" ? "inconclusive" : "unavailable";
        g.reason = `seal ${spend.status}`;
        return;
      }
      g.cells = cells;
      g.sealValue = BigInt(out.value);
      g.verified = true;
    } catch (e) {
      if (e instanceof GatewayError) {
        g.unusable = "inconclusive";
        g.reason = e.message;
        return;
      }
      throw e;
    }
  }

  private async selectFeeUtxos(
    appId: string,
    o: {
      from: string;
      senderScript: Uint8Array;
      senderType: AddressType;
      changeScript: Uint8Array;
      seals: { txid: string; vout: number; value: bigint }[];
      outputs: { script: Uint8Array; value: bigint }[];
      feeRate: number;
      fundingOutpoints?: string[];
    },
  ): Promise<{ utxos: { txid: string; vout: number; value: bigint }[]; fee: bigint; change: bigint; vsize: number }> {
    const { config, db } = this.deps;
    const sealKeys = new Set(o.seals.map((s) => formatBtcOutPoint(s)));

    let candidates: { txid: string; vout: number; value: bigint; confirmed: boolean }[];
    if (o.fundingOutpoints?.length) {
      candidates = [];
      for (const s of o.fundingOutpoints) {
        let op: BtcOutPoint;
        try {
          op = parseBtcOutPoint(s);
        } catch {
          throw err("bad_request", `btc.funding_outpoints: ${s} is not txid:vout`);
        }
        const tx = await this.deps.btc.getTx(op.txid);
        const out = tx?.vout[op.vout];
        if (!tx || !out) continue;
        if (out.scriptpubkey !== bytesToHex(o.senderScript)) {
          throw err("bad_request", `btc.funding_outpoints: ${s} is not owned by from.btc_address`);
        }
        candidates.push({ ...op, value: BigInt(out.value), confirmed: tx.status.confirmed });
      }
    } else {
      candidates = (await this.deps.btc.addressUtxos(o.from)).map((u) => ({ txid: u.txid, vout: u.vout, value: BigInt(u.value), confirmed: u.status.confirmed }));
    }
    const reserved = await activeReservations(db, appId, config.network, "btc", candidates.map((c) => formatBtcOutPoint(c)));
    candidates = candidates
      .filter((c) => !sealKeys.has(formatBtcOutPoint(c)) && !reserved.has(formatBtcOutPoint(c)))
      .filter((c) => !config.btc.feeUtxoConfirmedOnly || c.confirmed)
      .filter((c) => c.value > BigInt(config.btc.feeUtxoMinSats))
      .sort((a, b) => (b.value > a.value ? 1 : b.value < a.value ? -1 : 0));

    // Batch check 1 for every candidate up front: one request, not N.
    const bound = new Map<string, boolean>();
    if (candidates.length) {
      const res = await this.deps.indexer.cellsBatch(candidates.map((c) => formatBtcOutPoint(c)));
      candidates.forEach((c, i) => bound.set(formatBtcOutPoint(c), (res[i]?.length ?? 0) > 0));
    }

    const inTypes = (n: number) => [...o.seals.map(() => o.senderType), ...Array.from({ length: n }, () => o.senderType)];
    const dustOut = o.outputs.reduce((s, x) => s + x.value, 0n);
    const sealIn = o.seals.reduce((s, x) => s + x.value, 0n);
    const picked: { txid: string; vout: number; value: bigint }[] = [];
    const rejected: { utxo: string; reason: string }[] = [];
    let queue = [...candidates];
    for (;;) {
      const inSum = sealIn + picked.reduce((s, p) => s + p.value, 0n);
      const vWith = estimateVsize(inTypes(picked.length), [...o.outputs.map((x) => x.script), o.changeScript]);
      const feeWith = BigInt(Math.ceil(vWith * o.feeRate));
      const changeWith = inSum - dustOut - feeWith;
      if (changeWith >= BigInt(dustLimit(o.changeScript))) {
        return { utxos: picked, fee: feeWith, change: changeWith, vsize: vWith };
      }
      const vNo = estimateVsize(inTypes(picked.length), o.outputs.map((x) => x.script));
      const feeNo = BigInt(Math.ceil(vNo * o.feeRate));
      if (inSum - dustOut >= feeNo) {
        // Change below dust joins the miner fee.
        return { utxos: picked, fee: inSum - dustOut, change: 0n, vsize: vNo };
      }
      const next = queue.shift();
      if (!next) {
        throw err("insufficient_btc", "not enough BTC that is provably free of RGB++ bindings to pay the miner fee", {
          required: (dustOut + feeNo - inSum).toString(),
          rejected,
        });
      }
      const verdict = await checkFeeUtxo(this.deps, next, bound.get(formatBtcOutPoint(next)));
      if (verdict.ok) picked.push(next);
      else rejected.push({ utxo: formatBtcOutPoint(next), reason: verdict.reason });
      queue = queue.filter((c) => c !== next);
    }
  }

  /**
   * Dry-run the finalisation (§5.4): once BTC is spent there is no way back, so the
   * final CKB tx must provably fit — with a conservative proof size.
   */
  private preflight(vtx: ccc.Transaction, groups: number, btcIns: number, btcOuts: { script: Uint8Array }[], feeCap: bigint): void {
    const { config } = this.deps;
    const btcTxBytes = 10 + 41 * btcIns + btcOuts.reduce((s, o) => s + 9 + o.script.length, 0);
    const witnessPerGroup = 4 + 16 + 20 + 4 + btcTxBytes + 4 + config.spv.maxProofBytes;
    const base = vtx.toBytes().length + 4;
    const extraDeps = 5 * 37; // rgbpp lock + config, SPV client, (btc time lock pair)
    const paymaster = 44 + 61 + 4 + 85 + 4; // input + output + data + witness
    const size = base + groups * witnessPerGroup + (vtx.inputs.length - groups) * 4 + extraDeps + paymaster + 4 * vtx.inputs.length;
    if (size > config.ckb.maxTxBytes) {
      throw err("bad_request", "the final CKB transaction would be too large; send fewer UTXOs", { estimated_bytes: size });
    }
    const worstFee = (BigInt(size) * config.paymaster.maxFeeRate + 999n) / 1000n;
    if (worstFee > feeCap) {
      throw err("policy_denied", "the worst-case CKB fee exceeds the sponsorship cap", { estimated_fee: worstFee.toString(), fee_cap: feeCap.toString() });
    }
  }
}

# 实现状态

对照 [fable-design.md](fable-design.md)。状态截至 2026-11-11。

## 已实现（P1）

| 设计章节 | 实现位置 | 测试 |
|---|---|---|
| §4 ccc 用法、§5.1 协议原语 | `src/protocol/` | `test/protocol.test.ts`：indexer 的两组真实向量 |
| §2.3 indexer 门禁 | `src/builder/checks.ts` `indexerGate` | acceptance「syncing indexer」 |
| §5.3 输入选择、整组带走、白名单 | `src/builder/udt-transfer.ts` | acceptance「input selection」 |
| §5.5 容量中性 | 同上，`src/builder/capacity.ts` | acceptance「capacity」 |
| §5.6 手续费 UTXO 四项检查、PSBT | 同上，`checkFeeUtxo` | acceptance「fee UTXO selection」 |
| §5.7 统一验证器 | `src/btc/template.ts` | acceptance「submit validator」 |
| §5.9 预留、幂等、并行上限 | `src/service/transactions.ts`、`reservations` 表 | acceptance「idempotency and concurrency」 |
| §6 状态机、认领、reorg | `src/tracker/` | e2e、acceptance「adoption」「tracker recovery」 |
| §7.2–7.4 fee cell 池、定稿、不变量 | `src/paymaster/` | e2e、`test/invariants.test.ts` |
| §8、§9 接口 | `src/api/` | `test/api.test.ts` |
| §10 数据模型 | `migrations/0001_init.sql` | `test/db.test.ts` |
| §13 配置、自检 | `src/config.ts`、`src/main.ts`、`config/testnet.toml` | `scripts/verify-deployment.ts` 已在测试网核对 cell dep |

## 与设计稿的差异

1. **commitment 只在活动记录间唯一。** 取消或过期后用同样的输入重新组装，得到的 CKB 交易与 commitment 完全相同。唯一索引因此只覆盖未处于 `cancelled` / `expired` / `conflicted` / `failed` 的记录；被取消的旧记录发现有活动记录接手同一 commitment 后停止监测，迟到的广播由活动记录认领。
2. **预留按应用互斥。** §10 写的唯一键是 `(network, chain, outpoint)`，§5.9 要求「预留只在同一应用内互斥」。实现取后者：`(app_id, network, chain, outpoint) WHERE active`。
3. **`built` 状态查绑定 UTXO 用 BTC 数据源的 outspend，不用 indexer 的 `refresh`。** 这样 Tracker 的推进完全不依赖 indexer（§11）。
4. **被节点拒绝的 attempt 不立即释放 fee cell。** cell 一直挂在 attempt 上，直到同一记录的某个 attempt 上链；那时其它 attempt 花的是已花掉的 RGB++ 输入，才可证明失效，再统一释放。
5. **`btc.max_fee` 缺省为构造时矿工费的 4 倍**，给 RBF 加速留出空间；请求里给出时以请求为准。
6. **输出容量下限可配置**：`builder.min_rgbpp_cell_capacity_ckb`，默认 254 CKB，并与按 RGB++ lock / BTC time lock 两种形态算出的实际占用取大。
7. **`btc.funding_outpoints` 必须属于发送方地址**：PSBT 的 `witnessUtxo` 与 `inputs_to_sign` 都按发送方填写。
8. **`completed` 的监测深度**记在 `rgbpp_txs.watch_btc_height`。

## 尚未实现

- P2 及以后的交易类型：`udt_leap_to_ckb`、`udt_leap_to_btc`、`btc_time_unlock`、Spore、`external` / `POST /v1/transactions:import`。请求这些 `kind` 返回 400。
- Unlocker（§6.6）、webhook（§9.3）、容量补贴（§7.5）、KMS（§7.6）、BIP-322 地址控制证明（§5.9）。
- 按应用的请求限流：错误映射里有 `rate_limited`，但还没有限流器。
- `ckb_pending` 中 RGB++ 输入被别人以等价交易送上链时，靠 indexer 的 `resolution` 找到那笔交易；indexer 未索引到之前只是等待。

## 上线前需要核对

- **SPV service 接口**（§16 第 2 条）：`src/adapters/spv.ts` 假设 JSON-RPC `getTxProof(txid, index, confirmations)` 返回 `{ proof, spv_client: { tx_hash, index } }`，尚未对真实部署验证。`spv.max_proof_bytes`（默认 4096）同样是估计值。
- **测试网全流程**：P1 的完成标准是测试网上一笔真实转账走到 `completed`、indexer 标 `match`。当前只在模拟链上验证过，真实证明解锁和受限代付签名都还没在测试网跑过。在那之前不对主网开放组装（§14）。
- **§16 其余待确认项**（确认数默认值、BIP-322、多应用）按设计稿的默认值实现，没有改动。

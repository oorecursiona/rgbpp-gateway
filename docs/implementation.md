# 实现状态

对照 [fable-design.md](fable-design.md)。状态截至 2026-12-08。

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
| §13 配置、自检 | `src/config.ts`、`src/main.ts`、`config/testnet.toml`、`config/testnet4.toml` | `scripts/verify-deployment.ts` 已在测试网核对两套 cell dep |
| BTC testnet4 | `network = "testnet4"`、`config/testnet4.toml` | `test/testnet4.test.ts` |

## 与设计稿的差异

1. **commitment 只在活动记录间唯一。** 取消或过期后用同样的输入重新组装，得到的 CKB 交易与 commitment 完全相同。唯一索引因此只覆盖未处于 `cancelled` / `expired` / `conflicted` / `failed` 的记录；被取消的旧记录发现有活动记录接手同一 commitment 后停止监测，迟到的广播由活动记录认领。
2. **预留按应用互斥。** §10 写的唯一键是 `(network, chain, outpoint)`，§5.9 要求「预留只在同一应用内互斥」。实现取后者：`(app_id, network, chain, outpoint) WHERE active`。
3. **`built` 状态查绑定 UTXO 用 BTC 数据源的 outspend，不用 indexer 的 `refresh`。** 这样 Tracker 的推进完全不依赖 indexer（§11）。
4. **被节点拒绝的 attempt 不立即释放 fee cell。** cell 一直挂在 attempt 上，直到同一记录的某个 attempt 上链；那时其它 attempt 花的是已花掉的 RGB++ 输入，才可证明失效，再统一释放。
5. **`btc.max_fee` 缺省为构造时矿工费的 4 倍**，给 RBF 加速留出空间；请求里给出时以请求为准。
6. **输出容量下限可配置**：`builder.min_rgbpp_cell_capacity_ckb`，默认 254 CKB，并与按 RGB++ lock / BTC time lock 两种形态算出的实际占用取大。
7. **`btc.funding_outpoints` 必须属于发送方地址**：PSBT 的 `witnessUtxo` 与 `inputs_to_sign` 都按发送方填写。
8. **`completed` 的监测深度**记在 `rgbpp_txs.watch_btc_height`。

## 网络

`general.network` 取 `mainnet`、`testnet`（testnet3）或 `testnet4`，必须与 indexer 的 `general.network` 一致，否则拒绝组装。两个测试网都在 CKB 测试网上、共用比特币测试网的地址格式，但各有自己的 SPV 实例和一对锁，是两套独立部署：

- 数据库里每一行都带 `network`，两者不会混在一起。`config/testnet4.toml` 仍默认用单独的库。
- **paymaster 私钥必须不同。** 两个网关都在 CKB 测试网上代付，同一把私钥会让两边的池导入同一批 cell。
- testnet4 的部署记录在 [oorecursiona/rgbpp-testnet4-deployment](https://github.com/oorecursiona/rgbpp-testnet4-deployment)（`testnet4/README.md`），不是官方部署。`verify-deployment.ts` 已核对：两个代码 cell 的 type hash、config cell 存活、RGB++ lock 的 config 指向这个 BTC time lock、两把锁指向同一个 SPV 实例 `0xfe73d559…4beb`（起始高度 163296）。
- testnet4 的 SPV service 用 `fghdotio/ckb-bitcoin-spv-service@feat/testnet4`。

**Type ID 代码 cell 会移动。** 2026-12-08 复核时，testnet3 的 RGB++ lock 与 BTC time lock 代码 cell 都已被升级到新交易（`0x43eec662…f74d`、`0x4c910ae0…cdc1`），配置里的旧 outpoint 已失效，现已更新。cell dep 是写死的 outpoint，所在部署一升级，组装出的交易就无法上链；用 `scripts/verify-deployment.ts` 定期核对，或改为按 Type ID 动态解析。

## BTC 数据源

`btc.source` 取 `esplora`（mempool.space、electrs）或 `blockbook`（Trezor Blockbook v2）。两者对网关提供同一组查询，差别在于 Blockbook 怎么回答「这个输出被花了吗」：

- 它的交易接口只知道**已上链**的花费（`vout[].spent`，`?spending=true` 给出花费交易）。只在 mempool 里的花费要靠另一条路：该输出从所属地址的 UTXO 列表里消失了，再在地址历史里找到花它的交易。
- 因此只有地址 UTXO 列表里还有它时才报 `unspent`；没有地址的输出（如 `OP_RETURN`）、历史里找不到花费者（最多翻 5 页 × 1000 笔）、Blockbook 出错，一律报 `unknown`。`unknown` 让组装放弃这个 UTXO、让 Tracker 下一轮再看，不会被当成未花费。
- 其它差别：交易输入不带 `prevout`（Blockbook 只给地址和金额，网关需要时另取前序交易）；`weight` 用 `vsize × 4` 近似；UTXO 不带区块哈希；地址历史按页号翻，`cursor` 分页最多往后找 5 页。

`btc-check` 命令对配置的数据源做一遍只读检查（tip、费率、交易、原始字节、块内位置、花费状态、地址 UTXO），不广播。用它跑 mempool.space testnet4 时发现 `/fee-estimates` 返回 HTTP 203，原先只认 200，不传 `btc.fee_rate` 的组装会失败；两个适配器现在都接受任何 2xx。

## 尚未实现

- P2 及以后的交易类型：`udt_leap_to_ckb`、`udt_leap_to_btc`、`btc_time_unlock`、Spore、`external` / `POST /v1/transactions:import`。请求这些 `kind` 返回 400。
- Unlocker（§6.6）、webhook（§9.3）、容量补贴（§7.5）、KMS（§7.6）、BIP-322 地址控制证明（§5.9）。
- 按应用的请求限流：错误映射里有 `rate_limited`，但还没有限流器。
- `ckb_pending` 中 RGB++ 输入被别人以等价交易送上链时，靠 indexer 的 `resolution` 找到那笔交易；indexer 未索引到之前只是等待。

## 上线前需要核对

- **SPV service 接口**（§16 第 2 条）：`src/adapters/spv.ts` 按 testnet4 分支（`290b0f3`）的文档实现 JSON-RPC `getTxProof(txid 不带 0x, index, confirmations)`，返回 `{ proof, spv_client: { tx_hash, index } }`；还没对运行中的服务实测，主网部署也待核对。错误码 23101、23102、25101、25102、25901 视为「还没准备好」，继续轮询；其它错误（如 21101、`InvalidParams`）视为拒绝，改为每分钟重试，持续 30 分钟后转 `needs_attention`。`spv.max_proof_bytes`（默认 4096）仍是估计值。
- **Blockbook 适配器**（`src/adapters/blockbook.ts`）只用模拟响应测过，响应结构取自 Blockbook 源码（`api/types.go`）；上线前在服务器上用 `btc-check --txid <一笔已确认交易>` 对真实实例跑一遍。
- **测试网全流程**：P1 的完成标准是测试网上一笔真实转账走到 `completed`、indexer 标 `match`。当前只在模拟链上验证过，真实证明解锁和受限代付签名都还没在测试网跑过。在那之前不对主网开放组装（§14）。
- **§16 其余待确认项**（确认数默认值、BIP-322、多应用）按设计稿的默认值实现，没有改动。

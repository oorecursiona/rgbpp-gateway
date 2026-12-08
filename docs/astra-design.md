# astra · rgbpp-gateway 架构与接口设计

日期：2026-11-11。状态：设计提案，未实现。HTTP 接口草案见第 13 节。

## 1. 定位与首期范围

rgbpp-gateway 是 RGB++ 应用的交易入口：读取 rgbpp-indexer 的资产视图，把应用意图转换成可签名交易，为 CKB 矿工费提供代付，并在用户签署 BTC 交易后持续推进到两条链确认。应用只需完成「查询资产 → 创建交易计划 → 钱包签名 → 提交 → 查询状态」。

首期实现 BTC → BTC 的标准 xUDT 转账、CKB 手续费代付、交易生命周期管理，以及 BTC 查询接口。允许多接收人和资产找零，但受输入数量、交易大小、容量和脚本白名单约束。同一 BTC UTXO 上的资产必须一起考虑。Spore、Leap、发行、自定义合约调用和容量补贴使用相同架构扩展，不假装已由首期支持。

基本约定：用户自己签 BTC 交易并支付 BTC 矿工费；gateway 只持有代付钱包的 CKB 签名能力。默认不收取 BTC 服务费，不提供任意 CKB 交易代签。CKB capacity 补贴与矿工费代付是两个独立产品能力，首期只开放后者。

## 2. 总体架构

```mermaid
flowchart LR
  A[RGB++ 应用与 BTC 钱包] --> G[Gateway API]
  G --> R[资产查询与 BTC 适配器]
  G --> P[交易规划器]
  G --> D[(Gateway PostgreSQL)]
  P --> I[RGB++ Indexer HTTP API]
  R --> I
  R --> B[BTC 数据服务]
  P --> C[CCC 与 RGB++ 协议适配层]
  W[持久化任务 Worker] <--> D
  W --> B
  W --> S[SPV Proof Provider]
  W --> C
  C --> N[CKB RPC / Rich Indexer]
  W --> K[受策略限制的 CKB 签名服务]
```

建议实现为 TypeScript + Node.js 服务，HTTP 层使用 Fastify，CKB 基础设施使用 CCC，PostgreSQL 保存业务状态、资源预留和持久任务。API 与 worker 从同一代码库分角色部署。首期不依赖 Redis；需要扩展缓存或分发时再引入，数据库仍是唯一任务真相源。

| 模块 | 职责 | 明确边界 |
|---|---|---|
| Query Facade | 资产、余额、活动记录、BTC 白名单查询 | 不复制 indexer 的资产数据库 |
| Planner | 资产选择、绑定闭包、虚拟 CKB 交易、commitment、BTC PSBT | 不持有用户私钥 |
| RGB++ Adapter | 编解码、绑定映射、证明 witness、协议不变量校验 | 自有模块，不能假定 CCC 内置 RGB++ |
| Paymaster | 预算、纯 CKB cell 池、手续费补全、受限签名 | 不任意补贴输出容量 |
| Orchestrator | 持久任务、广播、确认、重试、恢复、事件 | 不把队列完成等同链上完成 |
| BTC Adapter | Esplora 优先，后续 Blockbook 适配 | 不暴露通用 URL 代理 |
| Proof Provider | 生成与已部署 SPV 合约兼容的证明及依赖 | 普通 BTC 查询接口不能替代它 |

## 3. 如何使用 rgbpp-indexer

依据本地 [README](../../rgbpp-indexer/README.md) 和 [OpenAPI](../../rgbpp-indexer/docs/openapi.json)；这里只依赖 HTTP 契约，不约束其内部设计。

| Gateway 用途 | 已有 indexer 接口 | 使用方式 |
|---|---|---|
| 健康与同步门禁 | `GET /status` | 检查 network、ckb.target、indexed_to、updated_at、last_error |
| 查询持仓与选资产 | `GET /v1/rgbpp/assets/by-btc-address/{address}` | 保留默认 reconcile；用于发现候选，不直接视为可花费证明 |
| 显示余额 | `GET /v1/rgbpp/balance/by-btc-address/{address}` | 默认不计 pending；元数据另行解析 |
| 同一 seal 的所有 cell | `GET /v1/rgbpp/cells/by-btc-utxo/{txid}/{vout}` | `refresh=true`，读取全部返回 cell；当前接口没有分页参数 |
| 批量读取绑定 | `POST /v1/rgbpp/cells:batch` | 返回 `cells[i]` 数组；纯索引读，没有隐式 BTC 刷新 |
| 定点刷新 | `POST /v1/rgbpp/refresh` | 明确传 `synchronous=true`；仅刷新观察，不是登记交易 |
| 跨链进度对账 | `GET /v1/rgbpp/transactions/{btc_txid}` | 保留 resolution，不代替 gateway 自己的任务状态 |
| 交易历史与详情 | activity、transitions、assets 及其 batch 接口 | 按需映射；不把管理用 anomalies 暴露给公共客户端 |

三个接口语义影响交易安全：

1. `live` 也可能代表 BTC 尚未观察；必须另查 BTC outspend 并确认 CKB input 仍 live。`unknown` 一律不能进入可花费集合。
2. indexer 有主动滞后窗口，空列表不证明没有资产。`blocks_behind` 包含正常 lag；同步门禁使用 `max(0, target - indexed_to)`、更新时间和错误状态，而不是要求 `blocks_behind=0`。未知 target、停滞或错误时，交易规划返回 `INDEXER_NOT_READY`，查询可返回明确标记的陈旧视图。
3. `resolution` 包含 `unknown_btc_tx`、`awaiting_ckb`、`ckb_seen_above_lag`、`indexed`。这些是跨链观察，不包含签名、代付、任务失败等业务过程。`indexed` 也不能直接等同本服务的最终确认。

规划及提交前，通过 CKB rich indexer 对候选 BTC lock 精确查找当前绑定集合，并通过节点检查 live cell，弥补 lag 内遗漏。对于每个选中的 BTC outpoint，完整集合必须与计划一致。这个查询由 gateway 的 CCC 适配层完成，不需要修改 rgbpp-indexer。检查 rich indexer 自身 tip 与节点 tip 的一致性，读完其全部分页，并在查询后复核锚点；若持续追不上或发生重组，停止规划。批量结果为空、分页未完成或依赖超时均不能降级为「普通 BTC UTXO」。

BTC 手续费输入也必须排除 RGB++ 绑定；另外要求应用显式提供可用的普通 BTC 候选并声明已排除 Ordinals/Runes 等其他资产。当前 indexer 只能识别 RGB++，接口不承诺识别所有 BTC 资产。

## 4. CCC 的实际职责

服务端采用 `@ckb-ccc/shell`，使用 CCC 的 Transaction、Script、Address、Client 和 Signer 抽象；不在后端引入浏览器钱包连接组件。官方文档确认 shell 面向 Node.js，提供 CKB 交易和协议基础能力。[CCC 服务端指南](https://docs.ckbccc.com/en/docs/guides/node-js-backend)

CCC 已提供 `Transaction.from`、`completeInputsByCapacity`、`completeFeeBy` 等组装能力。gateway 在自己的适配层中限制选币范围、检查补全前后差异，再使用这些能力；不能把普通转账示例直接套到被冻结的 RGB++ 交易上。[CCC 交易组装指南](https://docs.ckbccc.com/en/docs/guides/compose-transactions)

官方协议包目录列出 UDT、Spore、SSRI 等能力，未列出 RGB++ 完整交易管线。因此本设计把 BTC PSBT、RGB++ commitment、SPV witness 组装视为需要自行实现或集成的适配层，而不是声称 CCC 已实现。[CCC 协议包目录](https://docs.ckbccc.com/en/docs/packages/protocol-sdks)

建议依赖分工：

| 能力 | 实现选择 |
|---|---|
| CKB 交易对象、序列化、RPC、签名抽象 | CCC |
| xUDT type/data 处理 | CCC UDT 基础能力 + 本服务固定模板；RGB++ 输入显式选择 |
| BTC PSBT 编码与验证 | 独立 Bitcoin 库，例如 bitcoinjs-lib，实施时锁定版本并验证钱包兼容性 |
| RGB++ commitment、lock args、witness | 本服务 `protocol/rgbpp`，依据目标部署的合约版本实现 |
| SPV 数据 | 独立 proof adapter，返回证明、链锚点和 CKB dep |
| 编排、预算、数据库锁、幂等 | gateway 自身 |

CCC 版本在实施阶段选定并锁入 lockfile；文档示例不当作稳定版本签名。先做最小适配验证：纯 cell 集合限制、sign-only 与 broadcast 分离、签名后的字节不变性、最终 witness 下的费用计算。生产广播必须在已签原始交易持久化后进行，不能直接以「签名并发送」便捷方法替代持久化步骤。

## 5. 交易计划与冻结边界

### 5.1 Plan 是可恢复的交易承诺

计划包含：应用意图、网络与协议部署标识、完整输入快照、所有资产输出、BTC 输入输出顺序、虚拟 CKB 交易、commitment、PSBT、费用上限、代付授权、到期时间和 `plan_digest`。摘要采用有版本的规范序列化，对全部不可变字段计算哈希；客户端回传摘要用于防止签错旧版本。

金额在 JSON 中使用十进制字符串，内部使用 bigint；资产数量为最小单位。CKB hash 为 `0x` hex，BTC txid 为展示序的无前缀 hex。内部字节序转换只允许发生在协议编解码边界。

### 5.2 输入选择与资产完整性

1. 校验应用权限、BTC 地址和网络、资产 type 白名单、数量、接收人、费用约束。
2. 从 indexer 发现候选资产，按确定性顺序选择 seal；对每个 seal 收集全部绑定的 live cells。
3. 验证 BTC 未花费、CKB live 与最新绑定集合，原子预留 BTC 和 CKB 输入。
4. 按完整 type script 守恒计算每种资产的输入输出，主资产转给接收人，其余资产和主资产余量明确返回用户。
5. 未支持的附带资产、未知脚本或不完整绑定集合直接拒绝；不能只搬走用户选中的 xUDT，把同一 seal 上其他资产留在已花费的 UTXO 上。
6. 首期支持常规已确认的 SegWit BTC 输入；输入脚本和签名模式按钱包实测白名单开放。签名必须覆盖完整交易，拒绝 `ANYONECANPAY`、`NONE`、`SINGLE` 等非批准模式。

### 5.3 冻结与最终化

先决定 BTC 各接收输出和找零输出的位置，再把对应 vout 写入虚拟 CKB lock args。计算 commitment 时使用 placeholder txid；最终化时替换为实际 BTC txid。该编码与字节序遵循本仓库已有 [commitment 说明与测试向量](../../rgbpp-indexer/docs/commitments.md)。

冻结的不仅是 commitment：还包括完整 BTC unsigned transaction、CKB 资产输入输出、type/data/capacity、输出映射和数量。BTC 钱包只补签名，不能补选币、重排输出或改变找零。若需要改变，重新创建计划并重新签名。

协议允许 commitment 前缀之后附加无 type 的费用输入输出；所有带 type 的 cell 必须位于承诺范围内。gateway 据此把代付纯 CKB 输入和找零放在后缀，禁止在补费过程中插入前缀或修改已承诺输出。[RGB++ 合约设计](https://github.com/utxostack/RGBPlusPlus-design/blob/main/docs/lockscript-design-prd-en.md)

每次补全、证明更新、签名前都执行以下断言：

- 重新计算 commitment 与计划一致；输入输出前缀、顺序、类型与数据一致。
- 只有 placeholder txid 被替换，vout 不变；BTC 实际输出脚本与接收地址一致。
- 后缀 cell 无 type，代付输入来自本任务预留池，代付找零只回授权钱包。
- CKB 输入输出总 capacity 差符合费用预算，所有输出满足实际占用容量。
- 实际脚本依赖、网络与协议版本匹配；不允许客户端添加依赖或任意 witness。

所有 witness 就绪后才签代付锁组；签名之后不可再修改交易。需要更新 proof 或费用时创建新的 CKB attempt，从冻结计划重新最终化并重新签名。

## 6. 完整流程

```mermaid
sequenceDiagram
  participant A as 应用 / 钱包
  participant G as Gateway
  participant D as 持久存储
  participant B as BTC 服务
  participant S as SPV 服务
  participant C as CKB 节点
  A->>G: 创建计划（意图 + 候选 BTC 输入）
  G->>G: 查询绑定、校验、预留、组装
  G->>D: 保存计划与代付授权
  G-->>A: PSBT + 资产摘要 + 费用 + plan_digest
  A->>A: 显示内容并签名
  A->>G: 提交已签 PSBT
  G->>G: 逐字段校验并提取原始交易
  G->>D: 原子保存 job、原始 BTC tx、广播任务
  G-->>A: 202 + transaction_id
  G->>B: 广播持久化的 BTC tx
  G->>B: 等待确认并复核区块锚点
  G->>S: 获取可由目标合约验证的证明
  G->>G: 最终化 CKB、补手续费、签代付组
  G->>D: 保存 CKB attempt 与完整签名字节
  G->>C: 广播 CKB tx
  G->>C: 跟踪 committed 与确认深度
  A->>G: 查询交易状态 / 事件
  G-->>A: 两链状态、索引进度、是否需用户处理
```

广播前提交校验再次检查 BTC 输入、CKB live 与绑定闭包。仍存在最后一次检查到链上执行之间的竞争；节点/合约最终裁决，gateway 保留失败证据和恢复路径，不宣称通过本地锁获得全网互斥。

默认由 gateway 广播，避免钱包广播成功但服务没有原始计划。提交成功意味着恢复材料已持久化，不意味着链已接受。应用可导出 recovery bundle，包含计划版本、虚拟交易、完整 BTC 交易与映射；不包含私钥。用户在其他位置广播同一笔交易时，服务可按已知 txid 发现并接管推进。首期不接受无原始计划的任意 txid 代付请求。

SPV readiness 单独检查：BTC 到达策略确认数，不代表 CKB 侧 light client 已覆盖该区块。必须验证证明格式、BTC block hash、交易 inclusion、目标网络与配置，以及当前可用的 CKB SPV dep，再推进 CKB。证明服务仅返回任意 merkle branch 不足以判定 ready。具体 provider 协议与部署信息是实施前必须验证的外部依赖。

## 7. CKB 手续费代付

### 7.1 费用与容量分开记账

设资产输入总容量为 `I_asset`，冻结资产输出总容量为 `O_asset`。纯手续费模式要求 `I_asset = O_asset`，且每个输出达到最低占用容量；不得默默扣减用户资产 cell 的容量支付费用，也不得把用户多余容量转入代付钱包。

最终交易满足：`I_asset + I_sponsor = O_asset + O_sponsor_change + miner_fee`。因此首期 `I_sponsor - O_sponsor_change = miner_fee`。费用按最终序列化大小和 shannon/kB 费率计算，并核对节点的实际 relay 规则；BTC 费率使用 sat/vB，二者不可混用。

拆分资产通常会增加最低容量需求。例如一个 cell 拆为接收和找零两个 cell，原容量可能不够，即使矿工费被代付也无法完成。规划阶段明确返回 `CAPACITY_REQUIRED` 与缺口；用户可减少拆分，或待后续接入用户自带 CKB 容量。容量补贴需独立授权、上限和账本，不能通过提高手续费上限绕过。

代付钱包纯 cell 的锁、数据决定最低找零容量；不能固定把 61 CKB 当作所有输出的下限。若剩余找零小于实际最低值，重新选 cell；仅在明确预算允许时把微小余量作为矿工费，实际计入额度，不能出现隐性大额烧费。

### 7.2 授权和并发

创建计划时，按应用、资产模板、每日预算、单笔费用上限及计划时效签发数据库内的代付授权，预留预算和可覆盖费用上限的纯 CKB cell。提交时把授权与 transaction_id 绑定。预算按「已结算 + 预留」原子判定，避免并发超额。

计划到期前未提交可释放资源；接受提交后，预算和代付资源转为持续任务所有，不能随原计划 TTL 自动失效。即便跨日也沿用原授权账期，费用涨价超上限时进入 `needs_attention`，由受权运维追加预算，不能抛弃已广播 BTC 的交易。

以 `(network, chain, outpoint)` 建立有效预留唯一约束；数据库行锁管理 cell 池，多实例不会选择同一输入。CCC 选币必须限制为当前任务预留的纯 cell，不能从钱包全部可用 cell 自由补全。没有稳定受限选币接口时，显式构造输入与找零并用 CCC 序列化、核费和签名。

代付池预先拆成适当面额，按队列积压扩容；尚未确认的找零首期不再用于其他任务。多笔交易不能串行依赖同一个大 cell。签名服务复核 plan_digest、commitment、输入归属、费用上限、找零锁和脚本白名单后才签名；API 进程无私钥权限。

## 8. 状态模型与恢复

业务状态、链上观察和 indexer resolution 分字段存储。链上事实只来自可追溯的观察，记录来源、observed_at、区块高度和 hash；不可用时保留上次观察但标记 stale。

| phase | 含义 | 正常下一步 |
|---|---|---|
| `accepted` | 签名验证完成，任务及原始 BTC tx 已保存 | 广播或查重 |
| `btc_broadcasting` | 广播已尝试，结果可能未知 | 按本地计算 txid 查询 |
| `btc_pending` | BTC 已可观察，等待确认策略 | 获取 SPV |
| `proof_pending` | BTC 条件满足，等待合约可用证明 | CKB 最终化 |
| `ckb_ready` | 完整 CKB 已签名并持久化 | 广播 |
| `ckb_pending` | CKB 已发送，等待上链 | 观察 committed |
| `ckb_committed` | CKB 已在区块中 | 两链确认与锚点复核 |
| `confirmed` | 达到配置的两链确认策略 | 持续对账 |
| `needs_attention` | 自动推进受阻或发生冲突 | 运维恢复，保留恢复材料 |
| `failed` | 确定且不可继续的失败 | 查询原因；不再自动重发 |

`confirmed` 表示策略确认，不表示数学不可逆。配置 `btc_confirmations_for_proof`、`btc_confirmations_for_success`、`ckb_confirmations_for_success`，数值不得低于实际合约要求；启动时验证配置。索引收录通过独立 `indexer.resolution` 展示，不作为代付交易的成功门槛。

重试作为独立调度属性 `next_retry_at / attempt_count / last_error`，不为每个临时错误增加业务阶段。`resume_phase` 记录人工恢复前的位置；所有变化追加事件，状态版本 CAS 防止并行 worker 写回过期结论。

| 场景 | 处理规则 |
|---|---|
| 广播超时 | 本地先算 hash；按 hash 查询后重复发送相同字节，不能生成另一笔资产计划 |
| Worker 崩溃 | 租约到期后从已持久化阶段继续；广播副作用采用至少一次语义 |
| BTC mempool 长期不可见 | 查原输入 spender、其他健康数据源及区块；未确定前不释放资源、不标失败 |
| BTC 被其他交易双花 | 保存 spender 与证据；先 `needs_attention`，确认不可恢复后才 `failed` |
| BTC RBF / txid 改变 | 首期不自动支持替换；即使客户端未主动开启 RBF，也不能假设不会被替换。相同 commitment 的替换也需重新验证全部映射和生成 proof，后续以显式 replacement 流程实现 |
| CKB 手续费不足 / 代付 cell 冲突 | 在确认旧 attempt 不会冲突执行的前提下，仅重建未承诺费用后缀、重签并记录新 hash；所有历史 hash 继续观察 |
| CKB input 已被消费 | 查询消费交易，比较 commitment 与输出；等价完成则收录证据，非等价则冲突告警 |
| 证明或 light client 落后 | 保持 `proof_pending`，退避重试，不要求用户重新转 BTC |
| CKB 重组 | 按 block hash 发现，回到 pending 或重新广播；重新核验 inputs、BTC 和 proof |
| BTC 重组 | 作废旧 proof，暂停 CKB 广播；若 CKB 已 committed，进入 `needs_attention` 并隔离受影响资产，不能声称可以自动撤销 CKB |
| indexer 停滞或重组报错 | 停新计划、保留已有任务推进能力；不把空查询当成资产消失 |

计划的 `expired/cancelled` 只撤销服务承诺，并不能撤销已交给用户的 BTC 交易模板。过期计划保留 txid/输入监测窗口；发现迟到广播时建立恢复事件并人工介入，不自动重用旧代付授权。提交与到期清理在同一行锁下竞争，已接受提交不可被清理。明确告知应用：只签署有效计划，并立即提交。

## 9. 持久化与事务边界

| 表 | 关键内容与约束 |
|---|---|
| `plans` | app_id、network、intent、digest、virtual_tx、PSBT、快照、模板版本、expires_at、status |
| `transactions` | plan_id 唯一、app_id、phase、version、resume_phase、next_retry_at |
| `chain_attempts` | transaction_id、chain、attempt_no、完整原始签名交易、hash、广播结果；保留所有尝试 |
| `chain_observations` | hash、source、observed_at、status、height、block_hash、confirmations |
| `resource_reservations` | network、chain、outpoint、owner、state；有效预留部分唯一索引 |
| `sponsorships` | policy_version、授权上限、预留/实际费用、账期、关联计划/任务；原子额度约束 |
| `transaction_events` | transaction_id、单调 sequence、前后状态、原因、证据引用；追加写 |
| `jobs` | kind、owner_id、去重键、run_at、lease_until、attempts；持久调度 |
| `idempotency_keys` | app_id、route、key 唯一，request_digest、响应或进行中资源指针 |

创建计划可以先登记 `building` 记录并释放数据库事务，再查询网络；取得快照后短事务锁定所有资源和预算并转为 ready。网络调用不持有长数据库锁。按稳定 outpoint 顺序加锁，冲突后有限次重选。

提交的一个数据库事务包含：幂等判断、锁定计划、检查有效期与摘要、把资源转移给任务、写原始 BTC 交易、写广播 job、写 accepted 事件。事务提交后才允许网络广播。CKB 同理：先写已签 attempt，再广播。

worker 通过 `FOR UPDATE SKIP LOCKED` 领取 job；租约只保护处理权，不决定资产是否可解锁。定期扫描器补齐停滞任务和丢失调度。数据库恢复后按已知两链 hash 与输入重新对账，未完成对账前禁止复用代付 cell。

资源结算区分「已花费」和「可释放」：观察到输入在目标交易中确认后标为 consumed，不能放回可用池；达到成功策略后按实际矿工费结算授权、退回未使用预算，并在找零满足确认策略后将其纳入代付池。确定失败的任务也必须逐个核对所有 attempt 和输入的链上去向，只有确认未使用且不存在待生效签名交易的资源才能释放。重组后先隔离相关输入和找零并冲正账本记录，再对账恢复，不能靠租约过期解锁。

## 10. BTC 接口与公共查询

面向上层提供稳定的白名单语义：地址 UTXO、交易详情/原始交易/状态、outspend、推荐费率、tip。路径和参数见第 13 节 HTTP 接口草案。本层直接调用 BTC adapter，不要求 rgbpp-indexer 增加代理接口。

内部先支持 Esplora；Blockbook 的能力差异在 adapter 中处理。响应统一 DTO，保留 provider、observed_at、stale 和可空字段；无法解析 spender 时返回 unknown，不能返回 unspent。原始交易使用可验证的 raw hex，不以供应商私有 JSON 代替。

不可变 raw tx 可长期缓存；UTXO、mempool 状态、费率短缓存；确认信息必须附 block hash。交易规划与广播前校验绕过普通查询缓存。供应商切换时不拼接互相矛盾的观察，矛盾期间停止相关花费并重新取证。

统一处理超时、请求体大小、速率与分页上限；禁止任意 host/path 转发。首期 BTC 广播只经计划提交路径开放，以确保恢复资料已保存。以后若加入独立广播接口，必须明确它不自动创建 RGB++ 代付任务。

## 11. 部署与可观测性

部署单元：API、worker、PostgreSQL、受限签名服务；外部依赖为 rgbpp-indexer、CKB node/rich indexer、BTC backend 与 SPV provider。单一部署绑定一组 BTC/CKB 网络，所有持久键仍包含 network，防止跨网络混用。

配置按环境提供节点 URL、网络、合约 code hash/config cell/deps、模板版本、确认策略、代付策略、队列并发和超时。启动校验 genesis/网络和合约部署一致性。API 鉴权区分公共读、应用计划/提交、运维恢复；transaction_id 不能替代所有权校验。预算可按应用或用户细分，但客户端不能自行指定可信 app_id。

`/health` 表示进程存活，`/ready` 表示请求所需依赖和配置满足条件；可在只读可用时关闭交易创建。已广播任务使用恢复专用预算和 worker 并发，避免新请求抢占全部代付与证明容量。

指标至少包括：各阶段数量和最老等待时长、BTC→CKB 延迟、SPV 落后、广播未知结果数、重试原因、代付池可用/预留容量、额度使用、确认回退、indexer target 差距。日志关联 app_id、plan_id、transaction_id 与 attempt hash，不记录私钥或完整敏感请求。原始交易和恢复材料随数据库备份，确认后仍按明确保留策略可取回。

## 12. 实施顺序与验收

1. **协议适配验证**：锁定 CCC 与 BTC 库版本、目标 RGB++/SPV 部署；用已有真实 commitment 向量做交叉验证，跑通真实 proof 解锁和受限代付签名。未通过之前，不开放 BTC 主网签名计划。
2. **查询与规划**：连接 indexer OpenAPI，完成同步门禁、绑定闭包、资产守恒、PSBT 与可读摘要、幂等和资源预留。先实现单资产、单接收人，再扩展多接收人。
3. **交易闭环**：BTC 提交/广播、证明等待、CKB 最终化/代付/广播、状态查询、事件和恢复导出，在测试网完成确认。
4. **可靠性验收**：进程在每个广播边界崩溃、供应商超时、预算竞争、同输入竞争、两链重组、迟到提交与冲突广播；确认既不丢任务，也不重复扣费。
5. **后续能力**：受控 RBF/CPFP、用户补容量、容量补贴、Spore、Leap、webhook。Webhook 需持久事件、签名、重试和去重，首期轮询已能形成闭环。

核心测试应覆盖：

- commitment placeholder 与 txid 字节序的真实向量；CCC 补费前后 commitment 不变。
- 同一 seal 多 cell / 多资产闭包，未知资产拒绝，BTC 费用 UTXO 携带资产时拒绝。
- xUDT 数量 bigint 守恒、capacity 拆分不足、找零低于占用容量及费用上限。
- 篡改 PSBT 的接收人、vout、输入、commitment、sighash、找零或摘要均被拒绝。
- 同 key 同请求返回相同资源，不同请求 409；并发计划不能预留同一输入或超额预算。
- 广播成功但响应丢失、广播后数据库写回失败、worker 重启，只重放同一 raw tx。
- indexer 返回空/unknown/above-lag 时，查询与交易状态保持准确且不错误释放输入。
- BTC 已确认但 proof 未就绪，服务持续等待；两链重组不会仍返回无条件成功。

尚需部署阶段确定的参数是具体合约/证明服务、CCC 固定版本、钱包脚本支持矩阵、确认数和代付额度。这些以配置和能力探测解决；本设计不把尚未验证的 SDK 方法或外部能力写成已实现功能。

## 13. HTTP 接口草案

以下路径均为 gateway 拟议的新接口，尚未实现，不能与 rgbpp-indexer 已有接口混淆。

### 13.1 通用约定

- 基路径 `/v1`；一套服务绑定一组 BTC/CKB 网络，`GET /v1/capabilities` 返回网络、支持的模板、脚本类型、代付模式、确认策略及请求大小限制。
- API key 识别应用；钱包端通过应用后端或短期令牌调用，不把应用长期密钥交给浏览器。查询/提交任务严格限制为所属应用。
- 金额、capacity、satoshi 及费率用十进制字符串；amount 不带 decimals 换算。CKB hash 使用 `0x`，BTC txid 使用无前缀展示序 hex。时间使用 RFC 3339 UTC。
- 创建计划、提交交易均要求 `Idempotency-Key`。作用域为应用 + 路由 + key；相同规范化请求返回同一资源，不同内容返回 409。服务公布保留时间，且不短于计划和任务去重所需周期。
- 错误结构 `{ "error": { "code": "...", "message": "...", "retryable": false, "details": {} }, "request_id": "..." }`。限流/暂时不可用可携带 `Retry-After`。
- 交易准备类依赖不可用时返回明确错误，不用空数组表示「资产不存在」。

### 13.2 接口一览

| 方法与路径 | 功能 | 正常响应 |
|---|---|---|
| `GET /health`、`GET /ready` | 存活与就绪 | 200 / 503 |
| `GET /v1/capabilities` | 网络、模板、代付能力 | 200 |
| `GET /v1/rgbpp/assets?btc_address=...` | 地址持仓，映射 indexer 地址查询 | 200，附同步状态 |
| `GET /v1/rgbpp/balances?btc_address=...` | 默认不包含 pending 的余额 | 200 |
| `GET /v1/rgbpp/activity?btc_address=...&cursor=...` | 地址资产历史，透传游标语义 | 200 |
| `GET /v1/rgbpp/transactions/{btc_txid}` | indexer 跨链观察，允许查询服务外交易 | 200，含原 resolution |
| `POST /v1/transaction-plans` | 校验、预留、生成交易计划 | 201 |
| `GET /v1/transaction-plans/{plan_id}` | 读取计划与有效期 | 200 |
| `POST /v1/transaction-plans/{plan_id}/cancel` | 取消尚未提交的计划 | 200；已经提交返回 409 |
| `POST /v1/transactions` | 接收签名并登记持久化任务 | 202，附 Location |
| `GET /v1/transactions/{transaction_id}` | 本服务交易全过程 | 200 |
| `GET /v1/transactions?plan_id=...` | 丢失响应后的资源定位 | 200，仅当前应用 |
| `GET /v1/transactions/{transaction_id}/events?after=...` | 单调序号增量事件 | 200 |
| `GET /v1/transactions/{transaction_id}/recovery-bundle` | 导出恢复所需原始材料 | 200，仅所有者 |

分页列表提供 limit 上限。历史使用上游游标；当前 indexer 地址持仓和余额接口没有分页参数，gateway 保留完整结果语义并限制响应大小，超过限制返回明确错误，不能静默截断。内部选币对支持分页的上游必须遍历完整候选集，不能只拿首屏。查询返回 `source_status`，包含 indexer 的 indexed_to、target、chain_tip、updated_at 与 stale，不把它们冒充为同一原子快照。

### 13.3 创建计划

`POST /v1/transaction-plans`，以下为结构示例；尖括号是占位符，不是可执行请求。

```json
{
  "kind": "xudt_transfer",
  "network": "testnet",
  "from_btc_address": "<sender-address>",
  "asset_type_hash": "0x<64-hex>",
  "recipients": [
    { "btc_address": "<recipient-address>", "amount": "100000000" }
  ],
  "asset_change_btc_address": "<sender-change-address>",
  "btc_change_address": "<btc-change-address>",
  "btc_funding_outpoints": ["<64-hex-txid>:0"],
  "funding_assets_checked": true,
  "fees": {
    "btc_fee_rate_sat_vb": "5",
    "max_btc_fee_sats": "3000",
    "ckb_mode": "sponsored_fee_only"
  }
}
```

`funding_assets_checked` 表示调用方已筛除其他 BTC 资产，不豁免 gateway 自己检查 RGB++ 绑定；服务不能仅凭这个布尔值把未知 RGB++ 状态当作安全输入。接收地址和找零地址均按网络和脚本白名单校验；服务以实际 input script 验证控制关系，不仅相信 from 地址字段。

成功响应包含：

```json
{
  "plan_id": "pl_<id>",
  "status": "ready",
  "plan_digest": "0x<digest>",
  "expires_at": "2026-11-11T12:10:00Z",
  "signing": {
    "format": "psbt",
    "psbt_base64": "<base64>",
    "allowed_changes": ["signatures_only"]
  },
  "summary": {
    "asset_type_hash": "0x<64-hex>",
    "transfers": [{ "btc_address": "<recipient-address>", "amount": "100000000" }],
    "asset_change": [],
    "carried_assets": [],
    "btc_fee_sats": "1200",
    "btc_change_sats": "8800",
    "ckb_miner_fee_estimate_shannons": "1500",
    "ckb_sponsor_fee_cap_shannons": "10000",
    "ckb_capacity_subsidy_shannons": "0"
  },
  "protocol": {
    "template_version": "xudt-btc-transfer-v1",
    "deployment_id": "<configured-deployment>",
    "commitment": "0x<64-hex>",
    "input_count": 1,
    "output_count": 1
  }
}
```

示例费用仅演示单位，不是报价或默认参数。实际响应还应包含选中 BTC/CKB outpoint、完整 BTC output 摘要、绑定映射、capacity 分配以及可导出的虚拟 CKB 交易。`carried_assets` 呈现同一 seal 上被一起搬运的其他资产，钱包确认页不能隐藏它们。

首期纯手续费代付无法覆盖输出 cell 的新增容量。出现缺口时返回 422 `CAPACITY_REQUIRED`，details 中给出 `required_additional_shannons`，在用户签 BTC 前中止。无未花费资源可预留时返回 409 `INPUT_RESERVED` 或明确的余额不足错误。

### 13.4 提交签名

`POST /v1/transactions`：

```json
{
  "plan_id": "pl_<id>",
  "plan_digest": "0x<digest>",
  "signed_psbt_base64": "<signed-psbt>"
}
```

服务完成所有签名/输入脚本校验和最终化，逐字段比对 unsigned transaction，计算 txid，并再次校验输入状态和计划有效期。原始交易与持久化广播任务保存成功后才返回：

```json
{
  "transaction_id": "tx_<id>",
  "plan_id": "pl_<id>",
  "phase": "accepted",
  "btc_txid": "<64-hex>",
  "status_url": "/v1/transactions/tx_<id>"
}
```

同一 plan 只能有一个业务 transaction。不同幂等 key 重复提交同一份有效签名材料仍返回原任务；同一 plan 提交不同签名字节时，不在原任务上静默替换，返回 409 并提供原任务位置。HTTP 202 不保证广播成功；用户以状态查询为准。

计划取消或到期后返回 409 `PLAN_NOT_ACTIVE`，不能要求客户端继续广播旧模板。若实际 BTC 已在链上，按第 8 节的迟到广播恢复规则处理。

### 13.5 状态查询

`GET /v1/transactions/{transaction_id}` 示例：

```json
{
  "transaction_id": "tx_<id>",
  "plan_id": "pl_<id>",
  "phase": "proof_pending",
  "version": 7,
  "updated_at": "2026-11-11T12:30:00Z",
  "btc": {
    "txid": "<64-hex>",
    "status": "confirmed",
    "block_height": 100000,
    "block_hash": "<64-hex>",
    "confirmations": 6,
    "observed_at": "2026-11-11T12:29:59Z",
    "stale": false
  },
  "proof": { "status": "waiting_light_client" },
  "ckb": { "tx_hash": null, "status": "not_submitted", "confirmations": 0 },
  "indexer": { "resolution": { "state": "awaiting_ckb", "btc_confirmed": true, "btc_height": 100000 } },
  "sponsorship": { "status": "reserved", "actual_fee_shannons": null },
  "retry": { "next_retry_at": "2026-11-11T12:30:30Z", "last_error_code": null },
  "action_required": null
}
```

确认数是示意值。BTC/CKB/proof/indexer 的观测时间分别记录，不假定同时更新。`action_required` 为可空结构，包含责任方 `user/operator`、原因及允许动作；例如费用授权不足交给 operator，不让用户再次发送资产。历史 CKB attempt hash 通过详情扩展字段返回，不能只保留最后一个。

事件接口返回 `events[{sequence, occurred_at, type, phase, reason}]` 与 `next_cursor`。客户端按 sequence 去重；确认回退也必须作为新事件出现。业务成功用 `phase=confirmed`，不要用 `btc.status=confirmed` 或 indexer 的 `indexed` 判断整个流程成功。

### 13.6 BTC 查询白名单

| Gateway 路径 | Esplora 上游语义 | 标准响应 |
|---|---|---|
| `GET /v1/btc/addresses/{address}/utxos` | `/address/:address/utxo` | txid、vout、value_sats、status、block anchor |
| `GET /v1/btc/transactions/{txid}` | `/tx/:txid` | inputs、outputs、fee_sats、size/vsize（可取得时）、status |
| `GET /v1/btc/transactions/{txid}/hex` | `/tx/:txid/hex` | `{hex}`，校验解码 hash |
| `GET /v1/btc/transactions/{txid}/status` | `/tx/:txid/status` | seen、confirmed、height、block_hash、observed_at |
| `GET /v1/btc/transactions/{txid}/outspends` | `/tx/:txid/outspends` | 每个 vout 的 unspent / spent / unknown 及 spender |
| `GET /v1/btc/fee-estimates` | `/fee-estimates` | target_blocks → fee_rate_sat_vb |
| `GET /v1/btc/tip` | tip height 与 tip hash | 高度、hash、观测时间；读取期间变化则重取 |

以上映射依据 [Esplora 官方 API](https://github.com/Blockstream/esplora/blob/master/API.md)，实施时通过目标供应商契约测试固定；不同供应商不保证所有字段都能取得。统一响应附 `provider / observed_at / stale`，未确认交易的 block 字段为 null。upstream 不支持的能力返回 `UPSTREAM_CAPABILITY_UNAVAILABLE`，不能编造值。

BTC 原始查询里的 UTXO 是链上未花费输出，不直接等于「可安全用于钱包费用的普通币」；RGB++ 规划仍需独立资产筛查。读取交易未找到可以返回 404，响应必须区别 `BTC_TX_NOT_FOUND` 与上游超时/未知。

### 13.7 错误与调用方动作

| HTTP / code | 含义 | 调用方动作 |
|---|---|---|
| 400 `INVALID_REQUEST` | 格式、金额或网络不合法 | 修改请求 |
| 401 / 403 | 身份或资源权限不足 | 修正授权 |
| 409 `IDEMPOTENCY_CONFLICT` | 相同 key 的请求内容不同 | 查询原请求，使用新 key 发起新意图 |
| 409 `INPUT_RESERVED` / `INPUT_CHANGED` | 并发占用或快照变化 | 重新选资产并创建新计划 |
| 409 `PLAN_NOT_ACTIVE` | 计划过期、取消或不再可提交 | 获取状态，不广播旧模板 |
| 422 `UNSUPPORTED_ASSET` | 含未支持的资产或脚本 | 选择支持的资产集合 |
| 422 `CAPACITY_REQUIRED` | 输出容量不足 | 调整转账结构 |
| 422 `SIGNED_TX_MISMATCH` | 钱包修改冻结内容或签名不合法 | 重新检查签名流程 |
| 429 `RATE_LIMITED` | 请求过多 | 按 Retry-After 重试 |
| 503 `INDEXER_NOT_READY` | 索引同步或观察不满足规划条件 | 等待；不能解释为零余额 |
| 503 `SPONSOR_UNAVAILABLE` | 可用预算或 cell 池不足 | 稍后创建计划；已提交任务保留授权 |
| 502 / 503 `UPSTREAM_UNAVAILABLE` | 外部服务错误或超时 | 幂等重试 |

异步链上错误以 transaction 的 phase、retry 和事件呈现，不改写已经返回的提交结果。人工恢复接口仅面向运维，动作必须绑定 transaction_id、状态版本、操作者及审计原因；不得允许通过「重试」修改被冻结的资产意图。

# astra · rgbpp-gateway 设计审查

审查日期：2026-11-11。对象：用户粘贴的设计稿，与当前 [fable-design.md](fable-design.md) 内容一致。此次只审查并提出修订建议，没有修改原设计。

结论：架构分层可以保留，但存在会阻断交易闭环的确定性错误，以及广播、重组、自动认领之间的状态缺口。以下 P1 应在开放真实资金交易前修正。P2 是需要纳入实现契约的缺项。

## P1：应先修正的闭环问题

### 1. self_funded 在 commitment 冻结后扣减输出容量，导致承诺失效

位置：§7.5，第 464 行；关联 §5.1、§9.4。

当前路径是构造时承诺找零 cell，BTC 确认后再调用 `completeFeeChangeToOutput` 扣费。找零资产 cell 的 capacity 已在 commitment 中，定稿时扣除任何数量都会改变摘要。「预留手续费」只有落实为计算 commitment 前确定的输出容量才有效，保存 fee_mode 并不能解决。

建议 P1 先关闭自动 self_funded 回退，代付不可用则在创建阶段拒绝。若保留自付模式，必须在构造时固定扣费和最终承诺输出，之后不能从承诺区动态扣费；动态补费必须来自协议允许的非承诺部分。没有资产找零的全额转账也必须有明确路径。

依据：本地 [commitment 编码说明](../../rgbpp-indexer/docs/commitments.md)；[RGB++ 合约设计](https://github.com/utxostack/RGBPlusPlus-design/blob/main/docs/lockscript-design-prd-en.md) 的承诺前缀规则。

### 2. CKB 广播后才记录 attempt，且失败就释放 fee cell，存在并发双花窗口

位置：§7.3，第 446–448 行；§10 的 `ckb_attempts`。

节点接收交易但响应丢失时，`sendTransaction` 抛错，按现规则会释放 cell。另一 worker 随即用它签第二笔交易；第一笔仍可能上链。服务崩溃发生在发送与记录之间，也会丢失精确的签名交易和 attempt。现有表结构只有 hash 等元数据，没有完整已签 CKB 交易。

补充严格顺序：签名 → 持久化完整 signed transaction、hash、输入预留与广播任务 → 提交数据库事务 → 广播 → 记录观察。超时表示结果未知，先按 hash 对账、必要时重播同一字节；不能释放输入。仅在确认没有可生效的已签/已广播 attempt 后释放。旧 attempt 必须一直可查询，新 attempt 不能覆盖其记录。

### 3. 在 paymaster 签名之前执行 estimateCycles，会把正常交易判为脚本失败

位置：§7.3，第 445–446 行。

此时交易已经加入普通 paymaster 输入，但尚未具备有效的锁组签名。标准 CKB `estimate_cycles` 会运行 lock script，未签名或占位签名不能通过验证；随后按 §6.4 又会进入 failed。它也不是完整的交易池准入校验。

应先补齐 witness、计算费用并检查不变量，再签名，然后对最终已签交易执行 cycles 检查并验证实际费用/大小，持久化后广播。需要修正交易时重新检查并签名。如果特定 CCC 版本提供跳过签名检查的模拟路径，必须显式区分，不能把它当作最终解锁验证。

依据：[CKB RPC estimate_cycles 文档](https://github.com/nervosnetwork/ckb/blob/develop/rpc/README.md#method-estimate_cycles)。具体 CCC 固定版本的封装尚需契约测试。

### 4. 自动认领与 RBF 仅比较 commitment，不能证明 BTC 收款输出符合原意图

位置：§6.3，第 376–382 行；§9.5 广播钩子。

commitment 约束 CKB 输出中的 BTC vout，但不承诺对应 BTC 输出的收款 script 和 satoshi 金额。同一 commitment 可以出现在输出收款人不同的 BTC 交易中。因此直接认领可能让记录仍显示原收款人，实际 RGB++ 资产却绑定到不同地址；新增 BTC 输入若带其他资产，还会造成资产遗漏。

submit、仅 txid 提交、自动发现、广播钩子、RBF 必须共用验证器。验证完整绑定输入集合、承诺输出的 vout/script/value、网络、允许的 sighash 和 BTC 费用上限。RBF 另定义可变字段：例如只允许已验证的普通费用输入与普通找零变化；不能移动资产绑定输出。替换交易的所有新增输入重做资产检查。

「换绑没有代价」只在 CKB 尚未最终化且没有生效 attempt 的受限阶段成立。已有 CKB attempt 时必须失效旧 proof、停广播并对账；CKB 已 committed 后出现不同 BTC txid 属于跨链恢复事件，不能直接换绑。

### 5. expired/cancelled 被当作终态，违背迟到广播自动恢复承诺

位置：§5.9、§6.1–6.2、§9.3 cancel。

取消或过期不能撤销钱包持有的可签名 PSBT/已签 raw tx。文档说取消后会被自动认领纠正，但 worker 只处理活动状态，expired/cancelled 没有监测路径。用户取消后广播，交易会停在 pending_ckb；原资源还可能已被新计划复用。

补充取消/过期记录的保留与迟到广播监测，定义 `late_broadcast / needs_attention` 恢复入口，以及与新计划发生冲突时的处理。取消、到期清理、提交必须在同一行锁或版本 CAS 下竞争。已持久化待广播原始交易的记录，不得因数据源暂时看不到它而过期。

### 6. 后续阶段不复核 BTC 链锚点，completed 也不能保证跨链结算

位置：§6.2 的 step 表、§6.5、第 400–401 行；§9.3 的终态说明。

ckb_pending 只查 CKB attempt，ckb_committed 只等 indexer，completed 停止处理。BTC 若在这些阶段重组，设计没有持续发现路径；CKB 的 REORG_LAG 仅保护 CKB 观察，不能证明 BTC 仍在主链。保留 raw tx 并重播也无法恢复已经被另一条 BTC 主链交易花掉的输入。

每阶段保存并核对 BTC/CKB 的 block hash 和高度；广播 CKB 前重新确认 BTC 锚点与 proof。成功条件至少包含当前 BTC 确认策略、CKB 确认策略、实际完成交易匹配，索引进度独立展示。completed 后仍需要对账或明确的监测期限与异常入口。

CKB 已上链而 BTC 发生不可恢复冲突时进入 `needs_attention`，隔离相关输出和依赖任务，不能承诺自动回滚 CKB。§5.3 允许本地覆盖层输出立即被下一笔消费，还需要记录父子依赖及父交易重组后的传播处理。mempool 中冲突也不能直接当作不可逆资产损失。

### 7. P1 无条件搬运 Spore/未知随行资产，但相应脚本处理被排到 P3

位置：§5.3，第 210 行；§5.8 和 §14。

输入 seal 上附带 Spore 或未知 type 时，「原样输出」并不自动满足其脚本要求；依赖和 witness 仍需正确构造。按当前顺序，可能先让用户广播 BTC，再到最终 CKB 模拟时才发现缺少支持，资产进入不可自动完成状态。

创建 PSBT 前对完整 seal 闭包执行能力白名单检查。只支持标准 xUDT 的 P1，必须拒绝含未支持随行资产的 seal；不能静默忽略，也不能承诺未来 P3 再处理。若允许 Spore 随行，其必要能力就已经属于 P1。

同一阶段还应检查承诺长度 u8 上限、最终 witness 的保守大小、交易大小/cycles/dep 数量和费率上限，避免 BTC 已提交后才发现 CKB 交易根本装不下。真实 proof 尚不可得时，使用目标部署的可验证上界，而非假设证明无限小。

### 8. 代付额度没有创建时的持久授权，并发和等待期间无法兑现报价

位置：§7.5、§9.4、§10 ledger。

已付费用聚合只能回答过去花了多少，不能为多个已签待确认任务预留额度。两个请求可同时读到剩余额度并都得到 sponsored；BTC 确认后若严格执行限额，其中一笔会卡住；若全部执行则突破限额。跨日或策略调整也没有处理。

构造时原子保存 policy_version、单笔授权上限、所属账期、预留额度；以「已结算 + 有效预留」判断剩余额度，并在数据库中串行化同一预算的竞争。未提交到期可释放，已接受/已广播任务延续原授权，完成后按实际费用结算并退回差额。fee cell 可延迟租用，但这不等于费用授权也能延迟决定。

### 9. findCellsByLock 被当作 tip 完整视图，缺少 rich indexer 同步门禁

位置：§5.3、§5.6 第 3 项。

按 lock 搜索依赖 CKB 的索引查询能力，不等于节点直接证明「这个 lock 没有其他 live cell」。rich indexer 自身滞后时，返回空仍会漏掉刚绑定的 cell；`getCellLive` 只能验证已经发现的输入，无法发现遗漏者。

检查 rich indexer 自身 tip 与 CKB node tip，读取精确 lock 的全部分页并复核锚点。同步未知、读取失败或分页不完整时按 unknown 处理，不将其选为普通费用币。提交前重查闭包与 BTC outspend，并说明最后检查到广播之间仍有链上竞争，不能承诺绝对安全。

## P2：应补入实现契约的缺项

| 编号 | 位置 | 问题与补充建议 |
|---|---|---|
| 10 | §5.5、§9.3 响应 | 全额转账没有资产找零时，多余 capacity 没有去向规则。明确返回用户的 capacity 输出或经用户同意分配给收款输出，不能自动归 paymaster。响应示例只有 254 CKB 输入，却有 3×254 CKB 输出并声称补贴为 0，按容量中性规则不可成立；修正示例或增加输入。 |
| 11 | §5.9、§10 | 资源按 CKB cell 与 BTC fee UTXO 分表预留，缺少 BTC outpoint 在「seal 输入/普通费用输入」之间的全局互斥；不同 CKB cell 也可能共用 seal。使用统一 network/chain/outpoint 的有效预留约束，所有角色共用；活动状态字段应在同一预留表中，不能假定 PostgreSQL 部分索引能按父表 state 过滤。 |
| 12 | §6.2 | 外部 RPC 与状态迁移放在同一个持锁事务中会长期占连接；worker 崩溃时「领取时写入」也随未提交事务回滚。分离短事务领取/租约、外部操作、版本 CAS 写回；使用 fencing/version 防止过期 worker 写回或重复推进。 |
| 13 | §5.7、§9.3 | 幂等 key 没有 request digest 冲突规则，且是可选字段。创建要求 key，同 key 不同请求返回 409；submit 校验 version/locktime/sequence、输入元数据、签名有效性和允许的 sighash，而非仅签名是否齐全。广播未知时不能返回声称已观察到的 btc_pending，应持久化 submission 状态并返回 202。 |
| 14 | §8、§9.5 | `only_non_rgbpp=true` 会返回当前未发现但实际上有绑定的 UTXO，与过滤器名称形成危险误导。改为 bound/unbound/unknown 加 observed_at、检查覆盖范围；保守过滤排除 unknown。另明确这不排除 Ordinals/Runes，普通费用输入需由应用提供经过其他资产筛查的候选，或增加相应数据源。 |
| 15 | §2.3、§13 | blocks_behind 包含正常 REORG_LAG，阈值应针对 target-indexed_to，并检查 updated_at 与 null。`/status` 当前没有 protocol code_hash，不能实现文中声称的 code hash 互相核对；部署时用共享 manifest/配置校验或新增能力端点，不应假定现有 API 已提供。 |
| 16 | §5.1、§5.3、§9.3 | 一处规定每个 RGB++ 输出独占 k+1 vout，另一处规定所有随行 cell 绑定同一找零 vout，二者不一致。把 `ckb_output_index → btc_vout` 作为持久化显式映射，明确允许一对一还是多对一；承诺前缀还必须覆盖所有带 type 的输入，不能只写输出。 |
| 17 | §6.6、§7.4 | TimeLockUnlocker 也需要任务持久化、attempt、幂等、广播未知与重组处理，不能只有三个 settlement 状态。解锁必须保留协议要求的输入/输出同索引对应关系。此路径没有新的 BTC commitment，应使用单独的代付校验模板，不能无条件执行 §7.4 第 5 条。 |
| 18 | §12、§5.9 | API key 只证明应用身份，不能证明传入 BTC 地址属于调用者。应用可持续创建别人地址的 built 交易，TTL 到期再续占。补充地址控制证明或经过授权的应用/地址绑定，并同时限制应用与地址的预留量。 |
| 19 | §4、§13 | 只写 core 1.23、dev 分支及预览分支不足以复现。固定精确包版本、commit SHA、依赖完整性、目标合约 manifest；做 CCC 方法签名、RPC 格式转换方向、P2TR x-only internal key 与地址匹配的适配测试。配置中还应明确 hash_type、dep_type、BTC time lock/config/SPV 网络参数。 |
| 20 | §8、§9.5 | 可长期缓存的是不可变原始交易字节，不是 confirmed/status/区块归属。各观察附 block hash 与 observed_at；重组时失效确认缓存。不同上游费率等级需定义目标块数映射，缺字段不伪造。 |

## 建议替换的关键顺序

1. **构造**：同步与网络门禁 → 获取完整绑定闭包 → 检查所有资产模板及大小/容量约束 → 冻结资产输出和 BTC 映射 → 原子预留资源及代付授权 → 持久化 → 返回 PSBT。
2. **提交**：共用验证器校验完整交易 → 锁定任务/校验状态版本 → 持久化 raw BTC 与广播任务 → 广播 → 按 txid 确认结果。未知结果进入重试，不撤销已经持久化的提交。
3. **CKB 定稿**：复核 BTC 区块锚点 → 获取可被目标合约验证的 proof/deps → 构造 witness 和费用后缀 → 不变量检查 → 签名 → 模拟最终交易 → 持久化 signed attempt 和资源占用 → 广播。
4. **恢复**：所有阶段持续复核双链证据；旧 attempt、迟到广播、重组和外部等价完成均通过同一对账机制处理。worker 租约与资金占用生命周期分开。

## 最小验收用例

| 用例 | 期望 |
|---|---|
| 自付模式定稿扣费 | commitment 与 BTC 承诺保持一致；不能签完才修改承诺输出 |
| CKB 节点接收后断开连接 | signed attempt 可恢复，fee cell 不会租给其他任务 |
| 取消/过期后钱包才广播 | 能发现并进入明确恢复流程，不永久停留在取消状态 |
| 相同 commitment、BTC 收款 script 改变 | 不被认领为原业务成功 |
| RBF 增加一个携带资产的输入 | 拒绝自动继续，并提示资产风险 |
| CKB pending/committed/completed 时 BTC 重组 | 能检测，暂停不安全推进，产生对账事件 |
| P1 xUDT 的 seal 携带 Spore | 返回 PSBT 前拒绝，或明确已实现完整 Spore 随行支持 |
| 两笔请求竞争最后一份代付额度 | 只有一笔获得授权，另一笔在 BTC 签名前收到明确错误 |
| rich indexer 落后而 rgbpp-indexer 状态正常 | 不能把候选认定为无绑定费用币 |
| 全额转账带额外 capacity | 用户剩余容量去向明确且满足代付不变量 |
| worker 持锁期间被终止 | 领取事务、重试和资金占用均可恢复，无双重执行 |
| Unlocker 广播成功但响应丢失 | 不生成冲突解锁或重复结算费用 |

## 核查范围与限制

已核对当前 indexer OpenAPI、README 与 commitment 文档，以及 RGB++ 协议文档和 CKB estimate_cycles 语义。本次没有运行实现测试：被审查对象仍是设计稿。

已确认 CCC 的 [rgbpp-sdk 分支存在 rgbpp 包](https://github.com/ckb-devrel/ccc/tree/rgbpp-sdk/packages/rgbpp)，不能因为主文档没有列出它就判定该能力不存在；本次未逐项验证预览包的具体方法签名。相关实现依赖列为版本锁定与契约测试事项，而非已确认 SDK 缺陷。

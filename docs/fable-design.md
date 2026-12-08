# rgbpp-gateway 架构与接口设计

> 状态：P1 已实现，实现状态与差异见 [implementation.md](implementation.md)。架构与取舍在 §1–§8，接口定义在 §9。
>
> 依据：`rgbpp-indexer/docs/openapi.json` 与其 README；`@ckb-ccc/core` 1.23.0（`ckb-ecofund/ccc` dev 分支，commit `0961763`）。
> CKB 侧只用 ccc，版本锁定方式见 §4。

## 1. 定位

rgbpp-gateway 是 RGB++ 应用面对的唯一后端。应用只做三件事：描述意图、让用户钱包签一个 PSBT、轮询结果。其余的事——选哪些 cell、算 commitment、等 BTC 确认、取 SPV 证明、付 CKB 手续费、把 CKB 交易送上链——都在 gateway 里完成。

四项职责：

| 职责 | 一句话 |
|---|---|
| 交易组装 | 把意图变成「CKB virtual tx + 未签名 PSBT」这一对同构交易 |
| 交易状态维护 | 从 PSBT 发出到两条链都达到确认策略，持续推进并对外给出唯一状态 |
| CKB 手续费代付 | 用 gateway 自己的 CKB cell 为最终 CKB 交易付费，用户不需要持有 CKB |
| BTC 接口透传 | UTXO、交易、广播、费率等查询，统一成一种形状对外 |

不做的事：

- **不持有任何 BTC 私钥**。gateway 只产出 PSBT，签名永远在用户钱包。
- **不索引链上状态**。资产归属、绑定关系、历史全部来自 rgbpp-indexer；gateway 的数据库只存自己经手的交易。
- **不做资产元数据**。indexer 明确不提供 `symbol` / `decimals`，gateway 首期也不提供（见 §15）。

它在技术栈中的位置相当于 btc-assets-api，差别有两处：索引换成了 rgbpp-indexer；交易组装从客户端 SDK 挪到了服务端。

## 2. 上游能力盘点

### 2.1 rgbpp-indexer 提供的，以及 gateway 怎么用

| indexer 接口 | gateway 用途 |
|---|---|
| `GET /v1/rgbpp/assets/by-btc-address/{address}`（默认 reconcile） | 组装时发现发送方可用的 RGB++ cell；对外原样透出 |
| `GET /v1/rgbpp/balance/by-btc-address/{address}` | 组装前的余额预检；对外原样透出 |
| `POST /v1/rgbpp/cells:batch` | 给一批 BTC UTXO 标注「是否绑定了 RGB++ cell」 |
| `GET /v1/rgbpp/cells/by-btc-txid/{txid}` | 找某笔 BTC 交易产生的 cell，含 BTC time lock cell |
| `GET /v1/rgbpp/transactions/{btc_txid}` | 跨链进度对账，`resolution` 能看到 lag 窗口之内；随状态一起对外展示，但不决定 gateway 的状态（§6.1） |
| `POST /v1/rgbpp/refresh`（`synchronous: true`） | 追问某个绑定 UTXO 是否已被花、被谁花 |
| `GET /v1/rgbpp/transitions/{ckb_tx_hash}` | 读 `commitment_status`，作为端到端自检 |
| `GET /status` | 判断索引是否追平，决定是否允许组装 |
| `GET /v1/anomalies` | 运维对账：`btc_spent_without_ckb` 里有没有 gateway 经手的交易 |
| `activity`、`assets`、`assets:batch`、`transitions` 等只读接口 | 原样透出，不加工 |

### 2.2 indexer 不提供、需要别的来源的

| 需要什么 | 来源 | 备注 |
|---|---|---|
| 地址的全部 UTXO、raw tx、广播、费率、区块高度 | BTC 数据源（Esplora / mempool.space / Blockbook） | 建议与 indexer 指向同一套后端，避免两边视图不一致 |
| SPV 证明与 SPV client cell | ckb-bitcoin-spv-service | **解锁 RGB++ lock 的硬依赖**，indexer 完全不涉及 |
| CKB tip 视图、live cell 内容、发交易、费率 | CKB 节点，经 `ccc.Client` | indexer 落后 tip `REORG_LAG` 个块，组装必须看 tip |
| 资产脚本的 cell dep | gateway 自己的配置 | indexer 的 `[[assets.*]]` 只有 code hash |

### 2.3 四条会影响设计的 indexer 语义

1. **`REORG_LAG` 窗口（默认 24 块，分钟级）**。窗口内已上链的 cell 在按地址查询时不可见。后果有两个方向：刚到账的 cell 选不到；刚绑定了 cell 的 UTXO 看起来是「普通 UTXO」。后者如果被当作手续费输入花掉，资产就丢了。§5.6 专门处理。
2. **空结果不等于没有**。同步期间 `assets/by-btc-address` 会返回 200 加空列表。gateway 在组装前检查 `/status`：`ckb.target − ckb.indexed_to` 超过阈值、`ckb.updated_at` 过旧、`target` 未知、或 `last_error` 非空，都直接回 `503 indexer_syncing`，不拿空列表当事实。门禁不用 `blocks_behind`，因为它包含了正常的 `REORG_LAG`，追平时也不为 0。只读查询在这种情况下仍然返回，但带陈旧标记。
3. **状态是派生的，且只有三种**。`live` / `pending_ckb` / `spent`。`time_locked` 在类型里存在但目前没有被派生，BTC time lock cell 会显示为 `live`。所以 time lock 是否到期由 gateway 自己按 BTC 确认数算。
4. **`live` 包含「BTC 侧还没观察过」**。派生规则里，绑定 UTXO 未花费和未观察都算 `live`。所以 `live` 只是候选资格，不是可花费的证明：选中的 cell 要另外向 BTC 数据源问一次 outspend，`unknown` 一律不进可花费集合。

## 3. 总体架构

```mermaid
flowchart LR
  App[RGB++ 应用] -->|HTTP| API

  subgraph GW[rgbpp-gateway]
    API[API 层<br/>鉴权 / 校验 / 限流]
    Builder[TxBuilder<br/>交易组装]
    Tracker[TxTracker<br/>状态机 worker]
    PM[Paymaster<br/>fee cell 池]
    Unlocker[TimeLockUnlocker]
    Proxy[BtcProxy<br/>透传 + 缓存]
    Proto[protocol<br/>RGB++ 原语]
    DB[(PostgreSQL)]
  end

  API --> Builder & Proxy
  API --> DB
  Builder --> Proto
  Tracker --> Proto & PM
  Unlocker --> PM
  Builder & Tracker & PM & Unlocker --> DB

  Builder & Tracker & API --> IDX[rgbpp-indexer]
  Builder & Tracker & Proxy --> BTC[BTC 数据源]
  Tracker & Unlocker --> SPV[SPV service]
  Builder & Tracker & PM & Unlocker -->|ccc.Client| CKB[CKB 节点]
```

**进程角色**。同一个镜像，`--role api | worker | all`。API 无状态，可水平扩。worker 之间靠 PostgreSQL 行锁（`FOR UPDATE SKIP LOCKED`）协调，可以跑多个，不需要选主。

**存储只用 PostgreSQL**，不引入 Redis。原因是 gateway 最重要的一条不变量——「PSBT 交给用户之前，对应的 CKB virtual tx 已经落盘」——需要和状态变更在同一个事务里，队列放在同一个库里才能做到。indexer 的 `btc_refresh_queue` 用的是同一种做法。

**技术栈**

| 层 | 选择 |
|---|---|
| 运行时 | Node.js LTS + TypeScript |
| CKB | `@ckb-ccc/shell`（core + udt + spore 的服务端聚合包）。CKB 侧只用 ccc，不引入 lumos 等已停止维护的旧 SDK |
| BTC | `bitcoinjs-lib` + `@bitcoinerlab/secp256k1`（只构造和校验，不签名） |
| HTTP | Fastify + TypeBox，OpenAPI 由路由定义生成并提交入库，CI 校验是否最新（与 indexer 的 `committed_spec_is_current` 同一思路） |
| indexer 客户端 | 由 `rgbpp-indexer/docs/openapi.json` 生成类型，契约漂移在编译期暴露 |
| DB | PostgreSQL，纯 SQL 迁移 |

**代码布局**

```
src/
  api/          路由、鉴权、请求校验、错误映射
  builder/      各交易类型的组装器（udt-transfer, udt-leap, spore-transfer …）
  tracker/      状态机、每个状态的 step 函数
  paymaster/    fee cell 池、定稿、签名前不变量检查
  unlocker/     BTC time lock 到期解锁
  protocol/     RGB++ 原语：lock args、commitment、unlock witness、time lock 编解码
  ports/        IndexerClient / BtcSource / SpvProofProvider / KeyProvider 接口
  adapters/     esplora、blockbook、spv-service、indexer 的实现
  store/        表访问、事务边界
migrations/
```

## 4. ccc 的使用方式

| 需求 | ccc 能力 |
|---|---|
| CKB RPC | `ccc.ClientPublicMainnet / Testnet`（传自有节点 URL）：`getCellLive`、`findCellsByLock`、`getTransaction`、`sendTransaction`、`estimateCycles`、`getFeeRate` |
| 交易模型 | `ccc.Transaction`：`addInput` / `addOutput` / `addCellDeps` / `setWitnessArgsAt` / `stringify` / `hash` |
| 手续费 | `tx.completeFeeChangeToLock(signer, lock, feeRate, undefined, { shouldAddInputs: false, maxFeeRate })` |
| paymaster 签名 | `ccc.SignerCkbPrivateKey`；接 KMS 时实现一个 `ccc.Signer` 子类 |
| xUDT | `ccc.udt.Udt`：`transfer` 生成输出骨架 |
| Spore | `ccc.spore.transferSpore` 等 |
| 编解码 | `ccc.mol` 的 table / struct 组合子，用来自己定义 `RGBPPUnlock`、`BTCTimeLock`、`BTCTimeUnlock` |
| 脚本信息 | `client.getKnownScript(KnownScript.XUdt / UniqueType …)` 取标准脚本的 cell dep |

两处刻意不用 ccc 默认行为：

- **不让 ccc 自动收集输入**。`completeFeeBy` 默认会从 signer 地址下任意挑 cell，在并发下两笔交易会抢到同一个 cell。paymaster 的输入由池显式租出再加进交易，`shouldAddInputs: false`，补完后断言输入数量没有变化。
- **RGB++ 输入不走 `Udt.completeChangeToLock` 的自动收集**。那条路径只看 CKB 节点，看不到「cell 在 CKB 上还活着，但绑定的 UTXO 已经在 BTC 上花掉」（即 `pending_ckb`）。输入候选来自 indexer，见 §5.3。

**RGB++ 协议层自己实现，只依赖 ccc。** `@ckb-ccc/core` 里没有 RGB++ 的交易管线，`KnownScript` 里也没有 RGB++ lock 和 BTC time lock。gateway 的 `protocol/` 模块用 `ccc.mol` 定义协议的 molecule 结构，自己实现 lock args、commitment 和 witness 组装；脚本的 code hash 与 cell dep 来自部署清单（§13）。SPV 证明、BTC 数据、密钥各有一个 gateway 自己定义的端口（`ports/`）。

不依赖 `@ckb-ccc/rgbpp` 预览版。它还在 `rgbpp-sdk` 分支上，没有稳定发布；它的依赖里有 `@ckb-lumos/*`；钱包类绑在 btc-assets-api 上，默认组装方就是持钥方。gateway 的 CKB 侧——交易模型、编解码、RPC、签名——全部走 ccc，不引入 lumos 等已停止维护的旧 CKB SDK。

**版本与适配测试。** 文档里引用的 ccc 方法以 1.23.0 为准，实现时锁定精确包版本和 lockfile。开工先做一组适配测试，把对 ccc 的假设固定下来：

- `completeFeeChangeToLock` 在 `shouldAddInputs: false` 下不新增输入，也不触碰既有输出；
- 只签名与发送是分开的两步，签名后的字节经序列化往返不变；
- `JsonRpcTransformers` 两个方向的转换与节点 RPC 格式一致；
- 带最终 witness 时算出的费用与节点实际的准入规则一致；
- P2TR 的 x-only internal key 与地址匹配。

`protocol/` 的 commitment 实现用 indexer 的 `crates/indexer/tests/commitment_vectors.rs` 里那两组真实交易做回归向量。两个语言实现对同一组链上数据给出同一个摘要，是这套系统里最便宜的一致性保证。

## 5. 交易组装

### 5.1 协议约束速记

组装的每个决定都受这几条约束：

- **commitment 原像** = `"RGB++" ‖ version(u16) ‖ input_len(u8) ‖ output_len(u8) ‖ inputs 的 OutPoint ‖ outputs 的 (CellOutput ‖ data)`，双 SHA-256。被承诺的输出里，lock args 中的 BTC txid 置零（RGB++ lock 的后 32 字节、BTC time lock 的 `btc_txid` 字段），`out_index` 不置零。
- **承诺的是前缀**。`input_len` 个前导输入、`output_len` 个前导输出。所有 RGB++ 输入和所有带 type script 的输出都必须落在前缀内。两个长度都是 u8，各不超过 255。
- **前缀之后可以追加**。不带 type 的输入输出不在承诺里。这就是代付能成立的原因：BTC 交易签完之后，gateway 仍然可以往 CKB 交易尾部加自己的 fee cell 和找零。
- **BTC 交易的形状**：`vout[0]` 是 `OP_RETURN <commitment>`；之后是若干 dust 输出，每个承载一个或多个 RGB++ cell 的绑定；BTC time lock 输出不占 BTC 输出；最后是 BTC 找零。「CKB 输出序号 → BTC vout」是一张显式持久化的映射，允许多对一：每个接收方输出独占一个 vout，发送方的资产找零与随行 cell 共用一个找零 vout。
- **commitment 不约束 BTC 输出给了谁。** 它承诺的是 CKB 输出 lock args 里的 vout 序号，不包含那个 vout 上的 scriptPubKey 和金额。同一个 commitment 可以出现在收款人不同的 BTC 交易里。所以凡是接受一笔 BTC 交易，都要另外核对绑定 vout 的 script（§5.7）。
- **txid 是后填的**。virtual tx 里输出的 lock args 先带占位 txid，BTC 交易确认后再注入真实 txid。因此最终 CKB 交易的 hash 在定稿前不存在。

### 5.2 两段式流程

```mermaid
sequenceDiagram
  autonumber
  participant A as 应用
  participant W as BTC 钱包
  participant G as Gateway
  participant I as rgbpp-indexer
  participant B as BTC 数据源
  participant S as SPV service
  participant C as CKB 节点

  A->>G: POST /v1/transactions（意图）
  G->>I: assets/by-btc-address（reconcile）
  G->>C: getCellLive（逐个确认输入）
  G->>B: UTXO、费率
  Note over G: 构造 virtual tx、算 commitment、构造 PSBT<br/>落库 + 预留输入（同一事务）
  G-->>A: id、PSBT、virtual tx、commitment
  A->>W: signPsbt
  W-->>A: 已签名 PSBT
  A->>G: POST /v1/transactions/{id}/submit
  Note over G: 校验签名后的交易与构造时一致<br/>先落库 raw tx，再广播
  G->>B: 广播
  loop TxTracker
    G->>B: 确认数
    G->>S: getTxProof
    Note over G: 注入 txid、填 witness、租 fee cell、签名
    G->>C: sendTransaction
    G->>I: transactions/{btc_txid}
  end
  A->>G: GET /v1/transactions/{id}
```

第一段（1–5）同步返回，第二段（8 之后）异步。应用在两段之间唯一要做的是让钱包签名。

### 5.3 RGB++ 输入选择

候选集来自三处，取并集再过滤：

1. **indexer**：`assets/by-btc-address/{address}`，保持默认的 `reconcile=true`。只取 `status == "live"` 且 `lock_kind == "rgbpp"` 且 `type_hash` 匹配的 cell。`pending_ckb` 的不能用——它绑定的 UTXO 已经在 BTC 上花掉了。
2. **本地覆盖层**：gateway 自己经手、状态已到 `ckb_committed` 但还没被 indexer 索引的交易，其输出 cell 直接加入候选。否则用户刚收到的找零要等 lag 窗口过去才能再用。这样产生的后一笔交易依赖前一笔：记录父子关系，父交易因 reorg 回退时子交易一并处理（§6.5）。
3. **排除预留**：其它 `built` / 进行中交易已占用的 cell（§5.9）。

选中的每个 cell 再经两道确认：

- `client.getCellLive(outPoint)`：tip 视图下确实是 live，并取到真实的 `cellOutput` 与 data，不信任缓存的内容。
- 绕过缓存向 BTC 数据源查 lock args 解出的 `(txid, vout)` 的 outspend：必须明确是未花费，且该输出的 script 属于发送方。`unknown` 和超时都按不可用处理（§2.3 第 4 条）。

**同一个 UTXO 上的 cell 必须整组带走。** 一个 UTXO 可以绑定多个 cell（indexer 的 `by-btc-utxo` 返回的是数组），而一笔 BTC 交易只有一个 commitment、只对应一笔 CKB 交易。花掉这个 UTXO 却只带走其中一个 cell，剩下的就永远解不开了。所以选中任何一个 cell 之后，用 `POST /v1/rgbpp/cells:batch` 加一次 tip 视图的 `client.findCellsByLock` 取出同一 UTXO 上的全部 cell，一并作为输入；与本次转账无关的作为「随行 cell」原样输出，绑定回发送方的找零 vout。

这一步按「查不出来就拒绝」处理。查 tip 视图时读完全部分页，并核对 CKB indexer 的 tip 与节点 tip 一致；结果为空、分页没读完或超时，都不能当作「这个 UTXO 上没有别的 cell」。**整组 cell 都要过能力白名单，而且在给出 PSBT 之前。**「原样输出」并不自动满足脚本的要求，cell dep 和 witness 仍然要对。P1 只认标准 xUDT：随行 cell 是已配置的 xUDT 才搬运；带 Spore、cluster 或未知 type 的 UTXO 直接拒绝（`unsupported_asset`），不留到 BTC 已经花掉之后才发现 CKB 交易拼不出来。Spore 随行要等 P3 的脚本支持就绪。

选币策略默认「最少输入个数优先，金额从大到小」，并优先选不带随行 cell 的 UTXO；当需要更多容量时改为多选（§5.5）。CellDto 不带原始 lock script，由 `btc_out_point` 重建：RGB++ lock 的 args 是 `vout(u32 LE) ‖ txid(内部字节序)`。

### 5.4 virtual tx 的构造（以 BTC→BTC xUDT 转账为例）

```
inputs   : 选中的 RGB++ cell（全部在前）
outputs  : [0..n)  每个接收方一个 RGB++ lock cell，args = 占位 txid + vout 序号
           [n]     找零 RGB++ lock cell（金额有剩余时）
outputsData: u128 LE 金额
cellDeps : 此时只放资产脚本的 dep；RGB++ lock、config cell、SPV client 在定稿时加
```

构造完成后：

1. 把输出 lock args 里的 vout 序号写成真实值（第 k 个 RGB++ 输出 → `k+1`）。
2. 复制一份，把 txid 占位符替换为全零，计算 commitment。
3. 两份都留：带占位符的 virtual tx 入库，commitment 写进 PSBT 的 `OP_RETURN`。

**出 PSBT 之前做一次定稿预演。** 检查输入输出个数不超过 255；按目标部署的证明大小上界估出最终 witness 与交易大小；检查 cycles、cell dep 数量；确认手续费不超过授权上限。真实证明此时还拿不到，用保守上界代替。BTC 一旦花掉，CKB 交易装不下就没有退路。

入库的 virtual tx 是这笔交易在 gateway 里**唯一不可再生**的数据。commitment 是哈希，丢了 virtual tx 就无法从 BTC 交易反推 CKB 交易，资产会永久停在 `pending_ckb`。

### 5.5 容量规则

容量是组装时最容易被忽略的约束，而且它在承诺里，签完就改不了。

- **每个输出 cell 的容量取下限**：`max(RGB++ lock 形态的占用, BTC time lock 形态的占用)`，沿用 rgbpp-sdk 的约定（xUDT 约 254 CKB），保证这个 cell 之后可以直接 Leap 而不需要补容量。
- **一拆二是常态**。一笔带找零的转账是 1 个输入变 2 个输出，输出容量比输入多出一个 cell。所以「容量不够」不是边角情况。

首期的处理是**容量中性**，不依赖补贴：

1. 优先多选输入。发送方同资产的其它 cell 一并作为输入，让 `Σ输入容量 ≥ Σ输出容量`。合并本来也是好事。
2. 多出来的容量留在找零 cell 里，不流向 paymaster。容量跟着用户的资产走，下次拆分就够用。
3. 没有资产找零的全额转账也要给富余容量一个去处：优先选让富余为 0 的输入组合；富余够一个 cell 的下限时，建一个金额为 0 的找零 cell 把容量留给发送方；不够一个 cell 时并入第一个接收方输出，并在摘要里标明。任何情况下都不归 paymaster。
4. 仍然不够时返回 `409 insufficient_capacity`，`details` 里给出缺口（shannons）。

接收方 cell 的容量来自发送方，是一笔真实的价值转移。摘要里逐个列出输出容量，钱包确认页应当展示。

容量补贴作为独立能力后置，设计见 §7.5。

### 5.6 PSBT 构造与手续费 UTXO 的选择

PSBT 的输入 = RGB++ 输入各自绑定的 UTXO + 若干用于支付 BTC 矿工费的普通 UTXO。后者的选择是整个 gateway 里**唯一可能让用户丢资产的地方**：如果把一个绑定了 RGB++ cell 的 UTXO 当成普通 UTXO 花掉，那个 cell 就再也解不开了。

「看起来普通」和「确实普通」之间隔着两个盲区：

| 盲区 | 成因 | 谁能看见 |
|---|---|---|
| CKB 交易已上链，但在 `REORG_LAG` 内 | indexer 按地址查询看不到 | CKB 节点的 tip 视图 |
| BTC 交易已广播，CKB 交易还没发 | CKB 上根本不存在这个 cell | 只有那笔 BTC 交易本身的 `OP_RETURN` |

所以一个 UTXO 被选作手续费输入，必须**同时**通过四项检查：

1. **索引视图**：`POST /v1/rgbpp/cells:batch` 对它返回空。
2. **本地覆盖层**：它不是 gateway 任何进行中交易的 RGB++ vout。
3. **tip 视图**：`client.findCellsByLock(rgbppLock(txid, vout))` 在 CKB 节点上查不到 cell。覆盖 lag 窗口。这个查询走的是 CKB 节点的索引模块，不是共识状态：先核对索引 tip 与节点 tip 一致，读完全部分页，查完再复核一次 tip；索引落后或读取不完整时结论是 `unknown`，不是「没有」。
4. **来源交易**：它的 funding tx 如果带 RGB++ commitment，说明这笔交易的某些输出是绑定位。是 gateway 经手的交易，按记录精确判断哪些 vout 是绑定位、哪个是 BTC 找零；不是 gateway 经手的，在 `GET /v1/rgbpp/transactions/{txid}` 的 `resolution.state` 变成 `indexed` 之前，该交易的所有输出都视为已绑定，之后以第 1 项为准。覆盖 CKB 交易尚未发出的窗口。

第 3、4 项每个候选各要一次远程调用，所以只对**实际选中的那几个**做，不对整个 UTXO 列表做；已确认的 funding tx 不可变，可长期缓存。第 4 项对外来交易偏保守，代价是它的 BTC 找零要晚几分钟才能被用作手续费。另有两条默认策略作为纵深防御，均可配置：只用已确认的 UTXO；跳过金额不超过 `btc.fee_utxo_min_sats`（默认 1000）的 UTXO，RGB++ 绑定输出恰好都是 dust。

四项检查里任何一项因为上游超时、分页没读完而没有结论，这个 UTXO 就不可用。查不出来不等于没绑定。

**gateway 只认得 RGB++。** Ordinals、Runes 等其它协议绑在 UTXO 上的资产，indexer 和 gateway 都识别不了，上面的检查对它们无效。持有这类资产的用户应当由应用显式指定手续费输入：请求里给出 `btc.funding_outpoints` 后，gateway 只在其中选，并照常做 RGB++ 的四项检查。不给时由 gateway 自选，这一限制在 `GET /v1/capabilities` 里明示。

残余风险：CKB→BTC 的 Leap 或发行，在 CKB 交易尚未上链时，被指定的那个 UTXO 没有任何链上痕迹。这个 UTXO 是用户自己指定的，竞争窗口也在用户自己手里，gateway 只在该交易由自己经手时能用第 2 项防住。

提交时对绑定闭包和 BTC outspend 再查一遍。最后一次检查到交易上链之间仍然有竞争窗口，由链最终裁决；gateway 保留证据和恢复路径，不承诺绝对互斥。

**PSBT 细节**

- 输入需要的元数据：segwit 输入给 `witnessUtxo`，P2TR 额外给 `tapInternalKey`，所以组装请求要带发送方公钥。首期支持 P2WPKH 和 P2TR（key path）。
- 费率：请求可指定 `fee_rate`；否则取数据源推荐值。vsize 按输入输出类型估算，不需要签名。
- 找零低于 dust 时并入矿工费。
- 每个 RGB++ 绑定输出的 dust 金额由发送方承担，不算矿工费，摘要里单列。
- 响应里的 PSBT 是 hex，并带 `inputs_to_sign`（下标 + 地址），与 `ccc.SignerBtc.signPsbt(psbtHex, { inputsToSign })` 的入参对齐，应用可以直接转交钱包。

### 5.7 提交时的校验

一笔 BTC 交易进入 gateway 有几条路：`submit` 带已签名 PSBT、带 raw tx、只带 txid，自动认领，广播钩子，RBF 替换。它们**共用同一个验证器**，没有哪条路可以少查：

- version、locktime、每个输入的 sequence、输入集合与顺序、每个输出的 script 与金额，与构造时逐一相同；
- `vout[0]` 的 commitment 与入库的一致；
- 每个绑定 vout 上的 script 与金额和记录一致——commitment 不约束这一点（§5.1）；
- 签名有效（不只是齐全），签名类型覆盖整笔交易，拒绝 `ANYONECANPAY`、`NONE`、`SINGLE`；
- 控制关系以输入实际的 scriptPubKey 为准，不采信请求里的 `from` 字段；
- 网络正确，BTC 矿工费不超过构造时的上限。

对于不是 gateway 原样构造的交易（自动认领到的、RBF 替换的），第一条放宽为受限的可变范围，见 §6.3。

钱包只能补签名，不能补选币、重排输出或改找零；要改就重新组装、重新签名。「同一笔交易」按 txid 判定，不按签名字节：Schnorr 签名带随机数，同一笔交易重签一次字节就不同。

然后**先把 raw tx 落库，再广播**。广播后崩溃是可恢复的（重启后重播，幂等）；广播前没落库则不可恢复。落库之后记录进入 `submitted`；数据源能查到这笔交易才是 `btc_pending`。广播超时或响应丢失时，接口返回 202 和 `submitted`，不谎称已经观察到；后台按本地算出的 txid 先查询，再重发同一份字节，绝不重新组装。

### 5.8 交易类型

| kind | BTC 侧 | CKB 侧输出 | 谁签名 | 阶段 |
|---|---|---|---|---|
| `udt_transfer` | 花绑定 UTXO，产生新绑定 | RGB++ lock | BTC 钱包 | P1 |
| `udt_leap_to_ckb` | 花绑定 UTXO | BTC time lock（+ RGB++ 找零） | BTC 钱包 | P2 |
| `btc_time_unlock` | 无 | 目标 lock | 无（任何人可解，gateway 代付） | P2 |
| `udt_leap_to_btc` | 无，绑定到已有 UTXO | RGB++ lock | CKB 钱包 | P2 |
| `spore_transfer` / `spore_leap_*` | 同 UDT 对应类型 | 同上，另需处理 cluster cell dep 与 cobuild witness | 同上 | P3 |
| `external` | 应用自己组装，提交 `btc_txid + virtual tx` | — | — | P2 |

`udt_leap_to_btc` 与发行没有 commitment（indexer 对它标 `not_applicable`），是普通 CKB 交易：gateway 构造、用户的 CKB 钱包签名并支付手续费，gateway 只负责校验被指定的 UTXO 可用并跟踪到完成。它不走 paymaster。

`external` 是与 btc-assets-api 的 `/rgbpp/v1/transaction/ckb-tx` 等价的入口，供已经用 SDK 在客户端组装的应用接入状态维护和代付。入库前校验 commitment 与 BTC 交易的 `OP_RETURN` 一致，并受 §7.4 的不变量约束。

### 5.9 预留与并发

- `built` 状态的交易对它的 RGB++ 输入 cell 和手续费 UTXO 持有预留，直到 `expires_at`（默认 30 分钟，要留出人工签名的时间）。实现是一张统一的预留表，以 `(network, chain, outpoint)` 为键，`active` 标志就在本表里，带部分唯一索引。同一个 BTC outpoint 不可能既被当作绑定输入又被当作手续费输入；共用一个 UTXO 的多个 cell 也只会被一笔交易整组占用。
- 同一地址可以有多笔并行的 `built`，只要输入不相交。
- 应用可以 `cancel` 一笔 `built` 的交易以立即释放预留。**已广播的不能取消**——BTC 交易签出去就不归 gateway 管了。
- 过期与取消只撤销 gateway 的承诺和预留，撤不回已经交到用户手里的 PSBT。所以 `expired` / `cancelled` 的记录仍保留一段监测窗口（默认 7 天），期间发现带着同一 commitment 的 BTC 交易上链，照 §6.3 认领并推进。提交与到期清理在同一行锁下竞争，已接受的提交不会被清理掉。已经 `submitted` 的记录不会过期，即使数据源暂时查不到它。迟到的广播如果与之后新建的交易抢同一批输入，谁先确认谁成立，另一笔转 `conflicted`。应用侧的规矩是：只签有效的 PSBT，签完立即提交。
- API key 只证明应用身份，不证明请求里的 BTC 地址归调用方所有。所以预留只在同一应用内互斥：别的应用对同一地址的预留不挡路，真冲突由链裁决（§6.3）。再加上按应用、按地址的并行上限，一个应用无法靠反复创建来长期占住别人的 cell。需要硬互斥的应用可以开启地址控制证明（BIP-322 签名消息）。
- 链式构造不支持：一笔交易的输出要到 `ckb_committed` 才能作为下一笔的输入，因为下一笔 virtual tx 的输入 OutPoint 需要 CKB 交易 hash，而它在定稿前不存在。
- `Idempotency-Key` 头：作用域是应用 + 路由 + key。相同请求返回同一条记录，相同 key 不同内容返回 409。

## 6. 交易状态维护

### 6.1 状态与证据

每个状态都由一条可观测的事实定义，而不是由「gateway 执行到了哪一步」定义。重启、多 worker、外部广播都不影响判定。

| 状态 | 进入的证据 | 通常对应的 indexer `resolution` |
|---|---|---|
| `built` | virtual tx 与 PSBT 已落库 | `unknown_btc_tx` |
| `submitted` | 签名后的 raw tx 已落库，广播结果尚未被数据源证实 | `unknown_btc_tx` |
| `btc_pending` | BTC 数据源能查到该交易（mempool） | `awaiting_ckb`，`btc_confirmed: false` |
| `btc_confirmed` | 确认数 ≥ `required_confirmations` | `awaiting_ckb`，`btc_confirmed: true` |
| `ckb_pending` | 存在一个已被 CKB 交易池接受的 attempt | `awaiting_ckb` |
| `ckb_committed` | CKB 节点报告 committed | `ckb_seen_above_lag` |
| `completed` | 两条链都达到成功确认数：BTC ≥ `btc.success_confirmations`，CKB ≥ `ckb.success_confirmations` | `indexed` |
| `expired` | 超过 `expires_at`，且绑定 UTXO 经确认未被花 | — |
| `cancelled` | 应用主动取消（仅 `built`） | — |
| `conflicted` | 绑定 UTXO 被另一笔 commitment 不同的 BTC 交易花掉，且那笔交易已确认；只在 mempool 里冲突时不下结论 | — |
| `needs_attention` | 自动推进受阻：脚本校验失败、费用超出授权上限、认领到的 BTC 交易与记录不符、CKB 已上链后 BTC 交易被重组掉。恢复材料全部保留，运维处理后回到 `resume_state` | — |
| `failed` | 确定不可继续，由运维在 `needs_attention` 之后判定；不再自动重发 | — |

```mermaid
stateDiagram-v2
  [*] --> built
  built --> submitted: submit
  submitted --> btc_pending: 数据源可见
  built --> btc_pending: 自动认领
  built --> expired: 超时且 UTXO 未花
  built --> cancelled
  built --> conflicted: UTXO 被别的交易花掉
  expired --> btc_pending: 监测窗口内迟到的广播
  btc_pending --> btc_confirmed: 确认数达标
  btc_pending --> conflicted: 被双花
  btc_confirmed --> btc_pending: BTC reorg
  btc_confirmed --> ckb_pending: SPV 证明就绪，CKB 交易已发
  ckb_pending --> btc_confirmed: attempt 被拒，重新定稿
  ckb_pending --> ckb_committed
  ckb_pending --> needs_attention: 无法自动重试
  needs_attention --> ckb_pending: 运维恢复
  needs_attention --> failed: 运维判定
  ckb_committed --> ckb_pending: CKB reorg
  ckb_committed --> completed: 两链确认数达标
  completed --> [*]
```

**业务状态、链上观察、indexer 的 `resolution` 三者分开存。** 每条链上观察记录来源、`observed_at`、区块高度和区块 hash；上游不可用时保留上次观察并标 `stale`，不把「查不到」写成「不存在」。确认数按区块 hash 锚定，reorg 靠 hash 变化发现。

**`needs_attention` 和 `failed` 是两回事。** BTC 交易一旦花掉了绑定 UTXO，CKB 侧出问题时资产是卡住而不是丢失，修好了还能继续。所以自动推进受阻先进 `needs_attention`，保留全部恢复材料；只有确认不可继续才是 `failed`。`completed` 表示达到了配置的确认策略，不表示数学上不可逆：之后仍有一段监测期（默认到 BTC 再深 6 个确认）继续对账，期间任何一条链回退都记录事件并转 `needs_attention`。

对外还有一个 `waiting_for` 字段解释「为什么停在这个状态」：`user_signature`、`broadcast`、`btc_confirmations (1/3)`、`spv_proof`、`paymaster_cell`、`ckb_commit`、`success_confirmations`、`operator`。应用拿它做进度文案，不参与状态判定。

indexer 是否已索引不是成功的门槛：indexer 停滞不应该让一笔两链都已确认的交易显示为未完成。`ckb.success_confirmations` 默认取 indexer 的 `REORG_LAG`，所以正常情况下 `completed` 与 `indexed` 同时出现，应用随后在 indexer 的查询里也能看到结果。

indexer 索引到之后读一次 `commitment_status`。能上链说明 RGB++ lock 已经验过 commitment，所以这里不是校验而是自检：出现 `mismatch` 只会意味着 gateway 与 indexer 的编码实现有分歧，触发告警，不改变状态。

### 6.2 推进方式

TxTracker 的每一轮分三段，外部调用不在数据库事务里：

1. **领取**（短事务，立即提交）。退避在这一步写入，所以 worker 中途死掉不会留下空转的行：

   ```sql
   UPDATE rgbpp_txs
      SET lease_until = now() + $lease,
          next_check_at = now() + $backoff,
          check_failures = check_failures + 1
    WHERE id IN (SELECT id FROM rgbpp_txs
                  WHERE state IN (活动状态) AND next_check_at <= now()
                  ORDER BY next_check_at
                  FOR UPDATE SKIP LOCKED LIMIT $batch)
   RETURNING id, state, version;
   ```

2. **执行**。不持锁，对每一行执行该状态的 step 函数，访问上游。**每个 step 只做一次状态迁移。**
3. **写回**（短事务）。`UPDATE … WHERE id = $id AND version = $version`，同时写 `state`、`next_check_at`、清零失败计数、追加一条 `tx_events`。版本对不上说明别的 worker 已经推进过，本次结果丢弃。

租约只决定谁来处理，不决定资金占用：fee cell 和预留的释放规则在 §7.2，不随租约过期。

检查间隔按状态定：`built` 约 60 秒，`btc_pending` 约 30 秒，`btc_confirmed` 等 SPV 证明约 15 秒，`ckb_pending` 约 5 秒，`ckb_committed` 等确认约 30 秒；连续失败做指数退避。

各状态的 step：

| 状态 | step 做什么 |
|---|---|
| `built` | 每分钟用 `POST /v1/rgbpp/refresh`（同步）问一次绑定 UTXO 的花费状态：已花 → §6.3；未花且已过 `expires_at` → `expired`，释放预留 |
| `submitted` | 按本地算出的 txid 查询；查不到就重发同一份字节 |
| `btc_pending` | 查交易状态。不在 mempool 且输入仍未花 → 用留存的 raw tx 重播；输入被别的交易花掉 → §6.3 |
| `btc_confirmed` | 取 SPV 证明；就绪后复核 BTC 区块锚点，定稿并发送 CKB 交易（§7.3） |
| `ckb_pending` | 复核 BTC 区块锚点；查所有 attempt 的状态。committed → 前进；rejected / 不在池中 → 归类后重试或转 `needs_attention`（§6.4） |
| `ckb_committed` | 按区块 hash 复核两条链的确认数，达标 → `completed`；同时读 `GET /v1/rgbpp/transactions/{btc_txid}` 更新对外的 `indexer` 字段 |
| `expired` / `cancelled`（监测窗口内） | 低频查绑定 UTXO 是否被带同一 commitment 的交易花掉 → §6.3 |
| `completed`（监测期内） | 低频复核两条链的区块锚点 |

已广播的交易优先于新请求：worker 并发和代付预算都为进行中的交易留出专用份额，新的组装请求抢不走。

### 6.3 认领：靠 commitment 找到，靠验证器认可

一条记录靠「commitment + 它花费的绑定 UTXO 集合」来**找**，`btc_txid` 只是当前观测到的值，可以变。但找到不等于认可：commitment 不约束 BTC 输出给了谁（§5.1）。认领一笔不是 gateway 原样构造的交易之前，必须过 §5.7 的验证器，可变的范围只有这些：

- 允许变：普通手续费输入的增减、BTC 找零的金额、矿工费（不超过上限）。
- 不许变：绑定输入集合、`OP_RETURN`、每个绑定 vout 的位置、script 与金额。
- 新增的每个输入重做 §5.6 的检查。带着 RGB++ 绑定的输入混进来，等于又有一组 cell 要被这笔交易花掉，而 virtual tx 里没有它们。

三种情况：

- **应用没回调**。用户签了名、钱包也广播了，但应用在调用 `submit` 之前崩了。`built` 的 step 发现绑定 UTXO 已被花，取 spender 交易，commitment 相同且通过验证 → 自动认领。
- **RBF 加速**。用户用更高费率替换了交易，txid 变了，commitment 没变，通过验证 → 换绑 txid。
- **不符或冲突**。commitment 相同但验证不过（比如绑定 vout 的收款 script 变了，或者多了一个带资产的输入）→ `needs_attention`，不当作原业务成功，也不自动代付。spender 的 commitment 不同或根本没有 commitment，且已确认 → `conflicted`；后者意味着用户把绑定 UTXO 当普通 UTXO 花了，与 indexer 的 `btc_spent_without_ckb` 异常是同一件事。

换绑的代价取决于走到了哪一步。lock args 里的 txid 是定稿时才注入的，所以还没有 CKB attempt 时换绑只是改一个字段。已经有 attempt 时，先停止广播、作废旧证明、确认旧 attempt 不可能再生效，再用新 txid 重新定稿。CKB 已经上链之后又出现不同的 BTC txid，是跨链恢复事件，转 `needs_attention`。记录过期之后的监测窗口见 §5.9。

透传的广播接口（`POST /v1/btc/tx`）也挂了同一个钩子：广播的交易如果带着某条 `built` 记录的 commitment，立即认领，不等轮询。

### 6.4 CKB 侧的重试

最终 CKB 交易会因为与内容无关的原因失效，必须能重新定稿：

| 现象 | 原因 | 处理 |
|---|---|---|
| cell dep 已死 | SPV client cell 是轮转更新的，证明引用的那个被更新掉了 | 重新取证明，重新定稿 |
| paymaster 输入已死 | 池状态与链不一致 | 标记该 cell，换一个重新定稿 |
| 费率过低被拒 / 长时间未打包 | 交易池拥堵 | 提高费率重新定稿；超过授权上限 → `needs_attention`，由运维追加预算 |
| RGB++ 输入已死 | 该 cell 已被另一笔 CKB 交易消费——通常是同一 commitment 的交易已被别人送上链 | 取消费它的交易，比较 commitment 与输出：等价则收录为完成，前进到 `ckb_committed`；不等价 → `needs_attention` |
| 脚本校验失败 | 组装或协议实现有误 | 不自动重试 → `needs_attention`，告警 |

每次定稿都是一个新的 attempt，有自己的 CKB tx hash（cell deps 在 raw tx 里，换 SPV client 就换 hash）。所以 `ckb_tx_hash` 在 `ckb_committed` 之前只是「最近一次尝试」，§9.3 的状态接口里明确这一点。所有历史 attempt 的 hash 都继续观察，不只看最后一个：旧的 attempt 可能比新的先上链。发送前对已签名的交易做一次 `estimateCycles`（§7.3 第 8 步），把脚本错误挡在入池之前。

### 6.5 Reorg

- **BTC reorg**：从 `btc_confirmed` 起直到 `completed` 的监测期结束，每一步都按区块 hash 复核 BTC 锚点，不只在取证明之前。交易回到 mempool 或消失 → 退回 `btc_pending`，旧证明作废，暂停 CKB 广播，必要时用留存的 raw tx 重播。如果 CKB 交易已经上链，CKB 状态就领先于 BTC 了：输入没被双花时持续重播直到重新确认；输入已被别的交易花掉时转 `needs_attention` 并隔离受影响的 cell——CKB 侧无法自动撤销，不假装可以。`required_confirmations` 就是为这个风险定价的旋钮：默认 1，大额场景可以按应用调高，数值不得低于合约实际要求。
- **CKB reorg**：按区块 hash 发现。`ckb_committed` 的交易从链上消失 → 退回 `ckb_pending`，重新核对输入、BTC 状态和证明后再发送。依赖它输出的后续交易（§5.3 的本地覆盖层）一并处理：还在 `built` 的作废，已经广播的转 `needs_attention`。

### 6.6 BTC time lock 解锁

`udt_leap_to_ckb` 完成后，资产在 BTC time lock cell 里，要等 BTC 交易达到 `after` 个确认（默认 6）才能解到目标 lock。解锁不需要任何人的签名，所以由 gateway 的 Unlocker 自动完成：

1. 对自己经手的 leap 交易，用 `GET /v1/rgbpp/cells/by-btc-txid/{txid}` 取到 `lock_kind == "btc_time"` 的 cell 和它的 `btc_time.after`。
2. BTC 确认数达标后，向 SPV service 请求带 `confirmations = after` 的证明。
3. 构造解锁交易：输出的 lock 是 `btc_time.target_lock`，type、data、capacity 原样保留；witness 是 `BTCTimeUnlock { btc_tx_proof }`；paymaster 付手续费。同一笔 BTC 交易下的多个 cell 合并在一笔里解，第 i 个输入对应第 i 个输出。

解锁是一笔有资金占用的 CKB 交易，和主流程用同一套机制：`btc_time_unlock` 作为一条独立的交易记录持久化，有自己的 attempt，先落库后广播，广播结果不明时按 hash 对账，reorg 后回退。

对外体现为 leap 交易记录上的 `settlement` 子对象：`time_locked (3/6)` → `unlock_pending` → `unlocked`，带解锁交易的 hash。主状态到 `completed` 就算 RGB++ 转移完成，`settlement` 单独推进。

不经 gateway 的 time lock cell 默认不管；需要时可以开一个全局扫描（`client.findCellsByLock` 按 BTC time lock 前缀），因为 indexer 没有枚举 time lock cell 的接口。

## 7. CKB 手续费代付

### 7.1 范围

代付的是**最终 CKB 交易的矿工费**。适用于所有由 BTC 交易驱动、CKB 侧不需要用户签名的交易：`udt_transfer`、`udt_leap_to_ckb`、`btc_time_unlock`、Spore 对应类型、`external`。

代付之所以安全可行，是 §5.1 的那条性质：fee cell 和找零在 commitment 前缀之外，用户签名时不需要知道它们，gateway 可以在最后一刻才决定用哪个 cell。因此 **fee cell 的占用只从定稿开始到 CKB 交易上链为止**，不跨越漫长的 BTC 确认等待。

### 7.2 fee cell 池

`completeFeeBy` 式的「临时找一个 cell」在并发下行不通，所以 paymaster 维护一个显式的池：

- 表 `paymaster_cells`：`out_point`、`capacity`、`state`（`free` / `leased` / `pending` / `spent`）、`leased_by`、`lease_expires_at`。
- 租用：`SELECT … WHERE state = 'free' FOR UPDATE SKIP LOCKED LIMIT 1`。
- 归还：交易上链后，输入标 `spent`，找零输出作为新的 `free` cell 入池。找零在所属交易 committed 之前是 `pending`，默认不复用，避免一笔交易被替换时连带一串后继失效；吞吐不够时可以配置允许复用池内未确认输出。
- 池大小 = 同时处于 `ckb_pending` 的交易数上限。补池任务把大 cell 拆成 N 个定额小 cell，并在 `free` 数量低于水位时告警。
- 对账任务定期用 `client.getCellLive` 核对池内 cell，修正与链不一致的状态。

找零的最低容量由 paymaster lock 的实际占用算出，不写死 61 CKB。剩余不够找零时换一个 cell；只有单笔预算允许时才把零头并入矿工费，并按实际金额记账，不出现隐性的大额烧费。单笔手续费远小于 1 CKB，所以一个几百 CKB 的 cell 可以循环使用很久。具体数值是配置。

**结算区分「已花费」和「可释放」。** 输入在目标交易里确认后标 `spent`，永不回池。任务失败时不能凭租约过期就把 cell 放回去：要逐个核对该任务所有 attempt 的链上去向，确认没有任何一笔已签名的交易还可能生效，才释放。reorg 后先隔离相关的输入和找零，对账完再恢复。数据库从备份恢复后，按已知的两链 hash 重新对账，完成之前不复用任何 fee cell。

### 7.3 定稿流程

`btc_confirmed` 且 SPV 证明就绪时执行，每次执行产生一个 attempt：

1. 载入 virtual tx，把 BTC txid 注入所有 RGB++ lock / BTC time lock 输出的 args。
2. 取 `SpvProof { proof, spvClientOutpoint }`，以及不含 witness 的 BTC raw tx。
3. 补 cell deps：RGB++ lock 代码 cell 与同交易 index 1 的 config cell；涉及时加 BTC time lock 及其 config；SPV client cell；资产脚本。
4. 按 lock 分组，给每组的第一个输入设置 witness：`WitnessArgs.lock = RGBPPUnlock { version: 0, extra_data: { input_len, output_len }, btc_tx, btc_tx_proof }`。绑定在不同 UTXO 上的 cell lock args 各不相同、各自成组，所以通常每个输入都要带一份 BTC 交易和证明。交易体积因此与涉及的 UTXO 个数成正比，手续费上限按这个估。
5. 从池里租一个 fee cell，`tx.addInput`，然后 `tx.completeFeeChangeToLock(paymasterSigner, paymasterLock, feeRate, undefined, { shouldAddInputs: false, maxFeeRate })`。
6. §7.4 的不变量检查。
7. `paymasterSigner.signTransaction(tx)`。
8. 对**已签名的最终交易**执行 `client.estimateCycles(tx)`，并核对实际大小与费用。这一步必须在签名之后：`estimate_cycles` 会运行 lock script，paymaster 输入没有有效签名时一定失败，会把正常交易误判成脚本错误。它也不等于交易池准入，入池仍可能被拒。
9. 一个事务里写入 attempt：签名后的完整交易字节、hash、fee cell 的占用。提交。
10. `client.sendTransaction(tx)`，记录观察结果。

第 1 步之前先复核 BTC 区块锚点（§6.5）。第 5–8 步失败时释放租约。第 10 步结果不明（超时、连接断开）时**不释放**：节点可能已经收下了，先按 hash 对账，必要时重发同一份字节；确认这个 attempt 不可能再生效之后，fee cell 才回池。签名之后交易不再修改；要换证明或调费率，就从入库的 virtual tx 重新定稿，产生新的 attempt，旧 attempt 的记录保留。

### 7.4 签名前的不变量

paymaster 的签名是 sighash-all，覆盖整笔交易。它只应该为「gateway 自己定稿的、花费恰好等于手续费的交易」签名。签名前逐条断言，任何一条不成立就拒签并告警：

1. 非 paymaster 输入全部是 RGB++ lock 或 BTC time lock。
2. paymaster 输入恰好是本次租用的那一个（或数个）。
3. paymaster 输出恰好一个：lock 是 paymaster 自己，没有 type，没有 data。
4. `Σ paymaster 输入 − 找零 = 手续费 + 已批准的容量补贴`，其中手续费 ≤ 单笔上限；未开启补贴时补贴恒为 0。
5. 用定稿交易的前缀重算 commitment，等于已确认 BTC 交易 `OP_RETURN` 里的值。
6. 与入库的 virtual tx 相比，前缀里只有 txid 占位符被替换；vout 序号、顺序、type、data、capacity 都没变。
7. 每个输出的容量不低于它的实际占用。
8. cell deps 与 witness 全部来自 gateway 的配置和本次取到的证明，没有调用方提供的内容。

这组断言在每次补全、换证明、签名之前都执行，并由持钥的一方独立再做一遍（§7.6）。

以上是 RGB++ 解锁交易的模板。BTC time lock 解锁没有新的 commitment，用另一套模板：第 5、6 条换成「第 i 个输出的 type、data、capacity 与第 i 个输入相同，lock 等于该输入 args 里的目标 lock」，其余不变。

第 4 条是关键。CKB 只要求输入总容量 ≥ 输出总容量，如果一笔 virtual tx 的承诺输出比 RGB++ 输入多占容量，差额会悄悄由 paymaster 的 cell 补上——那不是手续费，是把 CKB 送给了别人。对 `external` 类型尤其要守住。

### 7.5 策略与容量补贴（后置）

**手续费策略**，按应用（API key）配置：单笔手续费上限、费率上限、每日代付笔数与总额。

- 额度在构造时预留，按「已结算 + 已预留」原子判定，并发请求不会超额。预留的只是金额，fee cell 仍然在定稿时才租。
- 提交之后，这份授权归交易所有，不随 `expires_at` 失效，跨日也沿用原账期。BTC 已经广播的交易不能因为额度问题被丢下。
- 定稿时费用超过授权上限 → `needs_attention`，由运维追加预算后继续。
- 额度用完或池不可用时，新的构造请求直接拒绝（`503 sponsor_unavailable`），发生在用户签名之前。已提交的交易不受影响。
- 预留时记下 `policy_version`、单笔授权上限和所属账期，之后策略调整不影响已授权的交易。完成后按实际费用结算，退回差额。

P1 **不做**「额度用完就改由用户的 cell 付手续费」。承诺输出的容量在 commitment 里，BTC 签完之后从找零 cell 里扣任何数量都会让 commitment 失效，定稿时动态扣费这条路不存在。以后要支持自付，只能在构造时就把手续费定死：让 `ΣRGB++ 输入容量 − Σ承诺输出容量` 等于一个固定的手续费额，定稿时不加 fee cell 也不再调整，并在摘要里让用户看见这个数。

gateway 既不扣用户 cell 的容量，也不把用户多出来的容量收进 paymaster 找零；手续费上限也不能被用来变相补贴容量（§7.4 第 4 条）。

滥用面有天然的约束：paymaster 只在 BTC 交易确认之后才花钱，攻击者每消耗一次代付都要先付一次 BTC 矿工费。`built` 阶段的滥用只占预留，由 TTL 和每地址并行上限约束。

**容量补贴**是另一件事：手续费是消耗，容量是把 CKB 锁进用户的 cell 里，量级差三四个数量级，需要单独的经济模型。预留的设计：

- 构造时算 `Δ = Σ承诺输出容量 − ΣRGB++ 输入容量`。`Δ > 0` 即需要补贴。
- 两种资金来源，按应用选择：**赞助额度**（应用预存或白名单，gateway 记账）；**BTC 支付**（PSBT 里多一个付给 paymaster BTC 地址的输出，金额按报价，提交时校验——btc-assets-api 的做法）。
- `Δ < 0`（合并 cell）时富余容量默认留给用户；有未清补贴的应用可以配置成回流到 paymaster 找零，冲抵欠额。
- 批准的补贴额在构造时写入记录，定稿时作为 §7.4 第 4 条的允许值。资金 cell 仍然在定稿时才租。

### 7.6 密钥

持钥的一方与 API 进程分开：API 进程没有私钥，签名只发生在 worker 或独立的签名服务里，并在签名前独立重做 §7.4 的检查，不采信上游传来的「已检查」。

首期：paymaster 私钥经环境变量或挂载的 secret 注入 worker，`ccc.SignerCkbPrivateKey`。之后：`KeyProvider` 端口后面接 KMS / HSM，实现为一个 `ccc.Signer` 子类，签名请求里带上 §7.4 的检查结果用于审计。池里只放运营所需的量，主资金在冷地址，补池是唯一的入金路径。

## 8. BTC 接口透传

应用需要的 BTC 数据不止 RGB++ 相关的部分，而 indexer 只暴露它自己需要的观测。gateway 提供一组白名单接口，直接对 BTC 数据源取数，列表见 §9.2，字段见 §9.5。

设计要点：

- **不是反向代理**。响应统一为一种形状（接近 Esplora），后端是 Esplora 还是 Blockbook 对应用不可见。适配层与 indexer 的 `BtcDataSource` 是同一个抽象，多了广播、费率和地址历史。
- **UTXO 列表的增值**。每个 UTXO 带三态的 `rgbpp` 字段：`bound`、`unbound`、`unknown`，并注明做过哪些检查。不提供「只返回非 RGB++」这种过滤器——它会把「还没发现绑定」的 UTXO 当成安全的交出去；提供的是 `rgbpp=unbound`，保守地排除 `unknown`。列表上的检查不含 CKB tip 探测，也不识别 Ordinals / Runes，这两点写在响应里。gateway 自己组装时用的是 §5.6 的四项检查。
- **广播钩子**。见 §6.3。
- **观察带出处**。响应附 `provider`、`observed_at`、`stale`，确认信息带区块 hash。查不出 spender 时返回 `unknown`，不返回 `unspent`；上游不支持的能力返回明确错误，不编值；查不到交易与上游超时是两种不同的错误。
- **缓存与保护**。能长期缓存的只有不可变的 raw tx 字节；确认状态和区块归属会随 reorg 变化，带区块 hash 短缓存，reorg 时失效；tip、费率、UTXO 列表秒级缓存；同一 key 的并发请求合并为一次上游调用；按应用限流，并对上游做全局并发上限，避免应用流量突增变成对数据源的突增。组装和提交前的校验绕过这些缓存。
- **费率档位有定义**。`fees/recommended` 的每一档对应固定的目标块数；上游给不出某一档时该字段为 null，不拿别的档位顶替。
- **后端之间不拼接**。切换或并用多个数据源时，互相矛盾的观察不合并；矛盾期间停止涉及的花费，重新取证。
- **白名单**。只开放列出的路径，不提供通配转发。

indexer 的只读接口（`/v1/rgbpp/assets*`、`balance`、`cells*`、`activity`、`transitions*`、`transactions/{btc_txid}`）在 gateway 上以相同路径、相同 DTO 原样透出，应用只需要配一个地址。`refresh` 与 `anomalies` 不对外。

## 9. 接口

实现后以路由定义生成的 `docs/openapi.json` 为准。

### 9.1 约定

与 rgbpp-indexer 保持一致，应用不需要在两套习惯之间切换：

- 金额、容量都是十进制**字符串**。UDT 金额是最小单位，容量是 shannons，BTC 金额是 satoshis。
- CKB 的 hash 带 `0x` 前缀；BTC txid 是不带前缀的 hex，显示字节序。
- 时间是 RFC 3339 字符串。
- 鉴权：`Authorization: Bearer <api-key>`。API key 只放在应用后端；浏览器端经应用后端或短期令牌调用。
- `Idempotency-Key`：组装与提交都必须携带。作用域是应用 + 路由 + key；相同请求返回同一资源，相同 key 不同内容返回 `409 conflict`。
- 依赖不可用时返回明确的错误，不用空数组表示「没有」。
- 错误统一为：

```json
{ "error": { "kind": "insufficient_capacity", "message": "…", "retryable": false, "details": { "shortfall": "25400000000" } }, "request_id": "…" }
```

`retryable` 告诉调用方原样重试有没有意义；限流和暂时不可用时带 `Retry-After`。链上阶段的异步错误通过交易的状态和事件呈现，不改写已经返回的提交结果。

| `kind` | HTTP | 含义 |
|---|---|---|
| `bad_request` | 400 | 参数畸形、地址不属于当前网络 |
| `unauthorized` | 401 | API key 无效 |
| `policy_denied` | 403 | 超出该应用的代付或限流策略 |
| `not_found` | 404 | |
| `conflict` | 409 | 状态不允许该操作；输入已被另一笔交易预留；幂等 key 相同而请求不同 |
| `insufficient_asset` | 409 | 可用的 RGB++ 资产不足，`details.available` |
| `insufficient_btc` | 409 | 没有足够的可用于矿工费的 UTXO，`details.required` |
| `insufficient_capacity` | 409 | CKB 容量不足且未开启补贴，`details.shortfall` |
| `unsupported_asset` | 422 | 目标资产或同一 UTXO 上的随行资产不在当前支持范围内 |
| `mismatch` | 422 | 提交的 BTC 交易与构造时不一致 |
| `rate_limited` | 429 | 请求过多，按 `Retry-After` 重试 |
| `indexer_syncing` | 503 | indexer 未追平、停滞或报错，`details.index_gap`；不能解释为零余额 |
| `sponsor_unavailable` | 503 | 代付额度或 fee cell 池不足；已提交的交易不受影响 |
| `upstream_unavailable` | 502 | indexer / BTC 数据源 / SPV / CKB 节点不可用 |
| `internal` | 500 | |

### 9.2 接口一览

| 接口 | 说明 |
|---|---|
| `GET /health` · `GET /ready` | 进程存活；依赖与配置是否满足请求所需（只读可用时可以单独关闭交易创建） |
| `GET /status` | gateway 与各上游的状态 |
| `GET /v1/capabilities` | 网络、支持的交易类型与地址类型、代付模式、确认策略、请求大小上限、已知限制 |
| `GET /openapi.json` | |
| **交易** | |
| `POST /v1/transactions` | 组装一笔交易，返回 PSBT |
| `POST /v1/transactions/{id}/submit` | 提交签名后的 BTC 交易 |
| `POST /v1/transactions/{id}/cancel` | 取消尚未广播的交易 |
| `GET /v1/transactions/{id}` | 查询状态 |
| `GET /v1/transactions/by-btc-txid/{txid}` | 按 BTC txid 查询 |
| `GET /v1/transactions` | 列表，`?btc_address=`、`?state=`、`?cursor=`、`?limit=` |
| `GET /v1/transactions/{id}/events` | 状态迁移记录 |
| `GET /v1/transactions/{id}/recovery-bundle` | 导出恢复所需的原始材料 |
| `POST /v1/transactions:import` | 接入应用自行组装的交易（P2） |
| **代付** | |
| `GET /v1/paymaster` | 当前应用的代付策略与剩余额度 |
| **BTC 透传** | |
| `GET /v1/btc/tip` | |
| `GET /v1/btc/fees/recommended` | |
| `GET /v1/btc/address/{address}/balance` | |
| `GET /v1/btc/address/{address}/utxos` | 带三态的 RGB++ 绑定标注 |
| `GET /v1/btc/address/{address}/txs` | |
| `GET /v1/btc/tx/{txid}` · `GET /v1/btc/tx/{txid}/hex` | |
| `GET /v1/btc/tx/{txid}/status` · `GET /v1/btc/tx/{txid}/outspends` | 确认状态；每个输出的花费状态 |
| `POST /v1/btc/tx` | 广播 |
| **indexer 透出** | |
| `GET /v1/rgbpp/assets` · `POST /v1/rgbpp/assets:batch` | 路径、参数、响应与 indexer 完全相同 |
| `GET /v1/rgbpp/assets/by-btc-address/{address}` | 同上 |
| `GET /v1/rgbpp/balance/by-btc-address/{address}` | 同上 |
| `GET /v1/rgbpp/cells/…` · `POST /v1/rgbpp/cells:batch` | 同上 |
| `GET /v1/rgbpp/activity/by-btc-address/{address}` | 同上 |
| `GET /v1/rgbpp/transitions…` · `POST /v1/rgbpp/transitions:batch` | 同上 |
| `GET /v1/rgbpp/transactions/{btc_txid}` | 同上 |

indexer 的 `POST /v1/rgbpp/refresh` 与 `GET /v1/anomalies` 不对外。

### 9.3 交易

#### `POST /v1/transactions` — 组装

请求头必须带 `Idempotency-Key`（§9.1）。

请求体按 `kind` 区分。公共字段：

| 字段 | 必填 | 说明 |
|---|---|---|
| `kind` | 是 | `udt_transfer` · `udt_leap_to_ckb` · `udt_leap_to_btc` · `spore_transfer` … |
| `from.btc_address` | 是 | 发送方，也是 BTC 找零地址 |
| `from.btc_pubkey` | P2TR 必填 | 压缩公钥 hex，用于 `tapInternalKey` |
| `btc.fee_rate` | 否 | sat/vB；缺省取推荐费率 |
| `btc.max_fee` | 否 | BTC 矿工费上限，satoshis；之后的认领与 RBF 也受它约束 |
| `btc.funding_outpoints` | 否 | 手续费输入的候选，`txid:vout` 数组。给出后 gateway 只在其中选；持有 Ordinals / Runes 的地址应当给 |
| `btc.change_address` | 否 | 缺省为 `from.btc_address` |
| `required_confirmations` | 否 | 不低于 gateway 配置的下限 |

**`udt_transfer`**

```json
{
  "kind": "udt_transfer",
  "from": { "btc_address": "tb1q…", "btc_pubkey": "02…" },
  "asset": { "type_hash": "0x…" },
  "to": [
    { "btc_address": "tb1q…", "amount": "100000000" },
    { "btc_address": "tb1p…", "amount": "250000000" }
  ],
  "btc": { "fee_rate": 12 }
}
```

`asset` 可以给 `type_hash`，也可以给完整的 `type_script`。`to` 的顺序就是 RGB++ 输出的顺序，每个接收方输出独占一个 vout；资产找零与随行 cell 共用其后的找零 vout。实际映射以响应里每个输出的 `btc_vout` 为准。

**`udt_leap_to_ckb`**

```json
{
  "kind": "udt_leap_to_ckb",
  "from": { "btc_address": "tb1q…" },
  "asset": { "type_hash": "0x…" },
  "to": [ { "ckb_address": "ckt1…", "amount": "100000000" } ]
}
```

接收方在 BTC time lock 之后的 lock 由 `ckb_address` 解出；确认数取协议默认值。

**响应** `201`

```json
{
  "id": "01JC…",
  "kind": "udt_transfer",
  "state": "built",
  "waiting_for": { "what": "user_signature" },
  "expires_at": "2026-11-11T09:40:00Z",

  "psbt": {
    "hex": "70736274ff01…",
    "base64": "cHNidP8B…",
    "inputs_to_sign": [
      { "index": 0, "address": "tb1q…" },
      { "index": 1, "address": "tb1q…" },
      { "index": 2, "address": "tb1q…" },
      { "index": 3, "address": "tb1q…" }
    ]
  },

  "summary": {
    "rgbpp_inputs": [
      { "ckb_out_point": { "tx_hash": "0x…", "index": 0 }, "btc_out_point": { "txid": "…", "vout": 1 },
        "amount": "200000000", "capacity": "25400000000" },
      { "ckb_out_point": { "tx_hash": "0x…", "index": 1 }, "btc_out_point": { "txid": "…", "vout": 2 },
        "amount": "200000000", "capacity": "25400000000" },
      { "ckb_out_point": { "tx_hash": "0x…", "index": 0 }, "btc_out_point": { "txid": "…", "vout": 1 },
        "amount": "100000000", "capacity": "25400000000" }
    ],
    "rgbpp_outputs": [
      { "index": 0, "btc_vout": 1, "btc_address": "tb1q…", "amount": "100000000", "capacity": "25400000000" },
      { "index": 1, "btc_vout": 2, "btc_address": "tb1p…", "amount": "250000000", "capacity": "25400000000" },
      { "index": 2, "btc_vout": 3, "btc_address": "tb1q…", "amount": "150000000", "capacity": "25400000000", "change": true }
    ],
    "btc": { "fee": "4800", "fee_rate": 12, "vsize": 400, "dust_total": "1638", "change": "16290" }
  },

  "commitment": "9f3c…",
  "ckb_virtual_tx": { "version": "0x0", "cell_deps": [], "inputs": [], "outputs": [], "outputs_data": [], "witnesses": [] },

  "paymaster": { "sponsored": true, "fee_cap": "100000000", "capacity_delta": "0" }
}
```

示例里输入是三个 cell、输出也是三个 cell，容量恰好持平：为了凑够拆分所需的容量，gateway 多选了发送方的同资产 cell（§5.5）。

- `psbt.hex` 与 `psbt.base64` 是同一个 PSBT 的两种编码；`inputs_to_sign` 可以直接交给钱包（对应 ccc 的 `SignerBtc.signPsbt(psbtHex, { inputsToSign })`）。
- `commitment` 与 `ckb_virtual_tx` 让客户端可以独立验证 PSBT，也可以自行留存。`ckb_virtual_tx` 是 CKB JSON-RPC 的交易格式（`ccc.JsonRpcTransformers.transactionTo` 可直接读入），输出 lock args 里的 txid 是占位值。
- `summary` 只是给人看的摘要；判定以 PSBT 本身为准。
- 选中的 UTXO 上如果还绑定着与本次转账无关的 cell，它们会作为随行 cell 出现在 `rgbpp_inputs` 与 `rgbpp_outputs` 里（`carried: true`），原样绑定回发送方的找零 vout。钱包确认页不能把它们藏起来。
- `summary.btc.dust_total` 是各绑定输出的 dust 之和，由发送方承担，不算在 `fee` 里。

组装失败不产生记录。常见失败：`insufficient_asset`、`insufficient_btc`、`insufficient_capacity`、`unsupported_asset`、`conflict`（可用 cell 都被其它 `built` 交易预留）、`sponsor_unavailable`、`indexer_syncing`。它们都发生在用户签名之前。

#### `POST /v1/transactions/{id}/submit` — 提交

三种形式任选其一：

```json
{ "signed_psbt": "70736274ff01…" }
```
```json
{ "btc_tx_hex": "0200000000010…" }
```
```json
{ "btc_txid": "e3b0…" }
```

请求头必须带 `Idempotency-Key`。`signed_psbt` 接受 hex 或 base64。前两种由 gateway 广播；第三种表示钱包已经广播，gateway 从 BTC 数据源取回交易。三种都过同一个验证器（§5.7），不一致返回 `422 mismatch`。

响应 `202`，返回交易记录，`state` 为 `submitted`：raw tx 已经落库，但这不保证广播成功，以状态查询为准。数据源能查到交易后变为 `btc_pending`。

「同一笔交易」按 txid 判定。重复提交同一笔交易是幂等的，哪怕签名字节不同（Taproot 重签会变）；对已经离开 `built` 的记录再提交 txid 不同的交易返回 `409 conflict`，并指向原记录。

不调用这个接口也不会丢交易：gateway 会在绑定 UTXO 被花掉时自动认领（§6.3）。调用它只是让状态更新得更快，也省掉认领时更严格的核对。

#### `POST /v1/transactions/{id}/cancel`

仅 `built` 可取消，释放预留，状态变为 `cancelled`。其它状态返回 `409 conflict`。

取消只撤销 gateway 的承诺，撤不回用户手里已签名的交易。取消后的记录仍在监测窗口内（§5.9），迟到的广播会被认领——交易是否发生由链决定，不由这个接口决定。

#### `GET /v1/transactions/{id}` — 状态

```json
{
  "id": "01JC…",
  "kind": "udt_leap_to_ckb",
  "state": "btc_confirmed",
  "version": 7,
  "waiting_for": { "what": "spv_proof" },

  "btc": {
    "txid": "e3b0…",
    "confirmations": 2,
    "required_confirmations": 1,
    "block_height": 2871034,
    "block_hash": "0000…",
    "observed_at": "2026-11-11T09:31:10Z",
    "stale": false
  },
  "ckb": {
    "tx_hash": null,
    "final": false,
    "attempts": [],
    "block_number": null,
    "confirmations": 0
  },
  "indexer": { "resolution": { "state": "awaiting_ckb", "btc_confirmed": true, "btc_height": 2871034 } },
  "settlement": null,

  "paymaster": { "sponsored": true, "fee_cap": "100000000", "fee": null, "capacity_delta": "0" },
  "action_required": null,
  "error": null,
  "created_at": "2026-11-11T09:10:00Z",
  "updated_at": "2026-11-11T09:31:12Z"
}
```

**`state`** 的取值与进入条件见 §6.1。终态是 `completed`、`conflicted`、`failed`，以及监测窗口结束后的 `expired`、`cancelled`。业务是否成功只看 `state == "completed"`，不要用 `btc.confirmations` 或 `indexer.resolution` 自己推断。

状态可能后退：BTC 或 CKB 发生 reorg 时，`btc_confirmed → btc_pending`、`ckb_committed → ckb_pending`。

BTC、CKB、indexer 三组观察各有自己的观测时间，不是同一个原子快照；上游不可用时保留上次观察并标 `stale`。`indexer.resolution` 是 indexer 原样的跨链观察，仅供展示。

**`action_required`** 为空表示不需要任何人介入。非空时给出责任方（`user` / `operator`）、原因和允许的动作。费用授权不足这类问题归 `operator`，不会让用户再转一次资产。

**`waiting_for.what`**：`user_signature` · `broadcast` · `btc_confirmations`（带 `have` / `need`）· `spv_proof` · `paymaster_cell` · `ckb_commit` · `success_confirmations` · `operator`。仅用于展示。

**`ckb.tx_hash`** 在 `ckb.final == false` 时是最近一次尝试的 hash，可能变化（重新定稿会换 SPV client cell dep，hash 随之改变）。`ckb_committed` 之后固定。`ckb.attempts` 列出全部历史尝试的 hash 与状态，不只保留最后一个。

**`btc.txid`** 也可能变化：用户用 RBF 替换了交易而 commitment 不变时，gateway 会换绑到新的 txid。

**`settlement`** 只出现在 `udt_leap_to_ckb` / `spore_leap_to_ckb`，在 `state` 到达 `ckb_committed` 之后有值：

```json
{
  "state": "time_locked",
  "confirmations": { "have": 3, "need": 6 },
  "cells": [ { "tx_hash": "0x…", "index": 0 } ],
  "unlock_tx_hash": null
}
```

`settlement.state`：`time_locked` → `unlock_pending` → `unlocked`。

#### `GET /v1/transactions`

查询参数：`btc_address`、`state`（可重复）、`kind`、`limit`、`cursor`。按创建时间倒序，keyset 分页，响应带 `next_cursor`。只返回当前应用的记录。

#### `GET /v1/transactions/{id}/events`

```json
{
  "events": [
    { "seq": 1, "from": null, "to": "built", "at": "2026-11-11T09:10:00Z", "detail": {} },
    { "seq": 2, "from": "built", "to": "btc_pending", "at": "2026-11-11T09:12:40Z", "detail": { "btc_txid": "e3b0…", "via": "submit" } },
    { "seq": 3, "from": "btc_pending", "to": "btc_confirmed", "at": "2026-11-11T09:25:03Z", "detail": { "block_height": 2871034 } }
  ]
}
```

`detail.via` 记录状态是怎么来的：`submit`、`adopted`（自动认领）、`rbf`（换绑 txid）、`reorg`、`operator`。状态后退、确认数回退也作为新事件出现，客户端按 `seq` 去重。

P2 增加 webhook：应用登记一个 URL，每条 event 以相同结构 POST 过去，带签名头，至少一次投递，按 `(id, seq)` 去重。

#### `GET /v1/transactions/{id}/recovery-bundle`

返回这笔交易恢复所需的全部原始材料：virtual tx、commitment、未签名与已签名的 BTC 交易、CKB 输出到 BTC vout 的映射、协议部署标识。不含任何私钥。仅记录所属的应用可取。

应用可以在提交后自行留存一份。gateway 的数据库丢了，凭它仍然能把 CKB 侧补完。

#### `POST /v1/transactions:import`（P2）

供已经在客户端用 SDK 组装的应用使用：

```json
{
  "btc_txid": "e3b0…",
  "ckb_virtual_tx": { "…": "…" }
}
```

gateway 取回 BTC 交易，用 virtual tx 重算 commitment，与 `OP_RETURN` 一致才接受。之后的状态推进与代付和 gateway 自己组装的交易相同。`ckb_virtual_tx` 的承诺输出总容量超过 RGB++ 输入总容量、且应用没有容量补贴额度时，返回 `403 policy_denied`。

### 9.4 代付

#### `GET /v1/paymaster`

```json
{
  "fee_sponsorship": {
    "enabled": true,
    "max_fee_per_tx": "100000000",
    "daily_tx_limit": 10000,
    "daily_tx_used": 127
  },
  "capacity_subsidy": { "enabled": false }
}
```

应用用它决定是否提示用户「本次无需 CKB」。额度用完后组装返回 `503 sponsor_unavailable`；已提交的交易沿用原授权，不受影响。

### 9.5 BTC 透传

设计要点见 §8。响应形状与后端无关。

#### `GET /v1/btc/address/{address}/utxos`

查询参数：

| 参数 | 默认 | 说明 |
|---|---|---|
| `rgbpp` | — | 只返回该状态的 UTXO：`bound` / `unbound` / `unknown`。`unbound` 不包含 `unknown` |
| `only_confirmed` | `false` | |
| `min_satoshi` | — | 过滤小额 |

```json
{
  "address": "tb1q…",
  "utxos": [
    { "txid": "…", "vout": 0, "value": "18450",
      "status": { "confirmed": true, "block_height": 2871034, "block_hash": "0000…" },
      "rgbpp": "unbound" },
    { "txid": "…", "vout": 1, "value": "546",
      "status": { "confirmed": true, "block_height": 2871034, "block_hash": "0000…" },
      "rgbpp": "bound" },
    { "txid": "…", "vout": 2, "value": "546",
      "status": { "confirmed": false },
      "rgbpp": "unknown" }
  ],
  "rgbpp_view": {
    "checks": ["index", "gateway_in_flight", "funding_commitment"],
    "not_checked": ["ckb_tip", "other_btc_assets"],
    "indexed_to": 22132469, "target": 22132469, "observed_at": "2026-11-11T09:31:10Z"
  },
  "provider": "esplora", "observed_at": "2026-11-11T09:31:10Z", "stale": false
}
```

`rgbpp` 的含义：`bound` 是查到了绑定；`unbound` 是做过的检查都没查到；`unknown` 是没法下结论——indexer 未就绪、查询失败，或者这个 UTXO 的来源交易带 RGB++ commitment 而对应的 CKB 交易还没被索引。

`unbound` 不是安全保证。列表不做 CKB tip 探测，刚刚在 CKB 上绑定的 UTXO 可能仍显示为 `unbound`；它也不识别 Ordinals、Runes 等其它协议的资产。自己拼 BTC 交易的应用不应只凭它决定花哪个 UTXO；由 gateway 组装时用的是 §5.6 的完整检查。

#### 其余接口

```
GET  /v1/btc/tip                         → { "height": 2871040, "hash": "…" }
GET  /v1/btc/fees/recommended            → { "fastest": 14, "half_hour": 12, "hour": 10, "economy": 6 }   目标块数 1 / 3 / 6 / 144，缺的档为 null
GET  /v1/btc/address/{address}/balance   → { "confirmed": "…", "unconfirmed": "…", "utxo_count": 12 }
GET  /v1/btc/address/{address}/txs       → { "txs": [ … ], "next_cursor": "…" }
GET  /v1/btc/tx/{txid}                   → 交易详情：vin、vout、fee、status
GET  /v1/btc/tx/{txid}/hex               → { "hex": "…" }                 返回前校验解码后的 txid
GET  /v1/btc/tx/{txid}/status            → { "seen": true, "confirmed": true, "block_height": …, "block_hash": "…" }
GET  /v1/btc/tx/{txid}/outspends         → 每个 vout：unspent / spent（带 spender）/ unknown
POST /v1/btc/tx   { "tx_hex": "…" }      → { "txid": "…" }
```

所有响应都带 `provider`、`observed_at`、`stale`。查不到交易返回 404，与上游超时（502）是两种不同的错误。

`POST /v1/btc/tx` 广播的交易如果带着某条 `built` 记录的 commitment 且通过 §5.7 的验证，等同于对那条记录调用了 `submit`；否则只是一次普通广播，不会创建代付任务。

### 9.6 一次完整的转账

```
1. GET  /v1/rgbpp/balance/by-btc-address/{addr}        看余额
2. POST /v1/transactions                                拿到 id 与 PSBT
3. （钱包签名）
4. POST /v1/transactions/{id}/submit                    state = submitted
5. GET  /v1/transactions/{id}   轮询                     btc_pending → btc_confirmed → ckb_pending → ckb_committed → completed
```

客户端用 ccc 时，第 3 步是 `signer.signPsbt(psbt.hex, { inputsToSign })`，第 4 步把结果放进 `signed_psbt`。全程不需要 CKB signer。

## 10. 数据模型

```
rgbpp_txs
  id                 ULID，主键
  app_id, network
  kind               udt_transfer | udt_leap_to_ckb | …
  state, version     version 用于 CAS
  resume_state       进入 needs_attention 之前的状态
  sender_btc_address
  commitment         bytea，唯一
  ckb_virtual_tx     jsonb（CKB JSON-RPC 交易格式，ccc.JsonRpcTransformers 互转），不可再生
  psbt_unsigned      bytea
  btc_txid           可空，可变（§6.3）
  btc_raw_tx         bytea，签名后，用于重播
  required_confirmations, success_confirmations
  sponsor_fee_cap    构造时授权的手续费上限；policy_version、账期见 paymaster_ledger
  capacity_delta     批准的补贴额，shannons
  btc_max_fee        BTC 矿工费上限，认领与 RBF 也受它约束
  parent_tx_ids      输入来自哪些尚未 completed 的交易（§5.3 本地覆盖层）
  ckb_tx_hash        最近一次 attempt 的 hash；committed 后固定
  settlement         jsonb，leap 的 time lock 进度
  error              jsonb
  idempotency_key    (app_id, route, key) 唯一，附请求摘要
  expires_at, watch_until, next_check_at, lease_until, check_failures
  created_at, updated_at

rgbpp_tx_inputs       一行一个 RGB++ 输入
  tx_id, ckb_out_point, btc_outpoint, carried

rgbpp_tx_outputs      本地覆盖层的来源；ckb 输出序号 → btc_vout 的显式映射，允许多对一
  tx_id, index, btc_vout（可空）, lock_kind, type_hash, amount, capacity, carried

reservations          所有角色共用的预留
  network, chain（btc | ckb）, outpoint, role（seal | fee_utxo | rgbpp_cell | paymaster_cell）,
  app_id, tx_id, active, expires_at
  部分唯一索引：(network, chain, outpoint) WHERE active
  active 就在本表里，不依赖父表的 state

ckb_attempts          保留所有尝试，不覆盖
  tx_id, seq, ckb_tx_hash, raw_tx（签名后的完整字节，发送前写入）,
  spv_client_out_point, paymaster_cell, fee, fee_rate, status, reject_reason, sent_at

chain_observations    链上观察，与业务状态分开
  chain, hash, source, observed_at, status, height, block_hash, confirmations

paymaster_cells
  out_point, capacity, state, leased_by, lease_expires_at, origin_tx

paymaster_ledger      每笔授权一行；「已结算 + 有效预留」按应用和账期聚合，同一预算的竞争在数据库里串行化
  app_id, tx_id, policy_version, period（账期）, fee_cap, reserved, settled_fee, capacity_delta, created_at

tx_events             只追加；状态迁移日志，也是 webhook / SSE 的来源
  tx_id, seq, from_state, to_state, detail, at

apps                  API key 哈希、限流与代付策略
```

与 indexer 的做法一致：额度消耗、池余量这些聚合值都是对事实表的查询，不存计数器。一套部署只绑定一组 BTC / CKB 网络，但所有持久键仍然带 `network`，防止跨网络混用。

事务边界有两条硬规则：网络调用不持有数据库锁——组装时先查完上游，再用一个短事务按稳定的 outpoint 顺序锁定资源并落库；任何广播之前，要广播的字节已经提交入库。

## 11. 失败模式

| 场景 | 后果 | 对策 |
|---|---|---|
| 构造后、返回 PSBT 前崩溃 | 无 | 落库与预留在同一事务；应用重试，幂等 key 命中同一条 |
| 用户签了、广播了，应用没调 submit | 资产卡在 `pending_ckb` | §6.3 自动认领 |
| 广播后、落库前崩溃 | 不会发生 | 先落库 raw tx 再广播 |
| 广播超时或响应丢失 | 不知道交易是否已发出 | 本地算 txid，先查后重发同一份字节；绝不重新组装 |
| BTC 交易长期不在 mempool | 可能被逐出，也可能是数据源落后 | 查绑定输入的 spender 和其它数据源；确定之前不释放预留、不判失败；输入未花则重播 |
| gateway 丢失 virtual tx | 资产永久不可恢复 | 数据库的备份与复制按这个等级对待；应用可以取 recovery bundle 自行留存（§9.3） |
| 数据库从备份恢复 | 池与预留状态落后于链 | 按两链 hash 重新对账，完成之前不复用 fee cell |
| SPV service 长时间不可用 | 交易停在 `btc_confirmed` | 无损等待；`waiting_for: spv_proof`；告警 |
| indexer 不可用 | 不能组装；进行中的交易不受影响 | 组装回 503；Tracker 的推进与完成判定都不依赖 indexer，只有对外的 `indexer` 字段会陈旧 |
| BTC 数据源不可用 | 不能组装、不能观测确认 | 回 503；Tracker 退避 |
| paymaster 池耗尽 | 交易停在 `btc_confirmed` | `waiting_for: paymaster_cell`；水位告警；补池 |
| SPV client cell 轮转 | attempt 失效 | §6.4 重新定稿 |
| CKB 已上链后 BTC 被重组且输入被双花 | CKB 状态没有对应的 BTC 交易 | `needs_attention`，隔离受影响的 cell；不能自动撤销 |
| 绑定 UTXO 被用户钱包误花 | 资产丢失 | 无法挽回；确认后 `conflicted`；透传的 UTXO 标注就是为了减少这种事 |
| 带同一 commitment 的 BTC 交易把绑定 vout 给了别人 | 记录上的收款人与链上不符 | 验证器拒绝认领 → `needs_attention`，不当作原业务成功 |
| CKB 节点收下交易后连接断开 | 发送结果不明 | attempt 已先落库；按 hash 对账，fee cell 不释放 |
| worker 在执行中被终止 | 行被租约占着 | 租约到期后由别的 worker 接手；版本 CAS 防止重复推进；资金占用不随租约释放 |
| indexer 未追平时请求组装 | 可能用空列表判定「无资产」 | §2.3 第 2 条，按 `/status` 拒绝 |

## 12. 安全

- **信任边界**。应用不必信任 gateway 给出的 PSBT：响应同时返回 virtual tx 与 commitment，客户端可以按 §5.1 的规则独立重算 commitment，并核对 PSBT 的每个输出。gateway 的 `protocol/` 模块只依赖 ccc，可以单独发布给客户端复用；SDK 侧建议默认做这一步。
- **gateway 手里的资产**只有 paymaster 池，上限就是池的规模。§7.4 的不变量限定了单笔可损失的额度。
- **鉴权**。`Authorization: Bearer <api-key>`，按应用限流与配额。交易记录按 `app_id` 隔离，一个应用查不到另一个应用的记录；按 BTC txid 查询的公开信息以 indexer 的透传接口为准。`app_id` 由 API key 决定，调用方不能自报；交易 id 也不能替代所有权校验。
- **地址归属**。API key 不证明请求里的 BTC 地址归调用方所有，处理方式见 §5.9。
- **运维恢复接口**不对应用开放。每个动作绑定交易 id、状态版本、操作者和审计原因；只能让交易从 `resume_state` 继续或判定 `failed`，不能修改已冻结的资产意图。
- **输入校验**。地址必须属于当前网络；金额是十进制字符串；一个畸形参数整笔拒绝。
- **不落日志的内容**：API key、paymaster 私钥、完整 PSBT（只记摘要）。

## 13. 配置与运维

```toml
[general]
network = "testnet"            # 决定地址前缀、RGB++ 脚本表、ccc client 类型

[indexer]
base_url = "http://rgbpp-indexer:8080"
max_index_gap = 50             # ckb.target − ckb.indexed_to 超过则拒绝组装
max_status_age_secs = 120      # ckb.updated_at 过旧则拒绝组装

[ckb]
rpc_url = "https://testnet.ckb.dev/rpc"
success_confirmations = 24     # 默认与 indexer 的 reorg_lag 一致

[btc]
source = "esplora"
base_url = "https://mempool.space/testnet/api"
required_confirmations = 1     # 取证明之前；不得低于合约实际要求
success_confirmations = 1      # 判定 completed
post_completion_watch = 6      # completed 之后继续对账的深度
fee_utxo_min_sats = 1000
fee_utxo_confirmed_only = true

[spv]
service_url = "http://spv-service:8083"

[protocol]                     # 部署清单：与 indexer 的 [protocol] 共用同一份来源
deployment_id = "rgbpp-testnet3"

[protocol.rgbpp_lock]
code_hash = "0x61ca…3248"
hash_type = "type"
cell_dep        = { tx_hash = "0x…", index = 0, dep_type = "code" }
config_cell_dep = { tx_hash = "0x…", index = 1, dep_type = "code" }

[protocol.btc_time_lock]
code_hash = "0x00cd…9326"
hash_type = "type"
cell_dep        = { tx_hash = "0x…", index = 0, dep_type = "code" }
config_cell_dep = { tx_hash = "0x…", index = 1, dep_type = "code" }
default_after = 6

[[assets.xudt]]                # 比 indexer 多 cell_dep
code_hash = "0x25c2…75bb"
hash_type = "type"
cell_dep  = { tx_hash = "0x…", index = 0, dep_type = "code" }

[builder]
build_ttl_secs = 1800
expired_watch_secs = 604800    # 过期 / 取消后的监测窗口
max_active_builds_per_address = 5
max_active_builds_per_app = 500

[paymaster]
cell_capacity_ckb = 300
pool_target = 50
pool_low_watermark = 10
max_fee_per_tx_shannons = 100_000_000
max_fee_rate = 10_000
```

- **启动自检**：核对 CKB 节点的 genesis 与网络；读 indexer `/status` 的 `network`，与自己的配置比对；确认数配置不低于合约要求。indexer 的 `/status` 目前不暴露 `[protocol]` 的 code hash，所以两边是否指向同一套部署，靠共用同一份部署清单来保证，而不是运行时互查（对 indexer 的诉求见 §15）。指错 code hash 的后果是「一切正常，什么也没有」。
- **版本锁定**：ccc 与 BTC 库锁精确版本和 lockfile；部署清单带版本号，写进每条交易记录。
- **`/ready`** 表示请求所需的依赖与配置都满足；只读可用时可以单独关闭交易创建。
- **恢复优先**：已广播的交易使用专用的 worker 并发和代付预算（§6.2）。
- **备份**：virtual tx、raw tx 等恢复材料随数据库备份，交易完成后仍按明确的保留期可取回。
- **`/status`** 汇总：indexer 的 lag、BTC tip、各状态的交易数、最老的未完成交易年龄、paymaster 池水位、各上游最近一次错误。
- **指标**：各状态的数量与最老等待时长、BTC→CKB 的延迟、SPV 落后、广播结果不明的数量、attempt 重试次数与原因、确认回退次数、代付池的可用 / 预留容量与额度使用、indexer 的 `target − indexed_to`、上游调用延迟与错误率。
- **告警**：池水位低；有交易在同一状态超过阈值时间；出现 `needs_attention`；§7.4 拒签；`commitment_status` 非 `match`。

## 14. 分期

| 阶段 | 内容 | 完成标准 |
|---|---|---|
| P1 | `udt_transfer` 的构造、提交、跟踪（只接受整组都是标准 xUDT 的 UTXO）；手续费代付与 fee cell 池；BTC 透传；indexer 只读接口透出 | 测试网上一笔 BTC→BTC xUDT 转账从 `built` 走到 `completed`，用户地址全程不持有 CKB；indexer 对该 transition 标 `match` |
| P2 | `udt_leap_to_ckb` + Unlocker；`udt_leap_to_btc`；`external` 入口；webhook | 双向 Leap 闭环；已用 SDK 的应用可只接状态与代付 |
| P3 | Spore 转移与 Leap | — |
| P4 | 容量补贴；KMS；资产元数据 | — |

P1 的顺序建议：ccc 适配测试（§4）与 `protocol/` 向量测试 → 适配器 → Builder → Paymaster 定稿 → Tracker。前两步不依赖数据库，可以最先稳定下来。真实证明解锁和受限代付签名在测试网跑通之前，不对主网开放组装。

**P1 的验收用例**

| 用例 | 期望 |
|---|---|
| commitment 占位符与 txid 字节序的真实向量 | 与 indexer 的向量一致；补手续费前后 commitment 不变 |
| 同一 UTXO 上多个 xUDT cell | 整组带走，随行 cell 回到发送方 |
| xUDT 的 UTXO 上带 Spore 或未知 type | 返回 PSBT 之前拒绝 |
| 手续费 UTXO 带 RGB++ 绑定，或四项检查任一无结论 | 不选它 |
| CKB 索引落后而 rgbpp-indexer 状态正常 | 不把候选认定为无绑定 |
| 拆分时容量不足；全额转账有富余容量 | 前者明确报缺口；后者富余的去向明确，不进 paymaster |
| 篡改 PSBT 的接收方、vout、输入、commitment、sighash、找零 | 均被拒绝 |
| 相同 commitment，绑定 vout 的收款 script 变了 | 不被认领为原业务成功 |
| RBF 增加一个带资产的输入 | 拒绝自动继续 |
| 相同幂等 key：同请求 / 不同请求 | 同一记录 / 409 |
| 两笔请求竞争同一输入，或竞争最后一份代付额度 | 只有一笔成功，另一笔在签名前收到明确错误 |
| 取消或过期之后钱包才广播 | 被发现并进入明确的恢复流程 |
| BTC 广播成功但响应丢失；广播后写回失败；worker 重启 | 只重放同一份字节 |
| CKB 节点收下交易后断开连接 | attempt 可恢复，fee cell 不会租给别的任务，不重复扣费 |
| worker 在执行中被终止 | 租约、重试、资金占用均可恢复，无重复推进 |
| BTC 已确认但证明未就绪 | 持续等待，不要求用户重转 |
| `ckb_pending` / `ckb_committed` / `completed` 监测期内 BTC 重组 | 能检测，暂停不安全的推进，产生对账事件 |
| indexer 返回空、`unknown`、`ckb_seen_above_lag` | 不误判余额，不误释放输入 |

P2 加上 Unlocker 的对应用例：解锁交易广播成功但响应丢失时，不生成冲突的解锁，也不重复结算费用。

## 15. 对 rgbpp-indexer 的诉求

都不阻塞 P1，按价值排序：

1. **同步状态显式化**。README 里已计划的「`503 syncing` + 响应带 `indexed_to` / `chain_tip`」落地后，gateway 可以去掉对 `/status` 的前置轮询。gateway 就是那个「第一个外部消费者」，这件事值得在对接前做掉。
2. **枚举 BTC time lock cell**。目前只能按 `btc_txid` 查。有了按状态 / lock_kind 的列表接口，Unlocker 才能覆盖不经 gateway 的 leap。
3. **派生 `time_locked` 状态**。类型里已有，视图里没有。
4. **CellDto 带原始 lock script**。现在可以重建，但重建意味着 gateway 要重复一份编码规则。
5. **暴露协议部署信息**。在 `/status` 或单独的端点里给出 `[protocol]` 的 code hash，gateway 才能在启动时核对两边指向同一套部署。
6. **`cells:batch` 支持越过 lag 的探测**，或提供 `by-btc-utxo` 的批量 tip 探测。可以替掉 §5.6 第 3 项里 gateway 直连 CKB 节点的那部分。
7. **资产元数据**。发行时的 Unique cell 里有 `name` / `symbol` / `decimals`，indexer 是最适合索引它的地方。

## 16. 待确认

1. **确认数的默认值**。取证明前的 `required_confirmations`、判定完成的两个 `success_confirmations`、完成后的监测深度。1 确认体验好，但 BTC reorg 时 CKB 状态会短暂领先；是否按金额或按应用分档？
2. **SPV service**。是否已有可用的部署，接口是否仍是 `getTxProof(txid, tx_index_in_block, confirmations)`？证明大小的上界是多少（§5.4 的预演要用）？这是 P1 的硬依赖，实现前需要核对。
3. **地址控制证明**。P1 是否就要求 BIP-322，还是先用「应用内互斥 + 配额」（§5.9）？
4. **容量补贴的资金模式**。赞助额度还是 BTC 支付，决定了 P4 是否需要 paymaster 的 BTC 收款地址与对账。
5. **多应用**。首期是否真的需要 API key 与配额，还是单租户部署即可？后者可以把 `apps` 与 ledger 聚合推迟。

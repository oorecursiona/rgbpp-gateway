# RGB++ 测试客户端：发行、转账、双向 Leap

`scripts/rgbpp.ts` 是一个命令行客户端，用来在 testnet4 上把一个 xUDT 从发行走到双向跨链：

| 命令 | 做什么 | 上链 |
|---|---|---|
| `launch` | 发行 xUDT（RGB++ launch），总量绑定在发行人的 BTC UTXO 上 | 1 笔 CKB（launch cell）+ 1 笔 BTC + 1 笔 CKB |
| `transfer` | 通过**网关 API** 转账，CKB 手续费由网关代付 | 1 笔 BTC，CKB 侧由网关完成 |
| `leap-to-ckb` | BTC → CKB：资产进入 BTC time cell，6 个确认后可领取 | 1 笔 BTC + 1 笔 CKB |
| `unlock` | 领取到期的 BTC time cell，转到 CKB 地址 | 1 笔 CKB |
| `leap-to-btc` | CKB → BTC：把 CKB 地址上的 xUDT 绑定到一个 BTC UTXO | 1 笔 CKB（不需要 BTC 交易） |

它**不用 rgbpp-sdk，也不用 btc-assets-api**。链上结构由 `src/sdk/` 里的一个小 SDK 生成，复用网关自己的代码：

- commitment、RGB++ lock 与 BTC time lock 的 args 和 witness：`src/protocol/`；
- BTC 数据源（Esplora / Blockbook）、SPV service、indexer、CKB 节点：`src/adapters/`；
- 配置文件：就是网关的 `gateway.toml`。

| 文件 | 内容 |
|---|---|
| `src/sdk/layouts.ts` | 各操作的 CKB 交易结构（纯函数），token info 编码，unique type |
| `src/sdk/btc-wallet.ts` | 单私钥 P2WPKH 钱包：选手续费 UTXO（跳过已绑定 RGB++ 的）、签名 |
| `src/sdk/rgbpp.ts` | 操作编排：BTC 侧 → 等确认与 SPV 证明 → CKB 侧定稿；中断后可续 |
| `src/sdk/gateway-client.ts` | 网关 API 客户端（转账） |

launch 和 leap 的交易结构与 RGB++ 钱包、rgbpp-sdk 产生的一致：`test/sdk.test.ts` 用 CKB 测试网上一笔真实 launch 的数据固定了 token info 编码、unique type args 和容量。CKB 手续费由你自己的 CKB 私钥支付：在承诺覆盖的输入和输出之后追加一个手续费输入和找零输出，与网关 paymaster 的做法相同。

## 前提

在**网关所在的服务器上**运行：indexer、SPV service、Blockbook 通常只监听那台机器的 `127.0.0.1`。

- Node 22+，在仓库目录执行过 `npm ci`（需要 dev 依赖里的 `tsx`）。
- 一份能用的网关配置。容器部署时就是 `deploy/gateway.toml`，下文用 `--config deploy/gateway.toml`；不加 `--config` 时默认读 `config/testnet4.toml`。
- `transfer` 需要网关在运行，并有一个应用的 API key（`create-app`，见 [deploy-docker.md](deploy-docker.md#7-注册应用)）。

## 1. 生成测试私钥

```bash
npx tsx scripts/rgbpp.ts keygen
```

写出 `.rgbpp.env`（权限 600，已在 `.gitignore` 里），里面有新生成的 `BTC_PRIVATE_KEY`、`CKB_PRIVATE_KEY`，以及 `GATEWAY_URL`、`GATEWAY_API_KEY` 两行。把 API key 填进去。

**只放测试网的钱。** 私钥以明文存在这个文件里。也可以不用文件，直接设置同名环境变量（环境变量优先）。`BTC_PRIVATE_KEY` 可以是 32 字节 hex，也可以是 WIF；只支持 P2WPKH（`tb1q…`）地址。

## 2. 查看地址并充值

```bash
npx tsx scripts/rgbpp.ts info --config deploy/gateway.toml
```

打印 BTC 地址（`tb1q…`）、CKB 地址（`ckt1…`）、余额、这个 BTC 地址上的 RGB++ 资产（来自 indexer）、CKB 地址上的 UDT，以及本地记录的未完成操作。

- BTC：从 testnet4 水龙头往 `tb1q…` 转几万 sats。每笔 RGB++ 交易花几百到几千 sats 手续费，外加每个绑定输出 546 sats。
- CKB：从 [CKB 测试网水龙头](https://faucet.nervos.org) 往 `ckt1…` 转入。`launch` 默认需要约 1,300 CKB：xUDT cell 1000，token info cell 约 216，手续费，以及钱包找零 cell 的最低占用 61。`leap-to-btc` 每次需要几百 CKB：新 RGB++ cell 254，xUDT 找零 cell 142，被花掉的 xUDT cell 的容量会抵回一部分。其余操作只花手续费。

## 3. 发行

```bash
npx tsx scripts/rgbpp.ts launch --config deploy/gateway.toml --name "Test Coin" --symbol TST --decimals 8 --amount 2100000000000000
```

`--amount` 是**原始单位**（不乘 decimals）：上例是 21,000,000 个 8 位小数的币。

过程：

1. 没给 `--seal` 时，先发一笔 BTC 交易，造一个 546 sats 的新 UTXO 作为 seal。
2. 在 CKB 上建 launch cell：一个空 cell，RGB++ lock 绑定到 seal，容量 = xUDT cell（`--xudt-capacity`，默认 1000 CKB）+ token info cell。这一步等 CKB 上链。
3. 构造 launch 交易，发 BTC 交易：输入是 seal 和手续费 UTXO，输出依次是 OP_RETURN（commitment）、给自己的 546 sats（vout 1，总量绑定在这里）、找零。
4. 等 BTC 确认（按配置的 `required_confirmations`，默认 1），向 SPV service 取证明，在 CKB 上定稿。

结束时打印 **type hash**，后面的命令都用它：

```
launched: type_hash 0x…
```

xUDT 的 args 是 launch cell 的 lock hash，也就是说，这枚币以后不能增发。token info cell 被 BTC time lock 锁定到一个不可解的 lock 上，相当于永久冻结。

xUDT cell 的容量决定之后能经网关转几次：每次转账，收款方拿走 254 CKB，剩下的留在找零 cell 里，找零 cell 也至少要 254 CKB。1000 CKB 够转两次；多转几次就加大 `--xudt-capacity`。

## 4. 转账（经网关）

先为收款方生成一个地址（另一份 env 文件）：

```bash
npx tsx scripts/rgbpp.ts keygen --out .rgbpp-bob.env
```

```bash
npx tsx scripts/rgbpp.ts info --config deploy/gateway.toml --env .rgbpp-bob.env
```

转账：

```bash
npx tsx scripts/rgbpp.ts transfer --config deploy/gateway.toml --type-hash 0x… --to tb1q…:100000000
```

`--to <地址>:<数量>` 可以重复，一笔转给多人。客户端调用 `POST /v1/transactions` 组装，本地签 PSBT，再 `POST …/submit`，然后每 15 秒查一次状态，直到 `completed` 或者其他终态。CKB 手续费由网关代付。

网关只用**已确认**的 UTXO 付 BTC 手续费（`fee_utxo_confirmed_only`）。发行刚结束、找零还没确认时，会返回 `insufficient_btc`，等一个块再试。

## 5. Leap：BTC → CKB

```bash
npx tsx scripts/rgbpp.ts leap-to-ckb --config deploy/gateway.toml --type-hash 0x… --amount 50000000
```

把 `--amount` 从 BTC 地址上的 RGB++ cell 移到一个 BTC time cell。这个 cell 的目标是你的 CKB 地址，也可以用 `--to-ckb ckt1…` 指定别的地址；剩下的数量作为找零，绑定到这笔 BTC 交易的 vout 1。

BTC time lock 要求 BTC 交易满 6 个确认（`btc_time_lock.default_after`）才能领取：

```bash
npx tsx scripts/rgbpp.ts unlock --config deploy/gateway.toml --btc-txid <leap 打印的 BTC txid>
```

`unlock` 会一直等到满 6 个确认、SPV service 给出证明，然后发 CKB 交易，把 xUDT 转到目标地址。也可以在 `leap-to-ckb` 后面加 `--unlock`，让一条命令走完全程（大约一小时）。

## 6. Leap：CKB → BTC

```bash
npx tsx scripts/rgbpp.ts leap-to-btc --config deploy/gateway.toml --type-hash 0x… --amount 20000000
```

把 CKB 地址上的 xUDT 移到 RGB++ lock 下，绑定到一个 BTC UTXO。没给 `--seal txid:vout` 时，先造一个 546 sats 的新 UTXO。只有一笔 CKB 交易；新 cell 的容量（254 CKB）和手续费由 CKB 私钥支付。之后这部分资产就能像其他 RGB++ 资产一样经网关转账。

## 中断与续跑

`launch` 和 `leap-to-ckb` 在广播 BTC 交易**之前**，就把要定稿的内容写进 `.rgbpp-state/<BTC txid>.json`（用 `RGBPP_STATE_DIR` 改目录）。命令被打断，或者 SPV service 迟迟不出证明，都可以续跑：

```bash
npx tsx scripts/rgbpp.ts resume --config deploy/gateway.toml
```

不带参数时处理所有记录；`--btc-txid` 只处理一笔。已经在 CKB 上确认的操作会跳过，不会重复发送。记录文件里有 BTC 原始交易和 CKB 虚拟交易，没有私钥。

## 排错

| 现象 | 原因与处理 |
|---|---|
| `SPV service pending: 23102 …` 等，一直在等 | SPV service 还没跟上块头或链上 client，见 [deploy-docker.md](deploy-docker.md#排错) 中 SPV 一行。命令会自己继续等；也可以 Ctrl-C，稍后 `resume` |
| `the SPV service keeps refusing the proof` | 连续 10 次被拒（如 21101）。查 SPV service 和它连的 bitcoind，修好后 `resume` |
| `-32602 … is not the transaction at index N in its block` | 交易所在的区块变了（testnet4 经常重组），传给 SPV service 的位置是旧区块里的。新版每次请求证明前都重新取位置；旧版本遇到这个错误时，更新代码后 `resume` |
| `not enough free BTC` | BTC 地址上能付手续费的 UTXO 不够。小于等于 1000 sats 的、已经绑定 RGB++ cell 的 UTXO 都不算 |
| `not enough capacity for a change cell` | leap 留下的找零 cell 不够 254 CKB。改为 leap 全部余额，或者先经网关把资产合并到容量更大的 cell |
| `skipping seal …: it also carries … other assets` | 这个 UTXO 上还绑着别的资产。客户端不碰这类 UTXO，以免顺带花掉它们；先经网关转一次，把资产分开 |
| `error: indexer: fetch failed` | `[indexer].base_url` 连不上。要在服务器上运行，或者改配置 |
| `transfer` 返回 `insufficient_capacity` | 发送方 cell 的容量不够分出收款 cell 和找零 cell，见第 3 步末尾 |

## 尚未在链上验证

交易结构已经对照链上真实的 launch 和 leap 核对过，整套流程在单元测试里用模拟的两条链跑通。但还没有在 testnet4 上真实跑过一遍：那时 RGB++ lock、BTC time lock 和 SPV 证明才会真正生效。第一次 `launch` 就是这一项的验收。

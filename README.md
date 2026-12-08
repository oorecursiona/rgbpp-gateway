# rgbpp-gateway

面向 RGB++ 应用的交易服务：通过 rgbpp-indexer 查询资产和绑定关系，组装交易，提供 CKB 手续费代付，持续推进跨链交易，并统一提供部分 Bitcoin 查询接口。

设计见 [docs/fable-design.md](docs/fable-design.md)，实现状态与偏离见 [docs/implementation.md](docs/implementation.md)，接口以生成的 [docs/openapi.json](docs/openapi.json) 为准。

当前实现覆盖 P1：BTC → BTC 的 xUDT 转账（`udt_transfer`）从组装、提交、跟踪到完成，CKB 手续费由 paymaster 池代付，BTC 透传与 indexer 只读接口透出。

## 运行

依赖：Node.js ≥ 22、PostgreSQL、rgbpp-indexer、BTC 数据源（Esplora 或 Blockbook）、ckb-bitcoin-spv-service、CKB 节点。

```bash
npm ci
npm run build
```

```bash
node dist/main.js migrate --config config/testnet.toml
```

```bash
node dist/main.js create-app --config config/testnet.toml --id myapp --name "My App"
```

```bash
PAYMASTER_PRIVATE_KEY=0x… node dist/main.js pool-sync --config config/testnet.toml
```

```bash
node dist/main.js serve --config config/testnet.toml --role api
```

```bash
PAYMASTER_PRIVATE_KEY=0x… node dist/main.js serve --config config/testnet.toml --role worker
```

BTC testnet4 用 `config/testnet4.toml`，它是 CKB 测试网上的另一套 RGB++ 部署：indexer、BTC 数据源、SPV service 都要换成 testnet4 的，paymaster 私钥也要与 testnet3 网关不同，见 [docs/implementation.md](docs/implementation.md#网络)。

容器部署（Docker Compose，`deploy/`）见 [docs/deploy-docker.md](docs/deploy-docker.md)。

在 testnet4 上发行 xUDT、经网关转账、双向 Leap 的命令行客户端见 [docs/rgbpp-cli.md](docs/rgbpp-cli.md)。它基于 `src/sdk/`，不用 rgbpp-sdk 和 btc-assets-api。

API 进程不读取 paymaster 私钥；签名只发生在 worker 里（§7.6）。`DATABASE_URL` 覆盖配置文件里的数据库地址。

部署清单（code hash 与 cell dep）改动后，先在链上核对：

```bash
npx tsx scripts/verify-deployment.ts config/testnet.toml
```

```bash
npx tsx scripts/verify-deployment.ts config/testnet4.toml
```

## 开发

```bash
npm test
```

```bash
npm run typecheck
```

```bash
npm run check:openapi
```

测试用 PGlite（WASM 版 PostgreSQL）跑真实 SQL，用内存中的 BTC / CKB / indexer / SPV 模拟两条链。`test/protocol.test.ts` 用 rgbpp-indexer 的两组真实链上交易固定 commitment 编码；`test/e2e.test.ts` 把一笔转账从 `built` 推到 `completed`；`test/acceptance.test.ts` 对应设计 §14 的 P1 验收用例；`test/testnet4.test.ts` 覆盖 testnet4 配置、全流程和 SPV service 错误码；`test/sdk.test.ts` 用链上真实的 launch 数据固定 `src/sdk` 的交易结构，并在模拟链上跑通发行、双向 Leap 和续跑。

indexer 的 OpenAPI 变化后重新生成客户端类型：

```bash
npm run gen:indexer-types
```

## 代码布局

```
src/
  api/          路由、鉴权、错误映射（Fastify + TypeBox，OpenAPI 由路由生成）
  builder/      udt_transfer 组装：选 cell、容量规则、手续费 UTXO 四项检查、PSBT
  btc/          地址与脚本、PSBT 模板、提交验证器（§5.7）
  service/      组装落库、submit、cancel、状态视图
  tracker/      状态机 worker（§6）
  paymaster/    fee cell 池、定稿（§7.3）、签名前不变量（§7.4）
  protocol/     RGB++ 原语：lock args、commitment、unlock witness
  ports/        IndexerClient / BtcSource / SpvProofProvider / CkbNode / KeyProvider
  adapters/     indexer、Esplora、Blockbook、SPV service、ccc 节点
  sdk/          简易 RGB++ 客户端：launch、leap、BTC time 解锁、网关转账（scripts/rgbpp.ts）
  store/        PostgreSQL 访问、事务边界
migrations/     纯 SQL 迁移
```

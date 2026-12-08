# 容器部署手册

用 Docker Compose 部署 rgbpp-gateway。以 BTC testnet4 为例；testnet3、主网换配置文件即可，步骤相同。

编排文件在 [`deploy/`](../deploy/)，下文命令**都在 `deploy/` 目录下执行**。

## 组成

| 容器 | 作用 | 私钥 |
|---|---|---|
| `postgres` | 网关自己的数据库，只发布到 `127.0.0.1:5433` | — |
| `api` | HTTP 接口：组装、提交、查询 | 没有 |
| `worker` | 状态机推进、CKB 交易定稿与签名、fee cell 池对账 | `PAYMASTER_PRIVATE_KEY` |

`api` 和 `worker` 用同一个镜像，只是 `--role` 不同。两者都用 **host 网络**（仅 Linux）：indexer、SPV service、自建 BTC 数据源通常只监听宿主机的 `127.0.0.1`，bridge 网络里的容器访问不到；用 host 网络后，配置文件里的 `127.0.0.1:…` 就是宿主机上的地址。

以下服务不在这份编排里，需要事先运行：

| 依赖 | testnet4 的要求 |
|---|---|
| rgbpp-indexer | 用 `rgbpp-indexer/config/testnet4.toml` 启动，用自己的数据库，已同步。`/status` 的 `network` 必须是 `testnet4`，否则网关拒绝启动 |
| SPV service | [rgbpp-testnet4-deployment](https://github.com/oorecursiona/rgbpp-testnet4-deployment) 里的 `feat/testnet4` 构建，`serve` 在运行 |
| BTC 数据源 | Esplora（`https://mempool.space/testnet4/api`、自建 electrs）或 Blockbook（如部署自带的 `127.0.0.1:19129`） |
| CKB 节点 | 默认 `https://testnet.ckb.dev/rpc`，需要带 indexer |

宿主机要求：Linux，Docker 24+，Docker Compose v2，能访问上面的服务和 CKB RPC。

## 1. 取代码

```bash
git clone git@github.com:oorecursiona/rgbpp-gateway.git && cd rgbpp-gateway/deploy
```

## 2. 写配置

三个文件都已在 `.gitignore` 里，不会被提交，也不会进入镜像（见 `.dockerignore`）。

```bash
cp env.example .env
```

```bash
cp ../config/testnet4.toml gateway.toml
```

`.env` 里至少改 `POSTGRES_PASSWORD`。

`gateway.toml` 里按本机情况核对：

| 段 | 键 | 说明 |
|---|---|---|
| `[api]` | `bind` | 建议 `127.0.0.1:8090`，前面放反向代理（HTTPS、限流）。`0.0.0.0` 会直接暴露在公网。端口要与 `.env` 的 `API_PORT` 一致（健康检查用） |
| `[indexer]` | `base_url` | testnet4 indexer 的地址。与 testnet3 indexer 同机时两者端口不能相同 |
| `[spv]` | `service_url` | SPV service，部署仓库默认 `http://127.0.0.1:8083` |
| `[btc]` | `source`、`base_url` | 用本机 Blockbook：`source = "blockbook"`、`base_url = "http://127.0.0.1:19129"`；用 mempool.space 保持默认 |
| `[database]` | `url` | **不用改**：编排会注入 `DATABASE_URL`，指向本编排的 Postgres |

## 3. 构建镜像

```bash
docker compose build
```

## 4. 核对链上部署

确认配置里的 cell dep 在链上存活、code hash 对得上、两把锁指向同一个 SPV 实例：

```bash
docker compose run --rm --no-deps api verify-deployment --config /config/gateway.toml
```

每行都应是 ✓，退出码为 0。出现 ✗ 时不要继续，见[排错](#排错)。

再检查 BTC 数据源。`--txid` 填一笔已确认、带地址输出的 testnet4 交易（区块浏览器上随便找一笔）：

```bash
docker compose run --rm --no-deps api btc-check --config /config/gateway.toml --txid <txid>
```

只读，不广播。每行都应是 ✓：tip、费率、交易、原始字节、块内位置、各输出的花费状态、地址 UTXO。

## 5. 初始化数据库

```bash
docker compose up -d --wait postgres
```

```bash
docker compose run --rm api migrate --config /config/gateway.toml
```

## 6. paymaster 私钥与 fee cell 池

**每个网络一把独立的私钥。** testnet3 和 testnet4 的网关都在 CKB 测试网上代付；共用一把私钥，两边的池会导入同一批 cell 并互相花掉。

生成私钥（只写进 `paymaster.env`，不在终端显示）：

```bash
(umask 077 && printf 'PAYMASTER_PRIVATE_KEY=0x%s\n' "$(openssl rand -hex 32)" > paymaster.env)
```

**备份 `paymaster.env`。** 丢了它，池里的 CKB 就取不回来。

查看要充值的地址：

```bash
docker compose run --rm --no-deps worker paymaster-address --config /config/gateway.toml
```

给这个 `ckt1…` 地址转约 16,000 CKB（默认池是 50 个 300 CKB 的 cell，外加手续费和余量）。到账后，**在启动 worker 之前**把它拆成池 cell：

```bash
docker compose run --rm worker pool-refill --config /config/gateway.toml --count 50
```

命令打印 `tx_hash`。等它在 CKB 上确认（[浏览器](https://pudge.explorer.nervos.org)上能看到，通常一分钟内），再导入池：

```bash
docker compose run --rm worker pool-sync --config /config/gateway.toml
```

顺序为什么重要：`pool-sync` 和 worker 每 10 分钟的对账，会把 paymaster 地址上所有不小于 63 CKB 的普通 cell 都收进池，包括刚充值的那一大笔。之后 `pool-refill` 不会去花池里的 cell，会报 `refill would spend a pooled cell`。遇到这种情况，再往地址转一笔独立的资金，对它执行 `pool-refill` 即可；已进池的大 cell 本身也能当 fee cell 用，只是一次只能支撑一笔交易。

## 7. 注册应用

```bash
docker compose run --rm api create-app --config /config/gateway.toml --id demo --name "Demo"
```

API key 只显示这一次，交给调用方保存。调用时带 `Authorization: Bearer <key>`。

## 8. 启动

```bash
docker compose up -d
```

```bash
docker compose ps
```

`api` 应显示 `healthy`，`worker` 为 `running`。启动时网关会核对 indexer 跟随的网络，不是 `testnet4` 就退出，`docker compose logs api` 里能看到原因。

## 9. 验收

```bash
curl -s http://127.0.0.1:8090/ready
```

期望 `"ready": true`、`"transactions_enabled": true`。`transactions_enabled` 为 false 时看 `checks` 里哪一项不是 ok：多半是 indexer 连不上或网络不符。

```bash
curl -s http://127.0.0.1:8090/status
```

看三处：`indexer.index_gap` 不超过配置的 `max_index_gap`（默认 50）；`btc` 有高度、没有 `error`；`paymaster.pool.free` 有数量、`below_watermark` 为 false。

SPV service 能否出证明，网关在第一笔交易走到 `btc_confirmed` 之前不会用到。先在部署仓库里手动验证一次：`tools/spv-service.sh proof <txid> <区块内序号> 1` 应返回 `proof` 和 `spv_client`。

最后用一笔真实的 xUDT 转账走到 `completed`，才算部署完成。

## 日常运维

**日志**

```bash
docker compose logs -f --tail 100 worker
```

日志是单行 JSON，按 `level` 过滤。需要关注的消息：`needs_attention`、`paymaster pool below low watermark`、`SPV service rejects the proof request`、`step crashed`。

**补池**：`/status` 的 `below_watermark` 为 true 时，往 paymaster 地址转一笔新资金，到账后**尽快**按第 6 步执行 `pool-refill`；拆出的 cell 确认后，worker 会在 10 分钟内自动收进池，也可以立刻执行 `pool-sync`。worker 运行期间执行 `pool-refill` 不会花掉池里已登记的 cell；但如果在它之前 worker 的对账已经把新到账的那笔收进了池，`pool-refill` 会报错，处理同第 6 步末尾。

**人工处理**：进入 `needs_attention` 的交易，查清原因后恢复或终止：

```bash
docker compose run --rm api operator resume <tx-id> --config /config/gateway.toml --version <n> --operator <你的名字> --reason "<原因>"
```

`<n>` 是记录当前的 `version`，防止两个人同时操作同一条记录。把 `resume` 换成 `fail` 即终止。

**升级**

```bash
git pull && docker compose build
```

```bash
docker compose run --rm api migrate --config /config/gateway.toml
```

```bash
docker compose up -d
```

worker 停止时有 30 秒宽限期把手头这一轮做完；已签名的交易先落库再发送，被打断也不会丢。

**备份数据库**

```bash
docker compose exec -T postgres pg_dump -U rgbpp -Fc rgbpp_gateway > gateway-$(date +%F).dump
```

用户名和库名按 `.env` 里的 `POSTGRES_USER`、`POSTGRES_DB`。

从备份恢复后，池和预留状态可能落后于链：备份之后签过的交易、租过的 fee cell 都不在库里（设计 §7.2）。当前实现没有自动的恢复对账。恢复后先只启动 `api`，对照链上核对 `ckb_attempts` 里最近的交易和 `paymaster_cells` 的状态，确认无误再启动 `worker`。

**停止**

```bash
docker compose down
```

不加 `-v`。`-v` 会删除数据库卷，连同所有交易记录和池状态。

## 同机运行多个网络

testnet3 与 testnet4 的网关可以在同一台机器上，各用一份 `deploy/` 目录副本（或者一份目录、不同的 `.env`），以下四项必须不同：

| 项 | 位置 |
|---|---|
| `COMPOSE_PROJECT_NAME` | `.env`，决定容器名和数据卷名 |
| `POSTGRES_PORT` | `.env` |
| `[api].bind` 端口与 `API_PORT` | `gateway.toml` 与 `.env` |
| `PAYMASTER_PRIVATE_KEY` | `paymaster.env` |

## 排错

| 现象 | 原因与处理 |
|---|---|
| 启动即退出：`indexer follows testnet, gateway is configured for testnet4` | `[indexer].base_url` 指向了 testnet3 的 indexer |
| `/ready` 中 `indexer: fetch failed` | indexer 不可达。在宿主机上 `curl <base_url>/status` 确认；它是否只监听了别的地址 |
| 组装返回 `503 indexer_syncing` | indexer 落后超过 `max_index_gap`，或状态超过 `max_status_age_secs` 未更新 |
| 组装返回 `503 sponsor_unavailable` | 池空了或应用当日额度用完，看 `/status` 的 `paymaster` |
| 交易停在 `btc_confirmed`，`waiting_for.code` 为 23101/23102/25101/25102/25901 | SPV service 还在追块头或等链上 client 更新。检查它的 `serve` 是否在运行 |
| `waiting_for` 带 `rejected_since` | SPV service 拒绝出证明（如 21101、`InvalidParams`），持续 30 分钟后转 `needs_attention`。查 SPV service 的日志和它连接的 bitcoind |
| `verify-deployment` 出现 `is not live` | Type ID 代码 cell 被升级到了新交易。用 `scripts/find-deployment.ts`（需要 Node）沿 Type ID 找到新位置，更新 `gateway.toml` 后重启 |
| `pool-refill` 报 `refill would spend a pooled cell` | 见第 6 步末尾 |
| `/status` 的 `btc.error` 含 `returned an HTML page` | `base_url` 指向的服务与 `source` 不符（如 Blockbook 地址配了 `source = "esplora"`），或镜像还是不认识 `source` 的旧版本：重新 `docker compose build` 并核对两行 |
| `btc-check` 某行 ✗ | 数据源地址或类型不对（`source` 与 `base_url` 要匹配），或该实例还没同步完。Blockbook 在 `/api/` 里能看到同步高度 |
| macOS / Windows 上连不到宿主机服务 | Docker Desktop 的 host 网络与 Linux 不同。本编排面向 Linux 服务器 |

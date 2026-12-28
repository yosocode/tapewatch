# TapeWatch

**TapeOut Portfolio Tracker & TapeGit Push Gas Estimator** · **TapeOut 资产追踪与 TapeGit 推送 Gas 估算器**

- Live demo / 在线演示: https://yosocode.github.io/tapewatch/
- Source / 源码: https://github.com/yosocode/tapewatch
- License / 许可证: MIT

---

## English

TapeWatch is a tiny, zero-dependency static web app. Paste any `0x` wallet address and it reads, directly from public RPC nodes, the wallet's TapeOut-ecosystem holdings and values them in USD. It also estimates the X Layer gas needed to push a repository to [TapeGit](https://tapegit.com/). It is **read-only**: it never asks you to connect a wallet, sign anything, or share a key.

### Features

- **Live ecosystem bar**: `$BEM` price and 24h change (BNB Chain, GeckoTerminal), TapeLiquid `$TAPE` price and 24h change (X Layer, GeckoTerminal), `OKB` price (darkhouse.online OKB/USDT, fallback OKX), `TapeCode-Test1` floor price (OKX via darkhouse.online), X Layer gas price (gwei) and latest block.
- **Wallet portfolio lookup** (no wallet connect):
  - BNB Chain `$BEM` (`0x5ce033B2bFCa3Af30b3e8C8457DeaF776A8b695a`, 8 decimals) + USD value
  - BNB Chain `BNB` + USD value
  - X Layer `OKB` + USD value
  - X Layer TapeLiquid `$TAPE` (`0x8f2d517D3d62019CD8D7F08ae178Be05BBb6EBE3`, 8 decimals) + USD value
  - X Layer `TapeCode-Test1` NFTs (`0x0e91460D6823C711643e650A9a4C0cc21DE41614`, ERC-721 `balanceOf`) + floor value in OKB and USD
  - Total portfolio value, explorer links (BscScan, OKLink X Layer, darkhouse.online, TapeLiquid)
  - One-click sample addresses, shareable `?addr=0x...` links, and a watchlist saved in `localStorage`
- **TapeGit push gas estimator**: enter a `.git` size (KB / MB / bytes) or use the presets 50 KB, 200 KB, 650 KB, 2 MB. Uses live X Layer `eth_gasPrice` and the live OKB price to show chunks, calldata gas, overhead, total gas, OKB cost and USD cost, plus a storage-inclusive reference figure.
- **UI**: English / 简体中文 switch, Auto / Dark / Light / Black themes (applied before first paint, saved in `localStorage`), responsive mobile and desktop layout.

### Gas model

TapeGit's writer stores files on the X Layer SiteRegistry in chunks of at most **24,000 bytes**, one chunk per transaction. TapeWatch estimates the calldata part:

```
chunks        = ceil(bytes / 24,000)
calldata gas  = bytes × 16 + chunks × (32 × 8 + 80) × 16     (data + ABI argument overhead)
overhead      = chunks × 21,000                               (base transaction cost)
total gas     = calldata gas + overhead
cost (OKB)    = total gas × gasPrice / 1e18
```

This is an estimate. Container setup, ref updates, contract storage and retries add extra gas. The "reference incl. contract storage" row applies the per-chunk gas formula used by the TapeGit helper, which includes storage costs.

### Architecture

```
index.html        markup + theme/language bootstrap in <head>
css/styles.css    4 themes via CSS variables on :root[data-theme]
js/logic.js       pure functions (validation, BigInt formatting, totals, gas math) — browser + Node
js/i18n.js        English + Simplified Chinese strings
js/app.js         RPC/API reads, rendering, watchlist, theme & language switching
test/run.js       zero-dependency Node test suite
```

RPC fallbacks: BNB Chain `bsc-dataseed.binance.org`, `bsc-dataseed1.defibit.io`, `bsc-rpc.publicnode.com`; X Layer `xlayerrpc.okx.com`, `rpc.xlayer.tech`.

### Run locally

```bash
git clone https://github.com/yosocode/tapewatch.git
cd tapewatch
python3 -m http.server 8000
# open http://localhost:8000
```

### Tests

```bash
node test/run.js
```

The suite checks address validation, 8-decimal `$BEM` / `$TAPE` and 18-decimal `OKB` / `BNB` BigInt formatting, portfolio total math, NFT floor valuation and the TapeGit gas estimator.

### Fork on TapeGit

1. Open https://tapegit.com/ and create or claim a circuit container.
2. Add this repository as a TapeGit remote and push it (`git push`). The repo is small on purpose so the on-chain push stays cheap — use the estimator on the live demo to preview the cost.
3. Forks keep the upstream link, so improvements can flow back.

---

## 简体中文

TapeWatch 是一个极小的零依赖静态网页应用。粘贴任意 `0x` 钱包地址，它会直接从公共 RPC 节点读取该钱包在 TapeOut 生态中的持仓并换算成美元价值，同时估算将仓库推送到 [TapeGit](https://tapegit.com/) 所需的 X Layer Gas。它是**只读**的：从不要求连接钱包、签名或提供私钥。

### 功能

- **实时生态行情**：`$BEM` 价格与 24 小时涨跌（BNB 链，GeckoTerminal）、TapeLiquid `$TAPE` 价格与 24 小时涨跌（X Layer，GeckoTerminal）、`OKB` 价格（darkhouse.online OKB/USDT，备用 OKX）、`TapeCode-Test1` 地板价（经 darkhouse.online 获取 OKX 数据）、X Layer Gas 价格（gwei）与最新区块。
- **钱包资产查询**（无需连接钱包）：
  - BNB 链 `$BEM`（`0x5ce033B2bFCa3Af30b3e8C8457DeaF776A8b695a`，8 位小数）及美元价值
  - BNB 链 `BNB` 及美元价值
  - X Layer `OKB` 及美元价值
  - X Layer TapeLiquid `$TAPE`（`0x8f2d517D3d62019CD8D7F08ae178Be05BBb6EBE3`，8 位小数）及美元价值
  - X Layer `TapeCode-Test1` NFT（`0x0e91460D6823C711643e650A9a4C0cc21DE41614`，ERC-721 `balanceOf`）及按地板价计算的 OKB 与美元价值
  - 资产总价值，以及浏览器链接（BscScan、OKLink X Layer、darkhouse.online、TapeLiquid）
  - 一键示例地址、可分享的 `?addr=0x...` 链接、保存在 `localStorage` 的关注列表
- **TapeGit 推送 Gas 估算**：输入 `.git` 大小（KB / MB / 字节）或点击预设 50 KB、200 KB、650 KB、2 MB。使用实时 X Layer `eth_gasPrice` 与 OKB 价格，显示分块数、Calldata Gas、开销、总 Gas、OKB 费用与美元费用，并给出含合约存储的参考值。
- **界面**：English / 简体中文切换，自动 / 深色 / 浅色 / 纯黑 四种主题（首屏渲染前应用，保存在 `localStorage`），适配手机与桌面。

### Gas 模型

TapeGit 写入器将文件以最多 **24,000 字节** 的分块存入 X Layer SiteRegistry，每笔交易写入一个分块。TapeWatch 估算其中的 Calldata 部分：

```
分块数        = ceil(字节数 / 24,000)
Calldata Gas  = 字节数 × 16 + 分块数 × (32 × 8 + 80) × 16     （数据 + ABI 参数开销）
交易开销      = 分块数 × 21,000
总 Gas        = Calldata Gas + 交易开销
费用 (OKB)    = 总 Gas × gasPrice / 1e18
```

仅为估算。容器创建、引用更新、合约存储与重试会带来额外 Gas。“参考值（含合约存储）”一行采用 TapeGit 助手的每块 Gas 公式，已包含存储成本。

### 本地运行

```bash
git clone https://github.com/yosocode/tapewatch.git
cd tapewatch
python3 -m http.server 8000
# 打开 http://localhost:8000
```

### 测试

```bash
node test/run.js
```

测试覆盖地址校验、8 位小数 `$BEM` / `$TAPE` 与 18 位小数 `OKB` / `BNB` 的 BigInt 格式化、资产合计计算、NFT 地板价估值以及 TapeGit Gas 估算。

### 在 TapeGit 上 Fork

1. 打开 https://tapegit.com/ 创建或领取一个电路容器。
2. 将本仓库添加为 TapeGit 远程并推送（`git push`）。仓库特意保持很小，使链上推送更便宜 — 可在在线演示中用估算器预览费用。
3. Fork 会保留上游链接，改进可以回流。

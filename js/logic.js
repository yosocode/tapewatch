/* TapeWatch pure logic — no DOM, no network. Works in the browser (window.TWLogic) and Node (module.exports). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TWLogic = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var TOKENS = {
    BEM:  { symbol: 'BEM',  chain: 'BSC',     chainId: 56,  decimals: 8,  address: '0x5ce033B2bFCa3Af30b3e8C8457DeaF776A8b695a' },
    TAPE: { symbol: 'TAPE', chain: 'X Layer', chainId: 196, decimals: 8,  address: '0x8f2d517D3d62019CD8D7F08ae178Be05BBb6EBE3' },
    BNB:  { symbol: 'BNB',  chain: 'BSC',     chainId: 56,  decimals: 18, address: null },
    OKB:  { symbol: 'OKB',  chain: 'X Layer', chainId: 196, decimals: 18, address: null },
    NFT:  { symbol: 'TapeCode-Test1', chain: 'X Layer', chainId: 196, address: '0x0e91460D6823C711643e650A9a4C0cc21DE41614' }
  };

  // TapeGit writer rules (SiteRegistry on X Layer): one chunk <= 24,000 bytes per transaction.
  var CHUNK_BYTES = 24000;
  var TX_BASE_GAS = 21000;
  var CALLDATA_GAS_PER_BYTE = 16;
  var ABI_OVERHEAD_BYTES = 32 * 8 + 80; // appendChunk selector/args words + typical path

  /* Accepts an uppercase 0X prefix too (some wallets / explorers print it that way). */
  function isAddress(s) {
    return typeof s === 'string' && /^0[xX][0-9a-fA-F]{40}$/.test(s.trim());
  }

  function normalizeAddress(s) {
    if (!isAddress(s)) return null;
    return '0x' + s.trim().slice(2).toLowerCase();
  }

  function toBigInt(v) {
    if (typeof v === 'bigint') return v;
    if (typeof v === 'number') {
      if (!Number.isFinite(v) || !Number.isInteger(v)) throw new Error('not an integer');
      return BigInt(v);
    }
    if (typeof v === 'string') {
      var t = v.trim();
      if (/^0x[0-9a-fA-F]*$/.test(t)) return t.length === 2 ? 0n : BigInt(t);
      if (/^[0-9]+$/.test(t)) return BigInt(t);
    }
    throw new Error('invalid integer');
  }

  /* Format a raw integer amount with the given decimals, using BigInt only (no precision loss). */
  function formatUnits(raw, decimals, maxFrac) {
    var v = toBigInt(raw);
    var neg = v < 0n;
    if (neg) v = -v;
    var base = 10n ** BigInt(decimals);
    var whole = (v / base).toString();
    var frac = (v % base).toString().padStart(decimals, '0');
    if (typeof maxFrac === 'number') frac = frac.slice(0, Math.max(0, maxFrac));
    frac = frac.replace(/0+$/, '');
    whole = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return (neg ? '-' : '') + whole + (frac ? '.' + frac : '');
  }

  /* Numeric value of a raw amount (for USD math). */
  function toNumber(raw, decimals) {
    var v = toBigInt(raw);
    var base = 10n ** BigInt(decimals);
    var whole = v / base;
    var frac = v % base;
    return Number(whole) + Number(frac) / Number(base);
  }

  function isFiniteNum(x) { return typeof x === 'number' && Number.isFinite(x); }

  /* parts: [{ key, amount, price }] — amount in tokens (number), price USD (number|null).
     Returns per-part USD and total. Missing price with non-zero amount marks the total partial. */
  function portfolioTotal(parts) {
    var rows = [];
    var total = 0;
    var partial = false;
    (parts || []).forEach(function (p) {
      var amount = isFiniteNum(p.amount) ? p.amount : null;
      var price = isFiniteNum(p.price) ? p.price : null;
      var usd = null;
      if (amount !== null && price !== null) usd = amount * price;
      else if (amount === 0) usd = 0;
      else if (amount !== null) partial = true;
      else partial = true;
      if (usd !== null) total += usd;
      rows.push({ key: p.key, amount: amount, price: price, usd: usd });
    });
    return { rows: rows, total: total, partial: partial };
  }

  /* NFT floor value: count * floorOkb (OKB) and * okbUsd (USD). */
  function nftValue(count, floorOkb, okbUsd) {
    var c = isFiniteNum(count) ? count : null;
    var f = isFiniteNum(floorOkb) ? floorOkb : null;
    var okb = c !== null && f !== null ? c * f : (c === 0 ? 0 : null);
    var usd = okb !== null && isFiniteNum(okbUsd) ? okb * okbUsd : (okb === 0 ? 0 : null);
    return { okb: okb, usd: usd };
  }

  /* Parse a repo size. Accepts "200", "200 KB", "1.5MB", "2 mb". Bare numbers use defaultUnit. */
  function parseSize(input, defaultUnit) {
    if (typeof input === 'number') input = String(input);
    if (typeof input !== 'string') return null;
    var m = input.trim().replace(/,/g, '').match(/^([0-9]*\.?[0-9]+)\s*(b|kb|kib|mb|mib)?$/i);
    if (!m) return null;
    var n = parseFloat(m[1]);
    if (!Number.isFinite(n) || n < 0) return null;
    var unit = (m[2] || defaultUnit || 'KB').toLowerCase();
    var mult = unit === 'b' ? 1 : (unit === 'kb' || unit === 'kib') ? 1024 : 1024 * 1024;
    return Math.round(n * mult);
  }

  /* Calldata-only estimate: per chunk 21,000 base + 16 gas/byte (chunk data + ABI overhead). */
  function estimatePushGas(bytes, gasPriceWei, okbUsd) {
    if (!isFiniteNum(bytes) || bytes < 0) return null;
    bytes = Math.round(bytes);
    var chunks = bytes === 0 ? 0 : Math.ceil(bytes / CHUNK_BYTES);
    var calldataGas = bytes * CALLDATA_GAS_PER_BYTE + chunks * ABI_OVERHEAD_BYTES * CALLDATA_GAS_PER_BYTE;
    var overheadGas = chunks * TX_BASE_GAS;
    var totalGas = calldataGas + overheadGas;
    var price = null;
    try { price = gasPriceWei === null || gasPriceWei === undefined ? null : toBigInt(gasPriceWei); } catch (e) { price = null; }
    var costWei = price !== null ? BigInt(totalGas) * price : null;
    var costOkb = costWei !== null ? toNumber(costWei, 18) : null;
    var costUsd = costOkb !== null && isFiniteNum(okbUsd) ? costOkb * okbUsd : null;

  return {
      bytes: bytes, chunks: chunks, calldataGas: calldataGas, overheadGas: overheadGas, totalGas: totalGas,
      gasPriceWei: price, costWei: costWei, costOkb: costOkb, costUsd: costUsd
    };
  }

  /* TapeGit helper's own per-chunk gas limit formula (includes contract storage), for reference. */
  function tapegitChunkGas(len, pathLen) {
    pathLen = pathLen === undefined ? 80 : pathLen;
    var words = Math.ceil(len / 32);
    return 21000 + 16 * (len + 32 * 8 + pathLen) + 32000 + 200 * (len + 1) + 6 * words + 650000 + 900 * pathLen;
  }

  function estimateStorageGas(bytes) {
    if (!isFiniteNum(bytes) || bytes < 0) return null;
    bytes = Math.round(bytes);
    var chunks = bytes === 0 ? 0 : Math.ceil(bytes / CHUNK_BYTES);
    var gas = 0;
    for (var i = 0; i < chunks; i++) gas += tapegitChunkGas(Math.min(CHUNK_BYTES, bytes - i * CHUNK_BYTES));
    return gas;
  }

  function pctChange(last, open) {
    if (!isFiniteNum(last) || !isFiniteNum(open) || open === 0) return null;
    return (last - open) / open * 100;
  }

  function shortAddr(a) {
    if (!isAddress(a)) return String(a || '');
    a = a.trim();
    return a.slice(0, 6) + '…' + a.slice(-4);
  }


  /* ---------- activity: live trades / transfers & tracked wallets ---------- */
  var ZERO_ADDR = '0x0000000000000000000000000000000000000000';
  var TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

  function topicAddr(t) {
    if (typeof t !== 'string' || t.length < 42) return null;
    var a = '0x' + t.slice(-40).toLowerCase();
    return isAddress(a) ? a : null;
  }
  function num(x) { var n = typeof x === 'number' ? x : parseFloat(x); return Number.isFinite(n) ? n : null; }

  /* GeckoTerminal trade -> normalized row, buy/sell relative to the tracked token
     (GeckoTerminal's kind is relative to the pool base token, which may be the other token). */
  function normalizeTrade(tr, token, key) {
    var a = tr && tr.attributes ? tr.attributes : tr;
    if (!a || typeof a.tx_hash !== 'string') return null;
    token = String(token || '').toLowerCase();
    var from = String(a.from_token_address || '').toLowerCase();
    var to = String(a.to_token_address || '').toLowerCase();
    var side = null, amount = null;
    if (to === token && from !== token) { side = 'buy'; amount = num(a.to_token_amount); }
    else if (from === token && to !== token) { side = 'sell'; amount = num(a.from_token_amount); }
    else return null;
    var ts = Date.parse(a.block_timestamp);
    var maker = normalizeAddress(a.tx_from_address);
    if (!maker || !Number.isFinite(ts)) return null;
    return {
      id: a.tx_hash.toLowerCase() + ':' + key, token: key, side: side, amount: amount,
      usd: num(a.volume_in_usd), wallet: maker, from: null, to: null,
      tx: a.tx_hash.toLowerCase(), time: Math.floor(ts / 1000), block: num(a.block_number), src: 'trade'
    };
  }

  /* ERC-20 / ERC-721 Transfer log -> normalized row. */
  function normalizeTransferLog(log, key, decimals) {
    if (!log || !Array.isArray(log.topics) || String(log.topics[0]).toLowerCase() !== TRANSFER_TOPIC) return null;
    var from = topicAddr(log.topics[1]), to = topicAddr(log.topics[2]);
    if (!from || !to || typeof log.transactionHash !== 'string') return null;
    var amount = null;
    if (log.topics.length >= 4) amount = 1;
    else {
      try { amount = log.data && log.data !== '0x' ? toNumber(log.data, decimals || 0) : 0; } catch (e) { amount = null; }
    }
    var ts = log.blockTimestamp ? parseInt(log.blockTimestamp, 16) : NaN;
    var wallet = from !== ZERO_ADDR ? from : to;
    return {
      id: log.transactionHash.toLowerCase() + ':' + (log.logIndex || '0') + ':' + key,
      token: key, side: from === ZERO_ADDR ? 'mint' : (to === ZERO_ADDR ? 'burn' : 'transfer'),
      amount: amount, usd: null, wallet: wallet, from: from, to: to,
      tx: log.transactionHash.toLowerCase(), time: Number.isFinite(ts) ? ts : null,
      block: log.blockNumber ? parseInt(log.blockNumber, 16) : null, src: 'log'
    };
  }

  /* Merge trades + transfers: newest first; transfers whose tx is already shown as a DEX trade are dropped. */
  function mergeActivity(trades, transfers, limit) {
    var out = [], seen = {}, tradeTx = {};
    (trades || []).forEach(function (r) {
      if (!r) return;
      var k = r.tx + ':' + r.token;
      if (tradeTx[k]) {
        var p = tradeTx[k];
        if (p.amount !== null && r.amount !== null) p.amount += r.amount;
        if (p.usd !== null && r.usd !== null) p.usd += r.usd;
        return;
      }
      tradeTx[k] = r; out.push(r);
    });
    (transfers || []).forEach(function (r) {
      if (!r || tradeTx[r.tx + ':' + r.token] || seen[r.id]) return;
      seen[r.id] = 1; out.push(r);
    });
    out.sort(function (a, b) { return (b.time || 0) - (a.time || 0) || (b.block || 0) - (a.block || 0); });
    return typeof limit === 'number' ? out.slice(0, limit) : out;
  }

  function filterActivity(rows, filter) {
    if (!filter || filter === 'all') return (rows || []).slice();
    return (rows || []).filter(function (r) { return r.token === filter; });
  }

  /* Relative time parts: { unit: 'now'|'s'|'m'|'h'|'d', n } */
  function relativeTime(ts, nowSec) {
    if (!isFiniteNum(ts) || !isFiniteNum(nowSec)) return null;
    var d = Math.max(0, Math.floor(nowSec - ts));
    if (d < 5) return { unit: 'now', n: 0 };
    if (d < 60) return { unit: 's', n: d };
    if (d < 3600) return { unit: 'm', n: Math.floor(d / 60) };
    if (d < 86400) return { unit: 'h', n: Math.floor(d / 3600) };
    return { unit: 'd', n: Math.floor(d / 86400) };
  }

  /* EIP-7702 delegated EOAs carry a 23-byte designator (0xef0100 || address); anything larger is a contract. */
  function isContractCode(code) {
    if (typeof code !== 'string') return false;
    var hex = code.replace(/^0x/, '');
    if (hex.length <= 2) return false;
    if (hex.length === 46 && hex.slice(0, 6).toLowerCase() === 'ef0100') return false;
    return true;
  }

  /* rows: [{ address, bem, tape, nft, contract }] token amounts as numbers (null = unread).
     prices: { bem, tape, nft } USD per unit. Adds USD fields; drops contracts and the zero address. */
  function valueWallets(rows, prices) {
    prices = prices || {};
    var out = [];
    (rows || []).forEach(function (w) {
      var a = normalizeAddress(w.address);
      if (!a || a === ZERO_ADDR || w.contract) return;
      var part = function (amt, p) {
        if (!isFiniteNum(amt)) return null;
        if (amt === 0) return 0;
        return isFiniteNum(p) ? amt * p : null;
      };
      var ub = part(w.bem, prices.bem), ut = part(w.tape, prices.tape), un = part(w.nft, prices.nft);
      var total = 0, known = false;
      [ub, ut, un].forEach(function (v) { if (v !== null) { total += v; known = true; } });
      out.push({ address: a, bem: w.bem, tape: w.tape, nft: w.nft, usdBem: ub, usdTape: ut, usdNft: un, usd: known ? total : null });
    });
    return out;
  }

  /* Rank by tab: all (total USD), bem, tape, nft (NFT count, then USD). Zero holdings dropped for token tabs. */
  function rankWallets(rows, tab, limit) {
    var key = tab === 'bem' ? 'usdBem' : tab === 'tape' ? 'usdTape' : tab === 'nft' ? 'usdNft' : 'usd';
    var list = (rows || []).filter(function (w) {
      if (tab === 'bem') return isFiniteNum(w.bem) && w.bem > 0;
      if (tab === 'tape') return isFiniteNum(w.tape) && w.tape > 0;
      if (tab === 'nft') return isFiniteNum(w.nft) && w.nft > 0;
      return isFiniteNum(w.usd) && w.usd > 0;
    });
    list.sort(function (a, b) {
      if (tab === 'nft' && b.nft !== a.nft) return b.nft - a.nft;
      var d = (b[key] || 0) - (a[key] || 0);
      if (d) return d;
      return (b.usd || 0) - (a.usd || 0) || (a.address < b.address ? -1 : 1);
    });
    if (typeof limit === 'number') list = list.slice(0, limit);
    return list.map(function (w, i) {
      var c = {};
      Object.keys(w).forEach(function (k) { c[k] = w[k]; });
      c.rank = i + 1; c.score = w[key];
      return c;
    });
  }

  function uniqueAddresses(list) {
    var seen = {}, out = [];
    (list || []).forEach(function (a) {
      var n = normalizeAddress(a);
      if (!n || n === ZERO_ADDR || seen[n]) return;
      seen[n] = 1; out.push(n);
    });
    return out;
  }


  /* ---------- market data parsing (shared by prices + activity) ---------- */
  /* DexScreener /latest/dex/tokens/<addr> -> { price, chg, pools:[{address, vol, liq}] } for pairs where token is the base. */
  function parseDexScreener(json, token) {
    token = String(token || '').toLowerCase();
    var pairs = json && Array.isArray(json.pairs) ? json.pairs : [];
    var pools = [], best = null;
    pairs.forEach(function (p) {
      if (!p || !p.baseToken || String(p.baseToken.address || '').toLowerCase() !== token) return;
      var liq = p.liquidity && isFiniteNum(num(p.liquidity.usd)) ? num(p.liquidity.usd) : 0;
      var vol = p.volume && isFiniteNum(num(p.volume.h24)) ? num(p.volume.h24) : 0;
      var addr = String(p.pairAddress || '').toLowerCase();
      if (isAddress(addr)) pools.push({ address: addr, vol: vol, liq: liq });
      var price = num(p.priceUsd);
      if (price !== null && price > 0 && (!best || liq > best.liq)) {
        var chg = p.priceChange ? num(p.priceChange.h24) : null;
        best = { price: price, chg: chg, liq: liq };
      }
    });
    pools.sort(function (a, b) { return (b.vol - a.vol) || (b.liq - a.liq); });
    return { price: best ? best.price : null, chg: best ? best.chg : null, pools: pools };
  }

  /* GeckoTerminal /tokens/<addr>?include=top_pools -> { price, chg, pools:[{address, vol, liq}] } */
  function parseGeckoToken(json) {
    var d = json && json.data;
    var price = d && d.attributes ? num(d.attributes.price_usd) : null;
    var pools = [], chg = null;
    var top = d && d.relationships && d.relationships.top_pools && d.relationships.top_pools.data && d.relationships.top_pools.data[0];
    (json && Array.isArray(json.included) ? json.included : []).forEach(function (p) {
      if (!p || p.type !== 'pool' || !p.attributes) return;
      var a = p.attributes;
      pools.push({ address: String(a.address || '').toLowerCase(), vol: num((a.volume_usd || {}).h24) || 0, liq: num(a.reserve_in_usd) || 0 });
      if (top && p.id === top.id && a.price_change_percentage) chg = num(a.price_change_percentage.h24);
    });
    pools.sort(function (a, b) { return (b.vol - a.vol) || (b.liq - a.liq); });
    return { price: price !== null && price > 0 ? price : null, chg: chg, pools: pools };
  }

  var DEAD_ADDR = '0x000000000000000000000000000000000000dead';
  /* Known non-wallet addresses (tokens, DEX pools, routers, burn) — excluded even if pool discovery fails. */
  var KNOWN_NON_WALLETS = [
    ZERO_ADDR, DEAD_ADDR,
    '0x5ce033b2bfca3af30b3e8c8457deaf776a8b695a', // $BEM token
    '0x8f2d517d3d62019cd8d7f08ae178be05bbb6ebe3', // $TAPE token
    '0x0e91460d6823c711643e650a9a4c0cc21de41614', // TapeCode-Test1
    // $BEM DEX pools (PancakeSwap / Uniswap on BSC)
    '0x3098d7a051045000d68ec0360753a40c8cabea31',
    '0x2f5ec19ab0583d3fcd9bcbcd9ab416d2858eea38',
    '0x28b12792f9d81bd529bc5572434e861c9edbbbc2',
    '0x063b11e3a2440742ccbcdc574258aa1d63851974',
    '0xcdcd7b7d5069522eb9c903a3dc93e1956463afc9',
    // common routers / managers
    '0x10ed43c718714eb63d5aa57b78b54704e256024e', // PancakeSwap V2 router
    '0x13f4ea83d0bd40e75c8222255bc855a974568dd4', // PancakeSwap Smart Router
    '0x1b81d678ffb9c0263b24a97847620c99d213eb14', // PancakeSwap V3 SwapRouter
    '0x05ff2b0db69458a0750badebc4f9e13add608c7f', // PancakeSwap V1 router
    '0x1111111254eeb25477b68fb85ed929f73a960582', // 1inch V5
    '0x000000000022d473030f116ddee9f6b43ac78ba3'  // Permit2
  ];

  function isKnownNonWallet(addr, extra) {
    var a = normalizeAddress(addr);
    if (!a) return true;
    if (KNOWN_NON_WALLETS.indexOf(a) !== -1) return true;
    if (/^0x0{36,}/.test(a) || /^0x0{4}.*dead$/.test(a)) return true;
    var ex = extra || [];
    for (var i = 0; i < ex.length; i++) if (String(ex[i]).toLowerCase() === a) return true;
    return false;
  }

  /* Verified wallet = code was read on-chain and is exactly empty ('0x'). Unknown (unread) code is NOT verified. */
  function isVerifiedEoa(code) {
    return typeof code === 'string' && /^0x0?$/.test(code.trim().toLowerCase());
  }

  /* ---------- $TAPE price from the TapeLiquid swap contract (X Layer) ----------
     GeckoTerminal's $TAPE price comes from a thin Uniswap v4 "OKB / TAPE 15%" pool whose quote is far
     above the price TapeLiquid itself trades at, and DexScreener does not index $TAPE. The official
     TapeLiquid swap contract 0x58eaD5b41Cfd3627791D439402dd65571c286484 exposes
     previewSwap(uint8 quote, bool tapeIn, uint256 amountIn) -> (fee, out); quote 1 = native OKB.
     Selling 1 TAPE (1e8 units) returns OKB wei, so OKB per TAPE = out / 1e18. */
  var TAPELIQUID_SWAP = '0x58ead5b41cfd3627791d439402dd65571c286484';
  var PREVIEW_SWAP_SELECTOR = '31229486';
  function pad64(hex) { return hex.replace(/^0x/, '').padStart(64, '0'); }
  function tapeQuoteCallData(amountIn) {
    var amt = amountIn === undefined ? 100000000n : toBigInt(amountIn);
    return '0x' + PREVIEW_SWAP_SELECTOR + pad64('1') + pad64('1') + pad64(amt.toString(16));
  }
  /* eth_call result of previewSwap -> OKB per 1 TAPE (number) or null. */
  function parseTapeQuote(result, amountIn) {
    if (typeof result !== 'string' || !/^0x[0-9a-fA-F]{128,}$/.test(result)) return null;
    var out = BigInt('0x' + result.slice(2 + 64, 2 + 128));
    var amt = amountIn === undefined ? 100000000n : toBigInt(amountIn);
    if (out <= 0n || amt <= 0n) return null;
    var perTape = Number(out) / 1e18 / (Number(amt) / 1e8);
    return Number.isFinite(perTape) && perTape > 0 ? perTape : null;
  }
  /* TapeLiquid swap event log: data = abi.encode(uint8 quote, bool tapeIn, uint256 amountIn, uint256 amountOut).
     Returns OKB per TAPE for OKB-quoted swaps (quote 1), else null. */
  function tapeSwapOkbPrice(log) {
    if (!log || typeof log.data !== 'string' || log.data.length < 2 + 256) return null;
    var d = log.data.slice(2);
    var quote = parseInt(d.slice(0, 64), 16), tapeIn = parseInt(d.slice(64, 128), 16) === 1;
    if (quote !== 1) return null;
    var ain = BigInt('0x' + d.slice(128, 192)), aout = BigInt('0x' + d.slice(192, 256));
    var okb = tapeIn ? aout : ain, tape = tapeIn ? ain : aout;
    if (okb <= 0n || tape <= 0n) return null;
    var p = (Number(okb) / 1e18) / (Number(tape) / 1e8);
    return Number.isFinite(p) && p > 0 ? p : null;
  }

  /* ---------- wallet transaction helpers (Address page) ---------- */
  function topicAddress(topic) {
    if (typeof topic !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(topic)) return null;
    return '0x' + topic.slice(26).toLowerCase();
  }
  function addressTopic(addr) {
    var a = normalizeAddress(addr);
    return a ? '0x' + pad64(a) : null;
  }
  /* IN: wallet received (and did not send). OUT: wallet sent. SELF: wallet sent to itself. */
  function transferDirection(from, to, wallet) {
    var w = normalizeAddress(wallet), f = normalizeAddress(from), t = normalizeAddress(to);
    if (!w || (!f && !t)) return null;
    if (f === w && t === w) return 'self';
    if (t === w) return 'in';
    if (f === w) return 'out';
    return null;
  }
  /* Decode one Transfer log that involves the wallet. Handles ERC-20 and ERC-721 (tokenId in topic 3). */
  function walletTransferRow(log, key, decimals, wallet) {
    if (!log || !Array.isArray(log.topics) || String(log.topics[0]).toLowerCase() !== TRANSFER_TOPIC) return null;
    var from = topicAddress(log.topics[1]), to = topicAddress(log.topics[2]);
    if (!from || !to || typeof log.transactionHash !== 'string') return null;
    var dir = transferDirection(from, to, wallet);
    if (!dir) return null;
    var nft = log.topics.length >= 4;
    var amount = null, tokenId = null;
    if (nft) { amount = 1; try { tokenId = BigInt(log.topics[3]).toString(); } catch (e) { tokenId = null; } }
    else { try { amount = log.data && log.data !== '0x' ? toNumber(log.data, decimals || 0) : 0; } catch (e) { amount = null; } }
    var ts = log.blockTimestamp ? parseInt(log.blockTimestamp, 16) : NaN;
    var li = log.logIndex ? parseInt(log.logIndex, 16) : 0;
    return {
      id: log.transactionHash.toLowerCase() + ':' + li + ':' + key,
      token: key, dir: dir, from: from, to: to, amount: amount, tokenId: tokenId,
      kind: from === ZERO_ADDR ? 'mint' : (to === ZERO_ADDR || /^0x0{36,}dead$/.test(to) ? 'burn' : 'transfer'),
      tx: log.transactionHash.toLowerCase(), time: Number.isFinite(ts) ? ts : null,
      block: log.blockNumber ? parseInt(log.blockNumber, 16) : null, logIndex: li
    };
  }
  /* Newest first. Rows from BSC and X Layer have unrelated block numbers, so order by time when both rows have one. */
  function sortWalletTx(rows) {
    return (rows || []).slice().sort(function (a, b) {
      if (a.time && b.time && a.time !== b.time) return b.time - a.time;
      return (b.block || 0) - (a.block || 0) || (b.logIndex || 0) - (a.logIndex || 0) || (b.time || 0) - (a.time || 0);
    });
  }
  function filterWalletTx(rows, filter) {
    if (!filter || filter === 'all') return (rows || []).slice();
    return (rows || []).filter(function (r) { return r && r.token === filter; });
  }
  /* Build the dedicated address page URL, keeping Chinese if that is the current language. */
  function addressPageUrl(addr, lang) {
    var a = normalizeAddress(addr);
    if (!a) return null;
    return 'address.html?addr=' + a + (lang === 'zh' ? '&lang=zh' : '');
  }

  /* ---------- archive balance-change search (full wallet history) ---------- */
  var BALANCE_OF_SELECTOR = '70a08231';
  /* eth_call data for balanceOf(wallet) — works for ERC-20 and ERC-721. */
  function balanceOfData(wallet) {
    var a = normalizeAddress(wallet);
    return a ? '0x' + BALANCE_OF_SELECTOR + pad64(a) : null;
  }
  function hexQty(h) {
    if (typeof h !== 'string' || !/^0x[0-9a-fA-F]*$/.test(h)) return null;
    return h === '0x' ? 0n : BigInt(h);
  }
  /* Evenly spaced sample blocks from "from" to "to" (both included). */
  function sampleBlocks(from, to, step) {
    var out = [];
    if (!(to >= from) || !(step >= 1)) return out;
    for (var b = from; b < to; b += step) out.push(b);
    out.push(to);
    return out;
  }
  /* Intervals (a, b] between consecutive samples whose balances differ. */
  function changedIntervals(points, values) {
    var out = [];
    for (var i = 0; i + 1 < points.length; i++) {
      if (values[i] === null || values[i + 1] === null || values[i] === undefined || values[i + 1] === undefined) continue;
      if (values[i] !== values[i + 1]) out.push({ a: points[i], va: values[i], b: points[i + 1], vb: values[i + 1] });
    }
    return out;
  }
  /* Interior split points dividing (a, b] into k parts (k-ary search). */
  function splitPoints(a, b, k) {
    var out = [];
    if (b - a <= 1) return out;
    if (b - a < k) { out.push(a + Math.floor((b - a) / 2)); return out; } // short interval: bisect
    for (var i = 1; i < k; i++) {
      var p = a + Math.floor((b - a) * i / k);
      if (p > a && p < b && out.indexOf(p) === -1) out.push(p);
    }
    return out;
  }
  /* Given interval {a, va, b, vb} and balances at its interior points, return sub-intervals that still
     contain a change, plus exact change blocks (intervals narrowed to one block). */
  function refineInterval(iv, pts, vals) {
    var ps = [iv.a].concat(pts, [iv.b]);
    var vs = [iv.va].concat(vals, [iv.vb]);
    var next = [], found = [];
    for (var i = 0; i + 1 < ps.length; i++) {
      if (vs[i] === null || vs[i + 1] === null || vs[i] === vs[i + 1]) continue;
      if (ps[i + 1] - ps[i] <= 1) found.push(ps[i + 1]);
      else next.push({ a: ps[i], va: vs[i], b: ps[i + 1], vb: vs[i + 1] });
    }
    return { next: next, found: found };
  }
  /* Merge transfer rows, dropping duplicates (same id). */
  function mergeWalletTx(a, b) {
    var seen = {}, out = [];
    (a || []).concat(b || []).forEach(function (r) {
      if (!r || !r.id || seen[r.id]) return;
      seen[r.id] = 1;
      out.push(r);
    });
    return sortWalletTx(out);
  }
  /* ---------- $BEM miners (home page): aggregate mint Transfer logs (from = 0x0) by miner ---------- */
  function hexToNum(h) {
    if (typeof h === 'number') return h;
    if (typeof h !== 'string') return null;
    try { return Number(BigInt(h)); } catch (e) { return null; }
  }
  /* logs: eth_getLogs results for $BEM Transfer with topic1 = zero address.
     Returns { miners: [...all, sorted by minedBem desc], totalMints, totalMinedBem, uniqueMiners }. */
  function aggregateMiners(logs, decimals) {
    var dec = decimals === undefined ? 8 : decimals;
    var map = {}, order = [], totalMints = 0, totalRaw = 0n;
    (logs || []).forEach(function (lg) {
      if (!lg || !Array.isArray(lg.topics) || lg.topics.length < 3 || lg.removed) return;
      var from = topicAddress(lg.topics[1]);
      var to = topicAddress(lg.topics[2]);
      if (from !== ZERO_ADDR || !to || to === ZERO_ADDR) return;
      var raw;
      try { raw = BigInt(lg.data && lg.data !== '0x' ? lg.data : '0x0'); } catch (e) { return; }
      var block = hexToNum(lg.blockNumber);
      var li = hexToNum(lg.logIndex) || 0;
      if (block === null) return;
      var m = map[to];
      if (!m) { m = map[to] = { address: to, raw: 0n, mints: 0, lastBlock: -1, lastIndex: -1, lastTx: null }; order.push(to); }
      m.raw += raw; m.mints++; totalMints++; totalRaw += raw;
      if (block > m.lastBlock || (block === m.lastBlock && li >= m.lastIndex)) {
        m.lastBlock = block; m.lastIndex = li; m.lastTx = typeof lg.transactionHash === 'string' ? lg.transactionHash.toLowerCase() : null;
      }
    });
    var miners = order.map(function (a) {
      var m = map[a];
      return { address: a, minedBem: toNumber(m.raw, dec), mints: m.mints, lastBlock: m.lastBlock, lastTx: m.lastTx };
    });
    miners = sortMiners(miners, 'mined');
    return { miners: miners, totalMints: totalMints, totalMinedBem: toNumber(totalRaw, dec), uniqueMiners: miners.length };
  }
  /* mode 'mined' (default): most $BEM mined first. mode 'recent': highest lastBlock first. */
  function sortMiners(miners, mode) {
    var arr = (miners || []).slice();
    if (mode === 'recent') arr.sort(function (a, b) { return (b.lastBlock - a.lastBlock) || (b.minedBem - a.minedBem) || (a.address < b.address ? -1 : 1); });
    else arr.sort(function (a, b) { return (b.minedBem - a.minedBem) || (b.mints - a.mints) || (a.address < b.address ? -1 : 1); });
    return arr;
  }
  /* Estimate a block's unix time from the head block time and seconds per block. */
  function estimateBlockTime(block, headBlock, headTime, secPerBlock) {
    if (![block, headBlock, headTime, secPerBlock].every(function (x) { return typeof x === 'number' && isFinite(x); })) return null;
    return Math.round(headTime - Math.max(0, headBlock - block) * secPerBlock);
  }

  return {
    ZERO_ADDR: ZERO_ADDR, DEAD_ADDR: DEAD_ADDR, TRANSFER_TOPIC: TRANSFER_TOPIC,
    TAPELIQUID_SWAP: TAPELIQUID_SWAP, tapeQuoteCallData: tapeQuoteCallData, parseTapeQuote: parseTapeQuote, tapeSwapOkbPrice: tapeSwapOkbPrice,
    topicAddress: topicAddress, addressTopic: addressTopic, transferDirection: transferDirection, walletTransferRow: walletTransferRow,
    sortWalletTx: sortWalletTx, filterWalletTx: filterWalletTx, mergeWalletTx: mergeWalletTx,
    balanceOfData: balanceOfData, hexQty: hexQty, sampleBlocks: sampleBlocks, changedIntervals: changedIntervals,
    splitPoints: splitPoints, refineInterval: refineInterval, addressPageUrl: addressPageUrl,
    parseDexScreener: parseDexScreener, parseGeckoToken: parseGeckoToken, isKnownNonWallet: isKnownNonWallet, isVerifiedEoa: isVerifiedEoa, KNOWN_NON_WALLETS: KNOWN_NON_WALLETS,
    normalizeTrade: normalizeTrade, normalizeTransferLog: normalizeTransferLog,
    mergeActivity: mergeActivity, filterActivity: filterActivity, relativeTime: relativeTime,
    isContractCode: isContractCode, valueWallets: valueWallets, rankWallets: rankWallets, uniqueAddresses: uniqueAddresses,
    TOKENS: TOKENS, CHUNK_BYTES: CHUNK_BYTES, TX_BASE_GAS: TX_BASE_GAS,
    isAddress: isAddress, normalizeAddress: normalizeAddress, toBigInt: toBigInt,
    formatUnits: formatUnits, toNumber: toNumber, portfolioTotal: portfolioTotal, nftValue: nftValue,
    parseSize: parseSize, estimatePushGas: estimatePushGas, estimateStorageGas: estimateStorageGas,
    tapegitChunkGas: tapegitChunkGas, pctChange: pctChange, shortAddr: shortAddr,
    aggregateMiners: aggregateMiners, sortMiners: sortMiners, estimateBlockTime: estimateBlockTime
  };
});

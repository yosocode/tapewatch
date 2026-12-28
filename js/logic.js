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

  function isAddress(s) {
    return typeof s === 'string' && /^0x[0-9a-fA-F]{40}$/.test(s.trim());
  }

  function normalizeAddress(s) {
    if (!isAddress(s)) return null;
    return s.trim().toLowerCase();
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

  return {
    TOKENS: TOKENS, CHUNK_BYTES: CHUNK_BYTES, TX_BASE_GAS: TX_BASE_GAS,
    isAddress: isAddress, normalizeAddress: normalizeAddress, toBigInt: toBigInt,
    formatUnits: formatUnits, toNumber: toNumber, portfolioTotal: portfolioTotal, nftValue: nftValue,
    parseSize: parseSize, estimatePushGas: estimatePushGas, estimateStorageGas: estimateStorageGas,
    tapegitChunkGas: tapegitChunkGas, pctChange: pctChange, shortAddr: shortAddr
  };
});

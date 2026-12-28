/* tapewatch-worker — https://tapewatch.darkhouse.online
   GET /api/tx?addr=0x...  Full-history $BEM (BSC), $TAPE + TapeCode-Test1 NFT (X Layer) IN/OUT transfers for ANY wallet.
     - $BEM / $TAPE: OKX wallet trade-history (≈300 ms, paginated with globalIndex) gives every tx that changed the
       wallet's balance; one batched eth_getTransactionReceipt per chain returns the exact Transfer logs (from, to,
       amount, logIndex). If receipts are slow/unavailable the OKX rows are returned as-is (dir/amount/time/txHash).
     - NFT: X Layer archive balanceOf binary search (catches zero -> zero history), then Transfer logs at the change blocks.
   Edge cache (caches.default) 60 s, clean responses only.
   Everything else: reverse-proxy of https://yosocode.github.io/tapewatch/ so the subdomain serves the TapeWatch app. */

const BEM = '0x5ce033b2bfca3af30b3e8c8457deaf776a8b695a';
const TAPE = '0x8f2d517d3d62019cd8d7f08ae178be05bbb6ebe3';
const NFT = '0x0e91460d6823c711643e650a9a4c0cc21de41614';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const ZERO = '0x0000000000000000000000000000000000000000';
const DEPLOY = { nft: 72863247 };
const BSC_RPCS = ['https://bsc-mainnet.public.blastapi.io', 'https://bsc-dataseed.bnbchain.org', 'https://bsc.rpc.sentio.xyz'];
const XL_RPCS = ['https://rpc.xlayer.tech', 'https://xlayerrpc.okx.com'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const UPSTREAM = 'https://yosocode.github.io/tapewatch';
const CACHE_TTL = 30;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(obj, status, extra) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, CORS, extra || {}),
  });
}

function timeout(ms) {
  return new Promise((_, rej) => setTimeout(() => rej(new Error('timeout ' + ms)), ms));
}
function withTimeout(p, ms) { return Promise.race([p, timeout(ms)]); }

async function fetchJson(url, opts, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, Object.assign({}, opts || {}, { signal: ctrl.signal }));
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

/* JSON-RPC with endpoint fallback. body is an object or a batch array. */
async function rpc(urls, body, ms) {
  let lastErr = null;
  for (const u of urls) {
    try {
      const r = await fetchJson(u, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': UA }, body: JSON.stringify(body) }, ms);
      if (Array.isArray(body)) {
        if (!Array.isArray(r)) throw new Error('bad batch response');
        return r;
      }
      if (r && r.error) throw new Error(JSON.stringify(r.error).slice(0, 120));
      return r;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('rpc failed');
}

const hex = (n) => '0x' + n.toString(16);
const topicAddr = (t) => (t && t.length >= 42 ? '0x' + t.slice(-40).toLowerCase() : null);
const pad = (a) => '0x70a08231' + '0'.repeat(24) + a.slice(2).toLowerCase();

function dirOf(from, to, w) {
  if (from === w && to === w) return 'self';
  if (to === w) return 'in';
  if (from === w) return 'out';
  return null;
}
function kindOf(from, to) {
  if (from === ZERO) return 'mint';
  if (to === ZERO || /^0x0{36,}dead$/.test(to)) return 'burn';
  return 'transfer';
}
function units(data, dec) {
  try {
    const v = BigInt(data && data !== '0x' ? data : '0x0');
    const base = 10n ** BigInt(dec);
    const whole = v / base, frac = v % base;
    return Number(whole) + Number(frac) / Number(base);
  } catch (e) { return null; }
}

/* ---------- OKX trade history (tx discovery) ---------- */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OKX_BASE = 'https://web3.okx.com/priapi/v1/dx/market/v2/pnl/wallet-profile/trade-history';
async function okxPage(wallet, chainId, token, cursor, ms) {
  let url = OKX_BASE + '?walletAddress=' + wallet + '&chainId=' + chainId + '&pageSize=100&tokenContractAddress=' + token;
  if (cursor) url += '&globalIndex=' + encodeURIComponent(cursor);
  let d;
  try {
    d = await fetchJson(url, { headers: { 'user-agent': UA, accept: 'application/json' } }, ms);
  } catch (e) {
    if (!/HTTP 429/.test(String(e && e.message))) throw e;
    await sleep(150); // one quick retry on 429
    d = await fetchJson(url, { headers: { 'user-agent': UA, accept: 'application/json' } }, ms);
  }
  if (!d || d.code !== 0 || !d.data) throw new Error('okx bad response');
  const rows = Array.isArray(d.data.rows) ? d.data.rows : [];
  return { rows, hasNext: !!d.data.hasNext && rows.length > 0 };
}

/* At most 2 pages (pageSize=100 -> max 200 newest rows) per token, so busy wallets stay well under the
   Workers free-plan limit of 50 subrequests. truncated=true when older rows exist. */
async function okxHistory(wallet, chainId, token) {
  const first = await okxPage(wallet, chainId, token, null, 2500);
  const all = first.rows.slice();
  let truncated = false;
  if (first.hasNext) {
    const cursor = first.rows[first.rows.length - 1].globalIndex;
    try {
      const second = await okxPage(wallet, chainId, token, cursor, 2500);
      all.push(...second.rows);
      truncated = second.hasNext;
    } catch (e) { truncated = true; }
  }
  const seen = new Set();
  const rows = all.filter((r) => { const k = r.globalIndex || (r.txHash + ':' + r.type + ':' + r.amount); if (seen.has(k)) return false; seen.add(k); return true; });
  return { rows, truncated };
}

/* OKX type: 1 = buy, 3 = receive -> IN; 2 = sell, 4 = send -> OUT (fallback only, when receipts are missing). */
function okxFallbackRow(r, key, chain, wallet) {
  const t = Number(r.type);
  const dir = t === 1 || t === 3 ? 'in' : 'out';
  const amt = Number(r.amount);
  const tx = String(r.txHash || '').toLowerCase();
  const ts = r.blockTime ? Math.floor(Number(r.blockTime) / 1000) : null;
  return {
    id: tx + ':okx' + (r.globalIndex || '') + ':' + key,
    token: key, chain, dir, from: dir === 'out' ? wallet : null, to: dir === 'in' ? wallet : null,
    amount: Number.isFinite(amt) ? amt : null, tokenId: null, kind: 'transfer',
    tx, txHash: tx, block: r.blockHeight ? Number(r.blockHeight) : null, time: ts, ts, logIndex: 0, enriched: false,
  };
}

async function receipts(urls, hashes, ms) {
  if (!hashes.length) return {};
  const out = {};
  const chunks = [];
  for (let i = 0; i < hashes.length && i < 200; i += 100) chunks.push(hashes.slice(i, i + 100));
  await Promise.all(chunks.map(async (hs) => {
    const batch = hs.map((h, i) => ({ jsonrpc: '2.0', id: i, method: 'eth_getTransactionReceipt', params: [h] }));
    try {
      const res = await rpc(urls, batch, ms);
      for (const r of res) if (r && typeof r.id === 'number' && r.result) out[hs[r.id]] = r.result;
    } catch (e) { /* leave missing -> fallback rows */ }
  }));
  return out;
}

/* One row per OKX history row. Receipt logs give exact from/to: pick the wallet's transfer whose amount matches the
   OKX amount; otherwise, if every wallet log in the tx has the same direction (e.g. reward mints split into many
   Transfer logs), use that direction and the counterparty of the largest log. */
function enrichOkxRow(r, rec, tokenAddr, key, chain, wallet) {
  const base = okxFallbackRow(r, key, chain, wallet);
  if (!rec) return base;
  const logs = [];
  for (const l of rec.logs || []) {
    if (!l || String(l.address).toLowerCase() !== tokenAddr || !Array.isArray(l.topics) || String(l.topics[0]).toLowerCase() !== TRANSFER) continue;
    const from = topicAddr(l.topics[1]), to = topicAddr(l.topics[2]);
    const dir = dirOf(from, to, wallet);
    if (!dir) continue;
    logs.push({ from, to, dir, amount: units(l.data, 8), li: l.logIndex ? parseInt(l.logIndex, 16) : 0 });
  }
  if (!logs.length) return base;
  const want = Number(r.amount);
  let pick = logs.find((l) => l.amount !== null && Math.abs(l.amount - want) <= Math.max(1e-8, Math.abs(want) * 1e-6));
  if (!pick) {
    const dirs = new Set(logs.map((l) => l.dir));
    if (dirs.size === 1) pick = logs.slice().sort((a, b) => (b.amount || 0) - (a.amount || 0))[0];
    else pick = logs.find((l) => l.dir === base.dir) || logs[0];
  }
  const ts = rec.blockTimestamp ? parseInt(rec.blockTimestamp, 16) : base.time;
  return Object.assign(base, {
    id: base.tx + ':' + pick.li + ':' + key + ':' + (r.globalIndex || ''),
    dir: pick.dir, from: pick.from, to: pick.to, kind: kindOf(pick.from, pick.to), logIndex: pick.li,
    block: rec.blockNumber ? parseInt(rec.blockNumber, 16) : base.block,
    time: Number.isFinite(ts) ? ts : base.time, ts: Number.isFinite(ts) ? ts : base.time, enriched: true,
  });
}

async function tokenHistory(wallet, chainId, tokenAddr, key, chain, urls, deploy, t0) {
  const deadline = t0 + 4500;
  const hist = await okxHistory(wallet, chainId, tokenAddr);
  const okxRows = hist.rows.filter((r) => String(r.tokenContractAddress || '').toLowerCase() === tokenAddr);
  okxRows.sort((a, b) => Number(b.blockHeight) - Number(a.blockHeight));
  const hashes = [];
  for (const r of okxRows) {
    const h = String(r.txHash || '').toLowerCase();
    if (/^0x[0-9a-f]{64}$/.test(h) && !hashes.includes(h)) hashes.push(h);
    if (hashes.length >= 200) break;
  }
  const recs = await receipts(urls, hashes, 2000);
  let enriched = 0;
  const rows = okxRows.map((r) => {
    const row = enrichOkxRow(r, recs[String(r.txHash || '').toLowerCase()], tokenAddr, key, chain, wallet);
    if (row.enriched) enriched++;
    return row;
  });
  const source = !okxRows.length ? 'okx' : (enriched === rows.length ? 'okx+receipts' : (enriched ? 'okx+receipts-partial' : 'okx'));
  return { rows, source, okxRows: okxRows.length, truncated: hist.truncated };
}

/* ---------- NFT: archive balanceOf binary search ---------- */
async function xlBlockNumber() {
  const r = await rpc(XL_RPCS, { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }, 2500);
  return parseInt(r.result, 16);
}
async function balances(token, wallet, blocks) {
  const data = pad(wallet);
  const out = new Array(blocks.length).fill(null);
  const chunks = [];
  for (let i = 0; i < blocks.length; i += 10) chunks.push(i);
  await Promise.all(chunks.map(async (i) => {
    const chunk = blocks.slice(i, i + 10);
    const batch = chunk.map((b, k) => ({ jsonrpc: '2.0', id: k, method: 'eth_call', params: [{ to: token, data }, hex(b)] }));
    let res = null, why = '';
    // Alternate endpoints; retry with a short backoff because X Layer archive nodes intermittently reject batches.
    for (let attempt = 0; attempt < 4 && !res; attempt++) {
      const urls = attempt % 2 ? XL_RPCS.slice().reverse() : XL_RPCS;
      for (const u of urls) {
        try {
          const r = await fetchJson(u, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': UA }, body: JSON.stringify(batch) }, 3000);
          if (Array.isArray(r) && r.length === chunk.length && r.every((x) => x && typeof x.result === 'string')) { res = r; break; }
          why = Array.isArray(r) ? JSON.stringify(r.find((x) => !x || typeof x.result !== 'string') || '').slice(0, 120) : JSON.stringify(r).slice(0, 120);
        } catch (e) { why = String(e && e.message || e); }
      }
      if (!res && attempt < 3) await sleep(120 * (attempt + 1));
    }
    if (!res) throw new Error('balance batch failed: ' + why);
    for (const r of res) {
      if (typeof r.id === 'number') {
        try { out[i + r.id] = BigInt(r.result === '0x' ? '0x0' : r.result); } catch (e) { out[i + r.id] = null; }
      }
    }
    if (out.slice(i, i + chunk.length).some((v) => v === null)) throw new Error('balance item failed');
  }));
  return out;
}

async function nftHistory(wallet) {
  const head = await xlBlockNumber();
  const from = DEPLOY.nft;
  const SEG = 40, NARROW = 99; // coarse grid of SEG intervals; refinement splits an interval into up to SEG parts
  const known = new Map();
  const pts = [];
  const spanAll = Math.max(1, head - from);
  for (let k = 0; k <= SEG; k++) { const b = from + Math.floor((spanAll * k) / SEG); if (!pts.includes(b)) pts.push(b); }
  const vals = await balances(NFT, wallet, pts);
  pts.forEach((b, i) => known.set(b, vals[i]));
  const found = [];
  if (vals[0] !== 0n) found.push([from, from]);
  let active = [];
  for (let i = 1; i < pts.length; i++) if (vals[i] !== vals[i - 1]) active.push([pts[i - 1], pts[i]]);
  while (active.length) {
    const next = [], meta = [], blocks = [];
    for (const iv of active) {
      if (iv[1] - iv[0] <= NARROW) { found.push(iv); continue; }
      const ps = [];
      const span = iv[1] - iv[0];
      const parts = Math.min(SEG, span);
      for (let k = 1; k < parts; k++) { const p = iv[0] + Math.floor((span * k) / parts); if (p > iv[0] && p < iv[1] && !ps.includes(p)) ps.push(p); }
      if (!ps.length) { found.push(iv); continue; }
      meta.push({ iv, ps });
      for (const p of ps) if (!known.has(p) && !blocks.includes(p)) blocks.push(p);
      for (const e of iv) if (!known.has(e) && !blocks.includes(e)) blocks.push(e);
    }
    if (!meta.length) break;
    if (blocks.length) {
      const v2 = await balances(NFT, wallet, blocks);
      blocks.forEach((b, i) => known.set(b, v2[i]));
    }
    for (const m of meta) {
      const seq = [m.iv[0], ...m.ps, m.iv[1]];
      for (let k = 1; k < seq.length; k++) if (known.get(seq[k]) !== known.get(seq[k - 1])) next.push([seq[k - 1], seq[k]]);
    }
    active = next;
  }
  const seen = new Set();
  const ivs = found.filter((iv) => { const k = iv[0] + ':' + iv[1]; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((x, y) => y[1] - x[1]).slice(0, 40);
  if (!ivs.length) return { rows: [], source: 'archive', head };
  const wtopic = '0x' + '0'.repeat(24) + wallet.slice(2);
  const calls = [];
  for (const iv of ivs) {
    const f = iv[0] === iv[1] ? iv[0] : iv[0] + 1;
    calls.push({ address: NFT, fromBlock: hex(f), toBlock: hex(iv[1]), topics: [TRANSFER, wtopic] });
    calls.push({ address: NFT, fromBlock: hex(f), toBlock: hex(iv[1]), topics: [TRANSFER, null, wtopic] });
  }
  const logs = [];
  const groups = [];
  for (let i = 0; i < calls.length; i += 10) groups.push(calls.slice(i, i + 10));
  await Promise.all(groups.map(async (g) => {
    const batch = g.map((f, k) => ({ jsonrpc: '2.0', id: k, method: 'eth_getLogs', params: [f] }));
    let res = null, why = '';
    for (let attempt = 0; attempt < 3 && !res; attempt++) {
      for (const u of (attempt % 2 ? XL_RPCS.slice().reverse() : XL_RPCS)) {
        try {
          const r = await fetchJson(u, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': UA }, body: JSON.stringify(batch) }, 3000);
          if (Array.isArray(r) && r.length === g.length && r.every((x) => x && Array.isArray(x.result))) { res = r; break; }
          why = JSON.stringify(r).slice(0, 120);
        } catch (e) { why = String(e && e.message || e); }
      }
      if (!res && attempt < 2) await sleep(120 * (attempt + 1));
    }
    if (!res) throw new Error('nft logs failed: ' + why);
    for (const r of res) logs.push(...r.result);
  }));
  const needTs = [...new Set(logs.filter((l) => !l.blockTimestamp).map((l) => parseInt(l.blockNumber, 16)))];
  const tsMap = {};
  if (needTs.length) {
    try {
      const res = await rpc(XL_RPCS, needTs.slice(0, 10).map((b, k) => ({ jsonrpc: '2.0', id: k, method: 'eth_getBlockByNumber', params: [hex(b), false] })), 2500);
      for (const r of res) if (r && r.result && typeof r.id === 'number') tsMap[needTs[r.id]] = parseInt(r.result.timestamp, 16);
    } catch (e) { /* time optional */ }
  }
  const rows = [];
  const seenLog = new Set();
  for (const l of logs) {
    const key = l.transactionHash + ':' + l.logIndex;
    if (seenLog.has(key)) continue;
    seenLog.add(key);
    const from = topicAddr(l.topics[1]), to = topicAddr(l.topics[2]);
    const dir = dirOf(from, to, wallet);
    if (!dir || l.topics.length < 4) continue;
    const bn = parseInt(l.blockNumber, 16);
    const ts = l.blockTimestamp ? parseInt(l.blockTimestamp, 16) : tsMap[bn];
    const li = parseInt(l.logIndex, 16);
    const tx = l.transactionHash.toLowerCase();
    rows.push({
      id: tx + ':' + li + ':nft', token: 'nft', chain: 'xlayer', dir, from, to, amount: 1, tokenId: BigInt(l.topics[3]).toString(),
      kind: kindOf(from, to), tx, txHash: tx, block: bn, time: Number.isFinite(ts) ? ts : null, ts: Number.isFinite(ts) ? ts : null, logIndex: li, enriched: true,
    });
  }
  return { rows, source: 'archive', head };
}

function sortRows(rows) {
  return rows.slice().sort((a, b) => {
    if (a.time && b.time && a.time !== b.time) return b.time - a.time;
    if (a.chain === b.chain) return (b.block || 0) - (a.block || 0) || (b.logIndex || 0) - (a.logIndex || 0);
    return (b.time || 0) - (a.time || 0);
  });
}

/* ---------- TapeCode-Test1 artwork: tokenURI(tokenId) -> metadata JSON -> image ---------- */
const nftMemo = new Map(); // tokenId -> image URL (per isolate)
function decodeAbiString(hex) {
  if (typeof hex !== 'string' || !hex.startsWith('0x') || hex.length < 2 + 128) return null;
  const b = hex.slice(2);
  const len = parseInt(b.slice(64, 128), 16);
  if (!Number.isFinite(len) || len <= 0 || len > 2048) return null;
  const data = b.slice(128, 128 + len * 2);
  const bytes = [];
  for (let i = 0; i < data.length; i += 2) bytes.push(parseInt(data.slice(i, i + 2), 16));
  try { return new TextDecoder().decode(new Uint8Array(bytes)); } catch (e) { return null; }
}
async function nftImage(id) {
  const key = String(id);
  if (nftMemo.has(key)) return nftMemo.get(key);
  const cache = caches.default;
  const ck = new Request('https://tapewatch.darkhouse.online/api/nft-meta?id=' + key + '&v=1');
  try {
    const hit = await cache.match(ck);
    if (hit) { const j = await hit.json(); if (j && j.image) { nftMemo.set(key, j.image); return j.image; } }
  } catch (e) {}
  const data = '0xc87b56dd' + BigInt(key).toString(16).padStart(64, '0');
  const res = await rpc(XL_RPCS, { jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: NFT, data }, 'latest'] }, 2500);
  const uri = decodeAbiString(res && res.result);
  if (!uri || !/^https:\/\//.test(uri)) return null;
  const meta = await fetchJson(uri, { headers: { 'user-agent': UA, accept: 'application/json' } }, 2500);
  let image = meta && typeof meta.image === 'string' ? meta.image : null;
  if (image && image.startsWith('ipfs://')) image = 'https://ipfs.io/ipfs/' + image.slice(7);
  if (!image || !/^https:\/\//.test(image)) return null;
  nftMemo.set(key, image);
  try { await cache.put(ck, json({ ok: true, id: key, image }, 200, { 'Cache-Control': 'public, max-age=86400' })); } catch (e) {}
  return image;
}
async function addNftImages(rows) {
  const ids = [...new Set(rows.filter((r) => r.token === 'nft' && r.tokenId != null).map((r) => String(r.tokenId)))].slice(0, 12);
  if (!ids.length) return;
  const got = {};
  await Promise.all(ids.map((id) => withTimeout(nftImage(id), 3500).then((img) => { if (img) got[id] = img; }, () => {})));
  rows.forEach((r) => { if (r.token === 'nft' && r.tokenId != null) r.image = got[String(r.tokenId)] || null; });
}
async function apiNftMeta(url) {
  const id = (url.searchParams.get('id') || '').trim();
  if (!/^\d{1,20}$/.test(id)) return json({ ok: false, error: 'invalid id' }, 400, { 'Cache-Control': 'no-store' });
  try {
    const image = await withTimeout(nftImage(id), 5000);
    return json({ ok: !!image, id, image: image || null }, image ? 200 : 404, { 'Cache-Control': image ? 'public, max-age=86400' : 'no-store' });
  } catch (e) {
    return json({ ok: false, id, image: null, error: String(e && e.message || e) }, 502, { 'Cache-Control': 'no-store' });
  }
}

async function apiTx(request, url, ctx) {
  const t0 = Date.now();
  const raw = (url.searchParams.get('addr') || '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) return json({ ok: false, error: 'invalid address: expected 0x followed by 40 hex characters' }, 400, { 'Cache-Control': 'no-store' });
  const wallet = '0x' + raw.slice(2).toLowerCase();
  const cache = caches.default;
  const cacheKey = new Request('https://tapewatch.darkhouse.online/api/tx?addr=' + wallet + '&v=3', { method: 'GET' });
  const hit = await cache.match(cacheKey);
  if (hit) {
    const body = await hit.text();
    let obj = null;
    try { obj = JSON.parse(body); } catch (e) { obj = null; }
    if (obj) { obj.cached = true; obj.ms = Date.now() - t0; return json(obj, 200, { 'Cache-Control': 'public, max-age=60, s-maxage=60', 'X-TapeWatch-Cache': 'HIT' }); }
  }
  const safe = (p) => p.then((v) => ({ ok: true, v }), (e) => ({ ok: false, error: String(e && e.message || e) }));
  const [bem, tape, nft] = await Promise.all([
    safe(tokenHistory(wallet, 56, BEM, 'bem', 'bsc', BSC_RPCS, 117234424, t0)),
    safe(tokenHistory(wallet, 196, TAPE, 'tape', 'xlayer', XL_RPCS, 72585373, t0)),
    safe(withTimeout(nftHistory(wallet), 6000)),
  ]);
  let rows = [];
  if (bem.ok) rows.push(...bem.v.rows);
  if (tape.ok) rows.push(...tape.v.rows);
  if (nft.ok) rows.push(...nft.v.rows);
  const seen = new Set();
  rows = rows.filter((r) => { if (seen.has(r.id)) return false; seen.add(r.id); return true; });
  rows = sortRows(rows);
  await addNftImages(rows);
  const sources = {
    bem: bem.ok ? bem.v.source : 'error',
    tape: tape.ok ? tape.v.source : 'error',
    nft: nft.ok ? nft.v.source : 'error',
  };
  const okCount = [bem, tape, nft].filter((x) => x.ok).length;
  const ok = okCount > 0;
  const partial = okCount > 0 && okCount < 3;
  const body = {
    ok, addr: wallet, rows, sources, ms: Date.now() - t0,
    counts: { bem: rows.filter((r) => r.token === 'bem').length, tape: rows.filter((r) => r.token === 'tape').length, nft: rows.filter((r) => r.token === 'nft').length },
    partial,
    truncated: { bem: bem.ok ? !!bem.v.truncated : false, tape: tape.ok ? !!tape.v.truncated : false },
    errors: [bem.ok ? null : 'bem: ' + bem.error, tape.ok ? null : 'tape: ' + tape.error, nft.ok ? null : 'nft: ' + nft.error].filter(Boolean),
  };
  const complete = bem.ok && tape.ok && nft.ok;
  const resp = json(body, ok ? 200 : 502, { 'Cache-Control': complete ? 'public, max-age=60, s-maxage=60' : 'no-store', 'X-TapeWatch-Cache': 'MISS' });
  if (complete) ctx.waitUntil(cache.put(cacheKey, resp.clone()));
  return resp;
}

/* ---------- /api/miners: $BEM mining rewards (Transfer from 0x0) aggregated per miner ----------
   ONE eth_getLogs call over the latest ~9,000 BSC blocks (about 1.1 h at ~0.45 s/block). The earlier version fired
   4 parallel eth_getLogs calls at bsc-rpc.publicnode.com, and publicnode answered Cloudflare's shared egress with
   HTTP 429. Sources are tried one at a time (never in parallel); publicnode serves eth_getLogs only for roughly the
   latest ~10,000 BSC blocks. If a source rejects the range, its newer half is tried once. */
/* ---------- /api/miners: $BEM mining rewards (Transfer from 0x0) aggregated per miner ----------
   bsc-rpc.publicnode.com answers Cloudflare's shared egress with HTTP 429 for eth_getLogs, while
   bsc.api.pocket.network answers Workers but caps eth_getLogs at 500 blocks on some backend nodes.
   So the edge reads 4 parallel 500-block chunks (2,000 blocks, about 15 min) from pocket.network and caches the
   result for 60 s. The browser additionally reads 9,000 blocks straight from publicnode (see js/miners.js). */
const MINER_POCKET = 'https://bsc.api.pocket.network';
const MINER_HEAD_RPCS = ['https://bsc.api.pocket.network', 'https://bsc-dataseed.bnbchain.org', 'https://bsc-dataseed1.defibit.io'];
const ZERO_TOPIC = '0x' + '0'.repeat(64);
const MINER_TOP = 30;
const MINER_CHUNK = 500;
const MINER_CHUNKS = 4;
const BSC_SEC_PER_BLOCK = 0.45;

async function minerLogs(url, from, to) {
  const r = await rpc([url], { jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{
    address: BEM, fromBlock: hex(from), toBlock: hex(to), topics: [TRANSFER, ZERO_TOPIC],
  }] }, 6000);
  if (!r || !Array.isArray(r.result)) throw new Error('bad logs response');
  return r.result;
}
async function minerChunk(from, to) {
  try { return { from, to, logs: await minerLogs(MINER_POCKET, from, to) }; } catch (e) {
    try { return { from, to, logs: await minerLogs(MINER_POCKET, from, to) }; } // one retry (another backend node)
    catch (e2) { return { from, to, logs: null, error: String(e2 && e2.message || e2).slice(0, 100) }; }
  }
}
async function minerWindow(head) {
  const ranges = [];
  for (let i = 0; i < MINER_CHUNKS; i++) {
    const to = head - i * MINER_CHUNK;
    ranges.push([Math.max(0, to - MINER_CHUNK + 1), to]);
  }
  const chunks = await Promise.all(ranges.map(([f, t]) => minerChunk(f, t)));
  const ok = chunks.filter((c) => Array.isArray(c.logs));
  if (!ok.length) throw new Error('mint logs unavailable: ' + (chunks[0] && chunks[0].error || ''));
  // Contiguous coverage from the head backwards.
  let coveredFrom = head + 1;
  for (const c of ok.slice().sort((x, y) => y.to - x.to)) {
    if (c.to >= coveredFrom - 1 && c.from < coveredFrom) coveredFrom = c.from;
  }
  if (coveredFrom > head) throw new Error('mint logs unavailable: newest chunk failed');
  const logs = [];
  for (const c of ok) for (const lg of c.logs) if (parseInt(lg.blockNumber, 16) >= coveredFrom) logs.push(lg);
  return { from: coveredFrom, to: head, logs, source: MINER_POCKET, trimmed: coveredFrom > ranges[ranges.length - 1][0] };
}
function minerUnits(v) {
  const base = 100000000n;
  return Number(v / base) + Number(v % base) / 1e8;
}
function aggregateMinerLogs(logs) {
  const map = new Map();
  let totalMints = 0, totalRaw = 0n;
  for (const lg of logs) {
    if (!lg || !Array.isArray(lg.topics) || lg.topics.length < 3 || lg.removed) continue;
    const from = topicAddr(lg.topics[1]);
    const to = topicAddr(lg.topics[2]);
    if (from !== ZERO || !to || to === ZERO) continue;
    let raw;
    try { raw = BigInt(lg.data && lg.data !== '0x' ? lg.data : '0x0'); } catch (e) { continue; }
    const block = parseInt(lg.blockNumber, 16);
    const li = lg.logIndex ? parseInt(lg.logIndex, 16) : 0;
    if (!Number.isFinite(block)) continue;
    let m = map.get(to);
    if (!m) { m = { address: to, raw: 0n, mints: 0, lastBlock: -1, lastIndex: -1, lastTx: null }; map.set(to, m); }
    m.raw += raw; m.mints++; totalMints++; totalRaw += raw;
    if (block > m.lastBlock || (block === m.lastBlock && li >= m.lastIndex)) {
      m.lastBlock = block; m.lastIndex = li; m.lastTx = typeof lg.transactionHash === 'string' ? lg.transactionHash.toLowerCase() : null;
    }
  }
  const miners = [...map.values()].map((m) => ({ address: m.address, minedBem: minerUnits(m.raw), mints: m.mints, lastBlock: m.lastBlock, lastTx: m.lastTx }));
  miners.sort((a, b) => (b.minedBem - a.minedBem) || (b.mints - a.mints) || (a.address < b.address ? -1 : 1));
  return { miners, totalMints, totalMinedBem: minerUnits(totalRaw) };
}

async function buildMiners(t0) {
  const headRes = await rpc(MINER_HEAD_RPCS, { jsonrpc: '2.0', id: 1, method: 'eth_getBlockByNumber', params: ['latest', false] }, 5000);
  const headObj = Array.isArray(headRes) ? headRes[0] && headRes[0].result : headRes && headRes.result;
  if (!headObj || !headObj.number) throw new Error('latest block unavailable');
  const head = parseInt(headObj.number, 16);
  const headTime = parseInt(headObj.timestamp, 16);
  const win = await minerWindow(head);
  const secPerBlock = BSC_SEC_PER_BLOCK;
  const seen = new Set();
  const logs = [];
  for (const lg of win.logs) {
    const k = lg.transactionHash + ':' + lg.logIndex;
    if (seen.has(k)) continue;
    seen.add(k);
    const bn = parseInt(lg.blockNumber, 16);
    if (bn < win.from) continue;
    logs.push(lg);
  }
  const agg = aggregateMinerLogs(logs);
  const windowBlocks = head - win.from + 1;
  const miners = agg.miners.slice(0, MINER_TOP).map((m) => Object.assign({}, m, {
    lastTime: Math.round(headTime - Math.max(0, head - m.lastBlock) * secPerBlock),
  }));
  return {
    ok: true, windowBlocks, windowHours: Math.round(windowBlocks * secPerBlock / 36) / 100,
    fromBlock: win.from, headBlock: head, headTime, secPerBlock: Math.round(secPerBlock * 1000) / 1000,
    totalMints: agg.totalMints, totalMinedBem: agg.totalMinedBem, uniqueMiners: agg.miners.length,
    miners, partial: !!win.trimmed, source: new URL(win.source).hostname, ms: Date.now() - t0,
  };
}

async function apiMiners(request, ctx) {
  const t0 = Date.now();
  const cache = caches.default;
  const cacheKey = new Request('https://tapewatch.darkhouse.online/api/miners?v=1', { method: 'GET' });
  const hit = await cache.match(cacheKey);
  if (hit) {
    let obj = null;
    try { obj = JSON.parse(await hit.text()); } catch (e) { obj = null; }
    if (obj) { obj.cached = true; obj.ms = Date.now() - t0; return json(obj, 200, { 'Cache-Control': 'public, max-age=60, s-maxage=60', 'X-TapeWatch-Cache': 'HIT' }); }
  }
  try {
    const body = await buildMiners(t0);
    const resp = json(body, 200, { 'Cache-Control': body.partial ? 'public, max-age=20' : 'public, max-age=60, s-maxage=60', 'X-TapeWatch-Cache': 'MISS' });
    if (!body.partial) ctx.waitUntil(cache.put(cacheKey, resp.clone()));
    return resp;
  } catch (e) {
    return json({ ok: false, error: String(e && e.message || e), ms: Date.now() - t0 }, 502, { 'Cache-Control': 'no-store' });
  }
}

async function proxy(request, url) {
  let path = url.pathname;
  if (path === '/tapewatch') path = '/';
  else if (path.startsWith('/tapewatch/')) path = path.slice('/tapewatch'.length);
  const target = UPSTREAM + (path === '/' ? '/' : path) + url.search;
  const headers = new Headers();
  for (const h of ['accept', 'accept-language', 'range', 'if-none-match', 'if-modified-since']) {
    const v = request.headers.get(h);
    if (v) headers.set(h, v);
  }
  // no-store: always read the latest GitHub Pages file instead of a stale copy in Cloudflare's fetch cache.
  const r = await fetch(target, { method: request.method, headers, redirect: 'follow', cache: 'no-store' });
  const out = new Headers(r.headers);
  out.delete('content-security-policy');
  out.set('X-TapeWatch-Proxy', 'github-pages');
  // GitHub Pages sends max-age=600 (HTML) / the edge adds up to 4 h for JS; keep phones from running stale code.
  const ct = (out.get('content-type') || '').toLowerCase();
  if (/text\/html|javascript|text\/css/.test(ct) || /\.(html|js|css)$/.test(path) || path === '/') {
    out.set('Cache-Control', 'public, max-age=60, must-revalidate');
  }
  return new Response(request.method === 'HEAD' ? null : r.body, { status: r.status, statusText: r.statusText, headers: out });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: Object.assign({}, CORS, { 'Access-Control-Max-Age': '86400' }) });
      if (request.method !== 'GET' && request.method !== 'HEAD') return json({ ok: false, error: 'method not allowed' }, 405);
      if (url.pathname === '/api/tx') return apiTx(request, url, ctx);
      if (url.pathname === '/api/nft-meta') return apiNftMeta(url);
      if (url.pathname === '/api/miners') return apiMiners(request, ctx);
      if (url.pathname === '/api/health') return json({ ok: true, service: 'tapewatch-worker' });
      return json({ ok: false, error: 'not found' }, 404);
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
    return proxy(request, url);
  },
};

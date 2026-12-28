/* TapeWatch Address page — Wallet Transactions for one wallet (BscScan address-page style).
   Full history (public, CORS-enabled, no API key):
   - Archive balanceOf(wallet) reads at historical blocks locate every block where the wallet's balance of a
     token changed: coarse samples from the token's deployment block to the chain head, then k-ary refinement
     of each changed interval down to the exact block.
       $BEM on BSC: bsc.rpc.sentio.xyz (single-call fallback bsc-mainnet.gateway.tatum.io)
       $TAPE + TapeCode-Test1 on X Layer: rpc.xlayer.tech (fallback xlayerrpc.okx.com)
   - eth_getLogs on each narrowed block (sent / received) returns the actual Transfer logs.
   - Recent eth_getLogs windows supplement the result (and are the fallback if the archive scan fails). */
(function () {
  'use strict';
  var L = window.TWLogic;
  var I18N = window.TW_I18N;
  var $ = function (id) { return document.getElementById(id); };
  if (!$('wallet-tx')) return;

  var T = L.TOKENS;
  var TRANSFER = L.TRANSFER_TOPIC;
  var BSC_ARCHIVE = [
    { url: 'https://bsc.rpc.sentio.xyz', batch: 5 },
    { url: 'https://bsc.rpc.sentio.xyz', batch: 5 },
    { url: 'https://bsc.rpc.sentio.xyz', batch: 5 }
  ];
  // bsc.rpc.sentio.xyz answers single eth_getLogs quickly but batched eth_getLogs hang, so log reads go one per request.
  var BSC_LOGS = [
    { url: 'https://bsc.rpc.sentio.xyz', batch: 1 },
    { url: 'https://bsc.rpc.sentio.xyz', batch: 1 },
    { url: 'https://bsc.rpc.sentio.xyz', batch: 1 },
    { url: 'https://bsc-mainnet.gateway.tatum.io', batch: 1 }
  ];
  var XL_ARCHIVE = [
    { url: 'https://rpc.xlayer.tech', batch: 10 },
    { url: 'https://xlayerrpc.okx.com', batch: 10 },
    { url: 'https://rpc.xlayer.tech', batch: 10 }
  ];
  var BSC_LOG_RPCS = ['https://bsc-rpc.publicnode.com', 'https://bsc.rpc.sentio.xyz'];
  var BSC_RECENT_RPCS = ['https://bsc-rpc.publicnode.com', 'https://bsc-rpc.publicnode.com'];
  var DEPLOY = { bem: 117234424, tape: 72585373, nft: 72863247 };
  var STEP = { bem: 50000, tape: 50000, nft: 50000 };
  var K = 4;
  var NARROW = 99;        // stop refining once an interval spans <= 100 blocks (eth_getLogs limit on sentio / X Layer)
  var MAX_INTERVALS = 12; // keep the most recent changed intervals per token so busy wallets still finish quickly
  var BSC_SPAN = 9900;
  var XL_RECENT = 100;
  var ROWS = 50;
  var CACHE_TTL = 5 * 60 * 1000;
  var CONCURRENCY = 3;

  var S = { wallet: null, lang: 'en', rows: [], filter: 'all', loading: false, done: false, error: false, seq: 0,
    window: { bem: null, xl: null }, src: { bem: null, xl: null }, prices: {} };

  function t(k) { var d = I18N[S.lang] || I18N.en; return d[k] !== undefined ? d[k] : (I18N.en[k] !== undefined ? I18N.en[k] : k); }
  function fetchJson(url, opts, timeout) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, timeout || 10000);
    opts = opts || {};
    if (ctrl) opts.signal = ctrl.signal;
    return fetch(url, opts).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).finally(function () { clearTimeout(timer); });
  }
  function post(url, body) {
    return fetchJson(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, 12000);
  }
  function hex(n) { return '0x' + n.toString(16); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /* Run JSON-RPC calls in batches against archive endpoints with fallback. Resolves to results aligned with calls. */
  /* Run JSON-RPC calls against archive endpoints with fallback. A small pool of workers serves the calls in
     order; each request is a batch within the endpoint's limit. Items that come back with an error (e.g. a
     per-item rate limit inside an HTTP 200 batch) are retried on their own, so one throttled item does not
     discard the whole batch. Resolves to results aligned with calls. */
  function archiveCalls(endpoints, calls) {
    if (!calls.length) return Promise.resolve([]);
    var out = new Array(calls.length);
    var pending = calls.map(function (_, i) { return i; });
    var failed = 0;
    function sendBatch(ep, idxs) {
      var body = idxs.length === 1
        ? { jsonrpc: '2.0', id: 0, method: calls[idxs[0]].method, params: calls[idxs[0]].params }
        : idxs.map(function (ci, k) { return { jsonrpc: '2.0', id: k, method: calls[ci].method, params: calls[ci].params }; });
      return post(ep.url, body).then(function (res) {
        var arr = Array.isArray(res) ? res : [res];
        var missing = [];
        var got = {};
        arr.forEach(function (r) {
          if (r && typeof r.id === 'number' && !r.error && r.result !== undefined && r.result !== null) got[r.id] = r.result;
        });
        idxs.forEach(function (ci, k) { if (got[k] !== undefined) out[ci] = got[k]; else missing.push(ci); });
        return missing;
      }, function () { return idxs.slice(); });
    }
    function serveOne(ci, attempt) {
      if (attempt >= endpoints.length * 3) { out[ci] = null; failed++; return Promise.resolve(); }
      var ep = endpoints[attempt % endpoints.length];
      return sendBatch(ep, [ci]).then(function (missing) {
        if (!missing.length) return;
        return sleep(Math.min(2000, 300 * (attempt + 1))).then(function () { return serveOne(ci, attempt + 1); });
      });
    }
    function worker(attempt) {
      if (!pending.length) return Promise.resolve();
      var ep = endpoints[attempt % endpoints.length];
      var idxs = pending.splice(0, ep.batch);
      return sendBatch(ep, idxs).then(function (missing) {
        var chain = Promise.resolve();
        missing.forEach(function (ci) {
          chain = chain.then(function () { return serveOne(ci, (attempt + 1) % endpoints.length); });
        });
        return chain.then(function () { return worker(0); });
      });
    }
    var workers = [];
    for (var w = 0; w < CONCURRENCY; w++) workers.push(worker(0));
    return Promise.all(workers).then(function () {
      for (var i = 0; i < calls.length; i++) if (out[i] === undefined) { out[i] = null; failed++; }
      // A few failed reads are tolerated (their slots are null); fail only if most calls failed.
      if (failed > calls.length / 2) throw new Error('archive rpc failed');
      return out;
    });
  }

  function blockNumber(endpoints) {
    return archiveCalls(endpoints, [{ method: 'eth_blockNumber', params: [] }]).then(function (r) { if (!r[0]) throw new Error('no block number'); return parseInt(r[0], 16); });
  }

  function readBalances(endpoints, token, blocks) {
    var data = L.balanceOfData(S.wallet);
    return archiveCalls(endpoints, blocks.map(function (b) {
      return { method: 'eth_call', params: [{ to: token, data: data }, hex(b)] };
    })).then(function (res) {
      return res.map(function (h) { return h === null ? null : L.hexQty(h); });
    });
  }

  /* Coarse samples + k-ary refinement -> sorted list of blocks where the wallet balance of token changed. */
  /* BSC coarse grid: 1,000,000-block steps before the recent window, 200,000-block steps in the last ~5M blocks. */
  function bscGrid(from, to) {
    var cut = Math.max(from, to - 5000000);
    var pts = L.sampleBlocks(from, cut, 1000000);
    L.sampleBlocks(cut, to, 200000).forEach(function (b) { if (pts.indexOf(b) === -1) pts.push(b); });
    return pts;
  }
  function newestFirst(list) {
    return list.slice().sort(function (x, y) { return y.b - x.b; }).slice(0, MAX_INTERVALS);
  }
  /* Coarse samples + k-ary refinement -> up to MAX_INTERVALS most recent intervals (a, b] with b - a <= 99
     in which the wallet balance of token changed. */
  function findChangeBlocks(endpoints, token, from, to, step) {
    var pts = Array.isArray(step) ? step : L.sampleBlocks(from, to, step);
    return readBalances(endpoints, token, pts).then(function (vals) {
      var found = [];
      if (vals[0] !== null && vals[0] !== 0n) found.push({ a: from, b: from }); // non-zero at the deployment block
      var active = newestFirst(L.changedIntervals(pts, vals));
      function round() {
        if (!active.length) return found;
        var meta = [], blocks = [];
        active.forEach(function (iv) {
          if (iv.b - iv.a <= NARROW) { found.push({ a: iv.a, b: iv.b }); return; }
          var ps = L.splitPoints(iv.a, iv.b, K);
          meta.push({ iv: iv, pts: ps, off: blocks.length });
          blocks = blocks.concat(ps);
        });
        if (!meta.length) return found;
        return readBalances(endpoints, token, blocks).then(function (vals2) {
          var next = [];
          meta.forEach(function (m) {
            var r = L.refineInterval(m.iv, m.pts, vals2.slice(m.off, m.off + m.pts.length));
            r.found.forEach(function (b) { found.push({ a: b - 1, b: b }); });
            next = next.concat(r.next);
          });
          active = newestFirst(next);
          return round();
        });
      }
      return round().then(function (f) {
        var seen = {};
        var out = f.filter(function (iv) { var k = iv.a + ':' + iv.b; if (seen[k]) return false; seen[k] = 1; return true; });
        return newestFirst(out);
      });
    });
  }

  function historyLogs(endpoints, token, intervals) {
    var wt = L.addressTopic(S.wallet);
    var calls = [];
    intervals.forEach(function (iv) {
      var lo = iv.a === iv.b ? iv.a : iv.a + 1; // change happened after block a
      calls.push({ method: 'eth_getLogs', params: [{ address: token, fromBlock: hex(lo), toBlock: hex(iv.b), topics: [TRANSFER, wt] }] });
      calls.push({ method: 'eth_getLogs', params: [{ address: token, fromBlock: hex(lo), toBlock: hex(iv.b), topics: [TRANSFER, null, wt] }] });
    });
    return archiveCalls(endpoints, calls).then(function (res) {
      var logs = [];
      res.forEach(function (r) { if (Array.isArray(r)) logs = logs.concat(r); });
      var need = {};
      logs.forEach(function (l) { if (!l.blockTimestamp) need[parseInt(l.blockNumber, 16)] = 1; });
      var bl = Object.keys(need).map(Number);
      if (!bl.length) return logs;
      return archiveCalls(endpoints, bl.map(function (b) { return { method: 'eth_getBlockByNumber', params: [hex(b), false] }; })).then(function (bs) {
        var ts = {};
        bl.forEach(function (b, i) { if (bs[i] && bs[i].timestamp) ts[b] = bs[i].timestamp; });
        logs.forEach(function (l) { if (!l.blockTimestamp) l.blockTimestamp = ts[parseInt(l.blockNumber, 16)]; });
        return logs;
      }, function () { return logs; });
    });
  }

  function fullHistory(endpoints, key, dec, latest) {
    var token = key === 'bem' ? T.BEM.address : key === 'tape' ? T.TAPE.address : T.NFT.address;
    var from = Math.min(DEPLOY[key], latest);
    return findChangeBlocks(endpoints, token, from, latest, key === 'bem' ? bscGrid(from, latest) : STEP[key]).then(function (blocks) {
      if (!blocks.length) return [];
      return historyLogs(key === 'bem' ? BSC_LOGS : endpoints, token, blocks).then(function (logs) { return rowsFrom(logs, key, dec); });
    });
  }

  /* ---------- recent-window logs (supplement / fallback) ---------- */
  function logsVia(urls, filter) {
    var i = 0;
    function attempt() {
      if (i >= urls.length) return Promise.reject(new Error('logs failed'));
      return post(urls[i++], { jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [filter] }).then(function (j) {
        if (!j || !Array.isArray(j.result)) throw new Error('logs error');
        return j.result;
      }).catch(function () { return sleep(400).then(attempt); });
    }
    return attempt();
  }
  function recentBem(latest) {
    var from = Math.max(0, latest - BSC_SPAN);
    var wt = L.addressTopic(S.wallet);
    return Promise.all([
      logsVia(BSC_RECENT_RPCS, { address: T.BEM.address, fromBlock: hex(from), toBlock: hex(latest), topics: [TRANSFER, wt] }).catch(function () { return null; }),
      logsVia(BSC_RECENT_RPCS, { address: T.BEM.address, fromBlock: hex(from), toBlock: hex(latest), topics: [TRANSFER, null, wt] }).catch(function () { return null; })
    ]).then(function (r) {
      if (r[0] === null && r[1] === null) return { ok: false, rows: [], blocks: latest - from };
      return { ok: true, rows: rowsFrom(r[0], 'bem', 8).concat(rowsFrom(r[1], 'bem', 8)), blocks: latest - from };
    });
  }
  function recentXLayer(latest) {
    var wt = L.addressTopic(S.wallet);
    var lo = Math.max(0, latest - XL_RECENT + 1);
    var calls = [];
    [[T.TAPE.address, [TRANSFER, wt]], [T.TAPE.address, [TRANSFER, null, wt]], [T.NFT.address, [TRANSFER, wt]], [T.NFT.address, [TRANSFER, null, wt]]].forEach(function (q) {
      calls.push({ method: 'eth_getLogs', params: [{ address: q[0], fromBlock: hex(lo), toBlock: hex(latest), topics: q[1] }] });
    });
    return archiveCalls(XL_ARCHIVE, calls).then(function (res) {
      var rows = [];
      res.forEach(function (r, k) { rows = rows.concat(rowsFrom(r, k < 2 ? 'tape' : 'nft', k < 2 ? 8 : 0)); });
      return { ok: true, rows: rows, blocks: latest - lo };
    }, function () { return { ok: false, rows: [], blocks: latest - lo }; });
  }

  function rowsFrom(logs, key, dec) {
    var out = [];
    (logs || []).forEach(function (l) { var r = L.walletTransferRow(l, key, dec, S.wallet); if (r) out.push(r); });
    return out;
  }
  function addRows(rows) {
    S.rows = L.mergeWalletTx(S.rows, rows);
  }

  /* ---------- cache ---------- */
  function cacheKey(w) { return 'tapewatch-wtx:' + w; }
  function readCache(w) {
    try {
      var c = JSON.parse(localStorage.getItem(cacheKey(w)) || 'null');
      if (c && Array.isArray(c.rows) && Date.now() - c.at < CACHE_TTL) return c;
    } catch (e) {}
    return null;
  }
  function writeCache() {
    if (S.src.bem !== 'full' && S.src.xl !== 'full' && S.src.bem !== 'api') return;
    try { localStorage.setItem(cacheKey(S.wallet), JSON.stringify({ at: Date.now(), rows: S.rows, src: S.src })); } catch (e) {}
  }

  function loadChain(seq, which) {
    var endpoints = which === 'bsc' ? BSC_ARCHIVE : XL_ARCHIVE;
    return blockNumber(endpoints).then(function (latest) {
      var jobs = which === 'bsc' ? [fullHistory(endpoints, 'bem', 8, latest)] : [fullHistory(endpoints, 'tape', 8, latest), fullHistory(endpoints, 'nft', 0, latest)];
      var full = Promise.all(jobs.map(function (p) { return p.then(function (rows) { return { ok: true, rows: rows }; }, function () { return { ok: false, rows: [] }; }); }));
      var recent = which === 'bsc' ? recentBem(latest).catch(function () { return { ok: false, rows: [], blocks: BSC_SPAN }; }) : recentXLayer(latest);
      return Promise.all([full, recent]).then(function (r) {
        if (seq !== S.seq) return;
        var parts = r[0], rec = r[1];
        var fullOk = parts.every(function (p) { return p.ok; });
        var rows = [];
        parts.forEach(function (p) { rows = rows.concat(p.rows); });
        if (rec.ok) rows = rows.concat(rec.rows);
        addRows(rows);
        var keys = which === 'bsc' ? ['bem'] : ['xl'];
        keys.forEach(function (k) { S.src[k] = fullOk ? 'full' : (rec.ok ? 'recent' : null); });
        if (which === 'bsc') { S.errBem = !fullOk && !rec.ok; S.window.bem = { blocks: rec.blocks }; }
        else { S.errXl = !fullOk && !rec.ok; S.window.xl = { blocks: rec.blocks }; }
        render();
      });
    }).catch(function () {
      if (seq !== S.seq) return;
      if (which === 'bsc') { S.errBem = S.src.bem !== 'full'; if (S.src.bem !== 'full') S.src.bem = null; }
      else { S.errXl = S.src.xl !== 'full'; if (S.src.xl !== 'full') S.src.xl = null; }
    });
  }

  /* ---------- TapeWatch API (tapewatch.darkhouse.online) ---------- */
  var API_BASE = 'https://tapewatch.darkhouse.online/api/tx?addr=';
  function apiRow(r) {
    if (!r || !r.token) return null;
    var tx = String(r.tx || r.txHash || '').toLowerCase();
    var time = r.time != null ? r.time : (r.ts != null ? r.ts : null);
    return {
      id: r.id || (tx + ':' + (r.logIndex || 0) + ':' + r.token),
      token: r.token, dir: String(r.dir || '').toLowerCase(), from: r.from || null, to: r.to || null,
      amount: typeof r.amount === 'number' ? r.amount : (r.amount == null ? null : Number(r.amount)),
      tokenId: r.tokenId != null ? r.tokenId : null, kind: r.kind || 'transfer',
      tx: tx, time: time, block: r.block != null ? r.block : null, logIndex: r.logIndex || 0,
      image: typeof r.image === 'string' && /^https:\/\//.test(r.image) ? r.image : null
    };
  }
  function loadApi(wallet) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, 12000);
    var opts = ctrl ? { signal: ctrl.signal } : {};
    return fetch(API_BASE + encodeURIComponent(wallet), opts).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (j) {
      if (!j || j.ok !== true || !Array.isArray(j.rows)) throw new Error('bad api response');
      return j.rows.map(apiRow).filter(Boolean);
    }).finally(function () { clearTimeout(timer); });
  }

  function load(force) {
    if (!S.wallet) return Promise.resolve();
    var seq = ++S.seq;
    var cached = force ? null : readCache(S.wallet);
    S.rows = cached ? cached.rows.slice() : [];
    S.src = cached ? { bem: cached.src.bem, xl: cached.src.xl } : { bem: null, xl: null };
    S.loading = true; S.done = false; S.error = false; S.errBem = false; S.errXl = false;
    S.window = { bem: null, xl: null };
    S.fromCache = !!cached;
    setBusy(true);
    render();
    function scanFallback() {
      return Promise.all([loadChain(seq, 'bsc'), loadChain(seq, 'xl')]).then(function () {
      if (seq !== S.seq) return;
      S.loading = false; S.done = true;
      S.error = !!(S.errBem && S.errXl);
      if (S.error && cached) { S.rows = cached.rows.slice(); S.src = cached.src; }
      writeCache();
      setBusy(false);
      render();
      document.documentElement.setAttribute('data-wtx-loaded', '1');
      });
    }
    // Fast path: the TapeWatch API returns the full history for any wallet in ~1-2 s.
    function loadApiWithRetry() {
      return loadApi(S.wallet).catch(function () {
        if (seq !== S.seq) throw new Error('stale');
        return new Promise(function (r) { setTimeout(r, 400); }).then(function () { return loadApi(S.wallet); });
      });
    }
    return loadApiWithRetry().then(function (rows) {
      if (seq !== S.seq) return;
      S.rows = rows;
      S.src = { bem: 'api', xl: 'api' };
      S.loading = false; S.done = true; S.error = false;
      writeCache();
      setBusy(false);
      render();
      document.documentElement.setAttribute('data-wtx-loaded', '1');
    }, function () {
      if (seq !== S.seq) return;
      return scanFallback();
    });
  }

  /* ---------- rendering ---------- */
  function fmtUsd(x) {
    if (typeof x !== 'number' || !Number.isFinite(x)) return '—';
    if (x > 0 && x < 0.01) return '<$0.01';
    return '$' + x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function fmtAmt(x) {
    if (typeof x !== 'number' || !Number.isFinite(x)) return '—';
    if (x > 0 && x < 0.000001) return '<0.000001';
    return x.toLocaleString('en-US', { maximumFractionDigits: x < 1 ? 6 : 4 });
  }
  function relTime(ts) {
    var r = L.relativeTime(ts, Date.now() / 1000);
    if (!r) return '—';
    if (r.unit === 'now') return t('t_now');
    return t('t_' + r.unit).replace('{n}', String(r.n));
  }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
  function addrLink(a, label) {
    var zero = a === L.ZERO_ADDR;
    if (zero) { var s = el('span', 'mono wtx-zero', label || '0x0000…0000'); return s; }
    var link = el('a', 'mono wtx-addr', L.shortAddr(a));
    link.href = L.addressPageUrl(a, S.lang) || '#';
    link.title = a;
    if (a === S.wallet) { link.classList.add('me'); link.setAttribute('aria-current', 'true'); }
    return link;
  }
  function td(label, cls) { var c = el('td', cls); if (label) c.setAttribute('data-label', label); return c; }
  function prices() {
    var p = window.TWApp && window.TWApp.prices ? window.TWApp.prices() : {};
    return { bem: p.bem, tape: p.tape, okb: p.okb, floor: p.floor };
  }

  /* ---------- NFT artwork ---------- */
  var RYAN = 'assets/ryan-pfp.jpg';
  var NFT_META = 'https://tapewatch.darkhouse.online/api/nft-meta?id=';
  var nftImg = {};   // tokenId -> image URL (or null when unknown)
  var nftPending = {};
  var LOGO = { bem: 'assets/bem.jpg', tape: 'assets/tape.jpg' };
  function safeImg(u) { return typeof u === 'string' && /^https:\/\//.test(u) ? u : null; }
  function fetchNftImage(id) {
    if (nftPending[id]) return nftPending[id];
    nftPending[id] = fetch(NFT_META + encodeURIComponent(id)).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
      nftImg[id] = j && safeImg(j.image) ? j.image : null;
      return nftImg[id];
    }, function () { nftImg[id] = null; return null; });
    return nftPending[id];
  }
  function nftThumb(id, src, cls, size) {
    var im = document.createElement('img');
    im.className = cls; im.alt = 'NFT #' + id; im.width = size; im.height = size;
    im.loading = 'lazy'; im.decoding = 'async';
    im.setAttribute('data-nft-id', String(id));
    im.onerror = function () { im.onerror = null; im.src = RYAN; };
    im.src = src || RYAN;
    return im;
  }
  function resolveMissingImages() {
    var ids = {};
    S.rows.forEach(function (r) {
      if (r.token !== 'nft' || r.tokenId === null || r.tokenId === undefined) return;
      var id = String(r.tokenId);
      if (safeImg(r.image)) nftImg[id] = r.image;
      else if (!(id in nftImg) && !nftPending[id]) ids[id] = 1;
    });
    var list = Object.keys(ids).slice(0, 40);
    if (!list.length) return;
    Promise.all(list.map(fetchNftImage)).then(function () { render(); });
  }
  function renderNftGallery() {
    var box = $('nft-gallery'), items = $('nft-gallery-items');
    if (!box || !items) return;
    var wallet = String(S.wallet || '').toLowerCase();
    var nftRows = S.rows.filter(function (r) { return r.token === 'nft' && r.tokenId !== null && r.tokenId !== undefined; })
      .sort(function (a, b) { return (a.block || 0) - (b.block || 0) || (a.logIndex || 0) - (b.logIndex || 0); });
    var owned = {};
    nftRows.forEach(function (r) {
      var id = String(r.tokenId);
      var to = String(r.to || '').toLowerCase(), from = String(r.from || '').toLowerCase();
      if (to === wallet) owned[id] = r;
      else if (from === wallet) delete owned[id];
      else if (r.dir === 'in') owned[id] = r;
      else if (r.dir === 'out') delete owned[id];
    });
    var ids = Object.keys(owned).sort(function (a, b) { return Number(a) - Number(b); });
    items.innerHTML = '';
    if (!ids.length) { box.hidden = true; return; }
    ids.forEach(function (id) {
      var fig = el('a', 'nft-card');
      fig.href = 'https://www.oklink.com/x-layer/nft/' + '0x0e91460d6823c711643e650a9a4c0cc21de41614' + '/' + id;
      fig.target = '_blank'; fig.rel = 'noopener noreferrer';
      fig.title = 'TapeCode-Test1 NFT #' + id;
      fig.appendChild(nftThumb(id, nftImg[id] || safeImg(owned[id].image), 'nft-art', 96));
      fig.appendChild(el('span', 'nft-card-id', '#' + id));
      items.appendChild(fig);
    });
    box.hidden = false;
  }

  function render() {
    var body = $('wtx-rows');
    if (!body) return;
    body.innerHTML = '';
    var p = prices();
    var rows = L.filterWalletTx(S.rows, S.filter);
    rows.slice(0, ROWS).forEach(function (r) {
      var tr = el('tr', 'wtx-row dir-' + r.dir);
      tr.setAttribute('data-token', r.token);
      var d = td(t('wtx_dir'), 'wtx-c-dir');
      d.appendChild(el('span', 'dir dir-' + r.dir, t('dir_' + r.dir)));
      tr.appendChild(d);
      var a = td(t('col_asset'), 'wtx-c-asset');
      var badge = el('span', 'tbadge tb-' + r.token);
      if (r.token === 'nft') {
        var nid = r.tokenId !== null && r.tokenId !== undefined ? String(r.tokenId) : '?';
        badge.appendChild(nftThumb(nid, nftImg[nid] || safeImg(r.image), 'nft-thumb', 26));
        badge.appendChild(document.createTextNode('NFT #' + nid));
      } else {
        var lg = document.createElement('img');
        lg.className = 'badge-logo'; lg.src = LOGO[r.token] || LOGO.bem; lg.alt = ''; lg.width = 16; lg.height = 16; lg.decoding = 'async';
        badge.appendChild(lg);
        badge.appendChild(document.createTextNode(r.token === 'bem' ? '$BEM' : '$TAPE'));
      }
      a.appendChild(badge);
      if (r.kind !== 'transfer') a.appendChild(el('span', 'wtx-kind muted', t('side_' + r.kind)));
      tr.appendChild(a);
      var f = td(t('wtx_from'), 'wtx-c-from'); f.appendChild(addrLink(r.from)); tr.appendChild(f);
      var arrow = td('', 'wtx-c-arrow'); arrow.appendChild(el('span', 'wtx-arrow', '→')); arrow.setAttribute('aria-hidden', 'true'); tr.appendChild(arrow);
      var to = td(t('wtx_to'), 'wtx-c-to'); to.appendChild(addrLink(r.to)); tr.appendChild(to);
      var amt = td(t('wtx_amount'), 'wtx-c-amt');
      amt.textContent = r.token === 'nft' ? '1 NFT' : fmtAmt(r.amount) + (r.token === 'bem' ? ' $BEM' : ' $TAPE');
      tr.appendChild(amt);
      var usd = td(t('col_value'), 'wtx-c-usd');
      var v = null;
      if (r.token === 'bem' && typeof r.amount === 'number' && typeof p.bem === 'number') v = r.amount * p.bem;
      if (r.token === 'tape' && typeof r.amount === 'number' && typeof p.tape === 'number') v = r.amount * p.tape;
      if (r.token === 'nft' && typeof p.floor === 'number' && typeof p.okb === 'number') v = p.floor * p.okb;
      usd.textContent = v === null ? '—' : (r.token === 'nft' ? '≈ ' : '') + fmtUsd(v);
      if (r.token === 'nft') usd.title = t('nft_floor_note');
      tr.appendChild(usd);
      var age = td(t('wtx_age'), 'wtx-c-age muted');
      var tm = el('time', '', relTime(r.time));
      if (r.time) { tm.dateTime = new Date(r.time * 1000).toISOString(); tm.title = new Date(r.time * 1000).toLocaleString(S.lang === 'zh' ? 'zh-CN' : 'en-GB'); }
      age.appendChild(tm);
      tr.appendChild(age);
      var tx = td(t('wtx_tx'), 'wtx-c-tx');
      var link = el('a', 'txlink mono', r.tx.slice(0, 10) + '…' + r.tx.slice(-4));
      link.href = r.token === 'bem' ? 'https://bscscan.com/tx/' + r.tx : 'https://www.oklink.com/x-layer/tx/' + r.tx;
      link.target = '_blank'; link.rel = 'noopener noreferrer';
      link.title = r.tx + ' · ' + (r.token === 'bem' ? 'BscScan' : 'OKLink');
      tx.appendChild(link);
      tr.appendChild(tx);
      body.appendChild(tr);
    });

    var empty = $('wtx-empty');
    var table = body.closest('.table-wrap');
    if (!rows.length) {
      empty.hidden = false;
      empty.innerHTML = '';
      var msg;
      if (S.loading) msg = t('wtx_scanning');
      else if (S.error) msg = t('act_error');
      else msg = t('wtx_none');
      empty.appendChild(el('p', 'muted', msg));
      if (!S.loading) {
        var links = el('p', 'wtx-empty-links');
        var b1 = el('a', 'lpill', 'BscScan'); b1.href = 'https://bscscan.com/address/' + S.wallet; b1.target = '_blank'; b1.rel = 'noopener noreferrer';
        var b2 = el('a', 'lpill', 'OKLink X Layer'); b2.href = 'https://www.oklink.com/x-layer/address/' + S.wallet; b2.target = '_blank'; b2.rel = 'noopener noreferrer';
        links.appendChild(b1); links.appendChild(b2);
        empty.appendChild(links);
      }
      if (table) table.hidden = true;
    } else {
      empty.hidden = true;
      if (table) table.hidden = false;
    }

    document.querySelectorAll('[data-wf]').forEach(function (b) {
      var on = b.getAttribute('data-wf') === S.filter;
      b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });

    var w = $('wtx-window');
    if (w) {
      var parts = [];
      function part(label, key, win, mins) {
        if (S.src[key] === 'full') return label + ': ' + t('wtx_full_history');
        if (S.src[key] === 'recent' && win) return label + ': ' + t('wtx_last') + ' ' + win.blocks.toLocaleString('en-US') + ' ' + t('wtx_blocks') + ' (~' + mins + ' ' + t('wtx_min') + ')';
        return null;
      }
      if (S.src.bem === 'api' || S.src.xl === 'api') {
        w.textContent = t('wtx_api') + (rows.length > ROWS ? ' ' + t('wtx_showing').replace('{n}', String(ROWS)).replace('{m}', String(rows.length)) : '');
      } else {
      var pb = part('$BEM', 'bem', S.window.bem, S.window.bem ? Math.round(S.window.bem.blocks * 0.45 / 60) : 0);
      var px = part('$TAPE / NFT', 'xl', S.window.xl, S.window.xl ? Math.max(1, Math.round(S.window.xl.blocks / 60)) : 0);
      if (pb) parts.push(pb);
      if (px) parts.push(px);
      var txt = parts.join(' · ');
      if (txt && (S.src.bem === 'recent' || S.src.xl === 'recent')) txt = t('wtx_window') + ' ' + txt;
      if (txt) txt += '.';
      if (S.loading) txt = t('wtx_scanning') + (txt ? ' ' + txt : '');
      if (rows.length > ROWS) txt = t('wtx_showing').replace('{n}', String(ROWS)).replace('{m}', String(rows.length)) + ' ' + txt;
      if (S.errBem && !S.loading) txt += ' ' + t('wtx_bem_failed');
      if (S.errXl && !S.loading) txt += ' ' + t('wtx_xl_failed');
      w.textContent = txt.trim();
      }
    }
    if (S.wallet) {
      $('wtx-bsc').href = 'https://bscscan.com/tokentxns?a=' + S.wallet;
      $('wtx-oklink').href = 'https://www.oklink.com/x-layer/address/' + S.wallet;
    }
    renderNftGallery();
    if (S.done) resolveMissingImages();
  }
  function setBusy(b) {
    var btn = $('wtx-refresh');
    if (btn) { btn.disabled = b; btn.classList.toggle('spin', b); }
  }

  window.TWWalletTx = {
    setLang: function (lang) { S.lang = lang === 'zh' ? 'zh' : 'en'; render(); },
    setPrices: function () { render(); },
    refresh: load,
    rows: function () { return S.rows.slice(); }
  };

  function init() {
    try { var l = document.documentElement.lang; S.lang = l && l.indexOf('zh') === 0 ? 'zh' : 'en'; } catch (e) {}
    var q = null;
    try { q = new URL(location.href).searchParams.get('addr'); } catch (e) {}
    S.wallet = L.normalizeAddress(q || '');
    document.querySelectorAll('[data-wf]').forEach(function (b) {
      b.addEventListener('click', function () { S.filter = b.getAttribute('data-wf'); render(); });
    });
    $('wtx-refresh').addEventListener('click', function () { load(true); });
    if (!S.wallet) { $('wallet-tx').hidden = true; return; }
    render();
    load();
    setInterval(function () { if (S.rows.length) render(); }, 30000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();

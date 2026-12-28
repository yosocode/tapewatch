/* TapeWatch activity — Live Transactions + Top Tracked Wallets.
   Sources (all public, CORS-enabled, no API key): GeckoTerminal pools/trades, GoPlus top holders (BSC $BEM),
   public BSC RPC (publicnode eth_getLogs), public X Layer RPC (eth_getLogs in 100-block windows),
   darkhouse.online TapeCode-Test1 listing snapshot (candidate NFT owners only; balances are read live). */
(function () {
  'use strict';
  var L = window.TWLogic;
  var I18N = window.TW_I18N;
  var $ = function (id) { return document.getElementById(id); };
  if (!$('activity')) return;

  var T = L.TOKENS;
  var BEM = T.BEM.address.toLowerCase(), TAPE = T.TAPE.address.toLowerCase(), NFT = T.NFT.address.toLowerCase();
  var TRANSFER = L.TRANSFER_TOPIC;
  var BSC_LOG_RPC = 'https://bsc-rpc.publicnode.com';
  var XL_RPCS = ['https://rpc.xlayer.tech', 'https://xlayerrpc.okx.com'];
  var BSC_RPCS = ['https://bsc-rpc.publicnode.com', 'https://bsc-dataseed.binance.org'];
  /* Real $TAPE holder EOAs discovered from X Layer $TAPE Transfer logs (Dec 28, 2026) and verified with
     eth_getCode == '0x' on X Layer and BSC. Balances are always re-read live via balanceOf; code is re-checked. */
  var TAPE_SEEDS = [
    '0x2231b998b8f0520cfafffcffd511bfb0f0e3e652', '0x12ae3da832cee898262e0cffeb671af290b475b7',
    '0x697b0e39509da7de10611c9ce099b0062c181e1c', '0xdaabf02fe7511da2d7ce3950cdfb31d79a73e8a6',
    '0xea850738e1de67a0e2377b3943b896418ff91fd9', '0x397feda01172f2ea949015410afdf86d24f9bdc5',
    '0x94e8c5822ff10be48713adae49af7acdb390eeb4', '0xeee70be9adde31c14a3a71b4c0b06a9f02311da6',
    '0xd1f4800a5b6cb710e260cd3c16460538b4d408cc', '0x072925b5375063a3c6adc37d4611ff6ce5558f10',
    '0xa29fd564972acc338b8a18f7ceafbbd172a28f1c', '0xdad16d4a38672c8b9d7746ef5914da911b2dbffb',
    '0x6612bba2fca627c5e876be8a1ffd62ce88e801d4', '0x823b9f6a93ac44ce5a469823a336c15b6117054d',
    '0x8c7fc808bd23ea7edb381d096dc6a599fef111ec', '0x024388fb801f036ed8bd734f8da6f76c6c55162e'
  ];
  var SAMPLES = ['0x966B47386AD4F44e28606563AccA1690e1BfE30f', '0x0a3570924483d24336abb44136ab7816854ad444', '0x697b0e39509da7de10611c9ce099b0062c181e1c'];
  var CACHE = 'tapewatch-activity-cache-v2';
  var XL_WINDOW = 100, XL_BATCH = 8;
  var FEED_ROWS = 40, LIST_ROWS = 12, TOP_ROWS = 10;

  var S = {
    lang: 'en',
    prices: { bem: null, tape: null, okb: null, floor: null },
    trades: [], transfers: [], feed: [],
    txFilter: 'all', topTab: 'all',
    wallets: [], candidates: [],
    pools: { bem: [], tape: [] },
    contracts: {},
    loadedTx: false, loadedTop: false, txError: false, topError: false,
    busy: false, updatedAt: null, fromCache: false, seq: 0
  };

  function t(k) { var d = I18N[S.lang] || I18N.en; return d[k] !== undefined ? d[k] : (I18N.en[k] !== undefined ? I18N.en[k] : k); }

  /* ---------- network ---------- */
  function fetchJson(url, opts, timeout) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, timeout || 15000);
    opts = opts || {};
    if (ctrl) opts.signal = ctrl.signal;
    return fetch(url, opts).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).finally(function () { clearTimeout(timer); });
  }
  function post(url, body) {
    return fetchJson(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, 15000);
  }
  function rpcs(chain) { return chain === 'bsc' ? BSC_RPCS : XL_RPCS; }

  function rpcOne(chain, method, params) {
    var urls = rpcs(chain), i = 0;
    function attempt() {
      if (i >= urls.length) return Promise.reject(new Error('rpc failed'));
      return post(urls[i++], { jsonrpc: '2.0', id: 1, method: method, params: params }).then(function (j) {
        if (!j || j.error || j.result === undefined || j.result === null) throw new Error('rpc error');
        return j.result;
      }).catch(attempt);
    }
    return attempt();
  }

  /* Batch JSON-RPC (X Layer public nodes accept up to ~10 calls per batch). Returns array aligned with calls; failed items are null. */
  function rpcBatch(chain, calls) {
    if (!calls.length) return Promise.resolve([]);
    var urls = rpcs(chain), i = 0;
    var body = calls.map(function (c, k) { return { jsonrpc: '2.0', id: k, method: c.method, params: c.params }; });
    function attempt() {
      if (i >= urls.length) return Promise.resolve(calls.map(function () { return null; }));
      return post(urls[i++], body).then(function (res) {
        if (!Array.isArray(res)) throw new Error('batch unsupported');
        var out = calls.map(function () { return null; });
        res.forEach(function (r) { if (r && typeof r.id === 'number' && !r.error && r.result !== undefined) out[r.id] = r.result; });
        if (out.every(function (x) { return x === null; })) throw new Error('batch failed');
        return out;
      }).catch(attempt);
    }
    return attempt();
  }

  function chunks(arr, n) { var o = []; for (var i = 0; i < arr.length; i += n) o.push(arr.slice(i, i + n)); return o; }
  function seq(list, fn) { return list.reduce(function (p, x) { return p.then(function () { return fn(x); }); }, Promise.resolve()); }
  function hex(n) { return '0x' + n.toString(16); }

  /* ---------- GeckoTerminal ---------- */
  function geckoPools(network, token) {
    return fetchJson('https://api.geckoterminal.com/api/v2/networks/' + network + '/tokens/' + token + '/pools').then(function (j) {
      return (j.data || []).map(function (p) {
        return { address: String(p.attributes.address || '').toLowerCase(), vol: parseFloat((p.attributes.volume_usd || {}).h24) || 0, liq: parseFloat(p.attributes.reserve_in_usd) || 0 };
      });
    });
  }
  function geckoTrades(network, pool, token, key) {
    var M = window.TWMarket;
    var url = 'https://api.geckoterminal.com/api/v2/networks/' + network + '/pools/' + pool + '/trades';
    var req = M && M.geckoJson ? M.geckoJson(url) : fetchJson(url);
    return req.then(function (j) {
      return (j.data || []).map(function (tr) { return L.normalizeTrade(tr, token, key); }).filter(Boolean);
    });
  }
  /* Pools come from the shared market load in app.js (DexScreener / GeckoTerminal token info, cached),
     so activity.js never calls the GeckoTerminal pool-list endpoints itself. */
  function sharedPools(key) {
    var M = window.TWMarket;
    var ps = M && M.pools ? M.pools(key) : [];
    return ps.filter(function (p) { return p && p.address; });
  }
  function loadTrades() {
    var M = window.TWMarket;
    var ready = M && M.whenSettled ? M.whenSettled() : Promise.resolve();
    return ready.then(function () {
      var bem = sharedPools('bem'), tape = sharedPools('tape');
      if (bem.length) S.pools.bem = bem.map(function (p) { return p.address; });
      if (tape.length) S.pools.tape = tape.map(function (p) { return p.address; });
      var bemTop = bem.filter(function (p) { return isAddr20(p.address); }).slice(0, 1);
      var tapeTop = tape.slice(0, 1);
      var jobs = bemTop.map(function (p) { return function () { return geckoTrades('bsc', p.address, BEM, 'bem').catch(function () { return null; }); }; })
        .concat(tapeTop.map(function (p) { return function () { return geckoTrades('x-layer', p.address, TAPE, 'tape').catch(function () { return null; }); }; }));
      var all = [];
      return seq(jobs, function (fn) { return fn().then(function (x) { all.push(x); }); }).then(function () {
        var ok = all.some(function (x) { return x !== null; });
        var rows = [];
        all.forEach(function (x) { if (x) rows = rows.concat(x); });
        // keep the last good trades (cached) when GeckoTerminal is unavailable
        if (ok) { S.trades = rows; S.tradesFresh = true; }
        return ok;
      });
    });
  }
  function isAddr20(a) { return /^0x[0-9a-f]{40}$/.test(String(a || '')); }

  /* ---------- transfer logs ---------- */
  function loadBemLogs() {
    return rpcOne('bsc', 'eth_blockNumber', []).then(function (bn) {
      var latest = parseInt(bn, 16);
      return post(BSC_LOG_RPC, { jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ address: T.BEM.address, fromBlock: hex(latest - 3000), toBlock: 'latest', topics: [TRANSFER] }] });
    }).then(function (j) {
      if (!j || !Array.isArray(j.result)) throw new Error('logs failed');
      return j.result.map(function (l) { return L.normalizeTransferLog(l, 'bem', 8); }).filter(Boolean);
    });
  }

  /* X Layer public RPC limits eth_getLogs to 100 blocks: scan backwards in small batches. */
  function scanXLayer(token, key, decimals, opts) {
    return rpcOne('xlayer', 'eth_blockNumber', []).then(function (bn) {
      var latest = parseInt(bn, 16);
      var hi = latest, windows = 0, logs = [], failed = 0;
      function step() {
        if (windows >= opts.maxWindows || logs.length >= opts.want || hi < 1) return Promise.resolve();
        var calls = [];
        for (var i = 0; i < XL_BATCH && windows < opts.maxWindows && hi >= 1; i++, windows++) {
          var lo = Math.max(0, hi - XL_WINDOW + 1);
          calls.push({ method: 'eth_getLogs', params: [{ address: token, fromBlock: hex(lo), toBlock: hex(hi), topics: [TRANSFER] }] });
          hi = lo - 1;
        }
        return rpcBatch('xlayer', calls).then(function (res) {
          res.forEach(function (r) { if (Array.isArray(r)) logs = logs.concat(r); else failed++; });
          return step();
        });
      }
      return step().then(function () {
        if (!logs.length && failed) throw new Error('scan failed');
        return logs.map(function (l) { return L.normalizeTransferLog(l, key, decimals); }).filter(Boolean);
      });
    });
  }

  /* ---------- top holders (GoPlus, BSC) & NFT owner candidates (darkhouse snapshot) ---------- */
  function goplusBemHolders() {
    return fetchJson('https://api.gopluslabs.io/api/v1/token_security/56?contract_addresses=' + T.BEM.address).then(function (j) {
      var r = j && j.result ? j.result[BEM] : null;
      var hs = r && Array.isArray(r.holders) ? r.holders : [];
      return hs.filter(function (h) { return String(h.is_contract) !== '1' && !h.tag; }).map(function (h) { return h.address; });
    });
  }
  function nftListingOwners() {
    return fetchJson('https://darkhouse.online/data/okx-tapecode-listings.json').then(function (j) {
      var count = {};
      (j.listings || []).forEach(function (x) { var a = L.normalizeAddress(x.owner); if (a) count[a] = (count[a] || 0) + 1; });
      return Object.keys(count).sort(function (a, b) { return count[b] - count[a]; }).slice(0, 12);
    });
  }

  /* ---------- balances & contract checks ---------- */
  function balData(a) { return '0x70a08231' + a.replace(/^0x/, '').padStart(64, '0'); }
  function readWallets(addrs) {
    var bscCalls = [], xlCalls = [];
    addrs.forEach(function (a) {
      bscCalls.push({ method: 'eth_call', params: [{ to: T.BEM.address, data: balData(a) }, 'latest'] });
      bscCalls.push({ method: 'eth_getCode', params: [a, 'latest'] });
      xlCalls.push({ method: 'eth_call', params: [{ to: T.TAPE.address, data: balData(a) }, 'latest'] });
      xlCalls.push({ method: 'eth_call', params: [{ to: T.NFT.address, data: balData(a) }, 'latest'] });
      xlCalls.push({ method: 'eth_getCode', params: [a, 'latest'] });
    });
    var bscRes = [], xlRes = [];
    var p1 = seq(chunks(bscCalls, 20), function (c) { return rpcBatch('bsc', c).then(function (r) { bscRes = bscRes.concat(r); }); });
    var p2 = seq(chunks(xlCalls, 9), function (c) { return rpcBatch('xlayer', c).then(function (r) { xlRes = xlRes.concat(r); }); });
    var toNum = function (v, d) { if (v === null || v === undefined) return null; try { return v === '0x' ? 0 : L.toNumber(v, d); } catch (e) { return null; } };
    return Promise.all([p1, p2]).then(function () {
      // retry any eth_getCode that a batch dropped, one call at a time, so contracts are never shown unverified
      var fixes = [];
      addrs.forEach(function (a, i) {
        if (bscRes[i * 2 + 1] === null || bscRes[i * 2 + 1] === undefined) fixes.push(function () { return rpcOne('bsc', 'eth_getCode', [a, 'latest']).then(function (c) { bscRes[i * 2 + 1] = c; }, function () {}); });
        if (xlRes[i * 3 + 2] === null || xlRes[i * 3 + 2] === undefined) fixes.push(function () { return rpcOne('xlayer', 'eth_getCode', [a, 'latest']).then(function (c) { xlRes[i * 3 + 2] = c; }, function () {}); });
      });
      return seq(fixes, function (f) { return f(); });
    }).then(function () {
      return addrs.map(function (a, i) {
        var bem = toNum(bscRes[i * 2], 8), codeB = bscRes[i * 2 + 1];
        var tape = toNum(xlRes[i * 3], 8), nft = toNum(xlRes[i * 3 + 1], 0), codeX = xlRes[i * 3 + 2];
        var readB = typeof codeB === 'string', readX = typeof codeX === 'string';
        var contract = (readB && !L.isVerifiedEoa(codeB)) || (readX && !L.isVerifiedEoa(codeX));
        // verified wallet: code read on BOTH chains and empty on both (EIP-7702 delegated accounts carry code -> excluded)
        var verified = readB && readX && !contract;
        if (readB || readX) S.contracts[a] = contract || !verified;
        return { address: a, bem: bem, tape: tape, nft: nft, contract: contract || !verified || L.isKnownNonWallet(a) };
      });
    });
  }

  /* ---------- orchestration ---------- */
  function loadCache() {
    try {
      var c = JSON.parse(localStorage.getItem(CACHE) || 'null');
      if (!c) return;
      if (Array.isArray(c.feed) && c.feed.length) { S.feed = c.feed; S.loadedTx = true; S.fromCache = true; }
      if (c.contracts) S.contracts = c.contracts;
      if (Array.isArray(c.trades)) S.trades = c.trades;
      if (Array.isArray(c.poolsBem)) S.pools.bem = c.poolsBem;
      if (Array.isArray(c.poolsTape)) S.pools.tape = c.poolsTape;
      var cw = Array.isArray(c.wallets) ? c.wallets.filter(function (w) { return w && !L.isKnownNonWallet(w.address) && !S.contracts[String(w.address).toLowerCase()]; }) : [];
      if (cw.length) { S.wallets = cw; S.loadedTop = true; S.fromCache = true; }
      if (c.updatedAt) S.updatedAt = c.updatedAt;
    } catch (e) {}
  }
  function saveCache() {
    try { localStorage.setItem(CACHE, JSON.stringify({ feed: S.feed.slice(0, 80), trades: S.trades.slice(0, 80), wallets: S.wallets, contracts: S.contracts, poolsBem: S.pools.bem, poolsTape: S.pools.tape, updatedAt: S.updatedAt })); } catch (e) {}
  }

  function refresh() {
    if (S.busy) return Promise.resolve();
    S.busy = true;
    var seqId = ++S.seq;
    setBusy(true);
    var bemLogs = null, tapeLogs = null, nftLogs = null;
    var logsP = Promise.all([
      loadBemLogs().catch(function () { return null; }),
      scanXLayer(T.TAPE.address, 'tape', 8, { want: 25, maxWindows: 48 }).catch(function () { return null; }),
      scanXLayer(T.NFT.address, 'nft', 0, { want: 12, maxWindows: 40 }).catch(function () { return null; })
    ]).then(function (r) { bemLogs = r[0]; tapeLogs = r[1]; nftLogs = r[2]; });
    var tradesP = loadTrades();
    var holdersP = Promise.all([goplusBemHolders().catch(function () { return []; }), nftListingOwners().catch(function () { return []; })]);

    var feedP = Promise.all([tradesP, logsP]).then(function (r) {
      if (seqId !== S.seq) return;
      var transfers = [].concat(bemLogs || [], tapeLogs || []);
      var ok = r[0] || bemLogs !== null || tapeLogs !== null;
      if (ok) {
        var merged = L.mergeActivity(S.trades, transfers);
        merged = collapseTransfers(merged);
        // keep a balanced feed: newest rows overall plus newest rows of each token
        var keep = merged.slice(0, FEED_ROWS);
        ['bem', 'tape'].forEach(function (k) {
          L.filterActivity(merged, k).slice(0, 15).forEach(function (x) { if (keep.indexOf(x) === -1) keep.push(x); });
        });
        keep.sort(function (a, b) { return (b.time || 0) - (a.time || 0); });
        S.feed = keep; S.loadedTx = true; S.txError = false; S.fromCache = false;
      } else {
        S.txError = true;
      }
      S.updatedAt = ok ? Date.now() : S.updatedAt;
      renderTx();
    });

    var topP = Promise.all([tradesP, logsP, holdersP]).then(function (r) {
      if (seqId !== S.seq) return;
      // round-robin across sources so every asset class (BEM holders, TAPE activity, NFT owners) is represented
      var parties = function (logs) { var o = []; (logs || []).forEach(function (x) { o.push(x.from); o.push(x.to); }); return o; };
      var sources = [
        S.wallets.map(function (w) { return w.address; }),
        r[2][0],
        TAPE_SEEDS,
        parties(tapeLogs),
        r[2][1],
        S.trades.map(function (x) { return x.wallet; }),
        parties(nftLogs),
        parties(bemLogs),
        SAMPLES
      ];
      var cand = [];
      for (var si = 0, more = true; more; si++) {
        more = false;
        sources.forEach(function (src) { if (si < src.length) { cand.push(src[si]); more = true; } });
      }
      var pools = {};
      S.pools.bem.concat(S.pools.tape).forEach(function (p) { pools[p] = 1; });
      [BEM, TAPE, NFT].forEach(function (p) { pools[p] = 1; });
      cand = L.uniqueAddresses(cand).filter(function (a) { return !pools[a] && !L.isKnownNonWallet(a); });
      // cap candidate reads; keep previously ranked wallets first so the list stays stable
      var ordered = L.uniqueAddresses(cand).slice(0, 72);
      if (!ordered.length) { S.topError = true; renderTop(); return; }
      return readWallets(ordered).then(function (rows) {
        if (seqId !== S.seq) return;
        var read = rows.filter(function (w) { return w.bem !== null || w.tape !== null || w.nft !== null; });
        if (!read.length) { S.topError = true; renderTop(); return; }
        S.rawWallets = rows;
        S.loadedTop = true; S.topError = false;
        return waitPrices().then(function () {
        if (seqId !== S.seq) return;
        computeWallets();
        if (S.feed.length) S.feed = collapseTransfers(S.feed);
        renderTop();
        renderTx();
        });
      });
    });

    return Promise.all([feedP, topP]).then(function () {
      S.busy = false;
      setBusy(false);
      saveCache();
      renderStatus();
      document.documentElement.setAttribute('data-activity-loaded', S.loadedTx && S.loadedTop ? '1' : '0');
    }, function () { S.busy = false; setBusy(false); });
  }

  /* One row per tx + token for transfers: multi-hop swaps emit several Transfer logs.
     Pick the user-facing leg: prefer a non-contract sender, else a non-contract receiver. */
  function isKnownContract(a) {
    if (!a) return false;
    if (S.contracts[a]) return true;
    return S.pools.bem.indexOf(a) !== -1 || S.pools.tape.indexOf(a) !== -1 || a === BEM || a === TAPE || a === NFT;
  }
  function collapseTransfers(rows) {
    var groups = {}, out = [];
    rows.forEach(function (r) {
      if (r.src !== 'log') { out.push(r); return; }
      var k = r.tx + ':' + r.token;
      (groups[k] = groups[k] || []).push(r);
    });
    Object.keys(groups).forEach(function (k) {
      var g = groups[k], pick = null, i;
      for (i = 0; i < g.length && !pick; i++) if (g[i].from !== L.ZERO_ADDR && !isKnownContract(g[i].from)) pick = g[i];
      for (i = 0; i < g.length && !pick; i++) if (g[i].to !== L.ZERO_ADDR && !isKnownContract(g[i].to)) pick = g[i];
      if (!pick) pick = g[0];
      var row = {};
      Object.keys(pick).forEach(function (x) { row[x] = pick[x]; });
      if (row.from !== L.ZERO_ADDR && isKnownContract(row.from) && row.to !== L.ZERO_ADDR && !isKnownContract(row.to)) row.wallet = row.to;
      else row.wallet = row.from !== L.ZERO_ADDR ? row.from : row.to;
      out.push(row);
    });
    out.sort(function (a, b) { return (b.time || 0) - (a.time || 0) || (b.block || 0) - (a.block || 0); });
    return out;
  }

  /* Make sure USD prices (live or cached) are known before ranking wallets by USD,
     otherwise the "All" ranking would collapse into an NFT-only / partial ranking. */
  function cachedPrices() {
    try {
      var c = JSON.parse(localStorage.getItem('tapewatch-last-prices') || 'null');
      if (c && c.prices) ['bem', 'tape', 'okb', 'floor'].forEach(function (k) {
        if (S.prices[k] === null && typeof c.prices[k] === 'number' && Number.isFinite(c.prices[k])) S.prices[k] = c.prices[k];
      });
    } catch (e) {}
  }
  function pricesComplete() { return S.prices.bem !== null && S.prices.tape !== null && S.prices.okb !== null && S.prices.floor !== null; }
  function waitPrices() {
    var M = window.TWMarket;
    var p = M && M.whenSettled ? M.whenSettled() : Promise.resolve();
    return p.then(function () {
      if (M && M.prices) {
        var mp = M.prices();
        ['bem', 'tape', 'okb', 'floor'].forEach(function (k) { if (S.prices[k] === null && typeof mp[k] === 'number' && Number.isFinite(mp[k])) S.prices[k] = mp[k]; });
      }
      cachedPrices();
    }).catch(function () { cachedPrices(); });
  }

  function computeWallets() {
    if (!S.rawWallets) return;
    var p = S.prices;
    var nftUsd = p.floor !== null && p.okb !== null ? p.floor * p.okb : null;
    S.wallets = L.valueWallets(S.rawWallets, { bem: p.bem, tape: p.tape, nft: nftUsd });
  }

  /* ---------- rendering ---------- */
  function fmtUsd(x) {
    if (typeof x !== 'number' || !Number.isFinite(x)) return '—';
    if (x > 0 && x < 0.01) return '<$0.01';
    var d = Math.abs(x) >= 1000 ? 0 : 2;
    return '$' + x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  function fmtAmt(x) {
    if (typeof x !== 'number' || !Number.isFinite(x)) return '—';
    if (x >= 1e6) return (x / 1e6).toLocaleString('en-US', { maximumFractionDigits: 2 }) + 'M';
    if (x >= 1e4) return x.toLocaleString('en-US', { maximumFractionDigits: 0 });
    if (x > 0 && x < 0.0001) return '<0.0001';
    return x.toLocaleString('en-US', { maximumFractionDigits: x < 1 ? 4 : 2 });
  }
  function relTime(ts) {
    var r = L.relativeTime(ts, Date.now() / 1000);
    if (!r) return '—';
    if (r.unit === 'now') return t('t_now');
    return t('t_' + r.unit).replace('{n}', String(r.n));
  }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
  function walletBtn(addr) {
    var b = el('button', 'wlink mono', L.shortAddr(addr));
    b.type = 'button'; b.title = addr; b.setAttribute('data-wallet', addr);
    b.setAttribute('aria-label', t('view_wallet') + ' ' + addr);
    return b;
  }
  function txLink(row) {
    var a = el('a', 'txlink mono', row.tx.slice(0, 8) + '…' + row.tx.slice(-4));
    a.href = row.token === 'bem' ? 'https://bscscan.com/tx/' + row.tx : 'https://www.oklink.com/x-layer/tx/' + row.tx;
    a.target = '_blank'; a.rel = 'noopener noreferrer';
    a.title = row.tx + ' · ' + (row.token === 'bem' ? 'BscScan' : 'OKLink');
    return a;
  }
  var LOGO = { bem: 'assets/bem.jpg', tape: 'assets/tape.jpg', nft: 'assets/ryan-pfp.jpg' };
  function logoImg(key, cls) {
    var im = document.createElement('img');
    im.className = cls; im.src = LOGO[key] || LOGO.nft; im.alt = ''; im.width = 16; im.height = 16; im.decoding = 'async';
    return im;
  }
  function tokenBadge(key) {
    var b = el('span', 'tbadge tb-' + key);
    b.appendChild(logoImg(key, 'badge-logo'));
    b.appendChild(document.createTextNode(key === 'bem' ? '$BEM' : key === 'tape' ? '$TAPE' : 'NFT'));
    return b;
  }

  function renderTx() {
    var list = $('tx-list');
    if (!list) return;
    list.innerHTML = '';
    var rows = L.filterActivity(S.feed, S.txFilter).slice(0, LIST_ROWS);
    if (!rows.length) {
      var li = el('li', 'act-empty muted', S.loadedTx ? t('tx_none') : (S.txError ? t('act_error') : t('loading')));
      list.appendChild(li);
    }
    rows.forEach(function (r) {
      var li = el('li', 'tx-row');
      var top = el('div', 'tx-top');
      top.appendChild(el('span', 'side side-' + r.side, t('side_' + r.side)));
      top.appendChild(tokenBadge(r.token));
      var amt = el('span', 'tx-amt', fmtAmt(r.amount) + ' ' + (r.token === 'bem' ? '$BEM' : '$TAPE'));
      top.appendChild(amt);
      var usd = el('span', 'tx-usd', r.usd !== null && r.usd !== undefined ? fmtUsd(r.usd) : usdEstimate(r));
      top.appendChild(usd);
      var bot = el('div', 'tx-bot');
      var w = el('span', 'tx-wallet');
      var wallet = r.wallet;
      w.appendChild(el('span', 'muted', t('tx_wallet') + ' '));
      w.appendChild(walletBtn(wallet));
      bot.appendChild(w);
      var tx = el('span', 'tx-hash');
      tx.appendChild(txLink(r));
      var ext = el('span', 'muted tx-exp', r.token === 'bem' ? 'BscScan' : 'OKLink');
      tx.appendChild(ext);
      bot.appendChild(tx);
      var tm = el('time', 'tx-time muted', relTime(r.time));
      if (r.time) tm.dateTime = new Date(r.time * 1000).toISOString();
      bot.appendChild(tm);
      li.appendChild(top); li.appendChild(bot);
      list.appendChild(li);
    });
    document.querySelectorAll('[data-txf]').forEach(function (b) {
      var on = b.getAttribute('data-txf') === S.txFilter;
      b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }
  function usdEstimate(r) {
    var p = r.token === 'bem' ? S.prices.bem : S.prices.tape;
    if (typeof r.amount === 'number' && typeof p === 'number') return '≈ ' + fmtUsd(r.amount * p);
    return '—';
  }

  function renderTop() {
    var list = $('top-list');
    if (!list) return;
    list.innerHTML = '';
    var rows = L.rankWallets(S.wallets, S.topTab, TOP_ROWS);
    if (!rows.length) {
      list.appendChild(el('li', 'act-empty muted', S.loadedTop ? t('top_none') : (S.topError ? t('act_error') : t('loading'))));
    }
    rows.forEach(function (w) {
      var li = el('li', 'top-row');
      li.appendChild(el('span', 'rank' + (w.rank <= 3 ? ' top3' : ''), '#' + w.rank));
      var mid = el('div', 'top-mid');
      mid.appendChild(walletBtn(w.address));
      var badges = el('div', 'hb');
      if (w.bem >= 0.0001) badges.appendChild(holdBadge('bem', fmtAmt(w.bem) + ' $BEM'));
      if (w.tape >= 0.0001) badges.appendChild(holdBadge('tape', fmtAmt(w.tape) + ' $TAPE'));
      if (w.nft > 0) badges.appendChild(holdBadge('nft', w.nft.toLocaleString('en-US') + ' NFT'));
      mid.appendChild(badges);
      li.appendChild(mid);
      var right = el('div', 'top-right');
      var v = S.topTab === 'bem' ? w.usdBem : S.topTab === 'tape' ? w.usdTape : S.topTab === 'nft' ? w.usdNft : w.usd;
      right.appendChild(el('span', 'top-usd', fmtUsd(v)));
      var xl = !(w.bem > 0) || (w.tape > 0) || (w.nft > 0);
      if (S.topTab === 'bem') xl = false;
      if (S.topTab === 'tape' || S.topTab === 'nft') xl = true;
      var a = el('a', 'expl');
      a.href = xl ? 'https://www.oklink.com/x-layer/address/' + w.address : 'https://bscscan.com/address/' + w.address;
      a.target = '_blank'; a.rel = 'noopener noreferrer';
      a.title = xl ? 'OKLink' : 'BscScan';
      a.setAttribute('aria-label', (xl ? 'OKLink' : 'BscScan') + ' ' + w.address);
      a.innerHTML = '<svg class="ic"><use href="#i-ext"/></svg>';
      right.appendChild(a);
      li.appendChild(right);
      list.appendChild(li);
    });
    document.querySelectorAll('[data-top]').forEach(function (b) {
      var on = b.getAttribute('data-top') === S.topTab;
      b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }
  function holdBadge(k, text) {
    var b = el('span', 'hbadge hb-' + k);
    b.appendChild(logoImg(k, 'badge-logo'));
    b.appendChild(document.createTextNode(text));
    return b;
  }

  function renderStatus() {
    var s = $('act-updated');
    if (!s) return;
    if (S.updatedAt) {
      var tm = new Date(S.updatedAt).toLocaleTimeString(S.lang === 'zh' ? 'zh-CN' : 'en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      s.textContent = t('updated') + ' ' + tm + (S.fromCache ? ' · ' + t('cached') : '');
    } else s.textContent = '';
    var note = $('act-note');
    if (note) { note.hidden = !(S.txError || S.topError); note.textContent = t('act_stale'); }
  }
  function setBusy(b) {
    var btn = $('act-refresh');
    if (btn) { btn.disabled = b; btn.classList.toggle('spin', b); }
    var dot = $('act-live');
    if (dot) dot.classList.toggle('busy', b);
  }

  function rerender() { renderTx(); renderTop(); renderStatus(); }

  /* ---------- public hooks used by app.js ---------- */
  window.TWActivity = {
    refresh: refresh,
    setLang: function (lang) { S.lang = lang === 'zh' ? 'zh' : 'en'; rerender(); },
    setPrices: function (p) {
      ['bem', 'tape', 'okb', 'floor'].forEach(function (k) { if (typeof p[k] === 'number' && Number.isFinite(p[k])) S.prices[k] = p[k]; });
      if (S.rawWallets) { computeWallets(); renderTop(); }
      renderTx();
    }
  };

  function init() {
    try { var l = document.documentElement.lang; S.lang = l && l.indexOf('zh') === 0 ? 'zh' : 'en'; } catch (e) {}
    document.querySelectorAll('[data-txf]').forEach(function (b) {
      b.addEventListener('click', function () { S.txFilter = b.getAttribute('data-txf'); renderTx(); });
    });
    document.querySelectorAll('[data-top]').forEach(function (b) {
      b.addEventListener('click', function () { S.topTab = b.getAttribute('data-top'); renderTop(); });
    });
    $('act-refresh').addEventListener('click', function () { refresh(); });
    $('activity').addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('[data-wallet]') : null;
      if (!b) return;
      var a = b.getAttribute('data-wallet');
      if (window.TWApp && window.TWApp.open) window.TWApp.open(a);
    });
    cachedPrices();
    loadCache();
    rerender();
    refresh();
    setInterval(refresh, 60000);
    setInterval(function () { if (S.feed.length) renderTx(); }, 30000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();

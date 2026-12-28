/* TapeWatch app — read-only on-chain reads from public RPCs and price APIs. */
(function () {
  'use strict';
  var L = window.TWLogic;
  var I18N = window.TW_I18N;
  var $ = function (id) { return document.getElementById(id); };
  var IS_ADDR_PAGE = !!document.getElementById('wallet-tx');
  function pageUrl(addr) { return L.addressPageUrl(addr, state.lang); }

  var RPC = {
    bsc: ['https://bsc-dataseed.binance.org', 'https://bsc-dataseed1.defibit.io', 'https://bsc-rpc.publicnode.com'],
    xlayer: ['https://xlayerrpc.okx.com', 'https://rpc.xlayer.tech']
  };
  var SAMPLES = {
    test: '0x966B47386AD4F44e28606563AccA1690e1BfE30f',
    nft: '0x0a3570924483d24336abb44136ab7816854ad444',
    tape: '0x697b0e39509da7de10611c9ce099b0062c181e1c'
  };
  var LS = { lang: 'tapewatch-lang', theme: 'tapewatch-theme', watch: 'tapewatch-watchlist' };

  var state = {
    lang: 'en',
    prices: { bem: null, bemChg: null, tape: null, tapeChg: null, okb: null, okbChg: null, bnb: null, floor: null },
    gasPriceWei: null,
    block: null,
    wallet: null,
    balances: null,
    lookupSeq: 0
  };

  function t(k) { var d = I18N[state.lang] || I18N.en; return d[k] !== undefined ? d[k] : (I18N.en[k] !== undefined ? I18N.en[k] : k); }
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }

  /* ---------- formatting ---------- */
  function fmtUsd(x, small) {
    if (typeof x !== 'number' || !Number.isFinite(x)) return '—';
    var d = x === 0 ? 2 : (Math.abs(x) < 0.01 ? 6 : (Math.abs(x) < 1 && small ? 4 : 2));
    return '$' + x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  function fmtNum(x, d) {
    if (typeof x !== 'number' || !Number.isFinite(x)) return '—';
    return x.toLocaleString('en-US', { maximumFractionDigits: d === undefined ? 4 : d });
  }
  function fmtChg(x) {
    if (typeof x !== 'number' || !Number.isFinite(x)) return '';
    return (x > 0 ? '+' : '') + x.toFixed(2) + '%';
  }
  function fmtAmount(raw, dec) {
    if (raw === null || raw === undefined) return null;
    return L.formatUnits(raw, dec, dec === 18 ? 6 : 4);
  }

  /* ---------- network ---------- */
  function fetchJson(url, opts, timeout) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, timeout || 12000);
    opts = opts || {};
    if (ctrl) opts.signal = ctrl.signal;
    return fetch(url, opts).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).finally(function () { clearTimeout(timer); });
  }

  function rpcCall(chain, method, params) {
    var urls = RPC[chain];
    var i = 0;
    function attempt() {
      if (i >= urls.length) return Promise.reject(new Error('rpc failed'));
      var url = urls[i++];
      return fetchJson(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: method, params: params })
      }).then(function (j) {
        if (!j || j.error || j.result === undefined || j.result === null) throw new Error('rpc error');
        return j.result;
      }).catch(attempt);
    }
    return attempt();
  }

  function balanceOfData(addr) { return '0x70a08231' + addr.toLowerCase().replace(/^0x/, '').padStart(64, '0'); }

  function tokenBalance(chain, token, addr) {
    return rpcCall(chain, 'eth_call', [{ to: token, data: balanceOfData(addr) }, 'latest']).then(function (r) {
      return r === '0x' ? 0n : BigInt(r);
    });
  }
  function nativeBalance(chain, addr) {
    return rpcCall(chain, 'eth_getBalance', [addr, 'latest']).then(function (r) { return BigInt(r); });
  }


  /* ---------- shared market data (prices + DEX pools), one request per source ----------
     GeckoTerminal's free API rate-limits bursts (429 without CORS headers shows as net::ERR_FAILED),
     so every GeckoTerminal request goes through one spaced queue, token info (price + top pools) is
     fetched once and shared with activity.js, and $BEM uses DexScreener first. */
  var MARKET_KEY = 'tapewatch-market-v2';
  var market = { bem: { price: null, chg: null, pools: [], src: null }, tape: { price: null, chg: null, pools: [], src: null, okbPerTape: null, okbPerTape24h: null }, settled: false };
  var marketWaiters = [];
  var geckoChain = Promise.resolve(), geckoLast = 0, geckoCoolUntil = 0;
  var GECKO_GAP = 1200;
  function geckoJson(url) {
    var run = geckoChain.then(function () {
      var now = Date.now();
      if (now < geckoCoolUntil) throw new Error('gecko cooling down');
      var wait = Math.max(0, geckoLast + GECKO_GAP - now);
      return wait ? new Promise(function (res) { setTimeout(res, wait); }) : null;
    }).then(function () {
      geckoLast = Date.now();
      return fetchJson(url, {}, 12000);
    }).catch(function (e) {
      // back off for a minute after a failure so refreshes don't keep hitting a rate limit
      if (!/cooling/.test(e && e.message)) geckoCoolUntil = Date.now() + 60000;
      throw e;
    });
    geckoChain = run.catch(function () {});
    return run;
  }
  function geckoTokenMarket(network, token) {
    return geckoJson('https://api.geckoterminal.com/api/v2/networks/' + network + '/tokens/' + token + '?include=top_pools').then(function (j) {
      return L.parseGeckoToken(j);
    });
  }
  function dexScreenerBem() {
    return fetchJson('https://api.dexscreener.com/latest/dex/tokens/' + L.TOKENS.BEM.address, {}, 12000).then(function (j) {
      var m = L.parseDexScreener(j, L.TOKENS.BEM.address);
      if (m.price === null) throw new Error('no dexscreener price');
      m.src = 'dexscreener';
      return m;
    });
  }
  function loadMarketCache() {
    try {
      var c = JSON.parse(lsGet(MARKET_KEY) || 'null');
      if (!c) return;
      ['bem', 'tape'].forEach(function (k) {
        if (c[k] && Array.isArray(c[k].pools) && c[k].pools.length && !market[k].pools.length) market[k].pools = c[k].pools;
      });
    } catch (e) {}
  }
  function saveMarketCache() {
    try { lsSet(MARKET_KEY, JSON.stringify({ bem: { pools: market.bem.pools }, tape: { pools: market.tape.pools }, at: Date.now() })); } catch (e) {}
  }
  function applyMarket(key, m) {
    if (!m) return;
    if (m.price !== null) { market[key].price = m.price; market[key].chg = m.chg; market[key].src = m.src || 'geckoterminal'; }
    if (m.pools && m.pools.length) market[key].pools = m.pools;
  }
  /* $TAPE: live quote from the TapeLiquid swap contract (sell 1 TAPE -> OKB). Never uses the
     GeckoTerminal v4 pool price, which is quoted far above the real TapeLiquid market. */
  function tapeLiquidQuote() {
    return rpcCall('xlayer', 'eth_call', [{ to: L.TAPELIQUID_SWAP, data: L.tapeQuoteCallData() }, 'latest']).then(function (r) {
      var q = L.parseTapeQuote(r);
      if (q === null) throw new Error('no tapeliquid quote');
      return q;
    });
  }
  var TAPE_SWAP_TOPIC = null; // filled lazily below
  function tapeChange24h() {
    if (market.tape.okbPerTape24h !== null && market.tape.chgAt && Date.now() - market.tape.chgAt < 10 * 60000) return Promise.resolve(market.tape.okbPerTape24h);
    return rpcCall('xlayer', 'eth_blockNumber', []).then(function (bn) {
      var latest = parseInt(bn, 16);
      var target = latest - 86400; // X Layer ~1 block / second
      // look around 24h ago (and a little earlier) for TapeLiquid OKB-quoted swaps
      var calls = [];
      for (var k = 0; k < 8; k++) {
        var hi = target - k * 100, lo = hi - 99;
        calls.push({ jsonrpc: '2.0', id: k, method: 'eth_getLogs', params: [{ address: L.TAPELIQUID_SWAP, fromBlock: '0x' + lo.toString(16), toBlock: '0x' + hi.toString(16) }] });
      }
      return fetchJson(RPC.xlayer[0], { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(calls) }, 15000).catch(function () { return null; }).then(function (res) {
        if (!Array.isArray(res)) return rpcCall('xlayer', 'eth_getLogs', [{ address: L.TAPELIQUID_SWAP, fromBlock: '0x' + (target - 99).toString(16), toBlock: '0x' + target.toString(16) }]).then(function (r) { return [{ result: r }]; }, function () { return null; });
        return res;
      });
    }).then(function (res) {
      if (!res) return null;
      var prices = [];
      res.forEach(function (x) { if (x && Array.isArray(x.result)) x.result.forEach(function (l) { var p = L.tapeSwapOkbPrice(l); if (p !== null) prices.push(p); }); });
      if (!prices.length) return null;
      prices.sort(function (a, b) { return a - b; });
      var med = prices[Math.floor(prices.length / 2)];
      market.tape.okbPerTape24h = med; market.tape.chgAt = Date.now();
      return med;
    }).catch(function () { return null; });
  }
  function loadMarket() {
    loadMarketCache();
    var bem = dexScreenerBem().catch(function () { return geckoTokenMarket('bsc', L.TOKENS.BEM.address); }).catch(function () { return null; });
    // GeckoTerminal is still used for $TAPE pool discovery (trades feed) only, not for its price.
    var tapePools = geckoTokenMarket('x-layer', L.TOKENS.TAPE.address).catch(function () { return null; });
    var tapeQuote = tapeLiquidQuote().catch(function () { return null; });
    var tapePrev = tapeChange24h();
    return Promise.all([bem, tapePools, tapeQuote, tapePrev]).then(function (r) {
      applyMarket('bem', r[0]);
      if (r[1] && r[1].pools && r[1].pools.length) market.tape.pools = r[1].pools;
      if (r[2] !== null) { market.tape.okbPerTape = r[2]; market.tape.src = 'tapeliquid'; }
      if (r[3] !== null) market.tape.okbPerTape24h = r[3];
      market.settled = true;
      saveMarketCache();
      marketWaiters.splice(0).forEach(function (fn) { fn(); });
    });
  }

  function geckoToken(network, token) {
    return fetchJson('https://api.geckoterminal.com/api/v2/networks/' + network + '/tokens/' + token + '?include=top_pools')
      .then(function (j) {
        var price = parseFloat(j.data.attributes.price_usd);
        var chg = null;
        var top = j.data.relationships && j.data.relationships.top_pools && j.data.relationships.top_pools.data[0];
        if (top && Array.isArray(j.included)) {
          var pool = j.included.filter(function (p) { return p.id === top.id; })[0];
          if (pool && pool.attributes.price_change_percentage) {
            var c = parseFloat(pool.attributes.price_change_percentage.h24);
            if (Number.isFinite(c)) chg = c;
          }
        }
        return { price: Number.isFinite(price) ? price : null, chg: chg };
      });
  }

  function okbPrice() {
    return fetchJson('https://darkhouse.online/api/price/okb-usdt').then(function (j) {
      var p = parseFloat(j.price);
      if (!Number.isFinite(p)) throw new Error('bad price');
      return p;
    }).catch(function () {
      return fetchJson('https://www.okx.com/api/v5/market/ticker?instId=OKB-USDT').then(function (j) {
        return parseFloat(j.data[0].last);
      });
    });
  }
  function okbChange() {
    return fetchJson('https://www.okx.com/api/v5/market/ticker?instId=OKB-USDT').then(function (j) {
      var d = j.data[0];
      return L.pctChange(parseFloat(d.last), parseFloat(d.open24h));
    }).catch(function () { return null; });
  }
  function floorPrice() {
    return fetchJson('https://darkhouse.online/api/okx/collection-stats').then(function (j) {
      var f = parseFloat(j.floorOkb);
      return Number.isFinite(f) && f > 0 ? f : null;
    }).catch(function () { return null; });
  }
  function bnbPrice() {
    var sources = [
      function () { return fetchJson('https://api.binance.com/api/v3/ticker/price?symbol=BNBUSDT').then(function (j) { return parseFloat(j.price); }); },
      function () { return fetchJson('https://data-api.binance.vision/api/v3/ticker/price?symbol=BNBUSDT').then(function (j) { return parseFloat(j.price); }); },
      function () { return fetchJson('https://www.okx.com/api/v5/market/ticker?instId=BNB-USDT').then(function (j) { return parseFloat(j.data[0].last); }); },
      function () { return fetchJson('https://api.coinbase.com/v2/prices/BNB-USD/spot').then(function (j) { return parseFloat(j.data.amount); }); },
      function () { return fetchJson('https://api.coingecko.com/api/v3/simple/price?ids=binancecoin&vs_currencies=usd').then(function (j) { return j.binancecoin.usd; }); }
    ];
    var i = 0;
    function next() {
      if (i >= sources.length) return Promise.resolve(state.prices.bnb); // keep last good price if every source fails
      return sources[i++]().then(function (p) {
        if (typeof p === 'number' && Number.isFinite(p) && p > 0) return p;
        return next();
      }, next);
    }
    return next();
  }

  /* ---------- ecosystem bar ---------- */
  var TICK = { 'eco-bem': 'tk-bem', 'eco-tape': 'tk-tape', 'eco-okb': 'tk-okb', 'eco-gas': 'tk-gas', 'eco-floor': 'tk-floor' };
  function setTick(id, value, chg) {
    var tk = TICK[id]; if (!tk || !$(tk)) return;
    $(tk).textContent = value;
    if (chg !== undefined && $(tk + '-chg')) {
      var c = $(tk + '-chg');
      c.textContent = chg === null || chg === undefined ? '' : '(' + fmtChg(chg) + ')';
      c.className = 'chg ' + (chg > 0 ? 'up' : chg < 0 ? 'down' : '');
    }
  }
  function setEco(id, value, chg) {
    setTick(id, value, chg);
    var el = $(id);
    if (!el) return;
    el.textContent = value;
    el.removeAttribute('data-loading');
    el.classList.remove('muted');
    if (chg !== undefined) {
      var c = $(id + '-chg');
      if (!c) return;
      c.textContent = chg === null || chg === undefined ? '' : t('change24') + ' ' + fmtChg(chg);
      c.className = 'chg ' + (chg > 0 ? 'up' : chg < 0 ? 'down' : '');
    }
  }
  /* Keep the last good value when a public API is briefly unavailable (e.g. rate limit). */
  var CACHE_KEY = 'tapewatch-last-prices-v2';
  function savePriceCache() {
    try {
      lsSet(CACHE_KEY, JSON.stringify({ prices: state.prices, gasPriceWei: state.gasPriceWei === null ? null : state.gasPriceWei.toString(), block: state.block, at: Date.now() }));
    } catch (e) {}
  }
  function loadPriceCache() {
    try {
      var c = JSON.parse(lsGet(CACHE_KEY) || 'null');
      if (!c || !c.prices) return;
      Object.keys(state.prices).forEach(function (k) {
        if (state.prices[k] === null && typeof c.prices[k] === 'number' && Number.isFinite(c.prices[k])) state.prices[k] = c.prices[k];
      });
      if (state.gasPriceWei === null && c.gasPriceWei) state.gasPriceWei = BigInt(c.gasPriceWei);
      if (state.block === null && typeof c.block === 'number') state.block = c.block;
    } catch (e) {}
  }

  function setEcoFail(id) {
    setTick(id, '—');
    var el = $(id);
    if (!el) return;
    el.textContent = t('unavailable');
    el.removeAttribute('data-loading');
    el.classList.add('muted');
    var c = $(id + '-chg'); if (c) c.textContent = '';
  }

  function loadEcosystem() {
    var jobs = [];
    var marketP = loadMarket();
    jobs.push(marketP.then(function () {
      if (market.bem.price !== null) { state.prices.bem = market.bem.price; state.prices.bemChg = market.bem.chg; }
      if (state.prices.bem === null) setEcoFail('eco-bem'); else setEco('eco-bem', fmtUsd(state.prices.bem, true), state.prices.bemChg);
    }));

    var okbP = Promise.all([okbPrice().catch(function () { return null; }), okbChange()]).then(function (r) {
      if (Number.isFinite(r[0])) state.prices.okb = r[0];
      if (r[1] !== null) state.prices.okbChg = r[1];
      if (state.prices.okb === null) setEcoFail('eco-okb'); else setEco('eco-okb', fmtUsd(state.prices.okb), r[1]);
    });
    jobs.push(okbP);

    jobs.push(Promise.all([marketP, okbP]).then(function () {
      if (market.tape.okbPerTape !== null && typeof state.prices.okb === 'number') {
        state.prices.tape = market.tape.okbPerTape * state.prices.okb;
        state.prices.tapeChg = market.tape.okbPerTape24h !== null ? L.pctChange(market.tape.okbPerTape, market.tape.okbPerTape24h) : null;
        market.tape.price = state.prices.tape;
      }
      if (state.prices.tape === null) setEcoFail('eco-tape'); else setEco('eco-tape', fmtUsd(state.prices.tape, true), state.prices.tapeChg);
    }));


    jobs.push(floorPrice().then(function (f) {
      if (f !== null) state.prices.floor = f;
      if (state.prices.floor === null) setEcoFail('eco-floor'); else setEco('eco-floor', fmtNum(state.prices.floor, 4) + ' OKB');
    }));

    jobs.push(bnbPrice().then(function (p) { if (typeof p === 'number' && Number.isFinite(p)) { state.prices.bnb = p; var e = $('tk-bnb'); if (e && p > 0) e.textContent = fmtUsd(p); } }));

    jobs.push(rpcCall('xlayer', 'eth_gasPrice', []).then(function (r) {
      state.gasPriceWei = BigInt(r);
      setEco('eco-gas', fmtNum(Number(state.gasPriceWei) / 1e9, 4) + ' gwei');
    }).catch(function () { if (state.gasPriceWei === null) setEcoFail('eco-gas'); else setEco('eco-gas', fmtNum(Number(state.gasPriceWei) / 1e9, 4) + ' gwei'); }));

    jobs.push(rpcCall('xlayer', 'eth_blockNumber', []).then(function (r) {
      state.block = parseInt(r, 16);
      setEco('eco-block', '#' + state.block.toLocaleString('en-US'));
    }).catch(function () { if (state.block === null) setEcoFail('eco-block'); else setEco('eco-block', '#' + state.block.toLocaleString('en-US')); }));

    return Promise.all(jobs).then(function () {
      var now = new Date();
      if ($('eco-updated')) $('eco-updated').textContent = t('updated') + ' ' + now.toLocaleTimeString(state.lang === 'zh' ? 'zh-CN' : 'en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      savePriceCache();
      renderPortfolio();
      renderGas();
      if (window.TWActivity) window.TWActivity.setPrices(state.prices);
      notifyWalletTx('prices');
      document.documentElement.setAttribute('data-eco-loaded', '1');
    });
  }

  /* ---------- portfolio ---------- */
  /* Invalid address: hide any previously loaded wallet so stale data never stays on screen. */
  function showInvalid() {
    var inv = $('addr-invalid');
    if (inv) inv.hidden = false;
    if ($('pf-result')) $('pf-result').hidden = true;
    if ($('wallet-tx')) $('wallet-tx').hidden = true;
    if ($('watchlist') && IS_ADDR_PAGE) $('watchlist').hidden = true;
    if ($('addr-title')) $('addr-title').textContent = '';
    state.wallet = null;
    state.balances = null;
    state.lookupSeq++;
  }
  function notifyWalletTx(kind) {
    var w = window.TWWalletTx;
    if (!w) return;
    if (kind === 'lang' && w.setLang) w.setLang(state.lang);
    if (kind === 'prices' && w.setPrices) w.setPrices(state.prices);
  }

  function setStatus(msg, kind) {
    var s = $('pf-status');
    s.textContent = msg || '';
    s.className = 'status' + (kind ? ' ' + kind : '');
  }

  /* Homepage: a valid address opens the dedicated Address page (BscScan style). */
  function goToAddress(addr) {
    var norm = L.normalizeAddress(addr);
    if (!norm) { setStatus(t('err_invalid'), 'error'); $('addr').setAttribute('aria-invalid', 'true'); state.statusKey = 'err_invalid'; return; }
    $('addr').removeAttribute('aria-invalid');
    location.href = pageUrl(norm);
  }

  function lookup(addr, pushUrl) {
    var norm = L.normalizeAddress(addr);
    if (!norm) {
      setStatus(t('err_invalid'), 'error'); $('addr').setAttribute('aria-invalid', 'true'); state.statusKey = 'err_invalid';
      if (IS_ADDR_PAGE) showInvalid();
      return;
    }
    $('addr').removeAttribute('aria-invalid');
    $('addr').value = norm;
    if ($('addr-title')) $('addr-title').textContent = norm;
    if ($('addr-invalid')) $('addr-invalid').hidden = true;
    if ($('watchlist') && IS_ADDR_PAGE) $('watchlist').hidden = false;
    if ($('wallet-tx') && state.wallet !== norm) $('wallet-tx').hidden = false;
    state.wallet = norm;
    var seq = ++state.lookupSeq;
    setStatus(t('reading')); state.statusKey = 'reading';
    $('pf-result').hidden = false;
    if ($('pf-empty')) $('pf-empty').hidden = true;
    if (pushUrl !== false) {
      try {
        var u = new URL(location.href);
        u.searchParams.set('addr', norm);
        history.replaceState(null, '', u.pathname + u.search + u.hash);
      } catch (e) {}
    }
    var T = L.TOKENS;
    var reads = {
      bem: tokenBalance('bsc', T.BEM.address, norm),
      bnb: nativeBalance('bsc', norm),
      okb: nativeBalance('xlayer', norm),
      tape: tokenBalance('xlayer', T.TAPE.address, norm),
      nft: tokenBalance('xlayer', T.NFT.address, norm)
    };
    var keys = Object.keys(reads);
    Promise.all(keys.map(function (k) {
      return reads[k].then(function (v) { return [k, v]; }, function () { return [k, null]; });
    })).then(function (pairs) {
      if (seq !== state.lookupSeq) return;
      var b = {};
      pairs.forEach(function (p) { b[p[0]] = p[1]; });
      state.balances = b;
      var failed = keys.some(function (k) { return b[k] === null; });
      setStatus(failed ? t('retry_hint') : '', failed ? 'warn' : '');
      state.statusKey = failed ? 'retry_hint' : '';
      renderPortfolio();
      renderWatchButton();
      document.documentElement.setAttribute('data-lookup-done', '1');
    });
  }

  var ALLOC = [
    { key: 'bem', label: '$BEM' }, { key: 'tape', label: '$TAPE' }, { key: 'bnb', label: 'BNB' },
    { key: 'okb', label: 'OKB' }, { key: 'nft', label: 'TapeCode-Test1' }
  ];
  function fmtPct(x) {
    if (!x) return '0%';
    if (x < 0.1) return '<0.1%';
    return (x >= 99.95 ? '100' : x.toFixed(x < 10 ? 1 : 1)) + '%';
  }
  function svgUse(id) {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    var u = document.createElementNS(ns, 'use');
    u.setAttribute('href', '#' + id);
    svg.appendChild(u);
    return svg;
  }
  var TOKEN_LOGO = { bem: 'assets/bem.jpg', tape: 'assets/tape.jpg', bnb: 'assets/bnb.png', okb: 'assets/okb.png', nft: 'assets/ryan-pfp.jpg' };
  function tokenIcon(key) {
    var el = document.createElement('span');
    el.className = 'tok tok-' + key + (TOKEN_LOGO[key] ? ' tok-img' : '');
    el.setAttribute('aria-hidden', 'true');
    if (TOKEN_LOGO[key]) {
      var im = document.createElement('img');
      im.src = TOKEN_LOGO[key]; im.alt = ''; im.width = 30; im.height = 30; im.decoding = 'async';
      el.appendChild(im);
      return el;
    }
    if (key === 'bem') el.textContent = 'B';
    else if (key === 'tape') el.textContent = 'T';
    else if (key === 'bnb') el.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M12 3.2 14.6 5.8 12 8.4 9.4 5.8zM5.8 9.4 8.4 12 5.8 14.6 3.2 12zM18.2 9.4 20.8 12 18.2 14.6 15.6 12zM12 15.6 14.6 18.2 12 20.8 9.4 18.2zM12 9.3 14.7 12 12 14.7 9.3 12z"/></svg>';
    else if (key === 'okb') el.innerHTML = '<i></i><i></i><i></i><i></i>';
    else el.appendChild(svgUse('i-image'));
    return el;
  }
  function renderAllocation(share, sum) {
    var bar = $('alloc-bar'), legend = $('alloc-legend');
    if (!bar || !legend) return;
    bar.innerHTML = ''; legend.innerHTML = '';
    bar.classList.toggle('empty', !(sum > 0));
    ALLOC.forEach(function (a) {
      var pct = share[a.key] || 0;
      if (sum > 0 && pct > 0) {
        var seg = document.createElement('span');
        seg.className = 'c-' + a.key;
        seg.style.width = pct + '%';
        seg.title = a.label + ' ' + fmtPct(pct);
        bar.appendChild(seg);
      }
      var li = document.createElement('li');
      li.className = 'c-' + a.key + (pct > 0 ? '' : ' zero');
      var i = document.createElement('i');
      var name = document.createElement('span');
      name.textContent = a.label;
      var b = document.createElement('b');
      b.textContent = sum > 0 ? fmtPct(pct) : '—';
      li.appendChild(i); li.appendChild(name); li.appendChild(b);
      legend.appendChild(li);
    });
  }

  function renderPortfolio() {
    if (!state.wallet || !state.balances) return;
    var b = state.balances, p = state.prices;
    var amt = function (raw, dec) { return raw === null ? null : L.toNumber(raw, dec); };
    var nftCount = b.nft === null ? null : Number(b.nft);
    var nv = L.nftValue(nftCount, p.floor, p.okb);
    var parts = [
      { key: 'bem', amount: amt(b.bem, 8), price: p.bem },
      { key: 'tape', amount: amt(b.tape, 8), price: p.tape },
      { key: 'bnb', amount: amt(b.bnb, 18), price: p.bnb },
      { key: 'okb', amount: amt(b.okb, 18), price: p.okb },
      { key: 'nft', amount: nftCount, price: p.floor !== null && p.okb !== null ? p.floor * p.okb : null }
    ];
    var tot = L.portfolioTotal(parts);
    var usd = {};
    tot.rows.forEach(function (r) { usd[r.key] = r.usd; });

    $('pf-addr').textContent = state.wallet;
    $('pf-addr').title = state.wallet;
    var share = {};
    var shareSum = 0;
    ['bem', 'tape', 'bnb', 'okb', 'nft'].forEach(function (k) { if (typeof usd[k] === 'number' && usd[k] > 0) shareSum += usd[k]; });
    ['bem', 'tape', 'bnb', 'okb', 'nft'].forEach(function (k) { share[k] = shareSum > 0 && typeof usd[k] === 'number' && usd[k] > 0 ? usd[k] / shareSum * 100 : 0; });
    renderAllocation(share, shareSum);
    var rows = [
      { key: 'bem', name: t('a_bem'), chain: t('chain_bsc'), bal: b.bem === null ? null : fmtAmount(b.bem, 8) + ' BEM', price: p.bem === null ? '—' : fmtUsd(p.bem, true) },
      { key: 'tape', name: t('a_tape'), chain: t('chain_xl'), bal: b.tape === null ? null : fmtAmount(b.tape, 8) + ' TAPE', price: p.tape === null ? '—' : fmtUsd(p.tape, true) },
      { key: 'bnb', name: t('a_bnb'), chain: t('chain_bsc'), bal: b.bnb === null ? null : fmtAmount(b.bnb, 18) + ' BNB', price: p.bnb === null ? '—' : fmtUsd(p.bnb) },
      { key: 'okb', name: t('a_okb'), chain: t('chain_xl'), bal: b.okb === null ? null : fmtAmount(b.okb, 18) + ' OKB', price: p.okb === null ? '—' : fmtUsd(p.okb) },
      { key: 'nft', name: t('a_nft'), chain: t('chain_xl'),
        bal: nftCount === null ? null : nftCount.toLocaleString('en-US') + ' ' + t('nft_unit'),
        price: p.floor === null ? '—' : fmtNum(p.floor, 4) + ' OKB ' + t('nft_floor_note'),
        extra: nv.okb !== null ? '≈ ' + fmtNum(nv.okb, 4) + ' OKB' : '' }
    ];
    var body = $('pf-rows');
    body.innerHTML = '';
    rows.forEach(function (r) {
      var tr = document.createElement('tr');
      tr.setAttribute('data-asset', r.key);
      var balTxt = r.bal === null ? t('lookup_failed') : r.bal;
      var valTxt = r.bal === null ? '—' : fmtUsd(usd[r.key]);
      var labels = ['col_asset', 'col_chain', 'col_balance', 'col_price', 'col_value'];
      [r.name, r.chain, balTxt, r.price, valTxt].forEach(function (txt, i) {
        var td = document.createElement('td');
        td.setAttribute('data-label', t(labels[i]));
        if (i === 0) {
          var cell = document.createElement('span');
          cell.className = 'asset-cell';
          cell.appendChild(tokenIcon(r.key));
          var meta = document.createElement('span');
          meta.className = 'asset-meta';
          var nm = document.createElement('span');
          nm.className = 'asset-name';
          nm.textContent = txt;
          meta.appendChild(nm);
          if (shareSum > 0) {
            var sh = document.createElement('span');
            sh.className = 'asset-share';
            sh.textContent = fmtPct(share[r.key]) + ' ' + t('of_portfolio');
            meta.appendChild(sh);
          }
          cell.appendChild(meta);
          td.appendChild(cell);
        } else if (i === 1) {
          var cp = document.createElement('span');
          cp.className = 'chain-pill ' + (r.key === 'bem' || r.key === 'bnb' ? 'bsc' : 'xl');
          var dot = document.createElement('i');
          cp.appendChild(dot);
          cp.appendChild(document.createTextNode(txt));
          td.appendChild(cp);
        } else {
          td.textContent = txt;
        }
        if (i === 2 && r.extra) {
          var s = document.createElement('span');
          s.className = 'sub';
          s.textContent = r.extra;
          td.appendChild(s);
        }
        if (i === 2 && r.bal === null) td.className = 'bad';
        if (i === 4) td.className = 'val' + (usd[r.key] === 0 ? ' zero' : '');
        tr.appendChild(td);
      });
      body.appendChild(tr);
    });
    $('pf-total').textContent = fmtUsd(tot.total);
    $('pf-partial').hidden = !tot.partial;
    $('pf-partial').textContent = t('total_partial');

    var a = state.wallet;
    $('lnk-bscscan').href = 'https://bscscan.com/address/' + a;
    $('lnk-oklink').href = 'https://www.oklink.com/x-layer/address/' + a;
    $('lnk-market').href = 'https://darkhouse.online/';
    $('lnk-tapeliquid').href = 'https://tapeliquid.net/';
    $('lnk-tape-token').href = 'https://www.oklink.com/x-layer/token/' + L.TOKENS.TAPE.address;
  }

  /* ---------- watchlist ---------- */
  function getWatch() {
    try { var v = JSON.parse(lsGet(LS.watch) || '[]'); return Array.isArray(v) ? v.filter(L.isAddress) : []; } catch (e) { return []; }
  }
  function setWatch(list) { lsSet(LS.watch, JSON.stringify(list)); }
  function renderWatchButton() {
    var btn = $('watch-toggle');
    if (!btn) return;
    if (!state.wallet) { btn.hidden = true; return; }
    btn.hidden = false;
    var saved = getWatch().indexOf(state.wallet) !== -1;
    btn.textContent = saved ? t('watch_saved') : t('watch_add');
    btn.setAttribute('aria-pressed', saved ? 'true' : 'false');
  }
  function renderWatchlist() {
    var list = getWatch();
    var ul = $('watch-list');
    ul.innerHTML = '';
    $('watch-empty').hidden = list.length > 0;
    list.forEach(function (a) {
      var li = document.createElement('li');
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'chip addr'; b.textContent = L.shortAddr(a); b.title = a;
      b.addEventListener('click', function () { location.href = pageUrl(a); });
      var rm = document.createElement('button');
      rm.type = 'button'; rm.className = 'chip rm'; rm.textContent = '×';
      rm.setAttribute('aria-label', t('watch_remove') + ' ' + a);
      rm.addEventListener('click', function () {
        setWatch(getWatch().filter(function (x) { return x !== a; }));
        renderWatchlist(); renderWatchButton();
      });
      li.appendChild(b); li.appendChild(rm);
      ul.appendChild(li);
    });
  }

  /* ---------- gas estimator ---------- */
  function currentBytes() {
    if (!$('size') || !$('unit')) return null;
    var v = $('size').value;
    var unit = $('unit').value;
    return L.parseSize(v, unit);
  }
  /* Log slider: 0..1000 -> 1 KB .. 10 MB */
  var SL_MIN = 1024, SL_MAX = 10 * 1024 * 1024;
  function sliderToKb(v) { return SL_MIN * Math.pow(SL_MAX / SL_MIN, v / 1000) / 1024; }
  function syncSlider(bytes) {
    var sl = $('size-range');
    if (!sl) return;
    var p = 0;
    if (bytes !== null && bytes > 0) p = Math.log(Math.max(SL_MIN, Math.min(SL_MAX, bytes)) / SL_MIN) / Math.log(SL_MAX / SL_MIN) * 1000;
    if (document.activeElement !== sl || bytes === null) sl.value = String(Math.round(p));
    else if (!sl.matches(':active')) sl.value = String(Math.round(p));
    sl.style.setProperty('--p', (parseFloat(sl.value) / 10) + '%');
    var cur = currentBytes();
    document.querySelectorAll('[data-preset]').forEach(function (b) {
      var kb = parseInt(b.getAttribute('data-preset'), 10);
      b.classList.toggle('on', cur !== null && Math.abs(cur - kb * 1024) < 1);
    });
  }
  function renderGas() {
    if (!$('size')) return;
    var bytes = currentBytes();
    syncSlider(bytes);
    var err = $('size-err');
    if (bytes === null) {
      err.hidden = false; err.textContent = t('err_size');
      ['g-bytes', 'g-chunks', 'g-calldata', 'g-overhead', 'g-total', 'g-okb', 'g-usd', 'g-storage'].forEach(function (id) { $(id).textContent = '—'; });
      return;
    }
    err.hidden = true;
    var e = L.estimatePushGas(bytes, state.gasPriceWei, state.prices.okb);
    $('g-bytes').textContent = bytes.toLocaleString('en-US');
    $('g-chunks').textContent = e.chunks.toLocaleString('en-US');
    $('g-calldata').textContent = e.calldataGas.toLocaleString('en-US');
    $('g-overhead').textContent = e.overheadGas.toLocaleString('en-US');
    $('g-total').textContent = e.totalGas.toLocaleString('en-US');
    $('g-gasprice').textContent = state.gasPriceWei === null ? t('unavailable') : fmtNum(Number(state.gasPriceWei) / 1e9, 4) + ' gwei';
    $('g-okb').textContent = e.costOkb === null ? t('unavailable') : fmtNum(e.costOkb, 8) + ' OKB';
    $('g-usd').textContent = e.costUsd === null ? t('unavailable') : fmtUsd(e.costUsd, true);
    var sg = L.estimateStorageGas(bytes);
    if (state.gasPriceWei !== null) {
      var okb = L.toNumber(BigInt(sg) * state.gasPriceWei, 18);
      var usd = state.prices.okb !== null ? ' (' + fmtUsd(okb * state.prices.okb, true) + ')' : '';
      $('g-storage').textContent = sg.toLocaleString('en-US') + ' gas · ≈ ' + fmtNum(okb, 8) + ' OKB' + usd;
    } else {
      $('g-storage').textContent = sg.toLocaleString('en-US') + ' gas';
    }
  }

  /* ---------- language & theme ---------- */
  function applyLang(lang) {
    state.lang = lang === 'zh' ? 'zh' : 'en';
    lsSet(LS.lang, state.lang);
    document.documentElement.lang = state.lang === 'zh' ? 'zh-CN' : 'en';
    document.title = IS_ADDR_PAGE ? t('addr_title_doc') : t('title');
    document.querySelectorAll('[data-i18n]').forEach(function (el) { el.textContent = t(el.getAttribute('data-i18n')); });
    document.querySelectorAll('[data-i18n-ph]').forEach(function (el) { el.setAttribute('placeholder', t(el.getAttribute('data-i18n-ph'))); });
    document.querySelectorAll('[data-loading]').forEach(function (el) { el.textContent = t('loading'); });
    document.querySelectorAll('[data-i18n-aria]').forEach(function (el) { el.setAttribute('aria-label', t(el.getAttribute('data-i18n-aria'))); });
    document.querySelectorAll('[data-i18n-title]').forEach(function (el) { el.setAttribute('title', t(el.getAttribute('data-i18n-title'))); });
    ($('lang-toggle').querySelector('.lbl') || $('lang-toggle')).textContent = state.lang === 'zh' ? 'EN' : '中文';
    $('lang-toggle').setAttribute('aria-label', t('lang_label'));
    // re-render dynamic text
    ['eco-bem', 'eco-tape', 'eco-okb', 'eco-floor', 'eco-gas', 'eco-block'].forEach(function (id) {
      if ($(id) && $(id).classList.contains('muted')) { $(id).textContent = t('unavailable'); setTick(id, '—'); }
    });
    [['eco-bem', 'bemChg'], ['eco-tape', 'tapeChg'], ['eco-okb', 'okbChg']].forEach(function (pair) {
      var c = state.prices[pair[1]];
      var el = $(pair[0] + '-chg');
      if (el && el.textContent) el.textContent = c === null ? '' : t('change24') + ' ' + fmtChg(c);
    });
    if ($('eco-updated') && $('eco-updated').textContent) {
      var time = $('eco-updated').textContent.split(' ').pop();
      $('eco-updated').textContent = t('updated') + ' ' + time;
    }
    var st = $('pf-status');
    if (st && state.statusKey) st.textContent = t(state.statusKey);
    renderPortfolio();
    renderWatchButton();
    renderWatchlist();
    renderGas();
    if (window.TWActivity) window.TWActivity.setLang(state.lang);
    notifyWalletTx('lang');
  }

  function applyTheme(pref) {
    if (['auto', 'dark', 'light', 'black'].indexOf(pref) === -1) pref = 'auto';
    lsSet(LS.theme, pref);
    var resolved = pref;
    if (pref === 'auto') resolved = window.matchMedia && matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', resolved);
    document.documentElement.setAttribute('data-theme-pref', pref);
    $('theme').value = pref;
  }

  /* ---------- init ---------- */
  function init() {
    var savedLang = lsGet(LS.lang);
    var urlLang = null;
    try { urlLang = new URL(location.href).searchParams.get('lang'); } catch (e) {}
    state.lang = (urlLang === 'zh' || urlLang === 'en') ? urlLang : (savedLang === 'zh' ? 'zh' : 'en');

    $('theme').addEventListener('change', function () { applyTheme(this.value); });
    applyTheme(document.documentElement.getAttribute('data-theme-pref') || 'auto');
    if (window.matchMedia) {
      var mq = matchMedia('(prefers-color-scheme: light)');
      var onMq = function () { if (document.documentElement.getAttribute('data-theme-pref') === 'auto') applyTheme('auto'); };
      if (mq.addEventListener) mq.addEventListener('change', onMq); else if (mq.addListener) mq.addListener(onMq);
    }
    $('lang-toggle').addEventListener('click', function () { applyLang(state.lang === 'zh' ? 'en' : 'zh'); });

    $('lookup-form').addEventListener('submit', function (e) {
      e.preventDefault();
      if (IS_ADDR_PAGE) {
        var n = L.normalizeAddress($('addr').value);
        if (!n) { setStatus(t('err_invalid'), 'error'); state.statusKey = 'err_invalid'; $('addr').setAttribute('aria-invalid', 'true'); showInvalid(); return; }
        if (n === state.wallet) { lookup(n); return; }
        location.href = pageUrl(n);
      } else goToAddress($('addr').value);
    });
    document.querySelectorAll('[data-sample]').forEach(function (b) {
      b.addEventListener('click', function () { location.href = pageUrl(SAMPLES[b.getAttribute('data-sample')]); });
    });
    if ($('watch-toggle')) $('watch-toggle').addEventListener('click', function () {
      if (!state.wallet) return;
      var list = getWatch();
      var i = list.indexOf(state.wallet);
      if (i === -1) list.push(state.wallet); else list.splice(i, 1);
      setWatch(list); renderWatchlist(); renderWatchButton();
    });
    if ($('share')) $('share').addEventListener('click', function () {
      var url = location.href;
      var lbl = $('share').querySelector('.lbl') || $('share');
      var done = function () { lbl.textContent = t('copied'); setTimeout(function () { lbl.textContent = t('share'); }, 1500); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(done, function () {});
    });
    if ($('copy-addr')) $('copy-addr').addEventListener('click', function () {
      if (!state.wallet) return;
      var btn = $('copy-addr');
      var done = function () { btn.classList.add('done'); setTimeout(function () { btn.classList.remove('done'); }, 1200); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(state.wallet).then(done, function () {});
    });
    if ($('size-range')) $('size-range').addEventListener('input', function () {
      var kb = sliderToKb(parseFloat(this.value));
      kb = kb < 10 ? Math.round(kb * 10) / 10 : Math.round(kb);
      if (kb >= 1024) { $('size').value = String(Math.round(kb / 1024 * 1000) / 1000); $('unit').value = 'MB'; }
      else { $('size').value = String(kb); $('unit').value = 'KB'; }
      renderGas();
    });
    if ($('refresh')) $('refresh').addEventListener('click', function () {
      loadEcosystem();
      if (state.wallet) lookup(state.wallet, false);
    });

    if ($('size')) $('size').addEventListener('input', renderGas);
    if ($('unit')) $('unit').addEventListener('change', renderGas);
    document.querySelectorAll('[data-preset]').forEach(function (b) {
      b.addEventListener('click', function () {
        var kb = parseInt(b.getAttribute('data-preset'), 10);
        if (kb >= 1024) { $('size').value = String(kb / 1024); $('unit').value = 'MB'; }
        else { $('size').value = String(kb); $('unit').value = 'KB'; }
        renderGas();
      });
    });

    applyLang(state.lang);
    renderGas();

    var q = null;
    try { q = new URL(location.href).searchParams.get('addr'); } catch (e) {}
    if (IS_ADDR_PAGE) {
      if (q && L.normalizeAddress(q)) lookup(q, false);
      else { showInvalid(); if (q) { $('addr').value = q; setStatus(t('err_invalid'), 'error'); state.statusKey = 'err_invalid'; } }
    } else if (q) {
      // old share links: send to the dedicated Address page
      location.replace('address.html?addr=' + encodeURIComponent(q.trim()));
    }

    loadPriceCache();
    loadEcosystem();
    setInterval(loadEcosystem, 60000);
  }

  window.TWApp = {
    lookup: function (a) { lookup(a); },
    open: function (a) { var u = pageUrl(a); if (u) location.href = u; },
    wallet: function () { return state.wallet; },
    lang: function () { return state.lang; },
    prices: function () { return state.prices; }
  };
  window.TWMarket = {
    geckoJson: geckoJson,
    pools: function (key) { return (market[key] && market[key].pools ? market[key].pools : []).slice(); },
    prices: function () { return { bem: state.prices.bem, tape: state.prices.tape, okb: state.prices.okb, floor: state.prices.floor }; },
    settled: function () { return market.settled; },
    /* Resolves once the first price load finished (live or cached fallbacks applied). */
    whenSettled: function () {
      if (market.settled) return Promise.resolve();
      return new Promise(function (res) { marketWaiters.push(res); });
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();

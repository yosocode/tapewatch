/* TapeWatch app — read-only on-chain reads from public RPCs and price APIs. */
(function () {
  'use strict';
  var L = window.TWLogic;
  var I18N = window.TW_I18N;
  var $ = function (id) { return document.getElementById(id); };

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
  function setEco(id, value, chg) {
    var el = $(id);
    el.textContent = value;
    el.removeAttribute('data-loading');
    el.classList.remove('muted');
    if (chg !== undefined) {
      var c = $(id + '-chg');
      c.textContent = chg === null || chg === undefined ? '' : t('change24') + ' ' + fmtChg(chg);
      c.className = 'chg ' + (chg > 0 ? 'up' : chg < 0 ? 'down' : '');
    }
  }
  /* Keep the last good value when a public API is briefly unavailable (e.g. rate limit). */
  var CACHE_KEY = 'tapewatch-last-prices';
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
    var el = $(id);
    el.textContent = t('unavailable');
    el.removeAttribute('data-loading');
    el.classList.add('muted');
    var c = $(id + '-chg'); if (c) c.textContent = '';
  }

  function loadEcosystem() {
    var jobs = [];
    jobs.push(geckoToken('bsc', L.TOKENS.BEM.address).then(function (r) {
      state.prices.bem = r.price; state.prices.bemChg = r.chg;
      if (r.price === null) setEcoFail('eco-bem'); else setEco('eco-bem', fmtUsd(r.price, true), r.chg);
    }).catch(function () { if (state.prices.bem === null) setEcoFail('eco-bem'); else setEco('eco-bem', fmtUsd(state.prices.bem, true), state.prices.bemChg); }));

    jobs.push(geckoToken('x-layer', L.TOKENS.TAPE.address).then(function (r) {
      state.prices.tape = r.price; state.prices.tapeChg = r.chg;
      if (r.price === null) setEcoFail('eco-tape'); else setEco('eco-tape', fmtUsd(r.price, true), r.chg);
    }).catch(function () { if (state.prices.tape === null) setEcoFail('eco-tape'); else setEco('eco-tape', fmtUsd(state.prices.tape, true), state.prices.tapeChg); }));

    jobs.push(Promise.all([okbPrice().catch(function () { return null; }), okbChange()]).then(function (r) {
      if (Number.isFinite(r[0])) state.prices.okb = r[0];
      if (r[1] !== null) state.prices.okbChg = r[1];
      if (state.prices.okb === null) setEcoFail('eco-okb'); else setEco('eco-okb', fmtUsd(state.prices.okb), r[1]);
    }));

    jobs.push(floorPrice().then(function (f) {
      if (f !== null) state.prices.floor = f;
      if (state.prices.floor === null) setEcoFail('eco-floor'); else setEco('eco-floor', fmtNum(state.prices.floor, 4) + ' OKB');
    }));

    jobs.push(bnbPrice().then(function (p) { if (typeof p === 'number' && Number.isFinite(p)) state.prices.bnb = p; }));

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
      $('eco-updated').textContent = t('updated') + ' ' + now.toLocaleTimeString(state.lang === 'zh' ? 'zh-CN' : 'en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      savePriceCache();
      renderPortfolio();
      renderGas();
      document.documentElement.setAttribute('data-eco-loaded', '1');
    });
  }

  /* ---------- portfolio ---------- */
  function setStatus(msg, kind) {
    var s = $('pf-status');
    s.textContent = msg || '';
    s.className = 'status' + (kind ? ' ' + kind : '');
  }

  function lookup(addr, pushUrl) {
    var norm = L.normalizeAddress(addr);
    if (!norm) { setStatus(t('err_invalid'), 'error'); $('addr').setAttribute('aria-invalid', 'true'); return; }
    $('addr').removeAttribute('aria-invalid');
    $('addr').value = addr.trim();
    state.wallet = norm;
    var seq = ++state.lookupSeq;
    setStatus(t('reading'));
    $('pf-result').hidden = false;
    $('pf-empty').hidden = true;
    if (pushUrl !== false) {
      try {
        var u = new URL(location.href);
        u.searchParams.set('addr', addr.trim());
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
      renderPortfolio();
      renderWatchButton();
      document.documentElement.setAttribute('data-lookup-done', '1');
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
        td.textContent = txt;
        td.setAttribute('data-label', t(labels[i]));
        if (i === 2 && r.extra) {
          var s = document.createElement('span');
          s.className = 'sub';
          s.textContent = r.extra;
          td.appendChild(s);
        }
        if (i === 2 && r.bal === null) td.className = 'bad';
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
      b.addEventListener('click', function () { lookup(a); });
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
    var v = $('size').value;
    var unit = $('unit').value;
    return L.parseSize(v, unit);
  }
  function renderGas() {
    var bytes = currentBytes();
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
    document.title = t('title');
    document.querySelectorAll('[data-i18n]').forEach(function (el) { el.textContent = t(el.getAttribute('data-i18n')); });
    document.querySelectorAll('[data-i18n-ph]').forEach(function (el) { el.setAttribute('placeholder', t(el.getAttribute('data-i18n-ph'))); });
    document.querySelectorAll('[data-loading]').forEach(function (el) { el.textContent = t('loading'); });
    document.querySelectorAll('[data-i18n-aria]').forEach(function (el) { el.setAttribute('aria-label', t(el.getAttribute('data-i18n-aria'))); });
    $('lang-toggle').textContent = state.lang === 'zh' ? 'EN' : '中文';
    $('lang-toggle').setAttribute('aria-label', t('lang_label'));
    // re-render dynamic text
    ['eco-bem', 'eco-tape', 'eco-okb', 'eco-floor', 'eco-gas', 'eco-block'].forEach(function (id) {
      if ($(id).classList.contains('muted')) $(id).textContent = t('unavailable');
    });
    [['eco-bem', 'bemChg'], ['eco-tape', 'tapeChg'], ['eco-okb', 'okbChg']].forEach(function (pair) {
      var c = state.prices[pair[1]];
      var el = $(pair[0] + '-chg');
      if (el.textContent) el.textContent = c === null ? '' : t('change24') + ' ' + fmtChg(c);
    });
    if ($('eco-updated').textContent) {
      var time = $('eco-updated').textContent.split(' ').pop();
      $('eco-updated').textContent = t('updated') + ' ' + time;
    }
    var st = $('pf-status');
    if (st.classList.contains('error')) st.textContent = t('err_invalid');
    else if (st.classList.contains('warn')) st.textContent = t('retry_hint');
    else if (st.textContent) st.textContent = '';
    renderPortfolio();
    renderWatchButton();
    renderWatchlist();
    renderGas();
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

    $('lookup-form').addEventListener('submit', function (e) { e.preventDefault(); lookup($('addr').value); });
    document.querySelectorAll('[data-sample]').forEach(function (b) {
      b.addEventListener('click', function () { lookup(SAMPLES[b.getAttribute('data-sample')]); });
    });
    $('watch-toggle').addEventListener('click', function () {
      if (!state.wallet) return;
      var list = getWatch();
      var i = list.indexOf(state.wallet);
      if (i === -1) list.push(state.wallet); else list.splice(i, 1);
      setWatch(list); renderWatchlist(); renderWatchButton();
    });
    $('share').addEventListener('click', function () {
      var url = location.href;
      var done = function () { $('share').textContent = t('copied'); setTimeout(function () { $('share').textContent = t('share'); }, 1500); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(done, function () {});
    });
    $('refresh').addEventListener('click', function () {
      loadEcosystem();
      if (state.wallet) lookup(state.wallet, false);
    });

    $('size').addEventListener('input', renderGas);
    $('unit').addEventListener('change', renderGas);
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
    if (q) lookup(q, false);

    loadPriceCache();
    loadEcosystem();
    setInterval(loadEcosystem, 60000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();

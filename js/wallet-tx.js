/* TapeWatch Address page — Wallet Transactions for one wallet (BscScan address-page style).
   Sources (public, CORS-enabled, no API key):
   - $BEM Transfer logs on BSC via bsc-rpc.publicnode.com (up to 10,000 blocks per query, recent non-archive window ~9,900 blocks ≈ 75 min)
   - $TAPE (ERC-20) and TapeCode-Test1 (ERC-721) Transfer logs on X Layer (max 100 blocks per eth_getLogs, scanned backwards in batches)
   Each token is queried twice with indexed topics: topic1 = wallet (sent) and topic2 = wallet (received). */
(function () {
  'use strict';
  var L = window.TWLogic;
  var I18N = window.TW_I18N;
  var $ = function (id) { return document.getElementById(id); };
  if (!$('wallet-tx')) return;

  var T = L.TOKENS;
  var TRANSFER = L.TRANSFER_TOPIC;
  var BSC_LOG_RPCS = ['https://bsc-rpc.publicnode.com', 'https://bsc-rpc.publicnode.com', 'https://bsc-rpc.publicnode.com'];
  var XL_RPCS = ['https://xlayerrpc.okx.com', 'https://rpc.xlayer.tech'];
  var BSC_SPAN = 9900;          // stay inside the public non-archive window
  var XL_WINDOW = 100;
  var XL_BATCH = 2;           // 2 windows x 4 topic queries = 8 calls per batch (X Layer caps batches at ~10)
  var XL_WINDOWS = 10;          // 5 batches x 2 windows x 100 blocks ≈ 17 min on X Layer (~1 block/s), loads in seconds
  var ROWS = 50;

  var S = { wallet: null, lang: 'en', rows: [], filter: 'all', loading: false, done: false, error: false, seq: 0,
    window: { bem: null, xl: null }, prices: {} };

  function t(k) { var d = I18N[S.lang] || I18N.en; return d[k] !== undefined ? d[k] : (I18N.en[k] !== undefined ? I18N.en[k] : k); }
  function fetchJson(url, opts, timeout) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, timeout || 8000);
    opts = opts || {};
    if (ctrl) opts.signal = ctrl.signal;
    return fetch(url, opts).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).finally(function () { clearTimeout(timer); });
  }
  function post(url, body) {
    return fetchJson(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, 8000);
  }
  function hex(n) { return '0x' + n.toString(16); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function bscLogs(filter) {
    var i = 0;
    function attempt() {
      if (i >= BSC_LOG_RPCS.length) return Promise.reject(new Error('bsc logs failed'));
      return post(BSC_LOG_RPCS[i++], { jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [filter] }).then(function (j) {
        if (!j || !Array.isArray(j.result)) throw new Error('bsc logs error');
        return j.result;
      }).catch(function () { return sleep(500).then(attempt); });
    }
    return attempt();
  }
  function xlBlock() {
    var i = 0;
    function attempt() {
      if (i >= XL_RPCS.length) return Promise.reject(new Error('xlayer failed'));
      return post(XL_RPCS[i++], { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }).then(function (j) {
        if (!j || !j.result) throw new Error('xlayer error');
        return parseInt(j.result, 16);
      }).catch(attempt);
    }
    return attempt();
  }
  /* Batch with retry of failed items (rate limit) one by one. Returns array aligned with calls; failures stay null. */
  function xlBatch(calls) {
    if (!calls.length) return Promise.resolve([]);
    var body = calls.map(function (c, k) { return { jsonrpc: '2.0', id: k, method: 'eth_getLogs', params: [c] }; });
    var i = 0;
    function attempt() {
      if (i >= XL_RPCS.length) return Promise.resolve(null);
      return post(XL_RPCS[i++], body).then(function (res) {
        if (!Array.isArray(res)) throw new Error('batch unsupported');
        var out = calls.map(function () { return null; });
        res.forEach(function (r) { if (r && typeof r.id === 'number' && !r.error && Array.isArray(r.result)) out[r.id] = r.result; });
        return out;
      }).catch(attempt);
    }
    return attempt().then(function (out) {
      if (!out) out = calls.map(function () { return null; });
      var missing = [];
      out.forEach(function (r, k) { if (r === null) missing.push(k); });
      if (!missing.length) return out;
      return sleep(400).then(function () {
        return missing.reduce(function (p, k) {
          return p.then(function () {
            return post(XL_RPCS[0], { jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [calls[k]] }).then(function (j) {
              if (j && Array.isArray(j.result)) out[k] = j.result;
            }, function () {}).then(function () { return sleep(150); });
          });
        }, Promise.resolve()).then(function () { return out; });
      });
    });
  }

  function rowsFrom(logs, key, dec) {
    var out = [];
    (logs || []).forEach(function (l) { var r = L.walletTransferRow(l, key, dec, S.wallet); if (r) out.push(r); });
    return out;
  }
  function addRows(rows) {
    var seen = {};
    S.rows.forEach(function (r) { seen[r.id] = 1; });
    rows.forEach(function (r) { if (!seen[r.id]) { seen[r.id] = 1; S.rows.push(r); } });
    S.rows = L.sortWalletTx(S.rows);
  }

  function loadBem(seq) {
    return post(BSC_LOG_RPCS[0], { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }).then(function (j) {
      var latest = parseInt(j.result, 16);
      var from = Math.max(0, latest - BSC_SPAN);
      var wt = L.addressTopic(S.wallet);
      var base = { address: T.BEM.address, fromBlock: hex(from), toBlock: hex(latest) };
      return Promise.all([
        bscLogs({ address: base.address, fromBlock: base.fromBlock, toBlock: base.toBlock, topics: [TRANSFER, wt] }).catch(function () { return null; }),
        bscLogs({ address: base.address, fromBlock: base.fromBlock, toBlock: base.toBlock, topics: [TRANSFER, null, wt] }).catch(function () { return null; })
      ]).then(function (r) {
        if (seq !== S.seq) return;
        if (r[0] === null && r[1] === null) { S.errBem = true; return; }
        S.errBem = false;
        S.window.bem = { blocks: latest - from, from: from, to: latest };
        addRows(rowsFrom(r[0], 'bem', 8).concat(rowsFrom(r[1], 'bem', 8)));
        render();
      });
    }).catch(function () { if (seq === S.seq) S.errBem = true; });
  }

  function loadXLayer(seq) {
    return xlBlock().then(function (latest) {
      var wt = L.addressTopic(S.wallet);
      var hi = latest, windows = 0, failed = 0, got = 0;
      var batches = [], oldest = latest;
      // Build at most XL_WINDOWS / XL_BATCH batches (5) and run them in parallel so the scan finishes in seconds.
      while (windows < XL_WINDOWS && hi >= 1) {
        var calls = [];
        for (var i = 0; i < XL_BATCH && windows < XL_WINDOWS && hi >= 1; i++, windows++) {
          var lo = Math.max(0, hi - XL_WINDOW + 1);
          [[T.TAPE.address, [TRANSFER, wt]], [T.TAPE.address, [TRANSFER, null, wt]], [T.NFT.address, [TRANSFER, wt]], [T.NFT.address, [TRANSFER, null, wt]]].forEach(function (q) {
            calls.push({ address: q[0], fromBlock: hex(lo), toBlock: hex(hi), topics: q[1] });
          });
          hi = lo - 1;
          oldest = lo;
        }
        batches.push(calls);
      }
      S.window.xl = { blocks: latest - oldest, from: oldest, to: latest };
      // Sequential batches: parallel bursts of 8-call batches get HTTP 429 from the public X Layer RPCs.
      return batches.reduce(function (chain, calls) {
        return chain.then(function () { return seq !== S.seq ? null : xlBatch(calls); }).then(function (res) {
          if (!res) return;
          if (seq !== S.seq) return;
          var rows = [];
          res.forEach(function (r, k) {
            if (!Array.isArray(r)) { failed++; return; }
            got++;
            var kind = k % 4;
            rows = rows.concat(rowsFrom(r, kind < 2 ? 'tape' : 'nft', kind < 2 ? 8 : 0));
          });
          addRows(rows);
          render();
        });
      }, Promise.resolve()).then(function () { if (seq === S.seq) S.errXl = got === 0 && failed > 0; });
    }).catch(function () { if (seq === S.seq) S.errXl = true; });
  }

  function load() {
    if (!S.wallet) return Promise.resolve();
    var seq = ++S.seq;
    S.rows = []; S.loading = true; S.done = false; S.error = false; S.errBem = false; S.errXl = false;
    S.window = { bem: null, xl: null };
    setBusy(true);
    render();
    return Promise.all([loadBem(seq), loadXLayer(seq)]).then(function () {
      if (seq !== S.seq) return;
      S.loading = false; S.done = true;
      S.error = !!(S.errBem && S.errXl);
      setBusy(false);
      render();
      document.documentElement.setAttribute('data-wtx-loaded', '1');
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
      a.appendChild(el('span', 'tbadge tb-' + r.token, r.token === 'bem' ? '$BEM' : r.token === 'tape' ? '$TAPE' : ('NFT #' + (r.tokenId !== null ? r.tokenId : '?'))));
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
      if (S.window.bem) parts.push('$BEM: ' + t('wtx_last') + ' ' + S.window.bem.blocks.toLocaleString('en-US') + ' ' + t('wtx_blocks') + ' (~' + Math.round(S.window.bem.blocks * 0.45 / 60) + ' ' + t('wtx_min') + ')');
      if (S.window.xl) parts.push('$TAPE / NFT: ' + t('wtx_last') + ' ' + S.window.xl.blocks.toLocaleString('en-US') + ' ' + t('wtx_blocks') + ' (~' + Math.max(1, Math.round(S.window.xl.blocks / 60)) + ' ' + t('wtx_min') + ')');
      var txt = parts.length ? t('wtx_window') + ' ' + parts.join(' · ') + '.' : '';
      if (S.loading && S.rows.length) txt = t('wtx_scanning') + ' ' + txt;
      if (rows.length > ROWS) txt = t('wtx_showing').replace('{n}', String(ROWS)).replace('{m}', String(rows.length)) + ' ' + txt;
      if (S.errBem && !S.loading) txt += ' ' + t('wtx_bem_failed');
      if (S.errXl && !S.loading) txt += ' ' + t('wtx_xl_failed');
      w.textContent = txt;
    }
    if (S.wallet) {
      $('wtx-bsc').href = 'https://bscscan.com/tokentxns?a=' + S.wallet;
      $('wtx-oklink').href = 'https://www.oklink.com/x-layer/address/' + S.wallet;
    }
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
    $('wtx-refresh').addEventListener('click', function () { load(); });
    if (!S.wallet) { $('wallet-tx').hidden = true; return; }
    render();
    load();
    setInterval(function () { if (S.rows.length) render(); }, 30000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();

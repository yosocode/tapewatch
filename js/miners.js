/* TapeWatch $BEM Miners (home page) — live $BEM mining rewards (Transfer from 0x0) per miner.
   Loads both the browser's direct 9,000-block eth_getLogs to publicnode and the edge API /api/miners, and shows whichever covers more blocks. */
(function () {
  'use strict';
  var root = document.getElementById('miners');
  if (!root) return;
  var L = window.TWLogic;
  var $ = function (id) { return document.getElementById(id); };
  var API = 'https://tapewatch.darkhouse.online/api/miners';
  var RPCS = ['https://bsc-rpc.publicnode.com', 'https://bsc.publicnode.com', 'https://bsc.leorpc.com/?api_key=FREE', 'https://bsc-mainnet.public.blastapi.io'];
  var BEM = '0x5ce033b2bfca3af30b3e8c8457deaf776a8b695a';
  var TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  var ZERO_TOPIC = '0x' + new Array(65).join('0');
  var FALLBACK_BLOCKS = 9000;
  var SHOW = 30;
  var SEC_PER_BLOCK = 0.45;

  var S = { data: null, sort: 'mined', loading: false, error: false, seq: 0 };

  function lang() { return document.documentElement.lang === 'zh-CN' ? 'zh' : 'en'; }
  function t(k) {
    var d = (window.TW_I18N && (window.TW_I18N[lang()] || window.TW_I18N.en)) || {};
    return d[k] !== undefined ? d[k] : ((window.TW_I18N && window.TW_I18N.en[k]) || k);
  }
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function fmtBem(x) {
    if (typeof x !== 'number' || !isFinite(x)) return '—';
    var d = x >= 1000 ? 2 : (x >= 1 ? 4 : 6);
    return x.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: d });
  }
  function fmtUsd(x) {
    if (typeof x !== 'number' || !isFinite(x)) return '';
    var d = x === 0 ? 2 : (Math.abs(x) < 0.01 ? 6 : (Math.abs(x) < 1 ? 4 : 2));
    return '$' + x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  function bemPrice() {
    try { var p = window.TWMarket && window.TWMarket.prices().bem; return typeof p === 'number' && isFinite(p) ? p : null; } catch (e) { return null; }
  }
  function relTime(ts) {
    if (typeof ts !== 'number' || !isFinite(ts)) return '—';
    var r = L.relativeTime(ts, Math.floor(Date.now() / 1000));
    if (!r) return '—';
    return t('t_' + r.unit).replace('{n}', r.n);
  }
  function fetchJson(url, opts, ms) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, ms) : null;
    var o = Object.assign({}, opts || {});
    if (ctrl) o.signal = ctrl.signal;
    return fetch(url, o).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (j) { if (timer) clearTimeout(timer); return j; }, function (e) { if (timer) clearTimeout(timer); throw e; });
  }
  function rpc(method, params, i) {
    i = i || 0;
    if (i >= RPCS.length) return Promise.reject(new Error('rpc failed'));
    return fetchJson(RPCS[i], { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: method, params: params }) }, 9000)
      .then(function (j) { if (!j || j.error || j.result === undefined) throw new Error('rpc error'); return j.result; }, function () { return rpc(method, params, i + 1); });
  }

  function loadApi() {
    var url = API + (location.hostname === 'tapewatch.darkhouse.online' ? '' : '');
    return fetchJson(url, { cache: 'no-cache' }, 12000).then(function (j) {
      if (!j || !j.ok || !Array.isArray(j.miners)) throw new Error('bad api');
      j.source = 'api';
      return j;
    });
  }
  /* Standalone fallback: latest ~9,000 BSC blocks of $BEM mint logs in one eth_getLogs call. */
  function loadRpc() {
    return rpc('eth_getBlockByNumber', ['latest', false]).then(function (b) {
      var head = parseInt(b.number, 16), headTime = parseInt(b.timestamp, 16);
      var from = Math.max(0, head - FALLBACK_BLOCKS + 1);
      return rpc('eth_getLogs', [{ address: BEM, fromBlock: '0x' + from.toString(16), toBlock: '0x' + head.toString(16), topics: [TRANSFER, ZERO_TOPIC] }]).then(function (logs) {
        var agg = L.aggregateMiners(logs, 8);
        var wb = head - from + 1;
        return {
          ok: true, source: 'rpc', windowBlocks: wb, windowHours: Math.round(wb * SEC_PER_BLOCK / 36) / 100,
          fromBlock: from, headBlock: head, headTime: headTime, secPerBlock: SEC_PER_BLOCK,
          totalMints: agg.totalMints, totalMinedBem: agg.totalMinedBem, uniqueMiners: agg.uniqueMiners,
          miners: agg.miners.map(function (m) { return Object.assign({}, m, { lastTime: L.estimateBlockTime(m.lastBlock, head, headTime, SEC_PER_BLOCK) }); })
        };
      });
    });
  }

  function addrHref(a) { return 'address.html?addr=' + a + (lang() === 'zh' ? '&lang=zh' : ''); }

  function renderSummary(d) {
    var p = bemPrice();
    $('mn-active').textContent = d ? Number(d.uniqueMiners || 0).toLocaleString('en-US') : '—';
    $('mn-total').textContent = d ? fmtBem(d.totalMinedBem) + ' $BEM' : '—';
    $('mn-total-usd').textContent = d && p !== null ? '≈ ' + fmtUsd(d.totalMinedBem * p) : '';
    $('mn-mints').textContent = d ? Number(d.totalMints || 0).toLocaleString('en-US') : '—';
    if (d) {
      var h = typeof d.windowHours === 'number' ? d.windowHours : null;
      $('mn-window').textContent = h === null ? '—' : t('mn_last_h').replace('{h}', h >= 1 ? (Math.round(h * 10) / 10) : Math.round(h * 60) + 'm');
      $('mn-window-sub').textContent = Number(d.windowBlocks || 0).toLocaleString('en-US') + ' ' + t('wtx_blocks');
    } else { $('mn-window').textContent = '—'; $('mn-window-sub').textContent = ''; }
  }

  function render() {
    var d = S.data;
    var list = $('mn-list');
    root.querySelectorAll('[data-msort]').forEach(function (b) {
      var on = b.getAttribute('data-msort') === S.sort;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    renderSummary(d);
    var note = $('mn-note');
    if (!d) {
      list.innerHTML = '<li class="mn-empty muted">' + esc(S.error ? t('mn_error') : t('mn_loading')) + '</li>';
      note.textContent = t('mn_note');
      return;
    }
    var miners = L.sortMiners(d.miners || [], S.sort).slice(0, SHOW);
    if (!miners.length) {
      list.innerHTML = '<li class="mn-empty muted">' + esc(t('mn_none')) + '</li>';
    } else {
      var p = bemPrice();
      list.innerHTML = miners.map(function (m, i) {
        var usd = p !== null ? fmtUsd(m.minedBem * p) : '';
        var tx = m.lastTx ? '<a class="mn-tx mono" href="https://bscscan.com/tx/' + esc(m.lastTx) + '" target="_blank" rel="noopener noreferrer" title="' + esc(m.lastTx) + '">' + esc(m.lastTx.slice(0, 8) + '…' + m.lastTx.slice(-4)) + ' <svg class="ic"><use href="#i-ext"/></svg></a>' : '';
        return '<li class="mn-row">' +
          '<span class="mn-rank"><span class="rank' + (i < 3 && S.sort === 'mined' ? ' top3' : '') + '">' + (i + 1) + '</span></span>' +
          '<span class="mn-addr"><a class="wlink" href="' + addrHref(m.address) + '" title="' + esc(m.address) + '" aria-label="' + esc(t('view_wallet') + ' ' + m.address) + '">' + esc(L.shortAddr(m.address)) + '</a>' +
            '<span class="mn-sub mn-mobile-only">' + Number(m.mints).toLocaleString('en-US') + ' ' + esc(t('mn_mints_lc')) + ' · ' + esc(relTime(m.lastTime)) + '</span></span>' +
          '<span class="mn-amt"><b>' + esc(fmtBem(m.minedBem)) + ' <span class="mn-sym">$BEM</span></b>' + (usd ? '<span class="mn-sub">' + esc(usd) + '</span>' : '') + '</span>' +
          '<span class="mn-mints">' + Number(m.mints).toLocaleString('en-US') + '</span>' +
          '<span class="mn-last"><span>' + esc(relTime(m.lastTime)) + '</span>' + tx + '</span>' +
          '</li>';
      }).join('');
    }
    note.textContent = t('mn_note') + (d.source === 'rpc' ? ' ' + t('mn_src_rpc') : '');
  }

  function load() {
    var seq = ++S.seq;
    S.loading = true; S.error = false;
    root.classList.add('mn-loading');
    if (!S.data) render();
    // Ask the browser's own publicnode read (9,000 blocks) and the edge API (4 x 500 blocks) together and keep
    // whichever covers more blocks; if one fails, the other is used.
    var rpcP = loadRpc().then(function (d) { return d; }, function () { return null; });
    var apiP = loadApi().then(function (d) { return d; }, function () { return null; });
    return Promise.all([rpcP, apiP]).then(function (res) {
      var best = null;
      res.forEach(function (d) {
        if (!d) return;
        if (!best || (d.windowBlocks || 0) > (best.windowBlocks || 0) || ((d.windowBlocks || 0) === (best.windowBlocks || 0) && (d.uniqueMiners || 0) > (best.uniqueMiners || 0))) best = d;
      });
      if (!best) throw new Error('miners unavailable');
      return best;
    }).then(function (d) {
      if (seq !== S.seq) return;
      S.data = d; S.loading = false;
      var u = $('mn-updated');
      if (u) u.textContent = new Date().toLocaleTimeString(lang() === 'zh' ? 'zh-CN' : 'en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }, function () {
      if (seq !== S.seq) return;
      S.loading = false; if (!S.data) S.error = true;
    }).then(function () {
      if (seq !== S.seq) return;
      root.classList.remove('mn-loading');
      render();
    });
  }

  root.querySelectorAll('[data-msort]').forEach(function (b) {
    b.addEventListener('click', function () { S.sort = b.getAttribute('data-msort') === 'recent' ? 'recent' : 'mined'; render(); });
  });
  if ($('mn-refresh')) $('mn-refresh').addEventListener('click', function () { load(); });
  if ($('lang-toggle')) $('lang-toggle').addEventListener('click', function () { setTimeout(render, 0); });
  if (window.TWMarket && window.TWMarket.whenSettled) window.TWMarket.whenSettled().then(function () { render(); });
  setInterval(function () { if (!document.hidden) load(); }, 60000);
  setInterval(function () { if (S.data && !document.hidden) render(); }, 15000); // keep relative times fresh

  window.TWMiners = { data: function () { return S.data; }, sort: function () { return S.sort; }, reload: load };
  load();
})();

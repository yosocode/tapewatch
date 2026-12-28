#!/usr/bin/env node
/* TapeWatch zero-dependency test suite. Run: node test/run.js */
'use strict';
const L = require('../js/logic.js');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok   ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); }
}
function eq(a, b, msg) {
  const A = typeof a === 'bigint' ? a.toString() + 'n' : JSON.stringify(a);
  const B = typeof b === 'bigint' ? b.toString() + 'n' : JSON.stringify(b);
  if (A !== B) throw new Error((msg ? msg + ': ' : '') + 'expected ' + B + ', got ' + A);
}
function near(a, b, eps, msg) {
  if (!(Math.abs(a - b) <= (eps || 1e-9))) throw new Error((msg ? msg + ': ' : '') + 'expected ~' + b + ', got ' + a);
}
function throws(fn) { let t = false; try { fn(); } catch (e) { t = true; } if (!t) throw new Error('expected throw'); }

console.log('Address validation');
test('accepts checksummed address', () => eq(L.isAddress('0x966B47386AD4F44e28606563AccA1690e1BfE30f'), true));
test('accepts lowercase and surrounding spaces', () => eq(L.isAddress('  0x5ce033b2bfca3af30b3e8c8457deaf776a8b695a '), true));
test('rejects missing 0x', () => eq(L.isAddress('966B47386AD4F44e28606563AccA1690e1BfE30f'), false));
test('rejects short address', () => eq(L.isAddress('0x1234'), false));
test('rejects non-hex characters', () => eq(L.isAddress('0xZZ6B47386AD4F44e28606563AccA1690e1BfE30f'), false));
test('rejects 41 hex chars', () => eq(L.isAddress('0x966B47386AD4F44e28606563AccA1690e1BfE30ff'), false));
test('rejects non-strings', () => { eq(L.isAddress(null), false); eq(L.isAddress(42), false); });
test('normalize lowercases', () => eq(L.normalizeAddress('0x966B47386AD4F44e28606563AccA1690e1BfE30f'), '0x966b47386ad4f44e28606563acca1690e1bfe30f'));
test('normalize invalid -> null', () => eq(L.normalizeAddress('nope'), null));
test('shortAddr', () => eq(L.shortAddr('0x966B47386AD4F44e28606563AccA1690e1BfE30f'), '0x966B…E30f'));

console.log('Token metadata');
test('$BEM is BSC, 8 decimals, official address', () => {
  eq(L.TOKENS.BEM.decimals, 8); eq(L.TOKENS.BEM.chainId, 56);
  eq(L.TOKENS.BEM.address.toLowerCase(), '0x5ce033b2bfca3af30b3e8c8457deaf776a8b695a');
});
test('$TAPE (TapeLiquid) is X Layer, 8 decimals, official address', () => {
  eq(L.TOKENS.TAPE.decimals, 8); eq(L.TOKENS.TAPE.chainId, 196);
  eq(L.TOKENS.TAPE.address.toLowerCase(), '0x8f2d517d3d62019cd8d7f08ae178be05bbb6ebe3');
});
test('OKB / BNB native 18 decimals', () => { eq(L.TOKENS.OKB.decimals, 18); eq(L.TOKENS.BNB.decimals, 18); });
test('TapeCode-Test1 contract', () => eq(L.TOKENS.NFT.address.toLowerCase(), '0x0e91460d6823c711643e650a9a4c0cc21de41614'));

console.log('BigInt unit formatting');
test('8-decimal $BEM from hex', () => eq(L.formatUnits('0x' + (123456789012n).toString(16), 8), '1,234.56789012'));
test('8-decimal $TAPE zero', () => eq(L.formatUnits('0x0', 8), '0'));
test('8-decimal empty 0x', () => eq(L.formatUnits('0x', 8), '0'));
test('8-decimal small fraction keeps precision', () => eq(L.formatUnits(1n, 8), '0.00000001'));
test('8-decimal trims trailing zeros', () => eq(L.formatUnits(250300000n, 8), '2.503'));
test('8-decimal maxFrac', () => eq(L.formatUnits(123456789n, 8, 4), '1.2345'));
test('8-decimal large value beyond Number precision', () => eq(L.formatUnits(2100000000000000n, 8), '21,000,000'));
test('18-decimal OKB 1 OKB', () => eq(L.formatUnits(10n ** 18n, 18), '1'));
test('18-decimal OKB wei', () => eq(L.formatUnits(1n, 18), '0.000000000000000001'));
test('18-decimal BNB balance', () => eq(L.formatUnits(BigInt('0x6955ed8383e2f'), 18), '0.001853084447292975'));
test('18-decimal maxFrac 6', () => eq(L.formatUnits(1234567891234567891n, 18, 6), '1.234567'));
test('invalid integer throws', () => throws(() => L.formatUnits('abc', 8)));
test('toNumber 8 decimals', () => near(L.toNumber(1573155520000n, 8), 15731.5552, 1e-6));
test('toNumber 18 decimals', () => near(L.toNumber(1500000000000000000n, 18), 1.5));

console.log('Portfolio total math');
test('sums USD values', () => {
  const r = L.portfolioTotal([
    { key: 'bem', amount: 10, price: 5 },
    { key: 'tape', amount: 1280, price: 0.16 },
    { key: 'okb', amount: 2, price: 85 },
    { key: 'bnb', amount: 0.5, price: 450 }
  ]);
  near(r.total, 50 + 204.8 + 170 + 225, 1e-9); eq(r.partial, false);
});
test('zero balance with missing price counts as 0', () => {
  const r = L.portfolioTotal([{ key: 'tape', amount: 0, price: null }]);
  near(r.total, 0); eq(r.partial, false);
});
test('non-zero balance with missing price marks partial', () => {
  const r = L.portfolioTotal([{ key: 'bem', amount: 3, price: null }, { key: 'okb', amount: 1, price: 80 }]);
  near(r.total, 80); eq(r.partial, true);
});
test('failed read (null amount) marks partial', () => {
  const r = L.portfolioTotal([{ key: 'bem', amount: null, price: 5 }]);
  eq(r.partial, true);
});
test('NFT floor value in OKB and USD', () => {
  const v = L.nftValue(130, 0.766, 85.7);
  near(v.okb, 99.58, 1e-9); near(v.usd, 99.58 * 85.7, 1e-6);
});
test('NFT zero count -> 0', () => { const v = L.nftValue(0, null, null); eq(v.okb, 0); eq(v.usd, 0); });
test('NFT missing floor -> null', () => { const v = L.nftValue(5, null, 80); eq(v.okb, null); eq(v.usd, null); });
test('$TAPE USD value uses 8-decimal amount', () => {
  const amount = L.toNumber(128000000000n, L.TOKENS.TAPE.decimals); // 1,280 TAPE
  const r = L.portfolioTotal([{ key: 'tape', amount, price: 0.1646 }]);
  near(r.total, 1280 * 0.1646, 1e-9);
});

console.log('TapeGit gas estimator');
test('parseSize KB / MB / bare / bytes', () => {
  eq(L.parseSize('200 KB'), 204800);
  eq(L.parseSize('2 MB'), 2097152);
  eq(L.parseSize('1.5MB'), 1572864);
  eq(L.parseSize('650', 'KB'), 665600);
  eq(L.parseSize('1000 B'), 1000);
});
test('parseSize rejects junk / negative', () => { eq(L.parseSize('abc'), null); eq(L.parseSize('-5 KB'), null); eq(L.parseSize(''), null); });
test('chunk size is TapeGit 24,000 bytes', () => eq(L.CHUNK_BYTES, 24000));
test('200 KB -> 9 chunks', () => { const e = L.estimatePushGas(204800, 20000000n, 85); eq(e.chunks, 9); });
test('gas = calldata (16/byte incl ABI overhead) + 21,000 per chunk', () => {
  const bytes = 50 * 1024;
  const e = L.estimatePushGas(bytes, null, null);
  const chunks = Math.ceil(bytes / 24000);
  eq(e.chunks, chunks);
  eq(e.calldataGas, bytes * 16 + chunks * (256 + 80) * 16);
  eq(e.overheadGas, chunks * 21000);
  eq(e.totalGas, e.calldataGas + e.overheadGas);
});
test('zero bytes -> zero gas', () => { const e = L.estimatePushGas(0, 1n, 1); eq(e.totalGas, 0); eq(e.chunks, 0); });
test('cost in OKB and USD', () => {
  const e = L.estimatePushGas(204800, 20000000n, 85); // 0.02 gwei
  eq(e.costWei, BigInt(e.totalGas) * 20000000n);
  near(e.costOkb, Number(e.costWei) / 1e18, 1e-18);
  near(e.costUsd, e.costOkb * 85, 1e-15);
});
test('gas price as hex string', () => {
  const a = L.estimatePushGas(1000, '0x1312d00', 80);
  const b = L.estimatePushGas(1000, 20000000n, 80);
  eq(a.costWei, b.costWei);
});
test('missing gas price -> null cost', () => { const e = L.estimatePushGas(1000, null, 80); eq(e.costOkb, null); eq(e.costUsd, null); });
test('presets scale monotonically', () => {
  const g = [50, 200, 650, 2048].map(kb => L.estimatePushGas(kb * 1024, 1n, 1).totalGas);
  for (let i = 1; i < g.length; i++) if (!(g[i] > g[i - 1])) throw new Error('not monotonic');
});
test('storage-inclusive reference exceeds calldata estimate', () => {
  const bytes = 204800;
  if (!(L.estimateStorageGas(bytes) > L.estimatePushGas(bytes, 1n, 1).totalGas)) throw new Error('storage ref too low');
});
test('TapeGit helper chunkGas formula for a full chunk', () => {
  const len = 24000;
  eq(L.tapegitChunkGas(len), 21000 + 16 * (len + 256 + 80) + 32000 + 200 * (len + 1) + 6 * Math.ceil(len / 32) + 650000 + 900 * 80);
});
test('pctChange', () => { near(L.pctChange(85.74, 84), 2.0714285, 1e-5); eq(L.pctChange(1, 0), null); });


console.log('Activity: trade & transfer normalization');
const BEM_A = L.TOKENS.BEM.address.toLowerCase();
const TAPE_A = L.TOKENS.TAPE.address.toLowerCase();
const USDT = '0x55d398326f99059ff775485246999027b3197955';
const MAKER = '0xB9B0aE3C1b2D3E4F5061728394A5B6C7D8E91093';
test('normalizeTrade: buy when tracked token is received', () => {
  const r = L.normalizeTrade({ attributes: { tx_hash: '0xABC1', tx_from_address: MAKER, from_token_address: USDT, to_token_address: BEM_A, from_token_amount: '50', to_token_amount: '9.5', volume_in_usd: '50.1', block_timestamp: '2026-12-28T13:00:00Z', block_number: 100, kind: 'sell' } }, BEM_A, 'bem');
  eq(r.side, 'buy'); near(r.amount, 9.5); near(r.usd, 50.1); eq(r.wallet, MAKER.toLowerCase()); eq(r.tx, '0xabc1'); eq(r.token, 'bem'); eq(r.src, 'trade');
  eq(r.time, Date.parse('2026-12-28T13:00:00Z') / 1000);
});
test('normalizeTrade: sell when tracked token is sent', () => {
  const r = L.normalizeTrade({ attributes: { tx_hash: '0xabc2', tx_from_address: MAKER, from_token_address: TAPE_A, to_token_address: USDT, from_token_amount: '150', to_token_amount: '24', volume_in_usd: '24.6', block_timestamp: '2026-12-28T13:00:00Z' } }, TAPE_A, 'tape');
  eq(r.side, 'sell'); near(r.amount, 150); eq(r.token, 'tape');
});
test('normalizeTrade: unrelated pair / bad maker / missing hash -> null', () => {
  eq(L.normalizeTrade({ attributes: { tx_hash: '0x1', tx_from_address: MAKER, from_token_address: USDT, to_token_address: '0x' + '1'.repeat(40), block_timestamp: '2026-12-28T13:00:00Z' } }, BEM_A, 'bem'), null);
  eq(L.normalizeTrade({ attributes: { tx_hash: '0x1', tx_from_address: 'nope', from_token_address: USDT, to_token_address: BEM_A, block_timestamp: '2026-12-28T13:00:00Z' } }, BEM_A, 'bem'), null);
  eq(L.normalizeTrade(null, BEM_A, 'bem'), null);
});
const topic = a => '0x' + '0'.repeat(24) + a.toLowerCase().replace(/^0x/, '');
const M1 = '0x1111111111111111111111111111111111111111', M2 = '0x2222222222222222222222222222222222222222';
test('normalizeTransferLog: ERC-20 transfer decodes from/to/amount (8 decimals)', () => {
  const r = L.normalizeTransferLog({ topics: [L.TRANSFER_TOPIC, topic(M1), topic(M2)], data: '0x' + (265000000n).toString(16), transactionHash: '0xTX1', blockNumber: '0x10', logIndex: '0x2', blockTimestamp: '0x' + (1798455600).toString(16) }, 'bem', 8);
  eq(r.side, 'transfer'); near(r.amount, 2.65); eq(r.from, M1); eq(r.to, M2); eq(r.wallet, M1); eq(r.block, 16); eq(r.time, 1798455600); eq(r.tx, '0xtx1');
});
test('normalizeTransferLog: mint and burn sides', () => {
  const m = L.normalizeTransferLog({ topics: [L.TRANSFER_TOPIC, topic(L.ZERO_ADDR), topic(M2)], data: '0x' + (100000000n).toString(16), transactionHash: '0xtx2' }, 'bem', 8);
  eq(m.side, 'mint'); eq(m.wallet, M2);
  const b = L.normalizeTransferLog({ topics: [L.TRANSFER_TOPIC, topic(M1), topic(L.ZERO_ADDR)], data: '0x' + (100000000n).toString(16), transactionHash: '0xtx3' }, 'bem', 8);
  eq(b.side, 'burn');
});
test('normalizeTransferLog: ERC-721 transfer (tokenId topic) counts 1', () => {
  const r = L.normalizeTransferLog({ topics: [L.TRANSFER_TOPIC, topic(M1), topic(M2), '0x05'], data: '0x', transactionHash: '0xtx4' }, 'nft', 0);
  eq(r.amount, 1); eq(r.time, null);
});
test('normalizeTransferLog: rejects non-transfer topics', () => {
  eq(L.normalizeTransferLog({ topics: ['0xdead', topic(M1), topic(M2)], data: '0x0', transactionHash: '0x1' }, 'bem', 8), null);
  eq(L.normalizeTransferLog(null, 'bem', 8), null);
});

console.log('Activity: merge, filter, relative time');
const mk = (tx, token, time, src, extra) => Object.assign({ id: tx + ':' + token + ':' + src, tx, token, time, src, block: time }, extra || {});
test('mergeActivity: newest first, transfer hidden when same tx shown as DEX trade', () => {
  const trades = [mk('0xa', 'bem', 100, 'trade'), mk('0xb', 'tape', 300, 'trade')];
  const logs = [mk('0xa', 'bem', 100, 'log'), mk('0xc', 'bem', 200, 'log')];
  const m = L.mergeActivity(trades, logs);
  eq(m.map(r => r.tx), ['0xb', '0xc', '0xa']);
  eq(m[2].src, 'trade');
});
test('mergeActivity: same tx trade in two pools is summed', () => {
  const m = L.mergeActivity([mk('0xa', 'bem', 100, 'trade', { amount: 2, usd: 10 }), mk('0xa', 'bem', 100, 'trade', { amount: 3, usd: 15 })], []);
  eq(m.length, 1); near(m[0].amount, 5); near(m[0].usd, 25);
});
test('mergeActivity: limit', () => {
  const m = L.mergeActivity([mk('0xa', 'bem', 1, 'trade'), mk('0xb', 'bem', 2, 'trade'), mk('0xc', 'bem', 3, 'trade')], [], 2);
  eq(m.map(r => r.tx), ['0xc', '0xb']);
});
test('filterActivity by token / all', () => {
  const rows = [mk('0xa', 'bem', 1, 'log'), mk('0xb', 'tape', 2, 'log'), mk('0xc', 'bem', 3, 'log')];
  eq(L.filterActivity(rows, 'bem').length, 2); eq(L.filterActivity(rows, 'tape').length, 1);
  eq(L.filterActivity(rows, 'all').length, 3); eq(L.filterActivity(rows).length, 3);
});
test('relativeTime units', () => {
  eq(L.relativeTime(1000, 1002), { unit: 'now', n: 0 });
  eq(L.relativeTime(1000, 1042), { unit: 's', n: 42 });
  eq(L.relativeTime(1000, 1000 + 125), { unit: 'm', n: 2 });
  eq(L.relativeTime(1000, 1000 + 7300), { unit: 'h', n: 2 });
  eq(L.relativeTime(1000, 1000 + 90000), { unit: 'd', n: 1 });
  eq(L.relativeTime(2000, 1000), { unit: 'now', n: 0 });
  eq(L.relativeTime(null, 1000), null);
});

console.log('Activity: contract detection & non-wallet exclusion');
test('isVerifiedEoa: only empty code is a verified wallet', () => {
  eq(L.isVerifiedEoa('0x'), true); eq(L.isVerifiedEoa('0x0'), true);
  eq(L.isVerifiedEoa('0x6080604052348015610010'), false);
  eq(L.isVerifiedEoa('0xef010063c0c19a282a1b52b07dd5a65b58948a07dae32b'), false);
  eq(L.isVerifiedEoa(null), false); eq(L.isVerifiedEoa(undefined), false);
});
test('isContractCode: bytecode and EIP-7702 designator are non-empty code', () => {
  eq(L.isContractCode('0x'), false);
  eq(L.isContractCode('0x6080604052348015610010'), true);
});
test('isKnownNonWallet: zero, dead, tokens, pools, routers', () => {
  eq(L.isKnownNonWallet(L.ZERO_ADDR), true);
  eq(L.isKnownNonWallet('0x000000000000000000000000000000000000dEaD'), true);
  eq(L.isKnownNonWallet(L.TOKENS.BEM.address), true);
  eq(L.isKnownNonWallet(L.TOKENS.TAPE.address), true);
  eq(L.isKnownNonWallet(L.TOKENS.NFT.address), true);
  eq(L.isKnownNonWallet('0x3098D7A051045000d68eC0360753A40C8cABEa31'), true);
  eq(L.isKnownNonWallet('0x10ED43C718714eb63d5aA57B78B54704E256024E'), true);
  eq(L.isKnownNonWallet('0x0000000000000000000000000000000000000001'), true);
  eq(L.isKnownNonWallet('not-an-address'), true);
});
test('isKnownNonWallet: real wallets pass; extra pool list is honoured', () => {
  eq(L.isKnownNonWallet('0x2231b998b8f0520cfafffcffd511bfb0f0e3e652'), false);
  eq(L.isKnownNonWallet('0x8ba8ac84d3b99d9ec5753c37ac95b3511bd82809'), false);
  eq(L.isKnownNonWallet('0x8ba8ac84d3b99d9ec5753c37ac95b3511bd82809', ['0x8BA8AC84D3B99D9EC5753C37AC95B3511BD82809']), true);
});
test('uniqueAddresses: lowercases, dedupes, drops zero/invalid', () => {
  eq(L.uniqueAddresses(['0x2231B998B8F0520cfafffcffd511bfb0f0e3e652', '0x2231b998b8f0520cfafffcffd511bfb0f0e3e652', L.ZERO_ADDR, 'x', null]), ['0x2231b998b8f0520cfafffcffd511bfb0f0e3e652']);
});

console.log('Activity: wallet valuation & ranking');
const W = [
  { address: '0x8ba8ac84d3b99d9ec5753c37ac95b3511bd82809', bem: 39000, tape: 0, nft: 0, contract: false },
  { address: '0x0a3570924483d24336abb44136ab7816854ad444', bem: 38.24, tape: 0, nft: 130, contract: false },
  { address: '0x2231b998b8f0520cfafffcffd511bfb0f0e3e652', bem: 0, tape: 11170, nft: 0, contract: false },
  { address: '0x3098d7a051045000d68ec0360753a40c8cabea31', bem: 11613, tape: 0, nft: 0, contract: true },
  { address: L.ZERO_ADDR, bem: 5, tape: 5, nft: 5, contract: false }
];
const PR = { bem: 5.3, tape: 0.1646, nft: 0.766 * 85.8 };
test('valueWallets: USD per asset, drops contracts and zero address', () => {
  const v = L.valueWallets(W, PR);
  eq(v.map(w => w.address), W.slice(0, 3).map(w => w.address));
  near(v[0].usdBem, 39000 * 5.3, 1e-6); near(v[0].usd, 39000 * 5.3, 1e-6);
  near(v[1].usdNft, 130 * 0.766 * 85.8, 1e-6);
  near(v[1].usd, 38.24 * 5.3 + 130 * 0.766 * 85.8, 1e-6);
  near(v[2].usdTape, 11170 * 0.1646, 1e-6);
});
test('rankWallets all: by total USD with prices', () => {
  const r = L.rankWallets(L.valueWallets(W, PR), 'all', 10);
  eq(r.map(w => w.address), [W[0].address, W[1].address, W[2].address]);
  eq(r.map(w => w.rank), [1, 2, 3]);
});
test('rankWallets all: missing token prices would drop token value (why prices must be ready first)', () => {
  const r = L.rankWallets(L.valueWallets(W, { bem: null, tape: null, nft: PR.nft }), 'all', 10);
  eq(r[0].address, W[1].address);
});
test('rankWallets $BEM / $TAPE tabs keep only holders of that token, sorted by its USD', () => {
  const v = L.valueWallets(W, PR);
  eq(L.rankWallets(v, 'bem', 10).map(w => w.address), [W[0].address, W[1].address]);
  eq(L.rankWallets(v, 'tape', 10).map(w => w.address), [W[2].address]);
});
test('rankWallets NFT tab sorts by NFT count', () => {
  const v = L.valueWallets(W.concat([{ address: '0xbf42a600000000000000000000000000000000' + '01', bem: 0, tape: 0, nft: 65, contract: false }]), PR);
  eq(L.rankWallets(v, 'nft', 10).map(w => w.nft), [130, 65]);
});
test('rankWallets respects limit', () => {
  eq(L.rankWallets(L.valueWallets(W, PR), 'all', 2).length, 2);
});

console.log('Market data parsing (shared prices + pools)');
test('parseDexScreener: price from most liquid base pair, pools sorted by volume', () => {
  const j = { pairs: [
    { pairAddress: '0x2f5ec19ab0583D3FCd9bcbcD9AB416d2858EeA38', baseToken: { address: L.TOKENS.BEM.address }, priceUsd: '5.28', volume: { h24: 79614 }, liquidity: { usd: 39845 }, priceChange: { h24: 7.46 } },
    { pairAddress: '0x3098D7A051045000d68eC0360753A40C8cABEa31', baseToken: { address: L.TOKENS.BEM.address }, priceUsd: '5.33', volume: { h24: 116942 }, liquidity: { usd: 88086 }, priceChange: { h24: 9.3 } },
    { pairAddress: '0x' + '9'.repeat(40), baseToken: { address: USDT }, priceUsd: '1', liquidity: { usd: 1e9 } }
  ] };
  const m = L.parseDexScreener(j, L.TOKENS.BEM.address);
  near(m.price, 5.33); near(m.chg, 9.3);
  eq(m.pools.map(p => p.address), ['0x3098d7a051045000d68ec0360753a40c8cabea31', '0x2f5ec19ab0583d3fcd9bcbcd9ab416d2858eea38']);
});
test('parseDexScreener: pairs null -> no price', () => {
  const m = L.parseDexScreener({ pairs: null }, L.TOKENS.TAPE.address);
  eq(m.price, null); eq(m.pools, []);
});
test('parseGeckoToken: price, top-pool 24h change and pools', () => {
  const j = { data: { attributes: { price_usd: '0.1646' }, relationships: { top_pools: { data: [{ id: 'x-layer_0xe9' }] } } },
    included: [{ id: 'x-layer_0xe9', type: 'pool', attributes: { address: '0xE9c15f3d6125aa6268f57e2623e98518667747295e89269ad3f348db7986ac40', volume_usd: { h24: '169.3' }, reserve_in_usd: '7796', price_change_percentage: { h24: '-1.99' } } }] };
  const m = L.parseGeckoToken(j);
  near(m.price, 0.1646); near(m.chg, -1.99);
  eq(m.pools.length, 1); eq(m.pools[0].address, '0xe9c15f3d6125aa6268f57e2623e98518667747295e89269ad3f348db7986ac40');
});


console.log('Uppercase 0X prefix');
test('accepts uppercase 0X prefix', () => eq(L.isAddress('0X966B47386AD4F44e28606563AccA1690e1BfE30f'), true));
test('normalize 0X -> lowercase 0x', () => eq(L.normalizeAddress(' 0X966B47386AD4F44E28606563ACCA1690E1BFE30F '), '0x966b47386ad4f44e28606563acca1690e1bfe30f'));
test('rejects 0xX prefix', () => eq(L.isAddress('0xX966B47386AD4F44e28606563AccA1690e1BfE30'), false));

console.log('Address page URL');
test('addressPageUrl builds address.html link, lowercased', () => eq(L.addressPageUrl('0x966B47386AD4F44e28606563AccA1690e1BfE30f'), 'address.html?addr=0x966b47386ad4f44e28606563acca1690e1bfe30f'));
test('addressPageUrl keeps Chinese', () => eq(L.addressPageUrl('0X966B47386AD4F44e28606563AccA1690e1BfE30f', 'zh'), 'address.html?addr=0x966b47386ad4f44e28606563acca1690e1bfe30f&lang=zh'));
test('addressPageUrl English adds no lang', () => eq(L.addressPageUrl('0x966B47386AD4F44e28606563AccA1690e1BfE30f', 'en'), 'address.html?addr=0x966b47386ad4f44e28606563acca1690e1bfe30f'));
test('addressPageUrl invalid -> null', () => { eq(L.addressPageUrl('0x123'), null); eq(L.addressPageUrl(''), null); });

console.log('Wallet transaction direction');
const WALLET_A = '0x966b47386ad4f44e28606563acca1690e1bfe30f';
const OTHER_A = '0x5ce033b2bfca3af30b3e8c8457deaf776a8b695a';
const pad = a => '0x' + '0'.repeat(24) + a.slice(2).toLowerCase();
test('IN when wallet is the receiver', () => eq(L.transferDirection(OTHER_A, WALLET_A.toUpperCase().replace('0X', '0x'), WALLET_A), 'in'));
test('OUT when wallet is the sender', () => eq(L.transferDirection(WALLET_A, OTHER_A, WALLET_A), 'out'));
test('SELF when wallet sends to itself', () => eq(L.transferDirection(WALLET_A, WALLET_A, WALLET_A), 'self'));
test('null when wallet not involved / invalid', () => { eq(L.transferDirection(OTHER_A, OTHER_A, WALLET_A), null); eq(L.transferDirection(OTHER_A, WALLET_A, 'bad'), null); });
test('topicAddress / addressTopic round trip', () => { eq(L.topicAddress(pad(WALLET_A)), WALLET_A); eq(L.addressTopic('0X' + WALLET_A.slice(2).toUpperCase()), pad(WALLET_A)); eq(L.topicAddress('0x12'), null); });
const erc20 = (from, to, amt, block, li) => ({ topics: [L.TRANSFER_TOPIC, pad(from), pad(to)], data: '0x' + amt.toString(16), transactionHash: '0x' + 'ab'.repeat(32), blockNumber: '0x' + block.toString(16), logIndex: '0x' + li.toString(16), blockTimestamp: '0x65000000' });
test('walletTransferRow decodes ERC-20 IN transfer (8 decimals)', () => {
  const r = L.walletTransferRow(erc20(OTHER_A, WALLET_A, 250300000n, 100, 3), 'bem', 8, WALLET_A);
  eq(r.dir, 'in'); eq(r.from, OTHER_A); eq(r.to, WALLET_A); near(r.amount, 2.503); eq(r.kind, 'transfer'); eq(r.block, 100); eq(r.logIndex, 3); eq(r.token, 'bem');
});
test('walletTransferRow decodes ERC-721 OUT transfer with tokenId', () => {
  const log = { topics: [L.TRANSFER_TOPIC, pad(WALLET_A), pad(OTHER_A), '0x' + (42).toString(16)], data: '0x', transactionHash: '0x' + 'cd'.repeat(32), blockNumber: '0x10', logIndex: '0x0' };
  const r = L.walletTransferRow(log, 'nft', 0, WALLET_A);
  eq(r.dir, 'out'); eq(r.tokenId, '42'); eq(r.amount, 1);
});
test('walletTransferRow marks mint from zero address, ignores unrelated logs', () => {
  eq(L.walletTransferRow(erc20(L.ZERO_ADDR, WALLET_A, 1n, 5, 0), 'tape', 8, WALLET_A).kind, 'mint');
  eq(L.walletTransferRow(erc20(OTHER_A, OTHER_A, 1n, 5, 0), 'tape', 8, WALLET_A), null);
});
test('sortWalletTx newest block first, filterWalletTx by token', () => {
  const rows = [{ token: 'bem', block: 1, logIndex: 0 }, { token: 'tape', block: 3, logIndex: 1 }, { token: 'nft', block: 3, logIndex: 2 }];
  eq(L.sortWalletTx(rows).map(r => r.block + ':' + r.logIndex), ['3:2', '3:1', '1:0']);
  eq(L.filterWalletTx(rows, 'tape').length, 1); eq(L.filterWalletTx(rows, 'all').length, 3);
});

console.log('TapeLiquid $TAPE quote price math');
const word = n => n.toString(16).padStart(64, '0');
test('TapeLiquid swap contract address', () => eq(L.TAPELIQUID_SWAP, '0x58ead5b41cfd3627791d439402dd65571c286484'));
test('tapeQuoteCallData: previewSwap(1, true, 1e8)', () => eq(L.tapeQuoteCallData(), '0x31229486' + word(1n) + word(1n) + word(100000000n)));
test('parseTapeQuote: OKB out / 1e18 = OKB per TAPE', () => {
  // 0.0005 OKB for 1 TAPE -> 0.0005 OKB per TAPE (x OKB USD ~= $0.074)
  near(L.parseTapeQuote('0x' + word(0n) + word(500000000000000n)), 0.0005, 1e-12);
  near(L.parseTapeQuote('0x' + word(0n) + word(500000000000000n)) * 148.76, 0.07438, 1e-6);
});
test('parseTapeQuote: scales by amountIn', () => near(L.parseTapeQuote('0x' + word(0n) + word(1000000000000000n), 200000000n), 0.0005, 1e-12));
test('parseTapeQuote rejects bad / zero results', () => { eq(L.parseTapeQuote('0x'), null); eq(L.parseTapeQuote(null), null); eq(L.parseTapeQuote('0x' + word(0n) + word(0n)), null); });
test('tapeSwapOkbPrice: OKB-quoted swap, TAPE in', () => {
  const log = { data: '0x' + word(1n) + word(1n) + word(200000000n) + word(1000000000000000n) }; // 2 TAPE -> 0.001 OKB
  near(L.tapeSwapOkbPrice(log), 0.0005, 1e-12);
});
test('tapeSwapOkbPrice: OKB-quoted swap, TAPE out', () => {
  const log = { data: '0x' + word(1n) + word(0n) + word(1000000000000000n) + word(200000000n) }; // 0.001 OKB -> 2 TAPE
  near(L.tapeSwapOkbPrice(log), 0.0005, 1e-12);
});
test('tapeSwapOkbPrice ignores non-OKB quotes and short data', () => {
  eq(L.tapeSwapOkbPrice({ data: '0x' + word(0n) + word(1n) + word(1n) + word(1n) }), null);
  eq(L.tapeSwapOkbPrice({ data: '0x1234' }), null); eq(L.tapeSwapOkbPrice(null), null);
});


console.log('Archive balance-change search helpers (Address page full history)');
test('balanceOfData encodes balanceOf(wallet)', () => eq(L.balanceOfData('0xce379e44fed631de1d973204441005b102085050'), '0x70a08231000000000000000000000000ce379e44fed631de1d973204441005b102085050'));
test('balanceOfData rejects invalid address', () => eq(L.balanceOfData('nope'), null));
test('hexQty parses balances, 0x as zero, junk as null', () => { eq(L.hexQty('0x4c4b40'), 5000000n); eq(L.hexQty('0x'), 0n); eq(L.hexQty(null), null); eq(L.hexQty('0xzz'), null); });
test('sampleBlocks includes both ends', () => eq(L.sampleBlocks(100, 1000, 400), [100, 500, 900, 1000]));
test('sampleBlocks single point when from == to', () => eq(L.sampleBlocks(5, 5, 10), [5]));
test('changedIntervals finds samples whose balance changed, skips null reads', () => {
  const iv = L.changedIntervals([0, 10, 20, 30], [0n, 0n, 5n, null]);
  eq(iv.map(x => [x.a, String(x.va), x.b, String(x.vb)]), [[10, '0', 20, '5']]);
});
test('changedIntervals detects a drop back to zero (OUT)', () => eq(L.changedIntervals([0, 10], [7n, 0n]).length, 1));
test('splitPoints k-ary interior points', () => eq(L.splitPoints(0, 100, 4), [25, 50, 75]));
test('splitPoints short interval bisects instead of returning nothing', () => { eq(L.splitPoints(10, 13, 10), [11]); eq(L.splitPoints(10, 12, 10), [11]); });
test('splitPoints empty for one-block interval', () => eq(L.splitPoints(10, 11, 10), []));
test('refineInterval narrows to the exact change block', () => {
  const r = L.refineInterval({ a: 10, va: 0n, b: 12, vb: 5n }, [11], [0n]);
  eq(r.found, [12]); eq(r.next, []);
});
test('refineInterval keeps sub-intervals that still contain changes', () => {
  const r = L.refineInterval({ a: 0, va: 0n, b: 100, vb: 3n }, [25, 50, 75], [0n, 3n, 3n]);
  eq(r.next.map(x => [x.a, String(x.va), x.b, String(x.vb)]), [[25, '0', 50, '3']]); eq(r.found, []);
});
test('refineInterval finds two changes inside one interval', () => {
  const r = L.refineInterval({ a: 0, va: 0n, b: 100, vb: 1n }, [25, 50, 75], [2n, 2n, 4n]);
  eq(r.next.map(x => x.a + '-' + x.b), ['0-25', '50-75', '75-100']);
});
test('refineInterval skips failed (null) reads', () => {
  const r = L.refineInterval({ a: 0, va: 0n, b: 100, vb: 3n }, [50], [null]);
  eq(r.next, []); eq(r.found, []);
});
test('mergeWalletTx dedupes by id and sorts newest first', () => {
  const a = [{ id: 'x', block: 1, logIndex: 0, time: 100 }, { id: 'y', block: 2, logIndex: 0, time: 300 }];
  const b = [{ id: 'y', block: 2, logIndex: 0, time: 300 }, { id: 'z', block: 9, logIndex: 1, time: 200 }];
  eq(L.mergeWalletTx(a, b).map(r => r.id), ['y', 'z', 'x']);
});
test('sortWalletTx orders BSC and X Layer rows by time, not by block number', () => {
  const rows = [{ id: 'xl', block: 79557976, time: 500 }, { id: 'bsc', block: 141550075, time: 400 }, { id: 'xl2', block: 78032684, time: 600 }];
  eq(L.sortWalletTx(rows).map(r => r.id), ['xl2', 'xl', 'bsc']);
});

console.log('TapeWatch API fast path');
const fs = require('fs');
const path = require('path');
const wtx = fs.readFileSync(path.join(__dirname, '..', 'js', 'wallet-tx.js'), 'utf8');
const i18n = fs.readFileSync(path.join(__dirname, '..', 'js', 'i18n.js'), 'utf8');
const worker = fs.readFileSync(path.join(__dirname, '..', 'worker', 'tapewatch-worker.js'), 'utf8');
test('wallet-tx.js calls the TapeWatch API first with a 12 s timeout and one retry before the scan fallback', () => {
  if (!wtx.includes("https://tapewatch.darkhouse.online/api/tx?addr=")) throw new Error('API url missing');
  if (!wtx.includes('return loadApiWithRetry().then(')) throw new Error('API not first');
  if (!wtx.includes('}, 12000);')) throw new Error('12 s timeout missing');
  if (!wtx.includes('return loadApi(S.wallet); });')) throw new Error('retry missing');
  if (!wtx.includes('return scanFallback();')) throw new Error('fallback missing');
});
test('i18n has EN + ZH TapeWatch API footer text', () => {
  if (!i18n.includes("wtx_api: 'Full transfer history via TapeWatch API'")) throw new Error('EN missing');
  if (!i18n.includes("wtx_api: '完整转账历史（TapeWatch API）'")) throw new Error('ZH missing');
});
test('worker serves /api/tx and proxies the GitHub Pages app', () => {
  if (!worker.includes("url.pathname === '/api/tx'")) throw new Error('api route missing');
  if (!worker.includes("https://yosocode.github.io/tapewatch")) throw new Error('proxy missing');
  if (!worker.includes("'public, max-age=60, must-revalidate'")) throw new Error('asset cache override missing');
  if (!worker.includes("'Access-Control-Allow-Origin': '*'")) throw new Error('CORS missing');
});

test('address.html and index.html cache-bust script and stylesheet URLs', () => {
  for (const f of ['address.html', 'index.html']) {
    const h = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    const tags = h.match(/(?:src|href)="(?:js|css)\/[^"]+"/g) || [];
    if (!tags.length) throw new Error(f + ' has no asset tags');
    for (const t of tags) if (!t.includes('?v=')) throw new Error(f + ' unversioned asset ' + t);
  }
});

{
console.log('$BEM miners aggregation & sorting');
const padT = (a) => '0x' + '0'.repeat(24) + a.slice(2).toLowerCase();
const ZT = '0x' + '0'.repeat(64);
const M1 = '0x1111111111111111111111111111111111111111';
const M2 = '0x2222222222222222222222222222222222222222';
const M3 = '0x3333333333333333333333333333333333333333';
const hx = (n) => '0x' + n.toString(16);
const mint = (to, amountBem, block, li, tx, from) => ({
  topics: [L.TRANSFER_TOPIC, from ? padT(from) : ZT, padT(to)],
  data: hx(BigInt(Math.round(amountBem * 1e8))), blockNumber: hx(block), logIndex: hx(li), transactionHash: tx || ('0x' + block.toString(16).padStart(64, '0')),
});
const sampleLogs = [
  mint(M1, 1.5, 100, 0), mint(M2, 4, 101, 0), mint(M1, 2.25, 105, 3), mint(M3, 0.5, 110, 1),
  mint(M2, 1, 103, 0), mint('0x0000000000000000000000000000000000000000', 9, 104, 0),
  mint(M3, 7, 106, 0, null, M1), // not a mint (from != 0x0) -> ignored
];
test('aggregateMiners sums 8-decimal mint rewards per miner and counts mints', () => {
  const r = L.aggregateMiners(sampleLogs, 8);
  eq(r.uniqueMiners, 3);
  eq(r.totalMints, 5);
  near(r.totalMinedBem, 9.25, 1e-9);
  const a1 = r.miners.find((m) => m.address === M1);
  near(a1.minedBem, 3.75, 1e-9); eq(a1.mints, 2); eq(a1.lastBlock, 105);
});
test('aggregateMiners records the latest mint tx and excludes the zero address as a miner', () => {
  const logs = [mint(M1, 1, 100, 0, '0xaaa'), mint(M1, 1, 100, 2, '0xbbb'), mint(M1, 1, 99, 9, '0xccc')];
  const r = L.aggregateMiners(logs, 8);
  eq(r.miners[0].lastTx, '0xbbb');
  eq(r.miners.some((m) => /^0x0{40}$/.test(m.address)), false);
});
test('aggregateMiners sorts by mined $BEM descending by default', () => {
  const r = L.aggregateMiners(sampleLogs, 8);
  eq(r.miners.map((m) => m.address), [M2, M1, M3]);
});
test('sortMiners recent orders by latest mint block first without mutating input', () => {
  const r = L.aggregateMiners(sampleLogs, 8);
  const before = r.miners.map((m) => m.address);
  eq(L.sortMiners(r.miners, 'recent').map((m) => m.address), [M3, M1, M2]);
  eq(r.miners.map((m) => m.address), before);
});
test('aggregateMiners handles empty or malformed logs', () => {
  eq(L.aggregateMiners([], 8), { miners: [], totalMints: 0, totalMinedBem: 0, uniqueMiners: 0 });
  eq(L.aggregateMiners([null, {}, { topics: ['0x1'] }], 8).totalMints, 0);
});
test('estimateBlockTime uses seconds per block from the head', () => {
  eq(L.estimateBlockTime(900, 1000, 5000, 0.45), 4955);
  eq(L.estimateBlockTime(1000, 1000, 5000, 0.45), 5000);
  eq(L.estimateBlockTime(null, 1000, 5000, 0.45), null);
});

console.log('$BEM miners UI replaces the TapeGit push gas estimator');
const idx = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const addrHtml = fs.readFileSync(path.join(__dirname, '..', 'address.html'), 'utf8');
const minersJs = fs.readFileSync(path.join(__dirname, '..', 'js', 'miners.js'), 'utf8');
test('index.html has the #miners section and no gas estimator section or #gas nav link', () => {
  if (!idx.includes('<section id="miners"')) throw new Error('miners section missing');
  if (idx.includes('id="gas"') || idx.includes('href="#gas"')) throw new Error('gas estimator still present');
  if (!idx.includes('href="#miners"')) throw new Error('nav link to miners missing');
  if (!idx.includes('js/miners.js?v=20261229miners2')) throw new Error('miners.js not loaded with cache-buster');
  if (!idx.includes('assets/bem.jpg')) throw new Error('BEM logo missing');
});
test('address.html nav points to the miners section instead of the gas estimator', () => {
  if (addrHtml.includes('#gas"')) throw new Error('address nav still links #gas');
  if (!addrHtml.includes('index.html#miners')) throw new Error('address nav miners link missing');
});
test('i18n has EN + ZH $BEM Miners labels', () => {
  if (!i18n.includes("mn_title: '$BEM Miners'") || !i18n.includes("mn_top: 'Top Mined'") || !i18n.includes("mn_recent: 'Most Recent'")) throw new Error('EN missing');
  if (!i18n.includes("mn_title: '$BEM 矿工'") || !i18n.includes("mn_top: '按挖矿量'") || !i18n.includes("mn_recent: '最新挖矿'")) throw new Error('ZH missing');
  if (/gas estimator/i.test(i18n.split('\n').filter((l) => /^\s*(title|tagline):/.test(l)).join(' '))) throw new Error('title/tagline still mention gas estimator');
});
test('miners.js loads the direct 9,000-block publicnode eth_getLogs and /api/miners together and keeps the richer window', () => {
  if (!minersJs.includes('https://tapewatch.darkhouse.online/api/miners')) throw new Error('API url missing');
  if (!minersJs.includes('var rpcP = loadRpc()') || !minersJs.includes('var apiP = loadApi()') || !minersJs.includes('Promise.all([rpcP, apiP])')) throw new Error('parallel browser/API load missing');
  if (!minersJs.includes('https://bsc-rpc.publicnode.com')) throw new Error('publicnode missing');
  if (!minersJs.includes('FALLBACK_BLOCKS = 9000')) throw new Error('fallback window missing');
  if (!minersJs.includes("'address.html?addr='")) throw new Error('miner links missing');
});
test('worker serves /api/miners with CORS and 60 s edge cache', () => {
  if (!worker.includes("url.pathname === '/api/miners'")) throw new Error('route missing');
  if (!worker.includes("'public, max-age=60, s-maxage=60', 'X-TapeWatch-Cache': 'MISS' });\n    if (!body.partial) ctx.waitUntil(cache.put(cacheKey")) throw new Error('miners cache missing');
  if (!worker.includes('topics: [TRANSFER, ZERO_TOPIC]')) throw new Error('mint topic filter missing');
});

}
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);

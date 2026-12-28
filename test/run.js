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

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);

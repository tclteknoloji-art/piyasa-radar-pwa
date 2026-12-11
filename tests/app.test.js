import assert from 'node:assert/strict';
import test from 'node:test';
import WebSocket from 'ws';
import { BSMV_RATE, calculatePortfolio, convertAssets } from '../public/js/formatters.js';
import { computeBankSpreads } from '../server/banksFeed.js';
import { createAppServer } from '../server/index.js';

const MOCK_QUOTES = {
  HAS: { id: 'HAS', name: 'Has Altın', shortName: 'Has', currency: 'TRY', unit: 'gr', buy: 6150, sell: 6200, spreadPct: 0.81, changePct: 1.2 },
  GRAM24: { id: 'GRAM24', name: 'Gram Altın (24K)', shortName: 'Gram 24K', currency: 'TRY', unit: 'gr', buy: 6120, sell: 6220, spreadPct: 1.63, changePct: 1.1 },
  USDTRY: { id: 'USDTRY', name: 'Amerikan Doları', shortName: 'USD/TL', currency: 'TRY', unit: '$', buy: 51.1, sell: 51.2, spreadPct: 0.2, changePct: 0.4 },
  EURTRY: { id: 'EURTRY', name: 'Euro', shortName: 'EUR/TL', currency: 'TRY', unit: '€', buy: 55.0, sell: 55.2, spreadPct: 0.36, changePct: -0.2 },
  ONS: { id: 'ONS', name: 'Ons Altın', shortName: 'Ons', currency: 'USD', unit: 'oz', buy: 3717, sell: 3718, spreadPct: 0.03, changePct: 0.8 }
};

test('Bidirectional converter applies %0,2 BSMV accurately in forward and reverse directions', () => {
  const fwd = convertAssets({
    fromAsset: 'TRY',
    toAsset: 'GRAM24',
    amount: 10020,
    quotesMap: MOCK_QUOTES,
    rateMode: 'sell',
    includeBsmv: true,
    direction: 'forward'
  });

  assert.equal(fwd.taxApplied, true);
  assert.ok(Math.abs(fwd.netTry - 10000) < 0.01);
  assert.ok(Math.abs(fwd.bsmvTry - 20) < 0.01);
  assert.ok(Math.abs(fwd.toAmount - 10000 / 6220) < 1e-6);

  // Reverse direction for exact 10 Gram 24K -> gross TRY should be 62200 * 1.002
  const rev = convertAssets({
    fromAsset: 'TRY',
    toAsset: 'GRAM24',
    amount: 10,
    quotesMap: MOCK_QUOTES,
    rateMode: 'sell',
    includeBsmv: true,
    direction: 'reverse'
  });

  assert.equal(rev.taxApplied, true);
  assert.ok(Math.abs(rev.bsmvTry - 62200 * BSMV_RATE) < 0.01);
  assert.ok(Math.abs(rev.fromAmount - 62200 * (1 + BSMV_RATE)) < 0.01);

  // Selling gold back to TRY should NOT charge BSMV
  const sellToTry = convertAssets({
    fromAsset: 'GRAM24',
    toAsset: 'TRY',
    amount: 2,
    quotesMap: MOCK_QUOTES,
    rateMode: 'sell',
    includeBsmv: true,
    direction: 'forward'
  });

  assert.equal(sellToTry.taxApplied, false);
  assert.equal(sellToTry.bsmvTry, 0);
  assert.equal(sellToTry.toAmount, 2 * 6120);
});

test('Weighted average cost portfolio calculates avgCost, realized and unrealized P/L correctly', () => {
  const txs = [
    { asset: 'GRAM24', side: 'buy', qty: 10, unitPrice: 5000, date: '2026-01-01', includeBsmv: false },
    { asset: 'GRAM24', side: 'buy', qty: 10, unitPrice: 6000, date: '2026-02-01', includeBsmv: false },
    // Weighted avg cost is now 5500 for 20g. Sell 5g at 6100 -> realized P/L = 5 * (6100 - 5500) = +3000
    { asset: 'GRAM24', side: 'sell', qty: 5, unitPrice: 6100, date: '2026-03-01', includeBsmv: false }
  ];

  const { holdings, summary } = calculatePortfolio(txs, MOCK_QUOTES, 'buy');
  assert.equal(holdings.length, 1);
  const pos = holdings[0];
  assert.equal(pos.qty, 15);
  assert.equal(pos.avgCost, 5500);
  assert.equal(pos.totalCost, 15 * 5500);
  assert.equal(summary.totalRealizedPnl, 3000);
  assert.equal(pos.currentValue, 15 * 6120);
  assert.equal(pos.unrealizedPnl, 15 * (6120 - 5500));
});

test('Turkish bank spreads engine produces 12 banks with valid spreads and BSMV uplift', () => {
  const noTax = computeBankSpreads(MOCK_QUOTES, 'GRAM24', false);
  const withTax = computeBankSpreads(MOCK_QUOTES, 'GRAM24', true);

  assert.equal(noTax.banks.length, 12);
  assert.ok(noTax.summary.bestSellBank.sell > 0);
  assert.ok(noTax.summary.bestBuyBank.buy > 0);
  for (const b of noTax.banks) {
    assert.ok(b.sell > b.buy, `Sell must exceed buy for ${b.name}`);
    assert.ok(b.spreadPct > 0);
  }
  const b0NoTax = noTax.banks.find((b) => b.id === 'ziraat');
  const b0Tax = withTax.banks.find((b) => b.id === 'ziraat');
  assert.ok(b0Tax.sell > b0NoTax.sell, 'BSMV toggle must increase bank sell price');
});

test('HTTP API, auto-updating SW stamping, static icons, and WebSocket server work end-to-end', async () => {
  const { server } = createAppServer({ startFeeds: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const healthRes = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');

    const marketRes = await fetch(`${baseUrl}/api/market`);
    assert.equal(marketRes.status, 200);
    const market = await marketRes.json();
    const ids = market.quotes.map((q) => q.id);
    for (const expected of ['HAS', 'GRAM24', 'CEYREK', 'YARIM', 'TAM', 'ATA', 'AYAR22', 'ONS', 'USDTRY', 'EURTRY']) {
      assert.ok(ids.includes(expected), `Missing instrument ${expected}`);
    }

    const swRes = await fetch(`${baseUrl}/sw.js`);
    assert.equal(swRes.status, 200);
    const swBody = await swRes.text();
    assert.ok(!swBody.includes('__BUILD_ID__'), 'Service Worker must have BUILD_ID stamped dynamically');

    const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    const manifest = await manifestRes.json();
    assert.ok(manifest.icons.length >= 4);

    const iconRes = await fetch(`${baseUrl}/icons/icon-192.png`);
    assert.equal(iconRes.status, 200);
    assert.ok(iconRes.headers.get('content-type').includes('image/png'));

    // WebSocket initial snapshot check
    const wsSnapshot = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('WS timeout'));
      }, 4000);
      ws.on('message', (raw) => {
        clearTimeout(timer);
        ws.close();
        resolve(JSON.parse(String(raw)));
      });
      ws.on('error', reject);
    });

    assert.equal(wsSnapshot.type, 'snapshot');
    assert.equal(wsSnapshot.quotes.length, 10);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

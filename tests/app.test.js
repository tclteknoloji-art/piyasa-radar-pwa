import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import WebSocket from 'ws';
import {
  BSMV_RATE,
  CAPITAL_TIERS,
  calculatePortfolio,
  computeSpreadCostTry,
  convertAssets,
  simulateCapitalPlan
} from '../public/js/formatters.js';
import { computeBankSpreads, getTurkeyMarketHours } from '../server/banksFeed.js';
import { BistAndHistoryFeed } from '../server/bistFeed.js';
import { HaremFeed } from '../server/haremFeed.js';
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

test('Compact WS delta ticks, changedIds throttle accumulation, and ping/pong heartbeat', async () => {
  // Avoid landing directly on a 15-second bank micro-bucket boundary during the 1-quote tick check
  const msToNextBucket = 15000 - (Date.now() % 15000);
  if (msToNextBucket < 1800) {
    await new Promise((resolve) => setTimeout(resolve, msToNextBucket + 30));
  }

  const { server, haremFeed } = createAppServer({ startFeeds: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  let ws;
  try {
    const queue = [];
    const waiters = [];
    const nextMessage = (timeoutMs = 4000) =>
      new Promise((resolve, reject) => {
        if (queue.length > 0) return resolve(queue.shift());
        const timer = setTimeout(() => reject(new Error('WS message timeout')), timeoutMs);
        waiters.push((item) => {
          clearTimeout(timer);
          resolve(item);
        });
      });

    ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    ws.on('message', (raw) => {
      const text = String(raw);
      const item = { rawBytes: Buffer.byteLength(text, 'utf8'), data: JSON.parse(text) };
      if (waiters.length > 0) waiters.shift()(item);
      else queue.push(item);
    });

    // 1. Initial snapshot must remain backwards-compatible
    const snap = await nextMessage();
    assert.equal(snap.data.type, 'snapshot');
    assert.equal(snap.data.quotes.length, 10);
    assert.ok(snap.data.banks && snap.data.bist);
    assert.deepEqual(snap.data.changedIds, []);

    // 2. Client ping -> server pong with ts
    ws.send(JSON.stringify({ type: 'ping' }));
    const pong = await nextMessage();
    assert.equal(pong.data.type, 'pong');
    assert.equal(typeof pong.data.ts, 'number');

    // 3. Single non-bank quote change -> compact tick (< 3500 B raw, omits unchanged banks & bist)
    haremFeed._handleHaremPayload({
      ALTIN: { alis: '6161.50', satis: '6198.90', kapanis: '6128.62' }
    });
    const tick1 = await nextMessage();
    assert.equal(tick1.data.type, 'tick');
    assert.ok(tick1.rawBytes < 3500, `Expected compact tick < 3500 B, got ${tick1.rawBytes} B`);
    assert.deepEqual(tick1.data.changedIds, ['HAS']);
    assert.equal(tick1.data.quotes.length, 1);
    assert.equal(tick1.data.quotes[0].id, 'HAS');
    assert.equal(tick1.data.quotes[0].sell, 6198.9);
    assert.equal(tick1.data.bist, undefined, 'Unchanged bist must be omitted from tick');
    assert.equal(tick1.data.banks, undefined, 'Unchanged banks must be omitted when non-anchor moves');

    // 4. Rapid updates inside the 900 ms throttle window must accumulate ALL changedIds (none dropped)
    haremFeed._handleHaremPayload({
      CEYREK_YENI: { alis: '10020', satis: '10150', kapanis: '10036' }
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    haremFeed._handleHaremPayload({
      ONS: { alis: '3721.00', satis: '3722.50', kapanis: '3693.70' }
    });

    const tick2 = await nextMessage(3000);
    assert.equal(tick2.data.type, 'tick');
    assert.ok(tick2.data.changedIds.includes('CEYREK'), 'First throttled changedId must not be dropped');
    assert.ok(tick2.data.changedIds.includes('ONS'), 'Second throttled changedId must not be dropped');
    assert.equal(tick2.data.quotes.length, 2);
    assert.equal(tick2.data.bist, undefined);
    assert.ok(tick2.rawBytes < 3500, `Expected 2-quote tick < 3500 B, got ${tick2.rawBytes} B`);

    // 5. Bank anchor move (GRAM24) must include updated banks section
    haremFeed._handleHaremPayload({
      KULCEALTIN: { alis: '6140.00', satis: '6235.00', kapanis: '6152.31' }
    });
    const tick3 = await nextMessage(3000);
    assert.equal(tick3.data.type, 'tick');
    assert.ok(tick3.data.changedIds.includes('GRAM24'));
    assert.ok(tick3.data.banks && tick3.data.banks.GRAM24, 'Banks must be included when GRAM24 changes');
    assert.equal(tick3.data.bist, undefined);
  } finally {
    if (ws && ws.readyState <= 1) ws.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('History API validates symbols (400 on unknown), bounds historyCache to 60 entries, and deduplicates in-flight fetches', async () => {
  const { server } = createAppServer({ startFeeds: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const invalidRes = await fetch(`${baseUrl}/api/history/INVALID_SYM_XYZ?range=1G`);
    assert.equal(invalidRes.status, 400);
    const invalidBody = await invalidRes.json();
    assert.ok(invalidBody.error);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // Verify historyCache stays bounded at max 60 entries and evicts expired/oldest entries
  const feed = new BistAndHistoryFeed(new HaremFeed());
  // Seed 5 already-expired entries and 80 fresh entries
  for (let i = 0; i < 5; i++) {
    feed.historyCache.set(`EXPIRED_${i}:1G`, { ts: Date.now() - 120000, ttl: 30000, payload: { id: i } });
  }
  for (let i = 0; i < 80; i++) {
    feed._setHistoryCache(`SYM_${i}:1G`, { symbol: `SYM_${i}` }, 60000);
  }
  assert.equal(feed.historyCache.size, 60, 'historyCache must never exceed 60 entries');
  assert.equal(feed.historyCache.has('EXPIRED_0:1G'), false, 'Expired entries must be evicted');
  assert.equal(feed.historyCache.has('SYM_0:1G'), false, 'Oldest entries must be evicted');
  assert.equal(feed.historyCache.has('SYM_79:1G'), true, 'Most recent entries must be retained');

  // Verify concurrent getHistory calls for same symbol:range share a single in-flight fetch
  let fetchCalls = 0;
  feed._fetchRealSeries = async () => {
    fetchCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 40));
    const now = Date.now();
    return Array.from({ length: 8 }, (_, idx) => ({ t: now - (8 - idx) * 60000, v: 6150 + idx }));
  };
  const [resA, resB] = await Promise.all([feed.getHistory('HAS', '1G'), feed.getHistory('HAS', '1G')]);
  assert.equal(fetchCalls, 1, 'Concurrent getHistory calls must be deduplicated');
  assert.equal(resA.symbol, 'HAS');
  assert.deepEqual(resA, resB);
});

test('In-memory /sw.js, static CSS/JS no-cache + ETag headers, and /api/market short-TTL cache invalidation', async () => {
  const { server, haremFeed } = createAppServer({ startFeeds: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // /sw.js headers and stamped content
    const swRes = await fetch(`${baseUrl}/sw.js`);
    assert.equal(swRes.status, 200);
    const swCacheControl = swRes.headers.get('cache-control') || '';
    assert.ok(swCacheControl.includes('no-store'), `Expected no-store on /sw.js, got: ${swCacheControl}`);
    assert.ok(swCacheControl.includes('no-cache'), `Expected no-cache on /sw.js, got: ${swCacheControl}`);
    const swBody = await swRes.text();
    assert.ok(!swBody.includes('__BUILD_ID__'));

    // Static CSS and JS must serve Cache-Control: no-cache and ETag (supporting 304)
    for (const path of ['/styles.css', '/js/app.js']) {
      const res = await fetch(`${baseUrl}${path}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-cache', `Expected no-cache on ${path}`);
      const etag = res.headers.get('etag');
      assert.ok(etag, `Expected ETag on ${path}`);
      await res.text();

      const condStatus = await new Promise((resolve, reject) => {
        const req = http.get(
          `${baseUrl}${path}`,
          { headers: { 'If-None-Match': etag, Connection: 'close' } },
          (resp) => {
            resp.resume();
            resolve(resp.statusCode);
          }
        );
        req.on('error', reject);
      });
      assert.equal(condStatus, 304, `Expected 304 Not Modified for matching ETag on ${path}`);
    }

    // Icons keep long-lived cache
    const iconRes = await fetch(`${baseUrl}/icons/icon-192.png`);
    assert.equal(iconRes.status, 200);
    assert.equal(iconRes.headers.get('cache-control'), 'public, max-age=604800');
    await iconRes.arrayBuffer();

    // /api/market short-TTL cache returns identical payload within 500ms and invalidates immediately on feed update
    const m1 = await (await fetch(`${baseUrl}/api/market`)).json();
    const m2 = await (await fetch(`${baseUrl}/api/market`)).json();
    assert.equal(m1.serverTime, m2.serverTime, 'Consecutive /api/market calls within TTL should hit cache');

    haremFeed._handleHaremPayload({
      ALTIN: { alis: '6180.00', satis: '6220.00', kapanis: '6128.62' }
    });
    const m3 = await (await fetch(`${baseUrl}/api/market`)).json();
    const hasQuote = m3.quotes.find((q) => q.id === 'HAS');
    assert.equal(hasQuote.sell, 6220, '/api/market cache must invalidate immediately on feed update');
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('getTurkeyMarketHours cached DateTimeFormat benchmark (< 30ms for 1000 calls) and single-pass bank spreads', () => {
  // Warm up JIT
  for (let i = 0; i < 20; i++) getTurkeyMarketHours();

  const start = performance.now();
  let lastSession = null;
  for (let i = 0; i < 1000; i++) {
    lastSession = getTurkeyMarketHours();
  }
  const elapsedMs = performance.now() - start;

  assert.ok(elapsedMs < 30, `Expected 1000 getTurkeyMarketHours() calls < 30 ms, got ${elapsedMs.toFixed(2)} ms`);
  assert.match(lastSession.istanbulTime, /^\d{2}:\d{2}$/);
  assert.equal(typeof lastSession.isBusinessHours, 'boolean');
  assert.equal(typeof lastSession.isBistOpen, 'boolean');

  // Verify precomputed session injection and single-pass min/max accuracy
  const customSession = {
    istanbulTime: '11:30',
    weekday: 'Wed',
    isWeekend: false,
    isBusinessHours: true,
    isBistOpen: true,
    sessionLabel: 'Mesai İçi (Dar Makas)'
  };
  const result = computeBankSpreads(MOCK_QUOTES, 'GRAM24', false, customSession);
  assert.strictEqual(result.session, customSession);

  const minSell = Math.min(...result.banks.map((b) => b.sell));
  const maxBuy = Math.max(...result.banks.map((b) => b.buy));
  assert.equal(result.summary.bestSellBank.sell, minSell);
  assert.equal(result.summary.bestBuyBank.buy, maxBuy);
  for (let i = 1; i < result.banks.length; i++) {
    assert.ok(result.banks[i].spreadPct >= result.banks[i - 1].spreadPct, 'Banks must remain sorted by spreadPct');
  }
});


test('Ali Cahit YZ Advisor computes 5Y technicals, news sentiment, and buy/sell/wait analysis endpoints', async () => {
  const { classifyHeadline, computeTechnicalProfile } = await import('../server/aliCahitAdvisor.js');

  const posNews = classifyHeadline('Jeopolitik gerilim ve merkez bankası altın alımı rekor getirdi', 'Dünya & Jeopolitik');
  assert.equal(posNews.sentiment, 'positive');

  const negNews = classifyHeadline('Fed rate hike fears and strong dollar cause gold drop', 'Dünya & Jeopolitik');
  assert.equal(negNews.sentiment, 'negative');

  const fake5Y = Array.from({ length: 120 }, (_, i) => ({ t: Date.now() - (120 - i) * 86400000 * 15, v: 2000 + i * 35 }));
  const fake1M = Array.from({ length: 30 }, (_, i) => ({ t: Date.now() - (30 - i) * 86400000, v: 5800 + i * 14 }));
  const tech = computeTechnicalProfile(fake5Y, fake1M, 6220, 2);
  assert.ok(tech.return5YPct > 100);
  assert.ok(tech.levels.support1 < 6220);
  assert.ok(tech.levels.resistance1 >= 6220);
  assert.ok(
    [
      'Güçlü Yükseliş',
      'Yükseliş Eğilimi',
      'Yükseliş (Aşırı Alım)',
      'Yatay / Kararsız',
      'Düşüş Eğilimi',
      'Düşüş (Aşırı Satım)',
      'Güçlü Düşüş'
    ].includes(tech.gauge.summary)
  );
  assert.ok(typeof tech.gauge.decisionNote === 'string' && tech.gauge.decisionNote.length > 5);

  const { server } = createAppServer({ startFeeds: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 5Y chart range
    const h5yRes = await fetch(`${baseUrl}/api/history/GRAM24?range=5Y`);
    assert.equal(h5yRes.status, 200);
    const h5y = await h5yRes.json();
    assert.equal(h5y.range, '5Y');
    assert.ok(h5y.points.length >= 20);

    // Ali Cahit buy analysis
    const buyRes = await fetch(`${baseUrl}/api/advisor/analyze?symbol=GRAM24&intent=buy`);
    assert.equal(buyRes.status, 200);
    const buyReport = await buyRes.json();
    assert.equal(buyReport.advisor.name, 'Ali Cahit');
    assert.equal(buyReport.intent, 'buy');
    assert.equal(buyReport.macroPillars.length, 4);
    assert.ok(buyReport.buyPlan.step1.price > 0);
    assert.ok(buyReport.commentary.length >= 3);

    // Ali Cahit free-text sell / wait 2 days intent detection
    const sellRes = await fetch(
      `${baseUrl}/api/advisor/analyze?symbol=GRAM24&q=${encodeURIComponent('Satmak istiyorum 2 gün daha bekleyeyim mi?')}`
    );
    assert.equal(sellRes.status, 200);
    const sellReport = await sellRes.json();
    assert.equal(sellReport.intent, 'sell');
    assert.ok(sellReport.sellPlan.recommendation.length > 10);

    // Invalid symbol returns 400
    const badRes = await fetch(`${baseUrl}/api/advisor/analyze?symbol=INVALID_SYM`);
    assert.equal(badRes.status, 400);

    // News endpoint
    const newsRes = await fetch(`${baseUrl}/api/advisor/news`);
    assert.equal(newsRes.status, 200);
    const newsData = await newsRes.json();
    assert.ok(Array.isArray(newsData.items) && newsData.items.length >= 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Ali Cahit Altın vs Stepped TL Deposit (Hoş Geldin + Devam Faizi) and 10/15/30/50/180-day windows', async () => {
  const {
    parseTurkishQuestionParams,
    calculateSteppedDeposit
  } = await import('../server/aliCahitAdvisor.js');

  const fixedNow = new Date('2026-12-11T12:00:00Z');
  const parsed = parseTurkishQuestionParams(
    '300 bin tl var şubat ayının 14 üne kadar kalacak altın mı faizde mi kalsın',
    fixedNow
  );
  assert.equal(parsed.amount, 300000);
  assert.equal(parsed.isCompare, true);
  assert.equal(parsed.targetDateIso, '2027-02-14');
  assert.equal(parsed.days, 65);

  const dep = calculateSteppedDeposit({
    principal: 300000,
    days: 65,
    welcomeRatePct: 44,
    followUpRatePct: 37.5,
    welcomeDays: 32
  });
  assert.equal(dep.stopajRatePct, 17.5);
  assert.equal(dep.periods[0].days, 32);
  assert.equal(dep.periods[0].ratePct, 44);
  assert.equal(dep.periods[1].ratePct, 37.5);
  assert.ok(dep.totalNetGain > 17000 && dep.totalNetGain < 20000);
  assert.ok(dep.bankHopBonus > 500, 'Bank-hopping welcome rate must produce positive extra gain');

  const { server } = createAppServer({ startFeeds: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const q = encodeURIComponent('300 bin tl var şubat ayının 14 üne kadar kalacak altın mı faizde mi kalsın');
    const res = await fetch(`${baseUrl}/api/advisor/analyze?symbol=GRAM24&q=${q}`);
    assert.equal(res.status, 200);
    const rep = await res.json();
    assert.equal(rep.intent, 'compare');
    assert.deepEqual(
      rep.windows.map((w) => w.days),
      [10, 15, 30, 50, 180]
    );
    assert.equal(rep.comparison.deposit.principal, 300000);
    assert.ok(rep.comparison.deposit.totalNetGain > 0);
    assert.ok(rep.comparison.gold.breakevenBuyPrice > 0);
    assert.ok(rep.comparison.whyDeposit.length >= 3);
    assert.ok(rep.comparison.whyGold.length >= 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Ali Cahit Best Execution compares Preferred Bank (Yapı Kredi) vs Best Bank vs Serbest Piyasa (Dövizci) in both unit and TL budget modes', async () => {
  const { computeBestExecution } = await import('../server/aliCahitAdvisor.js');

  const execUnit = computeBestExecution({
    quotesMap: MOCK_QUOTES,
    asset: 'EURTRY',
    amount: 100,
    mode: 'unit',
    side: 'buy',
    preferredBankId: 'yapikredi'
  });

  assert.equal(execUnit.asset, 'EURTRY');
  assert.equal(execUnit.mode, 'unit');
  assert.equal(execUnit.preferredBank.id, 'yapikredi');
  assert.ok(execUnit.ranked[0].totalTry <= execUnit.preferredBank.totalTry);
  assert.ok(execUnit.aliCahitWarning.includes('Yapı Kredi'));
  assert.ok(!execUnit.headline.includes("'nden"));

  const execTry = computeBestExecution({
    quotesMap: MOCK_QUOTES,
    asset: 'GRAM24',
    amount: 5000,
    mode: 'try',
    side: 'buy',
    preferredBankId: 'yapikredi'
  });
  assert.equal(execTry.mode, 'try');
  assert.ok(execTry.winner.unitsReceived > 0.5 && execTry.winner.unitsReceived < 2);
  assert.ok(execTry.winner.unitsReceived >= execTry.preferredBank.unitsReceived);
  assert.ok(!execTry.headline.includes("'nden"), 'Headline must use proper Turkish suffix');

  const { server } = createAppServer({ startFeeds: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const res = await fetch(`${baseUrl}/api/advisor/best-execution?asset=GRAM24&amount=5000&mode=try&side=buy&bank=yapikredi`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.mode, 'try');
    assert.ok(data.winner.unitsReceived > 0);
    assert.ok(data.headline.length > 5);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Live Turkish Bank Deposit Rates parser & /api/deposit-rates endpoint return dual Hoş Geldin + Devam rates', async () => {
  const { parseHesapkurduDepositHtml } = await import('../server/depositRatesFeed.js');

  const sampleHtml = `
    <tr class="Table_tr__1"><td title="Odeabank">% 43,00</td></tr>
    <tr class="Table_tr__2"><td title="Odeabank">% 38,50</td></tr>
    <tr class="Table_tr__3"><td title="Ziraat Dinamik">% 45,00</td></tr>
    <tr class="Table_tr__4"><td title="Ziraat Bankası">% 30,00</td></tr>
    <tr class="Table_tr__5"><td title="Yapı Kredi">% 40,50</td></tr>
    <tr class="Table_tr__6"><td title="Enpara BANK">% 29,00</td></tr>
  `;
  const parsed = parseHesapkurduDepositHtml(sampleHtml);
  assert.ok(parsed.length >= 5);
  const odeo = parsed.find((b) => b.id === 'odeabank');
  assert.equal(odeo.welcomeRate, 43);
  assert.equal(odeo.followUpRate, 38.5);
  assert.equal(odeo.followUpSource, 'live-dual');

  const ziraatDyn = parsed.find((b) => b.id === 'ziraat_dinamik');
  assert.equal(ziraatDyn.welcomeRate, 45);
  assert.equal(ziraatDyn.followUpRate, 30);

  const enpara = parsed.find((b) => b.id === 'enpara_bank');
  assert.equal(enpara.welcomeRate, 29);
  assert.equal(enpara.followUpRate, 29);

  const { server } = createAppServer({ startFeeds: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/deposit-rates`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.banks.length >= 10);
    assert.ok(data.banks[0].welcomeRate >= data.banks[0].followUpRate);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('TEFAS T+0/T+1 fund calculator, /api/tefas endpoints, and Ali Cahit 40 bin TL / 11 gün fund advice', async () => {
  const { SEED_TEFAS_FUNDS, TefasFeed, calculateFundReturn, recommendBestLiquidFunds } = await import('../server/tefasFeed.js');

  assert.equal(SEED_TEFAS_FUNDS.some((f) => f.code === 'PRY' || f.code === 'PPT' || f.code === 'NRG'), false);
  assert.equal(SEED_TEFAS_FUNDS.find((f) => f.code === 'BGP')?.founder, 'Ak Portföy');
  assert.equal(SEED_TEFAS_FUNDS.find((f) => f.code === 'EIL')?.founder, 'Astra Portföy');
  assert.equal(SEED_TEFAS_FUNDS.find((f) => f.code === 'GTA')?.founder, 'Garanti Portföy');

  const feedCheck = new TefasFeed();
  assert.equal(await feedCheck.lookupFund('PRY', { allowNetwork: false }), null);
  const yfbl = await feedCheck.lookupFund('YFBL1', { allowNetwork: false });
  assert.ok(yfbl?.tefasUrl.endsWith('FonKod=YLB'));

  const hvt = SEED_TEFAS_FUNDS.find((f) => f.code === 'HVT');
  const calc = calculateFundReturn({ fund: hvt, principal: 40000, days: 11 });
  assert.ok(calc.grossGain > 350, `Expected grossGain > 350 TL, got ${calc.grossGain}`);
  assert.equal(calc.stopajPct, 17.5);
  assert.ok(calc.stopajTax > 0);
  assert.ok(calc.netGain > 300 && calc.netGain < calc.grossGain);
  assert.equal(Number((calc.principal + calc.netGain).toFixed(2)), calc.finalBalance);
  assert.ok(calc.unitsBought > 5000);

  const rec = recommendBestLiquidFunds({ funds: SEED_TEFAS_FUNDS, principal: 40000, days: 11, maxValorDays: 1 });
  assert.ok(rec.topFund);
  assert.ok(rec.bestSameDay && rec.bestSameDay.fund.sellValor === 0);
  assert.ok(rec.alternatives.every((a) => a.fund.sellValor <= 1 && a.fund.risk <= 2));

  const { server } = createAppServer({ startFeeds: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const fundsRes = await fetch(`${baseUrl}/api/tefas/funds`);
    assert.equal(fundsRes.status, 200);
    const fundsData = await fundsRes.json();
    assert.ok(fundsData.funds.length >= 15);

    const calcRes = await fetch(`${baseUrl}/api/tefas/calculate?code=AUTO&amount=40000&days=11`);
    assert.equal(calcRes.status, 200);
    const calcData = await calcRes.json();
    assert.equal(calcData.selected.principal, 40000);
    assert.equal(calcData.selected.days, 11);
    assert.equal(calcData.selected.fund.sellValor, 0);
    assert.ok(calcData.selected.netGain > 300);

    const q = encodeURIComponent('40 bin tl kredi kartı ödemesi var, 11 gün hangi fonda tutarsam ne kadar kazancım olur?');
    const advRes = await fetch(`${baseUrl}/api/advisor/analyze?symbol=GRAM24&q=${q}`);
    assert.equal(advRes.status, 200);
    const adv = await advRes.json();
    assert.equal(adv.intent, 'fund');
    assert.ok(adv.fundRecommendation?.topFund);
    assert.equal(adv.fundRecommendation.principal, 40000);
    assert.equal(adv.fundRecommendation.days, 11);
    assert.ok(adv.verdict.includes('Fon'));
    assert.ok(adv.commentary.some((p) => p.includes('stopaj') || p.includes('NET KAZANÇ')));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('BIST Fintables fundamentals, /api/price-on-date (Gold/BIST/TEFAS), and Ali Cahit Portfolio X-Ray', async () => {
  const { server } = createAppServer({ startFeeds: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    // 1. BIST stocks carry Fintables-style fundamentals
    const bistRes = await fetch(`${baseUrl}/api/bist`);
    assert.equal(bistRes.status, 200);
    const bistData = await bistRes.json();
    const thyao = bistData.stocks.find((s) => s.id === 'THYAO');
    assert.ok(thyao?.fundamentals?.fk > 0);
    assert.ok(thyao?.fundamentals?.score >= 4);

    // 2. Historical price lookup by date across Gold, BIST, and TEFAS
    for (const [asset, date] of [
      ['GRAM24', '2026-06-15'],
      ['THYAO', '2026-06-15'],
      ['YLB', '2026-10-01']
    ]) {
      const pRes = await fetch(`${baseUrl}/api/price-on-date?asset=${asset}&date=${date}`);
      assert.equal(pRes.status, 200, `Expected 200 for ${asset}`);
      const pData = await pRes.json();
      assert.ok(pData.price > 0 && pData.livePrice > 0);
      assert.equal(typeof pData.changeSincePct, 'number');
    }

    // 3. Ali Cahit AI Portfolio X-Ray
    const xrayRes = await fetch(`${baseUrl}/api/advisor/portfolio-xray`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        holdings: [
          { asset: 'GRAM24', name: 'Gram Altın 24K', category: 'gold', currentValue: 120000, weightPct: 60, unrealizedPnl: 22000, unrealizedPnlPct: 22.4 },
          { asset: 'THYAO', name: 'THYAO — Türk Hava Yolları', category: 'bist', currentValue: 50000, weightPct: 25, unrealizedPnl: 8500, unrealizedPnlPct: 20.5 },
          { asset: 'YLB', name: 'YLB — Yapı Kredi PPF', category: 'fund', currentValue: 30000, weightPct: 15, unrealizedPnl: 1200, unrealizedPnlPct: 4.2 }
        ],
        summary: { totalValue: 200000, totalUnrealizedPnl: 31700, totalUnrealizedPnlPct: 18.8 }
      })
    });
    assert.equal(xrayRes.status, 200);
    const xray = await xrayRes.json();
    assert.ok(xray.score >= 70 && xray.score <= 96);
    assert.equal(xray.allocation.gold, 60);
    assert.equal(xray.allocation.bist, 25);
    assert.equal(xray.allocation.fund, 15);
    assert.ok(xray.bullets.length >= 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Expanded BIST 100 catalog (50+ stocks) and /api/bist/detail/:symbol live depth & weekly range', async () => {
  const { server } = createAppServer({ startFeeds: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const bistRes = await fetch(`${baseUrl}/api/bist`);
    assert.equal(bistRes.status, 200);
    const bistData = await bistRes.json();
    assert.ok(bistData.stocks.length >= 50, `Expected >= 50 BIST stocks, got ${bistData.stocks.length}`);

    const detRes = await fetch(`${baseUrl}/api/bist/detail/THYAO`);
    assert.equal(detRes.status, 200);
    const d = await detRes.json();
    assert.equal(d.id, 'THYAO');
    assert.ok(d.prevClose > 0 && d.open > 0 && d.weekHigh >= d.weekLow && d.high52w >= d.low52w);
    assert.ok(d.fundamentals?.fk > 0 && d.fundamentals?.roe > 0 && d.fundamentals?.mcapBn > 0);
    assert.ok(d.orderBook?.bids?.length === 5 && d.orderBook?.asks?.length === 5);
    assert.ok(d.orderBook.buyPressurePct + d.orderBook.sellPressurePct === 100);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Economic Calendar API (/api/calendar) returns upcoming TCMB/TÜİK/Fed events and integrates into Ali Cahit', async () => {
  const { server } = createAppServer({ startFeeds: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const calRes = await fetch(`${baseUrl}/api/calendar?limit=6`);
    assert.equal(calRes.status, 200);
    const cal = await calRes.json();
    assert.ok(cal.events.length >= 4);
    assert.ok(cal.nextCritical?.title);
    assert.equal(typeof cal.nextCritical.daysLeft, 'number');

    const advRes = await fetch(`${baseUrl}/api/advisor/analyze?symbol=GRAM24&intent=buy`);
    assert.equal(advRes.status, 200);
    const adv = await advRes.json();
    assert.ok(adv.upcomingCalendar?.nextCritical);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('simulateCapitalPlan gives equal-access 5-instrument comparison and risk-based allocation across all budgets', () => {
  assert.deepEqual(CAPITAL_TIERS, [1000, 100000, 5000000]);
  const amounts = [1000, 25000, 100000, 5000000];
  const risks = ['cautious', 'balanced', 'growth'];

  for (const riskProfile of risks) {
    let refWeights = null;
    for (const amountTry of amounts) {
      const plan = simulateCapitalPlan({
        amountTry,
        riskProfile,
        horizonDays: 90,
        quotesMap: MOCK_QUOTES,
        ppfMonthlyReturnPct: 3.4,
        depositAnnualRatePct: 39,
        avgBankSpreadPct: 1.5
      });

      assert.equal(plan.riskProfile, riskProfile);
      assert.ok(plan.strategyLabel.length > 0);
      assert.ok(!/yönetici|başlangıç ölçeği|varlık yönetimi/i.test(plan.strategyLabel));
      assert.ok(!/yönetici|başlangıç ölçeği|varlık yönetimi/i.test(plan.strategyNote));
      assert.equal(plan.totalTry, amountTry);
      assert.equal(plan.horizonDays, 90);
      assert.ok(Number.isFinite(plan.estimatedNetReturnTry) && plan.estimatedNetReturnTry > 0);
      assert.ok(Number.isFinite(plan.estimatedFinalTry) && plan.estimatedFinalTry > amountTry);
      assert.ok(Number.isFinite(plan.bsmvCostTry) && plan.bsmvCostTry >= 0);
      assert.ok(Number.isFinite(plan.bankSpreadCostTry) && plan.bankSpreadCostTry >= 0);

      // Equal access: identical weights for 1.000 TL and 5.000.000 TL at the same risk profile
      const currentWeights = plan.buckets.map((b) => b.weightPct);
      if (!refWeights) refWeights = currentWeights;
      assert.deepEqual(currentWeights, refWeights, `Expected equal weights across budgets for ${riskProfile}`);

      const weightSum = currentWeights.reduce((s, w) => s + w, 0);
      assert.equal(weightSum, 100, `Expected weight sum 100 for ${amountTry}/${riskProfile}, got ${weightSum}`);

      // 5-instrument comparison + clear recommendation
      assert.equal(plan.instrumentComparison.length, 5);
      assert.ok(plan.recommendedInstrument && plan.recommendedInstrument.isRecommended);
      for (const comp of plan.instrumentComparison) {
        assert.ok(Number.isFinite(comp.estNetReturnTry) && comp.estNetReturnTry > 0);
        assert.ok(Number.isFinite(comp.estFinalTry) && comp.estFinalTry > amountTry);
      }

      for (const b of plan.buckets) {
        assert.ok(Number.isFinite(b.amountTry) && b.amountTry >= 0);
        assert.ok(Number.isFinite(b.estReturnTry) && b.estReturnTry >= 0);
        if (b.id === 'gold' && b.weightPct > 0) {
          assert.ok(Number.isFinite(b.units) && b.units > 0);
        }
      }
    }
  }

  // Defensive edge cases: explicit quotesMap: null and sub-1-day horizonDays
  const edgePlan = simulateCapitalPlan({ amountTry: 100000, quotesMap: null, horizonDays: 0.4 });
  assert.equal(edgePlan.riskProfile, 'balanced');
  assert.equal(edgePlan.totalTry, 100000);
  assert.equal(edgePlan.horizonDays, 1);
  assert.equal(
    edgePlan.buckets.reduce((s, b) => s + b.weightPct, 0),
    100
  );
  assert.ok(Number.isFinite(edgePlan.estimatedNetReturnTry) && edgePlan.estimatedNetReturnTry > 0);
  assert.ok(Number.isFinite(edgePlan.estimatedFinalTry) && edgePlan.estimatedFinalTry > 100000);
  for (const b of edgePlan.buckets) {
    assert.equal(b.units, null);
  }
});

test('computeSpreadCostTry handles valid & invalid inputs and branding metadata is clean', () => {
  assert.equal(computeSpreadCostTry(1000, 1.5), 15);
  assert.equal(computeSpreadCostTry(100000, 1.4), 1400);
  assert.equal(computeSpreadCostTry(5000000, 1.2), 60000);
  assert.equal(computeSpreadCostTry(0, 1.5), 0);
  assert.equal(computeSpreadCostTry(-5000, 1.5), 0);
  assert.equal(computeSpreadCostTry(100000, -1), 0);
  assert.equal(computeSpreadCostTry(NaN, 1.5), 0);

  const manifestText = readFileSync(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8');
  const pkgText = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  assert.ok(!/harem|fintables|yönetici/i.test(manifestText), 'manifest.webmanifest must not contain third-party names or Yönetici');
  assert.ok(!/harem|fintables|yönetici/i.test(pkgText), 'package.json must not contain third-party names or Yönetici');
});

test('TEFAS lookup resolves YFBL1/YLB at official price and calculatePortfolio values unlisted custom assets safely', async () => {
  const { server } = createAppServer({ startFeeds: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const res = await fetch(`${base}/api/tefas/lookup/YFBL1`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.found, true);
    assert.equal(data.fund.code, 'YFBL1');
    assert.ok(Math.abs(data.fund.unitPrice - 2.024708) < 0.01, `Expected YFBL1 ~2.024708, got ${data.fund.unitPrice}`);

    const ylbRes = await fetch(`${base}/api/tefas/lookup/YLB`);
    assert.equal(ylbRes.status, 200);
    const ylbData = await ylbRes.json();
    assert.equal(ylbData.found, true);
    assert.equal(ylbData.fund.code, 'YLB');
    assert.equal(ylbData.fund.unitPrice, data.fund.unitPrice);

    const dateRes = await fetch(`${base}/api/price-on-date?asset=YFBL1&date=2026-08-20`);
    assert.equal(dateRes.status, 200);
    const dateData = await dateRes.json();
    assert.equal(dateData.asset, 'YFBL1');
    assert.ok(dateData.price > 1.7 && dateData.price < 2.0, `Expected Aug 2026 price ~1.82, got ${dateData.price}`);

    const missingRes = await fetch(`${base}/api/tefas/lookup/NONEXISTENT99`);
    assert.equal(missingRes.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // Verify user's real 2 lots (112,934 + 66,503 = 179,437 shares) at official YLB price (~363,308 TL)
  const ylbQuotes = { YLB: { id: 'YLB', name: 'YLB', shortName: 'YLB', category: 'fund', currency: 'TRY', unit: 'pay', buy: 2.024708, sell: 2.024708, changePct: 0.1 } };
  const ylbPort = calculatePortfolio(
    [
      { asset: 'YLB', side: 'buy', qty: 112934, unitPrice: 1.82, date: '2026-08-20', includeBsmv: false },
      { asset: 'YLB', side: 'buy', qty: 66503, unitPrice: 1.82, date: '2026-08-20', includeBsmv: false }
    ],
    ylbQuotes,
    'buy'
  );
  assert.equal(ylbPort.holdings[0].qty, 179437);
  assert.ok(Math.abs(ylbPort.summary.totalValue - 363307.53) < 2, `Expected ~363307.53, got ${ylbPort.summary.totalValue}`);

  // Custom unlisted asset with no live feed quote falls back safely to avgCost (never 0 / -100% loss)
  const { holdings, summary } = calculatePortfolio(
    [{ asset: 'OZELPPF9', side: 'buy', qty: 1000, unitPrice: 2.5, date: '2026-11-01', includeBsmv: false }],
    {},
    'buy'
  );
  assert.equal(holdings.length, 1);
  assert.equal(holdings[0].asset, 'OZELPPF9');
  assert.equal(holdings[0].isCustom, true);
  assert.equal(holdings[0].livePrice, 2.5);
  assert.equal(holdings[0].currentValue, 2500);
  assert.equal(holdings[0].unrealizedPnl, 0);
  assert.equal(summary.totalValue, 2500);
});



test('Cloud account sync: sign in, push/pull portfolio, multi-device LWW and union merge', async () => {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k)
  };
  const db = new Map();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
    if (u.includes('/auth/v1/token?grant_type=password')) {
      const body = JSON.parse(init.body);
      if (body.password !== 'secret1') return json({ msg: 'Invalid login credentials' }, 400);
      return json({ access_token: 'tok', refresh_token: 'ref', expires_in: 3600, user: { id: 'u1', email: body.email } });
    }
    if (u.includes('/rest/v1/portfolios')) {
      assert.equal(init.headers.Authorization, 'Bearer tok');
      if ((init.method || 'GET') === 'POST') {
        const row = JSON.parse(init.body);
        db.set(row.user_id, row);
        return new Response(null, { status: 201 });
      }
      const row = db.get('u1');
      return json(row ? [{ data: row.data, updated_at: row.updated_at }] : []);
    }
    return realFetch(url, init);
  };
  try {
    const cloud = await import('../public/js/cloud.js?t=' + Date.now());
    cloud.setCloudConfig({ supabaseUrl: 'https://x.supabase.co', supabaseAnonKey: 'anon' });
    assert.equal(cloud.isCloudConfigured(), true);
    await assert.rejects(() => cloud.signIn('a@b.com', 'wrong'), /Invalid login/);
    assert.equal(cloud.translateAuthError('Invalid login credentials'), 'E-posta veya şifre hatalı.');
    await cloud.signIn('a@b.com', 'secret1');
    assert.equal(cloud.getCloudUser().email, 'a@b.com');

    assert.equal(await cloud.pullCloudDoc(), null);
    const doc = { portfolio: [{ id: 't1', asset: 'EURTRY', side: 'buy', qty: 2630, unitPrice: 50, date: '2026-12-01' }], customAssets: [], goal: 500000 };
    await cloud.pushCloudDoc(doc);
    const pulled = await cloud.pullCloudDoc();
    assert.equal(pulled.data.portfolio[0].qty, 2630);

    const merged = cloud.mergeDocs(
      { portfolio: [{ id: 't2', asset: 'GRAM24', qty: 5 }, { id: 't1', asset: 'EURTRY', qty: 1 }], customAssets: [{ code: 'X1' }] },
      pulled.data
    );
    assert.deepEqual(merged.portfolio.map((t) => t.id).sort(), ['t1', 't2']);
    assert.equal(merged.portfolio.find((t) => t.id === 't1').qty, 2630);
    assert.equal(merged.customAssets.length, 1);

    cloud.signOut();
    assert.equal(cloud.getCloudUser(), null);
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.localStorage;
  }
});

test('/api/config exposes only public Supabase settings (null when not configured)', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_ANON_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  const { server } = createAppServer({ startFeeds: false });
  await new Promise((r) => server.listen(0, r));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    let cfg = await (await fetch(`${base}/api/config`)).json();
    assert.equal(cfg.supabaseUrl, null);
    process.env.SUPABASE_URL = 'https://abc.supabase.co/';
    process.env.SUPABASE_ANON_KEY = 'anon-key';
    cfg = await (await fetch(`${base}/api/config`)).json();
    assert.equal(cfg.supabaseUrl, 'https://abc.supabase.co');
    assert.equal(cfg.supabaseAnonKey, 'anon-key');
  } finally {
    server.close();
    if (prevUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.SUPABASE_ANON_KEY; else process.env.SUPABASE_ANON_KEY = prevKey;
  }
});

test('Portfolio add-more lots: weighted average cost, unrealized & realized P/L stay exact (EUR, USD, gold)', () => {
  const quotes = {
    EURTRY: { id: 'EURTRY', currency: 'TRY', category: 'fx', buy: 54, sell: 54.5, unit: 'EUR' },
    USDTRY: { id: 'USDTRY', currency: 'TRY', category: 'fx', buy: 50, sell: 50.4, unit: 'USD' },
    GRAM24: { id: 'GRAM24', currency: 'TRY', category: 'gold', buy: 6000, sell: 6100, unit: 'gr' }
  };
  const tx = [
    { id: '1', asset: 'EURTRY', side: 'buy', qty: 1000, unitPrice: 50, date: '2026-10-01' },
    { id: '2', asset: 'EURTRY', side: 'buy', qty: 500, unitPrice: 52, date: '2026-11-01' },
    { id: '3', asset: 'USDTRY', side: 'buy', qty: 100, unitPrice: 48, date: '2026-10-01' },
    { id: '4', asset: 'GRAM24', side: 'buy', qty: 10, unitPrice: 5800, date: '2026-10-01' },
    { id: '5', asset: 'GRAM24', side: 'sell', qty: 4, unitPrice: 6000, date: '2026-12-01' }
  ];
  const { holdings, summary } = calculatePortfolio(tx, quotes, 'buy');
  const eur = holdings.find((h) => h.asset === 'EURTRY');
  assert.equal(eur.qty, 1500);
  assert.ok(Math.abs(eur.avgCost - 50.6667) < 0.001);
  assert.equal(eur.currentValue, 1500 * 54);
  assert.ok(Math.abs(eur.unrealizedPnl - (81000 - 76000)) < 1e-6);
  const gold = holdings.find((h) => h.asset === 'GRAM24');
  assert.equal(gold.qty, 6);
  assert.ok(Math.abs(summary.totalRealizedPnl - 4 * (6000 - 5800)) < 1e-6);
  assert.ok(Math.abs(summary.totalUnrealizedPnl - holdings.reduce((a, h) => a + h.unrealizedPnl, 0)) < 1e-6);
});

test('Ali Cahit Asistan: wedding gold buy question with "düşerse bekleyeyim" resolves as buy and returns plain-Turkish simpleAnswer', async () => {
  const { server } = createAppServer({ startFeeds: false });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const q = encodeURIComponent('Düğün için gram altın alacağım bu hafta düşer mi yükselir mi yükselirse hemen alayım düşerse bekleyeyim');
    const res = await fetch(`${base}/api/advisor/analyze?symbol=GRAM24&q=${q}`);
    assert.equal(res.status, 200);
    const report = await res.json();
    assert.equal(report.intent, 'buy');
    assert.ok(report.simpleAnswer && typeof report.simpleAnswer.badge === 'string' && report.simpleAnswer.badge.length > 4);
    assert.ok(typeof report.simpleAnswer.shortSummary === 'string' && report.simpleAnswer.shortSummary.length > 20);
    assert.ok(Array.isArray(report.simpleAnswer.plainWhy) && report.simpleAnswer.plainWhy.length >= 3);
    assert.ok(!report.disclaimer.includes('YZ'));
  } finally {
    server.close();
  }
});

test('Portfolio duration (days), per-lot individual buy gains, and proportional partial-sale realized P/L', () => {
  const quotes = {
    EURTRY: { buy: 56, sell: 56.2, name: 'Euro', shortName: 'EUR/TRY', category: 'fx', unit: 'EUR', changePct: 0.4 }
  };
  const nowMs = Date.parse('2026-12-17T00:00:00Z');
  const tx = [
    { id: 'b1', asset: 'EURTRY', side: 'buy', qty: 100, unitPrice: 50, date: '2026-11-17' }, // 30 days ago
    { id: 'b2', asset: 'EURTRY', side: 'buy', qty: 100, unitPrice: 54, date: '2026-12-12' }, // 5 days ago
    { id: 's1', asset: 'EURTRY', side: 'sell', qty: 50, unitPrice: 56, date: '2026-12-15' } // sells 25% of 200 EUR
  ];
  const { holdings, summary, txBreakdown } = calculatePortfolio(tx, quotes, 'buy', nowMs);
  assert.equal(summary.portfolioDays, 30);
  assert.equal(summary.firstBuyDate, '2026-11-17');

  // Sale s1 sold 50/200 = 25% at 56 vs avgCost 52 -> realized profit ONLY on sold 50 EUR = +200 TL
  assert.equal(summary.realizedEvents.length, 1);
  assert.ok(Math.abs(summary.realizedEvents[0].soldRatioPct - 25) < 1e-6);
  assert.ok(Math.abs(summary.realizedEvents[0].realizedPnl - 200) < 1e-6);
  assert.ok(Math.abs(txBreakdown.s1.realizedPnl - 200) < 1e-6);
  assert.ok(Math.abs(txBreakdown.s1.soldRatioPct - 25) < 1e-6);

  // Remaining 150 EUR: Lot 1 (75 EUR @ 50 -> +450 TL in 30d), Lot 2 (75 EUR @ 54 -> +150 TL in 5d)
  const eur = holdings.find((h) => h.asset === 'EURTRY');
  assert.equal(eur.qty, 150);
  assert.equal(eur.holdingDays, 30);
  assert.equal(eur.lots.length, 2);
  assert.equal(txBreakdown.b1.holdingDays, 30);
  assert.ok(Math.abs(txBreakdown.b1.pnl - 450) < 1e-6);
  assert.equal(txBreakdown.b2.holdingDays, 5);
  assert.ok(Math.abs(txBreakdown.b2.pnl - 150) < 1e-6);
  assert.ok(Math.abs(txBreakdown.b1.pnl + txBreakdown.b2.pnl - eur.unrealizedPnl) < 1e-6);
  assert.ok(Math.abs(summary.totalNetPnl - 800) < 1e-6); // 600 unrealized + 200 realized
  assert.ok(Math.abs(summary.dailyAvgPnl - 800 / 30) < 1e-6);
});

test('Portfolio FIFO vs Weighted Average cost method and %17.5 TEFAS stopaj after-tax net return', () => {
  const quotes = {
    YLB: { buy: 2.4, sell: 2.4, name: 'Yapı Kredi PPF', shortName: 'YLB', category: 'fund', unit: 'pay', stopajPct: 17.5, changePct: 0.1 },
    IIH: { buy: 30, sell: 30, name: 'İstanbul Hisse Fonu', shortName: 'IIH', category: 'fund', unit: 'pay', stopajPct: 0, changePct: 0.5 }
  };
  const nowMs = Date.parse('2026-12-17T00:00:00Z');
  const tx = [
    { id: 'f1', asset: 'YLB', side: 'buy', qty: 1000, unitPrice: 2.0, date: '2026-10-01' },
    { id: 'f2', asset: 'YLB', side: 'buy', qty: 1000, unitPrice: 2.2, date: '2026-11-15' },
    { id: 'fs1', asset: 'YLB', side: 'sell', qty: 1000, unitPrice: 2.4, date: '2026-12-10' },
    { id: 'h1', asset: 'IIH', side: 'buy', qty: 100, unitPrice: 25, date: '2026-11-01' }
  ];

  const avgRes = calculatePortfolio(tx, quotes, 'buy', nowMs, 'avg');
  const fifoRes = calculatePortfolio(tx, quotes, 'buy', nowMs, 'fifo');

  // Weighted Average: sold 1000 @ 2.4 vs avgCost 2.1 -> gross realized = +300 TL, stopaj 17.5% = 52.5 TL, net = 247.5 TL
  assert.ok(Math.abs(avgRes.summary.totalRealizedPnl - 300) < 1e-6);
  assert.ok(Math.abs(avgRes.summary.totalRealizedStopaj - 52.5) < 1e-6);
  assert.ok(Math.abs(avgRes.summary.totalNetRealizedAfterStopaj - 247.5) < 1e-6);

  // FIFO: sold first lot (1000 @ 2.0) @ 2.4 -> gross realized = +400 TL, stopaj 17.5% = 70 TL, net = 330 TL
  // Remaining YLB is strictly second lot (1000 @ 2.2) -> unrealized = +200 TL, stopaj = 35 TL, net = 165 TL
  assert.equal(fifoRes.summary.costMethod, 'fifo');
  assert.ok(Math.abs(fifoRes.summary.totalRealizedPnl - 400) < 1e-6);
  assert.ok(Math.abs(fifoRes.summary.totalRealizedStopaj - 70) < 1e-6);
  assert.ok(Math.abs(fifoRes.summary.totalNetRealizedAfterStopaj - 330) < 1e-6);
  const ylbFifo = fifoRes.holdings.find((h) => h.asset === 'YLB');
  assert.ok(Math.abs(ylbFifo.avgCost - 2.2) < 1e-6);
  assert.ok(Math.abs(ylbFifo.unrealizedPnl - 200) < 1e-6);
  assert.ok(Math.abs(ylbFifo.estimatedStopaj - 35) < 1e-6);
  assert.ok(Math.abs(ylbFifo.netUnrealizedPnl - 165) < 1e-6);

  // IIH is Hisse Yoğun -> 0% stopaj
  const iih = fifoRes.holdings.find((h) => h.asset === 'IIH');
  assert.equal(iih.stopajPct, 0);
  assert.equal(iih.estimatedStopaj, 0);
  assert.equal(iih.netUnrealizedPnl, iih.unrealizedPnl);

  // Auto mode: TEFAS fund (YLB) uses GVK Geçici 67 FIFO (+400), while FX (EURTRY) uses Weighted Average (+200)
  const mixedQuotes = {
    ...quotes,
    EURTRY: { buy: 56, sell: 56.2, name: 'Euro', shortName: 'EUR/TRY', category: 'fx', unit: 'EUR', changePct: 0.2 }
  };
  const mixedTx = [
    ...tx,
    { id: 'e1', asset: 'EURTRY', side: 'buy', qty: 100, unitPrice: 50, date: '2026-10-01' },
    { id: 'e2', asset: 'EURTRY', side: 'buy', qty: 100, unitPrice: 54, date: '2026-11-15' },
    { id: 'es1', asset: 'EURTRY', side: 'sell', qty: 50, unitPrice: 56, date: '2026-12-10' }
  ];
  const autoRes = calculatePortfolio(mixedTx, mixedQuotes, 'buy', nowMs, 'auto');
  assert.ok(Math.abs(autoRes.txBreakdown.fs1.realizedPnl - 400) < 1e-6); // Fund -> FIFO
  assert.ok(Math.abs(autoRes.txBreakdown.es1.realizedPnl - 200) < 1e-6); // FX -> Weighted Avg
});

test('Portfolio 7-day (1H) return uses real TEFAS 1W rate (~2.523 TL on 363k YFBL1) instead of naive linear scaling', async () => {
  const { calculatePortfolioPeriodStats } = await import('../public/js/formatters.js');
  const quotes = {
    YFBL1: {
      buy: 2.030641,
      sell: 2.030641,
      name: 'Yapı Kredi PPF',
      shortName: 'YFBL1',
      category: 'fund',
      unit: 'pay',
      stopajPct: 17.5,
      return1w: 0.7,
      return1m: 2.9,
      return1y: 44.71
    }
  };
  const nowMs = Date.parse('2026-12-17T00:00:00Z');
  // 178,761 units * 2.030641 ≈ 363,000 TL, bought 119 days ago (even if user entered near-current unit price!)
  const tx = [{ id: 'y1', asset: 'YFBL1', side: 'buy', qty: 178761, unitPrice: 2.01, date: '2026-08-20' }];
  const { holdings, summary } = calculatePortfolio(tx, quotes, 'buy', nowMs);
  const w7 = calculatePortfolioPeriodStats({ holdings, summary, quotesMap: quotes, period: '7', nowMs });
  // Real 7-day gross gain on 363,000 TL at +0.70%/week ≈ 2,523 TL (net after 17.5% stopaj ≈ 2,082 TL)
  assert.ok(w7.grossPnl > 2400 && w7.grossPnl < 2650, `Expected ~2523 TL, got ${w7.grossPnl}`);
  assert.ok(w7.afterStopajPnl > 2000 && w7.afterStopajPnl < 2200, `Expected ~2082 TL net, got ${w7.afterStopajPnl}`);
  assert.equal(w7.effectiveDays, 7);
});

test('Ali Cahit answers YFBL1/YKB 60k 10-day credit card on user fund & 1 adet Çeyrek Altın wedding without split-buy', async () => {
  const { server } = createAppServer({ startFeeds: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    // 1) YFBL1 / YKB 60 bin TL 10 günlük kredi kartı borcu + kullanıcı portföyünde YFBL1 mevcut
    const r1 = await fetch(`${baseUrl}/api/advisor/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: 'GRAM24',
        intent: 'compare',
        q: 'Yfbl1 ykb para piyasası fonu alarak 60 binlira kart borcumu 10 günlük kredi kartının borcunu son günde yapmak bana ne kwzandırır.',
        userContext: {
          preferredBank: 'Yapı Kredi',
          totalPortfolioTry: 363000,
          portfolio: [{ id: 'YFBL1', name: 'Yapı Kredi PPF (YFBL1)', valueTry: 363000, qty: 178761 }],
          favorites: ['YFBL1', 'GRAM24']
        }
      })
    });
    assert.equal(r1.status, 200);
    const d1 = await r1.json();
    assert.equal(d1.intent, 'fund');
    assert.equal(d1.fundRecommendation?.requestedFund?.fund?.code, 'YFBL1');
    assert.equal(d1.fundRecommendation?.inUserPortfolio, true);
    assert.ok(d1.simpleAnswer.badge.includes('YFBL1'), `Expected YFBL1 badge, got: ${d1.simpleAnswer.badge}`);
    assert.ok(d1.simpleAnswer.shortSummary.includes('60.000'), `Expected 60.000 TL in answer: ${d1.simpleAnswer.shortSummary}`);
    assert.ok(d1.simpleAnswer.shortSummary.includes('10 gün'), `Expected 10 gün in answer: ${d1.simpleAnswer.shortSummary}`);
    assert.ok(d1.simpleAnswer.shortSummary.includes('YFBL1'), `Expected YFBL1 in answer: ${d1.simpleAnswer.shortSummary}`);
    assert.ok(d1.simpleAnswer.shortSummary.includes('portföyünde'), `Expected portfolio awareness: ${d1.simpleAnswer.shortSummary}`);

    // 2) İki hafta sonra düğün + bir adet çeyrek altın -> CEYREK çözülmeli, "2–3 parçaya böl" DEMEMELİ
    const r2 = await fetch(`${baseUrl}/api/advisor/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: 'GRAM24',
        intent: 'buy',
        q: 'İki hafta sonra düğüne gideceğim. Arkadaşıma bir adet çeyrek altın alacağım. Altını en kısa sürede mi alayım yoksa düşer mi',
        userContext: {
          preferredBank: 'Yapı Kredi',
          totalPortfolioTry: 363000,
          portfolio: [{ id: 'YFBL1', name: 'Yapı Kredi PPF', valueTry: 363000 }],
          favorites: ['CEYREK']
        }
      })
    });
    assert.equal(r2.status, 200);
    const d2 = await r2.json();
    assert.equal(d2.symbol, 'CEYREK', `Expected CEYREK, got ${d2.symbol}`);
    assert.ok(d2.name.toLowerCase().includes('çeyrek'), `Expected Çeyrek in name, got ${d2.name}`);
    assert.ok(
      !d2.simpleAnswer.shortSummary.includes('parçaya böl') && !d2.simpleAnswer.shortSummary.includes('yarısını'),
      `Single Çeyrek must NEVER say split into pieces: ${d2.simpleAnswer.shortSummary}`
    );
    assert.ok(
      d2.simpleAnswer.shortSummary.includes('10:00–17:00') || d2.simpleAnswer.shortSummary.includes('hafta içi'),
      `Expected real-world senior advisor weekday spread advice: ${d2.simpleAnswer.shortSummary}`
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Ali Cahit auto-detects Tüpraş -> TUPRS with 15dk–200g Borsa Uzmanı analysis & distinguishes YKBNK stock vs YFBL1 fund', async () => {
  const { server } = createAppServer({ startFeeds: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    // 1) Tüpraş hisse senedi -> TUPRS + 15dk/1s/4s + 7g/15g/30g + SMA50/100/200 + F/K, PD/DD, Temettü
    const r1 = await fetch(`${baseUrl}/api/advisor/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: 'GRAM24',
        intent: 'buy',
        q: 'Tüpraş hisse senedi hakkında yorum yap, kısa ve uzun vadede alınır mı?'
      })
    });
    assert.equal(r1.status, 200);
    const d1 = await r1.json();
    assert.equal(d1.symbol, 'TUPRS', `Expected TUPRS, got ${d1.symbol}`);
    assert.equal(d1.category, 'bist');
    assert.ok(d1.simpleAnswer.badge.includes('TUPRS'), `Expected TUPRS badge: ${d1.simpleAnswer.badge}`);
    assert.ok(d1.simpleAnswer.subjectLabel.includes('TUPRS'), `Expected TUPRS subjectLabel: ${d1.simpleAnswer.subjectLabel}`);
    assert.ok(d1.multiTimeframe?.intraday?.m15 && d1.multiTimeframe?.movingAverages?.sma200 > 0);
    const whyJoined = (d1.simpleAnswer.plainWhy || []).join(' ');
    assert.ok(whyJoined.includes('15dk') && whyJoined.includes('4 Saat'), `Expected 15dk/4 Saat in plainWhy: ${whyJoined}`);
    assert.ok(whyJoined.includes('SMA50') && whyJoined.includes('SMA100') && whyJoined.includes('SMA200'), `Expected SMA50/100/200: ${whyJoined}`);
    assert.ok(whyJoined.includes('F/K') && whyJoined.includes('Temettü'), `Expected fundamentals: ${whyJoined}`);

    // 2) Yapı Kredi hissesi -> YKBNK (NOT YFBL1 fund!)
    const r2 = await fetch(`${baseUrl}/api/advisor/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: 'GRAM24',
        intent: 'buy',
        q: 'Yapı Kredi hissesi alınır mı?'
      })
    });
    assert.equal(r2.status, 200);
    const d2 = await r2.json();
    assert.equal(d2.symbol, 'YKBNK', `Expected YKBNK for bank stock question, got ${d2.symbol}`);
    assert.notEqual(d2.intent, 'fund');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Ali Cahit QA stress-test suite: 10d allocation, 1k/5M plans, Katılım filter, portfolio review, silver, BIST compare/sell', async () => {
  const { server } = createAppServer({ startFeeds: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const userContext = {
    preferredBank: 'Yapı Kredi',
    totalPortfolioTry: 508000,
    portfolio: [
      { id: 'YFBL1', name: 'Yapı Kredi PPF (YFBL1)', valueTry: 363000, qty: 178761 },
      { id: 'EURTRY', name: 'Euro', valueTry: 145000, qty: 2630 }
    ],
    favorites: ['YFBL1', 'GRAM24', 'TUPRS']
  };
  const ask = async (q, intent = 'compare') => {
    const r = await fetch(`${base}/api/advisor/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'GRAM24', intent, q, userContext })
    });
    assert.equal(r.status, 200);
    return r.json();
  };
  try {
    // 1) Short-horizon (10d) general investment question -> routes to PPF (YFBL1 from portfolio)
    const d10 = await ask('60 binliramı 10 gün nerede yatrıı yapmalıyım');
    assert.equal(d10.intent, 'fund');
    assert.ok(d10.simpleAnswer.shortSummary.includes('60.000') && d10.simpleAnswer.shortSummary.includes('YFBL1'));

    // 2) 1.000 TL & 5.000.000 TL low-risk allocation plans
    const d1k = await ask('1000 TL ile neye yatırım yapmalıyım');
    assert.ok(d1k.simpleAnswer.subjectLabel.includes('1.000'));
    const d5m = await ask('5 milyon TL param var nereye yatırmalıyım riskim düşük olsun');
    assert.ok(d5m.simpleAnswer.badge.includes('DÜŞÜK RİSKLİ') && d5m.simpleAnswer.shortSummary.includes('5.000.000'));

    // 3) Faizsiz katılım fonu -> must pick a Katılım fund, NOT conventional YFBL1
    const dKat = await ask('Faizsiz katılım fonunda 100 bin TL 15 günde ne kazandırır');
    assert.equal(dKat.intent, 'fund');
    assert.ok(!dKat.simpleAnswer.badge.includes('YFBL1'), `Katılım query must not return conventional YFBL1: ${dKat.simpleAnswer.badge}`);
    assert.ok(dKat.simpleAnswer.shortSummary.toLowerCase().includes('katılım'));

    // 4) Portfolio review -> analyzes user's real holdings (508.000 TL, %71 YFBL1)
    const dPf = await ask('Portföyüm nasıl sence ne yapmalıyım');
    assert.ok(dPf.simpleAnswer.subjectLabel.includes('Portföy Röntgeni'));
    assert.ok(dPf.simpleAnswer.shortSummary.includes('508.000') && dPf.simpleAnswer.shortSummary.includes('%71'));

    // 5) BIST stock under compare tab (Garanti, Aselsan) & sell (THY)
    const dGaran = await ask('Garanti bankası hissesi nasıl', 'compare');
    assert.equal(dGaran.symbol, 'GARAN');
    assert.notEqual(dGaran.intent, 'compare');
    assert.ok(dGaran.simpleAnswer.shortSummary.includes('GARAN') && dGaran.simpleAnswer.shortSummary.includes('F/K'));

    const dThy = await ask('THY hissesi satayım mı bekleyeyim mi', 'compare');
    assert.equal(dThy.symbol, 'THYAO');
    assert.equal(dThy.intent, 'sell');
    assert.ok(dThy.simpleAnswer.badge.includes('THYAO'));

    // 6) Honest silver guidance (no fake 100 TL) & "bu hafta" = 7 gün on Tam Altın
    const dSilv = await ask('Gümüş alınır mı uzun vadede kazandırır mı');
    assert.ok(dSilv.simpleAnswer.subjectLabel.includes('Gümüş') && !dSilv.simpleAnswer.shortSummary.includes('100,00'));
    const dTam = await ask('1 adet tam altın alacağım bu hafta mı alayım bekleyeyim mi');
    assert.equal(dTam.symbol, 'TAM');
    assert.ok(dTam.simpleAnswer.shortSummary.includes('7 gün'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});







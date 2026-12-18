import { readFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import compression from 'compression';
import express from 'express';
import { WebSocketServer } from 'ws';
import { APP_VERSION, BSMV_RATE, BUILD_ID, HOST, PORT } from './config.js';
import { computeBankSpreads, getBankMicroBucket, getTurkeyMarketHours } from './banksFeed.js';
import { BistAndHistoryFeed, isValidHistorySymbol } from './bistFeed.js';
import { HaremFeed } from './haremFeed.js';
import { AliCahitAdvisor, analyzePortfolioXray, computeBestExecution } from './aliCahitAdvisor.js';
import { DepositRatesFeed } from './depositRatesFeed.js';
import { TefasFeed, calculateFundReturn, recommendBestLiquidFunds } from './tefasFeed.js';
import { getUpcomingEconomicEvents } from './economicCalendar.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, '..', 'public');

const BANK_ANCHOR_IDS = new Set(['GRAM24', 'USDTRY', 'EURTRY']);
const MARKET_CACHE_TTL_MS = 500;
const WS_BROADCAST_THROTTLE_MS = 900;
const WS_MAX_BUFFERED_BYTES = 64 * 1024;
const WS_TERMINATE_BUFFERED_BYTES = 512 * 1024;

function toCompactQuoteDelta(q) {
  return {
    id: q.id,
    buy: q.buy,
    sell: q.sell,
    mid: q.mid,
    spread: q.spread,
    spreadPct: q.spreadPct,
    prevClose: q.prevClose,
    low: q.low,
    high: q.high,
    changePct: q.changePct,
    dir: q.dir,
    haremTime: q.haremTime ?? null,
    updatedAt: q.updatedAt
  };
}

export function createAppServer({ startFeeds = true } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(compression({ threshold: 512 }));
  app.use(express.json());

  // Stamp Service Worker once at server initialization (zero disk I/O per /sw.js request)
  const stampedSw = readFileSync(join(PUBLIC_DIR, 'sw.js'), 'utf8').replace(
    /__BUILD_ID__/g,
    `${APP_VERSION}-${BUILD_ID}`
  );

  let wss = null;
  const hasClients = () => Boolean(wss && wss.clients.size > 0);

  let marketJsonCache = null;
  let marketJsonCacheTs = 0;
  const invalidateMarketCache = () => {
    marketJsonCache = null;
    marketJsonCacheTs = 0;
  };

  const haremFeed = new HaremFeed({ hasClients });
  const bistFeed = new BistAndHistoryFeed(haremFeed, {
    hasClients,
    onUpdate: () => {
      invalidateMarketCache();
      broadcastTick([]);
    }
  });

  // Health check endpoint for Render & Docker
  // Public (non-secret) cloud-account config: Supabase URL + anon key (protected by Row Level Security)
  app.get('/api/config', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const supabaseUrl = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
    const supabaseAnonKey = String(process.env.SUPABASE_ANON_KEY || '');
    res.json(supabaseUrl && supabaseAnonKey ? { supabaseUrl, supabaseAnonKey } : { supabaseUrl: null, supabaseAnonKey: null });
  });

  app.get('/healthz', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      status: 'ok',
      service: 'piyasa-radar-pwa',
      version: APP_VERSION,
      buildId: BUILD_ID,
      uptimeSec: Math.round(process.uptime()),
      harem: haremFeed.getStatus(),
      wsClients: wss.clients.size
    });
  });

  // Version endpoint for Service Worker auto-update checks
  app.get('/api/version', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json({ version: APP_VERSION, buildId: BUILD_ID });
  });

  // Full live market snapshot (short-TTL serialized cache invalidated on feed updates)
  app.get('/api/market', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const now = Date.now();
    if (!marketJsonCache || now - marketJsonCacheTs >= MARKET_CACHE_TTL_MS) {
      const quotesMap = haremFeed.getQuotesMap();
      const session = getTurkeyMarketHours();
      marketJsonCache = JSON.stringify({
        version: APP_VERSION,
        buildId: BUILD_ID,
        bsmvRate: BSMV_RATE,
        status: haremFeed.getStatus(),
        session,
        quotes: haremFeed.getQuotesArray(),
        banks: {
          GRAM24: computeBankSpreads(quotesMap, 'GRAM24', false, session),
          USDTRY: computeBankSpreads(quotesMap, 'USDTRY', false, session),
          EURTRY: computeBankSpreads(quotesMap, 'EURTRY', false, session)
        },
        bist: bistFeed.getBistSnapshot(),
        serverTime: now
      });
      marketJsonCacheTs = now;
    }
    res.send(marketJsonCache);
  });

  // Live Turkish bank spreads endpoint
  app.get('/api/banks', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const asset = String(req.query.asset || 'GRAM24').toUpperCase();
    const includeBsmv = req.query.bsmv === '1' || req.query.bsmv === 'true';
    const data = computeBankSpreads(haremFeed.getQuotesMap(), asset, includeBsmv);
    res.json(data);
  });

  // BIST snapshot endpoint
  app.get('/api/bist', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.query.refresh === '1') {
      await bistFeed.refreshBist();
    }
    res.json(bistFeed.getBistSnapshot());
  });

  // BIST full live stock detail (open, prevClose, day/week/52w high-low, volume, fundamentals & 5-level order book)
  app.get('/api/bist/detail/:symbol', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const symbol = String(req.params.symbol || '').trim().toUpperCase();
    try {
      const detail = await bistFeed.getStockDetail(symbol, { allowNetwork: startFeeds });
      if (!detail) return res.status(404).json({ error: 'BIST hissesi bulunamadı', symbol });
      res.json(detail);
    } catch (err) {
      res.status(500).json({ error: 'Hisse detayı alınamadı', detail: err.message });
    }
  });

  // 1G / 1H / 1A / 1Y / 5Y historical chart endpoint
  app.get('/api/history/:symbol', async (req, res) => {
    const symbol = String(req.params.symbol || '').trim().toUpperCase();
    if (!isValidHistorySymbol(symbol)) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(400).json({ error: 'Geçersiz sembol', symbol });
    }
    res.setHeader('Cache-Control', 'public, max-age=20');
    const range = String(req.query.range || '1G').toUpperCase();
    try {
      const history = await bistFeed.getHistory(symbol, range);
      res.json(history);
    } catch (err) {
      res.status(500).json({ error: 'Grafik verisi alınamadı', detail: err.message });
    }
  });

  // TEFAS Yatırım Fonları Feed (T+0 / T+1 Liquid Funds & Stopaj Calculator)
  const tefasFeed = new TefasFeed();
  if (startFeeds) tefasFeed.start();

  // Ali Cahit — Senior Investment Advisor (5Y data + technicals + TR & World news + TEFAS)
  const aliCahit = new AliCahitAdvisor(haremFeed, bistFeed, tefasFeed);

  app.get('/api/advisor/news', async (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=120');
    try {
      const news = await aliCahit.getLiveNews({ allowNetwork: startFeeds });
      res.json(news);
    } catch (err) {
      res.status(500).json({ error: 'Haber akışı alınamadı', detail: err.message });
    }
  });

  const handleAdvisorAnalyze = async (payload, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const symbol = String(payload.symbol || 'GRAM24').trim().toUpperCase();
    if (!isValidHistorySymbol(symbol)) {
      return res.status(400).json({ error: 'Geçersiz sembol', symbol });
    }
    const intent = String(payload.intent || 'buy').trim().toLowerCase();
    const question = String(payload.q || payload.question || '').trim().slice(0, 320);
    const amount = payload.amount ? Number(payload.amount) : null;
    const days = payload.days ? Number(payload.days) : null;
    const targetDate = payload.targetDate ? String(payload.targetDate).trim().slice(0, 10) : null;
    const welcomeRate = payload.welcomeRate ? Number(payload.welcomeRate) : undefined;
    const followUpRate = payload.followUpRate ? Number(payload.followUpRate) : undefined;
    const welcomeDays = payload.welcomeDays ? Number(payload.welcomeDays) : undefined;
    const userContext = payload.userContext && typeof payload.userContext === 'object' ? payload.userContext : null;
    try {
      const report = await aliCahit.analyze({
        symbol,
        intent,
        question,
        amount,
        days,
        targetDate,
        welcomeRate,
        followUpRate,
        welcomeDays,
        userContext,
        allowNetwork: startFeeds
      });
      res.json(report);
    } catch (err) {
      res.status(500).json({ error: 'Ali Cahit analizi oluşturulamadı', detail: err.message });
    }
  };

  app.get('/api/advisor/analyze', (req, res) => handleAdvisorAnalyze(req.query || {}, res));
  app.post('/api/advisor/analyze', (req, res) => handleAdvisorAnalyze(req.body || {}, res));

  // Smart Execution Optimizer: Preferred Bank vs Best Bank vs Serbest Piyasa (Dövizci / Kapalıçarşı)
  app.get('/api/advisor/best-execution', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const asset = String(req.query.asset || 'GRAM24').trim().toUpperCase();
    const mode = String(req.query.mode || 'try').trim().toLowerCase();
    const defaultAmt = mode === 'unit' ? (asset === 'GRAM24' ? 10 : 100) : 5000;
    const amount = Number(req.query.amount || defaultAmt);
    const side = String(req.query.side || 'buy').trim().toLowerCase();
    const bank = String(req.query.bank || 'yapikredi').trim().toLowerCase();
    const result = computeBestExecution({
      quotesMap: haremFeed.getQuotesMap(),
      asset,
      amount,
      mode,
      side,
      preferredBankId: bank
    });
    if (!result) return res.status(400).json({ error: 'Karşılaştırma hesaplanamadı' });
    res.json(result);
  });

  // Live Turkish Bank Deposit Rates (Hoş Geldin + Devam / Yenileme)
  const depositRatesFeed = new DepositRatesFeed();

  app.get('/api/deposit-rates', async (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=300');
    try {
      const data = await depositRatesFeed.getRates({ allowNetwork: startFeeds });
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: 'Mevduat faiz oranları alınamadı', detail: err.message });
    }
  });

  // TEFAS Yatırım Fonları list & filter (T+0/T+1 liquid, PPF, Katılım, etc.)
  app.get('/api/tefas/funds', async (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=180');
    try {
      const category = String(req.query.category || 'all').trim().toLowerCase();
      const maxValor = req.query.maxValor !== undefined ? req.query.maxValor : null;
      const data = await tefasFeed.getFunds({ allowNetwork: startFeeds, category, maxValor });
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: 'TEFAS fon verileri alınamadı', detail: err.message });
    }
  });

  // On-demand TEFAS single-fund lookup (supports any TEFAS code not in seed list)
  app.get('/api/tefas/lookup/:code', async (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=180');
    try {
      const rawCode = String(req.params.code || '').trim().toUpperCase();
      if (!rawCode || rawCode.length < 2 || rawCode.length > 16) {
        return res.status(400).json({ error: 'Geçersiz fon kodu' });
      }
      const fund = await tefasFeed.lookupFund(rawCode, { allowNetwork: startFeeds });
      if (!fund) {
        return res.status(404).json({ found: false, code: rawCode, error: 'TEFAS verisi bulunamadı' });
      }
      return res.json({ found: true, fund });
    } catch (err) {
      return res.status(500).json({ error: 'Fon araması başarısız', detail: err.message });
    }
  });

  // TEFAS Fund Calculator: TL principal + days + fund code (or AUTO for best T+0/T+1 liquid fund)
  app.get('/api/tefas/calculate', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const code = String(req.query.code || 'AUTO').trim().toUpperCase();
      const amount = Number(req.query.amount || 40000);
      const days = Number(req.query.days || 11);
      const onlyKatilim = req.query.katilim === '1' || req.query.katilim === 'true';
      const maxValor = req.query.maxValor !== undefined ? Number(req.query.maxValor) : 1;

      const data = await tefasFeed.getFunds({ allowNetwork: startFeeds });
      const rec = recommendBestLiquidFunds({
        funds: data.funds,
        principal: amount,
        days,
        maxValorDays: Number.isFinite(maxValor) ? maxValor : 1,
        onlyKatilim,
        limit: 5
      });

      let selected = null;
      if (code === 'AUTO' || !code) {
        selected = rec.bestSameDay || rec.topFund;
      } else {
        const found = data.funds.find((f) => f.code === code) || (await tefasFeed.lookupFund(code, { allowNetwork: startFeeds }));
        if (!found) {
          return res.status(404).json({ error: 'Fon kodu bulunamadı', code });
        }
        selected = calculateFundReturn({ fund: found, principal: amount, days });
      }

      res.json({
        source: data.source,
        sourceLabel: data.sourceLabel,
        stopajNote: data.stopajNote,
        selected,
        bestSameDay: rec.bestSameDay,
        topFund: rec.topFund,
        alternatives: rec.alternatives
      });
    } catch (err) {
      res.status(500).json({ error: 'Fon getirisi hesaplanamadı', detail: err.message });
    }
  });

  // Historical Price Lookup by Date (Altın / Döviz / BIST / TEFAS) for Portfolio
  app.get('/api/price-on-date', async (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=120');
    try {
      const asset = String(req.query.asset || 'GRAM24').trim().toUpperCase();
      const requestedDate = String(req.query.date || new Date().toISOString().slice(0, 10)).trim().slice(0, 10);
      const targetTs = Date.parse(`${requestedDate}T12:00:00Z`);
      if (!Number.isFinite(targetTs)) {
        return res.status(400).json({ error: 'Geçersiz tarih formatı (YYYY-AA-GG)' });
      }
      const now = Date.now();
      const daysAgo = Math.max(0, Math.round((now - targetTs) / 86400000));

      // 1. Check TEFAS funds first (catalog + live single-fund lookup)
      const fund = await tefasFeed.lookupFund(asset, { allowNetwork: startFeeds });
      if (fund) {
        const official = startFeeds && daysAgo > 0 ? await tefasFeed.fetchFundPriceOnDate(fund.code, requestedDate) : null;
        const dailyRate = Math.pow(1 + (Number(fund.return1m) || 0) / 100, 1 / 30) - 1;
        const estPrice = daysAgo <= 0 ? fund.unitPrice : fund.unitPrice / Math.pow(1 + dailyRate, Math.min(daysAgo, 1825));
        const roundedPrice = Number((official ? official.price : estPrice).toFixed(5));
        const changeSincePct = roundedPrice > 0 ? Number((((fund.unitPrice - roundedPrice) / roundedPrice) * 100).toFixed(2)) : 0;
        return res.json({
          asset,
          category: 'fund',
          requestedDate,
          matchedDate: official ? official.date : requestedDate,
          price: roundedPrice,
          livePrice: fund.unitPrice,
          changeSincePct,
          estimated: !official && daysAgo > 0,
          source: official ? 'tefas-official' : 'tefas-history'
        });
      }

      // 2. Harem Gold/FX or BIST stock
      if (!isValidHistorySymbol(asset)) {
        return res.status(404).json({ error: 'Varlık bulunamadı', asset });
      }
      const range = daysAgo <= 25 ? '1A' : daysAgo <= 350 ? '1Y' : '5Y';
      const hist = await bistFeed.getHistory(asset, range);
      const pts = hist?.points || [];
      if (!pts.length) {
        return res.status(404).json({ error: 'Tarihsel fiyat verisi bulunamadı', asset });
      }

      let bestPt = pts[pts.length - 1];
      let bestDiff = Math.abs(bestPt.t - targetTs);
      for (const pt of pts) {
        const diff = Math.abs(pt.t - targetTs);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestPt = pt;
        }
      }

      const haremQ = haremFeed.getQuote(asset);
      const bistSnap = bistFeed.getBistSnapshot();
      const bistQ = bistSnap.stocks.concat(bistSnap.indices).find((b) => b.id === asset);
      const livePrice = haremQ ? haremQ.sell : bistQ ? bistQ.price : pts[pts.length - 1].v;
      const decimals = haremQ ? haremQ.decimals : 2;
      const price = Number(bestPt.v.toFixed(decimals));
      const changeSincePct = price > 0 ? Number((((livePrice - price) / price) * 100).toFixed(2)) : 0;

      return res.json({
        asset,
        category: haremQ ? haremQ.category : 'bist',
        requestedDate,
        matchedDate: new Date(bestPt.t).toISOString().slice(0, 10),
        price,
        livePrice: Number(livePrice.toFixed(decimals)),
        changeSincePct,
        source: hist.source || 'history'
      });
    } catch (err) {
      res.status(500).json({ error: 'Tarihteki fiyat getirilemedi', detail: err.message });
    }
  });

  // Ali Cahit AI Portfolio X-Ray Checkup
  app.post('/api/advisor/portfolio-xray', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const { holdings = [], summary = {} } = req.body || {};
      const report = analyzePortfolioXray({ holdings, summary });
      res.json(report);
    } catch (err) {
      res.status(500).json({ error: 'Portföy röntgeni oluşturulamadı', detail: err.message });
    }
  });

  // Critical Economic Calendar (TCMB PPK, TÜİK Enflasyon, Fed FOMC, US CPI/NFP)
  app.get('/api/calendar', (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=300');
    const limit = Math.max(1, Math.min(12, Number(req.query.limit) || 6));
    res.json(getUpcomingEconomicEvents({ limit }));
  });

  // Pre-stamped in-memory Service Worker for zero-I/O automatic updates on deploy
  app.get('/sw.js', (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Service-Worker-Allowed', '/');
    res.send(stampedSw);
  });

  // Strict cache policy: no-cache + ETag on unhashed JS/CSS to prevent SW precache stale-cache traps
  app.use(
    express.static(PUBLIC_DIR, {
      setHeaders(res, filePath) {
        if (filePath.endsWith('.html') || filePath.endsWith('.webmanifest')) {
          res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        } else if (filePath.includes('/icons/') || filePath.includes('\\icons\\')) {
          res.setHeader('Cache-Control', 'public, max-age=604800');
        } else if (filePath.endsWith('.js') || filePath.endsWith('.css')) {
          res.setHeader('Cache-Control', 'no-cache');
        } else {
          res.setHeader('Cache-Control', 'no-cache');
        }
      }
    })
  );

  // SPA fallback to index.html
  app.get('*', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    res.sendFile(join(PUBLIC_DIR, 'index.html'));
  });

  const server = http.createServer(app);
  wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: 16 * 1024,
    perMessageDeflate: {
      threshold: 1024
    }
  });

  let lastBroadcastBankBucket = getBankMicroBucket();
  let lastBroadcastBistFetch = bistFeed.lastBistFetch;

  const buildSnapshotPayload = () => {
    const now = Date.now();
    const quotesMap = haremFeed.getQuotesMap();
    const session = getTurkeyMarketHours();
    return JSON.stringify({
      type: 'snapshot',
      ts: now,
      serverTime: now,
      version: APP_VERSION,
      buildId: BUILD_ID,
      status: haremFeed.getStatus(),
      session,
      quotes: haremFeed.getQuotesArray(),
      banks: {
        GRAM24: computeBankSpreads(quotesMap, 'GRAM24', false, session),
        USDTRY: computeBankSpreads(quotesMap, 'USDTRY', false, session),
        EURTRY: computeBankSpreads(quotesMap, 'EURTRY', false, session)
      },
      bist: bistFeed.getBistSnapshot(),
      changedIds: []
    });
  };

  const buildTickPayload = (changedIds = []) => {
    const now = Date.now();
    const session = getTurkeyMarketHours();
    const compactQuotes = [];
    for (const id of changedIds) {
      const q = haremFeed.getQuote(id);
      if (q) compactQuotes.push(toCompactQuoteDelta(q));
    }

    const payload = {
      type: 'tick',
      ts: now,
      serverTime: now,
      changedIds,
      status: haremFeed.getStatus(),
      session,
      quotes: compactQuotes
    };

    const currentBankBucket = getBankMicroBucket(now);
    const bankAnchorChanged = changedIds.some((id) => BANK_ANCHOR_IDS.has(id));
    if (bankAnchorChanged || currentBankBucket !== lastBroadcastBankBucket) {
      const quotesMap = haremFeed.getQuotesMap();
      payload.banks = {
        GRAM24: computeBankSpreads(quotesMap, 'GRAM24', false, session),
        USDTRY: computeBankSpreads(quotesMap, 'USDTRY', false, session),
        EURTRY: computeBankSpreads(quotesMap, 'EURTRY', false, session)
      };
      lastBroadcastBankBucket = currentBankBucket;
    }

    if (bistFeed.lastBistFetch !== lastBroadcastBistFetch) {
      payload.bist = bistFeed.getBistSnapshot();
      lastBroadcastBistFetch = bistFeed.lastBistFetch;
    }

    return JSON.stringify(payload);
  };

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('error', () => {});
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    // If this is the first active client after idle, align delta baselines with the snapshot it receives
    if (wss.clients.size === 1) {
      lastBroadcastBankBucket = getBankMicroBucket();
      lastBroadcastBistFetch = bistFeed.lastBistFetch;
    }

    // Send initial full snapshot immediately
    if (ws.readyState === 1) {
      ws.send(buildSnapshotPayload());
    }

    ws.on('message', (msg) => {
      try {
        const parsed = JSON.parse(String(msg));
        if (parsed?.type === 'ping') {
          if (ws.readyState === 1 && ws.bufferedAmount < WS_MAX_BUFFERED_BYTES) {
            const now = Date.now();
            ws.send(JSON.stringify({ type: 'pong', ts: now, serverTime: now }));
          }
        }
      } catch {
        // ignore malformed frames
      }
    });
  });

  // Throttle live broadcasts smoothly (max ~1 msg/sec) while accumulating ALL changedIds across the window
  let lastBroadcast = 0;
  let pendingTimer = null;
  const pendingChangedIds = new Set();

  const broadcastTick = (changedIds = []) => {
    if (!wss || wss.clients.size === 0) return;

    for (const id of changedIds) {
      if (id) pendingChangedIds.add(id);
    }

    const now = Date.now();
    const flush = () => {
      lastBroadcast = Date.now();
      pendingTimer = null;
      const flushedIds = Array.from(pendingChangedIds);
      pendingChangedIds.clear();

      if (!wss || wss.clients.size === 0) return;

      const msg = buildTickPayload(flushedIds);
      for (const client of wss.clients) {
        if (client.readyState !== 1) continue;
        if (client.bufferedAmount >= WS_TERMINATE_BUFFERED_BYTES) {
          client.terminate();
          continue;
        }
        if (client.bufferedAmount >= WS_MAX_BUFFERED_BYTES) {
          continue;
        }
        client.send(msg);
      }
    };

    if (now - lastBroadcast >= WS_BROADCAST_THROTTLE_MS && !pendingTimer) {
      flush();
    } else if (!pendingTimer) {
      pendingTimer = setTimeout(flush, Math.max(0, WS_BROADCAST_THROTTLE_MS - (now - lastBroadcast)));
    }
  };

  haremFeed.on('update', ({ changedIds }) => {
    invalidateMarketCache();
    broadcastTick(changedIds);
  });
  haremFeed.on('status', () => {
    invalidateMarketCache();
    broadcastTick([]);
  });

  if (startFeeds) {
    haremFeed.start();
    bistFeed.start();
  }

  // Heartbeat to prune dead mobile sockets
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);

  server.on('close', () => {
    clearInterval(heartbeat);
    if (pendingTimer) clearTimeout(pendingTimer);
    pendingChangedIds.clear();
    haremFeed.stop();
    bistFeed.stop();
    tefasFeed.stop();
  });

  return { app, server, wss, haremFeed, bistFeed, tefasFeed };
}

// Start server when run directly
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { server } = createAppServer({ startFeeds: true });
  server.listen(PORT, HOST, () => {
    console.log(
      `[Piyasa Radar PWA] v${APP_VERSION} (${BUILD_ID}) listening on http://${HOST}:${PORT}`
    );
  });
}

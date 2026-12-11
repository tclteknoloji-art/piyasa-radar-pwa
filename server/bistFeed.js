import { getTurkeyMarketHours } from './banksFeed.js';
import { BIST_SYMBOLS, INSTRUMENTS, INSTRUMENT_BY_ID } from './config.js';

const YAHOO_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json'
};

const BIST_FETCH_CONCURRENCY = 4;
const BIST_ACTIVE_POLL_MS = 35000;
const BIST_IDLE_POLL_MS = 300000; // 5 min when market closed or no active WS clients
const MAX_HISTORY_CACHE_ENTRIES = 60;

export const VALID_HISTORY_SYMBOLS = new Set([
  ...INSTRUMENTS.map((i) => i.id),
  ...BIST_SYMBOLS.map((b) => b.id)
]);

export function isValidHistorySymbol(symbol) {
  return VALID_HISTORY_SYMBOLS.has(symbol);
}

async function runWithConcurrency(items, limit, worker) {
  const maxWorkers = Math.min(Math.max(1, limit), items.length);
  let cursor = 0;
  const runners = Array.from({ length: maxWorkers }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

async function fetchYahooChart(symbol, range, interval) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    symbol
  )}?range=${encodeURIComponent(range)}&interval=${encodeURIComponent(interval)}`;
  const res = await fetch(url, {
    headers: YAHOO_HEADERS,
    signal: AbortSignal.timeout(7000)
  });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status}`);
  const data = await res.json();
  const result = data?.chart?.result?.[0];
  if (!result) throw new Error('Empty Yahoo chart result');
  return result;
}

export class BistAndHistoryFeed {
  constructor(haremFeed, { hasClients = null, onUpdate = null, maxHistoryCacheEntries = MAX_HISTORY_CACHE_ENTRIES } = {}) {
    this.haremFeed = haremFeed;
    this.bistQuotes = new Map();
    this.lastBistFetch = 0;
    this.bistSource = 'seed';
    this.historyCache = new Map(); // key -> { ts, ttl, payload }
    this.historyInFlight = new Map(); // key -> Promise
    this.maxHistoryCacheEntries = maxHistoryCacheEntries;
    this.refreshTimer = null;
    this.refreshInFlight = null;
    this._running = false;
    this._hasClients = typeof hasClients === 'function' ? hasClients : () => true;
    this._onUpdate = typeof onUpdate === 'function' ? onUpdate : null;

    this._initSeedBist();
  }

  _initSeedBist() {
    const now = Date.now();
    for (const item of BIST_SYMBOLS) {
      const { price, prevClose, low, high, volume } = item.seed;
      const change = price - prevClose;
      const changePct = prevClose > 0 ? (change / prevClose) * 100 : 0;
      this.bistQuotes.set(item.id, {
        id: item.id,
        yahoo: item.yahoo,
        name: item.name,
        sector: item.sector,
        isIndex: Boolean(item.isIndex),
        fundamentals: item.fundamentals || null,
        price,
        prevClose,
        low,
        high,
        volume,
        change,
        changePct,
        updatedAt: now
      });
    }
  }

  _getNextPollDelayMs() {
    const session = getTurkeyMarketHours();
    return session.isBistOpen && this._hasClients() ? BIST_ACTIVE_POLL_MS : BIST_IDLE_POLL_MS;
  }

  _scheduleNextRefresh() {
    if (!this._running) return;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.refreshBist()
        .catch(() => {})
        .finally(() => this._scheduleNextRefresh());
    }, this._getNextPollDelayMs());
  }

  start() {
    this._running = true;
    this.refreshBist()
      .catch(() => {})
      .finally(() => this._scheduleNextRefresh());
  }

  stop() {
    this._running = false;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  async refreshBist() {
    if (this.refreshInFlight) return this.refreshInFlight;

    const now = Date.now();
    if (now - this.lastBistFetch < 15000) return this.getBistSnapshot();

    this.refreshInFlight = (async () => {
      let successCount = 0;
      await runWithConcurrency(BIST_SYMBOLS, BIST_FETCH_CONCURRENCY, async (item) => {
        try {
          const result = await fetchYahooChart(item.yahoo, '5d', '1d');
          const meta = result.meta || {};
          const price = Number(meta.regularMarketPrice);
          if (!Number.isFinite(price) || price <= 0) return;

          const prevClose = Number(meta.chartPreviousClose || meta.previousClose || price);
          const low = Number(meta.regularMarketDayLow || price);
          const high = Number(meta.regularMarketDayHigh || price);
          const volume = Number(meta.regularMarketVolume || 0);
          const change = price - prevClose;
          const changePct = prevClose > 0 ? (change / prevClose) * 100 : 0;

          this.bistQuotes.set(item.id, {
            id: item.id,
            yahoo: item.yahoo,
            name: item.name,
            sector: item.sector,
            isIndex: Boolean(item.isIndex),
            price,
            prevClose,
            low,
            high,
            volume,
            change,
            changePct,
            updatedAt: Date.now()
          });
          successCount += 1;
        } catch {
          // Keep previous or seed quote gracefully
        }
      });

      this.lastBistFetch = Date.now();
      if (successCount > 0) this.bistSource = 'yahoo-live';
      const snapshot = this.getBistSnapshot();
      if (this._onUpdate) this._onUpdate(snapshot);
      return snapshot;
    })();

    try {
      return await this.refreshInFlight;
    } finally {
      this.refreshInFlight = null;
    }
  }

  getBistSnapshot() {
    const all = BIST_SYMBOLS.map((s) => this.bistQuotes.get(s.id));
    return {
      source: this.bistSource,
      updatedAt: this.lastBistFetch || Date.now(),
      indices: all.filter((x) => x.isIndex),
      stocks: all.filter((x) => !x.isIndex)
    };
  }

  _setHistoryCache(cacheKey, payload, ttl) {
    const now = Date.now();
    if (this.historyCache.has(cacheKey)) {
      this.historyCache.delete(cacheKey);
    }
    this.historyCache.set(cacheKey, { ts: now, ttl, payload });

    if (this.historyCache.size > this.maxHistoryCacheEntries) {
      // First evict any expired entries
      for (const [key, entry] of this.historyCache.entries()) {
        if (now - entry.ts >= entry.ttl) {
          this.historyCache.delete(key);
        }
      }
      // Then evict oldest entries (FIFO/LRU by Map insertion order)
      while (this.historyCache.size > this.maxHistoryCacheEntries) {
        const oldestKey = this.historyCache.keys().next().value;
        if (oldestKey === undefined) break;
        this.historyCache.delete(oldestKey);
      }
    }
  }

  /**
   * Returns 1G / 1H / 1A / 1Y / 5Y chart points for any Harem Altın, FX, or BIST symbol.
   */
  async getHistory(symbol, range = '1G') {
    const cleanRange = ['1G', '1H', '1A', '1Y', '5Y'].includes(range) ? range : '1G';
    const cacheKey = `${symbol}:${cleanRange}`;
    const ttl =
      cleanRange === '1G'
        ? 30000
        : cleanRange === '1H' || cleanRange === '1A'
          ? 120000
          : cleanRange === '1Y'
            ? 300000
            : 900000;
    const cached = this.historyCache.get(cacheKey);
    if (cached) {
      if (Date.now() - cached.ts < ttl) {
        // Refresh LRU position
        this.historyCache.delete(cacheKey);
        this.historyCache.set(cacheKey, cached);
        return cached.payload;
      }
      this.historyCache.delete(cacheKey);
    }

    if (this.historyInFlight.has(cacheKey)) {
      return this.historyInFlight.get(cacheKey);
    }

    const fetchPromise = (async () => {
      const livePrice = this._resolveLivePrice(symbol);
      let points = [];
      let source = 'yahoo-history';

      try {
        points = await this._fetchRealSeries(symbol, cleanRange, livePrice);
      } catch {
        points = [];
      }

      if (points.length < 6) {
        source = 'interpolated';
        points = this._generateFallbackSeries(symbol, cleanRange, livePrice);
      }

      // Append current live tick to keep right edge synchronized with live Harem/BIST price
      if (livePrice > 0 && points.length > 0) {
        const now = Date.now();
        const last = points[points.length - 1];
        if (now - last.t > 15000) {
          points.push({ t: now, v: livePrice });
        } else {
          last.v = livePrice;
        }
      }

      const values = points.map((p) => p.v);
      const open = values[0] || livePrice;
      const close = values[values.length - 1] || livePrice;
      const high = Math.max(...values);
      const low = Math.min(...values);
      const changePct = open > 0 ? ((close - open) / open) * 100 : 0;

      const payload = {
        symbol,
        range: cleanRange,
        source,
        stats: { open, close, high, low, changePct },
        points,
        updatedAt: Date.now()
      };

      this._setHistoryCache(cacheKey, payload, ttl);
      return payload;
    })();

    this.historyInFlight.set(cacheKey, fetchPromise);
    try {
      return await fetchPromise;
    } finally {
      this.historyInFlight.delete(cacheKey);
    }
  }

  _resolveLivePrice(symbol) {
    const haremQuote = this.haremFeed.getQuote(symbol);
    if (haremQuote) return haremQuote.sell;
    const bistQuote = this.bistQuotes.get(symbol);
    if (bistQuote) return bistQuote.price;
    return 100;
  }

  async _fetchRealSeries(symbol, range, livePrice) {
    const yahooParams =
      range === '1G'
        ? { yRange: '5d', interval: '15m', sliceMs: 24 * 60 * 60 * 1000 }
        : range === '1H'
          ? { yRange: '5d', interval: '1h', sliceMs: 7 * 24 * 60 * 60 * 1000 }
          : range === '1A'
            ? { yRange: '1mo', interval: '1d', sliceMs: 32 * 24 * 60 * 60 * 1000 }
            : range === '1Y'
              ? { yRange: '1y', interval: '1d', sliceMs: 370 * 24 * 60 * 60 * 1000 }
              : { yRange: '5y', interval: '1wk', sliceMs: 5 * 366 * 24 * 60 * 60 * 1000 };

    const extractPoints = (result) => {
      const timestamps = result.timestamp || [];
      const closes = result.indicators?.quote?.[0]?.close || [];
      const pts = [];
      for (let i = 0; i < timestamps.length; i++) {
        const v = closes[i];
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
          pts.push({ t: timestamps[i] * 1000, v });
        }
      }
      if (pts.length === 0) return pts;
      const latestT = pts[pts.length - 1].t;
      const cutoff = latestT - yahooParams.sliceMs;
      const sliced = pts.filter((p) => p.t >= cutoff);
      return sliced.length >= 6 ? sliced : pts.slice(-48);
    };

    // Case 1: BIST indices / stocks
    const bistItem = BIST_SYMBOLS.find((b) => b.id === symbol);
    if (bistItem) {
      const res = await fetchYahooChart(bistItem.yahoo, yahooParams.yRange, yahooParams.interval);
      return extractPoints(res);
    }

    // Case 2: Direct FX or Ons
    const directMap = {
      USDTRY: 'TRY=X',
      EURTRY: 'EURTRY=X',
      ONS: 'GC=F'
    };
    if (directMap[symbol]) {
      const res = await fetchYahooChart(directMap[symbol], yahooParams.yRange, yahooParams.interval);
      const pts = extractPoints(res);
      if (pts.length > 0 && livePrice > 0) {
        // Align subtle spot premium with Harem Altın live price
        const scale = livePrice / pts[pts.length - 1].v;
        if (scale > 0.85 && scale < 1.15) {
          return pts.map((p) => ({ t: p.t, v: Number((p.v * scale).toFixed(4)) }));
        }
      }
      return pts;
    }

    // Case 3: Turkish Gold TRY instruments (Has, Gram 24K, Çeyrek, Yarım, Tam, Ata, 22 Ayar)
    const inst = INSTRUMENT_BY_ID[symbol];
    if (inst && inst.category === 'gold' && inst.currency === 'TRY') {
      const [goldRes, usdRes] = await Promise.all([
        fetchYahooChart('GC=F', yahooParams.yRange, yahooParams.interval),
        fetchYahooChart('TRY=X', yahooParams.yRange, yahooParams.interval)
      ]);
      const goldPts = extractPoints(goldRes);
      const usdPts = extractPoints(usdRes);
      if (goldPts.length < 4 || usdPts.length < 4) return [];

      // Align timestamps by nearest USD/TRY point
      const combined = [];
      let uIdx = 0;
      for (const gp of goldPts) {
        while (uIdx + 1 < usdPts.length && Math.abs(usdPts[uIdx + 1].t - gp.t) <= Math.abs(usdPts[uIdx].t - gp.t)) {
          uIdx += 1;
        }
        const gramTry = (gp.v * usdPts[uIdx].v) / 31.1034768;
        combined.push({ t: gp.t, v: gramTry });
      }

      if (combined.length > 0 && livePrice > 0) {
        // Scale to live Harem Altın instrument ratio (e.g., Çeyrek/Ata/Has workmanship & local premium)
        const ratio = livePrice / combined[combined.length - 1].v;
        return combined.map((p) => ({
          t: p.t,
          v: Number((p.v * ratio).toFixed(inst.decimals))
        }));
      }
      return combined;
    }

    return [];
  }

  _generateFallbackSeries(symbol, range, currentPrice) {
    const count =
      range === '1G' ? 48 : range === '1H' ? 56 : range === '1A' ? 30 : range === '1Y' ? 52 : 120;
    const stepMs =
      range === '1G'
        ? 30 * 60 * 1000
        : range === '1H'
          ? 3 * 60 * 60 * 1000
          : range === '1A'
            ? 24 * 60 * 60 * 1000
            : range === '1Y'
              ? 7 * 24 * 60 * 60 * 1000
              : 15 * 24 * 60 * 60 * 1000;
    const vol =
      range === '1G'
        ? 0.0022
        : range === '1H'
          ? 0.0055
          : range === '1A'
            ? 0.011
            : range === '1Y'
              ? 0.018
              : 0.022;
    const drift = range === '5Y' ? 0.012 : range === '1Y' ? 0.006 : 0;
    const now = Date.now();

    let hash = 0;
    for (let i = 0; i < symbol.length; i++) hash = (hash * 31 + symbol.charCodeAt(i)) % 997;

    // Walk backwards from currentPrice so the ending value matches live price cleanly
    const vals = new Array(count);
    vals[count - 1] = currentPrice;
    for (let i = count - 2; i >= 0; i--) {
      const noise = Math.sin((i + hash) * 0.7) * 0.55 + Math.cos((i * 1.9 + hash) * 0.4) * 0.45;
      vals[i] = vals[i + 1] / (1 + drift + noise * vol);
    }

    return vals.map((v, idx) => ({
      t: now - (count - 1 - idx) * stepMs,
      v: Number(v.toFixed(currentPrice < 100 ? 4 : 2))
    }));
  }
}

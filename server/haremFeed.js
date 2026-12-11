import { EventEmitter } from 'node:events';
import { io } from 'socket.io-client';
import { getTurkeyMarketHours } from './banksFeed.js';
import { HAREM_SOCKET_URL, INSTRUMENTS, INSTRUMENT_BY_HAREM } from './config.js';

const FALLBACK_ACTIVE_INTERVAL_MS = 20000;
const FALLBACK_QUIET_INTERVAL_MS = 300000; // 5 min during weekends/off-hours or when idle

function toNum(val, fallback = 0) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const cleaned = val.trim().replace(/\s+/g, '');
    // Handle both "6157.520" and Turkish "6.157,52" formats defensively
    const normalized =
      cleaned.includes(',') && cleaned.includes('.')
        ? cleaned.replace(/\./g, '').replace(',', '.')
        : cleaned.replace(',', '.');
    const n = Number.parseFloat(normalized);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

export class HaremFeed extends EventEmitter {
  constructor({ hasClients = null } = {}) {
    super();
    this.socket = null;
    this.connected = false;
    this.source = 'seed'; // 'harem-ws' | 'yahoo-fallback' | 'seed'
    this.lastUpdateTs = Date.now();
    this.lastHaremTickTs = 0;
    this.tickCount = 0;
    this.quotes = new Map();
    this.fallbackTimer = null;
    this._fallbackInFlight = null;
    this._lastFallbackPollTs = 0;
    this._hasClients = typeof hasClients === 'function' ? hasClients : () => true;

    this._initSeedQuotes();
  }

  _initSeedQuotes() {
    const now = Date.now();
    for (const inst of INSTRUMENTS) {
      const { buy, sell, prevClose, low, high } = inst.seed;
      const spread = Math.max(0, sell - buy);
      const spreadPct = buy > 0 ? (spread / buy) * 100 : 0;
      const changePct = prevClose > 0 ? ((sell - prevClose) / prevClose) * 100 : 0;
      this.quotes.set(inst.id, {
        id: inst.id,
        haremCode: inst.haremCode,
        name: inst.name,
        shortName: inst.shortName,
        category: inst.category,
        currency: inst.currency,
        unit: inst.unit,
        decimals: inst.decimals,
        gramEquivalent: inst.gramEquivalent,
        buy,
        sell,
        mid: (buy + sell) / 2,
        spread,
        spreadPct,
        prevClose,
        low,
        high,
        changePct,
        dir: 'flat',
        updatedAt: now
      });
    }
  }

  start() {
    this._connectHaremSocket();
    // Monitor health and activate Yahoo backup if Harem WS is silent > 35s (with off-hours/idle backoff)
    this.fallbackTimer = setInterval(() => {
      const now = Date.now();
      const silentMs = now - this.lastHaremTickTs;
      if (this.connected && silentMs <= 35000) return;

      const session = getTurkeyMarketHours();
      const isQuiet = session.isWeekend || !session.isBusinessHours || !this._hasClients();
      const minGapMs = isQuiet ? FALLBACK_QUIET_INTERVAL_MS : FALLBACK_ACTIVE_INTERVAL_MS;

      if (this._lastFallbackPollTs > 0 && now - this._lastFallbackPollTs < minGapMs) {
        return;
      }
      this._pollYahooFallback().catch(() => {});
    }, FALLBACK_ACTIVE_INTERVAL_MS);
  }

  stop() {
    if (this.fallbackTimer) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
    }
  }

  _connectHaremSocket() {
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
    }

    const socket = io(HAREM_SOCKET_URL, {
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1500,
      reconnectionDelayMax: 15000,
      timeout: 12000,
      extraHeaders: {
        Origin: 'https://canlipiyasalar.haremaltin.com',
        Referer: 'https://canlipiyasalar.haremaltin.com/',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
      }
    });

    socket.on('connect', () => {
      this.connected = true;
      this.source = 'harem-ws';
      console.log(`[HaremFeed] Socket.IO connected (${socket.id})`);
      this.emit('status', this.getStatus());
    });

    socket.on('disconnect', (reason) => {
      this.connected = false;
      console.warn(`[HaremFeed] Socket.IO disconnected: ${reason}`);
      this.emit('status', this.getStatus());
    });

    socket.on('connect_error', (err) => {
      this.connected = false;
      console.warn(`[HaremFeed] Socket.IO connect_error: ${err.message}`);
      this.emit('status', this.getStatus());
    });

    socket.on('price_changed', (payload) => {
      this._handleHaremPayload(payload);
    });

    this.socket = socket;
  }

  _handleHaremPayload(payload) {
    const data = payload?.data || payload;
    if (!data || typeof data !== 'object') return;

    const now = Date.now();
    const changedIds = [];

    for (const [haremCode, inst] of Object.entries(INSTRUMENT_BY_HAREM)) {
      const raw = data[haremCode];
      if (!raw) continue;

      const prev = this.quotes.get(inst.id);
      const buy = toNum(raw.alis, prev.buy);
      const sell = toNum(raw.satis, prev.sell);
      if (buy <= 0 || sell <= 0) continue;

      const prevClose = toNum(raw.kapanis, prev.prevClose || sell);
      const low = toNum(raw.dusuk, Math.min(prev.low || sell, sell));
      const high = toNum(raw.yuksek, Math.max(prev.high || sell, sell));
      const spread = Math.max(0, sell - buy);
      const spreadPct = buy > 0 ? (spread / buy) * 100 : 0;
      const changePct = prevClose > 0 ? ((sell - prevClose) / prevClose) * 100 : 0;

      let dir = 'flat';
      if (sell > prev.sell) dir = 'up';
      else if (sell < prev.sell) dir = 'down';
      else if (raw.dir?.satis_dir === 'up' || raw.dir?.satis_dir === 'down') {
        dir = raw.dir.satis_dir;
      }

      const next = {
        ...prev,
        buy,
        sell,
        mid: (buy + sell) / 2,
        spread,
        spreadPct,
        prevClose,
        low,
        high,
        changePct,
        dir,
        haremTime: raw.tarih || null,
        updatedAt: now
      };

      const priceMoved = next.buy !== prev.buy || next.sell !== prev.sell;
      this.quotes.set(inst.id, next);
      if (priceMoved || this.tickCount === 0) {
        changedIds.push(inst.id);
      }
    }

    this.lastUpdateTs = now;
    this.lastHaremTickTs = now;
    this.source = 'harem-ws';
    this.tickCount += 1;

    if (changedIds.length > 0 || this.tickCount === 1) {
      this.emit('update', {
        source: this.source,
        connected: this.connected,
        updatedAt: now,
        changedIds
      });
    }
  }

  async _pollYahooFallback() {
    if (this._fallbackInFlight) {
      return this._fallbackInFlight;
    }

    this._lastFallbackPollTs = Date.now();
    this._fallbackInFlight = (async () => {
      const fetchMeta = async (sym) => {
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=1d&interval=5m`;
        const res = await fetch(url, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(6000)
        });
        if (!res.ok) return null;
        const json = await res.json();
        return json?.chart?.result?.[0]?.meta || null;
      };

      const [usdMeta, eurMeta, goldMeta] = await Promise.all([
        fetchMeta('TRY=X'),
        fetchMeta('EURTRY=X'),
        fetchMeta('GC=F')
      ]);

      if (!usdMeta?.regularMarketPrice || !goldMeta?.regularMarketPrice) return;

      const now = Date.now();
      const usdMid = usdMeta.regularMarketPrice;
      const eurMid = eurMeta?.regularMarketPrice || usdMid * 1.076;
      const onsMid = goldMeta.regularMarketPrice;
      const hasMid = (onsMid * usdMid) / 31.1034768;

      const syntheticMap = {
        HAS: { buy: hasMid * 0.997, sell: hasMid * 1.003 },
        GRAM24: { buy: hasMid * 0.992, sell: hasMid * 1.007 },
        CEYREK: { buy: hasMid * 1.622, sell: hasMid * 1.644 },
        YARIM: { buy: hasMid * 3.218, sell: hasMid * 3.285 },
        TAM: { buy: hasMid * 6.458, sell: hasMid * 6.552 },
        ATA: { buy: hasMid * 6.665, sell: hasMid * 6.730 },
        AYAR22: { buy: hasMid * 0.909, sell: hasMid * 0.941 },
        ONS: { buy: onsMid - 0.25, sell: onsMid + 0.25 },
        USDTRY: { buy: usdMid * 0.999, sell: usdMid * 1.001 },
        EURTRY: { buy: eurMid * 0.9985, sell: eurMid * 1.0015 }
      };

      const changedIds = [];
      for (const [id, vals] of Object.entries(syntheticMap)) {
        const prev = this.quotes.get(id);
        if (!prev) continue;
        const buy = Number(vals.buy.toFixed(prev.decimals));
        const sell = Number(vals.sell.toFixed(prev.decimals));
        const spread = Math.max(0, sell - buy);
        const spreadPct = buy > 0 ? (spread / buy) * 100 : 0;
        const changePct = prev.prevClose > 0 ? ((sell - prev.prevClose) / prev.prevClose) * 100 : 0;
        const dir = sell > prev.sell ? 'up' : sell < prev.sell ? 'down' : 'flat';

        this.quotes.set(id, {
          ...prev,
          buy,
          sell,
          mid: (buy + sell) / 2,
          spread,
          spreadPct,
          changePct,
          dir,
          updatedAt: now
        });
        changedIds.push(id);
      }

      this.lastUpdateTs = now;
      if (!this.connected) this.source = 'yahoo-fallback';
      this.emit('update', {
        source: this.source,
        connected: this.connected,
        updatedAt: now,
        changedIds
      });
    })();

    try {
      return await this._fallbackInFlight;
    } finally {
      this._fallbackInFlight = null;
    }
  }

  getQuote(id) {
    return this.quotes.get(id) || null;
  }

  getQuotesMap() {
    return Object.fromEntries(this.quotes.entries());
  }

  getQuotesArray() {
    return INSTRUMENTS.map((inst) => this.quotes.get(inst.id));
  }

  getStatus() {
    return {
      connected: this.connected,
      source: this.source,
      lastUpdateTs: this.lastUpdateTs,
      tickCount: this.tickCount
    };
  }
}

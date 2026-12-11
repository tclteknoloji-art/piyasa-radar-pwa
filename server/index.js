import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import compression from 'compression';
import express from 'express';
import { WebSocketServer } from 'ws';
import { APP_VERSION, BSMV_RATE, BUILD_ID, HOST, PORT } from './config.js';
import { computeBankSpreads, getTurkeyMarketHours } from './banksFeed.js';
import { BistAndHistoryFeed } from './bistFeed.js';
import { HaremFeed } from './haremFeed.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, '..', 'public');

export function createAppServer({ startFeeds = true } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(compression());
  app.use(express.json());

  const haremFeed = new HaremFeed();
  const bistFeed = new BistAndHistoryFeed(haremFeed);

  if (startFeeds) {
    haremFeed.start();
    bistFeed.start();
  }

  // Health check endpoint for Render & Docker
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

  // Full live market snapshot
  app.get('/api/market', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const quotesMap = haremFeed.getQuotesMap();
    res.json({
      version: APP_VERSION,
      buildId: BUILD_ID,
      bsmvRate: BSMV_RATE,
      status: haremFeed.getStatus(),
      session: getTurkeyMarketHours(),
      quotes: haremFeed.getQuotesArray(),
      banks: {
        GRAM24: computeBankSpreads(quotesMap, 'GRAM24', false),
        USDTRY: computeBankSpreads(quotesMap, 'USDTRY', false),
        EURTRY: computeBankSpreads(quotesMap, 'EURTRY', false)
      },
      bist: bistFeed.getBistSnapshot(),
      serverTime: Date.now()
    });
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

  // 1G / 1H / 1A historical chart endpoint
  app.get('/api/history/:symbol', async (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=20');
    const symbol = String(req.params.symbol || 'HAS').toUpperCase();
    const range = String(req.query.range || '1G').toUpperCase();
    try {
      const history = await bistFeed.getHistory(symbol, range);
      res.json(history);
    } catch (err) {
      res.status(500).json({ error: 'Grafik verisi alınamadı', detail: err.message });
    }
  });

  // Dynamic Service Worker with injected BUILD_ID for automatic updates on deploy
  app.get('/sw.js', async (_req, res, next) => {
    try {
      const { readFile } = await import('node:fs/promises');
      const rawSw = await readFile(join(PUBLIC_DIR, 'sw.js'), 'utf8');
      const stampedSw = rawSw.replace(/__BUILD_ID__/g, `${APP_VERSION}-${BUILD_ID}`);
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      res.setHeader('Service-Worker-Allowed', '/');
      res.send(stampedSw);
    } catch (err) {
      next(err);
    }
  });

  // Strict no-cache for HTML & manifest so PWA updates immediately
  app.use(
    express.static(PUBLIC_DIR, {
      setHeaders(res, filePath) {
        if (filePath.endsWith('.html') || filePath.endsWith('.webmanifest')) {
          res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        } else if (filePath.includes('/icons/')) {
          res.setHeader('Cache-Control', 'public, max-age=604800');
        } else {
          res.setHeader('Cache-Control', 'public, max-age=300');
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
  const wss = new WebSocketServer({ server, path: '/ws' });

  const buildBroadcastPayload = (type, extra = {}) => {
    const quotesMap = haremFeed.getQuotesMap();
    return JSON.stringify({
      type,
      version: APP_VERSION,
      buildId: BUILD_ID,
      status: haremFeed.getStatus(),
      session: getTurkeyMarketHours(),
      quotes: haremFeed.getQuotesArray(),
      banks: {
        GRAM24: computeBankSpreads(quotesMap, 'GRAM24', false),
        USDTRY: computeBankSpreads(quotesMap, 'USDTRY', false),
        EURTRY: computeBankSpreads(quotesMap, 'EURTRY', false)
      },
      bist: bistFeed.getBistSnapshot(),
      serverTime: Date.now(),
      ...extra
    });
  };

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    // Send initial full snapshot immediately
    ws.send(buildBroadcastPayload('snapshot'));

    ws.on('message', (msg) => {
      try {
        const parsed = JSON.parse(String(msg));
        if (parsed?.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', serverTime: Date.now() }));
        }
      } catch {
        // ignore malformed frames
      }
    });
  });

  // Throttle live broadcasts smoothly (max ~1 msg/sec to keep mobile battery & UI silky)
  let lastBroadcast = 0;
  let pendingTimer = null;

  const broadcastTick = (changedIds = []) => {
    if (wss.clients.size === 0) return;
    const now = Date.now();
    const run = () => {
      lastBroadcast = Date.now();
      pendingTimer = null;
      const msg = buildBroadcastPayload('tick', { changedIds });
      for (const client of wss.clients) {
        if (client.readyState === 1) {
          client.send(msg);
        }
      }
    };

    if (now - lastBroadcast >= 900) {
      run();
    } else if (!pendingTimer) {
      pendingTimer = setTimeout(run, 900 - (now - lastBroadcast));
    }
  };

  haremFeed.on('update', ({ changedIds }) => broadcastTick(changedIds));
  haremFeed.on('status', () => broadcastTick([]));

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
    haremFeed.stop();
    bistFeed.stop();
  });

  return { app, server, wss, haremFeed, bistFeed };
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

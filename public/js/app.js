import { RadarChart } from './chart.js';
import {
  getCloudUser,
  getSyncMeta,
  isCloudConfigured,
  mergeDocs,
  pullCloudDoc,
  pushCloudDoc,
  setCloudConfig,
  setSyncMeta,
  signIn,
  signOut,
  signUp,
  translateAuthError
} from './cloud.js';
import {
  BSMV_RATE,
  calculatePortfolio,
  calculatePortfolioPeriodStats,
  computeSpreadCostTry,
  convertAssets,
  formatCompactVolume,
  formatCurrency,
  formatNumber,
  formatPct,
  formatTRY,
  getUnitTryPrice,
  simulateCapitalPlan
} from './formatters.js';

const STORAGE_KEYS = {
  theme: 'pr_theme_v1',
  portfolio: 'pr_portfolio_tx_v1',
  alerts: 'pr_price_alerts_v1',
  vip: 'pr_vip_demo_v1',
  favorites: 'pr_favorites_v1',
  preferredBank: 'pr_preferred_bank_v1',
  portfolioGoal: 'pr_portfolio_goal_v1',
  iosHintDismissed: 'pr_ios_hint_dismissed_v1',
  capitalTier: 'pr_capital_tier_v1',
  uiDensity: 'pr_ui_density_v1',
  privacyMask: 'pr_privacy_mask_v1',
  customAssets: 'pr_custom_assets_v1'
};

let cloudApplying = false;
let cloudPushTimer = null;
let cloudBusy = false;
let cloudStatus = 'local';

const VALID_VIEWS = new Set(['markets', 'advisor', 'funds', 'converter', 'portfolio', 'banks', 'bist', 'alerts']);
const ALLOC_COLORS = ['#d4af37', '#16c784', '#3b82f6', '#f59e0b', '#ec4899', '#14b8a6', '#94a3b8'];

const fmtClockHHMMSS = new Intl.DateTimeFormat('tr-TR', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit'
});
const fmtAlertTimeHHMM = new Intl.DateTimeFormat('tr-TR', {
  hour: '2-digit',
  minute: '2-digit'
});

const state = {
  view: 'markets',
  marketFilter: 'all',
  selectedSymbol: 'HAS',
  radarAsset: 'GRAM24',
  radarScanChannels: [],
  radarScanIdx: 0,
  execMode: 'try',
  preferredBank: loadJson(STORAGE_KEYS.preferredBank, 'yapikredi'),
  capitalTierTry: normalizeCapitalTier(loadJson(STORAGE_KEYS.capitalTier, 100000)),
  uiDensity: loadJson(STORAGE_KEYS.uiDensity, 'detail') === 'summary' ? 'summary' : 'detail',
  privacyMask: loadJson(STORAGE_KEYS.privacyMask, false) === true,
  plannerRisk: 'balanced',
  plannerHorizon: 90,
  chartRange: '1G',
  bistSelectedSymbol: 'XU100',
  bistRange: '1G',
  quotes: [],
  quotesMap: {},
  prevSellMap: {},
  banksByAsset: {},
  bankAsset: 'GRAM24',
  bankIncludeBsmv: false,
  bankSort: 'spreadPct',
  bist: { indices: [], stocks: [], source: 'seed' },
  bistMap: {},
  bistSearch: '',
  bistSort: 'default',
  bistSector: 'all',
  expandedFundCode: null,
  activeDrawerSymbol: null,
  calendar: null,
  session: null,
  status: { connected: false, source: 'seed' },
  conv: {
    fromAsset: 'TRY',
    toAsset: 'GRAM24',
    rateMode: 'sell',
    includeBsmv: true,
    lastEdited: 'from'
  },
  portfolioTx: loadJsonArray(STORAGE_KEYS.portfolio, []),
  customAssets: loadJsonArray(STORAGE_KEYS.customAssets, []),
  pfEditingTxId: null,
  pfExpandedAsset: null,
  pfGrowthRange: '1A',
  pfPeriod: 'ALL',
  pfCostMethod: 'auto',
  pfBenchHistory: {},
  pfChartFocus: null,
  pfSelectedAsset: 'GRAM24',
  pfInputMode: 'qty',
  pfValuationMode: 'buy',
  pfCurrency: 'TRY',
  pfGoalTry: loadJson(STORAGE_KEYS.portfolioGoal, 500000),
  alerts: loadJsonArray(STORAGE_KEYS.alerts, []),
  favorites: loadJsonArray(STORAGE_KEYS.favorites, ['HAS', 'GRAM24', 'USDTRY']),
  advisorSymbol: 'GRAM24',
  advisorIntent: 'compare',
  advisorTab: 'decision',
  advisorData: null,
  advisorLoading: false,
  tefasFunds: [],
  tefasFilter: 'liquid',
  tefasLoaded: false,
  tefasSourceLabel: '',
  vipDemo: loadJson(STORAGE_KEYS.vip, false),
  deferredPrompt: null,
  ws: null,
  wsReconnectDelay: 1200,
  lastDataTs: 0
};

let mainChart = null;
let bistChart = null;
let selectorsPopulated = false;
let hasInitialSnapshot = false;
let bootFallbackTimer = null;
let wsReconnectTimer = null;
let wsPingInterval = null;
let wsPongTimeout = null;
let sharedAudioCtx = null;
let swRegistration = null;

// rAF coalescing & view-gated dirty flags
let renderRafId = 0;
let pendingRenderWhileHidden = false;
const pendingChangedIds = new Set();
const dirtyFlags = {
  banks: true,
  bist: true
};
let bistChartLoaded = false;

// Surgical keyed DOM caches (zero innerHTML teardown on live ticks)
const tickerNodes = new Map();
const marketRowNodes = new Map();
let renderedMarketFilter = null;
let renderedMarketKey = '';

function loadJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function loadJsonArray(key, fallback) {
  const parsed = loadJson(key, fallback);
  return Array.isArray(parsed) ? parsed : fallback;
}

function normalizeCapitalTier(raw, fallback = 100000) {
  if (typeof raw === 'boolean' || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 100 ? n : fallback;
}

function saveJson(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {
    // ignore quota errors
  }
  if (!cloudApplying && (key === STORAGE_KEYS.portfolio || key === STORAGE_KEYS.customAssets || key === STORAGE_KEYS.portfolioGoal)) {
    scheduleCloudPush();
  }
}

function $(id) {
  return document.getElementById(id);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function setActiveChip(groupEl, activeBtn) {
  if (!groupEl) return;
  groupEl.querySelectorAll('.chip').forEach((c) => {
    const isActive = c === activeBtn;
    c.classList.toggle('active', isActive);
    c.setAttribute('aria-pressed', isActive ? 'true' : 'false');
  });
}

function showToast(message, tone = 'gold') {
  const stack = $('toastStack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = `toast ${tone}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s ease';
    setTimeout(() => el.remove(), 260);
  }, 4200);
}

function playAlertChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!sharedAudioCtx) {
      sharedAudioCtx = new AudioCtx();
    }
    if (sharedAudioCtx.state === 'suspended') {
      sharedAudioCtx.resume().catch(() => {});
    }
    const ctx = sharedAudioCtx;
    const now = ctx.currentTime;
    [880, 1174.66].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + i * 0.14);
      gain.gain.setValueAtTime(0.08, now + i * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.14 + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.14);
      osc.stop(now + i * 0.14 + 0.3);
    });
  } catch {
    // ignore autoplay restriction
  }
}

// =========================================================================
// Theme & Navigation (with PWA Hash Shortcuts)
// =========================================================================
function initTheme() {
  const saved = localStorage.getItem(STORAGE_KEYS.theme) || 'dark';
  applyTheme(saved);
  $('themeToggleBtn').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    localStorage.setItem(STORAGE_KEYS.theme, next);
  });
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $('themeIcon').textContent = theme === 'dark' ? '☀' : '☾';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#0b0e11' : '#ffffff');
  if (mainChart) mainChart.refreshTheme(true);
  if (bistChart) bistChart.refreshTheme(true);
}

function parseHashView() {
  const raw = (window.location.hash || '').replace(/^#/, '').trim().toLowerCase();
  return VALID_VIEWS.has(raw) ? raw : 'markets';
}

function switchView(viewName, { updateHash = true } = {}) {
  const targetView = VALID_VIEWS.has(viewName) ? viewName : 'markets';
  state.view = targetView;

  document.querySelectorAll('.view-section').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${targetView}`);
  });
  document.querySelectorAll('[data-view]').forEach((btn) => {
    if (btn.classList.contains('nav-btn') || btn.classList.contains('bottom-nav-btn')) {
      const active = btn.dataset.view === targetView;
      btn.classList.toggle('active', active);
      if (active) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    }
  });

  if (updateHash && window.location.hash !== `#${targetView}`) {
    try {
      history.replaceState(null, '', `#${targetView}`);
    } catch {
      // ignore restricted history environments
    }
  }

  // Render the activated view immediately (view-gated rendering)
  if (targetView === 'markets') {
    if (state.quotes.length > 0) {
      renderOpportunityRadar();
      renderMarketsTable([]);
      updateChartHeaderLive();
    }
    if (mainChart) mainChart.scheduleDraw();
  } else if (targetView === 'converter') {
    recalculateConverter(true);
  } else if (targetView === 'portfolio') {
    if (!state.tefasLoaded) {
      loadTefasFunds().then(() => {
        populatePortfolioAssetSelect();
        renderPortfolio();
      });
    }
    renderPortfolio();
  } else if (targetView === 'banks') {
    renderBanksView();
    refreshBankSpreads();
  } else if (targetView === 'bist') {
    renderBistView();
    if (bistChart) bistChart.scheduleDraw();
    loadBistChart();
  } else if (targetView === 'alerts') {
    renderAlertsTable();
  } else if (targetView === 'vip') {
    renderVipView();
  } else if (targetView === 'advisor') {
    loadDepositRates();
    runBestExecution();
    if (!state.advisorData && !state.advisorLoading) {
      runAliCahitAnalysis();
    }
  } else if (targetView === 'funds') {
    loadTefasFunds();
  }

  window.scrollTo(0, 0);
}

function bindNavigation() {
  document.querySelectorAll('[data-view]').forEach((el) => {
    el.addEventListener('click', () => switchView(el.dataset.view));
  });
  $('brandHomeLink').addEventListener('click', (e) => {
    e.preventDefault();
    switchView('markets');
  });
  window.addEventListener('hashchange', () => {
    const hashView = parseHashView();
    if (hashView !== state.view) {
      switchView(hashView, { updateHash: false });
    }
  });
}

// =========================================================================
// WebSocket, Heartbeat, Visibility & Boot-Deduplicated REST Snapshot
// =========================================================================
async function fetchInitialSnapshot({ force = false } = {}) {
  try {
    const res = await fetch('/api/market', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (!force && hasInitialSnapshot) return;
    enqueueMarketPayload({ type: 'snapshot', ...data });
  } catch (err) {
    console.warn('Initial snapshot failed:', err);
    updateOfflineBanner();
  }
}

function clearWsTimers() {
  if (wsPingInterval) {
    clearInterval(wsPingInterval);
    wsPingInterval = null;
  }
  if (wsPongTimeout) {
    clearTimeout(wsPongTimeout);
    wsPongTimeout = null;
  }
}

function scheduleWsReconnect() {
  if (wsReconnectTimer) return;
  const jitter = 0.8 + Math.random() * 0.4;
  const delay = Math.round(state.wsReconnectDelay * jitter);
  state.wsReconnectDelay = Math.min(15000, Math.round(state.wsReconnectDelay * 1.5));
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    if (navigator.onLine !== false) {
      connectWebSocket();
    }
  }, delay);
}

function connectWebSocket() {
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${location.host}/ws`;
  const ws = new WebSocket(wsUrl);
  state.ws = ws;

  ws.addEventListener('open', () => {
    state.wsReconnectDelay = 1200;
    updateConnectionBadge();
    updateOfflineBanner();

    clearWsTimers();
    wsPingInterval = setInterval(() => {
      if (state.ws !== ws || ws.readyState !== WebSocket.OPEN || document.hidden) return;
      try {
        ws.send(JSON.stringify({ type: 'ping' }));
        if (wsPongTimeout) clearTimeout(wsPongTimeout);
        wsPongTimeout = setTimeout(() => {
          wsPongTimeout = null;
          if (state.ws === ws && ws.readyState === WebSocket.OPEN) {
            ws.close();
          }
        }, 8000);
      } catch {
        // ignore send errors
      }
    }, 25000);
  });

  ws.addEventListener('message', (event) => {
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === 'pong') {
        if (wsPongTimeout) {
          clearTimeout(wsPongTimeout);
          wsPongTimeout = null;
        }
        return;
      }
      if (msg.type === 'snapshot' || msg.type === 'tick') {
        enqueueMarketPayload(msg);
      }
    } catch {
      // ignore malformed frames
    }
  });

  ws.addEventListener('close', () => {
    if (state.ws === ws) {
      state.ws = null;
    }
    clearWsTimers();
    updateConnectionBadge();
    updateOfflineBanner();
    scheduleWsReconnect();
  });

  ws.addEventListener('error', () => {
    try {
      ws.close();
    } catch {
      // ignore
    }
  });
}

function rebuildBistMap() {
  const map = {};
  const indices = state.bist?.indices || [];
  const stocks = state.bist?.stocks || [];
  for (let i = 0; i < indices.length; i++) {
    map[indices[i].id] = indices[i];
  }
  for (let i = 0; i < stocks.length; i++) {
    map[stocks[i].id] = stocks[i];
  }
  state.bistMap = map;
}

function mergeMarketPayload(payload) {
  if (payload.version && payload.buildId) {
    const footerEl = $('appVersionFooter');
    if (footerEl) footerEl.textContent = `v${payload.version} • #${payload.buildId}`;
  }
  if (payload.status) state.status = payload.status;
  if (payload.session) state.session = payload.session;
  state.lastDataTs = Date.now();

  const isSnapshot = payload.type === 'snapshot' || state.quotes.length === 0;
  if (Array.isArray(payload.quotes) && payload.quotes.length > 0) {
    if (isSnapshot) {
      for (const q of state.quotes) {
        state.prevSellMap[q.id] = q.sell;
      }
      state.quotes = payload.quotes.map((q) => ({ ...q }));
      state.quotesMap = {};
      for (const q of state.quotes) {
        state.quotesMap[q.id] = q;
      }
    } else {
      // Compact delta tick merge: preserve metadata & unchanged instruments
      for (const delta of payload.quotes) {
        if (!delta || !delta.id) continue;
        const existing = state.quotesMap[delta.id];
        if (existing) {
          state.prevSellMap[delta.id] = existing.sell;
          Object.assign(existing, delta);
          if (
            delta.spread == null &&
            Number.isFinite(existing.buy) &&
            Number.isFinite(existing.sell)
          ) {
            existing.spread = Math.max(0, existing.sell - existing.buy);
            existing.spreadPct = existing.buy > 0 ? (existing.spread / existing.buy) * 100 : 0;
          }
        } else {
          const copy = { ...delta };
          state.quotesMap[delta.id] = copy;
          state.quotes.push(copy);
        }
      }
    }
  }

  if (payload.banks) {
    state.banksByAsset = payload.banks;
    dirtyFlags.banks = true;
  }

  if (payload.bist) {
    state.bist = payload.bist;
    rebuildBistMap();
    dirtyFlags.bist = true;
  }

  if (Array.isArray(payload.changedIds)) {
    for (const id of payload.changedIds) {
      pendingChangedIds.add(id);
    }
  } else if (!isSnapshot && Array.isArray(payload.quotes)) {
    for (const q of payload.quotes) {
      if (q && q.id) pendingChangedIds.add(q.id);
    }
  }

  if (state.quotes.length > 0 && !hasInitialSnapshot) {
    hasInitialSnapshot = true;
    if (bootFallbackTimer) {
      clearTimeout(bootFallbackTimer);
      bootFallbackTimer = null;
    }
  }
}

function enqueueMarketPayload(payload) {
  mergeMarketPayload(payload);
  evaluateAlerts();

  if (document.hidden) {
    pendingRenderWhileHidden = true;
    return;
  }
  scheduleUiFlush();
}

function scheduleUiFlush() {
  if (renderRafId) return;
  renderRafId = requestAnimationFrame(() => {
    renderRafId = 0;
    flushUiRender();
  });
}

function flushUiRender() {
  if (document.hidden) {
    pendingRenderWhileHidden = true;
    return;
  }
  pendingRenderWhileHidden = false;

  const changedIds = Array.from(pendingChangedIds);
  pendingChangedIds.clear();

  if (!selectorsPopulated && state.quotes.length > 0) {
    populateAssetSelectors();
    selectorsPopulated = true;
    loadMainChart();
    renderCapitalPlanner();
    if (state.view === 'bist' && !bistChartLoaded) {
      loadBistChart();
    }
  }

  // Lightweight always-on header/strip updates
  updateConnectionBadge();
  updateOfflineBanner();
  updateAlertsBadge();
  renderTickerStrip();

  // View-gated active view render only (zero work for hidden views)
  switch (state.view) {
    case 'markets':
      renderPulseCommandCard();
      renderOpportunityRadar();
      renderMarketsTable(changedIds);
      updateChartHeaderLive();
      break;
    case 'converter':
      recalculateConverter(false);
      break;
    case 'portfolio':
      renderPortfolio();
      break;
    case 'banks':
      if (dirtyFlags.banks) {
        renderBanksView();
        dirtyFlags.banks = false;
      }
      break;
    case 'bist':
      if (dirtyFlags.bist) {
        renderBistView();
        dirtyFlags.bist = false;
      }
      break;
    case 'alerts':
      renderAlertsTable();
      break;
    case 'vip':
      renderVipView();
      break;
    default:
      break;
  }
}

function updateConnectionBadge() {
  const dot = $('liveDot');
  const txt = $('feedStatusText');
  const clock = $('istanbulClock');
  const wsOpen = state.ws && state.ws.readyState === WebSocket.OPEN;

  if (navigator.onLine === false) {
    dot.className = 'live-dot off';
    txt.textContent = 'Çevrimdışı';
  } else if (wsOpen && state.status?.connected && state.status?.source === 'harem-ws') {
    dot.className = 'live-dot';
    txt.textContent = 'Canlı Piyasa Akışı';
  } else if (wsOpen) {
    dot.className = 'live-dot warn';
    txt.textContent = state.status?.source === 'yahoo-fallback' ? 'Canlı Yedek Akış' : 'WS Bağlı';
  } else {
    dot.className = 'live-dot off';
    txt.textContent = 'Yeniden bağlanıyor...';
  }

  if (state.session?.istanbulTime) {
    clock.textContent = `• ${state.session.istanbulTime} TRT`;
  }
}

function updateOfflineBanner() {
  const banner = $('offlineBanner');
  const textEl = $('offlineBannerText');
  if (!banner || !textEl) return;

  const isOffline = navigator.onLine === false;
  const wsOpen = Boolean(state.ws && state.ws.readyState === WebSocket.OPEN);
  const isStale = state.lastDataTs > 0 && Date.now() - state.lastDataTs > 60000;

  if (isOffline) {
    textEl.textContent = 'İnternet bağlantısı yok — önbellekteki son veriler gösteriliyor.';
    banner.classList.remove('hidden');
  } else if (!wsOpen && hasInitialSnapshot && isStale) {
    textEl.textContent = 'Canlı akış gecikti — yeniden bağlanmayı deneyin.';
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }
}

// =========================================================================
// Surgical Keyed Ticker Strip & Markets Table (0 childList teardown on ticks)
// =========================================================================
function makeTickerItemEl(name, attrName, attrVal) {
  const root = document.createElement('div');
  root.className = 'ticker-item';
  root.setAttribute(attrName, attrVal);
  const nameEl = document.createElement('span');
  nameEl.className = 'ticker-name';
  nameEl.textContent = name;
  const valEl = document.createElement('span');
  valEl.className = 'ticker-val';
  const chgEl = document.createElement('span');
  chgEl.className = 'ticker-chg';
  root.append(nameEl, valEl, chgEl);
  return { root, valEl, chgEl };
}

function createTickerNode(key, name, attrName, attrVal) {
  const primary = makeTickerItemEl(name, attrName, attrVal);
  const mirror = makeTickerItemEl(name, attrName, attrVal);
  const rec = {
    root: primary.root,
    valEl: primary.valEl,
    chgEl: primary.chgEl,
    mirrorRoot: mirror.root,
    mirrorValEl: mirror.valEl,
    mirrorChgEl: mirror.chgEl,
    lastVal: '',
    lastChg: '',
    lastCls: ''
  };
  tickerNodes.set(key, rec);
  return rec;
}

function updateTickerRecord(rec, valStr, chgStr, cls) {
  if (rec.lastVal !== valStr) {
    rec.valEl.textContent = valStr;
    rec.mirrorValEl.textContent = valStr;
    rec.lastVal = valStr;
  }
  if (rec.lastChg !== chgStr) {
    rec.chgEl.textContent = chgStr;
    rec.mirrorChgEl.textContent = chgStr;
    rec.lastChg = chgStr;
  }
  if (rec.lastCls !== cls) {
    rec.chgEl.className = cls;
    rec.mirrorChgEl.className = cls;
    rec.lastCls = cls;
  }
}

let tickerGroupPrimary = null;
let tickerGroupMirror = null;

function renderTickerStrip() {
  const container = $('tickerStrip');
  if (!container || state.quotes.length === 0) return;

  const ids = ['HAS', 'GRAM24', 'CEYREK', 'ONS', 'USDTRY', 'EURTRY'];
  const needsInit = tickerNodes.size === 0;
  if (needsInit) {
    tickerGroupPrimary = document.createElement('div');
    tickerGroupPrimary.className = 'ticker-group';
    tickerGroupMirror = document.createElement('div');
    tickerGroupMirror.className = 'ticker-group';
    tickerGroupMirror.setAttribute('aria-hidden', 'true');
  }

  for (const id of ids) {
    const q = state.quotesMap[id];
    if (!q) continue;
    let rec = tickerNodes.get(id);
    if (!rec) {
      rec = createTickerNode(id, q.shortName, 'data-pick-symbol', q.id);
      tickerGroupPrimary?.appendChild(rec.root);
      tickerGroupMirror?.appendChild(rec.mirrorRoot);
    }
    const valStr = formatCurrency(q.sell, q.currency, q.decimals);
    const chgStr = formatPct(q.changePct);
    const cls = `ticker-chg ${
      q.changePct > 0.005 ? 'change-up' : q.changePct < -0.005 ? 'change-down' : 'change-flat'
    }`;
    updateTickerRecord(rec, valStr, chgStr, cls);
  }

  const xu100 = state.bistMap.XU100;
  if (xu100) {
    let rec = tickerNodes.get('XU100');
    if (!rec) {
      rec = createTickerNode('XU100', 'BIST 100', 'data-go-bist', '1');
      tickerGroupPrimary?.appendChild(rec.root);
      tickerGroupMirror?.appendChild(rec.mirrorRoot);
    }
    const valStr = formatNumber(xu100.price, 2);
    const chgStr = formatPct(xu100.changePct);
    const cls = `ticker-chg ${xu100.changePct >= 0 ? 'change-up' : 'change-down'}`;
    updateTickerRecord(rec, valStr, chgStr, cls);
  }

  if (needsInit && tickerGroupPrimary && tickerGroupPrimary.childNodes.length > 0) {
    container.textContent = '';
    container.append(tickerGroupPrimary, tickerGroupMirror);
  }
}

function createMarketRow(q) {
  const tr = document.createElement('tr');
  tr.className = 'clickable';
  tr.dataset.sym = q.id;

  const badgeLabel = q.id === 'GRAM24' ? '24K' : q.id === 'AYAR22' ? '22K' : q.id.slice(0, 3);

  const tdInst = document.createElement('td');
  const instCell = document.createElement('div');
  instCell.className = 'inst-cell';
  const badge = document.createElement('span');
  badge.className = `inst-badge${q.category === 'fx' ? ' fx' : ''}`;
  badge.textContent = badgeLabel;
  const nameWrap = document.createElement('div');
  const nameEl = document.createElement('div');
  nameEl.className = 'inst-name';
  nameEl.textContent = q.name;
  const codeEl = document.createElement('div');
  codeEl.className = 'inst-code';
  codeEl.textContent = q.shortName || q.id;
  nameWrap.append(nameEl, codeEl);
  instCell.append(badge, nameWrap);
  tdInst.appendChild(instCell);

  const buyEl = document.createElement('td');
  buyEl.className = 'right price-cell';

  const sellEl = document.createElement('td');
  sellEl.className = 'right price-cell';

  const tdSpread = document.createElement('td');
  tdSpread.className = 'right hide-sm mono';
  tdSpread.style.color = 'var(--text-secondary)';
  tdSpread.style.fontSize = '0.8rem';
  const spreadValEl = document.createElement('span');
  const spreadPctEl = document.createElement('span');
  spreadPctEl.style.color = 'var(--text-muted)';
  tdSpread.append(spreadValEl, document.createTextNode(' '), spreadPctEl);

  const chgEl = document.createElement('td');
  chgEl.className = 'right mono';
  chgEl.style.fontWeight = '700';

  const tdAct = document.createElement('td');
  tdAct.className = 'right hide-sm';
  const actionsDiv = document.createElement('div');
  actionsDiv.className = 'row-actions';
  const convBtn = document.createElement('button');
  convBtn.className = 'mini-btn';
  convBtn.dataset.act = 'convert';
  convBtn.dataset.sym = q.id;
  convBtn.title = 'Çevir';
  convBtn.textContent = 'Çevir';
  const pfBtn = document.createElement('button');
  pfBtn.className = 'mini-btn';
  pfBtn.dataset.act = 'portfolio';
  pfBtn.dataset.sym = q.id;
  pfBtn.title = 'Portföye Ekle';
  pfBtn.textContent = '+Sepet';
  const alertBtn = document.createElement('button');
  alertBtn.className = 'mini-btn';
  alertBtn.dataset.act = 'alert';
  alertBtn.dataset.sym = q.id;
  alertBtn.title = 'Alarm Kur';
  alertBtn.textContent = '🔔';
  actionsDiv.append(convBtn, pfBtn, alertBtn);
  tdAct.appendChild(actionsDiv);

  tr.append(tdInst, buyEl, sellEl, tdSpread, chgEl, tdAct);

  return {
    tr,
    buyEl,
    sellEl,
    spreadValEl,
    spreadPctEl,
    chgEl,
    lastBuy: '',
    lastSell: '',
    lastSpread: '',
    lastSpreadPct: '',
    lastChg: '',
    lastChgCls: '',
    flashTimer: null
  };
}

function triggerCellFlash(rec, cls) {
  if (rec.flashTimer) {
    clearTimeout(rec.flashTimer);
    rec.flashTimer = null;
  }
  rec.buyEl.classList.remove('flash-up', 'flash-down');
  rec.sellEl.classList.remove('flash-up', 'flash-down');
  rec.buyEl.classList.add(cls);
  rec.sellEl.classList.add(cls);
  rec.flashTimer = setTimeout(() => {
    rec.buyEl.classList.remove('flash-up', 'flash-down');
    rec.sellEl.classList.remove('flash-up', 'flash-down');
    rec.flashTimer = null;
  }, 780);
}

function renderMarketsTable(changedIds = []) {
  const tbody = $('marketsTbody');
  if (!tbody || state.quotes.length === 0) return;

  const filtered = state.quotes.filter((q) => {
    if (state.marketFilter === 'all') return true;
    if (state.marketFilter === 'fav') return state.favorites.includes(q.id);
    return q.category === state.marketFilter;
  });

  const tickTag = $('lastTickTag');
  if (tickTag) {
    tickTag.textContent = `Son güncelleme: ${fmtClockHHMMSS.format(Date.now())}`;
  }

  const nextKey = filtered.map((q) => q.id).join(',');
  const needsRebuild =
    marketRowNodes.size === 0 ||
    renderedMarketFilter !== state.marketFilter ||
    renderedMarketKey !== nextKey;

  if (needsRebuild) {
    marketRowNodes.clear();
    const frag = document.createDocumentFragment();
    for (const q of filtered) {
      const rec = createMarketRow(q);
      marketRowNodes.set(q.id, rec);
      frag.appendChild(rec.tr);
    }
    tbody.textContent = '';
    tbody.appendChild(frag);
    renderedMarketFilter = state.marketFilter;
    renderedMarketKey = nextKey;
  }

  const changedSet = changedIds.length > 0 ? new Set(changedIds) : null;

  for (const q of filtered) {
    const rec = marketRowNodes.get(q.id);
    if (!rec) continue;

    rec.tr.classList.toggle('selected', q.id === state.selectedSymbol);

    const buyStr = formatCurrency(q.buy, q.currency, q.decimals);
    const sellStr = formatCurrency(q.sell, q.currency, q.decimals);
    const spreadStr = formatCurrency(q.spread, q.currency, q.decimals);
    const spreadPctStr = `(%${formatNumber(q.spreadPct, 2)})`;
    const chgStr = formatPct(q.changePct);
    const chgCls = `right mono ${
      q.changePct > 0.005 ? 'change-up' : q.changePct < -0.005 ? 'change-down' : 'change-flat'
    }`;

    if (rec.lastBuy !== buyStr) {
      rec.buyEl.textContent = buyStr;
      rec.lastBuy = buyStr;
    }
    if (rec.lastSell !== sellStr) {
      rec.sellEl.textContent = sellStr;
      rec.lastSell = sellStr;
    }
    if (rec.lastSpread !== spreadStr) {
      rec.spreadValEl.textContent = spreadStr;
      rec.lastSpread = spreadStr;
    }
    if (rec.lastSpreadPct !== spreadPctStr) {
      rec.spreadPctEl.textContent = spreadPctStr;
      rec.lastSpreadPct = spreadPctStr;
    }
    if (rec.lastChg !== chgStr) {
      rec.chgEl.textContent = chgStr;
      rec.lastChg = chgStr;
    }
    if (rec.lastChgCls !== chgCls) {
      rec.chgEl.className = chgCls;
      rec.lastChgCls = chgCls;
    }

    if (changedSet && changedSet.has(q.id)) {
      const prevSell = state.prevSellMap[q.id];
      if (Number.isFinite(prevSell)) {
        if (q.sell > prevSell) triggerCellFlash(rec, 'flash-up');
        else if (q.sell < prevSell) triggerCellFlash(rec, 'flash-down');
      }
    }
  }
}

// =========================================================================
// 1G / 1H / 1A Interactive Chart
// =========================================================================
function selectChartSymbol(sym, { scrollOnMobile = false } = {}) {
  state.selectedSymbol = sym;
  renderMarketsTable([]);
  loadMainChart();
  if (scrollOnMobile && window.innerWidth < 1040) {
    $('mainChartPanel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function updateChartHeaderLive() {
  const q = state.quotesMap[state.selectedSymbol];
  if (!q) return;
  $('chartSymbolTitle').textContent = q.name;
  $('chartSymbolSub').textContent = `Serbest Piyasa • ${q.shortName || q.id}`;
  $('chartLivePrice').textContent = formatCurrency(q.sell, q.currency, q.decimals);
  $('statSpread').textContent = `${formatCurrency(q.spread, q.currency, q.decimals)} (%${formatNumber(q.spreadPct, 2)})`;
  const favBtn = $('chartFavBtn');
  if (favBtn) {
    const isFav = state.favorites.includes(q.id);
    favBtn.textContent = isFav ? '★' : '☆';
    favBtn.classList.toggle('active', isFav);
    favBtn.setAttribute('aria-pressed', String(isFav));
  }
  if (mainChart && state.chartRange === '1G') {
    mainChart.appendLiveTick(q.sell);
  }
}

async function loadMainChart() {
  const q = state.quotesMap[state.selectedSymbol];
  if (!q || !mainChart) return;
  updateChartHeaderLive();

  try {
    const res = await fetch(
      `/api/history/${encodeURIComponent(state.selectedSymbol)}?range=${encodeURIComponent(state.chartRange)}`
    );
    if (!res.ok) throw new Error('History failed');
    const data = await res.json();
    mainChart.setData(data.points || [], {
      currency: q.currency,
      decimals: q.decimals,
      range: state.chartRange
    });
    const st = data.stats || {};
    $('statOpen').textContent = formatCurrency(st.open, q.currency, q.decimals);
    $('statHigh').textContent = formatCurrency(st.high, q.currency, q.decimals);
    $('statLow').textContent = formatCurrency(st.low, q.currency, q.decimals);
    const chgEl = $('chartPeriodChange');
    chgEl.textContent = `${state.chartRange}: ${formatPct(st.changePct)}`;
    chgEl.className = `tag ${st.changePct >= 0 ? 'up' : 'down'}`;
  } catch (err) {
    console.warn('Chart load error:', err);
  }
}

// =========================================================================
// Bidirectional TL / Gold / USD / EUR Converter (%0,2 BSMV)
// =========================================================================
function populateAssetSelectors() {
  const convOptions = [
    `<option value="TRY">Türk Lirası (TRY ₺)</option>`,
    ...state.quotes.map((q) => `<option value="${q.id}">${q.name} (${q.shortName})</option>`)
  ].join('');

  $('convFromAsset').innerHTML = convOptions;
  $('convToAsset').innerHTML = convOptions;
  $('convFromAsset').value = state.conv.fromAsset;
  $('convToAsset').value = state.conv.toAsset;

  populatePortfolioAssetSelect();
  $('pfAsset').value = 'GRAM24';
  syncPortfolioDefaultPrice();

  const alertOptions = [
    ...state.quotes.map((q) => `<option value="${q.id}">${q.name} (Spot)</option>`),
    ...(state.bist.indices || []).map((b) => `<option value="${b.id}">${b.name} (BIST)</option>`),
    ...(state.bist.stocks || []).map((b) => `<option value="${b.id}">${b.id} — ${b.name}</option>`)
  ].join('');
  $('alertSymbol').innerHTML = alertOptions;
  prefillAlertPrice();

  const advSel = $('advisorSymbol');
  if (advSel) {
    advSel.innerHTML = alertOptions;
    advSel.value = state.advisorSymbol || 'GRAM24';
  }

  $('pfDate').value = new Date().toISOString().slice(0, 10);
}

function normalizeCustomCode(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9._-]/g, '')
    .slice(0, 16);
}

function getAllPortfolioQuotesMap() {
  const merged = { ...state.quotesMap };
  for (const s of state.bist?.stocks || []) {
    merged[s.id] = {
      id: s.id,
      name: `${s.id} — ${s.name}`,
      shortName: s.id,
      category: 'bist',
      currency: 'TRY',
      unit: 'lot',
      buy: s.price,
      sell: s.price,
      changePct: s.changePct || 0
    };
  }
  for (const f of state.tefasFunds || []) {
    merged[f.code] = {
      id: f.code,
      name: `${f.code} — ${f.name}`,
      shortName: f.code,
      category: 'fund',
      currency: 'TRY',
      unit: 'pay',
      buy: f.unitPrice,
      sell: f.unitPrice,
      stopajPct: f.stopajPct,
      return1w: f.return1w,
      return1m: f.return1m,
      return1y: f.return1y,
      changePct: f.dailyRatePct || 0
    };
  }
  for (const c of state.customAssets || []) {
    const code = normalizeCustomCode(c?.code);
    if (!code) continue;
    if (merged[code] && !c.overridePrice) continue;
    const lp = Number(c.livePrice);
    const safePrice = Number.isFinite(lp) && lp > 0 ? lp : 0;
    merged[code] = {
      id: code,
      name: c.name ? `${code} — ${c.name}` : `${code} (Özel Varlık)`,
      shortName: code,
      category: c.category || 'fund',
      currency: 'TRY',
      unit: c.unit || (c.category === 'bist' ? 'lot' : c.category === 'fund' ? 'pay' : 'adet'),
      isCustom: true,
      buy: safePrice,
      sell: safePrice,
      changePct: Number(c.changePct || 0)
    };
  }
  return merged;
}

function populatePortfolioAssetSelect() {
  const sel = $('pfAsset');
  if (!sel) return;
  const prev = sel.value || 'GRAM24';
  const goldFxOpts = state.quotes.map((q) => `<option value="${q.id}">${escapeHtml(q.name)}</option>`).join('');
  const bistOpts = (state.bist?.stocks || [])
    .map((s) => `<option value="${s.id}">${escapeHtml(s.id)} — ${escapeHtml(s.name)} (BIST)</option>`)
    .join('');
  const fundOpts = (state.tefasFunds || [])
    .map((f) => `<option value="${f.code}">${escapeHtml(f.code)} — ${escapeHtml(f.name)} (TEFAS)</option>`)
    .join('');
  const knownCodes = new Set([
    ...state.quotes.map((q) => q.id),
    ...(state.bist?.stocks || []).map((s) => s.id),
    ...(state.tefasFunds || []).map((f) => f.code)
  ]);
  const customOpts = (state.customAssets || [])
    .filter((c) => c?.code && !knownCodes.has(normalizeCustomCode(c.code)))
    .map((c) => {
      const code = normalizeCustomCode(c.code);
      const label = c.name ? `${code} — ${c.name}` : `${code} (Özel)`;
      return `<option value="${escapeHtml(code)}">${escapeHtml(label)}</option>`;
    })
    .join('');

  sel.innerHTML = `
    <optgroup label="Altın & Döviz (Serbest Piyasa)">${goldFxOpts}</optgroup>
    ${bistOpts ? `<optgroup label="Borsa İstanbul (BIST)">${bistOpts}</optgroup>` : ''}
    ${fundOpts ? `<optgroup label="TEFAS Yatırım Fonları">${fundOpts}</optgroup>` : ''}
    ${customOpts ? `<optgroup label="Özel Eklediklerim">${customOpts}</optgroup>` : ''}
  `;
  if ([...sel.options].some((o) => o.value === prev)) {
    sel.value = prev;
  }
}

function upsertCustomPortfolioAsset(rawCode, { category = 'fund', name = '', livePrice = 0, changePct = 0 } = {}) {
  const code = normalizeCustomCode(rawCode);
  if (!code || code.length < 2) return null;

  const existingIdx = state.customAssets.findIndex((c) => normalizeCustomCode(c.code) === code);
  const defaultUnit = category === 'bist' ? 'lot' : category === 'fund' ? 'pay' : 'adet';
  const defaultName =
    name ||
    (category === 'fund'
      ? 'Özel Yatırım Fonu'
      : category === 'bist'
        ? 'Özel Hisse Senedi'
        : 'Özel Varlık');

  if (existingIdx >= 0) {
    const prev = state.customAssets[existingIdx];
    state.customAssets[existingIdx] = {
      ...prev,
      code,
      category: category || prev.category || 'fund',
      unit: defaultUnit || prev.unit || 'pay',
      name: name || prev.name || defaultName,
      livePrice: livePrice > 0 ? livePrice : prev.livePrice || 0,
      changePct: Number.isFinite(changePct) && changePct !== 0 ? changePct : prev.changePct || 0
    };
  } else {
    state.customAssets.push({
      code,
      name: defaultName,
      category,
      unit: defaultUnit,
      livePrice: livePrice > 0 ? livePrice : 0,
      changePct: Number.isFinite(changePct) ? changePct : 0
    });
  }
  saveJson(STORAGE_KEYS.customAssets, state.customAssets);
  populatePortfolioAssetSelect();
  return code;
}

function setPortfolioSelectedAsset(rawCode) {
  const code = resolveAssetAlias(rawCode) || String(rawCode || '').trim().toUpperCase();
  if (!code) return '';
  state.pfSelectedAsset = code;
  const allMap = getAllPortfolioQuotesMap();
  const sel = $('pfAsset');
  if (sel) {
    if (![...sel.options].some((o) => o.value === code)) {
      const opt = document.createElement('option');
      opt.value = code;
      opt.textContent = allMap[code]?.name || code;
      sel.appendChild(opt);
    }
    sel.value = code;
  }
  const badgeText = $('pfSelectedBadgeText');
  if (badgeText) {
    const item = allMap[code];
    const lp = Number(item?.sell || item?.buy || 0);
    const dec = item?.category === 'fund' ? 4 : 2;
    badgeText.textContent = item
      ? `${item.name}${lp > 0 ? ` • ${formatTRY(lp, dec)}` : ''}`
      : code;
  }
  document.querySelectorAll('#pfQuickTypes .pf-3d-btn').forEach((b) => {
    const q = b.dataset.pfQuick;
    const cat = b.dataset.pfQuickSearch;
    const itemCat = allMap[code]?.category;
    b.classList.toggle('active', Boolean((q && q === code) || (cat && cat === itemCat)));
  });
  syncPortfolioFormModeUi();
  return code;
}

function updatePf3dTilePrices() {
  for (const id of ['GRAM24', 'EURTRY', 'USDTRY', 'CEYREK']) {
    const el = $(`pfTilePrice${id}`);
    const q = state.quotesMap[id];
    if (el && q?.sell > 0) {
      el.textContent = formatTRY(q.sell, id === 'EURTRY' || id === 'USDTRY' ? 2 : 0);
    }
  }
}

function pickPortfolioAsset(code) {
  populatePortfolioAssetSelect();
  const resolved = setPortfolioSelectedAsset(code);
  if (!resolved) return;
  const allMap = getAllPortfolioQuotesMap();
  if ($('pfAssetSearch')) $('pfAssetSearch').value = allMap[resolved]?.name || resolved;
  $('pfAssetSuggest')?.classList.add('hidden');
  $('pfAssetSearchClear')?.classList.remove('hidden');
  const todayIso = new Date().toISOString().slice(0, 10);
  if ($('pfDate')?.value && $('pfDate').value < todayIso) fetchPortfolioPriceOnDate();
  else syncPortfolioDefaultPrice();
  updatePortfolioTxPreview();
}

async function selectOrAddCustomPortfolioAsset(rawCode, category = 'fund') {
  const aliasId = resolveAssetAlias(rawCode);
  if (aliasId && getAllPortfolioQuotesMap()[aliasId]) {
    pickPortfolioAsset(aliasId);
    return aliasId;
  }
  const code = upsertCustomPortfolioAsset(rawCode, { category });
  if (!code) {
    showToast('Lütfen en az 2 karakterli geçerli bir varlık/fon kodu yazın.', 'down');
    return null;
  }
  setPortfolioSelectedAsset(code);
  if ($('pfAssetSearch')) $('pfAssetSearch').value = code;
  $('pfAssetSuggest')?.classList.add('hidden');
  $('pfAssetSearchClear')?.classList.toggle('hidden', false);
  if ($('pfTxBsmv')) $('pfTxBsmv').checked = false;

  const hintEl = $('pfDatePriceHint');
  if (category === 'fund') {
    if (hintEl) hintEl.textContent = `${code} için TEFAS.gov.tr canlı fiyat sorgulanıyor...`;
    try {
      const res = await fetch(`/api/tefas/lookup/${encodeURIComponent(code)}`, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (data?.found && data.fund) {
          upsertCustomPortfolioAsset(code, {
            category: 'fund',
            name: data.fund.name,
            livePrice: Number(data.fund.unitPrice || 0),
            changePct: Number(data.fund.dailyRatePct || 0)
          });
          if (sel) sel.value = code;
          if ($('pfAssetSearch')) $('pfAssetSearch').value = `${code} — ${data.fund.name}`;
          const todayIso = new Date().toISOString().slice(0, 10);
          if ($('pfDate')?.value && $('pfDate').value < todayIso) {
            fetchPortfolioPriceOnDate();
          } else if ($('pfUnitPrice') && data.fund.unitPrice > 0) {
            $('pfUnitPrice').value = Number(data.fund.unitPrice.toFixed(4));
          }
          if (hintEl) {
            hintEl.textContent = `${code} TEFAS canlı fiyatı bulundu: ${formatTRY(data.fund.unitPrice, 4)}`;
          }
          renderPortfolio();
          showToast(`${code} TEFAS canlı verisi bulundu ve seçildi!`, 'up');
          return code;
        }
      }
    } catch {
      // Fall through cleanly to manual entry
    }
  }

  if (hintEl) {
    hintEl.textContent = `${code} özel varlık olarak eklendi — alış birim fiyatını yazıp Portföye Ekle'ye basabilirsin.`;
  }
  if ($('pfUnitPrice')) $('pfUnitPrice').focus();
  showToast(`${code} özel varlık olarak listeye eklendi. Miktar ve fiyat girerek sepete ekleyebilirsin.`, 'up');
  return code;
}

function renderPortfolioAssetSuggest(rawQuery) {
  const dd = $('pfAssetSuggest');
  const clearBtn = $('pfAssetSearchClear');
  if (!dd) return;
  const qRaw = String(rawQuery || '').trim();
  clearBtn?.classList.toggle('hidden', !qRaw);
  if (!qRaw) {
    dd.classList.add('hidden');
    dd.innerHTML = '';
    return;
  }

  const qNorm = normalizeTr(qRaw);
  const codeCandidate = normalizeCustomCode(qRaw);
  const allMap = getAllPortfolioQuotesMap();
  const matches = [];
  const aliasId = resolveAssetAlias(qRaw);
  let hasExactCode = Boolean(aliasId && allMap[aliasId]);

  for (const item of Object.values(allMap)) {
    const idNorm = normalizeTr(item.id);
    const nameNorm = normalizeTr(item.name);
    if (item.id.toUpperCase() === codeCandidate) hasExactCode = true;
    const isExact = idNorm === qNorm;
    const isPrefix = idNorm.startsWith(qNorm) || nameNorm.startsWith(qNorm);
    const isAlias = Boolean(aliasId && item.id === aliasId);
    const isMatch = isAlias || isExact || isPrefix || idNorm.includes(qNorm) || nameNorm.includes(qNorm);
    if (!isMatch) continue;
    const score = isAlias ? 110 : isExact ? 100 : idNorm.startsWith(qNorm) ? 80 : isPrefix ? 60 : 40;
    const catLabel =
      item.category === 'fund'
        ? 'TEFAS Fon'
        : item.category === 'bist'
          ? 'BIST'
          : item.category === 'fx'
            ? 'Döviz'
            : item.category === 'gold'
              ? 'Altın'
              : 'Özel';
    const priceVal = Number(item.sell || item.buy || 0);
    const dec = item.category === 'fund' ? 4 : 2;
    matches.push({
      score,
      id: item.id,
      name: item.name,
      catLabel,
      priceText: priceVal > 0 ? formatTRY(priceVal, dec) : 'Elle fiyat'
    });
  }

  matches.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id, 'tr'));
  const top = matches.slice(0, 8);

  const itemsHtml = top
    .map(
      (m) => `<button type="button" class="bist-search-item" role="option" data-pf-pick="${escapeHtml(m.id)}">
        <div style="min-width:0">
          <div style="display:flex;align-items:center;gap:6px">
            <strong>${escapeHtml(m.id)}</strong>
            <span class="tag">${escapeHtml(m.catLabel)}</span>
          </div>
          <div class="inst-code" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:260px">${escapeHtml(m.name)}</div>
        </div>
        <span class="mono" style="font-weight:700;flex-shrink:0">${escapeHtml(m.priceText)}</span>
      </button>`
    )
    .join('');

  const customAddHtml =
    !hasExactCode && codeCandidate.length >= 2
      ? `<div class="pf-custom-add-box">
          <div class="pf-custom-add-head">"${escapeHtml(codeCandidate)}" listede yok — özel olarak ekle:</div>
          <div class="pf-custom-add-actions">
            <button type="button" class="mini-btn" data-pf-custom-code="${escapeHtml(codeCandidate)}" data-pf-custom-cat="fund">+ Fon / PPF (${escapeHtml(codeCandidate)})</button>
            <button type="button" class="mini-btn" data-pf-custom-code="${escapeHtml(codeCandidate)}" data-pf-custom-cat="bist">+ Hisse (BIST)</button>
            <button type="button" class="mini-btn" data-pf-custom-code="${escapeHtml(codeCandidate)}" data-pf-custom-cat="other">+ Diğer Varlık</button>
          </div>
        </div>`
      : '';

  dd.innerHTML =
    itemsHtml +
    customAddHtml +
    (!itemsHtml && !customAddHtml ? `<div class="bist-search-empty">Eşleşen varlık bulunamadı. Eklemek için en az 2 karakterli kod yazın.</div>` : '');
  dd.classList.remove('hidden');
}

function getAssetLabel(id) {
  if (id === 'TRY') return 'TL';
  const allMap = getAllPortfolioQuotesMap();
  return allMap[id]?.shortName || id;
}

function recalculateConverter(updateOppositeInput = true) {
  if (!selectorsPopulated) return;
  const fromAsset = $('convFromAsset').value;
  const toAsset = $('convToAsset').value;
  const includeBsmv = $('convBsmvToggle').checked;
  state.conv.fromAsset = fromAsset;
  state.conv.toAsset = toAsset;
  state.conv.includeBsmv = includeBsmv;

  $('convFromUnitLabel').textContent = getAssetLabel(fromAsset);
  $('convToUnitLabel').textContent = getAssetLabel(toAsset);

  const direction = state.conv.lastEdited === 'to' ? 'reverse' : 'forward';
  const rawInput =
    direction === 'forward'
      ? Number.parseFloat($('convFromAmount').value)
      : Number.parseFloat($('convToAmount').value);
  const amount = Number.isFinite(rawInput) && rawInput >= 0 ? rawInput : 0;

  const result = convertAssets({
    fromAsset,
    toAsset,
    amount,
    quotesMap: state.quotesMap,
    rateMode: state.conv.rateMode,
    includeBsmv,
    direction
  });

  if (updateOppositeInput || direction === 'forward') {
    if (direction === 'forward') {
      const dec = toAsset === 'TRY' ? 2 : 4;
      $('convToAmount').value = result.toAmount > 0 ? Number(result.toAmount.toFixed(dec)) : '';
    } else {
      const dec = fromAsset === 'TRY' ? 2 : 4;
      $('convFromAmount').value = result.fromAmount > 0 ? Number(result.fromAmount.toFixed(dec)) : '';
    }
  }

  const unitRate = convertAssets({
    fromAsset,
    toAsset,
    amount: 1,
    quotesMap: state.quotesMap,
    rateMode: state.conv.rateMode,
    includeBsmv,
    direction: 'forward'
  });

  $('convUnitRateBadge').textContent = `1 ${getAssetLabel(fromAsset)} = ${formatNumber(
    unitRate.toAmount,
    toAsset === 'TRY' ? 2 : 4
  )} ${getAssetLabel(toAsset)}`;

  const taxBadge = $('convTaxBadge');
  taxBadge.textContent = result.taxApplied ? '%0,2 BSMV Uygulandı' : 'BSMV Muaf / Kapalı';
  taxBadge.className = `tag ${result.taxApplied ? 'gold' : ''}`;

  const modeNames = { sell: 'Serbest Piyasa Satış', buy: 'Serbest Piyasa Alış', mid: 'Orta Kur' };
  $('convReceipt').innerHTML = `
    <div class="receipt-row">
      <span>Kur Bazı</span>
      <strong>${modeNames[state.conv.rateMode]}</strong>
    </div>
    <div class="receipt-row">
      <span>Kaynak Tutar</span>
      <strong class="mono">${formatNumber(result.fromAmount, fromAsset === 'TRY' ? 2 : 4)} ${getAssetLabel(fromAsset)}</strong>
    </div>
    <div class="receipt-row">
      <span>Brüt TL Karşılığı</span>
      <strong class="mono">${formatTRY(result.grossTry, 2)}</strong>
    </div>
    <div class="receipt-row">
      <span>BSMV (%0,2)</span>
      <strong class="mono" style="color:${result.taxApplied ? 'var(--gold-bright)' : 'var(--text-muted)'}">
        ${result.taxApplied ? formatTRY(result.bsmvTry, 2) : '0,00 ₺'}
      </strong>
    </div>
    <div class="receipt-row">
      <span>Net Varlık Değeri</span>
      <strong class="mono">${formatTRY(result.netTry, 2)}</strong>
    </div>
    <div class="receipt-row total">
      <span>Hedef Karşılık</span>
      <span class="mono">${formatNumber(result.toAmount, toAsset === 'TRY' ? 2 : 4)} ${getAssetLabel(toAsset)}</span>
    </div>
  `;
}

// =========================================================================
// Weighted Average Cost Portfolio Tracker
// =========================================================================
function parsePortfolioNumber(raw, { integerLikely = false } = {}) {
  const s = String(raw ?? '')
    .trim()
    .replace(/\s+/g, '');
  if (!s) return NaN;
  const hasDot = s.includes('.');
  const hasComma = s.includes(',');
  let normalized = s;
  if (hasDot && hasComma) {
    // e.g. 112.934,50 -> 112934.50
    normalized = s.replace(/\./g, '').replace(',', '.');
  } else if (hasComma) {
    // e.g. 2,0247 -> 2.0247
    normalized = s.replace(',', '.');
  } else if (hasDot) {
    const dotCount = (s.match(/\./g) || []).length;
    if (dotCount > 1) {
      // e.g. 1.125.000 -> 1125000
      normalized = s.replace(/\./g, '');
    } else if (integerLikely && /^[1-9]\d{0,2}\.\d{3}$/.test(s)) {
      // Turkish thousands separator on fund pay / BIST lot counts (e.g. 112.934 -> 112934)
      normalized = s.replace(/\./g, '');
    }
  }
  const num = Number.parseFloat(normalized);
  return Number.isFinite(num) ? num : NaN;
}

function isIntegerQtyAsset(assetCode) {
  const allMap = getAllPortfolioQuotesMap();
  const q = allMap[assetCode];
  return Boolean(!q || q.category === 'fund' || q.category === 'bist');
}

function updatePortfolioTxPreview() {
  const box = $('pfTxPreview');
  if (!box) return;
  const asset = $('pfAsset')?.value || state.pfSelectedAsset || '';
  const side = $('pfSide')?.value || 'buy';
  const includeBsmv = Boolean($('pfTxBsmv')?.checked);
  const isTry = state.pfInputMode === 'try';
  const integerLikely = isTry ? true : isIntegerQtyAsset(asset);
  const rawInput = parsePortfolioNumber($('pfQty')?.value, { integerLikely });
  const unitPrice = parsePortfolioNumber($('pfUnitPrice')?.value, { integerLikely: false });
  if (!asset || !Number.isFinite(rawInput) || rawInput <= 0 || !Number.isFinite(unitPrice) || unitPrice <= 0) {
    box.classList.add('hidden');
    return;
  }
  const qty = isTry ? rawInput / unitPrice : rawInput;
  const allMap = getAllPortfolioQuotesMap();
  const q = allMap[asset];
  const unit = q?.unit || (q?.category === 'bist' ? 'lot' : q?.category === 'fund' ? 'pay' : 'adet');
  const priceDec = q?.category === 'fund' ? 4 : 2;
  const effUnit = side === 'buy' && includeBsmv ? unitPrice * (1 + BSMV_RATE) : unitPrice;
  const totalTry = qty * effUnit;
  const livePrice = getUnitTryPrice(asset, allMap, side === 'sell' ? 'sell' : 'buy');
  const liveNowHtml =
    side === 'buy' && livePrice > 0 && Math.abs(livePrice - unitPrice) / unitPrice > 0.002
      ? `<span class="inst-code mono">Bugünkü değer: <strong>${formatTRY(qty * livePrice, 2)}</strong></span>`
      : '';
  let sellBreakdownHtml = '';
  if (side === 'sell') {
    const { holdings } = calculatePortfolio(state.portfolioTx, allMap, state.pfValuationMode, Date.now(), state.pfCostMethod);
    const holding = holdings.find((h) => h.asset === asset);
    if (holding && holding.qty > 0) {
      const sellQty = Math.min(qty, holding.qty);
      const ratioPct = (sellQty / holding.qty) * 100;
      const costBasis = sellQty * holding.avgCost;
      const estPnl = sellQty * unitPrice - costBasis;
      const estPct = costBasis > 0 ? (estPnl / costBasis) * 100 : 0;
      const estUp = estPnl >= 0;
      const stopajPct = holding.stopajPct || 0;
      const estStopaj = estPnl > 0 && stopajPct > 0 ? estPnl * (stopajPct / 100) : 0;
      const netProceeds = sellQty * unitPrice - estStopaj;
      const stopajNote =
        estStopaj >= 0.5
          ? ` • Stopaj (%${formatNumber(stopajPct, 1)}): -${formatTRY(estStopaj, 2)} • Net ele geçen: <strong>${formatTRY(netProceeds, 2)}</strong>`
          : '';
      sellBreakdownHtml = `<span class="pf-sell-preview-pnl mono">Satış oranı: <strong>%${formatNumber(ratioPct, 1)}</strong> • Sadece satılan kısım kârı: <strong class="${estUp ? 'change-up' : 'change-down'}">${estUp ? '+' : ''}${formatTRY(estPnl, 2)} (${formatPct(estPct)})</strong>${stopajNote}</span>`;
    }
  }
  box.innerHTML = `
    <span class="mono">İşlem Özeti: <strong>${formatNumber(qty, qty % 1 === 0 ? 0 : 3)} ${escapeHtml(unit)}</strong> × ${formatTRY(
      unitPrice,
      priceDec
    )}${side === 'buy' && includeBsmv ? ' (+BSMV)' : ''} = <strong class="change-up">${formatTRY(totalTry, 2)}</strong></span>
    ${liveNowHtml}
    ${sellBreakdownHtml}
  `;
  box.classList.remove('hidden');
}

function cancelEditPortfolioTx() {
  state.pfEditingTxId = null;
  $('pfEditBanner')?.classList.add('hidden');
  $('pfCancelEditBtn')?.classList.add('hidden');
  if ($('pfSubmitBtn')) $('pfSubmitBtn').textContent = 'Portföye Ekle';
  if ($('pfQty')) $('pfQty').value = '';
  updatePortfolioTxPreview();
}

function startEditPortfolioTx(txId) {
  const tx = state.portfolioTx.find((t) => t.id === txId);
  if (!tx) return;
  openPfAddCard();
  state.pfEditingTxId = tx.id;
  populatePortfolioAssetSelect();
  const allMap = getAllPortfolioQuotesMap();
  if ($('pfAsset')) {
    if (![...$('pfAsset').options].some((o) => o.value === tx.asset)) {
      upsertCustomPortfolioAsset(tx.asset, { category: 'fund', livePrice: tx.unitPrice });
    }
    $('pfAsset').value = tx.asset;
  }
  if ($('pfAssetSearch')) {
    $('pfAssetSearch').value = allMap[tx.asset]?.name || tx.asset;
    $('pfAssetSearchClear')?.classList.remove('hidden');
  }
  if ($('pfSide')) $('pfSide').value = tx.side || 'buy';
  if ($('pfQty')) $('pfQty').value = String(tx.qty);
  if ($('pfDate')) $('pfDate').value = tx.date || new Date().toISOString().slice(0, 10);
  if ($('pfUnitPrice')) $('pfUnitPrice').value = String(tx.unitPrice);
  if ($('pfTxBsmv')) $('pfTxBsmv').checked = Boolean(tx.includeBsmv);

  if ($('pfEditBannerText')) {
    $('pfEditBannerText').textContent = `Düzenleme Modu: ${getAssetLabel(tx.asset)} • ${tx.date} işlemini güncelliyorsun`;
  }
  $('pfEditBanner')?.classList.remove('hidden');
  $('pfCancelEditBtn')?.classList.remove('hidden');
  if ($('pfSubmitBtn')) $('pfSubmitBtn').textContent = 'İşlemi Güncelle';
  syncPortfolioFormModeUi();
  updatePortfolioTxPreview();
  $('portfolioTxForm')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  openPfAddCard();
  $('pfQty')?.focus();
}

function prefillAddMoreForAsset(assetCode) {
  openPfAddCard();
  cancelEditPortfolioTx();
  populatePortfolioAssetSelect();
  const allMap = getAllPortfolioQuotesMap();
  if ($('pfAsset')) $('pfAsset').value = assetCode;
  if ($('pfAssetSearch')) {
    $('pfAssetSearch').value = allMap[assetCode]?.name || assetCode;
    $('pfAssetSearchClear')?.classList.remove('hidden');
  }
  if ($('pfSide')) $('pfSide').value = 'buy';
  if ($('pfDate')) $('pfDate').value = new Date().toISOString().slice(0, 10);
  syncPortfolioDefaultPrice();
  updatePortfolioTxPreview();
  $('portfolioTxForm')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  openPfAddCard();
  $('pfQty')?.focus();
  showToast(`${getAssetLabel(assetCode)} seçildi — yeni alım/satım miktarını girebilirsin.`, 'up');
}

function getCurrentHoldingForAsset(assetCode) {
  if (!assetCode) return null;
  const allMap = getAllPortfolioQuotesMap();
  const { holdings } = calculatePortfolio(state.portfolioTx, allMap, state.pfValuationMode);
  return holdings.find((h) => h.asset === assetCode) || null;
}

function syncPortfolioFormModeUi() {
  const side = $('pfSide')?.value || 'buy';
  const mode = state.pfInputMode || 'qty';
  const isSell = side === 'sell';
  const isTry = mode === 'try';
  const asset = $('pfAsset')?.value || state.pfSelectedAsset || '';

  const sideGroup = $('pfSideToggle');
  if (sideGroup) {
    const chip = sideGroup.querySelector(`[data-pf-side="${side}"]`);
    if (chip) setActiveChip(sideGroup, chip);
  }
  const modeGroup = $('pfInputModeGroup');
  if (modeGroup) {
    const chip = modeGroup.querySelector(`[data-pf-inmode="${mode}"]`);
    if (chip) setActiveChip(modeGroup, chip);
  }

  if ($('pfQtyLabel')) {
    $('pfQtyLabel').textContent = isTry
      ? isSell
        ? 'Satış Tutarı (₺)'
        : 'Alış Tutarı (₺)'
      : isSell
        ? 'Satılacak Adet / Pay / Gram'
        : 'Adet / Pay / Gram';
  }
  if ($('pfQty')) {
    $('pfQty').placeholder = isTry ? 'Örn: 5.000 veya 50.000' : isSell ? 'Örn: 100 veya 2470' : 'Örn: 112.934 veya 2630';
  }
  if ($('pfUnitPriceLabel')) $('pfUnitPriceLabel').textContent = isSell ? 'Satış Fiyatı (₺)' : 'Alış Fiyatı (₺)';
  if ($('pfDateLabel')) $('pfDateLabel').textContent = isSell ? 'Satış Tarihi' : 'Alış Tarihi';

  const submitBtn = $('pfSubmitBtn');
  if (submitBtn && !state.pfEditingTxId) {
    submitBtn.textContent = isSell ? 'Satışı Kaydet' : 'Portföye Ekle';
    submitBtn.classList.toggle('sell-mode', isSell);
  } else if (submitBtn) {
    submitBtn.classList.remove('sell-mode');
  }

  const availRow = $('pfSellAvailRow');
  const availTxt = $('pfSellAvailText');
  if (availRow && availTxt) {
    const h = isSell ? getCurrentHoldingForAsset(asset) : null;
    if (isSell && h && h.qty > 0) {
      const qtyStr = formatNumber(h.qty, h.qty % 1 === 0 ? 0 : 3);
      availTxt.textContent = `Mevcut: ${qtyStr} ${h.unit} (~${formatTRY(h.currentValue, 0)})`;
      availRow.classList.remove('hidden');
    } else {
      availRow.classList.add('hidden');
    }
  }
}

function prefillSellForAsset(assetCode) {
  openPfAddCard();
  cancelEditPortfolioTx();
  populatePortfolioAssetSelect();
  setPortfolioSelectedAsset(assetCode);
  const allMap = getAllPortfolioQuotesMap();
  if ($('pfAssetSearch')) {
    $('pfAssetSearch').value = allMap[assetCode]?.name || assetCode;
    $('pfAssetSearchClear')?.classList.remove('hidden');
  }
  if ($('pfSide')) $('pfSide').value = 'sell';
  if ($('pfDate')) $('pfDate').value = new Date().toISOString().slice(0, 10);
  syncPortfolioDefaultPrice();
  syncPortfolioFormModeUi();
  updatePortfolioTxPreview();
  $('portfolioTxForm')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  $('pfQty')?.focus();
  showToast(`${getAssetLabel(assetCode)} satış modu açıldı — ister adet ister Tutar (₺) ile satabilirsin.`, 'up');
}

function syncPortfolioDefaultPrice() {
  const asset = $('pfAsset')?.value;
  if (!asset) return;
  const side = $('pfSide')?.value === 'sell' ? 'buy' : 'sell';
  const allMap = getAllPortfolioQuotesMap();
  const price = getUnitTryPrice(asset, allMap, side);
  const q = allMap[asset];
  const isGoldOrFx = q && (q.category === 'gold' || q.category === 'fx');
  if ($('pfTxBsmv')) $('pfTxBsmv').checked = Boolean(isGoldOrFx);
  if (price > 0 && $('pfUnitPrice')) {
    const dec = q?.category === 'fund' ? 4 : 2;
    $('pfUnitPrice').value = Number(price.toFixed(dec));
  }
  updatePortfolioTxPreview();
}

async function fetchPortfolioPriceOnDate() {
  const asset = $('pfAsset')?.value;
  const date = $('pfDate')?.value;
  const hintEl = $('pfDatePriceHint');
  if (!asset || !date) return;
  const todayIso = new Date().toISOString().slice(0, 10);
  if (date >= todayIso) {
    syncPortfolioDefaultPrice();
    if (hintEl) hintEl.textContent = 'Bugünün güncel canlı piyasa fiyatı uygulandı.';
    return;
  }
  if (hintEl) hintEl.textContent = `${date} tarihli piyasa fiyatı aranıyor...`;
  try {
    const res = await fetch(
      `/api/price-on-date?asset=${encodeURIComponent(asset)}&date=${encodeURIComponent(date)}`,
      { cache: 'no-store' }
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.price > 0 && $('pfUnitPrice')) {
      $('pfUnitPrice').value = data.price;
      const pctCls = data.changeSincePct >= 0 ? '+' : '';
      if (hintEl) {
        const tag = data.source === 'tefas-official' ? ' ✓ resmi TEFAS fiyatı' : data.estimated ? ' ⚠ tahmini — gerçek alış fiyatını elle girin' : '';
        hintEl.textContent = `${data.matchedDate} fiyatı getirildi: ${formatTRY(
          data.price,
          data.category === 'fund' ? 4 : 2
        )} • O günden bugüne ${pctCls}%${formatNumber(data.changeSincePct, 2)}${tag}`;
      }
      updatePortfolioTxPreview();
    }
  } catch {
    if (hintEl) hintEl.textContent = 'Seçilen tarih için fiyat bulunamadı, birim fiyatı elle girebilirsiniz.';
  }
}

async function runPortfolioAiXray() {
  const box = $('pfAiXrayBox');
  if (!box) return;
  const allMap = getAllPortfolioQuotesMap();
  const { holdings, summary } = calculatePortfolio(state.portfolioTx, allMap, state.pfValuationMode);
  box.style.display = 'block';
  box.innerHTML = `<div class="card"><div class="empty-state" style="padding:14px">Ali Cahit sepetinin çeşitlendirme ve risk röntgenini çıkarıyor...</div></div>`;
  try {
    const res = await fetch('/api/advisor/portfolio-xray', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ holdings, summary })
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const xray = await res.json();
    const bulletsHtml = (xray.bullets || []).map((b) => `<p style="margin:0 0 8px;font-size:0.86rem;line-height:1.5">${escapeHtml(b)}</p>`).join('');
    box.innerHTML = `
      <div class="card" id="pfAiXrayCard" style="border-color: rgba(212, 175, 55, 0.45)">
        <div class="card-header">
          <div>
            <h3 class="card-title">${escapeHtml(xray.headline)}</h3>
            <span class="inst-code">Altın %${xray.allocation?.gold ?? 0} • Döviz %${xray.allocation?.fx ?? 0} • BIST %${xray.allocation?.bist ?? 0} • TEFAS %${xray.allocation?.fund ?? 0}</span>
          </div>
          <span class="tag ${escapeHtml(xray.tone || 'gold')}">Skor: ${xray.score}/100</span>
        </div>
        <div>${bulletsHtml}</div>
        <p class="advisor-disclaimer" style="margin-top:8px">${escapeHtml(xray.disclaimer)}</p>
      </div>
    `;
  } catch {
    box.innerHTML = `<div class="card"><div class="empty-state">Portföy röntgeni şu an oluşturulamadı.</div></div>`;
  }
}

function formatPortfolioUnit(tryValue, signed = false) {
  const val = Number(tryValue) || 0;
  const prefix = signed && val >= 0 ? '+' : '';
  if (state.pfCurrency === 'USD') {
    const usdRate = getUnitTryPrice('USDTRY', state.quotesMap, 'sell') || 51.2;
    const usdVal = val / usdRate;
    return `${prefix}$${formatNumber(usdVal, 2)}`;
  }
  if (state.pfCurrency === 'GOLD') {
    const g24Rate = getUnitTryPrice('GRAM24', state.quotesMap, 'sell') || 6200;
    const grVal = val / g24Rate;
    return `${prefix}${formatNumber(grVal, 2)} gr`;
  }
  return `${prefix}${formatTRY(val, 2)}`;
}

const PF_CAT_LABELS = { gold: 'Altın', fx: 'Döviz', bist: 'Hisse', fund: 'Fon' };
const PF_ASSET_ALIASES = {
  EUR: 'EURTRY',
  EURO: 'EURTRY',
  AVRO: 'EURTRY',
  EURTL: 'EURTRY',
  USD: 'USDTRY',
  DOLAR: 'USDTRY',
  USDTL: 'USDTRY',
  GRAM: 'GRAM24',
  ALTIN: 'GRAM24',
  GRAMALTIN: 'GRAM24'
};

function resolveAssetAlias(raw) {
  const key = String(raw || '')
    .toUpperCase()
    .replace(/İ/g, 'I')
    .replace(/[^A-Z0-9]/g, '');
  return PF_ASSET_ALIASES[key] || null;
}

function migratePortfolioAliases() {
  let changed = false;
  for (const tx of state.portfolioTx) {
    const target = PF_ASSET_ALIASES[String(tx.asset || '').toUpperCase()];
    if (target) {
      tx.asset = target;
      changed = true;
    }
  }
  if (changed) {
    state.customAssets = (state.customAssets || []).filter((c) => !PF_ASSET_ALIASES[normalizeCustomCode(c?.code)]);
    saveJson(STORAGE_KEYS.portfolio, state.portfolioTx);
    saveJson(STORAGE_KEYS.customAssets, state.customAssets);
  }
}

function openPfAddCard() {
  const card = $('pfAddCard');
  if (card && !card.open) card.open = true;
}

function polarToCartesian(cx, cy, r, angleDeg) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
}

function buildDonutArcPath(cx, cy, rOuter, rInner, startDeg, endDeg) {
  const sweep = Math.min(359.95, Math.max(0.5, endDeg - startDeg));
  const eDeg = startDeg + sweep;
  const largeArc = sweep > 180 ? 1 : 0;
  const [ox1, oy1] = polarToCartesian(cx, cy, rOuter, startDeg);
  const [ox2, oy2] = polarToCartesian(cx, cy, rOuter, eDeg);
  const [ix1, iy1] = polarToCartesian(cx, cy, rInner, eDeg);
  const [ix2, iy2] = polarToCartesian(cx, cy, rInner, startDeg);
  return [
    `M ${ox1.toFixed(2)} ${oy1.toFixed(2)}`,
    `A ${rOuter} ${rOuter} 0 ${largeArc} 1 ${ox2.toFixed(2)} ${oy2.toFixed(2)}`,
    `L ${ix1.toFixed(2)} ${iy1.toFixed(2)}`,
    `A ${rInner} ${rInner} 0 ${largeArc} 0 ${ix2.toFixed(2)} ${iy2.toFixed(2)}`,
    'Z'
  ].join(' ');
}

function renderPortfolioCharts(holdings, summary, masked) {
  const MASK = '•••• ₺';
  const donutSvg = $('pfDonutSvg');
  const legend = $('pfDonutLegend');
  const bars = $('pfPnlBars');
  const center = $('pfDonutCenter');
  const centerLabel = $('pfDonutLabel');
  const centerSub = $('pfDonutSub');
  const spotlight = $('pfChartSpotlight');
  if (!donutSvg || !legend || !bars) return;

  if (!holdings.length) {
    state.pfChartFocus = null;
    if (centerLabel) centerLabel.textContent = 'Toplam';
    if (center) center.textContent = masked ? MASK : formatTRY(0, 0);
    if (centerSub) centerSub.textContent = '';
    donutSvg.innerHTML = `<circle cx="100" cy="100" r="74" fill="none" stroke="rgba(148,163,184,0.22)" stroke-width="26" />`;
    legend.innerHTML = '<span class="inst-code">Henüz varlık yok — "+ Varlık Ekle" ile başla.</span>';
    bars.innerHTML = '<div class="inst-code">Kâr/zarar, varlık ekleyince burada görünür.</div>';
    if (spotlight) spotlight.classList.add('hidden');
    return;
  }

  // Clear focus if the previously focused holding was completely sold/deleted
  if (state.pfChartFocus && !holdings.some((h) => h.asset === state.pfChartFocus)) {
    state.pfChartFocus = null;
  }

  const sorted = [...holdings].sort((a, b) => b.currentValue - a.currentValue);
  const focused = state.pfChartFocus ? sorted.find((h) => h.asset === state.pfChartFocus) : null;
  const focusedIdx = focused ? sorted.indexOf(focused) : -1;

  const donutHole = $('pfDonutHole');
  if (focused) {
    const fPct = summary.totalValue > 0 ? (focused.currentValue / summary.totalValue) * 100 : 0;
    if (centerLabel) centerLabel.textContent = focused.shortName || focused.name;
    if (center) center.textContent = masked ? MASK : formatTRY(focused.currentValue, 2);
    if (centerSub) centerSub.textContent = `%${formatNumber(fPct, 1)} • Tümü ↺`;
    donutHole?.classList.add('is-filtered');
  } else {
    if (centerLabel) centerLabel.textContent = 'Toplam';
    if (center) center.textContent = masked ? MASK : formatTRY(summary.totalValue, 2);
    if (centerSub) centerSub.textContent = `${sorted.length} varlık`;
    donutHole?.classList.remove('is-filtered');
  }

  // Build 3D frosted-glass interactive SVG arcs per holding
  let angle = 0;
  const gapDeg = sorted.length > 1 ? 2.2 : 0;
  const defs = [
    `<radialGradient id="pfGlassSheen" cx="30%" cy="22%" r="72%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.34" />
      <stop offset="48%" stop-color="#ffffff" stop-opacity="0.06" />
      <stop offset="100%" stop-color="#000000" stop-opacity="0.22" />
    </radialGradient>`,
    `<filter id="pfSliceDepth" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="4" stdDeviation="3.5" flood-color="#000000" flood-opacity="0.45" />
    </filter>`
  ];
  const arcs = [];

  legend.innerHTML = sorted
    .map((h, i) => {
      const pct = summary.totalValue > 0 ? (h.currentValue / summary.totalValue) * 100 : 0;
      const color = ALLOC_COLORS[i % ALLOC_COLORS.length];
      const sweep = Math.max(0.8, (pct / 100) * 360);
      const startDeg = angle + gapDeg / 2;
      const endDeg = angle + sweep - gapDeg / 2;
      angle += sweep;

      const isSel = focused && focused.asset === h.asset;
      const isDim = Boolean(focused && !isSel);
      const d = buildDonutArcPath(100, 100, isSel ? 90 : 86, 58, startDeg, Math.max(startDeg + 0.6, endDeg));
      const gradId = `pfSliceGrad${i}`;
      defs.push(
        `<linearGradient id="${gradId}" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="${color}" stop-opacity="0.98" />
          <stop offset="100%" stop-color="${color}" stop-opacity="0.68" />
        </linearGradient>`
      );
      arcs.push(
        `<g class="pf-slice-arc${isSel ? ' is-selected' : ''}${isDim ? ' is-dimmed' : ''}" data-pf-focus="${escapeHtml(h.asset)}" role="button" tabindex="0" aria-label="${escapeHtml(h.shortName || h.name)} %${formatNumber(pct, 1)}">
          <path d="${d}" fill="url(#${gradId})" stroke="rgba(255,255,255,0.28)" stroke-width="1" filter="url(#pfSliceDepth)" />
          <path d="${d}" fill="url(#pfGlassSheen)" pointer-events="none" />
        </g>`
      );

      return `<button type="button" class="pf-legend-btn${isSel ? ' is-selected' : ''}${isDim ? ' is-dimmed' : ''}" data-pf-focus="${escapeHtml(h.asset)}" aria-pressed="${isSel}">
        <i class="legend-dot" style="background:${color};box-shadow:0 0 8px ${color}"></i>
        <span>${escapeHtml(h.shortName || h.name)}</span>
        <strong class="mono">%${formatNumber(pct, 1)}</strong>
        <em class="mono">${masked ? MASK : formatTRY(h.currentValue, 2)}</em>
      </button>`;
    })
    .join('');

  donutSvg.innerHTML = `<defs>${defs.join('')}</defs>${arcs.join('')}`;

  const maxAbs = Math.max(...holdings.map((h) => Math.abs(h.unrealizedPnl)), 1);
  bars.innerHTML = [...holdings]
    .sort((a, b) => b.unrealizedPnl - a.unrealizedPnl)
    .map((h) => {
      const up = h.unrealizedPnl >= 0;
      const w = Math.max(3, (Math.abs(h.unrealizedPnl) / maxAbs) * 100);
      const isSel = focused && focused.asset === h.asset;
      const isDim = Boolean(focused && !isSel);
      return `<button type="button" class="pf-pnl-row${isSel ? ' is-selected' : ''}${isDim ? ' is-dimmed' : ''}" data-pf-focus="${escapeHtml(h.asset)}" aria-pressed="${isSel}">
        <div class="pf-pnl-top"><span>${escapeHtml(h.shortName || h.name)}</span><strong class="mono ${up ? 'change-up' : 'change-down'}">${
          masked ? MASK : `${up ? '+' : ''}${formatTRY(h.unrealizedPnl, 2)}`
        } (${escapeHtml(formatPct(h.unrealizedPnlPct))})</strong></div>
        <div class="pf-pnl-track"><i class="${up ? 'up' : 'down'}" style="width:${w.toFixed(1)}%"></i></div>
      </button>`;
    })
    .join('');

  // Render 3D glass spotlight card when a product is selected
  if (spotlight) {
    if (!focused) {
      spotlight.classList.add('hidden');
      spotlight.innerHTML = '';
    } else {
      const fColor = ALLOC_COLORS[Math.max(0, focusedIdx) % ALLOC_COLORS.length];
      const fPct = summary.totalValue > 0 ? (focused.currentValue / summary.totalValue) * 100 : 0;
      const priceDec = focused.category === 'fund' ? 4 : 2;
      const up = focused.unrealizedPnl >= 0;
      const catLabel = PF_CAT_LABELS[focused.category] || 'Varlık';
      const fDays = focused.holdingDays || 1;
      const fDaily = focused.dailyAvgPnl || 0;
      spotlight.classList.remove('hidden');
      spotlight.innerHTML = `
        <div class="pf-spot-head">
          <div class="pf-spot-title">
            <span class="pf-spot-dot" style="background:${fColor};color:${fColor}"></span>
            <strong>${escapeHtml(focused.name)}</strong>
            <span class="tag gold">${escapeHtml(catLabel)} • %${formatNumber(fPct, 1)} • ${fDays} gün</span>
          </div>
          <button type="button" class="mini-btn" data-pf-spot-clear="1">✕ Tüm Portföy</button>
        </div>
        <div class="pf-spot-grid">
          <div class="pf-spot-cell">
            <span>Güncel Değer</span>
            <strong class="mono">${masked ? MASK : formatTRY(focused.currentValue, 2)}</strong>
          </div>
          <div class="pf-spot-cell">
            <span>Miktar • Canlı Fiyat</span>
            <strong class="mono">${formatNumber(focused.qty, focused.qty % 1 === 0 ? 0 : 3)} ${escapeHtml(focused.unit)} • ${formatTRY(focused.livePrice, priceDec)}</strong>
          </div>
          <div class="pf-spot-cell">
            <span>Ort. Alış Maliyeti</span>
            <strong class="mono">${formatTRY(focused.avgCost, priceDec)}</strong>
          </div>
          <div class="pf-spot-cell">
            <span>Net Kâr / Zarar (${fDays} gün)</span>
            <strong class="mono ${up ? 'change-up' : 'change-down'}">${
              masked ? MASK : `${up ? '+' : ''}${formatTRY(focused.unrealizedPnl, 2)}`
            } (${escapeHtml(formatPct(focused.unrealizedPnlPct))})</strong>
            <small class="inst-code mono">Günlük ort: ${masked ? MASK : `${fDaily >= 0 ? '+' : ''}${formatTRY(fDaily, 0)}/gün`}${
              focused.estimatedStopaj >= 0.5 && !masked
                ? ` • Stopaj sonrası net: ${focused.netUnrealizedPnl >= 0 ? '+' : ''}${formatTRY(focused.netUnrealizedPnl, 0)}`
                : ''
            }</small>
          </div>
        </div>
        <div class="pf-spot-actions">
          <button type="button" class="mini-btn" data-pf-spot-buy="${escapeHtml(focused.asset)}">+ Alış Ekle</button>
          <button type="button" class="mini-btn pf-sell-mini" data-pf-spot-sell="${escapeHtml(focused.asset)}">− Satış Yap</button>
        </div>
      `;
    }
  }
}

function renderPortfolioGrowthChart(holdings, summary, masked) {
  const svg = $('pfGrowthSvg');
  const sub = $('pfGrowthSummary');
  const titleEl = $('pfGrowthTitle');
  if (!svg || !sub) return;
  const range = state.pfGrowthRange || '1A';
  const days = range === '1H' ? 7 : range === '1Y' ? 365 : 30;
  const steps = range === '1H' ? 8 : range === '1Y' ? 18 : 14;

  const focused = state.pfChartFocus ? holdings.find((h) => h.asset === state.pfChartFocus) : null;
  if (titleEl) {
    titleEl.textContent = focused
      ? `${focused.shortName || focused.name} — Büyüme Eğrisi`
      : 'Portföy Büyüme Grafiği';
  }

  const endVal = focused ? focused.currentValue : summary.totalValue;
  const costVal = focused ? (focused.totalCost > 0 ? focused.totalCost : endVal) : (summary.totalCost > 0 ? summary.totalCost : endVal);

  if (!holdings.length || endVal <= 0) {
    sub.textContent = 'Varlık ekleyince büyüme eğrin burada görünür';
    svg.innerHTML = '<line x1="8" y1="74" x2="352" y2="74" stroke="rgba(148,163,184,0.28)" stroke-dasharray="4 4" stroke-width="1.5" />';
    return;
  }

  const allMap = getAllPortfolioQuotesMap();
  const targetHoldings = focused ? [focused] : holdings;
  const targetSummary = focused
    ? {
        ...summary,
        totalValue: focused.currentValue,
        totalCost: focused.totalCost,
        portfolioDays: focused.holdingDays || 1,
        realizedEvents: []
      }
    : summary;
  const pStats = calculatePortfolioPeriodStats({
    holdings: targetHoldings,
    summary: targetSummary,
    quotesMap: allMap,
    period: String(days),
    historyMap: state.pfBenchHistory
  });

  const startVal = Math.max(1, endVal - pStats.grossPnl);
  const pts = [];
  const histPts = focused && focused.category !== 'fund' ? state.pfBenchHistory[focused.asset] : null;
  if (Array.isArray(histPts) && histPts.length >= 4) {
    const lastTs = Number(histPts[histPts.length - 1].t || histPts[histPts.length - 1].ts || 0);
    const cutoff = lastTs - days * 86400000;
    const windowPts = histPts.filter((p) => Number(p.t || p.ts || 0) >= cutoff);
    const src = windowPts.length >= 2 ? windowPts : histPts.slice(-steps);
    const stride = Math.max(1, Math.floor(src.length / steps));
    for (let i = 0; i < src.length; i += stride) {
      const v = Number(src[i].v ?? src[i].close ?? src[i].price);
      if (v > 0) pts.push(v * focused.qty);
    }
    if (pts.length < 2) {
      pts.length = 0;
    } else {
      pts[pts.length - 1] = endVal;
    }
  }

  if (!pts.length) {
    // Strictly monotonic compound growth curve (no artificial sine-wave dips, matching real PPF daily compounding)
    const ratio = startVal > 0 ? endVal / startVal : 1;
    for (let i = 0; i < steps; i++) {
      const t = i / (steps - 1);
      const val = ratio > 0 ? startVal * Math.pow(ratio, t) : startVal + (endVal - startVal) * t;
      pts.push(i === steps - 1 ? endVal : Math.max(0, val));
    }
  }

  const delta = endVal - pts[0];
  const deltaPct = pts[0] > 0 ? (delta / pts[0]) * 100 : 0;
  const up = delta >= 0;
  const color = up ? '#16c784' : '#ea3943';

  sub.textContent = masked
    ? `${range}: •••• ₺`
    : `${range}: ${up ? '+' : ''}${formatTRY(delta, 0)} (${formatPct(deltaPct)}) • ${pStats.effectiveDays} günlük seyir`;
  sub.className = `inst-code mono ${up ? 'change-up' : 'change-down'}`;

  const min = Math.min(...pts);
  const max = Math.max(...pts);
  const span = Math.max(1, max - min);
  const w = 360;
  const h = 118;
  const padX = 12;
  const padY = 16;
  const coords = pts.map((v, i) => {
    const x = padX + (i / (pts.length - 1)) * (w - padX * 2);
    const y = h - padY - ((v - min) / span) * (h - padY * 2);
    return [Number(x.toFixed(1)), Number(y.toFixed(1))];
  });
  const lineD = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x},${y}`).join(' ');
  const areaD = `${lineD} L${coords[coords.length - 1][0]},${h - 4} L${coords[0][0]},${h - 4} Z`;
  const [lx, ly] = coords[coords.length - 1];
  svg.innerHTML = `
    <defs>
      <linearGradient id="pfGrowthGrad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${color}" stop-opacity="0.38" />
        <stop offset="65%" stop-color="${color}" stop-opacity="0.10" />
        <stop offset="100%" stop-color="${color}" stop-opacity="0.01" />
      </linearGradient>
      <filter id="pfLineGlow" x="-10%" y="-30%" width="120%" height="160%">
        <feDropShadow dx="0" dy="3" stdDeviation="3" flood-color="${color}" flood-opacity="0.5" />
      </filter>
    </defs>
    <line x1="10" y1="30" x2="350" y2="30" stroke="rgba(255,255,255,0.06)" stroke-dasharray="3 4" />
    <line x1="10" y1="74" x2="350" y2="74" stroke="rgba(255,255,255,0.06)" stroke-dasharray="3 4" />
    <path d="${areaD}" fill="url(#pfGrowthGrad)" />
    <path d="${lineD}" fill="none" stroke="${color}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" filter="url(#pfLineGlow)" />
    <circle cx="${lx}" cy="${ly}" r="7" fill="${color}" fill-opacity="0.22" />
    <circle cx="${lx}" cy="${ly}" r="4" fill="${color}" stroke="#0b0e11" stroke-width="1.6" />
  `;
}

function renderMarketClockStrip() {
  const bistEl = $('mcBist');
  const tefasEl = $('mcTefas');
  const bankEl = $('mcBank');
  if (!bistEl || !tefasEl || !bankEl) return;

  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Istanbul',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(new Date());
  const getP = (t) => parts.find((x) => x.type === t)?.value || '';
  const wd = getP('weekday');
  const h = Number(getP('hour')) || 0;
  const m = Number(getP('minute')) || 0;
  const mins = h * 60 + m;
  const isWeekend = wd === 'Sat' || wd === 'Sun';

  const fmtLeft = (diff) => {
    const hrs = Math.floor(diff / 60);
    const rem = diff % 60;
    return hrs > 0 ? `${hrs}s ${rem}dk` : `${rem}dk`;
  };

  if (isWeekend) {
    bistEl.className = 'mc-pill off';
    bistEl.innerHTML = '<i class="mc-dot"></i>BIST: Hafta sonu kapalı';
    tefasEl.className = 'mc-pill off';
    tefasEl.innerHTML = '<i class="mc-dot"></i>TEFAS 13:30: Pzt 13:30';
    bankEl.className = 'mc-pill warn';
    bankEl.innerHTML = '<i class="mc-dot"></i>Banka: Mesai dışı';
    return;
  }

  // BIST: 10:00 (600) - 18:00 (1080)
  if (mins >= 600 && mins < 1080) {
    bistEl.className = 'mc-pill live';
    bistEl.innerHTML = `<i class="mc-dot"></i>BIST Açık • ${fmtLeft(1080 - mins)}`;
  } else {
    bistEl.className = 'mc-pill off';
    bistEl.innerHTML = '<i class="mc-dot"></i>BIST Kapalı (10:00)';
  }

  // TEFAS cutoff: 13:30 (810)
  if (mins < 810) {
    const left = 810 - mins;
    tefasEl.className = left <= 60 ? 'mc-pill warn' : 'mc-pill live';
    tefasEl.innerHTML = `<i class="mc-dot"></i>TEFAS 13:30'a ${fmtLeft(left)}`;
  } else {
    tefasEl.className = 'mc-pill off';
    tefasEl.innerHTML = '<i class="mc-dot"></i>TEFAS 13:30 geçti';
  }

  // Bank spread hours: 09:00 (540) - 17:30 (1050)
  if (mins >= 540 && mins < 1050) {
    bankEl.className = 'mc-pill live';
    bankEl.innerHTML = '<i class="mc-dot"></i>Banka: Normal makas';
  } else {
    bankEl.className = 'mc-pill warn';
    bankEl.innerHTML = '<i class="mc-dot"></i>Banka: Geniş makas';
  }
}

function renderPortfolioLots(h, priceDec, masked, txBreakdown = {}) {
  const lots = state.portfolioTx
    .filter((t) => t.asset === h.asset)
    .sort((a, b) => new Date(b.date) - new Date(a.date));
  const items = lots
    .map((tx) => {
      const effPrice = tx.side === 'buy' && tx.includeBsmv ? tx.unitPrice * (1 + BSMV_RATE) : tx.unitPrice;
      const total = tx.qty * effPrice;
      const info = txBreakdown[tx.id];
      let gainHtml = '';
      if (tx.side === 'buy' && info) {
        const up = info.pnl >= 0;
        const partialNote =
          info.remainingQty < info.originalQty - 1e-6
            ? ` • Kalan: ${formatNumber(info.remainingQty, info.remainingQty % 1 === 0 ? 0 : 3)}`
            : '';
        gainHtml = `<div class="pf-lot-gain mono ${up ? 'change-up' : 'change-down'}">
          <span>${info.holdingDays} gün</span>
          <span>• ${masked ? '•••• ₺' : `${up ? '+' : ''}${formatTRY(info.pnl, 2)}`} (${formatPct(info.pnlPct)})</span>
          <span class="inst-code">• ${masked ? '••••' : `${info.dailyAvgPnl >= 0 ? '+' : ''}${formatTRY(info.dailyAvgPnl, 0)}/gün`}${partialNote}</span>
        </div>`;
      } else if (tx.side === 'sell' && info) {
        const up = info.realizedPnl >= 0;
        gainHtml = `<div class="pf-lot-gain mono ${up ? 'change-up' : 'change-down'}">
          <span>%${formatNumber(info.soldRatioPct, 1)} satıldı</span>
          <span>• Sadece satılan kısım kârı: ${masked ? '•••• ₺' : `${up ? '+' : ''}${formatTRY(info.realizedPnl, 2)}`} (${formatPct(info.realizedPnlPct)})</span>
        </div>`;
      }
      return `<div class="pf-lot-item">
        <div class="pf-lot-info">
          <strong>${tx.side === 'buy' ? 'Alış' : 'Satış'} • ${escapeHtml(tx.date)}</strong>
          <span class="inst-code mono">${formatNumber(tx.qty, tx.qty % 1 === 0 ? 0 : 3)} × ${formatTRY(tx.unitPrice, priceDec)} = ${masked ? '•••• ₺' : formatTRY(total, 2)}</span>
          ${gainHtml}
        </div>
        <span class="pf-tx-actions">
          <button type="button" class="mini-btn" data-edit-tx="${tx.id}">Düzenle</button>
          <button type="button" class="mini-btn danger" data-del-tx="${tx.id}">Sil</button>
        </span>
      </div>`;
    })
    .join('');
  return `<div class="pf-lots" data-pf-lots="${escapeHtml(h.asset)}">
    <div class="pf-lots-head">${escapeHtml(h.shortName || h.name)} — ${lots.length} işlem (lot bazlı kazanç & satış oranı)</div>${items}</div>`;
}

function ensurePfBenchHistory() {
  for (const sym of ['USDTRY', 'EURTRY', 'GRAM24']) {
    if (state.pfBenchHistory[sym] || state.pfBenchHistory[`_${sym}_loading`]) continue;
    state.pfBenchHistory[`_${sym}_loading`] = true;
    fetch(`/api/history?symbol=${sym}&range=1Y`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.points?.length >= 2) {
          state.pfBenchHistory[sym] = data.points;
          if (state.activeView === 'portfolio') renderPortfolio();
        }
      })
      .catch(() => {})
      .finally(() => {
        delete state.pfBenchHistory[`_${sym}_loading`];
      });
  }
}

function getBenchPeriodPct(sym, days, fallbackAnnualPct) {
  const pts = state.pfBenchHistory[sym];
  if (Array.isArray(pts) && pts.length >= 2) {
    const last = pts[pts.length - 1];
    const lastTs = Number(last.t || last.ts || 0);
    const targetTs = lastTs - days * 86400000;
    let base = pts[0];
    for (const p of pts) {
      const t = Number(p.t || p.ts || 0);
      if (t <= targetTs) base = p;
      else break;
    }
    const p0 = Number(base.v ?? base.close ?? base.price);
    const p1 = Number(last.v ?? last.close ?? last.price);
    if (p0 > 0 && p1 > 0) return ((p1 - p0) / p0) * 100;
  }
  return (Math.pow(1 + fallbackAnnualPct / 100, days / 365) - 1) * 100;
}

function renderPortfolioBenchmarkStrip(summary, effectiveDays, periodRetPct, masked) {
  const strip = $('pfBenchmarkStrip');
  if (!strip) return;
  if (!effectiveDays || effectiveDays <= 0 || summary.totalCost <= 0) {
    strip.classList.add('hidden');
    strip.innerHTML = '';
    return;
  }
  ensurePfBenchHistory();

  // Live best net deposit rate (fallback 42% gross * (1 - 0.175) = 34.65% net)
  const bestDepositGross = state.depositRates?.bestStandardRate || state.depositRates?.bestWelcomeRate || 42;
  const netDepositAnnual = bestDepositGross * (1 - 0.175);
  const depositPct = (Math.pow(1 + netDepositAnnual / 100, effectiveDays / 365) - 1) * 100;
  const usdPct = getBenchPeriodPct('USDTRY', effectiveDays, 18);
  const goldPct = getBenchPeriodPct('GRAM24', effectiveDays, 32);

  const beatenCount = [depositPct, usdPct, goldPct].filter((b) => periodRetPct >= b).length;
  const verdict =
    beatenCount === 3
      ? '🏆 Piyasayı yendin! (Mevduat, Dolar ve Altın üstü)'
      : beatenCount >= 2
        ? '✅ Güçlü performans (3 kıyasın 2\'sini geçtin)'
        : beatenCount === 1
          ? '⚖️ Dengeli seyir (Enflasyon/kur koruması yakında)'
          : '📉 Kısa vadede piyasanın gerisinde';

  strip.classList.remove('hidden');
  strip.innerHTML = `
    <div class="pf-bench-head">
      <strong>Piyasayı Yendim mi? (Aynı ${effectiveDays} günde)</strong>
      <span class="tag ${beatenCount >= 2 ? 'up' : beatenCount === 1 ? 'gold' : 'down'}">${verdict}</span>
    </div>
    <div class="pf-bench-pills">
      <div class="pf-bench-pill is-me">
        <span>Senin Portföyün</span>
        <strong class="mono ${periodRetPct >= 0 ? 'change-up' : 'change-down'}">${masked ? '••••' : formatPct(periodRetPct)}</strong>
      </div>
      <div class="pf-bench-pill">
        <span>TL Mevduat (Net)</span>
        <strong class="mono">${formatPct(depositPct)}</strong>
      </div>
      <div class="pf-bench-pill">
        <span>Dolar (USD/TL)</span>
        <strong class="mono ${usdPct >= 0 ? 'change-up' : 'change-down'}">${formatPct(usdPct)}</strong>
      </div>
      <div class="pf-bench-pill">
        <span>Gram Altın</span>
        <strong class="mono ${goldPct >= 0 ? 'change-up' : 'change-down'}">${formatPct(goldPct)}</strong>
      </div>
    </div>
  `;
}

function buildPortfolioReportText() {
  const allMap = getAllPortfolioQuotesMap();
  const { holdings, summary } = calculatePortfolio(
    state.portfolioTx,
    allMap,
    state.pfValuationMode,
    Date.now(),
    state.pfCostMethod
  );
  const masked = Boolean(state.privacyMask);
  const m = (v, signed = false) => (masked ? '•••• ₺' : `${signed && v >= 0 ? '+' : ''}${formatTRY(v, 2)}`);
  const today = new Date().toLocaleDateString('tr-TR');
  const lines = [
    `📊 PİYASA RADAR — PORTFÖY ÖZETİ (${today})`,
    `Portföy Süresi: ${summary.portfolioDays} gün`,
    `────────────────────────`,
    `Toplam Değer: ${m(summary.totalValue)}`,
    `Toplam Maliyet: ${m(summary.totalCost)}`,
    `Açık Kâr/Zarar: ${m(summary.totalUnrealizedPnl, true)} (${formatPct(summary.totalUnrealizedPnlPct)})`
  ];
  if (summary.totalEstimatedStopaj >= 0.5) {
    lines.push(`Stopaj Sonrası Net Ele Geçen: ${m(summary.totalNetTakeHomeValue)} (Tahmini stopaj: -${m(summary.totalEstimatedStopaj)})`);
  }
  if (summary.realizedEvents.length > 0) {
    lines.push(`Satışlardan Realize Kâr: ${m(summary.totalRealizedPnl, true)} (${summary.realizedEvents.length} satış)`);
  }
  lines.push(`Günlük Ortalama Getiri: ${m(summary.dailyAvgPnl, true)} / gün`);
  if (holdings.length > 0) {
    lines.push(`────────────────────────`, `VARLIKLAR:`);
    for (const h of holdings) {
      lines.push(
        `• ${h.shortName || h.name}: ${formatNumber(h.qty, h.qty % 1 === 0 ? 0 : 3)} ${h.unit} | Değer: ${m(h.currentValue)} | ${h.holdingDays}g Kâr: ${m(h.unrealizedPnl, true)} (${formatPct(h.unrealizedPnlPct)})`
      );
    }
  }
  return lines.join('\n');
}

function openPortfolioPrintReport() {
  const txt = buildPortfolioReportText();
  const w = window.open('', '_blank', 'width=760,height=840');
  if (!w) {
    showToast('Yazdırma penceresi engellendi — Özeti Kopyala butonunu kullanabilirsin.', 'warn');
    return;
  }
  w.document.write(`<!doctype html><html lang="tr"><head><meta charset="utf-8"><title>Piyasa Radar — Portföy Özeti</title>
    <style>body{font-family:system-ui,-apple-system,sans-serif;padding:28px;color:#0f172a;background:#fff;line-height:1.6}
    pre{white-space:pre-wrap;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:14px;background:#f8fafc;padding:20px;border-radius:12px;border:1px solid #cbd5e1}</style>
    </head><body><h2>Piyasa Radar — Portföy Özet Raporu</h2><pre>${escapeHtml(txt)}</pre>
    <script>window.onload=function(){window.print();}</script></body></html>`);
  w.document.close();
}

function renderPortfolio() {
  if (!state._aliasMigrated) {
    state._aliasMigrated = true;
    migratePortfolioAliases();
  }
  const allMap = getAllPortfolioQuotesMap();
  const { holdings, summary, txBreakdown } = calculatePortfolio(
    state.portfolioTx,
    allMap,
    state.pfValuationMode,
    Date.now(),
    state.pfCostMethod
  );
  const masked = Boolean(state.privacyMask);
  const MASK_STR = '•••• ₺';

  $('pfTotalValue').textContent = masked ? MASK_STR : formatPortfolioUnit(summary.totalValue, false);
  $('pfTotalCost').textContent = masked ? MASK_STR : formatPortfolioUnit(summary.totalCost, false);
  if ($('pfCostMethodNote')) {
    const hasFunds = holdings.some((h) => h.category === 'fund');
    $('pfCostMethodNote').textContent = hasFunds
      ? 'Ağırlıklı ort. • Fonlarda yasal GVK 67 kuralı'
      : 'Ağırlıklı ortalama bazlı';
  }
  const unitNote =
    state.pfCurrency === 'USD'
      ? 'Canlı Dolar ($) bazlı gerçek değer'
      : state.pfCurrency === 'GOLD'
        ? 'Canlı Gram Altın (24K) bazlı gerçek değer'
        : state.pfValuationMode === 'buy'
          ? 'Canlı bozdurma / piyasa fiyatından'
          : 'Canlı satış / piyasa fiyatından';
  $('pfValuationNote').textContent = unitNote;

  // Portfolio Goal Progress Bar
  const goalTry = Math.max(1000, Number(state.pfGoalTry) || 500000);
  const goalPct = Math.min(100, Math.max(0, (summary.totalValue / goalTry) * 100));
  if ($('pfGoalLabel')) {
    $('pfGoalLabel').textContent = masked
      ? `Hedef: ${MASK_STR} • %${formatNumber(goalPct, 1)} tamamlandı`
      : `Hedef: ${formatTRY(goalTry, 0)} • %${formatNumber(goalPct, 1)} tamamlandı`;
  }
  if ($('pfGoalFill')) {
    $('pfGoalFill').style.width = `${goalPct.toFixed(1)}%`;
  }

  const pnlEl = $('pfUnrealizedPnl');
  pnlEl.textContent = masked ? MASK_STR : formatPortfolioUnit(summary.totalUnrealizedPnl, true);
  pnlEl.className = `kpi-value ${summary.totalUnrealizedPnl >= 0 ? 'change-up' : 'change-down'}`;

  const pctEl = $('pfUnrealizedPct');
  pctEl.textContent =
    summary.totalEstimatedStopaj >= 0.5 && !masked
      ? `${formatPct(summary.totalUnrealizedPnlPct)} • Net: ${summary.totalNetAfterStopajPnl >= 0 ? '+' : ''}${formatTRY(summary.totalNetAfterStopajPnl, 0)}`
      : formatPct(summary.totalUnrealizedPnlPct);
  pctEl.className = `kpi-sub mono ${summary.totalUnrealizedPnlPct >= 0 ? 'change-up' : 'change-down'}`;

  const realEl = $('pfRealizedPnl');
  realEl.textContent = masked ? MASK_STR : formatPortfolioUnit(summary.totalRealizedPnl, true);
  realEl.className = `kpi-value ${summary.totalRealizedPnl >= 0 ? 'change-up' : 'change-down'}`;

  const hasData = summary.portfolioDays > 0 && (holdings.length > 0 || summary.realizedEvents.length > 0);
  const analyticsBar = $('pfAnalyticsBar');
  if (analyticsBar) analyticsBar.classList.toggle('hidden', !hasData);

  // Portfolio Duration, Period Filter & Stopaj-After-Tax Summary Strip (per-holding accurate!)
  const durStrip = $('pfDurationStrip');
  const periodVal = state.pfPeriod || 'ALL';
  const pStats = calculatePortfolioPeriodStats({
    holdings,
    summary,
    quotesMap: allMap,
    period: periodVal,
    historyMap: state.pfBenchHistory
  });
  const windowDays = pStats.effectiveDays;
  const periodNetPnl = pStats.grossPnl;
  const periodAfterStopaj = pStats.afterStopajPnl;
  const periodDailyAvg = pStats.dailyAvgPnl;
  const periodRetPct = pStats.returnPct;
  const periodTag = periodVal === '7' ? 'Son 7 Gün' : periodVal === '30' ? 'Son 30 Gün' : periodVal === '365' ? 'Son 1 Yıl' : `${summary.portfolioDays} Gün`;

  if (durStrip) {
    if (hasData) {
      const netUp = periodNetPnl >= 0;
      const dayUp = periodDailyAvg >= 0;
      const hasStopaj = pStats.stopajTax >= 0.5;
      const hasMixed =
        holdings.some((h) => h.category === 'fund') && holdings.some((h) => h.category !== 'fund');
      const mixedNote =
        hasMixed && !masked
          ? `Fonlar: ${pStats.fundPnl >= 0 ? '+' : ''}${formatTRY(pStats.fundPnl, 0)} • Diğer: ${pStats.otherPnl >= 0 ? '+' : ''}${formatTRY(pStats.otherPnl, 0)}`
          : '';
      durStrip.classList.remove('hidden');
      durStrip.innerHTML = `
        <div class="pf-dur-cell">
          <span>Portföyde Geçen Süre</span>
          <strong class="mono">${summary.portfolioDays} gün</strong>
          <small>İlk alım: ${escapeHtml(summary.firstBuyDate || '—')}</small>
        </div>
        <div class="pf-dur-cell">
          <span>${escapeHtml(periodTag)} Toplam Kazanç</span>
          <strong class="mono ${netUp ? 'change-up' : 'change-down'}">${
            masked ? MASK_STR : `${netUp ? '+' : ''}${formatTRY(periodNetPnl, 2)}`
          }</strong>
          <small>${
            hasStopaj && !masked
              ? `Stopaj sonrası net: <strong>${periodAfterStopaj >= 0 ? '+' : ''}${formatTRY(periodAfterStopaj, 2)}</strong>${mixedNote ? ` • ${mixedNote}` : ''}`
              : mixedNote || 'Açık pozisyon + satıştan realize'
          }</small>
        </div>
        <div class="pf-dur-cell">
          <span>Günlük Ortalama Getiri</span>
          <strong class="mono ${dayUp ? 'change-up' : 'change-down'}">${
            masked ? MASK_STR : `${dayUp ? '+' : ''}${formatTRY(periodDailyAvg, 2)} / gün`
          }</strong>
          <small>${
            summary.totalEstimatedStopaj >= 0.5 && !masked
              ? `Net ele geçen değer: ${formatTRY(summary.totalNetTakeHomeValue, 0)}`
              : 'Tüm alım & satışlar dahil'
          }</small>
        </div>
      `;
    } else {
      durStrip.classList.add('hidden');
      durStrip.innerHTML = '';
    }
  }

  renderPortfolioBenchmarkStrip(summary, hasData ? windowDays : 0, periodRetPct, masked);

  // Proportional Realized P/L Strip (Sadece satılan oran kadar kâr/zarar + stopaj sonrası net)
  const realStrip = $('pfRealizedStrip');
  if (realStrip) {
    if (summary.realizedEvents && summary.realizedEvents.length > 0) {
      const rUp = summary.totalRealizedPnl >= 0;
      realStrip.className = `pf-realized-strip ${rUp ? 'up' : 'down'}`;
      const rowsHtml = summary.realizedEvents
        .slice(0, 6)
        .map((ev) => {
          const evUp = ev.realizedPnl >= 0;
          const stopajSub =
            ev.stopajTax >= 0.5 && !masked
              ? ` • Net: ${ev.netRealizedPnl >= 0 ? '+' : ''}${formatTRY(ev.netRealizedPnl, 2)}`
              : '';
          return `<div class="pf-realized-item">
            <span><strong>${escapeHtml(ev.name)}</strong> • ${escapeHtml(ev.date)} • <span class="tag gold">%${formatNumber(ev.soldRatioPct, 1)} satıldı</span> (${formatNumber(ev.soldQty, ev.soldQty % 1 === 0 ? 0 : 3)} ${escapeHtml(ev.unit)})</span>
            <strong class="mono ${evUp ? 'change-up' : 'change-down'}">${
              masked ? MASK_STR : `${evUp ? '+' : ''}${formatTRY(ev.realizedPnl, 2)}`
            } (${formatPct(ev.realizedPnlPct)})${stopajSub}</strong>
          </div>`;
        })
        .join('');
      realStrip.innerHTML = `
        <div class="pf-realized-head">
          <span>Satışlardan Realize ${rUp ? 'Kâr' : 'Zarar'} (Sadece satılan paylar): <strong>${
            masked ? MASK_STR : formatPortfolioUnit(summary.totalRealizedPnl, true)
          }</strong></span>
          <span class="inst-code">${summary.realizedEvents.length} satış işlemi</span>
        </div>
        <div class="pf-realized-list">${rowsHtml}</div>
      `;
    } else {
      realStrip.className = 'pf-realized-strip hidden';
      realStrip.innerHTML = '';
    }
  }

  $('pfDayChange').textContent = masked
    ? `Günlük etki: ${MASK_STR}`
    : `Günlük etki: ${formatPortfolioUnit(summary.totalDayChange, true)}`;

  // Always-On 3-Pill Portfolio Health Strip
  const divEl = $('pfHealthDiversification');
  const liqEl = $('pfHealthLiquidity');
  const concEl = $('pfHealthConcentration');
  if (divEl && liqEl && concEl) {
    const activeCategories = new Set(holdings.map((h) => h.category || 'gold'));
    const catCount = activeCategories.size;
    divEl.className = `pf-health-pill ${catCount >= 3 ? 'good' : holdings.length > 0 && catCount === 1 ? 'warn' : ''}`;
    divEl.querySelector('strong').textContent = `${catCount} / 4 Varlık Sınıfı`;

    const t0Codes = new Set(
      state.tefasFunds.filter((f) => String(f.valor || '').includes('T+0')).map((f) => f.code)
    );
    const liquidPct = holdings.reduce((acc, h) => {
      if (h.category === 'fund' && (t0Codes.size === 0 || t0Codes.has(h.asset))) {
        return acc + (h.weightPct || 0);
      }
      return acc;
    }, 0);
    liqEl.className = `pf-health-pill ${liquidPct >= 15 ? 'good' : ''}`;
    liqEl.querySelector('strong').textContent = `%${formatNumber(liquidPct, 1)}`;

    if (holdings.length === 0) {
      concEl.className = 'pf-health-pill';
      concEl.querySelector('strong').textContent = 'Henüz Veri Yok';
    } else {
      const topHolding = holdings[0];
      const isConcentrated = topHolding.weightPct > 50;
      concEl.className = `pf-health-pill ${isConcentrated ? 'warn' : 'good'}`;
      concEl.querySelector('strong').textContent = isConcentrated
        ? `Yüksek (${topHolding.shortName} %${formatNumber(topHolding.weightPct, 1)})`
        : `Dengeli (Maks %${formatNumber(topHolding.weightPct, 1)})`;
    }
  }

  // Best & Worst Performers since purchase date
  const hlEl = $('pfHighlights');
  if (hlEl) {
    if (holdings.length > 0) {
      const byPct = [...holdings].sort((a, b) => b.unrealizedPnlPct - a.unrealizedPnlPct);
      const best = byPct[0];
      const worst = byPct[byPct.length - 1];
      hlEl.style.display = 'grid';
      const bestValStr = masked ? MASK_STR : `${best.unrealizedPnl >= 0 ? '+' : ''}${escapeHtml(formatTRY(best.unrealizedPnl, 2))}`;
      const worstValStr =
        worst && worst.asset !== best.asset
          ? masked
            ? MASK_STR
            : `${worst.unrealizedPnl >= 0 ? '+' : ''}${escapeHtml(formatTRY(worst.unrealizedPnl, 2))}`
          : '';
      hlEl.innerHTML = `
        <div class="card pf-hl-card" style="border-color: rgba(22, 199, 132, 0.35)">
          <div class="kpi-label">En Çok Kazandıran (Alımdan Bu Yana)</div>
          <div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin-top:4px;flex-wrap:wrap">
            <strong>${escapeHtml(best.name)}</strong>
            <span class="mono change-up" style="font-weight:700">${bestValStr} (${escapeHtml(formatPct(best.unrealizedPnlPct))})</span>
          </div>
          <div class="inst-code">${best.holdingDays || 1} gün • ${best.firstBuyDate ? `İlk alım: ${escapeHtml(best.firstBuyDate)} • ` : ''}Ağırlık: %${formatNumber(best.weightPct, 1)}</div>
        </div>
        ${
          worst && worst.asset !== best.asset
            ? `<div class="card pf-hl-card" style="border-color: rgba(234, 57, 67, 0.3)">
                <div class="kpi-label">En Zayıf Performans (Alımdan Bu Yana)</div>
                <div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin-top:4px;flex-wrap:wrap">
                  <strong>${escapeHtml(worst.name)}</strong>
                  <span class="mono ${worst.unrealizedPnl >= 0 ? 'change-up' : 'change-down'}" style="font-weight:700">${worstValStr} (${escapeHtml(formatPct(worst.unrealizedPnlPct))})</span>
                </div>
                <div class="inst-code">${worst.holdingDays || 1} gün • ${worst.firstBuyDate ? `İlk alım: ${escapeHtml(worst.firstBuyDate)} • ` : ''}Ağırlık: %${formatNumber(worst.weightPct, 1)}</div>
              </div>`
            : ''
        }
      `;
    } else {
      hlEl.style.display = 'none';
      hlEl.innerHTML = '';
    }
  }

  renderPortfolioCharts(holdings, summary, masked);
  renderPortfolioGrowthChart(holdings, summary, masked);
  updatePf3dTilePrices();
  renderHomePortfolioStrip(summary, holdings.length, masked);

  // Holdings table (4 crisp columns on mobile, 6 on >=640px)
  const hBody = $('pfHoldingsTbody');
  if (holdings.length === 0) {
    hBody.innerHTML = `<tr><td colspan="6" class="empty-state">Sepetinizde henüz varlık yok. Yukarıdan tarih seçerek Altın, Döviz, BIST veya TEFAS fonu ekleyin ya da "Örnek Sepet" butonunu deneyin.</td></tr>`;
  } else {
    hBody.innerHTML = holdings
      .map((h) => {
        const cls = h.unrealizedPnl >= 0 ? 'change-up' : 'change-down';
        const priceDec = h.category === 'fund' ? 4 : 2;
        const customEditBtn = h.isCustom
          ? `<button type="button" class="mini-btn" data-edit-custom-price="${escapeHtml(h.asset)}">Fiyat Güncelle</button>`
          : '';
        const rowCls = state.pfChartFocus === h.asset ? ' class="pf-row-selected"' : '';
        const hDays = h.holdingDays || 1;
        const hDaily = h.dailyAvgPnl || 0;
        const dailyStr = masked ? MASK_STR : `${hDaily >= 0 ? '+' : ''}${formatTRY(hDaily, 0)}/gün`;
        return `<tr${rowCls}>
          <td>
            <div class="inst-name">${escapeHtml(h.name)}${h.isCustom ? ' <span class="tag gold">Özel</span>' : ''}</div>
            <div class="inst-code">${hDays} gün${h.firstBuyDate ? ` (${escapeHtml(h.firstBuyDate)})` : ''} • Günlük: ${dailyStr} • %${formatNumber(h.weightPct, 1)}</div>
            <div class="inst-code show-sm-only mono">Ort: ${formatTRY(h.avgCost, priceDec)}</div>
            <div class="pf-row-actions">
              <button type="button" class="mini-btn" data-pf-add-more="${escapeHtml(h.asset)}">+ Ekle</button>
              <button type="button" class="mini-btn pf-sell-mini" data-pf-sell-asset="${escapeHtml(h.asset)}">− Sat</button>
              <button type="button" class="mini-btn" data-pf-edit-asset="${escapeHtml(h.asset)}" aria-expanded="${state.pfExpandedAsset === h.asset}">${
                state.portfolioTx.filter((t) => t.asset === h.asset).length > 1
                  ? `Lotlar (${state.portfolioTx.filter((t) => t.asset === h.asset).length})`
                  : 'Düzenle'
              }</button>
              ${customEditBtn}
            </div>
          </td>
          <td class="right mono">${formatNumber(h.qty, h.qty % 1 === 0 ? 0 : 3)} ${escapeHtml(h.unit)}</td>
          <td class="right hide-sm mono">${formatTRY(h.avgCost, priceDec)}</td>
          <td class="right hide-sm mono">${formatTRY(h.livePrice, priceDec)}</td>
          <td class="right mono" style="font-weight:700">${masked ? MASK_STR : formatTRY(h.currentValue, 2)}</td>
          <td class="right mono ${cls}" style="font-weight:700">
            ${masked ? MASK_STR : `${h.unrealizedPnl >= 0 ? '+' : ''}${formatTRY(h.unrealizedPnl, 2)}`}
            <div style="font-size:0.72rem">${formatPct(h.unrealizedPnlPct)}</div>
          </td>
        </tr>${
          state.pfExpandedAsset === h.asset
            ? `<tr class="pf-lots-row"><td colspan="6">${renderPortfolioLots(h, priceDec, masked, txBreakdown)}</td></tr>`
            : ''
        }`;
      })
      .join('');
  }

  // Transactions ledger (delegated edit & delete click listener bound once in bindInteractions)
  const tBody = $('pfTxTbody');
  if (state.portfolioTx.length === 0) {
    tBody.innerHTML = `<tr><td colspan="7" class="empty-state">Henüz işlem kaydı bulunmuyor.</td></tr>`;
  } else {
    const sorted = [...state.portfolioTx].sort((a, b) => new Date(b.date) - new Date(a.date));
    tBody.innerHTML = sorted
      .map((tx) => {
        const effPrice = tx.side === 'buy' && tx.includeBsmv ? tx.unitPrice * (1 + BSMV_RATE) : tx.unitPrice;
        const total = tx.qty * effPrice;
        const qtyStr = formatNumber(tx.qty, tx.qty % 1 === 0 ? 0 : 3);
        const txDec = allMap[tx.asset]?.category === 'fund' ? 4 : 2;
        const info = txBreakdown[tx.id];
        let txGainNote = '';
        if (tx.side === 'buy' && info) {
          const up = info.pnl >= 0;
          txGainNote = `<div class="inst-code mono ${up ? 'change-up' : 'change-down'}">${info.holdingDays} gün • ${
            masked ? MASK_STR : `${up ? '+' : ''}${formatTRY(info.pnl, 2)}`
          } (${formatPct(info.pnlPct)})</div>`;
        } else if (tx.side === 'sell' && info) {
          const up = info.realizedPnl >= 0;
          txGainNote = `<div class="inst-code mono ${up ? 'change-up' : 'change-down'}">%${formatNumber(info.soldRatioPct, 1)} satıldı • Kâr: ${
            masked ? MASK_STR : `${up ? '+' : ''}${formatTRY(info.realizedPnl, 2)}`
          } (${formatPct(info.realizedPnlPct)})</div>`;
        }
        return `<tr>
          <td class="hide-sm mono" style="font-size:0.8rem">${tx.date}</td>
          <td>
            <strong>${getAssetLabel(tx.asset)}</strong>
            <div class="inst-code show-sm-only mono">${tx.date} • ${qtyStr}</div>
            ${txGainNote}
          </td>
          <td><span class="tag ${tx.side === 'buy' ? 'up' : 'down'}">${tx.side === 'buy' ? 'Alış' : 'Satış'}${
            tx.side === 'buy' && tx.includeBsmv ? ' +BSMV' : ''
          }</span></td>
          <td class="right hide-sm mono">${qtyStr}</td>
          <td class="right hide-sm mono">${formatTRY(tx.unitPrice, txDec)}</td>
          <td class="right mono">${masked ? MASK_STR : formatTRY(total, 2)}</td>
          <td class="right">
            <span class="pf-tx-actions">
              <button type="button" class="mini-btn" data-edit-tx="${tx.id}">Düzenle</button>
              <button type="button" class="mini-btn danger" data-del-tx="${tx.id}">Sil</button>
            </span>
          </td>
        </tr>`;
      })
      .join('');
  }
}

function loadSamplePortfolio(tierTry = null) {
  const allMap = getAllPortfolioQuotesMap();
  const g24 = getUnitTryPrice('GRAM24', allMap, 'sell') || 6200;
  const usd = getUnitTryPrice('USDTRY', allMap, 'sell') || 51.2;
  const thyao = getUnitTryPrice('THYAO', allMap, 'sell') || 324.5;
  const ylb = getUnitTryPrice('YLB', allMap, 'sell') || 2.0247;

  if (tierTry && Number(tierTry) > 0) {
    const t = Number(tierTry);
    if (t <= 5000) {
      state.portfolioTx = [
        { id: 's1', asset: 'GRAM24', side: 'buy', qty: Number(((t * 0.45) / g24).toFixed(3)), unitPrice: Number((g24 * 0.93).toFixed(2)), date: '2026-09-12', includeBsmv: true },
        { id: 's2', asset: 'YLB', side: 'buy', qty: Math.max(1, Math.round((t * 0.35) / ylb)), unitPrice: Number((ylb * 0.96).toFixed(4)), date: '2026-10-15', includeBsmv: false },
        { id: 's3', asset: 'THYAO', side: 'buy', qty: Math.max(1, Math.round((t * 0.2) / thyao)), unitPrice: Number((thyao * 0.94).toFixed(2)), date: '2026-10-28', includeBsmv: false }
      ];
      state.pfGoalTry = 10000;
    } else if (t >= 1000000) {
      state.portfolioTx = [
        { id: 's1', asset: 'GRAM24', side: 'buy', qty: Number(((t * 0.3) / g24).toFixed(2)), unitPrice: Number((g24 * 0.89).toFixed(2)), date: '2026-06-18', includeBsmv: true },
        { id: 's2', asset: 'YLB', side: 'buy', qty: Math.max(1, Math.round((t * 0.25) / ylb)), unitPrice: Number((ylb * 0.965).toFixed(4)), date: '2026-10-20', includeBsmv: false },
        { id: 's3', asset: 'THYAO', side: 'buy', qty: Math.max(1, Math.round((t * 0.25) / thyao)), unitPrice: Number((thyao * 0.91).toFixed(2)), date: '2026-08-14', includeBsmv: false },
        { id: 's4', asset: 'USDTRY', side: 'buy', qty: Math.max(1, Math.round((t * 0.2) / usd)), unitPrice: Number((usd * 0.94).toFixed(4)), date: '2026-07-22', includeBsmv: true }
      ];
      state.pfGoalTry = 10000000;
    } else {
      state.portfolioTx = [
        { id: 's1', asset: 'GRAM24', side: 'buy', qty: Number(((t * 0.35) / g24).toFixed(2)), unitPrice: Number((g24 * 0.91).toFixed(2)), date: '2026-07-14', includeBsmv: true },
        { id: 's2', asset: 'YLB', side: 'buy', qty: Math.max(1, Math.round((t * 0.25) / ylb)), unitPrice: Number((ylb * 0.965).toFixed(4)), date: '2026-11-01', includeBsmv: false },
        { id: 's3', asset: 'THYAO', side: 'buy', qty: Math.max(1, Math.round((t * 0.25) / thyao)), unitPrice: Number((thyao * 0.92).toFixed(2)), date: '2026-09-05', includeBsmv: false },
        { id: 's4', asset: 'USDTRY', side: 'buy', qty: Math.max(1, Math.round((t * 0.15) / usd)), unitPrice: Number((usd * 0.94).toFixed(4)), date: '2026-08-20', includeBsmv: true }
      ];
      state.pfGoalTry = 500000;
    }
    saveJson(STORAGE_KEYS.portfolioGoal, state.pfGoalTry);
    saveJson(STORAGE_KEYS.portfolio, state.portfolioTx);
    renderPortfolio();
    renderPulseCommandCard();
    showToast(`${formatTRY(t, 0)} ölçeğinde örnek sepet yüklendi.`, 'up');
    return;
  }

  state.portfolioTx = [
    { id: 's1', asset: 'GRAM24', side: 'buy', qty: 12, unitPrice: Number((g24 * 0.89).toFixed(2)), date: '2026-07-14', includeBsmv: true },
    { id: 's2', asset: 'GRAM24', side: 'buy', qty: 5, unitPrice: Number((g24 * 0.95).toFixed(2)), date: '2026-10-03', includeBsmv: true },
    { id: 's3', asset: 'USDTRY', side: 'buy', qty: 1000, unitPrice: Number((usd * 0.94).toFixed(4)), date: '2026-08-20', includeBsmv: true },
    { id: 's4', asset: 'THYAO', side: 'buy', qty: 120, unitPrice: Number((thyao * 0.91).toFixed(2)), date: '2026-09-05', includeBsmv: false },
    { id: 's5', asset: 'YLB', side: 'buy', qty: 20000, unitPrice: Number((ylb * 0.965).toFixed(4)), date: '2026-11-10', includeBsmv: false }
  ];
  saveJson(STORAGE_KEYS.portfolio, state.portfolioTx);
  renderPortfolio();
  renderPulseCommandCard();
  showToast('Çoklu varlık örnek sepeti (Altın + Döviz + BIST + TEFAS) yüklendi.', 'up');
}

function exportPortfolioCsv() {
  const { holdings } = calculatePortfolio(state.portfolioTx, getAllPortfolioQuotesMap(), state.pfValuationMode);
  if (holdings.length === 0) {
    showToast('Dışa aktarılacak portföy pozisyonu yok.', 'down');
    return;
  }
  const rows = [
    ['Varlik', 'Ilk_Alim_Tarihi', 'Miktar', 'Birim', 'Agirlikli_Ortalama_Maliyet_TL', 'Canli_Fiyat_TL', 'Guncel_Deger_TL', 'Kar_Zarar_TL', 'Kar_Zarar_Yuzde'],
    ...holdings.map((h) => [
      h.name,
      h.firstBuyDate || '',
      h.qty,
      h.unit,
      h.avgCost.toFixed(2),
      h.livePrice.toFixed(2),
      h.currentValue.toFixed(2),
      h.unrealizedPnl.toFixed(2),
      h.unrealizedPnlPct.toFixed(2)
    ])
  ];
  const csv = '\uFEFF' + rows.map((r) => r.join(';')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `piyasa-radar-portfoy-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
  showToast('Portföy CSV raporu indirildi.', 'up');
}

// =========================================================================
// Live Turkish Bank Spreads
// =========================================================================
async function refreshBankSpreads() {
  try {
    const res = await fetch(`/api/banks?asset=${encodeURIComponent(state.bankAsset)}&bsmv=0`, {
      cache: 'no-store'
    });
    if (!res.ok) return;
    const data = await res.json();
    state.banksByAsset[state.bankAsset] = data;
    dirtyFlags.banks = false;
    renderBanksView();
  } catch {
    // use existing snapshot
  }
}

function renderBanksView() {
  const data = state.banksByAsset[state.bankAsset];
  if (!data || !data.banks?.length) return;

  const dec = data.decimals || 2;
  const applyBsmv = Boolean(state.bankIncludeBsmv && !data.includeBsmv);
  const adjustedBanks = data.banks.map((b) => {
    if (!applyBsmv) return b;
    const sell = Number((b.sell * (1 + BSMV_RATE)).toFixed(dec));
    const spread = Number(Math.max(0, sell - b.buy).toFixed(dec));
    const spreadPct = b.buy > 0 ? Number(((spread / b.buy) * 100).toFixed(2)) : 0;
    const haremSellDiff = Number((sell - data.haremSpot.sell).toFixed(dec));
    return { ...b, sell, spread, spreadPct, haremSellDiff, includeBsmv: true };
  });

  // Single-pass min/max instead of 3 redundant sorts
  let tightestBank = adjustedBanks[0];
  let bestSellBank = adjustedBanks[0];
  let worstSellBank = adjustedBanks[0];
  let bestBuyBank = adjustedBanks[0];
  let maxSpreadPct = 1;
  for (let i = 0; i < adjustedBanks.length; i++) {
    const b = adjustedBanks[i];
    if (b.spreadPct < tightestBank.spreadPct) tightestBank = b;
    if (b.sell < bestSellBank.sell) bestSellBank = b;
    if (b.sell > worstSellBank.sell) worstSellBank = b;
    if (b.buy > bestBuyBank.buy) bestBuyBank = b;
    if (b.spreadPct > maxSpreadPct) maxSpreadPct = b.spreadPct;
  }

  const amountTry = normalizeCapitalTier(state.capitalTierTry);
  const offHoursEl = $('bankOffHoursBanner');
  if (offHoursEl) {
    const isOffHours = data.session && data.session.isBusinessHours === false;
    offHoursEl.classList.toggle('hidden', !isOffHours);
  }

  const impactEl = $('bankSpreadImpactCallout');
  if (impactEl && bestSellBank && worstSellBank && bestSellBank.sell > 0) {
    const savingTry = Math.max(0, amountTry * ((worstSellBank.sell - bestSellBank.sell) / bestSellBank.sell));
    const bestSpreadCost = computeSpreadCostTry(amountTry, bestSellBank.spreadPct);
    impactEl.innerHTML = `<strong class="mono">${formatTRY(amountTry, 0)}</strong> alımda en ucuz <strong>${escapeHtml(
      bestSellBank.name
    )}</strong> ile en geniş makaslı <strong>${escapeHtml(
      worstSellBank.name
    )}</strong> arasında <strong class="mono change-up">+${formatTRY(
      savingTry,
      0
    )}</strong> fark var. <span class="inst-code">(${escapeHtml(bestSellBank.name)} tahmini makas maliyeti: ~${formatTRY(
      bestSpreadCost,
      0
    )})</span>`;
  }

  $('bankSessionState').textContent = data.session?.sessionLabel || '—';
  $('bankSessionTime').textContent = `İstanbul: ${data.session?.istanbulTime || '—'} TRT`;
  $('bankHaremSpotTag').textContent = `Serbest Piyasa Spot: ${formatTRY(data.haremSpot.buy, dec)} / ${formatTRY(
    data.haremSpot.sell,
    dec
  )} (%${formatNumber(data.haremSpot.spreadPct, 2)})`;

  if (tightestBank && bestSellBank && bestBuyBank) {
    $('bankTightestName').textContent = tightestBank.name;
    $('bankTightestPct').textContent = `Makas: %${formatNumber(tightestBank.spreadPct, 2)} (${formatTRY(
      tightestBank.spread,
      dec
    )})`;
    $('bankBestSellName').textContent = bestSellBank.name;
    $('bankBestSellVal').textContent = `Satış: ${formatTRY(bestSellBank.sell, dec)}${
      state.bankIncludeBsmv ? ' (+BSMV)' : ''
    }`;
    $('bankBestBuyName').textContent = bestBuyBank.name;
    $('bankBestBuyVal').textContent = `Alış: ${formatTRY(bestBuyBank.buy, dec)}`;
  }

  const list = [...adjustedBanks];
  if (state.bankSort === 'sell') list.sort((a, b) => a.sell - b.sell);
  else if (state.bankSort === 'buy') list.sort((a, b) => b.buy - a.buy);
  else list.sort((a, b) => a.spreadPct - b.spreadPct);

  $('banksTbody').innerHTML = list
    .map((b) => {
      const isBestSell = bestSellBank?.id === b.id;
      const isBestBuy = bestBuyBank?.id === b.id;
      const widthPct = Math.min(100, (b.spreadPct / maxSpreadPct) * 100);
      const diffCls = b.haremSellDiff > 0 ? 'change-down' : 'change-up';
      const spreadCostTry = computeSpreadCostTry(amountTry, b.spreadPct);

      const bankTypeLabel =
        b.type === 'Dijital'
          ? 'Dijital Banka'
          : b.type === 'Özel'
            ? 'Özel Banka'
            : `${b.type} Bankası`;

      const badgesHtml =
        isBestSell || isBestBuy
          ? `<div class="bank-badges-row">${
              isBestSell ? '<span class="tag up">En Ucuz Alım</span>' : ''
            }${isBestBuy ? '<span class="tag gold">En İyi Bozdurma</span>' : ''}</div>`
          : '';

      return `<tr>
        <td>
          <div class="inst-name">${b.name}</div>
          <div class="inst-code">${bankTypeLabel}</div>
          ${badgesHtml}
        </td>
        <td class="right mono price-cell">${formatTRY(b.buy, dec)}</td>
        <td class="right mono price-cell">${formatTRY(b.sell, dec)}</td>
        <td class="right hide-sm mono">${formatTRY(b.spread, dec)}</td>
        <td class="right mono">
          <span class="spread-meter"><span class="spread-meter-fill" style="width:${widthPct.toFixed(0)}%"></span></span>
          <strong>%${formatNumber(b.spreadPct, 2)}</strong>
          <div class="inst-code mono">~${formatTRY(spreadCostTry, 0)}</div>
        </td>
        <td class="right hide-sm mono ${diffCls}">
          ${b.haremSellDiff >= 0 ? '+' : ''}${formatTRY(b.haremSellDiff, dec)}
        </td>
      </tr>`;
    })
    .join('');
}

// =========================================================================
// BIST View & Chart (Delegated clicks bound once in bindInteractions)
// =========================================================================
const BIST_SEARCH_ALIASES = {
  THYAO: 'thy turk hava yollari havayolu ucak',
  PGSUS: 'pegasus havayolu ucak',
  TAVHL: 'tav havalimani havalimanlari',
  ASELS: 'aselsan savunma radar',
  GARAN: 'garanti bbva banka',
  AKBNK: 'akbank banka',
  YKBNK: 'ykb yapi kredi banka',
  ISCTR: 'is bankasi isbank banka',
  VAKBN: 'vakifbank vakif banka',
  HALKB: 'halkbank halk banka',
  TSKB: 'tskb kalkinma banka',
  KCHOL: 'koc holding',
  SAHOL: 'sabanci holding',
  TUPRS: 'tupras rafineri petrol akaryakit',
  BIMAS: 'bim market magaza',
  MGROS: 'migros market',
  SOKM: 'sok market',
  SISE: 'sisecam cam',
  EREGL: 'erdemir eregli demir celik',
  KRDMD: 'kardemir demir celik',
  FROTO: 'ford otosan oto araba',
  TOASO: 'tofas fiat oto araba',
  DOAS: 'dogus oto vw volkswagen',
  TTRAK: 'turk traktor',
  ARCLK: 'arcelik beyaz esya',
  VESTL: 'vestel beyaz esya',
  TCELL: 'turkcell gsm telekom',
  TTKOM: 'turk telekom',
  EKGYO: 'emlak konut gyo',
  CCOLA: 'coca cola icecek',
  AEFES: 'anadolu efes',
  ULKER: 'ulker biskuvi gida',
  KOZAL: 'koza altin maden',
  SASA: 'sasa polyester',
  PETKM: 'petkim petrokimya',
  ASTOR: 'astor enerji trafo',
  ENJSA: 'enerjisa elektrik',
  TURSG: 'turkiye sigorta',
  ANSGR: 'anadolu sigorta'
};

function normalizeTr(str) {
  return String(str || '')
    .replace(/İ/g, 'i')
    .replace(/I/g, 'i')
    .replace(/ı/g, 'i')
    .replace(/Ş/g, 's')
    .replace(/ş/g, 's')
    .replace(/Ğ/g, 'g')
    .replace(/ğ/g, 'g')
    .replace(/Ü/g, 'u')
    .replace(/ü/g, 'u')
    .replace(/Ö/g, 'o')
    .replace(/ö/g, 'o')
    .replace(/Ç/g, 'c')
    .replace(/ç/g, 'c')
    .toLowerCase()
    .trim();
}

function matchBistStocks(stocks, rawQuery) {
  const qNorm = normalizeTr(rawQuery);
  if (!qNorm) return stocks;
  const tokens = qNorm.split(/\s+/).filter(Boolean);

  const scored = [];
  for (const s of stocks) {
    const idNorm = normalizeTr(s.id);
    const nameNorm = normalizeTr(s.name);
    const secNorm = normalizeTr(s.sector);
    const aliasNorm = BIST_SEARCH_ALIASES[s.id] || '';
    const hay = `${idNorm} ${nameNorm} ${secNorm} ${aliasNorm}`;

    const allMatch = tokens.every((tok) => hay.includes(tok));
    if (!allMatch) continue;

    let rank = 10;
    if (idNorm === qNorm) rank = 100;
    else if (idNorm.startsWith(qNorm)) rank = 85;
    else if (nameNorm.startsWith(qNorm)) rank = 75;
    else if (aliasNorm.startsWith(qNorm)) rank = 70;
    else if (nameNorm.includes(qNorm)) rank = 55;
    else if (aliasNorm.includes(qNorm)) rank = 45;
    scored.push({ s, rank });
  }

  scored.sort((a, b) => b.rank - a.rank);
  return scored.map((x) => x.s);
}

function renderBistSearchDropdown() {
  const dd = $('bistSearchDropdown');
  const clearBtn = $('bistSearchClearBtn');
  if (!dd) return;
  const q = state.bistSearch.trim();
  if (clearBtn) clearBtn.classList.toggle('hidden', q.length === 0);

  if (!q) {
    dd.classList.add('hidden');
    dd.innerHTML = '';
    return;
  }

  const matches = matchBistStocks(state.bist?.stocks || [], q).slice(0, 8);
  dd.classList.remove('hidden');

  if (!matches.length) {
    dd.innerHTML = `<div class="bist-search-empty">"${escapeHtml(q)}" için eşleşen BIST hissesi bulunamadı.</div>`;
    return;
  }

  dd.innerHTML = matches
    .map((s) => {
      const cls = s.changePct >= 0 ? 'change-up' : 'change-down';
      return `<button type="button" class="bist-search-item" role="option" data-dd-bist="${escapeHtml(s.id)}">
        <div style="min-width:0">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <strong class="mono">${escapeHtml(s.id)}</strong>
            <span class="tag">${escapeHtml(s.sector)}</span>
          </div>
          <div class="inst-code">${escapeHtml(s.name)}</div>
        </div>
        <div style="text-align:right;flex-shrink:0">
          <div class="mono" style="font-weight:700">${formatTRY(s.price, 2)}</div>
          <div class="mono ${cls}" style="font-size:0.76rem;font-weight:700">${formatPct(s.changePct)}</div>
        </div>
      </button>`;
    })
    .join('');
}

function renderBistView() {
  const { indices = [], stocks = [], source } = state.bist;
  $('bistSourceTag').textContent = source === 'yahoo-live' ? 'Borsa İstanbul Canlı' : 'BIST Önbellek';

  const hasSearch = state.bistSearch.trim().length > 0;
  if ($('bistIndexGrid')) {
    $('bistIndexGrid').style.display = hasSearch ? 'none' : '';
  }

  if (indices.length > 0 && !hasSearch) {
    $('bistIndexGrid').innerHTML = indices
      .map((idx) => {
        const cls = idx.changePct >= 0 ? 'change-up' : 'change-down';
        const sel = idx.id === state.bistSelectedSymbol ? 'selected' : '';
        return `<div class="index-card ${sel}" data-bist-sym="${idx.id}">
          <div class="kpi-label">${idx.name} (${idx.id})</div>
          <div style="display:flex;align-items:baseline;justify-content:space-between;gap:10px">
            <span class="kpi-value">${formatNumber(idx.price, 2)}</span>
            <span class="tag ${idx.changePct >= 0 ? 'up' : 'down'} mono">${formatPct(idx.changePct)}</span>
          </div>
          <div class="kpi-sub mono ${cls}">
            ${idx.change >= 0 ? '+' : ''}${formatNumber(idx.change, 2)} puan • Gün: ${formatNumber(idx.low, 0)} - ${formatNumber(idx.high, 0)}
          </div>
        </div>`;
      })
      .join('');
  }

  const sectorFilter = state.bistSector || 'all';
  // When searching by text, search across ALL sectors so user never hits a false empty list!
  const filtered = hasSearch
    ? matchBistStocks(stocks, state.bistSearch)
    : stocks.filter((s) => sectorFilter === 'all' || s.sector === sectorFilter);

  if ($('bistCountTag')) {
    $('bistCountTag').textContent = `${filtered.length} Hisse`;
  }

  if (state.bistSort === 'change') {
    filtered.sort((a, b) => (b.changePct || 0) - (a.changePct || 0));
  } else if (state.bistSort === 'fk') {
    filtered.sort((a, b) => (a.fundamentals?.fk ?? 999) - (b.fundamentals?.fk ?? 999));
  } else if (state.bistSort === 'temettu') {
    filtered.sort((a, b) => (b.fundamentals?.temettu ?? 0) - (a.fundamentals?.temettu ?? 0));
  } else if (state.bistSort === 'score') {
    filtered.sort((a, b) => (b.fundamentals?.score ?? 0) - (a.fundamentals?.score ?? 0));
  }

  $('bistStocksTbody').innerHTML = filtered
    .map((s) => {
      const cls = s.changePct >= 0 ? 'change-up' : 'change-down';
      const sel = s.id === state.bistSelectedSymbol ? 'selected' : '';
      const f = s.fundamentals;
      const scoreTone = f && f.score >= 4.5 ? 'up' : f && f.score >= 4.0 ? 'gold' : '';

      return `<tr class="clickable ${sel}" data-bist-sym="${s.id}">
        <td>
          <div class="inst-name">${s.id}</div>
          <div class="inst-code">${s.name} • ${s.sector}</div>
        </td>
        <td class="right price-cell">${formatTRY(s.price, 2)}</td>
        <td class="right mono ${cls}" style="font-weight:700">${formatPct(s.changePct)}</td>
        <td class="right hide-sm mono" style="font-size:0.78rem">
          ${f ? `${formatNumber(f.fk, 1)} • ${formatNumber(f.pddd, 2)}` : '—'}
        </td>
        <td class="right hide-sm">
          ${f ? `<span class="tag ${scoreTone} mono">${formatNumber(f.score, 1)} / 5</span>` : '—'}
        </td>
      </tr>`;
    })
    .join('');
}

async function loadBistChart() {
  if (!bistChart) return;
  const item =
    state.bistMap[state.bistSelectedSymbol] ||
    state.bist.indices?.[0] ||
    state.bist.stocks?.[0];
  if (!item) return;

  bistChartLoaded = true;
  $('bistChartTitle').textContent = item.name;
  $('bistChartSub').textContent = `${item.id} • ${item.sector}`;
  $('bistChartPrice').textContent = item.isIndex ? formatNumber(item.price, 2) : formatTRY(item.price, 2);

  // Render Fundamental Scorecard for stocks
  const scEl = $('bistScorecard');
  if (scEl) {
    const f = item.fundamentals;
    if (f && !item.isIndex) {
      scEl.style.display = 'block';
      scEl.innerHTML = `
        <div class="bist-scorecard-grid">
          <div class="level-box"><span>F/K Oranı</span><strong class="mono">${formatNumber(f.fk, 1)}x</strong></div>
          <div class="level-box"><span>PD / DD</span><strong class="mono">${formatNumber(f.pddd, 2)}x</strong></div>
          <div class="level-box"><span>Özsermaye (ROE)</span><strong class="mono change-up">%${formatNumber(f.roe, 1)}</strong></div>
          <div class="level-box"><span>Temettü Verimi</span><strong class="mono">%${formatNumber(f.temettu, 1)}</strong></div>
        </div>
        <div class="bist-scorecard-actions">
          <span class="tag ${f.score >= 4.5 ? 'up' : 'gold'} mono">Temel Skor: ${formatNumber(f.score, 1)} / 5</span>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="mini-btn" id="bistAddToPortfolioBtn" data-bist-add="${escapeHtml(item.id)}">+ Portföye Ekle</button>
            <button type="button" class="mini-btn" id="bistAskAdvisorBtn" data-bist-ask="${escapeHtml(item.id)}">Ali Cahit'e Sor →</button>
          </div>
        </div>
      `;
      $('bistAddToPortfolioBtn')?.addEventListener('click', () => {
        switchView('portfolio');
        setTimeout(() => {
          populatePortfolioAssetSelect();
          if ($('pfAsset')) $('pfAsset').value = item.id;
          syncPortfolioDefaultPrice();
          openPfAddCard();
          $('pfQty')?.focus();
        }, 80);
      });
      $('bistAskAdvisorBtn')?.addEventListener('click', () => {
        state.advisorSymbol = item.id;
        state.advisorIntent = 'buy';
        if ($('advisorSymbol')) $('advisorSymbol').value = item.id;
        const chip = $('advisorIntentGroup')?.querySelector('[data-intent="buy"]');
        if (chip) setActiveChip($('advisorIntentGroup'), chip);
        switchView('advisor');
        runAliCahitAnalysis();
      });
    } else {
      scEl.style.display = 'none';
      scEl.innerHTML = '';
    }
  }

  try {
    const res = await fetch(
      `/api/history/${encodeURIComponent(item.id)}?range=${encodeURIComponent(state.bistRange)}`
    );
    if (!res.ok) return;
    const data = await res.json();
    bistChart.setData(data.points || [], {
      currency: item.isIndex ? '' : 'TRY',
      decimals: 2,
      range: state.bistRange
    });
    const chg = data.stats?.changePct || 0;
    const el = $('bistChartChange');
    el.textContent = `${state.bistRange}: ${formatPct(chg)}`;
    el.className = `tag ${chg >= 0 ? 'up' : 'down'}`;
  } catch {
    // ignore
  }
}

// =========================================================================
// Live Price Alerts (O(1) lookups via quotesMap & bistMap, HTML-escaped notes)
// =========================================================================
function getCurrentPriceForAnySymbol(symbol) {
  const q = state.quotesMap[symbol];
  if (q) return q.sell;
  const b = state.bistMap[symbol];
  return b ? b.price : 0;
}

function getSymbolDisplayName(symbol) {
  const q = state.quotesMap[symbol];
  if (q) return q.name;
  const b = state.bistMap[symbol];
  return b ? `${b.id} (${b.name})` : symbol;
}

function prefillAlertFor(sym) {
  if ($('alertSymbol')) {
    $('alertSymbol').value = sym;
    prefillAlertPrice();
  }
}

function prefillAlertPrice() {
  const sym = $('alertSymbol').value;
  const live = getCurrentPriceForAnySymbol(sym);
  if (live > 0) {
    $('alertPrice').value = Number((live * 1.005).toFixed(live < 100 ? 4 : 2));
  }
}

function updateAlertsBadge() {
  const activeCount = state.alerts.reduce((acc, a) => acc + (a.active ? 1 : 0), 0);
  const badge = $('activeAlertsBadge');
  if (badge) {
    badge.textContent = String(activeCount);
    badge.classList.toggle('hidden', activeCount === 0);
  }
  const tag = $('alertsCountTag');
  if (tag) {
    tag.textContent = `${activeCount} Aktif Alarm`;
  }
}

function evaluateAlerts() {
  let changed = false;
  for (const al of state.alerts) {
    if (!al.active || al.triggeredAt) continue;
    const current = getCurrentPriceForAnySymbol(al.symbol);
    if (current <= 0) continue;

    const hit =
      (al.condition === 'above' && current >= al.targetPrice) ||
      (al.condition === 'below' && current <= al.targetPrice);

    if (hit) {
      al.active = false;
      al.triggeredAt = Date.now();
      al.triggeredPrice = current;
      changed = true;

      const label = getSymbolDisplayName(al.symbol);
      const msg = `🔔 Alarm Tetiklendi: ${label} ${formatNumber(current, 2)} seviyesine ulaştı!${
        al.note ? ` (${al.note})` : ''
      }`;
      showToast(msg, al.condition === 'above' ? 'up' : 'down');
      if ($('alertSoundToggle')?.checked) playAlertChime();

      if ('Notification' in window && Notification.permission === 'granted') {
        try {
          new Notification('Piyasa Radar Fiyat Alarmı', {
            body: msg,
            icon: '/icons/icon-192.png'
          });
        } catch {
          // ignore
        }
      }
    }
  }
  if (changed) {
    saveJson(STORAGE_KEYS.alerts, state.alerts);
    updateAlertsBadge();
  }
}

function renderAlertsTable() {
  updateAlertsBadge();

  const tbody = $('alertsTbody');
  if (state.alerts.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-state">Henüz fiyat alarmı kurmadınız. Yukarıdan hedef fiyat belirleyebilirsiniz.</td></tr>`;
    return;
  }

  tbody.innerHTML = state.alerts
    .map((al) => {
      const live = getCurrentPriceForAnySymbol(al.symbol);
      const dec = live < 100 ? 4 : 2;
      const condShort = al.condition === 'above' ? '≥' : '≤';
      const statusHtml = al.triggeredAt
        ? `<span class="tag gold">Tetiklendi (${fmtAlertTimeHHMM.format(al.triggeredAt)})</span>`
        : `<span class="tag up">Aktif</span>`;
      const safeNote = al.note ? escapeHtml(al.note) : '';
      const safeName = escapeHtml(getSymbolDisplayName(al.symbol));

      return `<tr>
        <td>
          <div class="inst-name">${safeName}</div>
          ${safeNote ? `<div class="inst-code">${safeNote}</div>` : ''}
          <div class="inst-code show-sm-only mono">${condShort} • Anlık: ${live > 0 ? formatNumber(live, dec) : '—'}</div>
        </td>
        <td class="hide-sm">${al.condition === 'above' ? 'Üzerine çıkınca (≥)' : 'Altına inince (≤)'}</td>
        <td class="right mono" style="font-weight:700">${formatNumber(al.targetPrice, dec)}</td>
        <td class="right hide-sm mono">${live > 0 ? formatNumber(live, dec) : '—'}</td>
        <td>${statusHtml}</td>
        <td class="right">
          <button class="mini-btn danger" data-del-alert="${escapeHtml(al.id)}">Sil</button>
        </td>
      </tr>`;
    })
    .join('');
}

// =========================================================================
// VIP Demo Experience
// =========================================================================
function updateVipButtons() {
  const active = Boolean(state.vipDemo);
  $('headerVipBtn')?.classList.toggle('active', active);
  if ($('headerVipBtn')) $('headerVipBtn').innerHTML = active ? '<span>VIP AKTİF</span>' : '<span>VIP</span>';
  if ($('vipStatusBadge')) $('vipStatusBadge').textContent = active ? 'VIP DEMO AKTİF' : 'VIP DEMO HAZIR';
  if ($('toggleVipDemoBtn')) $('toggleVipDemoBtn').textContent = active ? 'VIP Demo Modunu Kapat' : 'VIP Demo Modunu Başlat';
}

function renderVipView() {
  updateVipButtons();
  const lockedOverlay = !state.vipDemo;

  // 1. Arbitrage Scanner
  const arbBox = $('vipArbitrageContent');
  if (!arbBox) return;
  const goldBanks = state.banksByAsset.GRAM24;
  const usdBanks = state.banksByAsset.USDTRY;
  if (lockedOverlay) {
    arbBox.innerHTML = `
      <p style="color:var(--text-secondary);font-size:0.86rem;margin-top:0">
        12 Türkiye bankası ile serbest piyasa spot fiyatları arasındaki anlık makas ve arbitraj fırsatlarını tarar.
      </p>
      <div class="signal-item">
        <span>Gram 24K En İyi Banka ↔ Spot Farkı</span>
        <span class="tag gold">VIP Demo ile Aç</span>
      </div>
      <div class="signal-item">
        <span>USD/TL Banka Makas Avantajı</span>
        <span class="tag gold">VIP Demo ile Aç</span>
      </div>`;
  } else if (goldBanks?.summary && usdBanks?.summary) {
    const gBest = goldBanks.summary.bestSellBank;
    const gWorst = goldBanks.summary.widestBank;
    const gSavings = gWorst.sell - gBest.sell;
    const uBest = usdBanks.summary.bestSellBank;
    const uWorst = usdBanks.summary.widestBank;
    const uSavings = (uWorst.sell - uBest.sell) * 1000;

    arbBox.innerHTML = `
      <div class="signal-item">
        <div>
          <strong>Gram 24K En Avantajlı Banka</strong>
          <div class="inst-code">${gBest.name} vs ${gWorst.name} (10 gr tasarruf)</div>
        </div>
        <span class="tag up mono">+${formatTRY(gSavings * 10, 2)}</span>
      </div>
      <div class="signal-item">
        <div>
          <strong>USD 1.000 $ Alım Farkı</strong>
          <div class="inst-code">${uBest.name} (%${formatNumber(uBest.spreadPct, 2)}) vs en geniş makas</div>
        </div>
        <span class="tag up mono">+${formatTRY(uSavings, 2)}</span>
      </div>
      <div class="signal-item">
        <div>
          <strong>Serbest Piyasa ↔ En Ucuz Banka (Gram)</strong>
          <div class="inst-code">Spot ${formatTRY(goldBanks.haremSpot.sell, 2)} • ${gBest.name} ${formatTRY(gBest.sell, 2)}</div>
        </div>
        <span class="tag gold mono">${formatTRY(gBest.sell - goldBanks.haremSpot.sell, 2)}</span>
      </div>`;
  }

  // 2. Live Momentum & Spread Signals
  const sigBox = $('vipSignalsContent');
  if (!sigBox) return;
  if (lockedOverlay) {
    sigBox.innerHTML = `
      <p style="color:var(--text-secondary);font-size:0.86rem;margin-top:0">
        Canlı piyasa akışı ve gün içi yüksek/düşük bandına göre anlık güç & volatilite sinyalleri üretir.
      </p>
      <div class="signal-item">
        <span>Has Altın / Ons Momentum Radarı</span>
        <span class="tag gold">VIP Demo ile Aç</span>
      </div>`;
  } else {
    const watched = ['HAS', 'GRAM24', 'ONS', 'USDTRY', 'EURTRY'];
    sigBox.innerHTML = watched
      .map((id) => {
        const q = state.quotesMap[id];
        if (!q) return '';
        const span = Math.max(0.0001, q.high - q.low);
        const pos = ((q.sell - q.low) / span) * 100;
        let label = 'Nötr Bant';
        let tone = 'gold';
        if (pos >= 75) {
          label = 'Gün Zirvesi Yakını';
          tone = 'up';
        } else if (pos <= 25) {
          label = 'Gün Dibi Yakını';
          tone = 'down';
        }
        return `<div class="signal-item">
          <div>
            <strong>${q.shortName}</strong>
            <div class="inst-code">Gün bandı: %${formatNumber(pos, 0)} • Makas %${formatNumber(q.spreadPct, 2)}</div>
          </div>
          <span class="tag ${tone}">${label}</span>
        </div>`;
      })
      .join('');
  }

  // 3. DCA Simulator
  renderDcaSimulator();
}

function renderDcaSimulator() {
  const out = $('vipDcaResult');
  if (!out) return;
  const asset = $('dcaAsset').value;
  const monthly = Number.parseFloat($('dcaMonthly').value) || 0;
  const months = Math.max(1, Number.parseInt($('dcaMonths').value, 10) || 1);
  const price = getUnitTryPrice(asset, state.quotesMap, 'sell');

  if (!state.vipDemo) {
    out.innerHTML = `<div class="empty-state" style="padding:16px">Kademeli alım simülasyonunu görmek için yukarıdan <strong>VIP Demo Modunu Başlat</strong> butonuna tıklayın.</div>`;
    return;
  }

  if (price <= 0 || monthly <= 0) return;
  const totalInvested = monthly * months;
  const bsmvTotal = totalInvested * BSMV_RATE;
  const netInvested = totalInvested - bsmvTotal;
  const estUnits = netInvested / price;
  const unitLabel = state.quotesMap[asset]?.unit || 'birim';

  out.innerHTML = `
    <div class="receipt-list">
      <div class="receipt-row"><span>Toplam Yatırım (${months} Ay)</span><strong class="mono">${formatTRY(totalInvested, 0)}</strong></div>
      <div class="receipt-row"><span>Tahmini %0,2 BSMV</span><strong class="mono">${formatTRY(bsmvTotal, 2)}</strong></div>
      <div class="receipt-row total"><span>Güncel Kurla Birikim</span><span class="mono">${formatNumber(estUnits, 3)} ${unitLabel}</span></div>
    </div>`;
}

// =========================================================================
// Delegated Event Listeners, Network/Visibility Lifecycle & SW Auto-Update
// =========================================================================
function initIosInstallHint() {
  const banner = $('iosInstallBanner');
  if (!banner) return;
  const ua = navigator.userAgent || '';
  const isIos = /iPad|iPhone|iPod/.test(ua) && !window.MSStream;
  const isStandalone =
    window.navigator.standalone === true ||
    window.matchMedia('(display-mode: standalone)').matches;
  const dismissed = localStorage.getItem(STORAGE_KEYS.iosHintDismissed) === '1';

  if (isIos && !isStandalone && !dismissed) {
    banner.classList.remove('hidden');
  }

  $('dismissIosInstallBtn')?.addEventListener('click', () => {
    banner.classList.add('hidden');
    try {
      localStorage.setItem(STORAGE_KEYS.iosHintDismissed, '1');
    } catch {
      // ignore
    }
  });
}

function bindInteractions() {
  // Delegated click handler on tickerStrip (bound once!)
  $('tickerStrip').addEventListener('click', (e) => {
    const pick = e.target.closest('[data-pick-symbol]');
    if (pick) {
      selectChartSymbol(pick.dataset.pickSymbol, { scrollOnMobile: true });
      if (state.view !== 'markets') switchView('markets');
      return;
    }
    if (e.target.closest('[data-go-bist]')) {
      switchView('bist');
    }
  });

  // Delegated click handler on marketsTbody (bound once!)
  $('marketsTbody').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (btn) {
      e.stopPropagation();
      const sym = btn.dataset.sym;
      if (btn.dataset.act === 'convert') {
        state.conv.fromAsset = 'TRY';
        state.conv.toAsset = sym;
        $('convFromAsset').value = 'TRY';
        $('convToAsset').value = sym;
        recalculateConverter(true);
        switchView('converter');
      } else if (btn.dataset.act === 'portfolio') {
        switchView('portfolio');
        setTimeout(() => {
          populatePortfolioAssetSelect();
          if ($('pfAsset')) $('pfAsset').value = sym;
          syncPortfolioDefaultPrice();
          openPfAddCard();
          $('pfQty')?.focus();
        }, 80);
      } else if (btn.dataset.act === 'alert') {
        prefillAlertFor(sym);
        switchView('alerts');
      }
      return;
    }
    const row = e.target.closest('tr[data-sym]');
    if (row) {
      selectChartSymbol(row.dataset.sym, { scrollOnMobile: true });
    }
  });

  // Delegated click handler on pfTxTbody (bound once!)
  const onPortfolioTxClick = (e) => {
    const editBtn = e.target.closest('[data-edit-tx]');
    if (editBtn) {
      startEditPortfolioTx(editBtn.dataset.editTx);
      return;
    }
    const btn = e.target.closest('[data-del-tx]');
    if (!btn) return;
    if (state.pfEditingTxId === btn.dataset.delTx) {
      cancelEditPortfolioTx();
    }
    state.portfolioTx = state.portfolioTx.filter((t) => t.id !== btn.dataset.delTx);
    if (state.pfExpandedAsset && !state.portfolioTx.some((t) => t.asset === state.pfExpandedAsset)) {
      state.pfExpandedAsset = null;
    }
    saveJson(STORAGE_KEYS.portfolio, state.portfolioTx);
    renderPortfolio();
    showToast('İşlem portföyden silindi.');
  };
  $('pfTxTbody').addEventListener('click', onPortfolioTxClick);
  $('pfHoldingsTbody').addEventListener('click', onPortfolioTxClick);

  // Delegated click handler on bistIndexGrid (bound once!)
  $('bistIndexGrid').addEventListener('click', (e) => {
    const card = e.target.closest('[data-bist-sym]');
    if (!card) return;
    state.bistSelectedSymbol = card.dataset.bistSym;
    renderBistView();
    loadBistChart();
    if (window.innerWidth < 1040) {
      $('bistChartPanel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });

  // Delegated click handler on bistStocksTbody (bound once!)
  $('bistStocksTbody').addEventListener('click', (e) => {
    const row = e.target.closest('tr[data-bist-sym]');
    if (!row) return;
    const sym = row.dataset.bistSym;
    state.bistSelectedSymbol = sym;
    renderBistView();
    loadBistChart();
    openBistDetailDrawer(sym);
  });

  // BIST sector filter chips
  $('bistSectorGroup')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-bist-sector]');
    if (!btn) return;
    state.bistSector = btn.dataset.bistSector;
    setActiveChip($('bistSectorGroup'), btn);
    renderBistView();
  });

  // 3D BIST Detail Drawer close & favorite interactions
  $('bistDrawerFavBtn')?.addEventListener('click', () => {
    if (state.activeDrawerSymbol) toggleUniversalFavorite(state.activeDrawerSymbol);
  });
  $('bistDrawerCloseBtn')?.addEventListener('click', closeBistDetailDrawer);
  $('bistDetailBackdrop')?.addEventListener('click', (e) => {
    if (e.target === $('bistDetailBackdrop')) closeBistDetailDrawer();
  });

  // Global Universal Search (Altın + Döviz + BIST + TEFAS)
  $('globalSearchBtn')?.addEventListener('click', openGlobalSearch);
  $('globalSearchCloseBtn')?.addEventListener('click', closeGlobalSearch);
  $('globalSearchBackdrop')?.addEventListener('click', (e) => {
    if (e.target === $('globalSearchBackdrop')) closeGlobalSearch();
  });
  $('globalSearchInput')?.addEventListener('input', (e) => {
    renderGlobalSearchResults(e.target.value);
  });
  $('globalSearchResults')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-gs-type]');
    if (!btn) return;
    const type = btn.dataset.gsType;
    const code = btn.dataset.gsCode;
    closeGlobalSearch();
    if (type === 'market') {
      switchView('markets');
      selectChartSymbol(code, { scrollOnMobile: true });
    } else if (type === 'bist') {
      state.bistSelectedSymbol = code;
      switchView('bist');
      loadBistChart();
      openBistDetailDrawer(code);
    } else if (type === 'fund') {
      state.expandedFundCode = code;
      switchView('funds');
      setTimeout(() => {
        if ($('fundCalcSelect')) $('fundCalcSelect').value = code;
        recalculateFundCalculator();
        renderFundsTable();
      }, 120);
    }
  });

  // Daily Digest + Economic Calendar toggle
  $('dailyDigestToggle')?.addEventListener('click', () => {
    const body = $('dailyDigestBody');
    const chev = $('dailyDigestChevron');
    if (!body) return;
    const willOpen = body.classList.contains('hidden');
    body.classList.toggle('hidden', !willOpen);
    $('dailyDigestToggle')?.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    if (chev) chev.style.transform = willOpen ? 'rotate(180deg)' : '';
    renderDailyDigest();
  });

  // Unified Favorites strip (BIST & TEFAS favorites on Markets view)
  $('unifiedFavoritesStrip')?.addEventListener('click', (e) => {
    const bBtn = e.target.closest('[data-u-bist]');
    if (bBtn) {
      const sym = bBtn.dataset.uBist;
      state.bistSelectedSymbol = sym;
      switchView('bist');
      loadBistChart();
      openBistDetailDrawer(sym);
      return;
    }
    const fBtn = e.target.closest('[data-u-fund]');
    if (fBtn) {
      const code = fBtn.dataset.uFund;
      state.expandedFundCode = code;
      switchView('funds');
      setTimeout(() => {
        if ($('fundCalcSelect')) $('fundCalcSelect').value = code;
        recalculateFundCalculator();
        renderFundsTable();
      }, 120);
    }
  });

  // Portfolio Currency Switcher (TRY / USD / GOLD), Goal Edit & JSON Backup/Restore
  $('pfCurrencyGroup')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pf-cur]');
    if (!btn) return;
    state.pfCurrency = btn.dataset.pfCur;
    setActiveChip($('pfCurrencyGroup'), btn);
    renderPortfolio();
  });
  $('pfEditGoalBtn')?.addEventListener('click', () => {
    const input = window.prompt('Portföy hedefinizi TL olarak girin (örn. 500000):', String(state.pfGoalTry || 500000));
    if (input === null) return;
    const val = Number.parseFloat(input.replace(/\./g, '').replace(',', '.'));
    if (Number.isFinite(val) && val >= 1000) {
      state.pfGoalTry = Math.round(val);
      saveJson(STORAGE_KEYS.portfolioGoal, state.pfGoalTry);
      renderPortfolio();
      showToast(`Portföy hedefi ${formatTRY(state.pfGoalTry, 0)} olarak güncellendi.`, 'up');
    }
  });
  $('pfBackupJsonBtn')?.addEventListener('click', exportPortfolioBackupJson);
  $('pfRestoreJsonBtn')?.addEventListener('click', () => $('pfRestoreJsonInput')?.click());
  $('pfRestoreJsonInput')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) importPortfolioBackupJson(file);
    e.target.value = '';
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if ($('bistDetailBackdrop')?.classList.contains('open')) closeBistDetailDrawer();
      if ($('globalSearchBackdrop')?.classList.contains('open')) closeGlobalSearch();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openGlobalSearch();
    }
  });

  // Delegated click handler on alertsTbody (bound once!)
  $('alertsTbody').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-del-alert]');
    if (!btn) return;
    state.alerts = state.alerts.filter((a) => a.id !== btn.dataset.delAlert);
    saveJson(STORAGE_KEYS.alerts, state.alerts);
    renderAlertsTable();
  });

  // Manual reconnect button in offline/stale banner
  $('reconnectWsBtn')?.addEventListener('click', () => {
    state.wsReconnectDelay = 1200;
    connectWebSocket();
    fetchInitialSnapshot({ force: true });
    showToast('Bağlantı yenileniyor...', 'gold');
  });

  // Market category filter
  $('marketFilterGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-filter]');
    if (!btn) return;
    state.marketFilter = btn.dataset.filter;
    setActiveChip($('marketFilterGroup'), btn);
    renderMarketsTable([]);
    renderUnifiedFavoritesStrip();
  });

  // Main chart 1G / 1H / 1A range switcher
  $('chartRangeGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-range]');
    if (!btn) return;
    state.chartRange = btn.dataset.range;
    setActiveChip($('chartRangeGroup'), btn);
    loadMainChart();
  });

  $('chartFavBtn')?.addEventListener('click', () => {
    const sym = state.selectedSymbol;
    if (!sym) return;
    if (state.favorites.includes(sym)) {
      state.favorites = state.favorites.filter((x) => x !== sym);
      showToast(`${getAssetLabel(sym)} favorilerden çıkarıldı.`);
    } else {
      state.favorites = [...state.favorites, sym];
      showToast(`${getAssetLabel(sym)} favorilere eklendi.`, 'up');
    }
    saveJson(STORAGE_KEYS.favorites, state.favorites);
    updateChartHeaderLive();
    if (state.marketFilter === 'fav') renderMarketsTable([]);
  });

  $('chartToAdvisorBtn')?.addEventListener('click', () => {
    state.advisorSymbol = state.selectedSymbol;
    const advSel = $('advisorSymbol');
    if (advSel) advSel.value = state.advisorSymbol;
    switchView('advisor');
    runAliCahitAnalysis();
  });

  $('chartToPortfolioBtn')?.addEventListener('click', () => {
    const sym = state.selectedSymbol || 'GRAM24';
    switchView('portfolio');
    setTimeout(() => {
      populatePortfolioAssetSelect();
      if ($('pfAsset')) $('pfAsset').value = sym;
      syncPortfolioDefaultPrice();
      openPfAddCard();
      $('pfQty')?.focus();
    }, 80);
  });
  $('chartToConvertBtn').addEventListener('click', () => {
    state.conv.fromAsset = 'TRY';
    state.conv.toAsset = state.selectedSymbol;
    $('convFromAsset').value = 'TRY';
    $('convToAsset').value = state.selectedSymbol;
    recalculateConverter(true);
    switchView('converter');
  });

  $('chartToAlertBtn').addEventListener('click', () => {
    prefillAlertFor(state.selectedSymbol);
    switchView('alerts');
  });

  $('quickAlertBar')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-quick-alert]');
    if (!btn) return;
    const pct = Number(btn.dataset.quickAlert);
    const sym = state.selectedSymbol || 'GRAM24';
    const q = state.quotesMap[sym];
    if (!q || !q.sell || !Number.isFinite(pct)) return;
    const dec = q.decimals ?? 2;
    const targetPrice = Number((q.sell * (1 + pct / 100)).toFixed(dec));
    const condition = pct < 0 ? 'below' : 'above';
    state.alerts.unshift({
      id: `al_${Date.now()}`,
      symbol: sym,
      condition,
      targetPrice,
      note: `Hızlı alarm (${pct > 0 ? '+' : ''}%${pct})`,
      active: true,
      createdAt: Date.now(),
      triggeredAt: null
    });
    saveJson(STORAGE_KEYS.alerts, state.alerts);
    evaluateAlerts();
    updateAlertsBadge();
    const dirTxt = condition === 'below' ? 'altına inince' : 'üzerine çıkınca';
    showToast(`${q.shortName} ${formatCurrency(targetPrice, q.currency, dec)} ${dirTxt} alarm kuruldu!`, 'up');
  });

  $('pfGrowthRangeGroup')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pf-range]');
    if (!btn) return;
    state.pfGrowthRange = btn.dataset.pfRange;
    setActiveChip($('pfGrowthRangeGroup'), btn);
    renderPortfolio();
  });

  $('pfPeriodGroup')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pf-period]');
    if (!btn) return;
    state.pfPeriod = btn.dataset.pfPeriod;
    setActiveChip($('pfPeriodGroup'), btn);
    renderPortfolio();
  });

  $('pfCopyReportBtn')?.addEventListener('click', async () => {
    const txt = buildPortfolioReportText();
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(txt);
        showToast('Portföy özeti panoya kopyalandı — WhatsApp/Notlara yapıştırabilirsin!', 'up');
        return;
      }
    } catch {
      // fallback below
    }
    const ta = document.createElement('textarea');
    ta.value = txt;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast('Portföy özeti panoya kopyalandı!', 'up');
    } catch {
      showToast('Kopyalama desteklenmedi — PDF Özet butonunu kullanabilirsin.', 'warn');
    }
    ta.remove();
  });

  $('pfPrintReportBtn')?.addEventListener('click', () => {
    openPortfolioPrintReport();
  });

  const handlePfChartSelect = (target) => {
    const clearBtn = target.closest('[data-pf-spot-clear]');
    if (clearBtn) {
      state.pfChartFocus = null;
      renderPortfolio();
      return;
    }
    const buyBtn = target.closest('[data-pf-spot-buy]');
    if (buyBtn) {
      prefillAddMoreForAsset(buyBtn.dataset.pfSpotBuy);
      return;
    }
    const sellBtn = target.closest('[data-pf-spot-sell]');
    if (sellBtn) {
      prefillSellForAsset(sellBtn.dataset.pfSpotSell);
      return;
    }
    const focusEl = target.closest('[data-pf-focus]');
    if (focusEl) {
      const code = focusEl.dataset.pfFocus;
      state.pfChartFocus = state.pfChartFocus === code ? null : code;
      renderPortfolio();
    }
  };
  $('pfChartsCard')?.addEventListener('click', (e) => handlePfChartSelect(e.target));
  $('pfChartsCard')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      const focusEl = e.target.closest('[data-pf-focus]');
      if (focusEl) {
        e.preventDefault();
        handlePfChartSelect(focusEl);
      }
    }
  });

  // Karma A: Opportunity Radar asset switcher & 4 Tactile 3D Gold Quick Buttons
  $('radarAssetGroup')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-radar-asset]');
    if (!btn) return;
    state.radarAsset = btn.dataset.radarAsset;
    state.radarScanIdx = 0;
    state.radarFocusPin = null;
    setActiveChip($('radarAssetGroup'), btn);
    renderOpportunityRadar();
  });

  const handleRadarFocusToggle = (target) => {
    const el = target.closest('[data-radar-focus]');
    if (!el) return;
    const key = el.dataset.radarFocus;
    state.radarFocusPin = state.radarFocusPin === key ? null : key;
    renderOpportunityRadar();
  };
  $('radarHeroCockpit')?.addEventListener('click', (e) => handleRadarFocusToggle(e.target));
  $('radarHeroCockpit')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      const el = e.target.closest('[data-radar-focus]');
      if (el) {
        e.preventDefault();
        handleRadarFocusToggle(el);
      }
    }
  });

  const onNasaTilePick = (e) => {
    const tile = e.target.closest('[data-nasa-sym]');
    if (!tile) return;
    const sym = tile.dataset.nasaSym;
    if (!sym) return;
    if (sym === 'GRAM24' || sym === 'USDTRY' || sym === 'EURTRY') {
      state.radarAsset = sym;
      state.radarScanIdx = 0;
      const chip = $('radarAssetGroup')?.querySelector(`[data-radar-asset="${sym}"]`);
      if (chip) setActiveChip($('radarAssetGroup'), chip);
    }
    selectChartSymbol(sym, { scrollOnMobile: true });
    renderOpportunityRadar();
  };
  $('nasaTelemetryGrid')?.addEventListener('click', onNasaTilePick);
  $('nasaHeatmapGrid')?.addEventListener('click', onNasaTilePick);

  $('quickAliCahitBtn')?.addEventListener('click', () => {
    state.advisorIntent = 'overview';
    const chip = $('advisorIntentGroup')?.querySelector('[data-intent="overview"]');
    if (chip) setActiveChip($('advisorIntentGroup'), chip);
    switchView('advisor');
    runAliCahitAnalysis();
  });

  $('quickAltinFaizBtn')?.addEventListener('click', () => {
    state.advisorIntent = 'compare';
    const chip = $('advisorIntentGroup')?.querySelector('[data-intent="compare"]');
    if (chip) setActiveChip($('advisorIntentGroup'), chip);
    switchView('advisor');
    runAliCahitAnalysis();
  });

  const openBankVsStreet = () => {
    const targetAsset = state.radarAsset || 'GRAM24';
    if ($('execAsset')) $('execAsset').value = targetAsset;
    if ($('execBank')) $('execBank').value = state.preferredBank || 'yapikredi';
    syncExecModeUi();
    switchView('advisor');
    setAdvisorExecTab('exec');
    runBestExecution();
  };

  $('advisorExecTabs')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-adv-tab]');
    if (!btn) return;
    setAdvisorExecTab(btn.dataset.advTab);
    if (btn.dataset.advTab === 'exec') {
      runBestExecution();
    }
  });

  $('quickBankaDovizBtn')?.addEventListener('click', openBankVsStreet);
  $('karmaOpenBestExecBtn')?.addEventListener('click', openBankVsStreet);
  $('quickFundsBtn')?.addEventListener('click', () => switchView('funds'));

  // TEFAS Yatırım Fonları calculator & table interactions
  let fundCalcTimer = null;
  const scheduleFundCalc = () => {
    clearTimeout(fundCalcTimer);
    fundCalcTimer = setTimeout(() => {
      recalculateFundCalculator();
      renderFundsTable();
    }, 120);
  };
  $('fundCalcAmount')?.addEventListener('input', scheduleFundCalc);
  $('fundCalcDays')?.addEventListener('input', scheduleFundCalc);
  $('fundCalcSelect')?.addEventListener('change', () => {
    recalculateFundCalculator();
  });
  $('fundCalcKatilim')?.addEventListener('change', () => {
    if ($('fundCalcKatilim').value === 'katilim' && $('fundCalcSelect')) {
      $('fundCalcSelect').value = 'AUTO';
    }
    recalculateFundCalculator();
    renderFundsTable();
  });
  $('fundCalcPresets')?.addEventListener('click', (e) => {
    const amtBtn = e.target.closest('[data-fund-amount]');
    if (amtBtn && $('fundCalcAmount')) {
      $('fundCalcAmount').value = amtBtn.dataset.fundAmount;
      recalculateFundCalculator();
      renderFundsTable();
      return;
    }
    const dayBtn = e.target.closest('[data-fund-days]');
    if (dayBtn && $('fundCalcDays')) {
      $('fundCalcDays').value = dayBtn.dataset.fundDays;
      recalculateFundCalculator();
      renderFundsTable();
    }
  });
  $('fundFilterGroup')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-fund-filter]');
    if (!btn) return;
    state.tefasFilter = btn.dataset.fundFilter;
    setActiveChip($('fundFilterGroup'), btn);
    renderFundsTable();
  });
  $('fundsAccordionList')?.addEventListener('click', (e) => {
    const toggleBtn = e.target.closest('[data-toggle-fund]');
    if (toggleBtn) {
      const code = toggleBtn.dataset.toggleFund;
      state.expandedFundCode = state.expandedFundCode === code ? null : code;
      renderFundsTable();
      return;
    }
    const selectBtn = e.target.closest('[data-select-fund]');
    if (selectBtn) {
      const code = selectBtn.dataset.selectFund;
      if ($('fundCalcSelect')) $('fundCalcSelect').value = code;
      recalculateFundCalculator();
      $('fundCalcForm')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    const favBtn = e.target.closest('[data-fav-fund]');
    if (favBtn) {
      toggleUniversalFavorite(favBtn.dataset.favFund);
      return;
    }
    const pfBtn = e.target.closest('[data-fund-to-pf]');
    if (pfBtn) {
      const code = pfBtn.dataset.fundToPf;
      switchView('portfolio');
      setTimeout(() => {
        populatePortfolioAssetSelect();
        if ($('pfAsset')) $('pfAsset').value = code;
        syncPortfolioDefaultPrice();
        openPfAddCard();
        $('pfQty')?.focus();
      }, 80);
    }
  });
  $('fundAskAliCahitBtn')?.addEventListener('click', () => {
    const amt = Math.max(100, Number($('fundCalcAmount')?.value) || 40000);
    const days = Math.max(1, Math.round(Number($('fundCalcDays')?.value) || 11));
    const isKatilim = $('fundCalcKatilim')?.value === 'katilim';
    state.advisorIntent = 'fund';
    const chip = $('advisorIntentGroup')?.querySelector('[data-intent="fund"]');
    if (chip) setActiveChip($('advisorIntentGroup'), chip);
    if ($('advisorAmount')) $('advisorAmount').value = String(amt);
    if ($('advisorQuestion')) {
      $('advisorQuestion').value = `${formatNumber(amt, 0)} TL tutarım var, ${days} gün ${
        isKatilim ? 'katılım (faizsiz) ' : ''
      }hangi T+0/T+1 fonda tutarsam stopaj sonrası ne kadar net kazancım olur?`;
    }
    switchView('advisor');
    runAliCahitAnalysis();
  });

  // Smart Execution (Banka vs Serbest Piyasa / Dövizci) controls
  const syncExecModeUi = () => {
    const isSell = $('execSide')?.value === 'sell';
    if (isSell && state.execMode === 'try') {
      state.execMode = 'unit';
      const unitChip = $('execModeGroup')?.querySelector('[data-exec-mode="unit"]');
      if (unitChip) setActiveChip($('execModeGroup'), unitChip);
    }
    const isTry = state.execMode === 'try';
    const labelEl = $('execAmountLabel');
    if (labelEl) labelEl.textContent = isTry ? 'Bütçe (₺)' : 'Miktar (Gr / € / $)';
    const presetsEl = $('execPresets');
    if (presetsEl) presetsEl.style.display = isTry ? 'flex' : 'none';
  };

  $('execModeGroup')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-exec-mode]');
    if (!btn) return;
    state.execMode = btn.dataset.execMode;
    setActiveChip($('execModeGroup'), btn);
    if (state.execMode === 'try' && $('execSide')?.value === 'sell') {
      $('execSide').value = 'buy';
    }
    if ($('execAmount')) {
      $('execAmount').value =
        state.execMode === 'try' ? '5000' : $('execAsset')?.value === 'GRAM24' ? '10' : '100';
    }
    syncExecModeUi();
    runBestExecution();
  });

  $('execPresets')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-exec-preset]');
    if (!btn) return;
    if ($('execAmount')) $('execAmount').value = btn.dataset.execPreset;
    runBestExecution();
  });

  if ($('execBank')) $('execBank').value = state.preferredBank || 'yapikredi';
  ['execAsset', 'execSide', 'execAmount', 'execBank'].forEach((id) => {
    $(id)?.addEventListener('change', () => {
      if (id === 'execBank') {
        state.preferredBank = $('execBank').value;
        saveJson(STORAGE_KEYS.preferredBank, state.preferredBank);
        renderOpportunityRadar();
      }
      if (id === 'execSide') {
        syncExecModeUi();
        if (state.execMode === 'unit' && $('execAmount') && Number($('execAmount').value) >= 1000) {
          $('execAmount').value = $('execAsset')?.value === 'GRAM24' ? '10' : '100';
        }
      }
      if (id === 'execAsset' && state.execMode === 'unit' && $('execAmount')) {
        const curAmt = Number($('execAmount').value);
        if ($('execAsset').value === 'GRAM24' && curAmt === 100) $('execAmount').value = '10';
        else if ($('execAsset').value !== 'GRAM24' && curAmt === 10) $('execAmount').value = '100';
      }
      runBestExecution();
    });
  });
  $('execAmount')?.addEventListener('input', () => runBestExecution());

  // Live Deposit Bank Selector (auto-fills Hoş Geldin + Yenileme/Devam rates)
  $('advisorDepositBank')?.addEventListener('change', () => {
    applySelectedDepositBank(true);
  });
  ['advisorWelcomeRate', 'advisorFollowUpRate'].forEach((id) => {
    $(id)?.addEventListener('input', () => {
      const sel = $('advisorDepositBank');
      if (sel && sel.value !== 'custom') {
        sel.value = 'custom';
        if ($('advisorDepositBankNote')) {
          $('advisorDepositBankNote').textContent = 'Özel manuel faiz oranı kullanılıyor';
        }
      }
    });
  });

  // Ali Cahit YZ Senior Investment Advisor controls
  $('advisorSymbol')?.addEventListener('change', (e) => {
    state.advisorSymbol = e.target.value;
    runAliCahitAnalysis();
  });

  const syncAdvisorIntentFields = () => {
    const showDeposit = state.advisorIntent === 'compare';
    if ($('advisorBankRow')) $('advisorBankRow').style.display = showDeposit ? '' : 'none';
    if ($('advisorCompareFields')) $('advisorCompareFields').style.display = showDeposit ? '' : 'none';
  };
  syncAdvisorIntentFields();

  $('advisorIntentGroup')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-intent]');
    if (!btn) return;
    state.advisorIntent = btn.dataset.intent;
    setActiveChip($('advisorIntentGroup'), btn);
    syncAdvisorIntentFields();
    runAliCahitAnalysis();
  });

  $('advisorForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    runAliCahitAnalysis();
  });

  $('advisorQuickPrompts')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-prompt]');
    if (!btn) return;
    const qInput = $('advisorQuestion');
    if (qInput) qInput.value = btn.dataset.prompt || '';
    if (btn.dataset.promptIntent) {
      state.advisorIntent = btn.dataset.promptIntent;
      const chip = $('advisorIntentGroup')?.querySelector(`[data-intent="${state.advisorIntent}"]`);
      if (chip) setActiveChip($('advisorIntentGroup'), chip);
      syncAdvisorIntentFields();
    }
    runAliCahitAnalysis();
  });

  // Converter bidirectional inputs
  $('convFromAmount').addEventListener('input', () => {
    state.conv.lastEdited = 'from';
    recalculateConverter(true);
  });
  $('convToAmount').addEventListener('input', () => {
    state.conv.lastEdited = 'to';
    recalculateConverter(true);
  });
  $('convFromAsset').addEventListener('change', () => recalculateConverter(true));
  $('convToAsset').addEventListener('change', () => recalculateConverter(true));
  $('convBsmvToggle').addEventListener('change', () => recalculateConverter(true));

  $('convRateModeGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-rate-mode]');
    if (!btn) return;
    state.conv.rateMode = btn.dataset.rateMode;
    setActiveChip($('convRateModeGroup'), btn);
    recalculateConverter(true);
  });

  $('convSwapBtn').addEventListener('click', () => {
    const fromVal = $('convFromAsset').value;
    const toVal = $('convToAsset').value;
    $('convFromAsset').value = toVal;
    $('convToAsset').value = fromVal;
    state.conv.lastEdited = 'from';
    recalculateConverter(true);
  });

  $('convPresets').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-preset]');
    if (!btn) return;
    state.conv.lastEdited = 'from';
    $('convFromAmount').value = btn.dataset.preset;
    recalculateConverter(true);
  });

  // Portfolio form + Searchable Asset Combobox & Custom Asset Addition
  const pfSearchInput = $('pfAssetSearch');
  const pfSuggestDd = $('pfAssetSuggest');
  if (pfSearchInput) {
    pfSearchInput.addEventListener('input', (e) => {
      renderPortfolioAssetSuggest(e.target.value);
    });
    pfSearchInput.addEventListener('focus', (e) => {
      if (String(e.target.value || '').trim()) {
        renderPortfolioAssetSuggest(e.target.value);
      }
    });
    pfSearchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        pfSuggestDd?.classList.add('hidden');
      } else if (e.key === 'Enter') {
        const firstPick = pfSuggestDd?.querySelector('[data-pf-pick]');
        const firstCustom = pfSuggestDd?.querySelector('[data-pf-custom-code]');
        if (firstPick || firstCustom) {
          e.preventDefault();
          (firstPick || firstCustom).click();
        }
      }
    });
  }
  $('pfQuickTypes')?.addEventListener('click', (e) => {
    const fixed = e.target.closest('[data-pf-quick]');
    if (fixed) {
      $('pfPopularChips')?.classList.add('hidden');
      pickPortfolioAsset(fixed.dataset.pfQuick);
      openPfAddCard();
      $('pfQty')?.focus();
      return;
    }
    const srch = e.target.closest('[data-pf-quick-search]');
    if (srch) {
      const mode = srch.dataset.pfQuickSearch;
      const popBox = $('pfPopularChips');
      if (popBox) {
        const list =
          mode === 'bist'
            ? [
                { code: 'THYAO', label: 'THYAO' },
                { code: 'ASELS', label: 'ASELS' },
                { code: 'TUPRS', label: 'TUPRS' },
                { code: 'GARAN', label: 'GARAN' },
                { code: 'KCHOL', label: 'KCHOL' },
                { code: 'AKBNK', label: 'AKBNK' }
              ]
            : [
                { code: 'YFBL1', label: 'YFBL1 (Yapı Kredi PPF)' },
                { code: 'YLB', label: 'YLB (TEFAS)' },
                { code: 'TI1', label: 'TI1 (İş Portföy)' },
                { code: 'PPN', label: 'PPN' },
                { code: 'TCD', label: 'TCD' },
                { code: 'IIH', label: 'IIH' }
              ];
        popBox.innerHTML =
          `<span class="inst-code" style="width:100%">Hızlı seç veya aşağıya kod yaz:</span>` +
          list
            .map(
              (x) =>
                `<button type="button" class="mini-btn" data-pf-pop="${escapeHtml(x.code)}">${escapeHtml(x.label)}</button>`
            )
            .join('');
        popBox.classList.remove('hidden');
      }
      if (pfSearchInput) {
        pfSearchInput.value = '';
        pfSearchInput.placeholder =
          mode === 'bist' ? 'Hisse kodu yaz (Örn: THYAO, ASELS)' : 'Fon kodu yaz (Örn: YFBL1, YLB, TCD)';
        pfSearchInput.focus();
      }
    }
  });
  $('pfPopularChips')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pf-pop]');
    if (!btn) return;
    pickPortfolioAsset(btn.dataset.pfPop);
    $('pfQty')?.focus();
  });
  $('pfAssetSearchClear')?.addEventListener('click', () => {
    if (pfSearchInput) pfSearchInput.value = '';
    pfSuggestDd?.classList.add('hidden');
    $('pfAssetSearchClear')?.classList.add('hidden');
    pfSearchInput?.focus();
  });
  pfSuggestDd?.addEventListener('click', (e) => {
    const pickBtn = e.target.closest('[data-pf-pick]');
    if (pickBtn) {
      pickPortfolioAsset(pickBtn.dataset.pfPick);
      $('pfQty')?.focus();
      return;
    }
    const customBtn = e.target.closest('[data-pf-custom-code]');
    if (customBtn) {
      const code = customBtn.dataset.pfCustomCode;
      const cat = customBtn.dataset.pfCustomCat || 'fund';
      selectOrAddCustomPortfolioAsset(code, cat);
    }
  });
  document.addEventListener('click', (e) => {
    if (pfSuggestDd && !pfSuggestDd.classList.contains('hidden')) {
      if (!e.target.closest('.pf-asset-search-wrap')) {
        pfSuggestDd.classList.add('hidden');
      }
    }
  });

  $('pfHoldingsTbody')?.addEventListener('click', (e) => {
    const addMoreBtn = e.target.closest('[data-pf-add-more]');
    if (addMoreBtn) {
      prefillAddMoreForAsset(addMoreBtn.dataset.pfAddMore);
      return;
    }
    const sellAssetBtn = e.target.closest('[data-pf-sell-asset]');
    if (sellAssetBtn) {
      prefillSellForAsset(sellAssetBtn.dataset.pfSellAsset);
      return;
    }
    const editAssetBtn = e.target.closest('[data-pf-edit-asset]');
    if (editAssetBtn) {
      const code = editAssetBtn.dataset.pfEditAsset;
      const matching = [...state.portfolioTx]
        .filter((t) => t.asset === code)
        .sort((a, b) => new Date(b.date) - new Date(a.date));
      if (matching.length > 1) {
        state.pfExpandedAsset = state.pfExpandedAsset === code ? null : code;
        renderPortfolio();
      } else if (matching.length === 1) {
        startEditPortfolioTx(matching[0].id);
      }
      return;
    }
    const btn = e.target.closest('[data-edit-custom-price]');
    if (!btn) return;
    const code = normalizeCustomCode(btn.dataset.editCustomPrice);
    if (!code) return;
    const allMap = getAllPortfolioQuotesMap();
    const curPrice = allMap[code]?.sell || 0;
    const raw = window.prompt(
      `${code} güncel birim fiyatını (₺) girin:`,
      curPrice > 0 ? String(curPrice) : ''
    );
    if (raw === null) return;
    const parsed = parsePortfolioNumber(raw, { integerLikely: false });
    if (!Number.isFinite(parsed) || parsed <= 0) {
      showToast('Lütfen geçerli bir pozitif birim fiyat girin.', 'down');
      return;
    }
    upsertCustomPortfolioAsset(code, { livePrice: parsed });
    renderPortfolio();
    showToast(`${code} güncel fiyatı ${formatTRY(parsed, 4)} olarak güncellendi.`, 'up');
  });

  $('pfCancelEditBtn')?.addEventListener('click', cancelEditPortfolioTx);
  $('pfCancelEditTopBtn')?.addEventListener('click', cancelEditPortfolioTx);
  $('pfQty')?.addEventListener('input', updatePortfolioTxPreview);
  $('pfUnitPrice')?.addEventListener('input', updatePortfolioTxPreview);
  $('pfTxBsmv')?.addEventListener('change', updatePortfolioTxPreview);

  $('pfAsset').addEventListener('change', () => {
    const code = $('pfAsset').value;
    const allMap = getAllPortfolioQuotesMap();
    if (pfSearchInput) {
      pfSearchInput.value = allMap[code]?.name || code;
      $('pfAssetSearchClear')?.classList.toggle('hidden', !pfSearchInput.value);
    }
    const todayIso = new Date().toISOString().slice(0, 10);
    if ($('pfDate')?.value && $('pfDate').value < todayIso) {
      fetchPortfolioPriceOnDate();
    } else {
      syncPortfolioDefaultPrice();
    }
  });
  $('pfSideToggle')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pf-side]');
    if (!btn) return;
    const nextSide = btn.dataset.pfSide;
    if ($('pfSide')) $('pfSide').value = nextSide;
    syncPortfolioDefaultPrice();
    syncPortfolioFormModeUi();
    updatePortfolioTxPreview();
  });

  $('pfInputModeGroup')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pf-inmode]');
    if (!btn) return;
    state.pfInputMode = btn.dataset.pfInmode;
    syncPortfolioFormModeUi();
    updatePortfolioTxPreview();
    $('pfQty')?.focus();
  });

  $('pfSellAllBtn')?.addEventListener('click', () => {
    const asset = $('pfAsset')?.value || state.pfSelectedAsset || '';
    const h = getCurrentHoldingForAsset(asset);
    if (!h || h.qty <= 0) return;
    if (state.pfInputMode === 'try') {
      const up = parsePortfolioNumber($('pfUnitPrice')?.value, { integerLikely: false }) || h.livePrice;
      if ($('pfQty')) $('pfQty').value = String(Math.round(h.qty * up));
    } else {
      if ($('pfQty')) $('pfQty').value = String(h.qty);
    }
    updatePortfolioTxPreview();
  });

  $('pfSide')?.addEventListener('change', () => {
    syncPortfolioDefaultPrice();
    syncPortfolioFormModeUi();
  });
  $('pfDate')?.addEventListener('change', fetchPortfolioPriceOnDate);
  $('pfFetchDatePriceBtn')?.addEventListener('click', fetchPortfolioPriceOnDate);
  $('pfRunAiXrayBtn')?.addEventListener('click', runPortfolioAiXray);
  $('bistSortSelect')?.addEventListener('change', (e) => {
    state.bistSort = e.target.value;
    renderBistView();
  });
  const openGaugeInAliCahit = () => {
    const sym = state.radarAsset || 'GRAM24';
    state.advisorSymbol = sym;
    state.advisorIntent = 'overview';
    if ($('advisorSymbol')) $('advisorSymbol').value = sym;
    const chip = $('advisorIntentGroup')?.querySelector('[data-intent="overview"]');
    if (chip) setActiveChip($('advisorIntentGroup'), chip);
    switchView('advisor');
    runAliCahitAnalysis();
  };
  $('karmaGaugeCol')?.addEventListener('click', openGaugeInAliCahit);
  $('karmaGaugeCol')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openGaugeInAliCahit();
    }
  });

  $('portfolioTxForm').addEventListener('submit', (e) => {
    e.preventDefault();
    let asset = $('pfAsset')?.value || state.pfSelectedAsset || '';
    const side = $('pfSide')?.value || 'buy';
    const date = $('pfDate')?.value || new Date().toISOString().slice(0, 10);
    const includeBsmv = Boolean($('pfTxBsmv')?.checked);

    // Resolve custom typed code or alias BEFORE parsing qty so integerLikely reflects the right asset class
    const typedRaw = String($('pfAssetSearch')?.value || '').trim();
    const aliasResolved = resolveAssetAlias(typedRaw);
    const typedCode = aliasResolved || normalizeCustomCode(typedRaw);
    const allMap = getAllPortfolioQuotesMap();
    const currentSelectedName = allMap[asset]?.name || asset;
    let pendingCustomCode = null;
    if (
      typedRaw &&
      typedRaw !== currentSelectedName &&
      typedCode.length >= 2 &&
      !typedRaw.includes('—') &&
      typedCode !== asset
    ) {
      if (allMap[typedCode]) {
        asset = setPortfolioSelectedAsset(typedCode);
      } else {
        pendingCustomCode = typedCode;
      }
    }

    if (!asset && !pendingCustomCode) {
      showToast('Lütfen eklemek istediğin varlığı seç (ör. Gram Altın, Euro, YFBL1).', 'down');
      $('pfAssetSearch')?.focus();
      return;
    }

    const isTryMode = state.pfInputMode === 'try';
    const integerLikely = isTryMode ? true : pendingCustomCode ? true : isIntegerQtyAsset(asset);
    const rawQtyInput = parsePortfolioNumber($('pfQty').value, { integerLikely });
    const unitPrice = parsePortfolioNumber($('pfUnitPrice').value, { integerLikely: false });

    if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
      showToast(`Lütfen geçerli bir ${side === 'sell' ? 'satış' : 'alış'} fiyatı (₺) yaz.`, 'down');
      $('pfUnitPrice')?.focus();
      return;
    }
    if (!Number.isFinite(rawQtyInput) || rawQtyInput <= 0) {
      showToast(
        isTryMode
          ? 'Lütfen geçerli bir TL tutarı yaz (ör. 5.000).'
          : 'Lütfen geçerli bir adet / miktar yaz (ör. 112.934 veya 100).',
        'down'
      );
      $('pfQty')?.focus();
      return;
    }
    const cat = allMap[asset]?.category || 'fund';
    const qty = isTryMode
      ? Number((rawQtyInput / unitPrice).toFixed(cat === 'bist' ? 2 : 4))
      : rawQtyInput;

    // Prevent overselling when adding a new sell transaction
    if (side === 'sell' && !state.pfEditingTxId) {
      const held = getCurrentHoldingForAsset(asset);
      if (!held || held.qty <= 1e-9) {
        showToast(`Portföyünde henüz ${getAssetLabel(asset)} yok — önce alış eklemelisin.`, 'down');
        return;
      }
      if (qty > held.qty * 1.002) {
        const heldStr = formatNumber(held.qty, held.qty % 1 === 0 ? 0 : 3);
        showToast(`Elinde ${heldStr} ${held.unit} var, bundan fazla satış giremezsin.`, 'down');
        $('pfQty')?.focus();
        return;
      }
    }

    if (pendingCustomCode) {
      const added = upsertCustomPortfolioAsset(pendingCustomCode, { category: 'fund', livePrice: unitPrice });
      if (added) {
        asset = added;
        $('pfAsset').value = asset;
      }
    }

    // Ensure custom asset has a baseline livePrice if still 0
    const customRec = state.customAssets.find((c) => normalizeCustomCode(c.code) === asset);
    if (customRec && !(Number(customRec.livePrice) > 0)) {
      upsertCustomPortfolioAsset(asset, { livePrice: unitPrice });
    }

    const editingId = state.pfEditingTxId;
    if (editingId) {
      const idx = state.portfolioTx.findIndex((t) => t.id === editingId);
      if (idx >= 0) {
        state.portfolioTx[idx] = {
          ...state.portfolioTx[idx],
          asset,
          side,
          qty,
          unitPrice,
          date,
          includeBsmv
        };
        saveJson(STORAGE_KEYS.portfolio, state.portfolioTx);
        cancelEditPortfolioTx();
        pfSuggestDd?.classList.add('hidden');
        renderPortfolio();
        showToast(`${getAssetLabel(asset)} işlemi güncellendi.`, 'up');
        return;
      }
      cancelEditPortfolioTx();
    }

    state.portfolioTx.push({
      id: `tx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      asset,
      side,
      qty,
      unitPrice,
      date,
      includeBsmv
    });
    saveJson(STORAGE_KEYS.portfolio, state.portfolioTx);
    $('pfQty').value = '';
    pfSuggestDd?.classList.add('hidden');
    updatePortfolioTxPreview();
    renderPortfolio();
    if (side === 'sell') {
      if ($('pfSide')) $('pfSide').value = 'buy';
      state.pfInputMode = 'qty';
      syncPortfolioFormModeUi();
      showToast(`${getAssetLabel(asset)} satışı kaydedildi — kalan bakiyen güncellendi.`, 'up');
    } else {
      showToast(`${getAssetLabel(asset)} alış işlemi portföye eklendi.`, 'up');
    }
  });

  $('pfValuationModeGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-val-mode]');
    if (!btn) return;
    state.pfValuationMode = btn.dataset.valMode;
    setActiveChip($('pfValuationModeGroup'), btn);
    renderPortfolio();
  });

  $('loadSamplePortfolioBtn').addEventListener('click', () => loadSamplePortfolio());
  $('pfSampleTierGroup')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sample-tier]');
    if (!btn) return;
    const tier = Number(btn.dataset.sampleTier);
    if (Number.isFinite(tier) && tier > 0) {
      loadSamplePortfolio(tier);
    }
  });
  $('pfPrivacyMaskBtn')?.addEventListener('click', () => togglePrivacyMask());
  $('privacyMaskBtn')?.addEventListener('click', () => togglePrivacyMask());
  $('exportPortfolioCsvBtn').addEventListener('click', exportPortfolioCsv);
  $('clearPortfolioBtn').addEventListener('click', () => {
    if (state.portfolioTx.length === 0) return;
    state.portfolioTx = [];
    saveJson(STORAGE_KEYS.portfolio, []);
    renderPortfolio();
    renderPulseCommandCard();
    showToast('Tüm portföy işlemleri temizlendi.');
  });

  // Universal Investment Amount, UI Density, Instrument Comparison & Bank Amount Bar
  $('heroCapitalInput')?.addEventListener('input', (e) => {
    const val = Number(e.target.value);
    if (Number.isFinite(val) && val >= 100) {
      setCapitalTier(val, { skipHeroInput: true });
    }
  });

  $('capitalTierGroup')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-capital-tier]');
    if (!btn) return;
    setCapitalTier(Number(btn.dataset.capitalTier));
  });

  $('uiDensityGroup')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ui-density]');
    if (!btn) return;
    applyUiDensity(btn.dataset.uiDensity);
  });

  $('plannerAmount')?.addEventListener('input', (e) => {
    const val = Number(e.target.value);
    if (Number.isFinite(val) && val >= 100) {
      setCapitalTier(val, { skipPlannerInput: true });
    }
  });

  $('plannerRiskGroup')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-planner-risk]');
    if (!btn) return;
    state.plannerRisk = btn.dataset.plannerRisk;
    setActiveChip($('plannerRiskGroup'), btn);
    renderCapitalPlanner();
  });

  $('plannerHorizonGroup')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-planner-horizon]');
    if (!btn) return;
    state.plannerHorizon = Number(btn.dataset.plannerHorizon) || 90;
    setActiveChip($('plannerHorizonGroup'), btn);
    renderCapitalPlanner();
  });

  $('plannerToAdvisorBtn')?.addEventListener('click', () => {
    if ($('advisorAmount')) $('advisorAmount').value = String(Math.round(state.capitalTierTry));
    switchView('advisor');
  });

  $('bankTierGroup')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-bank-tier]');
    if (!btn) return;
    setCapitalTier(Number(btn.dataset.bankTier));
  });

  $('bankAmountInput')?.addEventListener('input', (e) => {
    const val = Number(e.target.value);
    if (Number.isFinite(val) && val >= 100) {
      setCapitalTier(val, { skipBankInput: true });
    }
  });

  // M1: Plain-Turkish Finance Glossary (? triggers + modal close)
  document.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-jargon]');
    if (!chip) return;
    e.preventDefault();
    e.stopPropagation();
    openJargonModal(chip.dataset.jargon);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('jargonBackdrop')?.classList.contains('open')) {
      closeJargonModal();
      return;
    }
    if ((e.key === 'Enter' || e.key === ' ') && e.target?.matches?.('[data-jargon]')) {
      e.preventDefault();
      openJargonModal(e.target.dataset.jargon);
    }
  });
  $('jargonCloseBtn')?.addEventListener('click', closeJargonModal);
  $('jargonBackdrop')?.addEventListener('click', (e) => {
    if (e.target === $('jargonBackdrop')) closeJargonModal();
  });

  // Banks controls
  $('bankAssetGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-bank-asset]');
    if (!btn) return;
    state.bankAsset = btn.dataset.bankAsset;
    setActiveChip($('bankAssetGroup'), btn);
    renderBanksView();
    refreshBankSpreads();
  });
  $('bankBsmvToggle').addEventListener('change', (e) => {
    state.bankIncludeBsmv = e.target.checked;
    renderBanksView();
  });
  $('bankSortSelect').addEventListener('change', (e) => {
    state.bankSort = e.target.value;
    renderBanksView();
  });

  // BIST controls + instant floating autocomplete search
  $('bistSearchInput').addEventListener('input', (e) => {
    state.bistSearch = e.target.value;
    renderBistSearchDropdown();
    renderBistView();
  });
  $('bistSearchInput').addEventListener('focus', () => {
    if (state.bistSearch.trim()) renderBistSearchDropdown();
  });
  $('bistSearchClearBtn')?.addEventListener('click', () => {
    state.bistSearch = '';
    if ($('bistSearchInput')) $('bistSearchInput').value = '';
    renderBistSearchDropdown();
    renderBistView();
    $('bistSearchInput')?.focus();
  });
  $('bistSearchDropdown')?.addEventListener('click', (e) => {
    const item = e.target.closest('[data-dd-bist]');
    if (!item) return;
    const sym = item.dataset.ddBist;
    state.bistSelectedSymbol = sym;
    $('bistSearchDropdown')?.classList.add('hidden');
    renderBistView();
    loadBistChart();
    openBistDetailDrawer(sym);
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.bist-search-wrap')) {
      $('bistSearchDropdown')?.classList.add('hidden');
    }
  });
  $('refreshBistBtn').addEventListener('click', async () => {
    try {
      const res = await fetch('/api/bist?refresh=1', { cache: 'no-store' });
      if (res.ok) {
        state.bist = await res.json();
        rebuildBistMap();
        renderBistView();
        loadBistChart();
        showToast('BIST verileri güncellendi.', 'up');
      }
    } catch {
      showToast('BIST yenilenemedi.', 'down');
    }
  });
  $('bistRangeGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-bist-range]');
    if (!btn) return;
    state.bistRange = btn.dataset.bistRange;
    setActiveChip($('bistRangeGroup'), btn);
    loadBistChart();
  });

  // Alerts controls
  $('alertSymbol').addEventListener('change', prefillAlertPrice);
  $('alertForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const symbol = $('alertSymbol').value;
    const condition = $('alertCondition').value;
    const targetPrice = Number.parseFloat($('alertPrice').value);
    const note = $('alertNote').value.trim();

    if (!Number.isFinite(targetPrice) || targetPrice <= 0) {
      showToast('Geçerli bir hedef fiyat girin.', 'down');
      return;
    }

    state.alerts.unshift({
      id: `al_${Date.now()}`,
      symbol,
      condition,
      targetPrice,
      note,
      active: true,
      createdAt: Date.now(),
      triggeredAt: null
    });
    saveJson(STORAGE_KEYS.alerts, state.alerts);
    $('alertNote').value = '';
    evaluateAlerts();
    renderAlertsTable();
    showToast(`${getSymbolDisplayName(symbol)} için fiyat alarmı kuruldu.`, 'up');
  });

  $('enableNotifBtn').addEventListener('click', async () => {
    if (!('Notification' in window)) {
      showToast('Bu tarayıcı masaüstü bildirimlerini desteklemiyor.', 'down');
      return;
    }
    const perm = await Notification.requestPermission();
    showToast(
      perm === 'granted' ? 'Tarayıcı bildirimleri etkinleştirildi.' : 'Bildirim izni verilmedi.',
      perm === 'granted' ? 'up' : 'down'
    );
  });

  // VIP Demo controls
  $('toggleVipDemoBtn')?.addEventListener('click', () => {
    state.vipDemo = !state.vipDemo;
    saveJson(STORAGE_KEYS.vip, state.vipDemo);
    renderVipView();
    showToast(
      state.vipDemo ? 'VIP Demo Modu etkinleştirildi! Tüm pro araçlar açıldı.' : 'VIP Demo Modu kapatıldı.',
      state.vipDemo ? 'up' : 'gold'
    );
  });
  ['dcaAsset', 'dcaMonthly', 'dcaMonths'].forEach((id) => {
    $(id)?.addEventListener('input', renderDcaSimulator);
    $(id)?.addEventListener('change', renderDcaSimulator);
  });

  // Network online/offline listeners
  window.addEventListener('online', () => {
    updateConnectionBadge();
    updateOfflineBanner();
    state.wsReconnectDelay = 1200;
    connectWebSocket();
    fetchInitialSnapshot({ force: true });
  });

  window.addEventListener('offline', () => {
    updateConnectionBadge();
    updateOfflineBanner();
  });

  // Foreground/background lifecycle (pause hidden DOM & SW polling; catch up on visible)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (pendingRenderWhileHidden) {
        scheduleUiFlush();
      }
      const wsReady = state.ws && state.ws.readyState === WebSocket.OPEN;
      const isStale = state.lastDataTs === 0 || Date.now() - state.lastDataTs > 30000;
      if (!wsReady && navigator.onLine !== false) {
        state.wsReconnectDelay = 1200;
        connectWebSocket();
      }
      if (isStale && navigator.onLine !== false) {
        fetchInitialSnapshot({ force: true });
      }
      if (swRegistration) {
        swRegistration.update().catch(() => {});
      }
      updateConnectionBadge();
      updateOfflineBanner();
    }
  });

  // Periodic stale-data indicator check (lightweight, skipped when hidden)
  setInterval(() => {
    if (!document.hidden) updateOfflineBanner();
  }, 15000);

  // PWA Install Prompt & Bottom Home-Screen Shortcut Bar (Apple iOS & Android)
  const detectInstallPlatform = () => {
    const ua = navigator.userAgent || '';
    const isIos =
      (/iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) &&
      !window.MSStream;
    const isAndroid = /Android/i.test(ua);
    const isSafari = isIos && /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua);
    const isStandalone =
      window.navigator.standalone === true ||
      window.matchMedia('(display-mode: standalone)').matches;
    return { isIos, isAndroid, isSafari, isStandalone };
  };

  const updateShortcutFooterUi = () => {
    const card = $('footerShortcutCard');
    const sub = $('footerShortcutSub');
    if (!card) return;
    const { isIos, isAndroid, isStandalone } = detectInstallPlatform();
    if (isStandalone) {
      card.classList.add('hidden');
      return;
    }
    card.classList.remove('hidden');
    if (sub) {
      sub.textContent = isIos
        ? 'iPhone / iPad ana ekranına uygulama gibi ekle'
        : isAndroid
          ? 'Android ana ekranına tek dokunuşla ekle'
          : 'Masaüstüne veya telefona kısayol ekle';
    }
  };

  const openInstallGuideModal = () => {
    const dlg = $('installGuideDialog');
    const titleEl = $('installGuideTitle');
    const introEl = $('installGuideIntro');
    const stepsEl = $('installGuideSteps');
    if (!dlg || !stepsEl) return;
    const { isIos, isAndroid, isSafari } = detectInstallPlatform();
    if (isIos) {
      if (titleEl) titleEl.textContent = 'iPhone / iPad Ana Ekrana Ekle';
      if (introEl) {
        introEl.textContent = isSafari
          ? 'Apple güvenlik kuralı gereği Safari üzerinden 3 dokunuşla ana ekranına eklenir:'
          : 'iPhone/iPad’de ana ekrana eklemek için önce bu sayfayı Safari ile aç, sonra şu 3 adımı izle:';
      }
      stepsEl.innerHTML = [
        'Alt çubuktaki <strong>Paylaş (↑)</strong> simgesine dokun.',
        'Listeyi hafifçe yukarı kaydırıp <strong>Ana Ekrana Ekle (+)</strong> seçeneğine dokun.',
        'Sağ üstten <strong>Ekle</strong> de — <strong>CEVAHİR</strong> ikonu ana ekranına gelir.'
      ]
        .map((t) => `<li>${t}</li>`)
        .join('');
    } else if (isAndroid) {
      if (titleEl) titleEl.textContent = 'Android Ana Ekrana Ekle';
      if (introEl) introEl.textContent = 'Tarayıcında doğrudan yükleme penceresi açılmazsa şu adımlarla ekleyebilirsin:';
      stepsEl.innerHTML = [
        'Sağ üstteki <strong>⋮ (Menü)</strong> simgesine dokun.',
        '<strong>Ana ekrana ekle</strong> veya <strong>Uygulamayı yükle</strong> seçeneğine dokun.',
        '<strong>Yükle / Ekle</strong> de — <strong>CEVAHİR</strong> ikonu ana ekranına gelir.'
      ]
        .map((t) => `<li>${t}</li>`)
        .join('');
    } else {
      if (titleEl) titleEl.textContent = 'Masaüstüne Kısayol Ekle';
      if (introEl) introEl.textContent = 'Bilgisayarda uygulama gibi kullanmak için:';
      stepsEl.innerHTML = [
        'Adres çubuğunun sağındaki <strong>Yükle</strong> simgesine (veya <strong>⋮ → Yayınla, kaydet ve paylaş → Sayfayı uygulama olarak yükle</strong>) tıkla.',
        '<strong>Yükle</strong> de — <strong>Cevahir Piyasa</strong> masaüstüne eklenir.'
      ]
        .map((t) => `<li>${t}</li>`)
        .join('');
    }
    if (typeof dlg.showModal === 'function' && !dlg.open) dlg.showModal();
  };

  const triggerShortcutInstall = async () => {
    if (state.deferredPrompt) {
      state.deferredPrompt.prompt();
      const choice = await state.deferredPrompt.userChoice;
      state.deferredPrompt = null;
      if ($('installPwaBtn')) $('installPwaBtn').style.display = 'none';
      if (choice?.outcome === 'accepted') {
        $('footerShortcutCard')?.classList.add('hidden');
        showToast('Cevahir Piyasa ana ekrana eklendi!', 'up');
      }
      return;
    }
    openInstallGuideModal();
  };

  updateShortcutFooterUi();

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredPrompt = e;
    if ($('installPwaBtn')) $('installPwaBtn').style.display = 'inline-flex';
    updateShortcutFooterUi();
  });

  window.addEventListener('appinstalled', () => {
    state.deferredPrompt = null;
    if ($('installPwaBtn')) $('installPwaBtn').style.display = 'none';
    $('footerShortcutCard')?.classList.add('hidden');
    showToast('Uygulama ana ekrana eklendi!', 'up');
  });

  $('installPwaBtn')?.addEventListener('click', triggerShortcutInstall);
  $('footerInstallShortcutBtn')?.addEventListener('click', triggerShortcutInstall);
  $('installGuideCloseBtn')?.addEventListener('click', () => $('installGuideDialog')?.close());
  $('installGuideOkBtn')?.addEventListener('click', () => $('installGuideDialog')?.close());
}

function registerAutoUpdatingServiceWorker() {
  if (!('serviceWorker' in navigator)) return;

  const hadController = Boolean(navigator.serviceWorker.controller);
  let refreshing = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || refreshing) return;
    refreshing = true;
    const banner = $('updateBanner');
    if (banner) banner.classList.add('visible');
    setTimeout(() => window.location.reload(), 900);
  });

  $('reloadNowBtn')?.addEventListener('click', () => window.location.reload());

  window.addEventListener('load', async () => {
    try {
      const reg = await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
      swRegistration = reg;

      const activateWaiting = (worker) => {
        if (worker) {
          worker.postMessage({ type: 'SKIP_WAITING' });
        }
      };

      if (reg.waiting) activateWaiting(reg.waiting);

      reg.addEventListener('updatefound', () => {
        const nextWorker = reg.installing;
        if (!nextWorker) return;
        nextWorker.addEventListener('statechange', () => {
          if (nextWorker.state === 'installed' && navigator.serviceWorker.controller) {
            $('updateBanner')?.classList.add('visible');
            activateWaiting(nextWorker);
          }
        });
      });

      // Poll for deploys on Render ONLY while visible (saves background battery)
      setInterval(() => {
        if (!document.hidden) reg.update().catch(() => {});
      }, 60000);
    } catch (err) {
      console.warn('[PWA] Service Worker registration failed:', err);
    }
  });
}

// =========================================================================
// Boot
// =========================================================================
// =========================================================================
// Karma A: Live Opportunity Radar (Fırsat Radarı) & 3D Gauge (Surgical DOM)
// =========================================================================
function ensureHomeTechAnalysis(asset) {
  if (!asset) return;
  if (!state.homeTechCache) state.homeTechCache = {};
  const entry = state.homeTechCache[asset];
  const now = Date.now();
  if (entry && (entry.loading || (entry.tech && now - entry.ts < 5 * 60 * 1000))) return;
  state.homeTechCache[asset] = { loading: true, tech: entry?.tech || null, ts: entry?.ts || 0 };
  fetch(`/api/advisor/analyze?symbol=${encodeURIComponent(asset)}`, { cache: 'no-store' })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => {
      if (data?.technical?.gauge) {
        state.homeTechCache[asset] = { loading: false, tech: data.technical, ts: Date.now() };
        if ((state.radarAsset || 'GRAM24') === asset) {
          renderOpportunityRadar();
        }
      } else {
        state.homeTechCache[asset] = { loading: false, tech: entry?.tech || null, ts: Date.now() };
      }
    })
    .catch(() => {
      state.homeTechCache[asset] = { loading: false, tech: entry?.tech || null, ts: Date.now() };
    });
}

const NASA_SPARK_IDS = ['GRAM24', 'USDTRY', 'EURTRY', 'ONS'];
const NASA_HEAT_IDS = ['GRAM24', 'HAS', 'CEYREK', 'YARIM', 'TAM', 'ONS', 'USDTRY', 'EURTRY'];

function buildSparklineSvg(points, color) {
  if (!points.length) return '';
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = Math.max(1e-6, max - min);
  const w = 120;
  const h = 44;
  const pad = 6;
  const coords = points.map((v, i) => {
    const x = points.length === 1 ? w / 2 : (i / (points.length - 1)) * (w - 6) + 3;
    const y = h - pad - ((v - min) / span) * (h - pad * 2);
    return [Number(x.toFixed(1)), Number(y.toFixed(1))];
  });
  let lineD = `M${coords[0][0]},${coords[0][1]}`;
  for (let i = 1; i < coords.length; i++) {
    const [x0, y0] = coords[i - 1];
    const [x1, y1] = coords[i];
    const cx = Number(((x0 + x1) / 2).toFixed(1));
    const cy = Number(((y0 + y1) / 2).toFixed(1));
    lineD += i === coords.length - 1 ? ` Q${x0},${y0} ${x1},${y1}` : ` Q${x0},${y0} ${cx},${cy}`;
  }
  const [fx] = coords[0];
  const [lx] = coords[coords.length - 1];
  const areaD = `${lineD} L${lx},${h} L${fx},${h} Z`;
  return `<path d="${areaD}" fill="${color}" fill-opacity="0.14" /><path d="${lineD}" fill="none" stroke="${color}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" style="filter:drop-shadow(0 0 5px ${color})" />`;
}

function renderNasaTelemetry() {
  if (!state.nasaTickTrail) state.nasaTickTrail = {};
  const activeRadar = state.radarAsset || 'GRAM24';

  for (const id of NASA_SPARK_IDS) {
    const q = state.quotesMap[id];
    if (!q) continue;
    const priceEl = $(`nasaPrice${id}`);
    const chgEl = $(`nasaChg${id}`);
    const sparkEl = $(`nasaSpark${id}`);
    const rangeEl = $(`nasaRange${id}`);
    const tile = document.querySelector(`.nasa-tile[data-nasa-sym="${id}"]`);
    const chg = Number(q.changePct || 0);
    const toneColor = chg > 0.05 ? '#16c784' : chg < -0.05 ? '#ea3943' : '#d4af37';

    if (tile) tile.classList.toggle('active', id === activeRadar || id === state.selectedSymbol);
    if (priceEl) {
      priceEl.textContent =
        q.currency === 'USD' ? `$${formatNumber(q.sell, 1)}` : formatTRY(q.sell, id === 'GRAM24' ? 0 : 2);
    }
    if (chgEl) {
      chgEl.textContent = formatPct(chg);
      chgEl.className = `nasa-tile-chg mono ${chg >= 0 ? 'change-up' : 'change-down'}`;
    }

    const low = Number(q.low || q.sell * 0.995);
    const high = Number(q.high || q.sell * 1.005);
    const posPct = Math.max(4, Math.min(96, ((q.sell - low) / Math.max(1e-6, high - low)) * 100));
    if (rangeEl) {
      rangeEl.style.width = `${posPct.toFixed(1)}%`;
      rangeEl.style.background = toneColor;
    }

    if (!state.nasaTickTrail[id]) {
      const openEst = q.sell / (1 + chg / 100 || 1);
      const mid1 = (openEst + low) / 2;
      const mid2 = (low + high) / 2;
      const mid3 = (mid2 + q.sell) / 2;
      state.nasaTickTrail[id] = [openEst, mid1, low, mid2, high * 0.999, mid3, q.sell];
    } else {
      const trail = state.nasaTickTrail[id];
      if (Math.abs(trail[trail.length - 1] - q.sell) > 1e-6) {
        trail.push(q.sell);
        if (trail.length > 18) trail.shift();
      }
    }
    if (sparkEl) {
      sparkEl.innerHTML = buildSparklineSvg(state.nasaTickTrail[id], toneColor);
    }
  }

  const heatGrid = $('nasaHeatmapGrid');
  if (heatGrid) {
    const cellsHtml = NASA_HEAT_IDS.map((id) => {
      const q = state.quotesMap[id];
      if (!q) return '';
      const chg = Number(q.changePct || 0);
      const cls = chg >= 0.6 ? 'heat-up-strong' : chg > 0.05 ? 'heat-up' : chg <= -0.6 ? 'heat-down-strong' : chg < -0.05 ? 'heat-down' : 'heat-flat';
      const label =
        id === 'GRAM24' ? 'Gram' : id === 'USDTRY' ? 'USD' : id === 'EURTRY' ? 'EUR' : id === 'ONS' ? 'Ons' : q.shortName.split(' ')[0];
      const selCls = state.selectedSymbol === id ? ' is-selected' : '';
      return `<button type="button" class="nasa-heat-cell ${cls}${selCls}" data-nasa-sym="${id}" title="${escapeHtml(q.name)}">
        <span class="nasa-heat-name">${escapeHtml(label)}</span>
        <strong class="mono">${escapeHtml(formatPct(chg))}</strong>
      </button>`;
    }).join('');
    if (cellsHtml) heatGrid.innerHTML = cellsHtml;
  }
}

function renderOpportunityRadar() {
  renderNasaTelemetry();
  const asset = state.radarAsset || 'GRAM24';
  const quote = state.quotesMap[asset];
  const bankSnapshot = state.banksByAsset[asset];
  if (!quote) return;

  const dec = asset === 'GRAM24' ? 2 : 4;
  const streetSell = quote.sell;

  const banks = bankSnapshot?.banks || [];
  const prefBank =
    banks.find((b) => b.id === state.preferredBank) ||
    banks.find((b) => b.id === 'yapikredi') ||
    banks[0];
  const bestBank = bankSnapshot?.summary?.bestSellBank || banks[0];

  const prefSellWithBsmv = prefBank ? Number((prefBank.sell * (1 + BSMV_RATE)).toFixed(dec)) : streetSell * 1.015;
  const bestSellWithBsmv = bestBank ? Number((bestBank.sell * (1 + BSMV_RATE)).toFixed(dec)) : streetSell * 1.008;

  const streetWins = streetSell <= bestSellWithBsmv;
  const bestPrice = streetWins ? streetSell : bestSellWithBsmv;
  const sampleUnits = asset === 'GRAM24' ? 1 : 100;
  const unitLabel = asset === 'GRAM24' ? '1 gr' : asset === 'USDTRY' ? '100 $' : '100 €';
  const unitPerLabel = asset === 'GRAM24' ? 'Gram başına' : asset === 'USDTRY' ? '100 $ başına' : '100 € başına';
  const streetLabel = asset === 'GRAM24' ? 'Kapalıçarşı / Serbest Piyasa' : 'Serbest Piyasa / Dövizci';
  const bestSource = streetWins ? streetLabel : bestBank?.name || 'En İyi Banka';

  if ($('radarStreetVal')) $('radarStreetVal').textContent = formatTRY(streetSell, dec);
  if ($('radarStreetSub')) $('radarStreetSub').textContent = asset === 'GRAM24' ? 'Kapalıçarşı Spot' : 'Dövizci Spot';

  if ($('radarBestBankName')) $('radarBestBankName').textContent = bestBank?.name || 'En İyi Banka';
  if ($('radarBestBankVal')) $('radarBestBankVal').textContent = formatTRY(bestSellWithBsmv, dec);
  if ($('radarMyBankName')) $('radarMyBankName').textContent = prefBank?.name || 'Yapı Kredi';
  if ($('radarMyBankVal')) $('radarMyBankVal').textContent = formatTRY(prefSellWithBsmv, dec);

  const myBankWins = !streetWins && prefBank?.id === bestBank?.id;
  const focusPin = state.radarFocusPin || null;
  const pinMap = {
    street: {
      pin: $('radarPinStreet'),
      blip: $('radarBlipStreet'),
      price: streetSell,
      name: streetLabel,
      kicker: 'SEÇİLİ KANAL • SERBEST PİYASA'
    },
    bestBank: {
      pin: $('radarPinBestBank'),
      blip: $('radarBlipBestBank'),
      price: bestSellWithBsmv,
      name: `${bestBank?.name || 'En İyi Banka'} (BSMV Dahil)`,
      kicker: 'SEÇİLİ KANAL • EN İYİ BANKA'
    },
    myBank: {
      pin: $('radarPinMyBank'),
      blip: $('radarBlipMyBank'),
      price: prefSellWithBsmv,
      name: `${prefBank?.name || 'Yapı Kredi'} (Senin Bankan)`,
      kicker: 'SEÇİLİ KANAL • SENİN BANKAN'
    }
  };

  $('radarPinStreet')?.classList.toggle('winner', streetWins);
  $('radarPinBestBank')?.classList.toggle('winner', !streetWins);
  $('radarPinMyBank')?.classList.toggle('winner', myBankWins);
  $('radarBlipStreet')?.classList.toggle('is-winner', streetWins);
  $('radarBlipBestBank')?.classList.toggle('is-winner', !streetWins);
  $('radarBlipMyBank')?.classList.toggle('is-winner', myBankWins);

  for (const [k, item] of Object.entries(pinMap)) {
    const isF = focusPin === k;
    const isDim = Boolean(focusPin && !isF);
    item.pin?.classList.toggle('is-focused', isF);
    item.pin?.classList.toggle('is-dimmed', isDim);
    item.blip?.classList.toggle('is-focused', isF);
  }

  const focusedChan = focusPin ? pinMap[focusPin] : null;
  if ($('radarCenterLabel')) {
    $('radarCenterLabel').textContent = focusedChan ? focusedChan.kicker : 'EN UYGUN FİYAT';
  }
  if ($('radarBestPrice')) {
    $('radarBestPrice').textContent = formatTRY(focusedChan ? focusedChan.price : bestPrice, dec);
  }
  if ($('radarBestSource')) {
    $('radarBestSource').textContent = focusedChan ? focusedChan.name : bestSource;
  }

  const totalChannels = banks.length + 1;
  if ($('radarScanCount')) {
    $('radarScanCount').textContent = focusedChan
      ? 'Odak kilitlendi • tekrar dokun = serbest tarama'
      : banks.length > 0
        ? `${totalChannels} kanal canlı taranıyor`
        : 'Serbest piyasa taranıyor';
  }

  // Universal unit + percentage savings pill
  const savingsEl = $('radarSavingsPill');
  if (savingsEl) {
    if (focusedChan) {
      const extraUnit = Math.max(0, (focusedChan.price - bestPrice) * sampleUnits);
      const extraPct = bestPrice > 0 ? Math.max(0, ((focusedChan.price - bestPrice) / bestPrice) * 100) : 0;
      if (extraUnit < 0.05) {
        savingsEl.textContent = `★ En avantajlı kanal bu! (${unitLabel} bazında en dar makas)`;
      } else {
        savingsEl.textContent = `En uyguna göre ${unitLabel} başına +${formatTRY(extraUnit, 2)} (%${formatNumber(extraPct, 2)}) fark`;
      }
    } else {
      const compareSell = prefBank ? prefSellWithBsmv : bestSellWithBsmv;
      const unitDiff = Math.max(0, (compareSell - bestPrice) * sampleUnits);
      const pctDiff = bestPrice > 0 ? Math.max(0, ((compareSell - bestPrice) / bestPrice) * 100) : 0;
      if (unitDiff >= 0.5 && prefBank) {
        savingsEl.textContent = `${unitPerLabel} +${formatTRY(unitDiff, 2)} (%${formatNumber(pctDiff, 2)}) daha uygun`;
      } else {
        savingsEl.textContent = `En dar makas kilitlendi • ${bestSource}`;
      }
    }
  }

  // Build continuous scan queue across Serbest Piyasa + all live banks
  const scanQueue = [
    {
      label: asset === 'GRAM24' ? 'Kapalıçarşı Spot' : 'Serbest Piyasa',
      price: streetSell,
      dec,
      isWinner: streetWins,
      blipId: 'radarBlipStreet',
      pinId: 'radarPinStreet'
    },
    ...banks.map((b) => {
      const eff = Number((b.sell * (1 + BSMV_RATE)).toFixed(dec));
      const isBestB = bestBank && b.id === bestBank.id;
      const isPrefB = prefBank && b.id === prefBank.id;
      return {
        label: b.name,
        price: eff,
        dec,
        isWinner: !streetWins && isBestB,
        blipId: isPrefB && !isBestB ? 'radarBlipMyBank' : 'radarBlipBestBank',
        pinId: isPrefB && !isBestB ? 'radarPinMyBank' : 'radarPinBestBank'
      };
    })
  ];
  state.radarScanChannels = scanQueue;
  if (state.radarScanIdx >= scanQueue.length) state.radarScanIdx = 0;
  advanceRadarScanStep(false);

  // Ali Cahit 7-indicator technical gauge (cached 5 min per asset) with truthful momentum fallback
  ensureHomeTechAnalysis(asset);
  const tech = state.homeTechCache?.[asset]?.tech || null;
  const chg = Number(quote.changePct || 0);
  let gaugeScore = 0;
  let text = 'Yatay / Kararsız';
  let cls = 'karma-gauge-label';
  let subText = `${quote.shortName} • ${formatPct(chg)} (Detay →)`;
  let modeTag = 'ANLIK İVME';

  if (tech?.gauge) {
    gaugeScore = Math.max(-1, Math.min(1, Number(tech.gauge.score || 0) / 100));
    text = tech.gauge.summary || 'Yatay / Kararsız';
    cls =
      tech.gauge.tone === 'up'
        ? 'karma-gauge-label change-up'
        : tech.gauge.tone === 'down'
          ? 'karma-gauge-label change-down'
          : 'karma-gauge-label';
    subText = tech.gauge.decisionNote || `${quote.shortName} • RSI ${tech.rsiDaily} (Detay →)`;
    modeTag = 'ALİ CAHİT TEKNİK';
  } else {
    const span = Math.max(0.0001, (quote.high || quote.sell) - (quote.low || quote.sell));
    const posRatio = Math.max(0, Math.min(1, (quote.sell - (quote.low || quote.sell)) / span));
    gaugeScore = Math.max(-1, Math.min(1, chg / 2.2 + (posRatio - 0.5) * 0.6));
    if (gaugeScore >= 0.55) {
      text = 'Güçlü Yükseliş';
      cls = 'karma-gauge-label change-up';
    } else if (gaugeScore >= 0.18) {
      text = 'Yükseliş İvmesi';
      cls = 'karma-gauge-label change-up';
    } else if (gaugeScore <= -0.55) {
      text = 'Güçlü Düşüş';
      cls = 'karma-gauge-label change-down';
    } else if (gaugeScore <= -0.18) {
      text = 'Düşüş İvmesi';
      cls = 'karma-gauge-label change-down';
    }
  }

  const angle = Math.round(gaugeScore * 62);
  const needle = $('karmaGaugeNeedle');
  if (needle) needle.setAttribute('transform', `rotate(${angle} 90 92)`);

  const gLabel = $('karmaGaugeLabel');
  if (gLabel) {
    gLabel.textContent = text;
    gLabel.className = cls;
  }
  const kickerEl = $('karmaGaugeKicker');
  if (kickerEl) {
    kickerEl.textContent =
      asset === 'USDTRY'
        ? `USD/TL • ${modeTag}`
        : asset === 'EURTRY'
          ? `EUR/TL • ${modeTag}`
          : `GRAM ALTIN • ${modeTag}`;
  }
  if ($('karmaGaugeSub')) {
    $('karmaGaugeSub').textContent = subText;
  }

  // Ali Cahit live Banka vs Serbest Piyasa warning (unit & percentage based)
  const alertEl = $('karmaAliCahitAlert');
  if (alertEl && prefBank) {
    const prefTotal = prefSellWithBsmv * sampleUnits;
    const winTotal = bestPrice * sampleUnits;
    const diff = Math.max(0, prefTotal - winTotal);
    const pctDiff = winTotal > 0 ? Math.max(0, (diff / winTotal) * 100) : 0;
    const bestBankTotal = bestSellWithBsmv * sampleUnits;
    const bankDiff = Math.max(0, prefTotal - bestBankTotal);

    if (diff >= 0.5) {
      alertEl.textContent = `${unitLabel} alımda ${prefBank.name} (${formatTRY(
        prefTotal,
        2
      )}) yerine ${bestSource} (${formatTRY(winTotal, 2)}) ile +${formatTRY(diff, 2)} (%${formatNumber(
        pctDiff,
        2
      )}) daha avantajlı.${
        bestBank && bestBank.id !== prefBank.id && bankDiff >= 0.5
          ? ` Bankada ise ${bestBank.name} +${formatTRY(bankDiff, 2)} daha ucuz.`
          : ''
      }`;
    } else {
      alertEl.textContent = `${unitLabel} için şu an ${prefBank.name} (${formatTRY(
        prefTotal,
        2
      )}) en avantajlı kurda — doğrudan kendi bankandan alabilirsin.`;
    }
  }
}

let radarScanTimer = null;

function advanceRadarScanStep(increment = true) {
  const queue = state.radarScanChannels;
  const tickerEl = $('radarScanTicker');
  if (!queue || !queue.length || !tickerEl) return;

  if (increment) {
    state.radarScanIdx = (state.radarScanIdx + 1) % queue.length;
  }
  const item = queue[state.radarScanIdx];
  if (!item) return;

  const prefix = item.isWinner ? '✓ En uygun yakalandı:' : 'Taranıyor:';
  tickerEl.textContent = `${prefix} ${item.label} (${formatTRY(item.price, item.dec)})`;

  const blipIds = ['radarBlipStreet', 'radarBlipBestBank', 'radarBlipMyBank'];
  const pinIds = ['radarPinStreet', 'radarPinBestBank', 'radarPinMyBank'];
  for (const id of blipIds) {
    $(id)?.classList.toggle('is-scanning', id === item.blipId);
  }
  for (const id of pinIds) {
    $(id)?.classList.toggle('is-scanning-pin', id === item.pinId);
  }
}

function startRadarLiveScanner() {
  if (radarScanTimer) clearInterval(radarScanTimer);
  radarScanTimer = setInterval(() => {
    if (document.hidden || state.view !== 'markets') return;
    if (!state.radarScanChannels.length) return;
    advanceRadarScanStep(true);
  }, 1500);
}

async function runBestExecution() {
  const out = $('bestExecResult');
  if (!out) return;

  const asset = $('execAsset')?.value || 'GRAM24';
  const side = $('execSide')?.value || 'buy';
  const mode = side === 'sell' ? 'unit' : state.execMode || 'try';
  const defaultAmt = mode === 'try' ? 5000 : asset === 'GRAM24' ? 10 : 100;
  const amount = Number($('execAmount')?.value) || defaultAmt;
  const bank = $('execBank')?.value || state.preferredBank || 'yapikredi';

  try {
    const params = new URLSearchParams({ asset, side, mode, amount: String(amount), bank });
    const res = await fetch(`/api/advisor/best-execution?${params.toString()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const dec = data.decimals || 2;
    const uDec = data.unitDecimals ?? 4;

    const cardsHtml = (data.ranked || [])
      .map((ch, idx) => {
        const isWin = idx === 0;
        const heroValue =
          data.mode === 'try'
            ? `${formatNumber(ch.unitsReceived, uDec)} ${data.unitLabel}`
            : formatTRY(ch.totalTry, 2);
        const subLine =
          data.mode === 'try'
            ? `${formatTRY(ch.totalTry, 0)} bütçe • Birim: ${formatTRY(ch.unitPrice, dec)}${
                ch.includesBsmv ? ' (%0,2 BSMV dahil)' : ' (Serbest spot)'
              }`
            : `Birim: ${formatTRY(ch.unitPrice, dec)}${
                ch.includesBsmv ? ' • %0,2 BSMV dahil' : ' • Serbest spot'
              }`;
        return `<div class="exec-channel-card ${isWin ? 'winner' : ''}">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:4px">
            <strong style="font-size:0.86rem">${escapeHtml(ch.name)}</strong>
            <span class="tag ${isWin ? 'up' : 'gold'}">${isWin ? 'EN KARLI' : escapeHtml(ch.type)}</span>
          </div>
          <div class="mono" style="font-size:1.1rem;font-weight:800;margin:4px 0">${escapeHtml(heroValue)}</div>
          <div class="inst-code mono">${escapeHtml(subLine)}</div>
        </div>`;
      })
      .join('');

    out.innerHTML = `
      <div class="exec-warning-box">
        <div class="exec-warning-title">${escapeHtml(data.headline)}</div>
        <p class="exec-warning-body">${escapeHtml(data.aliCahitWarning)}</p>
      </div>
      <div class="exec-channels-grid">${cardsHtml}</div>
    `;
  } catch (err) {
    out.innerHTML = `<div class="empty-state" style="padding:12px">Karşılaştırma şu an hesaplanamadı.</div>`;
    console.warn('Best execution error:', err);
  }
}

let depositRatesLoaded = false;
let depositRatesMap = new Map();

async function loadDepositRates() {
  const sel = $('advisorDepositBank');
  if (!sel || depositRatesLoaded) return;

  try {
    const res = await fetch('/api/deposit-rates', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    const banks = data.banks || [];
    if (!banks.length) return;

    depositRatesMap = new Map(banks.map((b) => [b.id, b]));
    depositRatesLoaded = true;

    const srcLabel = data.source === 'live-hesapkurdu' ? 'Canlı' : 'Güncel';
    sel.innerHTML = [
      ...banks.map(
        (b) =>
          `<option value="${escapeHtml(b.id)}">${escapeHtml(b.name)} (%${escapeHtml(
            formatNumber(b.welcomeRate, 2)
          )} → %${escapeHtml(formatNumber(b.followUpRate, 2))})</option>`
      ),
      `<option value="custom">Özel Oran Gir (Manuel)</option>`
    ].join('');

    // Match user's preferred bank if present, otherwise top live bank
    const preferredMatch =
      banks.find((b) => b.id === state.preferredBank) ||
      banks.find((b) => b.id.includes(state.preferredBank || 'yapikredi')) ||
      banks[0];

    if (preferredMatch) {
      sel.value = preferredMatch.id;
      applySelectedDepositBank(false, srcLabel);
    }
  } catch (err) {
    console.warn('Deposit rates load error:', err);
  }
}

function applySelectedDepositBank(triggerAnalyze = true, srcLabel = 'Canlı') {
  const sel = $('advisorDepositBank');
  const noteEl = $('advisorDepositBankNote');
  if (!sel) return;
  const bank = depositRatesMap.get(sel.value);
  if (!bank) {
    if (noteEl) noteEl.textContent = 'Özel manuel faiz oranı kullanılıyor';
    return;
  }

  if ($('advisorWelcomeRate')) $('advisorWelcomeRate').value = String(bank.welcomeRate);
  if ($('advisorFollowUpRate')) $('advisorFollowUpRate').value = String(bank.followUpRate);
  if (noteEl) {
    noteEl.textContent = `${srcLabel}: ${bank.name} • İlk ${bank.welcomeDays}g %${formatNumber(
      bank.welcomeRate,
      2
    )} → Devam %${formatNumber(bank.followUpRate, 2)}`;
  }

  if (triggerAnalyze) {
    runAliCahitAnalysis();
  }
}

// =========================================================================
// Ali Cahit — Kıdemli Yatırım Danışmanı (YZ)
// =========================================================================
async function runAliCahitAnalysis() {
  const resultEl = $('advisorResult');
  const quickEl = $('advisorQuickAnswer');
  const submitBtn = $('advisorSubmitBtn');
  if (!resultEl) return;

  const symbol = $('advisorSymbol')?.value || state.advisorSymbol || 'GRAM24';
  const intent = state.advisorIntent || 'compare';
  const question = ($('advisorQuestion')?.value || '').trim();
  const amount = $('advisorAmount')?.value || '300000';
  const targetDate = $('advisorTargetDate')?.value || '';
  const welcomeRate = $('advisorWelcomeRate')?.value || '44';
  const followUpRate = $('advisorFollowUpRate')?.value || '37.5';

  state.advisorSymbol = symbol;
  state.advisorLoading = true;

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Bakıyor...';
  }
  if (quickEl) {
    quickEl.innerHTML = `<div class="adv-quick-loading">Ali Cahit Asistan piyasa ve gündemi kontrol ediyor...</div>`;
  }
  resultEl.innerHTML = `<div class="card"><div class="empty-state">Ali Cahit Asistan detaylı verileri hazırlıyor...</div></div>`;

  try {
    let personalPortfolio = [];
    let totalPortfolioTry = 0;
    try {
      if (state.portfolioTx && state.portfolioTx.length > 0) {
        const pfCalc = calculatePortfolio(state.portfolioTx, getAllPortfolioQuotesMap(), state.pfValuationMode);
        totalPortfolioTry = Number(pfCalc.summary?.totalValue || 0);
        personalPortfolio = (pfCalc.holdings || []).slice(0, 10).map((h) => ({
          id: h.id,
          name: h.name || h.id,
          valueTry: Number(h.currentValue || 0),
          qty: Number(h.qty || 0),
          pnlPct: Number(h.unrealizedPnlPct || 0)
        }));
      }
    } catch {
      // ignore local portfolio calculation issues
    }

    const res = await fetch('/api/advisor/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({
        symbol,
        intent,
        amount,
        welcomeRate,
        followUpRate,
        targetDate: targetDate || null,
        q: question,
        userContext: {
          preferredBank: state.preferredBank || null,
          totalPortfolioTry,
          portfolio: personalPortfolio,
          favorites: Array.isArray(state.favorites) ? state.favorites.slice(0, 15) : []
        }
      })
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const report = await res.json();
    state.advisorData = report;
    // Sync parsed intent chip if user typed a free-text question
    if (report.intent && report.intent !== state.advisorIntent) {
      state.advisorIntent = report.intent;
      const chip = $('advisorIntentGroup')?.querySelector(`[data-intent="${report.intent}"]`);
      if (chip) setActiveChip($('advisorIntentGroup'), chip);
    }
    renderAliCahitReport(report);
  } catch (err) {
    if (quickEl) {
      quickEl.innerHTML = `<div class="adv-quick-loading">Şu an yanıt alınamadı. İnternetini kontrol edip tekrar dene.</div>`;
    }
    resultEl.innerHTML = `<div class="card"><div class="empty-state">Ali Cahit Asistan analizi şu an alınamadı. Lütfen bağlantınızı kontrol edip tekrar deneyin.</div></div>`;
    console.warn('Ali Cahit error:', err);
  } finally {
    state.advisorLoading = false;
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Sor';
    }
  }
}

function renderAliCahitReport(report) {
  const resultEl = $('advisorResult');
  const quickEl = $('advisorQuickAnswer');
  if (!resultEl || !report) return;

  if (quickEl && report.simpleAnswer) {
    const sa = report.simpleAnswer;
    const toneCls = sa.tone === 'up' ? 'up' : sa.tone === 'down' ? 'down' : 'gold';
    const whyHtml = (sa.plainWhy || [])
      .map((item) => `<li>${escapeHtml(item)}</li>`)
      .join('');
    const pg = sa.priceGuide || {};
    const isFundReport = report.intent === 'fund';
    const pgLabels = isFundReport
      ? { a: 'Birim Fiyat', b: 'Net Kazanç', c: 'Stopaj (%17,5)' }
      : { a: 'Şu An', b: 'Uygun Alım', c: 'Pahalı Bölge' };
    quickEl.innerHTML = `
      <div class="adv-quick-top">
        <span class="adv-verdict-pill ${toneCls}">${escapeHtml(sa.badge)}</span>
        <span class="inst-code mono">${escapeHtml(sa.subjectLabel || report.name || report.symbol)}</span>
      </div>
      <p class="adv-short-text">${escapeHtml(sa.shortSummary)}</p>
      <details class="adv-explain-details">
        <summary class="adv-explain-summary">Detaylı açıklamayı oku (Piyasa, ekonomi ve gündem)</summary>
        <div class="adv-explain-body">
          <ul class="adv-why-list">${whyHtml}</ul>
          ${
            pg.now
              ? `<div class="adv-price-guide">
                  <div class="adv-pg-item"><span>${pgLabels.a}</span><strong class="mono">${escapeHtml(pg.now)}</strong></div>
                  <div class="adv-pg-item"><span>${pgLabels.b}</span><strong class="mono change-up">${escapeHtml(pg.goodBuy)}</strong></div>
                  <div class="adv-pg-item"><span>${pgLabels.c}</span><strong class="mono change-down">${escapeHtml(pg.expensive)}</strong></div>
                </div>`
              : ''
          }
          <p class="adv-mini-note">${escapeHtml(report.disclaimer || '')}</p>
        </div>
      </details>
    `;
  }

  const dec = report.decimals ?? 2;
  const cur = report.currency || '';
  const fmtVal = (v) => (cur ? formatCurrency(v, cur, dec) : `${formatNumber(v, dec)} puan`);
  const g = report.technical?.gauge || { summary: 'Nötr', tone: 'gold', buyVotes: 0, neutralVotes: 1, sellVotes: 0 };
  const totalV = Math.max(1, g.buyVotes + g.neutralVotes + g.sellVotes);
  const buyPct = ((g.buyVotes / totalV) * 100).toFixed(1);
  const neutPct = ((g.neutralVotes / totalV) * 100).toFixed(1);
  const sellPct = ((g.sellVotes / totalV) * 100).toFixed(1);

  const commentaryHtml = (report.commentary || [])
    .map((p) => `<p>${escapeHtml(p)}</p>`)
    .join('');

  // 10 / 15 / 30 / 50 / 180-day multi-window strip
  const windowsHtml = (report.windows || [])
    .map((w) => {
      const cls = w.returnPct > 0.2 ? 'change-up' : w.returnPct < -0.2 ? 'change-down' : 'change-flat';
      return `<div class="window-pill">
        <div class="window-pill-label">${escapeHtml(w.label)}</div>
        <div class="window-pill-pct ${cls}">${escapeHtml(formatPct(w.returnPct))}</div>
        <div class="window-pill-sub">${escapeHtml(fmtVal(w.startPrice))} → ${escapeHtml(fmtVal(w.endPrice))}</div>
      </div>`;
    })
    .join('');

  // Altın vs Stepped Deposit comparison block
  const cmp = report.comparison;
  let comparisonSectionHtml = '';
  if (cmp && cmp.deposit && cmp.gold) {
    const dep = cmp.deposit;
    const gold = cmp.gold;
    const periodsHtml = (dep.periods || [])
      .map(
        (p) => `<div class="receipt-row">
          <span>${escapeHtml(p.label)} (%${escapeHtml(formatNumber(p.ratePct, 1))})</span>
          <strong class="mono change-up">+${escapeHtml(formatTRY(p.netGain, 2))}</strong>
        </div>`
      )
      .join('');

    const scenariosList = [gold.scenarios.conservative, gold.scenarios.base, gold.scenarios.optimistic];
    const scenariosHtml = scenariosList
      .map((s) => {
        const cls = s.netGain >= 0 ? 'change-up' : 'change-down';
        const diffCls = s.diffVsDeposit >= 0 ? 'up' : 'down';
        return `<div class="scenario-row">
          <div>
            <strong style="font-size:0.84rem">${escapeHtml(s.label)}</strong>
            <div class="inst-code">Tahmini hareket: ${escapeHtml(formatPct(s.projectedMovePct))} • Çıkış: ${escapeHtml(
          fmtVal(s.exitBuyPrice)
        )}</div>
          </div>
          <div style="text-align:right">
            <div class="mono ${cls}" style="font-weight:700">${s.netGain >= 0 ? '+' : ''}${escapeHtml(
          formatTRY(s.netGain, 0)
        )}</div>
            <span class="tag ${diffCls}" style="margin-top:2px">Faize fark: ${s.diffVsDeposit >= 0 ? '+' : ''}${escapeHtml(
          formatTRY(s.diffVsDeposit, 0)
        )}</span>
          </div>
        </div>`;
      })
      .join('');

    const whyDepHtml = (cmp.whyDeposit || []).map((t) => `<li>${escapeHtml(t)}</li>`).join('');
    const whyGoldHtml = (cmp.whyGold || []).map((t) => `<li>${escapeHtml(t)}</li>`).join('');

    comparisonSectionHtml = `
      <div class="advisor-plans-grid">
        <div class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">TL Mevduat Faizi (Kademeli Net Getiri)</h3>
              <span class="inst-code">${escapeHtml(formatTRY(dep.principal, 0))} • ${dep.days} gün • Stopaj %${escapeHtml(
      formatNumber(dep.stopajRatePct, 1)
    )}</span>
            </div>
            <span class="tag gold">Ort. %${escapeHtml(formatNumber(dep.blendedGrossRatePct, 1))}</span>
          </div>
          <div class="receipt-list">
            ${periodsHtml}
            <div class="receipt-row">
              <span>Toplam Stopaj Kesintisi (%${escapeHtml(formatNumber(dep.stopajRatePct, 1))})</span>
              <strong class="mono change-down">-${escapeHtml(formatTRY(dep.totalStopajTax, 2))}</strong>
            </div>
            <div class="receipt-row total">
              <span>KESİN Net Faiz Kazancı</span>
              <span class="mono">+${escapeHtml(formatTRY(dep.totalNetGain, 2))} (%${escapeHtml(
      formatNumber(dep.effectiveNetPct, 2)
    )})</span>
            </div>
            <div class="receipt-row">
              <span>Vade Sonu Toplam Bakiye</span>
              <strong class="mono">${escapeHtml(formatTRY(dep.finalBalance, 2))}</strong>
            </div>
          </div>
          ${
            dep.bankHopBonus > 50
              ? `<p style="font-size:0.77rem;color:var(--gold-bright);margin:10px 0 0"><strong>Banka Değiştirme İpucu:</strong> İlk ${dep.welcomeDays} gün bitince devam faizine (%${escapeHtml(
                  formatNumber(dep.followUpRatePct, 1)
                )}) düşmek yerine başka bankanın Hoş Geldin faizine geçersen <strong>+${escapeHtml(
                  formatTRY(dep.bankHopBonus, 0)
                )}</strong> ekstra net kazanırsın (Toplam: +${escapeHtml(formatTRY(dep.bankHopNetGain, 0))}).</p>`
              : ''
          }
        </div>

        <div class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">${escapeHtml(gold.name)} — ${dep.days} Günlük 3 Senaryo</h3>
              <span class="inst-code">Giriş: ${escapeHtml(formatNumber(gold.unitsBought, 2))} birim • BSMV+Makas: %${escapeHtml(
      formatNumber(gold.entryExitFrictionPct, 2)
    )}</span>
            </div>
            <span class="tag up">Başabaş: +%${escapeHtml(formatNumber(gold.requiredRisePct, 2))}</span>
          </div>
          ${scenariosHtml}
          <p style="font-size:0.76rem;color:var(--text-secondary);margin:10px 0 0">
            Altının faiz getirisini (+${escapeHtml(formatTRY(dep.totalNetGain, 0))}) yakalaması için vade sonunda alış kurunun en az <strong class="mono">${escapeHtml(
      fmtVal(gold.breakevenBuyPrice)
    )}</strong> olması gerekir.
          </p>
        </div>
      </div>

      <div class="advisor-plans-grid">
        <div class="card">
          <div class="card-header">
            <h3 class="card-title">Faizde Tut — Neden?</h3>
            <span class="tag gold">Garantili Net</span>
          </div>
          <ul class="why-list">${whyDepHtml}</ul>
        </div>
        <div class="card">
          <div class="card-header">
            <h3 class="card-title">${escapeHtml(gold.name)} Tarafında Tut — Neden?</h3>
            <span class="tag up">${escapeHtml(cmp.splitSuggestion)}</span>
          </div>
          <ul class="why-list">${whyGoldHtml}</ul>
        </div>
      </div>
    `;
  }

  const pillarsHtml = (report.macroPillars || [])
    .map(
      (p) => `<div class="pillar-card">
        <div class="pillar-head">
          <strong style="font-size:0.86rem">${escapeHtml(p.title)}</strong>
          <span class="tag ${escapeHtml(p.tone || 'gold')}">${escapeHtml(p.badge)}</span>
        </div>
        <p class="pillar-detail">${escapeHtml(p.detail)}</p>
      </div>`
    )
    .join('');

  const newsItems = report.news?.items || [];
  const newsHtml = newsItems.length
    ? newsItems
        .slice(0, 8)
        .map((n) => {
          const tone = n.sentiment === 'positive' ? 'up' : n.sentiment === 'negative' ? 'down' : 'gold';
          const safeHref = n.link && /^https?:\/\//i.test(n.link) ? escapeHtml(n.link) : '';
          const tagOpen = safeHref
            ? `<a class="news-item" href="${safeHref}" target="_blank" rel="noopener noreferrer">`
            : `<div class="news-item">`;
          const tagClose = safeHref ? `</a>` : `</div>`;
          return `${tagOpen}
            <div class="news-item-meta">
              <span>${escapeHtml(n.region)} • ${escapeHtml(n.source)}</span>
              <span class="tag ${tone}">${escapeHtml(n.impactLabel)}</span>
            </div>
            <div class="news-item-title">${escapeHtml(n.title)}</div>
          ${tagClose}`;
        })
        .join('')
    : `<div class="empty-state">Güncel haber akışı bekleniyor.</div>`;

  // TEFAS T+0 / T+1 Liquid Fund Recommendation card (shown when fund intent or short horizon)
  const frec = report.fundRecommendation;
  let fundRecHtml = '';
  if (frec && frec.topFund) {
    const top = frec.topFund;
    const altRowsHtml = (frec.alternatives || [])
      .map(
        (item) => `<tr>
          <td>
            <div class="inst-name">${escapeHtml(item.fund.code)} <span class="tag ${item.fund.sellValor === 0 ? 'up' : 'gold'}">${escapeHtml(
          item.fund.valorTag
        )}</span></div>
            <div class="inst-code">${escapeHtml(item.fund.name)}</div>
          </td>
          <td class="right mono">${escapeHtml(formatNumber(item.unitPrice, 4))} ₺</td>
          <td class="right mono hide-sm">%${escapeHtml(formatNumber(item.fund.return1m, 2))}</td>
          <td class="right mono change-up" style="font-weight:700">+${escapeHtml(formatTRY(item.netGain, 2))}</td>
        </tr>`
      )
      .join('');

    fundRecHtml = `
      <div class="card" id="advisorFundCard" style="border-color: rgba(22, 199, 132, 0.35)">
        <div class="card-header">
          <div>
            <h3 class="card-title">TEFAS T+0 / T+1 Likit Fon Önerisi (${escapeHtml(formatTRY(frec.principal, 0))} • ${frec.days} Gün)</h3>
            <span class="inst-code">${escapeHtml(frec.stopajNote || '2026 Stopaj %17,5 düşülmüş net kazanç')}</span>
          </div>
          <button type="button" class="mini-btn" id="advisorOpenFundsBtn" data-open-fund-code="${escapeHtml(
            top.fund.code
          )}" data-open-fund-amt="${frec.principal}" data-open-fund-days="${frec.days}">Fon Hesaplayıcıda Aç →</button>
        </div>
        <div class="advisor-levels-grid" style="margin-bottom: 12px">
          <div class="level-box">
            <span>Önerilen Fon</span>
            <strong class="mono">${escapeHtml(top.fund.code)} (${escapeHtml(top.fund.valorTag)})</strong>
          </div>
          <div class="level-box">
            <span>Birim Fiyat / Pay</span>
            <strong class="mono">${escapeHtml(formatNumber(top.unitPrice, 5))} ₺ • ${escapeHtml(formatNumber(top.unitsBought, 0))} pay</strong>
          </div>
          <div class="level-box">
            <span>Brüt / Stopaj (%${escapeHtml(formatNumber(top.stopajPct, 1))})</span>
            <strong class="mono">+${escapeHtml(formatTRY(top.grossGain, 2))} / -${escapeHtml(formatTRY(top.stopajTax, 2))}</strong>
          </div>
          <div class="level-box" style="border-color: rgba(22, 199, 132, 0.45)">
            <span>Stopaj Sonrası NET Kazanç</span>
            <strong class="mono change-up">+${escapeHtml(formatTRY(top.netGain, 2))}</strong>
          </div>
        </div>
        <p class="inst-code" style="margin-bottom: 10px">${escapeHtml(top.settlementWarning)}</p>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>En İyi T+0 / T+1 Alternatifler</th>
                <th class="right">Fiyat</th>
                <th class="right hide-sm">1 Ay</th>
                <th class="right">Net (${frec.days}G)</th>
              </tr>
            </thead>
            <tbody>${altRowsHtml}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  resultEl.innerHTML = `
    <!-- TAB 1: Yatırım Kararı (Concise Decision Summary) -->
    <div class="exec-pane active" data-adv-pane="decision">
      <div class="card advisor-verdict-card">
        <div class="advisor-verdict-top">
          <div>
            <span class="exec-kicker">${escapeHtml(report.name)} • CANLI ${escapeHtml(fmtVal(report.live?.sell))}</span>
            <h3 class="advisor-verdict-title">${escapeHtml(report.verdict)}</h3>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
            <span class="tag ${escapeHtml(report.verdictTone || 'gold')}">Güven: %${escapeHtml(report.confidence)}</span>
            <span class="tag ${escapeHtml(g.tone)}">Teknik: ${escapeHtml(g.summary)}</span>
          </div>
        </div>

        <div>
          <div style="display:flex;justify-content:space-between;font-size:0.74rem;color:var(--text-secondary);margin-bottom:5px">
            <span>Teknik Özet Göstergesi (5Y + Günlük)</span>
            <span class="mono">${g.buyVotes} Al • ${g.neutralVotes} Nötr • ${g.sellVotes} Sat</span>
          </div>
          <div class="gauge-bar">
            <div class="gauge-seg-buy" style="width:${buyPct}%"></div>
            <div class="gauge-seg-neutral" style="width:${neutPct}%"></div>
            <div class="gauge-seg-sell" style="width:${sellPct}%"></div>
          </div>
        </div>

        <div class="exec-brief-note" style="margin-top:4px">
          <span class="exec-kicker" style="color:var(--gold,#ebc85b)">ALİ CAHİT YATIRIM ÖZETİ</span>
          <div class="advisor-commentary">${commentaryHtml}</div>
        </div>
      </div>

      ${fundRecHtml}

      ${report.intent === 'compare' ? comparisonSectionHtml : ''}

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Yakın Dönem Performans (10 / 15 / 30 / 50 / 180 Gün)</h3>
          <span class="tag gold">Gerçek Piyasa Serisi</span>
        </div>
        <div class="windows-strip">${windowsHtml}</div>
      </div>
    </div>

    <!-- TAB 2: Alım / Satım Planı -->
    <div class="exec-pane" data-adv-pane="plan">
      <div class="advisor-plans-grid">
        <div class="card">
          <div class="card-header">
            <h3 class="card-title">Kademeli Alım Planı (Alınır mı / Hangi Seviye?)</h3>
            <span class="tag up">3 Kademe</span>
          </div>
          <div class="receipt-list">
            <div class="receipt-row">
              <span>${escapeHtml(report.buyPlan.step1.label)} (%${report.buyPlan.step1.pct})</span>
              <strong class="mono">${escapeHtml(fmtVal(report.buyPlan.step1.price))}</strong>
            </div>
            <div class="receipt-row">
              <span>${escapeHtml(report.buyPlan.step2.label)} (%${report.buyPlan.step2.pct})</span>
              <strong class="mono">${escapeHtml(fmtVal(report.buyPlan.step2.price))}</strong>
            </div>
            <div class="receipt-row">
              <span>${escapeHtml(report.buyPlan.step3.label)} (%${report.buyPlan.step3.pct})</span>
              <strong class="mono">${escapeHtml(fmtVal(report.buyPlan.step3.price))}</strong>
            </div>
          </div>
          ${
            report.buyPlan.bankNote
              ? `<p style="font-size:0.76rem;color:var(--text-secondary);margin:10px 0 0">${escapeHtml(
                  report.buyPlan.bankNote
                )}</p>`
              : ''
          }
        </div>

        <div class="card">
          <div class="card-header">
            <h3 class="card-title">Satış / 2-3 Gün Bekleme Stratejisi</h3>
            <span class="tag gold">${escapeHtml(report.sellPlan.waitWindow)}</span>
          </div>
          <p style="margin:0 0 10px;font-size:0.85rem;line-height:1.5;color:var(--text)">${escapeHtml(
            report.sellPlan.recommendation
          )}</p>
          <div class="receipt-list">
            <div class="receipt-row">
              <span>İlk Kâr Al / Direnç Hedefi</span>
              <strong class="mono change-up">${escapeHtml(fmtVal(report.sellPlan.takeProfit))}</strong>
            </div>
            <div class="receipt-row">
              <span>Ana Direnç / Zirve Bandı</span>
              <strong class="mono">${escapeHtml(fmtVal(report.sellPlan.stretchTarget))}</strong>
            </div>
            <div class="receipt-row">
              <span>Kâr Koruma (Stop) Eşiği</span>
              <strong class="mono change-down">${escapeHtml(fmtVal(report.sellPlan.stopProtect))}</strong>
            </div>
          </div>
        </div>
      </div>
      ${report.intent !== 'compare' ? comparisonSectionHtml : ''}
    </div>

    <!-- TAB 4: 5Y Veri & Canlı Haberler -->
    <div class="exec-pane" data-adv-pane="macro">
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">5 Yıllık Veri, Teknik & Siyaset/Makro Sütunları</h3>
          <span class="tag gold">RSI ${escapeHtml(formatNumber(report.technical?.rsiDaily, 1))}</span>
        </div>
        <div class="advisor-pillars-grid">${pillarsHtml}</div>
      </div>

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Ali Cahit'in Taradığı Türkiye & Dünya Haberleri</h3>
          <span class="tag">${escapeHtml(report.news?.macroTone || 'Canlı Akış')}</span>
        </div>
        <div class="news-list">${newsHtml}</div>
      </div>

      <div class="card">
        <p class="advisor-disclaimer">${escapeHtml(report.disclaimer)}</p>
      </div>
    </div>
  `;

  setAdvisorExecTab('decision');

  const openFundsBtn = $('advisorOpenFundsBtn');
  if (openFundsBtn) {
    openFundsBtn.addEventListener('click', () => {
      if ($('fundCalcAmount')) $('fundCalcAmount').value = openFundsBtn.dataset.openFundAmt || '40000';
      if ($('fundCalcDays')) $('fundCalcDays').value = openFundsBtn.dataset.openFundDays || '11';
      switchView('funds');
      setTimeout(() => {
        if ($('fundCalcSelect') && openFundsBtn.dataset.openFundCode) {
          $('fundCalcSelect').value = openFundsBtn.dataset.openFundCode;
          recalculateFundCalculator();
        }
      }, 150);
    });
  }
}

function setAdvisorExecTab(tabName) {
  const valid = ['decision', 'plan', 'exec', 'macro'];
  const target = valid.includes(tabName) ? tabName : 'decision';
  state.advisorTab = target;

  const tabBar = $('advisorExecTabs');
  if (tabBar) {
    tabBar.querySelectorAll('[data-adv-tab]').forEach((b) => {
      const on = b.dataset.advTab === target;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  const advisorSec = $('view-advisor');
  if (advisorSec) {
    advisorSec.querySelectorAll('[data-adv-pane]').forEach((p) => {
      p.classList.toggle('active', p.dataset.advPane === target);
    });
  }
  const resEl = $('advisorResult');
  if (resEl) {
    resEl.style.display = target === 'exec' ? 'none' : '';
  }
}

// =========================================================================
// TEFAS Yatırım Fonları (T+0 / T+1 Liquid Funds & Stopaj Calculator)
// =========================================================================
async function loadTefasFunds() {
  if (!state.tefasLoaded) {
    try {
      const res = await fetch('/api/tefas/funds', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        state.tefasFunds = Array.isArray(data.funds) ? data.funds : [];
        state.tefasSourceLabel = data.sourceLabel || 'TEFAS Fon Kataloğu';
        state.tefasLoaded = true;
        if ($('tefasSourceTag')) {
          $('tefasSourceTag').textContent =
            data.source === 'tefas-live' ? 'TEFAS Canlı • Stopaj %17,5' : 'TEFAS Katalog • 2026 Stopaj %17,5';
        }
        populateFundSelector();
      }
    } catch {
      // ignore network error
    }
  }
  await recalculateFundCalculator();
  renderFundsTable();
}

function populateFundSelector() {
  const sel = $('fundCalcSelect');
  if (!sel || !state.tefasFunds.length) return;
  const current = sel.value || 'AUTO';
  sel.innerHTML =
    `<option value="AUTO">Otomatik: En İyi T+0 Aynı Gün Fonu</option>` +
    state.tefasFunds
      .map(
        (f) =>
          `<option value="${escapeHtml(f.code)}">${escapeHtml(f.code)} — ${escapeHtml(f.name)} (${escapeHtml(
            f.valorTag
          )})</option>`
      )
      .join('');
  if ([...sel.options].some((o) => o.value === current)) {
    sel.value = current;
  }
}

async function recalculateFundCalculator() {
  const resultEl = $('fundCalcResult');
  if (!resultEl) return;
  const amount = Math.max(100, Number($('fundCalcAmount')?.value) || 40000);
  const days = Math.max(1, Math.min(3650, Math.round(Number($('fundCalcDays')?.value) || 11)));
  const code = $('fundCalcSelect')?.value || 'AUTO';
  const katilim = $('fundCalcKatilim')?.value === 'katilim' ? '1' : '0';

  try {
    const qs = new URLSearchParams({
      code,
      amount: String(amount),
      days: String(days),
      katilim
    });
    const res = await fetch(`/api/tefas/calculate?${qs.toString()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const s = data.selected;
    if (!s) {
      resultEl.innerHTML = `<div class="empty-state">Seçilen kriterde fon bulunamadı.</div>`;
      return;
    }

    const valorTone = s.fund.sellValor === 0 ? 'up' : s.fund.sellValor === 1 ? 'gold' : 'down';
    resultEl.innerHTML = `
      <div class="fund-calc-summary">
        <div class="fund-calc-hero">
          <div>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <strong style="font-size:1.02rem">${escapeHtml(s.fund.code)} — ${escapeHtml(s.fund.name)}</strong>
              <span class="tag ${valorTone}">${escapeHtml(s.fund.valorTag)}</span>
              <span class="tag">Risk ${s.fund.risk}/7</span>
            </div>
            <div class="inst-code" style="margin-top:4px">
              ${escapeHtml(formatTRY(s.principal, 0))} anapara • ${s.days} gün • Stopaj %${escapeHtml(
      formatNumber(s.stopajPct, 1)
    )} düşülmüş net hesap
            </div>
          </div>
          <div class="fund-calc-net-box">
            <span class="inst-code">Cebine Kalacak Net Kazanç</span>
            <strong class="mono change-up" style="font-size:1.35rem">+${escapeHtml(formatTRY(s.netGain, 2))}</strong>
            <span class="mono inst-code">Toplam: ${escapeHtml(formatTRY(s.finalBalance, 2))} (+%${escapeHtml(
      formatNumber(s.netPct, 2)
    )})</span>
          </div>
        </div>

        <div class="advisor-levels-grid" style="margin-top:12px">
          <div class="level-box">
            <span>Güncel Birim Fiyat</span>
            <strong class="mono">${escapeHtml(formatNumber(s.unitPrice, 5))} ₺</strong>
          </div>
          <div class="level-box">
            <span>Alınan Pay Adedi</span>
            <strong class="mono">${escapeHtml(formatNumber(s.unitsBought, 0))} pay</strong>
          </div>
          <div class="level-box">
            <span>Brüt Kazanç</span>
            <strong class="mono">+${escapeHtml(formatTRY(s.grossGain, 2))}</strong>
          </div>
          <div class="level-box">
            <span>Stopaj Kesintisi (%${escapeHtml(formatNumber(s.stopajPct, 1))})</span>
            <strong class="mono change-down">-${escapeHtml(formatTRY(s.stopajTax, 2))}</strong>
          </div>
          <div class="level-box">
            <span>Günlük Ort. Net</span>
            <strong class="mono change-up">+${escapeHtml(formatTRY(s.dailyNetTl, 2))} / gün</strong>
          </div>
          <div class="level-box">
            <span>Son 1 Ay / 1 Yıl</span>
            <strong class="mono">%${escapeHtml(formatNumber(s.fund.return1m, 2))} / %${escapeHtml(
      formatNumber(s.fund.return1y, 1)
    )}</strong>
          </div>
        </div>

        <div class="fund-calc-footer">
          <span class="inst-code">${escapeHtml(s.settlementWarning)}</span>
          <a href="${escapeHtml(s.fund.tefasUrl)}" target="_blank" rel="noopener noreferrer" class="mini-btn">
            TEFAS.gov.tr'de Doğrula ↗
          </a>
        </div>
      </div>
    `;
  } catch {
    resultEl.innerHTML = `<div class="empty-state">TEFAS fon hesaplaması şu an yapılamadı.</div>`;
  }
}

function closeBistDetailDrawer() {
  const backdrop = $('bistDetailBackdrop');
  if (!backdrop) return;
  backdrop.classList.remove('open');
  backdrop.setAttribute('aria-hidden', 'true');
}

async function openBistDetailDrawer(symbol) {
  const backdrop = $('bistDetailBackdrop');
  const bodyEl = $('bistDrawerBody');
  if (!backdrop || !bodyEl) return;

  state.activeDrawerSymbol = symbol;
  const isFav = state.favorites.includes(symbol);
  if ($('bistDrawerFavBtn')) {
    $('bistDrawerFavBtn').textContent = isFav ? '★' : '☆';
    $('bistDrawerFavBtn').style.color = isFav ? '#ebc85b' : '';
  }

  const cached = state.bistMap[symbol];
  if ($('bistDrawerTitle')) $('bistDrawerTitle').textContent = symbol;
  if ($('bistDrawerSector')) $('bistDrawerSector').textContent = cached?.sector || 'BIST';
  if ($('bistDrawerName')) $('bistDrawerName').textContent = cached?.name || symbol;
  if ($('bistDrawerSource')) $('bistDrawerSource').textContent = 'Canlı Çekiliyor...';
  bodyEl.innerHTML = `<div class="empty-state" style="padding:28px">Yatırım özeti, fiyat aralıkları ve temel karne hazırlanıyor...</div>`;
  backdrop.classList.add('open');
  backdrop.setAttribute('aria-hidden', 'false');

  try {
    const res = await fetch(`/api/bist/detail/${encodeURIComponent(symbol)}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json();
    const isUp = d.changePct >= 0;
    const cls = isUp ? 'change-up' : 'change-down';
    const f = d.fundamentals || {};
    const ob = d.orderBook;

    if ($('bistDrawerSource')) {
      $('bistDrawerSource').textContent = d.source === 'yahoo-live' ? 'BIST Canlı' : 'BIST Anlık';
    }

    const calcPos = (val, lo, hi) => {
      const span = Math.max(0.0001, (hi || val) - (lo || val));
      return Math.max(4, Math.min(96, ((val - (lo || val)) / span) * 100)).toFixed(0);
    };
    const dayPos = calcPos(d.price, d.low, d.high);
    const weekPos = calcPos(d.price, d.weekLow || d.low, d.weekHigh || d.high);
    const y52Pos = calcPos(d.price, d.low52w || d.low, d.high52w || d.high);

    const scoreNum = Number(f.score || 4.0);
    const scorePct = Math.max(10, Math.min(100, (scoreNum / 5) * 100)).toFixed(0);
    const scoreVerdict = scoreNum >= 4.5 ? 'Güçlü Temel Görünüm' : scoreNum >= 4.0 ? 'Dengeli / Sağlam' : 'İzleme Bölgesi';

    const execSummary = f.fk
      ? `${d.name}, 52 haftalık fiyat bandının %${y52Pos}'inde işlem görüyor. ${formatNumber(f.fk, 1)}x F/K, %${formatNumber(
          f.roe,
          1
        )} özsermaye kârlılığı ve %${formatNumber(f.temettu, 1)} temettü verimiyle "${scoreVerdict}" profilinde.`
      : `${d.name}, gün içi ${formatTRY(d.low, 2)} – ${formatTRY(d.high, 2)} bandında işlem görüyor.`;

    const maxBidQty = Math.max(1, ...(ob?.bids || []).map((b) => b.qty));
    const maxAskQty = Math.max(1, ...(ob?.asks || []).map((a) => a.qty));

    const bidsHtml = (ob?.bids || [])
      .map((b) => {
        const w = Math.max(12, Math.round((b.qty / maxBidQty) * 100));
        return `<div class="exec-depth-row">
          <span class="exec-depth-fill buy" style="width:${w}%"></span>
          <span class="mono change-up" style="font-weight:700;position:relative">${formatTRY(b.price, 2)}</span>
          <span class="mono" style="position:relative;font-weight:600">${formatNumber(b.qty, 0)}</span>
        </div>`;
      })
      .join('');
    const asksHtml = (ob?.asks || [])
      .map((a) => {
        const w = Math.max(12, Math.round((a.qty / maxAskQty) * 100));
        return `<div class="exec-depth-row">
          <span class="exec-depth-fill sell" style="width:${w}%"></span>
          <span class="mono change-down" style="font-weight:700;position:relative">${formatTRY(a.price, 2)}</span>
          <span class="mono" style="position:relative;font-weight:600">${formatNumber(a.qty, 0)}</span>
        </div>`;
      })
      .join('');

    bodyEl.innerHTML = `
      <!-- Executive Hero Banner -->
      <div class="exec-hero">
        <div>
          <div class="exec-kicker">CANLI BIST FİYATI</div>
          <div class="exec-price mono">${formatTRY(d.price, 2)}</div>
          <div class="exec-change-line">
            <span class="tag ${isUp ? 'up' : 'down'} mono">${formatPct(d.changePct)}</span>
            <span class="mono ${cls}" style="font-size:0.84rem;font-weight:600">${d.change >= 0 ? '+' : ''}${formatTRY(d.change, 2)}</span>
          </div>
        </div>
        ${
          f.score
            ? `<div class="exec-score-badge">
                <div class="exec-kicker">YATIRIM KARNESİ</div>
                <div class="mono" style="font-size:1.25rem;font-weight:800;color:var(--gold,#ebc85b)">${formatNumber(scoreNum, 1)} <span style="font-size:0.78rem;opacity:0.7">/ 5</span></div>
                <div class="inst-code">${escapeHtml(scoreVerdict)}</div>
              </div>`
            : ''
        }
      </div>

      <!-- Clean 3-Tab Executive Switcher -->
      <div class="exec-tabs" id="bistExecTabs" role="tablist">
        <button type="button" class="exec-tab active" data-exec-tab="overview" role="tab" aria-selected="true">Özet & Aralıklar</button>
        <button type="button" class="exec-tab" data-exec-tab="fundamentals" role="tab" aria-selected="false">Temel Karne</button>
        <button type="button" class="exec-tab" data-exec-tab="depth" role="tab" aria-selected="false">Alım / Satım Derinlik</button>
      </div>

      <!-- TAB 1: Executive Overview & Visual Price Ranges -->
      <div class="exec-pane active" data-exec-pane="overview">
        <div class="exec-kpi-strip">
          <div class="exec-kpi-box">
            <span class="exec-kicker">ÖNCEKİ KAPANIŞ</span>
            <strong class="mono">${formatTRY(d.prevClose, 2)}</strong>
          </div>
          <div class="exec-kpi-box">
            <span class="exec-kicker">GÜN AÇILIŞ</span>
            <strong class="mono">${formatTRY(d.open || d.prevClose, 2)}</strong>
          </div>
          <div class="exec-kpi-box">
            <span class="exec-kicker">İŞLEM HACMİ</span>
            <strong class="mono">${formatCompactVolume(d.turnoverTry || 0)} ₺</strong>
            <span class="inst-code mono">${formatCompactVolume(d.volume)} adet</span>
          </div>
        </div>

        <div class="exec-ranges-card">
          <div class="exec-range-item">
            <div class="exec-range-head">
              <span>Gün İçi Aralık</span>
              <span class="mono">${formatTRY(d.low, 2)} — ${formatTRY(d.high, 2)}</span>
            </div>
            <div class="exec-range-track"><span class="exec-range-dot" style="left:${dayPos}%"></span></div>
          </div>

          <div class="exec-range-item">
            <div class="exec-range-head">
              <span>Haftalık Aralık (5 İş Günü)</span>
              <span class="mono">${formatTRY(d.weekLow || d.low, 2)} — ${formatTRY(d.weekHigh || d.high, 2)}</span>
            </div>
            <div class="exec-range-track"><span class="exec-range-dot" style="left:${weekPos}%"></span></div>
          </div>

          <div class="exec-range-item">
            <div class="exec-range-head">
              <span>52 Haftalık (1 Yıl) Dip – Zirve</span>
              <span class="mono">${formatTRY(d.low52w || d.low, 2)} — ${formatTRY(d.high52w || d.high, 2)}</span>
            </div>
            <div class="exec-range-track"><span class="exec-range-dot" style="left:${y52Pos}%"></span></div>
          </div>
        </div>

        <div class="exec-brief-note">
          <span class="exec-kicker" style="color:var(--gold,#ebc85b)">YATIRIM ÖZETİ</span>
          <p>${escapeHtml(execSummary)}</p>
        </div>
      </div>

      <!-- TAB 2: Executive Fundamental Scorecard -->
      <div class="exec-pane" data-exec-pane="fundamentals">
        ${
          f.fk
            ? `<div class="exec-score-bar-card">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
                  <span class="exec-kicker">TEMEL SAĞLIK SKORU</span>
                  <strong class="mono change-up">${formatNumber(scoreNum, 1)} / 5,0 • ${escapeHtml(scoreVerdict)}</strong>
                </div>
                <div class="exec-score-track"><div class="exec-score-fill" style="width:${scorePct}%"></div></div>
              </div>
              <div class="exec-fund-grid">
                <div class="exec-fund-card">
                  <span class="exec-kicker">F/K (FİYAT / KAZANÇ) <span class="jargon-chip" role="button" tabindex="0" data-jargon="fk" aria-label="F/K nedir?">?</span></span>
                  <strong class="mono">${formatNumber(f.fk, 1)}x</strong>
                  <span class="inst-code">Yıllık kârına göre değerleme çarpanı</span>
                </div>
                <div class="exec-fund-card">
                  <span class="exec-kicker">PD / DD <span class="jargon-chip" role="button" tabindex="0" data-jargon="pddd" aria-label="PD/DD nedir?">?</span></span>
                  <strong class="mono">${formatNumber(f.pddd, 2)}x</strong>
                  <span class="inst-code">Defter değerine göre piyasa fiyatı</span>
                </div>
                <div class="exec-fund-card">
                  <span class="exec-kicker">ÖZSERMAYE KÂRLILIĞI (ROE) <span class="jargon-chip" role="button" tabindex="0" data-jargon="roe" aria-label="ROE nedir?">?</span></span>
                  <strong class="mono change-up">%${formatNumber(f.roe, 1)}</strong>
                  <span class="inst-code">Şirketin özsermaye üretim gücü</span>
                </div>
                <div class="exec-fund-card">
                  <span class="exec-kicker">TEMETTÜ VERİMİ</span>
                  <strong class="mono">%${formatNumber(f.temettu, 1)}</strong>
                  <span class="inst-code">Yıllık nakit kâr payı getirisi</span>
                </div>
                <div class="exec-fund-card">
                  <span class="exec-kicker">PİYASA DEĞERİ</span>
                  <strong class="mono">${formatNumber(f.mcapBn || 0, 0)} Milyar ₺</strong>
                  <span class="inst-code">Toplam borsa büyüklüğü</span>
                </div>
                <div class="exec-fund-card">
                  <span class="exec-kicker">GÜNLÜK LİKİDİTE</span>
                  <strong class="mono">${formatCompactVolume(d.turnoverTry || 0)} ₺</strong>
                  <span class="inst-code">${formatCompactVolume(d.volume)} adet el değiştirdi</span>
                </div>
              </div>`
            : `<div class="empty-state">Bu enstrüman için temel bilanço çarpanı bulunmuyor.</div>`
        }
      </div>

      <!-- TAB 3: Live 5-Level Buy / Sell Order Book Depth -->
      <div class="exec-pane" data-exec-pane="depth">
        ${
          ob
            ? `<div class="bist-depth-box">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                  <span class="exec-kicker">ALICI / SATICI GÜÇ DENGESİ</span>
                  <span class="mono" style="font-size:0.82rem;font-weight:700">
                    <span class="change-up">Alıcı %${ob.buyPressurePct}</span> • <span class="change-down">Satıcı %${ob.sellPressurePct}</span>
                  </span>
                </div>
                <div class="depth-pressure-bar">
                  <div class="depth-pressure-buy" style="width:${ob.buyPressurePct}%"></div>
                  <div class="depth-pressure-sell" style="width:${ob.sellPressurePct}%"></div>
                </div>
                <div class="depth-grid" style="margin-top:12px">
                  <div>
                    <div class="exec-depth-colhead change-up">
                      <span>ALIŞ KADEMESİ</span>
                      <span class="mono">${formatCompactVolume(ob.totalBidQty)} adet</span>
                    </div>
                    ${bidsHtml}
                  </div>
                  <div>
                    <div class="exec-depth-colhead change-down">
                      <span>SATIŞ KADEMESİ</span>
                      <span class="mono">${formatCompactVolume(ob.totalAskQty)} adet</span>
                    </div>
                    ${asksHtml}
                  </div>
                </div>
              </div>`
            : `<div class="empty-state">Kademe verisi yalnızca hisse senetleri için gösterilir.</div>`
        }
      </div>

      <!-- Sticky Executive Action Bar -->
      <div class="exec-action-bar">
        <button type="button" class="btn btn-primary" id="bistDrawerAddPfBtn">+ Portföye Ekle</button>
        <button type="button" class="btn" id="bistDrawerAskAiBtn">Ali Cahit Asistan →</button>
        <button type="button" class="btn" id="bistDrawerChartBtn">Grafik ↓</button>
      </div>
    `;

    // Wire clean 3-tab switching
    $('bistExecTabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-exec-tab]');
      if (!btn) return;
      const target = btn.dataset.execTab;
      bodyEl.querySelectorAll('[data-exec-tab]').forEach((b) => {
        const on = b.dataset.execTab === target;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      bodyEl.querySelectorAll('[data-exec-pane]').forEach((p) => {
        p.classList.toggle('active', p.dataset.execPane === target);
      });
    });

    $('bistDrawerAddPfBtn')?.addEventListener('click', () => {
      closeBistDetailDrawer();
      switchView('portfolio');
      setTimeout(() => {
        populatePortfolioAssetSelect();
        if ($('pfAsset')) $('pfAsset').value = symbol;
        syncPortfolioDefaultPrice();
        openPfAddCard();
        $('pfQty')?.focus();
      }, 80);
    });
    $('bistDrawerAskAiBtn')?.addEventListener('click', () => {
      closeBistDetailDrawer();
      state.advisorSymbol = symbol;
      state.advisorIntent = 'buy';
      if ($('advisorSymbol')) $('advisorSymbol').value = symbol;
      const chip = $('advisorIntentGroup')?.querySelector('[data-intent="buy"]');
      if (chip) setActiveChip($('advisorIntentGroup'), chip);
      switchView('advisor');
      runAliCahitAnalysis();
    });
    $('bistDrawerChartBtn')?.addEventListener('click', () => {
      closeBistDetailDrawer();
      $('bistChartPanel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  } catch {
    bodyEl.innerHTML = `<div class="empty-state">Hisse detayı şu an yüklenemedi.</div>`;
  }
}

function renderFundsTable() {
  const container = $('fundsAccordionList');
  if (!container || !state.tefasFunds.length) return;
  const amount = Math.max(100, Number($('fundCalcAmount')?.value) || 40000);
  const days = Math.max(1, Math.min(3650, Math.round(Number($('fundCalcDays')?.value) || 11)));
  const filter = state.tefasFilter || 'liquid';
  const onlyKatilim = $('fundCalcKatilim')?.value === 'katilim';

  if ($('tefasTableSub')) {
    $('tefasTableSub').textContent = `${formatTRY(amount, 0)} için ${days} günlük stopaj sonrası net kazanç — fona dokunarak 3D detayı aç`;
  }

  const list = state.tefasFunds.filter((f) => {
    if (onlyKatilim && !f.isKatilim) return false;
    if (filter === 'liquid') return f.sellValor <= 1 && f.risk <= 2;
    if (filter === 'ppf') return f.category === 'ppf';
    if (filter === 'katilim_ppf') return f.category === 'katilim_ppf';
    return true;
  });

  const rows = list
    .map((f) => {
      const dailyRate = Math.pow(1 + (Number(f.return1m) || 0) / 100, 1 / 30) - 1;
      const gross = amount * (Math.pow(1 + dailyRate, days) - 1);
      const stopajTax = gross * ((Number(f.stopajPct) || 0) / 100);
      const net = gross - stopajTax;
      const units = Math.floor(amount / Math.max(0.0001, f.unitPrice));
      return { f, gross, stopajTax, net, units };
    })
    .sort((a, b) => b.net - a.net);

  // Auto-expand top fund on first render so user immediately sees the 3D expandable card show
  if (!state.expandedFundCode && rows.length > 0) {
    state.expandedFundCode = rows[0].f.code;
  }

  container.innerHTML = rows
    .map(({ f, gross, stopajTax, net, units }) => {
      const valorTone = f.sellValor === 0 ? 'up' : f.sellValor === 1 ? 'gold' : 'down';
      const isExpanded = state.expandedFundCode === f.code;
      return `<article class="fund-3d-card ${isExpanded ? 'expanded' : ''}" data-fund-card="${escapeHtml(f.code)}">
        <button type="button" class="fund-3d-summary" data-toggle-fund="${escapeHtml(f.code)}" aria-expanded="${isExpanded ? 'true' : 'false'}">
          <div style="min-width:0;flex:1">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <strong class="mono" style="font-size:0.98rem">${escapeHtml(f.code)}</strong>
              <span class="tag ${valorTone}">${escapeHtml(f.valorTag)}</span>
              <span class="tag">Risk ${f.risk}/7</span>
            </div>
            <div class="inst-code" style="margin-top:3px">${escapeHtml(f.name)}</div>
          </div>
          <div style="text-align:right;flex-shrink:0">
            <div class="mono change-up" style="font-weight:800;font-size:0.98rem">+${escapeHtml(formatTRY(net, 2))}</div>
            <div class="inst-code mono">${escapeHtml(formatNumber(f.unitPrice, 4))} ₺ <span class="fund-3d-chevron">▾</span></div>
          </div>
        </button>
        <div class="fund-3d-detail">
          <div class="advisor-levels-grid" style="margin-top:10px">
            <div class="level-box"><span>1 Ay / 3 Ay / 1 Yıl</span><strong class="mono">%${formatNumber(f.return1m, 2)} / %${formatNumber(f.return3m, 1)} / %${formatNumber(f.return1y, 1)}</strong></div>
            <div class="level-box"><span>Alınacak Pay Adedi</span><strong class="mono">${formatNumber(units, 0)} pay</strong></div>
            <div class="level-box"><span>Brüt / Stopaj (%${formatNumber(f.stopajPct, 1)})</span><strong class="mono">+${formatTRY(gross, 2)} / -${formatTRY(stopajTax, 2)}</strong></div>
            <div class="level-box"><span>Valör Saati</span><strong class="mono">${escapeHtml(f.cutoffTime || '13:30')} öncesi T+${f.sellValor}</strong></div>
          </div>
          <p class="inst-code" style="margin:8px 0 10px">${escapeHtml(f.note || '')}</p>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="mini-btn" data-select-fund="${escapeHtml(f.code)}">Hesaplayıcıya Seç</button>
            <button type="button" class="mini-btn" data-fund-to-pf="${escapeHtml(f.code)}">+ Portföye Ekle</button>
            <button type="button" class="mini-btn" data-fav-fund="${escapeHtml(f.code)}">${
        state.favorites.includes(f.code) ? '★ Favori' : '☆ Favori'
      }</button>
            <a href="${escapeHtml(f.tefasUrl)}" target="_blank" rel="noopener noreferrer" class="mini-btn">TEFAS.gov.tr ↗</a>
          </div>
        </div>
      </article>`;
    })
    .join('');
}

// =========================================================================
// Unified Favorites (Gold + FX + BIST + TEFAS), Global Search, Calendar Digest & JSON Backup
// =========================================================================
function toggleUniversalFavorite(code) {
  if (!code) return;
  const idx = state.favorites.indexOf(code);
  if (idx >= 0) {
    state.favorites.splice(idx, 1);
    showToast(`${code} favorilerden çıkarıldı.`);
  } else {
    state.favorites.push(code);
    showToast(`${code} favorilere eklendi ★`, 'up');
  }
  saveJson(STORAGE_KEYS.favorites, state.favorites);
  if (state.activeDrawerSymbol === code && $('bistDrawerFavBtn')) {
    const on = state.favorites.includes(code);
    $('bistDrawerFavBtn').textContent = on ? '★' : '☆';
    $('bistDrawerFavBtn').style.color = on ? '#ebc85b' : '';
  }
  renderUnifiedFavoritesStrip();
  if (state.view === 'funds') renderFundsTable();
}

function renderUnifiedFavoritesStrip() {
  const strip = $('unifiedFavoritesStrip');
  if (!strip) return;
  if (state.marketFilter !== 'fav') {
    strip.classList.add('hidden');
    return;
  }
  const bistFavs = (state.bist?.stocks || []).filter((s) => state.favorites.includes(s.id));
  const fundFavs = (state.tefasFunds || []).filter((f) => state.favorites.includes(f.code));
  if (!bistFavs.length && !fundFavs.length) {
    strip.classList.remove('hidden');
    strip.innerHTML = `<div class="inst-code" style="padding:4px 0">BIST hisselerini veya TEFAS fonlarını ☆ yıldızlayarak burada Altın & Döviz ile birlikte takip edebilirsin.</div>`;
    return;
  }
  strip.classList.remove('hidden');
  const cards = [
    ...bistFavs.map(
      (s) => `<button type="button" class="mini-btn" style="justify-content:space-between;display:flex;padding:10px 12px" data-u-bist="${escapeHtml(
        s.id
      )}"><span><strong>${escapeHtml(s.id)}</strong> <small>(BIST)</small></span><span class="mono ${
        s.changePct >= 0 ? 'change-up' : 'change-down'
      }">${formatTRY(s.price, 2)} (${formatPct(s.changePct)})</span></button>`
    ),
    ...fundFavs.map(
      (f) => `<button type="button" class="mini-btn" style="justify-content:space-between;display:flex;padding:10px 12px" data-u-fund="${escapeHtml(
        f.code
      )}"><span><strong>${escapeHtml(f.code)}</strong> <small>(TEFAS)</small></span><span class="mono change-up">%${formatNumber(
        f.return1m,
        2
      )}/ay</span></button>`
    )
  ].join('');
  strip.innerHTML = `<div class="exec-kicker">BIST & TEFAS FAVORİLERİM</div><div class="fav-chips-grid">${cards}</div>`;
}

async function loadDailyDigestAndCalendar() {
  try {
    const res = await fetch('/api/calendar?limit=6', { cache: 'no-store' });
    if (res.ok) state.calendar = await res.json();
  } catch {
    // ignore
  }
  renderDailyDigest();
}

function renderDailyDigest() {
  const sumEl = $('dailyDigestSummary');
  const bodyEl = $('dailyDigestBody');
  if (!sumEl || !bodyEl) return;

  const stocks = state.bist?.stocks || [];
  const topStock = [...stocks].sort((a, b) => (b.changePct || 0) - (a.changePct || 0))[0];
  const nextEv = state.calendar?.nextCritical;

  sumEl.innerHTML = `
    <span class="tag gold">Günün Özeti</span>
    ${
      topStock
        ? `<span class="tag up mono">BIST Lider: ${escapeHtml(topStock.id)} ${formatPct(topStock.changePct)}</span>`
        : ''
    }
    ${
      nextEv
        ? `<span class="tag mono">${escapeHtml(nextEv.title)} • ${escapeHtml(nextEv.countdownLabel)}</span>`
        : '<span class="inst-code">Ekonomik Takvim & Liderler</span>'
    }
  `;

  const events = state.calendar?.events || [];
  const eventsHtml = events
    .map(
      (ev) => `<div class="cal-item">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
          <span class="tag ${ev.region === 'TR' ? 'gold' : 'up'}">${escapeHtml(ev.region)} • ${escapeHtml(ev.date)} ${escapeHtml(ev.time)}</span>
          <strong class="mono" style="font-size:0.76rem;color:var(--gold,#ebc85b)">${escapeHtml(ev.countdownLabel)}</strong>
        </div>
        <div style="font-weight:700;font-size:0.86rem;margin-top:4px">${escapeHtml(ev.title)}</div>
        <div class="inst-code" style="margin-top:2px">${escapeHtml(ev.effect)}</div>
      </div>`
    )
    .join('');

  bodyEl.innerHTML = `
    <div style="margin-top:10px">
      <div class="exec-kicker">KRİTİK EKONOMİK TAKVİM (TCMB • TÜİK • FED • ABD)</div>
      <div class="cal-grid">${eventsHtml || '<div class="inst-code">Yaklaşan kritik veri bulunamadı.</div>'}</div>
    </div>
  `;
}

function openGlobalSearch() {
  const backdrop = $('globalSearchBackdrop');
  if (!backdrop) return;
  if (!state.tefasLoaded) {
    loadTefasFunds().then(() => renderGlobalSearchResults($('globalSearchInput')?.value || ''));
  }
  backdrop.classList.add('open');
  backdrop.setAttribute('aria-hidden', 'false');
  renderGlobalSearchResults($('globalSearchInput')?.value || '');
  setTimeout(() => $('globalSearchInput')?.focus(), 60);
}

function closeGlobalSearch() {
  const backdrop = $('globalSearchBackdrop');
  if (!backdrop) return;
  backdrop.classList.remove('open');
  backdrop.setAttribute('aria-hidden', 'true');
}

function renderGlobalSearchResults(rawQuery) {
  const box = $('globalSearchResults');
  if (!box) return;
  const qNorm = normalizeTr(rawQuery);
  const results = [];

  // 1. Gold & FX
  for (const q of state.quotes || []) {
    const hay = normalizeTr(`${q.id} ${q.name} ${q.shortName} altin doviz dolar euro`);
    if (!qNorm || hay.includes(qNorm)) {
      results.push({
        type: 'market',
        code: q.id,
        name: q.name,
        badge: q.category === 'fx' ? 'Döviz' : 'Altın',
        priceText: formatCurrency(q.sell, q.currency, q.decimals),
        subText: formatPct(q.changePct),
        tone: q.changePct >= 0 ? 'change-up' : 'change-down'
      });
    }
  }

  // 2. BIST 50+ (using Turkish fuzzy matcher)
  const bistMatches = qNorm ? matchBistStocks(state.bist?.stocks || [], rawQuery).slice(0, 8) : (state.bist?.stocks || []).slice(0, 4);
  for (const s of bistMatches) {
    results.push({
      type: 'bist',
      code: s.id,
      name: s.name,
      badge: `BIST • ${s.sector}`,
      priceText: formatTRY(s.price, 2),
      subText: formatPct(s.changePct),
      tone: s.changePct >= 0 ? 'change-up' : 'change-down'
    });
  }

  // 3. TEFAS Funds
  for (const f of state.tefasFunds || []) {
    const hay = normalizeTr(`${f.code} ${f.name} ${f.categoryLabel} fon tefas para piyasasi ppf katilim`);
    if (!qNorm || hay.includes(qNorm)) {
      results.push({
        type: 'fund',
        code: f.code,
        name: f.name,
        badge: `TEFAS • ${f.valorTag}`,
        priceText: `${formatNumber(f.unitPrice, 4)} ₺`,
        subText: `%${formatNumber(f.return1m, 2)} / ay`,
        tone: 'change-up'
      });
    }
  }

  const sliced = results.slice(0, 14);
  if (!sliced.length) {
    box.innerHTML = `<div class="empty-state" style="padding:18px">"${escapeHtml(rawQuery)}" için sonuç bulunamadı.</div>`;
    return;
  }

  box.innerHTML = sliced
    .map(
      (r) => `<button type="button" class="bist-search-item" data-gs-type="${r.type}" data-gs-code="${escapeHtml(r.code)}">
        <div style="min-width:0">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <strong class="mono">${escapeHtml(r.code)}</strong>
            <span class="tag">${escapeHtml(r.badge)}</span>
          </div>
          <div class="inst-code">${escapeHtml(r.name)}</div>
        </div>
        <div style="text-align:right;flex-shrink:0">
          <div class="mono" style="font-weight:700">${escapeHtml(r.priceText)}</div>
          <div class="mono ${r.tone}" style="font-size:0.76rem;font-weight:700">${escapeHtml(r.subText)}</div>
        </div>
      </button>`
    )
    .join('');
}

// =========================================================================
// M1: Multi-Tier Capital Scale, Pulse Command Card, Planner & Jargon Glossary
// =========================================================================
const JARGON_GLOSSARY = {
  bsmv: {
    title: '%0,2 BSMV (Kambiyo & Altın İşlem Vergisi)',
    desc: "Türkiye'de banka veya yetkili kurumlardan döviz ve kaydi/fiziki altın alırken devlete ödenen binde 2 işlem vergisidir. Satışta (TL'ye dönüşte) alınmaz.",
    example: (amt) =>
      `${formatTRY(amt, 0)} altın veya döviz alımında %0,2 BSMV tam ${formatTRY(amt * BSMV_RATE, 2)} tutar.`
  },
  makas: {
    title: 'Makas (Alış – Satış Fiyat Farkı)',
    desc: 'Bir varlığın alış ve satış fiyatı arasındaki farktır. Makas ne kadar darsa al-sat maliyetin o kadar düşük olur.',
    example: (amt) =>
      `${formatTRY(amt, 0)} işlemde %1,40 banka makası yaklaşık ${formatTRY(computeSpreadCostTry(amt, 1.4), 0)} maliyet oluşturur; dar makaslı kanal seçerek bu farkı azaltabilirsin.`
  },
  stopaj: {
    title: 'Stopaj (%17,5 Gelir Vergisi Kesintisi)',
    desc: 'TEFAS para piyasası / borçlanma fonu ve TL mevduat kazancından otomatik kesilen gelir vergisidir. Net kazanç hesabı bu vergiyi düşer.',
    example: (amt) => {
      const gross = amt * 0.032;
      const tax = gross * 0.175;
      return `${formatTRY(amt, 0)} ile 30 günde ${formatTRY(gross, 0)} brüt fon kazancından ${formatTRY(tax, 0)} stopaj kesilir; eline net ${formatTRY(gross - tax, 0)} geçer.`;
    }
  },
  valor: {
    title: 'Valör (T+0 Aynı Gün / T+1 Ertesi İş Günü)',
    desc: 'Fon alım veya satım emrinin nakde dönüşme süresidir. T+0 fonlarda paran aynı iş günü hesabına geçer; T+1 fonlarda 1 iş günü sonra geçer.',
    example: (amt) =>
      `${formatTRY(amt, 0)} nakdini 13:30 öncesi T+0 likit fonda değerlendirirsen acil ihtiyaçta aynı gün bozup kullanabilirsin.`
  },
  fk: {
    title: 'F/K (Fiyat / Kazanç Oranı)',
    desc: 'Hisse fiyatının şirketin yıllık net kârına oranıdır. Şirketin mevcut kârıyla kendi piyasa değerini kaç yılda amorti edebileceğini gösterir.',
    example: (amt) =>
      `F/K'sı 6x olan kârlı bir şirkete ${formatTRY(amt, 0)} yatırdığında, sektör ortalamasına göre daha makul bir değerleme çarpanı ödemiş olursun.`
  },
  pddd: {
    title: 'PD/DD (Piyasa Değeri / Defter Değeri)',
    desc: 'Şirketin borsa değerinin özsermayesine oranıdır. 1,0x altı hissenin muhasebe özsermayesinin altında fiyatlandığına işaret eder.',
    example: (amt) =>
      `PD/DD'si 1,2x olan bir hissede ${formatTRY(amt, 0)} yatırım, şirketin özsermayesinin %20 üzerinde fiyatlandığını gösterir.`
  },
  roe: {
    title: 'ROE (Özsermaye Kârlılığı)',
    desc: 'Şirketin kendi özsermayesiyle yılda yüzde kaç kâr ürettiğini gösterir. Enflasyonun üzerindeki istikrarlı ROE güçlü şirket işaretidir.',
    example: (amt) =>
      `%35 ROE ile çalışan bir şirkette özsermaye her yıl büyür; ${formatTRY(amt, 0)} uzun vadeli yatırımda bileşik etki yaratır.`
  },
  avgcost: {
    title: 'Ağırlıklı Ortalama Maliyet',
    desc: 'Farklı tarihlerde ve fiyatlarda yaptığın tüm alımların toplam maliyetinin toplam miktara bölünmesiyle oluşan gerçek birim maliyetindir.',
    example: (amt) =>
      `${formatTRY(amt, 0)} tutarı iki farklı günde bölerek aldığında, kâr/zararın bu iki alımın ağırlıklı ortalamasına göre hesaplanır.`
  },
  rsi: {
    title: 'RSI (Göreceli Güç Endeksi)',
    desc: '0 ile 100 arasında fiyat ivmesini ölçer. 70 üzeri aşırı alım (ısınma), 30 altı aşırı satım (tepki bölgesi) olarak izlenir.',
    example: (amt) =>
      `RSI 75 üzerindeyken ${formatTRY(amt, 0)} tek seferde girmek yerine kademeli alım planlamak riskini azaltır.`
  },
  dca: {
    title: 'DCA (Kademeli / Düzenli Alım)',
    desc: 'Tüm parayı tek günde yatırmak yerine belirli aralıklarla parça parça alım yaparak fiyat dalgalanmalarını dengeleme yöntemidir.',
    example: (amt) =>
      `${formatTRY(amt, 0)} tutarı 4 eşit parçada (${formatTRY(amt / 4, 0)}) kademeli almak, tepeden yakalanma riskini ciddi ölçüde düşürür.`
  }
};

function openJargonModal(key) {
  const entry = JARGON_GLOSSARY[key];
  const backdrop = $('jargonBackdrop');
  if (!entry || !backdrop) return;
  const amt = normalizeCapitalTier(state.capitalTierTry);
  if ($('jargonModalTitle')) $('jargonModalTitle').textContent = entry.title;
  if ($('jargonModalDesc')) $('jargonModalDesc').textContent = entry.desc;
  if ($('jargonModalExample')) {
    $('jargonModalExample').innerHTML = `<span class="exec-kicker" style="margin-bottom:4px">SENİN TUTARINLA ÖRNEK (${formatTRY(
      amt,
      0
    )})</span><div>${escapeHtml(entry.example(amt))}</div>`;
  }
  backdrop.classList.add('open');
  backdrop.setAttribute('aria-hidden', 'false');
}

function closeJargonModal() {
  const backdrop = $('jargonBackdrop');
  if (!backdrop) return;
  backdrop.classList.remove('open');
  backdrop.setAttribute('aria-hidden', 'true');
}

function syncCapitalTierUi({ skipHeroInput = false, skipPlannerInput = false, skipBankInput = false } = {}) {
  const amt = normalizeCapitalTier(state.capitalTierTry);

  if ($('capitalTierLabel')) {
    $('capitalTierLabel').textContent = `${formatTRY(amt, 0)} • Tüm Enstrümanlar`;
  }

  // Sync chip active state on both #capitalTierGroup and #bankTierGroup
  const syncGroup = (groupId, attr) => {
    const grp = $(groupId);
    if (!grp) return;
    grp.querySelectorAll('button').forEach((btn) => {
      const isMatch = Number(btn.getAttribute(attr)) === amt;
      btn.classList.toggle('active', isMatch);
      btn.setAttribute('aria-pressed', String(isMatch));
    });
  };
  syncGroup('capitalTierGroup', 'data-capital-tier');
  syncGroup('bankTierGroup', 'data-bank-tier');

  if (!skipHeroInput && $('heroCapitalInput')) {
    $('heroCapitalInput').value = String(Math.round(amt));
  }
  if (!skipPlannerInput && $('plannerAmount')) {
    $('plannerAmount').value = String(Math.round(amt));
  }
  if (!skipBankInput && $('bankAmountInput')) {
    $('bankAmountInput').value = String(Math.round(amt));
  }
}

function setCapitalTier(amountTry, opts = {}) {
  const safeAmt = normalizeCapitalTier(amountTry);
  state.capitalTierTry = safeAmt;
  saveJson(STORAGE_KEYS.capitalTier, safeAmt);
  syncCapitalTierUi(opts);
  renderPulseCommandCard();
  renderCapitalPlanner();
  renderOpportunityRadar();
  if (state.banksByAsset[state.bankAsset]) {
    renderBanksView();
  }
}

function applyUiDensity(mode, { persist = true } = {}) {
  const normalized = mode === 'summary' ? 'summary' : 'detail';
  state.uiDensity = normalized;
  if (persist) saveJson(STORAGE_KEYS.uiDensity, normalized);
  document.body.classList.toggle('ui-compact', normalized === 'summary');
  const grp = $('uiDensityGroup');
  if (grp) {
    grp.querySelectorAll('[data-ui-density]').forEach((btn) => {
      const active = btn.dataset.uiDensity === normalized;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }
}

function togglePrivacyMask(force = null, { persist = true } = {}) {
  const next = typeof force === 'boolean' ? force : !state.privacyMask;
  state.privacyMask = next;
  if (persist) saveJson(STORAGE_KEYS.privacyMask, next);

  [$('privacyMaskBtn'), $('pfPrivacyMaskBtn')].forEach((btn) => {
    if (!btn) return;
    btn.classList.toggle('active', next);
    btn.setAttribute('aria-pressed', String(next));
    btn.textContent = next ? 'Göster' : 'Gizle';
  });

  renderPulseCommandCard();
  renderPortfolio();
}

function renderPulseCommandCard() {
  const pfValEl = $('pulsePortfolioVal');
  const pfSubEl = $('pulsePortfolioSub');
  const spValEl = $('pulseSpreadVal');
  const spSubEl = $('pulseSpreadSub');
  const mvValEl = $('pulseTopMoverVal');
  const mvSubEl = $('pulseTopMoverSub');
  if (!pfValEl || !spValEl || !mvValEl) return;

  const amt = normalizeCapitalTier(state.capitalTierTry);
  const masked = Boolean(state.privacyMask);

  // 1. Portföy Özeti (surgical textContent)
  if (state.portfolioTx.length > 0) {
    const { summary } = calculatePortfolio(state.portfolioTx, getAllPortfolioQuotesMap(), state.pfValuationMode);
    pfValEl.textContent = masked ? '•••• ₺' : formatTRY(summary.totalValue, 0);
    const dayPrefix = summary.totalDayChange >= 0 ? '+' : '';
    pfSubEl.textContent = masked
      ? `Günlük: •••• ₺ (${formatPct(summary.totalUnrealizedPnlPct)})`
      : `Bugün: ${dayPrefix}${formatTRY(summary.totalDayChange, 0)} • K/Z: ${formatPct(summary.totalUnrealizedPnlPct)}`;
  } else {
    pfValEl.textContent = 'Sepet Henüz Boş';
    pfSubEl.textContent = `${formatTRY(amt, 0)} için aşağıdan enstrümanları karşılaştır`;
  }

  // 2. Doğru Kanal Avantajı (surgical textContent)
  const asset = state.radarAsset || 'GRAM24';
  const quote = state.quotesMap[asset];
  const bankSnap = state.banksByAsset[asset];
  if (quote && bankSnap?.banks?.length) {
    const banks = bankSnap.banks;
    const prefBank = banks.find((b) => b.id === state.preferredBank) || banks[0];
    const bestSell = Math.min(quote.sell, ...banks.map((b) => b.sell * (1 + BSMV_RATE)));
    const prefSell = prefBank ? prefBank.sell * (1 + BSMV_RATE) : quote.sell * 1.015;
    const diffTry = bestSell > 0 ? Math.max(0, (amt / bestSell) * (prefSell - bestSell)) : 0;
    spValEl.textContent = `+${formatTRY(diffTry, 0)}`;
    spSubEl.textContent = `${formatTRY(amt, 0)} ${quote.shortName || asset} alımında kanal farkı`;
  } else {
    const estDiff = computeSpreadCostTry(amt, 1.25);
    spValEl.textContent = `~${formatTRY(estDiff, 0)}`;
    spSubEl.textContent = `${formatTRY(amt, 0)} işlemde tahmini makas etkisi`;
  }

  // 3. Günün En Güçlü Hareketi (surgical textContent)
  let topMover = null;
  for (const q of state.quotes) {
    if (!topMover || Math.abs(q.changePct || 0) > Math.abs(topMover.changePct || 0)) {
      topMover = { name: q.shortName || q.name, pct: Number(q.changePct || 0), price: formatCurrency(q.sell, q.currency, q.decimals) };
    }
  }
  for (const s of state.bist?.stocks || []) {
    if (!topMover || Math.abs(s.changePct || 0) > Math.abs(topMover.changePct || 0)) {
      topMover = { name: s.id, pct: Number(s.changePct || 0), price: formatTRY(s.price, 2) };
    }
  }
  if (topMover) {
    mvValEl.textContent = `${topMover.name} ${formatPct(topMover.pct)}`;
    mvValEl.className = `pulse-kpi-val mono ${topMover.pct >= 0 ? 'change-up' : 'change-down'}`;
    mvSubEl.textContent = `Canlı fiyat: ${topMover.price}`;
  }
}

function renderCapitalPlanner() {
  const out = $('plannerResult');
  if (!out) return;

  const amt = normalizeCapitalTier(state.capitalTierTry);
  const topPpf = (state.tefasFunds || []).find((f) => Number(f.return1m) > 0);
  const ppfMonthlyReturnPct = topPpf ? Number(topPpf.return1m) : 3.2;

  let depositAnnualRatePct = 39;
  if (depositRatesMap && depositRatesMap.size > 0) {
    const rates = [...depositRatesMap.values()]
      .map((b) => Number(b.welcomeRate || b.standardRate || 0))
      .filter((r) => Number.isFinite(r) && r > 0);
    if (rates.length) {
      depositAnnualRatePct = Number((rates.reduce((a, b) => a + b, 0) / rates.length).toFixed(1));
    }
  }

  const bankSnap = state.banksByAsset[state.radarAsset || 'GRAM24'];
  const avgBankSpreadPct =
    bankSnap?.banks?.length > 0
      ? bankSnap.banks.reduce((s, b) => s + Number(b.spreadPct || 0), 0) / bankSnap.banks.length
      : 1.4;

  const plan = simulateCapitalPlan({
    amountTry: amt,
    riskProfile: state.plannerRisk,
    horizonDays: state.plannerHorizon,
    quotesMap: getAllPortfolioQuotesMap(),
    ppfMonthlyReturnPct,
    depositAnnualRatePct,
    avgBankSpreadPct
  });

  const bucketColors = {
    gold: '#c9a23f',
    ppf: '#16c784',
    bist: '#3b82f6',
    fx: '#f59e0b'
  };

  const rec = plan.recommendedInstrument;
  const recUnitStr =
    rec && rec.units !== null && Number.isFinite(rec.units)
      ? ` • ≈ ${formatNumber(rec.units, rec.id === 'gold' ? 3 : rec.id === 'fx' ? 2 : 0)} ${escapeHtml(rec.unitLabel)}`
      : '';

  const compareCardsHtml = (plan.instrumentComparison || [])
    .map((item) => {
      const unitInfo =
        item.units !== null && Number.isFinite(item.units)
          ? `≈ ${formatNumber(item.units, item.id === 'gold' ? 3 : item.id === 'fx' ? 2 : 0)} ${escapeHtml(item.unitLabel)}`
          : `${formatTRY(plan.totalTry, 0)} tutar`;
      return `<div class="instrument-compare-card ${item.isRecommended ? 'is-rec' : ''}">
        <div class="instrument-compare-top">
          <span class="instrument-compare-name">${escapeHtml(item.label)}</span>
          <span class="tag ${item.isRecommended ? 'up' : ''}">${item.isRecommended ? '★ Öne Çıkan' : escapeHtml(item.tag)}</span>
        </div>
        <strong class="instrument-compare-gain mono">+${formatTRY(item.estNetReturnTry, 0)}</strong>
        <div class="instrument-compare-meta mono">Sonuç: ${formatTRY(item.estFinalTry, 0)} (+%${formatNumber(item.estReturnPct, 1)}) • ${unitInfo}</div>
        <div class="instrument-compare-meta">${escapeHtml(item.note)}</div>
      </div>`;
    })
    .join('');

  const barHtml = plan.buckets
    .filter((b) => b.weightPct > 0)
    .map(
      (b) =>
        `<div class="alloc-seg" style="width:${b.weightPct}%;background:${bucketColors[b.id] || '#94a3b8'}" title="${escapeHtml(
          b.label
        )}: %${b.weightPct}"></div>`
    )
    .join('');

  const rowsHtml = plan.buckets
    .filter((b) => b.weightPct > 0)
    .map((b) => {
      const unitStr =
        b.units !== null && Number.isFinite(b.units)
          ? `≈ ${formatNumber(b.units, b.id === 'gold' ? 3 : b.id === 'fx' ? 2 : 0)} ${escapeHtml(b.unitLabel)}`
          : `BIST pay dağılımı`;
      return `<div class="planner-bucket-row">
        <div style="min-width:0">
          <div style="display:flex;align-items:center;gap:6px">
            <i class="legend-dot" style="background:${bucketColors[b.id] || '#94a3b8'}"></i>
            <strong>${escapeHtml(b.label)}</strong>
            <span class="tag">%${b.weightPct}</span>
          </div>
          <div class="inst-code mono" style="margin-top:2px">${unitStr}</div>
        </div>
        <div style="text-align:right;flex-shrink:0">
          <div class="mono" style="font-weight:800">${formatTRY(b.amountTry, 0)}</div>
          <div class="inst-code mono change-up">+${formatTRY(b.estReturnTry, 0)} net</div>
        </div>
      </div>`;
    })
    .join('');

  out.innerHTML = `
    ${
      rec
        ? `<div class="instrument-rec-banner">
      <div class="instrument-rec-main">
        <span class="instrument-rec-kicker">★ ${formatTRY(plan.totalTry, 0)} • ${plan.horizonDays} GÜN • ${escapeHtml(plan.strategyLabel.toUpperCase())}</span>
        <div class="instrument-rec-title">Öne Çıkan Enstrüman: ${escapeHtml(rec.label)} (+${formatTRY(rec.estNetReturnTry, 0)} tahmini net${recUnitStr})</div>
        <div class="instrument-rec-sub">${escapeHtml(rec.note)}</div>
      </div>
    </div>`
        : ''
    }
    <div class="planner-section-label">1. Tek Enstrüman Karşılaştırması (${formatTRY(plan.totalTry, 0)} • ${plan.horizonDays} Gün)</div>
    <div class="instrument-compare-grid">${compareCardsHtml}</div>

    <div class="planner-section-label">2. Riski Dağıtan Önerilen Karma Sepet (${escapeHtml(plan.strategyLabel)})</div>
    <div class="alloc-bar">${barHtml}</div>
    <div class="planner-summary-strip">
      <div class="planner-stat-box">
        <span class="kpi-label">Karma Sepet ${plan.horizonDays} Gün Net</span>
        <strong class="mono change-up">+${formatTRY(plan.estimatedNetReturnTry, 0)}</strong>
        <span class="inst-code">Stopaj sonrası tahmini toplam: ${formatTRY(plan.estimatedFinalTry, 0)}</span>
      </div>
      <div class="planner-stat-box">
        <span class="kpi-label">BSMV (%0,2) Maliyeti <span class="jargon-chip" role="button" tabindex="0" data-jargon="bsmv" aria-label="BSMV nedir?">?</span></span>
        <strong class="mono">${formatTRY(plan.bsmvCostTry, 2)}</strong>
        <span class="inst-code">Altın & döviz dilimi vergisi</span>
      </div>
      <div class="planner-stat-box">
        <span class="kpi-label">Tahmini Banka Makası <span class="jargon-chip" role="button" tabindex="0" data-jargon="makas" aria-label="Makas nedir?">?</span></span>
        <strong class="mono change-down">${formatTRY(plan.bankSpreadCostTry, 0)}</strong>
        <span class="inst-code">Ort. %${formatNumber(avgBankSpreadPct, 2)} makas bazlı</span>
      </div>
    </div>
    <div class="planner-buckets-grid">${rowsHtml}</div>
    <div class="planner-tier-note"><strong>${escapeHtml(plan.strategyLabel)}:</strong> ${escapeHtml(plan.strategyNote)}</div>
    <p class="planner-disclaimer">
      * İster 1.000 ₺ ister 5.000.000 ₺ olsun tüm tutarlar aynı canlı fiyat ve 2026 %17,5 stopaj verisiyle eşit şeffaflıkta hesaplanır; SPK kapsamında yatırım tavsiyesi değildir.
    </p>
  `;
}

function exportPortfolioBackupJson() {
  const payload = {
    app: 'piyasa-radar-pwa',
    exportedAt: new Date().toISOString(),
    portfolioTx: state.portfolioTx,
    customAssets: state.customAssets,
    alerts: state.alerts,
    favorites: state.favorites,
    pfGoalTry: state.pfGoalTry,
    capitalTierTry: state.capitalTierTry,
    uiDensity: state.uiDensity,
    privacyMask: state.privacyMask
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `piyasa-radar-yedek-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  showToast('Portföy, tutar tercihi, favoriler ve alarmlar JSON olarak yedeklendi.', 'up');
}

function importPortfolioBackupJson(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(String(reader.result || '{}'));
      if (Array.isArray(data.customAssets)) {
        state.customAssets = data.customAssets;
        saveJson(STORAGE_KEYS.customAssets, state.customAssets);
        populatePortfolioAssetSelect();
      }
      if (Array.isArray(data.portfolioTx)) {
        state.portfolioTx = data.portfolioTx;
        saveJson(STORAGE_KEYS.portfolio, state.portfolioTx);
      }
      if (Array.isArray(data.alerts)) {
        state.alerts = data.alerts;
        saveJson(STORAGE_KEYS.alerts, state.alerts);
      }
      if (Array.isArray(data.favorites)) {
        state.favorites = data.favorites;
        saveJson(STORAGE_KEYS.favorites, state.favorites);
      }
      if (typeof data.pfGoalTry !== 'boolean' && Number.isFinite(Number(data.pfGoalTry)) && Number(data.pfGoalTry) > 0) {
        state.pfGoalTry = Number(data.pfGoalTry);
        saveJson(STORAGE_KEYS.portfolioGoal, state.pfGoalTry);
      }
      if (typeof data.capitalTierTry !== 'boolean' && Number.isFinite(Number(data.capitalTierTry)) && Number(data.capitalTierTry) >= 100) {
        setCapitalTier(Number(data.capitalTierTry));
      }
      if (data.uiDensity === 'summary' || data.uiDensity === 'detail') {
        applyUiDensity(data.uiDensity);
      }
      if (typeof data.privacyMask === 'boolean') {
        togglePrivacyMask(data.privacyMask);
      }
      renderPortfolio();
      renderPulseCommandCard();
      updateAlertsBadge();
      showToast('JSON yedeği başarıyla geri yüklendi!', 'up');
    } catch {
      showToast('Geçersiz yedek dosyası.', 'down');
    }
  };
  reader.readAsText(file);
}

// ===================== Hesap & Bulut Senkronu =====================
function buildLocalDoc() {
  return {
    portfolio: state.portfolioTx,
    customAssets: state.customAssets,
    goal: state.pfGoalTry
  };
}

function setCloudStatus(status, detail = '') {
  cloudStatus = status;
  const user = getCloudUser();
  const btn = $('pfAccountBtn');
  const line = $('pfSyncStatus');
  if (btn) btn.textContent = user ? `☁ ${user.email.split('@')[0]}` : '☁ Giriş yap';
  if (line) {
    line.textContent = !user
      ? isCloudConfigured()
        ? 'Veriler şu an sadece bu cihazda. Giriş yapınca telefon ve bilgisayardan aynı portföye erişirsin.'
        : 'Veriler bu cihazda saklanıyor. Hesap ile çoklu cihaz senkronu kurulum sonrası açılacak.'
      : status === 'syncing'
        ? 'Senkronlanıyor...'
        : status === 'error'
          ? `Senkron hatası: ${detail || 'bağlantı yok'} — tekrar denenecek (veriler bu cihazda güvende).`
          : `✓ Her cihazdan erişilebilir • ${user.email}${detail ? ` • ${detail}` : ''}`;
    line.classList.toggle('pf-sync-error', status === 'error');
  }
  renderAccountDialog();
}

function applyCloudDoc(doc) {
  cloudApplying = true;
  try {
    state.portfolioTx = Array.isArray(doc.portfolio) ? doc.portfolio : [];
    state.customAssets = Array.isArray(doc.customAssets) ? doc.customAssets : [];
    if (Number.isFinite(Number(doc.goal)) && Number(doc.goal) > 0) state.pfGoalTry = Number(doc.goal);
    saveJson(STORAGE_KEYS.portfolio, state.portfolioTx);
    saveJson(STORAGE_KEYS.customAssets, state.customAssets);
    saveJson(STORAGE_KEYS.portfolioGoal, state.pfGoalTry);
  } finally {
    cloudApplying = false;
  }
  state.pfEditingTxId = null;
  state.pfExpandedAsset = null;
  populatePortfolioAssetSelect();
  renderPortfolio();
}

function scheduleCloudPush() {
  if (!getCloudUser() || !isCloudConfigured()) return;
  setSyncMeta({ ...getSyncMeta(), dirty: true });
  clearTimeout(cloudPushTimer);
  cloudPushTimer = setTimeout(pushLocalToCloud, 1200);
}

async function pushLocalToCloud() {
  if (!getCloudUser() || cloudBusy) return;
  cloudBusy = true;
  setCloudStatus('syncing');
  try {
    const t = await pushCloudDoc(buildLocalDoc());
    setSyncMeta({ lastSync: t, dirty: false });
    setCloudStatus('synced', 'az önce kaydedildi');
  } catch (err) {
    setCloudStatus('error', err.message);
  } finally {
    cloudBusy = false;
  }
}

async function reconcileWithCloud({ initial = false } = {}) {
  if (!getCloudUser() || !isCloudConfigured() || cloudBusy) return;
  cloudBusy = true;
  setCloudStatus('syncing');
  try {
    const cloud = await pullCloudDoc();
    const meta = getSyncMeta();
    const local = buildLocalDoc();
    const localHas = local.portfolio.length > 0 || local.customAssets.length > 0;
    const cloudHas = Boolean(cloud && ((cloud.data.portfolio || []).length || (cloud.data.customAssets || []).length));
    let note = '';
    if (!cloud || (!cloudHas && localHas)) {
      const t = await pushCloudDoc(local);
      setSyncMeta({ lastSync: t, dirty: false });
      note = localHas ? 'cihazdaki portföy hesaba aktarıldı' : '';
    } else if (initial && !meta.lastSync) {
      if (!localHas) {
        applyCloudDoc(cloud.data);
        setSyncMeta({ lastSync: cloud.updatedAt, dirty: false });
        note = 'portföyün yüklendi';
      } else {
        const merged = mergeDocs(local, cloud.data);
        applyCloudDoc(merged);
        const t = await pushCloudDoc(merged);
        setSyncMeta({ lastSync: t, dirty: false });
        note = 'cihaz ve hesap verileri birleştirildi';
      }
    } else if (meta.dirty) {
      const t = await pushCloudDoc(local);
      setSyncMeta({ lastSync: t, dirty: false });
    } else if (Date.parse(cloud.updatedAt) > Date.parse(meta.lastSync || 0)) {
      applyCloudDoc(cloud.data);
      setSyncMeta({ lastSync: cloud.updatedAt, dirty: false });
      note = 'güncel portföy yüklendi';
    }
    setCloudStatus('synced', note);
  } catch (err) {
    setCloudStatus('error', err.message);
  } finally {
    cloudBusy = false;
  }
}

function renderAccountDialog() {
  const user = getCloudUser();
  const info = $('accountInfo');
  if (!info) return;
  $('accountAuthBox')?.classList.toggle('hidden', Boolean(user) || !isCloudConfigured());
  $('accountUserBox')?.classList.toggle('hidden', !user);
  info.textContent = !isCloudConfigured()
    ? 'Hesap sistemi kurulum sonrası aktif olacak. O zamana kadar portföyün bu cihazda saklanır.'
    : user
      ? `${user.email} ile giriş yaptın. Portföyün telefon ve bilgisayarda aynı.`
      : 'E-posta ve şifreyle giriş yap. Portföyün hesabına kaydolur, telefon ve bilgisayardan aynı veriye ulaşırsın.';
}

function setAccountMsg(text, tone = '') {
  const el = $('accountMsg');
  if (!el) return;
  el.textContent = text;
  el.className = `inst-code ${tone === 'error' ? 'pf-sync-error' : ''}`;
}

function bindAccount() {
  const dlg = $('accountDialog');
  $('pfHomeStrip')?.addEventListener('click', (e) => {
    e.preventDefault();
    switchView('portfolio');
  });
  $('pfAccountBtn')?.addEventListener('click', () => {
    renderAccountDialog();
    setAccountMsg('');
    if (dlg && typeof dlg.showModal === 'function' && !dlg.open) dlg.showModal();
  });
  $('accountCloseBtn')?.addEventListener('click', () => dlg?.close());
  const doAuth = async (mode) => {
    const email = String($('accountEmail')?.value || '').trim();
    const password = String($('accountPassword')?.value || '');
    if (!email || password.length < 6) {
      setAccountMsg('E-posta yaz ve en az 6 karakterlik şifre gir.', 'error');
      return;
    }
    setAccountMsg('Bekle...');
    try {
      if (mode === 'up') {
        const r = await signUp(email, password);
        if (r.needsConfirm) {
          setAccountMsg('Kayıt tamam! E-postana gelen bağlantıya tıkla, sonra giriş yap.');
          return;
        }
      } else {
        await signIn(email, password);
      }
      if ($('accountPassword')) $('accountPassword').value = '';
      setAccountMsg('Giriş başarılı.');
      setCloudStatus('syncing');
      await reconcileWithCloud({ initial: true });
      dlg?.close();
    } catch (err) {
      setAccountMsg(translateAuthError(err.message), 'error');
    }
  };
  $('accountSignInBtn')?.addEventListener('click', () => doAuth('in'));
  $('accountSignUpBtn')?.addEventListener('click', () => doAuth('up'));
  $('accountSyncBtn')?.addEventListener('click', async () => {
    await pushLocalToCloud();
    await reconcileWithCloud();
    setAccountMsg(cloudStatus === 'error' ? 'Senkron başarısız oldu.' : 'Senkron tamam.', cloudStatus === 'error' ? 'error' : '');
  });
  $('accountSignOutBtn')?.addEventListener('click', () => {
    signOut();
    setCloudStatus('local');
    dlg?.close();
    showToast('Çıkış yapıldı. Veriler bu cihazda duruyor.');
  });
}

async function initCloudAccount() {
  bindAccount();
  try {
    const res = await fetch('/api/config', { cache: 'no-store' });
    if (res.ok) setCloudConfig(await res.json());
  } catch {
    /* offline: stay local */
  }
  setCloudStatus('local');
  if (getCloudUser() && isCloudConfigured()) {
    await reconcileWithCloud({ initial: !getSyncMeta().lastSync });
    setInterval(() => reconcileWithCloud(), 60000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reconcileWithCloud();
    });
  }
}

function renderHomePortfolioStrip(summary, count, masked) {
  const val = $('pfHomeValue');
  const pnl = $('pfHomePnl');
  if (!val || !pnl) return;
  if (!count) {
    val.textContent = 'Varlık ekle';
    pnl.textContent = 'Kâr/zararını burada gör →';
    pnl.className = 'mono pf-home-pnl';
    return;
  }
  const up = summary.totalUnrealizedPnl >= 0;
  val.textContent = masked ? '•••• ₺' : formatTRY(summary.totalValue, 0);
  pnl.textContent = masked
    ? '••••'
    : `${up ? '▲ +' : '▼ '}${formatTRY(summary.totalUnrealizedPnl, 0)} (${formatPct(summary.totalUnrealizedPnlPct)})`;
  pnl.className = `mono pf-home-pnl ${up ? 'change-up' : 'change-down'}`;
}

function boot() {
  initTheme();
  applyUiDensity(state.uiDensity, { persist: false });
  togglePrivacyMask(state.privacyMask, { persist: false });
  syncCapitalTierUi();
  bindNavigation();
  bindInteractions();
  initIosInstallHint();
  updateVipButtons();
  updateAlertsBadge();
  renderPulseCommandCard();
  renderCapitalPlanner();
  loadDailyDigestAndCalendar();
  startRadarLiveScanner();
  renderMarketClockStrip();
  setInterval(renderMarketClockStrip, 30000);

  mainChart = new RadarChart($('mainChartCanvas'), $('mainChartTooltip'));
  bistChart = new RadarChart($('bistChartCanvas'), $('bistChartTooltip'));

  // Support PWA hash shortcuts (/#converter, /#portfolio, /#banks, etc.)
  const initialView = parseHashView();
  if (initialView !== 'markets') {
    switchView(initialView, { updateHash: false });
  }

  // Boot deduplication: connect WS first; fallback to REST /api/market only if WS hasn't delivered snapshot within 350ms
  connectWebSocket();
  bootFallbackTimer = setTimeout(() => {
    bootFallbackTimer = null;
    if (!hasInitialSnapshot) {
      fetchInitialSnapshot();
    }
  }, 350);

  registerAutoUpdatingServiceWorker();
  renderPortfolio();
  initCloudAccount();
}

boot();

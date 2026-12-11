import { RadarChart } from './chart.js';
import {
  BSMV_RATE,
  calculatePortfolio,
  convertAssets,
  formatCompactVolume,
  formatCurrency,
  formatNumber,
  formatPct,
  formatTRY,
  getUnitTryPrice
} from './formatters.js';

const STORAGE_KEYS = {
  theme: 'pr_theme_v1',
  portfolio: 'pr_portfolio_tx_v1',
  alerts: 'pr_price_alerts_v1',
  vip: 'pr_vip_demo_v1'
};

const ALLOC_COLORS = ['#d4af37', '#16c784', '#3b82f6', '#f59e0b', '#ec4899', '#14b8a6', '#94a3b8'];

const state = {
  view: 'markets',
  marketFilter: 'all',
  selectedSymbol: 'HAS',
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
  bistSearch: '',
  session: null,
  status: { connected: false, source: 'seed' },
  conv: {
    fromAsset: 'TRY',
    toAsset: 'GRAM24',
    rateMode: 'sell',
    includeBsmv: true,
    lastEdited: 'from'
  },
  portfolioTx: loadJson(STORAGE_KEYS.portfolio, []),
  pfValuationMode: 'buy',
  alerts: loadJson(STORAGE_KEYS.alerts, []),
  vipDemo: loadJson(STORAGE_KEYS.vip, false),
  deferredPrompt: null,
  ws: null,
  wsReconnectDelay: 1200
};

let mainChart = null;
let bistChart = null;
let selectorsPopulated = false;

function loadJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveJson(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {
    // ignore quota errors
  }
}

function $(id) {
  return document.getElementById(id);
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
    const ctx = new AudioCtx();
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
// Theme & Navigation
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
  if (mainChart) mainChart.draw();
  if (bistChart) bistChart.draw();
}

function switchView(viewName) {
  state.view = viewName;
  document.querySelectorAll('.view-section').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${viewName}`);
  });
  document.querySelectorAll('[data-view]').forEach((btn) => {
    if (btn.classList.contains('nav-btn') || btn.classList.contains('bottom-nav-btn')) {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    }
  });
  if (viewName === 'markets' && mainChart) {
    requestAnimationFrame(() => mainChart.draw());
  }
  if (viewName === 'bist' && bistChart) {
    requestAnimationFrame(() => bistChart.draw());
    loadBistChart();
  }
  if (viewName === 'banks') {
    refreshBankSpreads();
  }
  if (viewName === 'vip') {
    renderVipView();
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function bindNavigation() {
  document.querySelectorAll('[data-view]').forEach((el) => {
    el.addEventListener('click', () => switchView(el.dataset.view));
  });
  $('brandHomeLink').addEventListener('click', (e) => {
    e.preventDefault();
    switchView('markets');
  });
}

// =========================================================================
// WebSocket & Initial REST Data
// =========================================================================
async function fetchInitialSnapshot() {
  try {
    const res = await fetch('/api/market', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    applyMarketPayload(data);
  } catch (err) {
    console.warn('Initial snapshot failed:', err);
  }
}

function connectWebSocket() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${location.host}/ws`;
  const ws = new WebSocket(wsUrl);
  state.ws = ws;

  ws.addEventListener('open', () => {
    state.wsReconnectDelay = 1200;
    updateConnectionBadge();
  });

  ws.addEventListener('message', (event) => {
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === 'snapshot' || msg.type === 'tick') {
        applyMarketPayload(msg);
      }
    } catch {
      // ignore malformed frames
    }
  });

  ws.addEventListener('close', () => {
    state.ws = null;
    updateConnectionBadge();
    setTimeout(connectWebSocket, state.wsReconnectDelay);
    state.wsReconnectDelay = Math.min(12000, Math.round(state.wsReconnectDelay * 1.5));
  });

  ws.addEventListener('error', () => {
    ws.close();
  });
}

function applyMarketPayload(payload) {
  if (payload.version && payload.buildId) {
    $('appVersionFooter').textContent = `v${payload.version} • #${payload.buildId}`;
  }
  if (payload.status) state.status = payload.status;
  if (payload.session) state.session = payload.session;

  if (Array.isArray(payload.quotes) && payload.quotes.length > 0) {
    for (const q of state.quotes) {
      state.prevSellMap[q.id] = q.sell;
    }
    state.quotes = payload.quotes;
    state.quotesMap = Object.fromEntries(payload.quotes.map((q) => [q.id, q]));
  }

  if (payload.banks) {
    state.banksByAsset = payload.banks;
  }

  if (payload.bist) {
    state.bist = payload.bist;
  }

  if (!selectorsPopulated && state.quotes.length > 0) {
    populateAssetSelectors();
    selectorsPopulated = true;
    loadMainChart();
    loadBistChart();
  }

  updateConnectionBadge();
  renderTickerStrip();
  renderMarketsTable(payload.changedIds || []);
  updateChartHeaderLive();
  recalculateConverter(false);
  renderPortfolio();
  renderBanksView();
  renderBistView();
  evaluateAlerts();
  renderAlertsTable();
  if (state.view === 'vip') renderVipView();
}

function updateConnectionBadge() {
  const dot = $('liveDot');
  const txt = $('feedStatusText');
  const clock = $('istanbulClock');
  const wsOpen = state.ws && state.ws.readyState === WebSocket.OPEN;

  if (wsOpen && state.status?.connected && state.status?.source === 'harem-ws') {
    dot.className = 'live-dot';
    txt.textContent = 'Harem Altın Canlı WS';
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

// =========================================================================
// Ticker Strip & Markets Table
// =========================================================================
function renderTickerStrip() {
  const container = $('tickerStrip');
  const ids = ['HAS', 'GRAM24', 'CEYREK', 'ONS', 'USDTRY', 'EURTRY'];
  const parts = [];

  for (const id of ids) {
    const q = state.quotesMap[id];
    if (!q) continue;
    const chgClass = q.changePct > 0.005 ? 'change-up' : q.changePct < -0.005 ? 'change-down' : 'change-flat';
    parts.push(
      `<div class="ticker-item" data-pick-symbol="${q.id}">
        <span class="ticker-name">${q.shortName}</span>
        <span class="ticker-val">${formatCurrency(q.sell, q.currency, q.decimals)}</span>
        <span class="ticker-chg ${chgClass}">${formatPct(q.changePct)}</span>
      </div>`
    );
  }

  const xu100 = state.bist.indices?.find((i) => i.id === 'XU100');
  if (xu100) {
    const chgClass = xu100.changePct >= 0 ? 'change-up' : 'change-down';
    parts.push(
      `<div class="ticker-item" data-go-bist="1">
        <span class="ticker-name">BIST 100</span>
        <span class="ticker-val">${formatNumber(xu100.price, 2)}</span>
        <span class="ticker-chg ${chgClass}">${formatPct(xu100.changePct)}</span>
      </div>`
    );
  }

  container.innerHTML = parts.join('');
  container.querySelectorAll('[data-pick-symbol]').forEach((el) => {
    el.addEventListener('click', () => {
      selectChartSymbol(el.dataset.pickSymbol);
      switchView('markets');
    });
  });
  const bistEl = container.querySelector('[data-go-bist]');
  if (bistEl) bistEl.addEventListener('click', () => switchView('bist'));
}

function renderMarketsTable(changedIds = []) {
  const tbody = $('marketsTbody');
  const filtered = state.quotes.filter(
    (q) => state.marketFilter === 'all' || q.category === state.marketFilter
  );

  const nowStr = new Date().toLocaleTimeString('tr-TR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
  $('lastTickTag').textContent = `Son güncelleme: ${nowStr}`;

  tbody.innerHTML = filtered
    .map((q) => {
      const prevSell = state.prevSellMap[q.id];
      let flashClass = '';
      if (changedIds.includes(q.id) && Number.isFinite(prevSell)) {
        if (q.sell > prevSell) flashClass = 'flash-up';
        else if (q.sell < prevSell) flashClass = 'flash-down';
      }
      const chgClass = q.changePct > 0.005 ? 'change-up' : q.changePct < -0.005 ? 'change-down' : 'change-flat';
      const isSelected = q.id === state.selectedSymbol ? 'selected' : '';
      const badgeLabel = q.id === 'GRAM24' ? '24K' : q.id === 'AYAR22' ? '22K' : q.id.slice(0, 3);

      return `<tr class="clickable ${isSelected} ${flashClass}" data-sym="${q.id}">
        <td>
          <div class="inst-cell">
            <span class="inst-badge ${q.category === 'fx' ? 'fx' : ''}">${badgeLabel}</span>
            <div>
              <div class="inst-name">${q.name}</div>
              <div class="inst-code">${q.haremCode}</div>
            </div>
          </div>
        </td>
        <td class="right price-cell">${formatCurrency(q.buy, q.currency, q.decimals)}</td>
        <td class="right price-cell">${formatCurrency(q.sell, q.currency, q.decimals)}</td>
        <td class="right hide-sm mono" style="color:var(--text-secondary);font-size:0.8rem">
          ${formatCurrency(q.spread, q.currency, q.decimals)} <span style="color:var(--text-muted)">(%${formatNumber(q.spreadPct, 2)})</span>
        </td>
        <td class="right mono ${chgClass}" style="font-weight:700">${formatPct(q.changePct)}</td>
        <td class="right">
          <div class="row-actions">
            <button class="mini-btn" data-act="convert" data-sym="${q.id}" title="Çevir">Çevir</button>
            <button class="mini-btn" data-act="alert" data-sym="${q.id}" title="Alarm Kur">🔔</button>
          </div>
        </td>
      </tr>`;
    })
    .join('');

  tbody.querySelectorAll('tr[data-sym]').forEach((row) => {
    row.addEventListener('click', (e) => {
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
        } else if (btn.dataset.act === 'alert') {
          prefillAlertFor(sym);
          switchView('alerts');
        }
        return;
      }
      selectChartSymbol(row.dataset.sym);
    });
  });
}

// =========================================================================
// 1G / 1H / 1A Interactive Chart
// =========================================================================
function selectChartSymbol(sym) {
  state.selectedSymbol = sym;
  renderMarketsTable([]);
  loadMainChart();
}

function updateChartHeaderLive() {
  const q = state.quotesMap[state.selectedSymbol];
  if (!q) return;
  $('chartSymbolTitle').textContent = q.name;
  $('chartSymbolSub').textContent = `Harem Altın • ${q.haremCode}`;
  $('chartLivePrice').textContent = formatCurrency(q.sell, q.currency, q.decimals);
  $('statSpread').textContent = `${formatCurrency(q.spread, q.currency, q.decimals)} (%${formatNumber(q.spreadPct, 2)})`;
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

  const nonTryOptions = state.quotes
    .map((q) => `<option value="${q.id}">${q.name}</option>`)
    .join('');
  $('pfAsset').innerHTML = nonTryOptions;
  $('pfAsset').value = 'GRAM24';
  syncPortfolioDefaultPrice();

  const alertOptions = [
    ...state.quotes.map((q) => `<option value="${q.id}">${q.name} (Harem)</option>`),
    ...(state.bist.indices || []).map((b) => `<option value="${b.id}">${b.name} (BIST)</option>`),
    ...(state.bist.stocks || []).map((b) => `<option value="${b.id}">${b.id} — ${b.name}</option>`)
  ].join('');
  $('alertSymbol').innerHTML = alertOptions;
  prefillAlertPrice();

  // Default date today for portfolio form
  $('pfDate').value = new Date().toISOString().slice(0, 10);
}

function getAssetLabel(id) {
  if (id === 'TRY') return 'TL';
  return state.quotesMap[id]?.shortName || id;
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

  const modeNames = { sell: 'Harem Satış Kuru', buy: 'Harem Alış Kuru', mid: 'Orta Kur' };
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
function syncPortfolioDefaultPrice() {
  const asset = $('pfAsset').value;
  const side = $('pfSide').value;
  const price = getUnitTryPrice(asset, state.quotesMap, side === 'sell' ? 'buy' : 'sell');
  if (price > 0) {
    $('pfUnitPrice').value = Number(price.toFixed(2));
  }
}

function renderPortfolio() {
  const { holdings, summary } = calculatePortfolio(
    state.portfolioTx,
    state.quotesMap,
    state.pfValuationMode
  );

  $('pfTotalValue').textContent = formatTRY(summary.totalValue, 2);
  $('pfTotalCost').textContent = formatTRY(summary.totalCost, 2);
  $('pfValuationNote').textContent =
    state.pfValuationMode === 'buy' ? 'Canlı Harem Alış (Bozdurma) kurundan' : 'Canlı Harem Satış kurundan';

  const pnlEl = $('pfUnrealizedPnl');
  pnlEl.textContent = `${summary.totalUnrealizedPnl >= 0 ? '+' : ''}${formatTRY(summary.totalUnrealizedPnl, 2)}`;
  pnlEl.className = `kpi-value ${summary.totalUnrealizedPnl >= 0 ? 'change-up' : 'change-down'}`;

  const pctEl = $('pfUnrealizedPct');
  pctEl.textContent = formatPct(summary.totalUnrealizedPnlPct);
  pctEl.className = `kpi-sub mono ${summary.totalUnrealizedPnlPct >= 0 ? 'change-up' : 'change-down'}`;

  const realEl = $('pfRealizedPnl');
  realEl.textContent = `${summary.totalRealizedPnl >= 0 ? '+' : ''}${formatTRY(summary.totalRealizedPnl, 2)}`;
  realEl.className = `kpi-value ${summary.totalRealizedPnl >= 0 ? 'change-up' : 'change-down'}`;

  $('pfDayChange').textContent = `Günlük etki: ${summary.totalDayChange >= 0 ? '+' : ''}${formatTRY(
    summary.totalDayChange,
    2
  )}`;

  // Allocation bar
  const allocBar = $('pfAllocBar');
  const allocLegend = $('pfAllocLegend');
  if (holdings.length === 0) {
    allocBar.innerHTML = '';
    allocLegend.innerHTML = '';
  } else {
    allocBar.innerHTML = holdings
      .map(
        (h, i) =>
          `<div class="alloc-seg" style="width:${h.weightPct.toFixed(2)}%;background:${
            ALLOC_COLORS[i % ALLOC_COLORS.length]
          }" title="${h.shortName}: %${formatNumber(h.weightPct, 1)}"></div>`
      )
      .join('');
    allocLegend.innerHTML = holdings
      .map(
        (h, i) =>
          `<span><i class="legend-dot" style="background:${ALLOC_COLORS[i % ALLOC_COLORS.length]}"></i>${
            h.shortName
          } %${formatNumber(h.weightPct, 1)}</span>`
      )
      .join('');
  }

  // Holdings table
  const hBody = $('pfHoldingsTbody');
  if (holdings.length === 0) {
    hBody.innerHTML = `<tr><td colspan="6" class="empty-state">Portföyünüzde henüz varlık yok. Yukarıdan işlem ekleyin veya "Örnek Portföy Yükle" butonunu deneyin.</td></tr>`;
  } else {
    hBody.innerHTML = holdings
      .map((h) => {
        const cls = h.unrealizedPnl >= 0 ? 'change-up' : 'change-down';
        return `<tr>
          <td>
            <div class="inst-name">${h.name}</div>
            <div class="inst-code">Ağırlık: %${formatNumber(h.weightPct, 1)} • ${h.txCount} işlem</div>
          </td>
          <td class="right mono">${formatNumber(h.qty, h.qty % 1 === 0 ? 0 : 3)} ${h.unit}</td>
          <td class="right mono">${formatTRY(h.avgCost, 2)}</td>
          <td class="right mono">${formatTRY(h.livePrice, 2)}</td>
          <td class="right mono" style="font-weight:700">${formatTRY(h.currentValue, 2)}</td>
          <td class="right mono ${cls}" style="font-weight:700">
            ${h.unrealizedPnl >= 0 ? '+' : ''}${formatTRY(h.unrealizedPnl, 2)}
            <div style="font-size:0.72rem">${formatPct(h.unrealizedPnlPct)}</div>
          </td>
        </tr>`;
      })
      .join('');
  }

  // Transactions ledger
  const tBody = $('pfTxTbody');
  if (state.portfolioTx.length === 0) {
    tBody.innerHTML = `<tr><td colspan="7" class="empty-state">Henüz işlem kaydı bulunmuyor.</td></tr>`;
  } else {
    const sorted = [...state.portfolioTx].sort((a, b) => new Date(b.date) - new Date(a.date));
    tBody.innerHTML = sorted
      .map((tx) => {
        const effPrice = tx.side === 'buy' && tx.includeBsmv ? tx.unitPrice * (1 + BSMV_RATE) : tx.unitPrice;
        const total = tx.qty * effPrice;
        return `<tr>
          <td class="mono" style="font-size:0.8rem">${tx.date}</td>
          <td><strong>${getAssetLabel(tx.asset)}</strong></td>
          <td><span class="tag ${tx.side === 'buy' ? 'up' : 'down'}">${tx.side === 'buy' ? 'Alış' : 'Satış'}${
            tx.side === 'buy' && tx.includeBsmv ? ' +BSMV' : ''
          }</span></td>
          <td class="right mono">${formatNumber(tx.qty, tx.qty % 1 === 0 ? 0 : 3)}</td>
          <td class="right mono">${formatTRY(tx.unitPrice, 2)}</td>
          <td class="right mono">${formatTRY(total, 2)}</td>
          <td class="right"><button class="mini-btn danger" data-del-tx="${tx.id}">Sil</button></td>
        </tr>`;
      })
      .join('');

    tBody.querySelectorAll('[data-del-tx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.portfolioTx = state.portfolioTx.filter((t) => t.id !== btn.dataset.delTx);
        saveJson(STORAGE_KEYS.portfolio, state.portfolioTx);
        renderPortfolio();
        showToast('İşlem portföyden silindi.');
      });
    });
  }
}

function loadSamplePortfolio() {
  const g24 = getUnitTryPrice('GRAM24', state.quotesMap, 'sell') || 6200;
  const cey = getUnitTryPrice('CEYREK', state.quotesMap, 'sell') || 10100;
  const usd = getUnitTryPrice('USDTRY', state.quotesMap, 'sell') || 51.2;
  const eur = getUnitTryPrice('EURTRY', state.quotesMap, 'sell') || 55.1;

  state.portfolioTx = [
    { id: 's1', asset: 'GRAM24', side: 'buy', qty: 10, unitPrice: Number((g24 * 0.91).toFixed(2)), date: '2026-08-14', includeBsmv: true },
    { id: 's2', asset: 'GRAM24', side: 'buy', qty: 6.5, unitPrice: Number((g24 * 0.96).toFixed(2)), date: '2026-10-03', includeBsmv: true },
    { id: 's3', asset: 'CEYREK', side: 'buy', qty: 4, unitPrice: Number((cey * 0.93).toFixed(2)), date: '2026-09-20', includeBsmv: false },
    { id: 's4', asset: 'USDTRY', side: 'buy', qty: 1200, unitPrice: Number((usd * 0.95).toFixed(4)), date: '2026-09-05', includeBsmv: true },
    { id: 's5', asset: 'EURTRY', side: 'buy', qty: 650, unitPrice: Number((eur * 0.97).toFixed(4)), date: '2026-11-01', includeBsmv: true }
  ];
  saveJson(STORAGE_KEYS.portfolio, state.portfolioTx);
  renderPortfolio();
  showToast('Örnek ağırlıklı ortalama portföy yüklendi.', 'up');
}

function exportPortfolioCsv() {
  const { holdings } = calculatePortfolio(state.portfolioTx, state.quotesMap, state.pfValuationMode);
  if (holdings.length === 0) {
    showToast('Dışa aktarılacak portföy pozisyonu yok.', 'down');
    return;
  }
  const rows = [
    ['Varlik', 'Miktar', 'Birim', 'Agirlikli_Ortalama_Maliyet_TL', 'Canli_Kur_TL', 'Guncel_Deger_TL', 'Kar_Zarar_TL', 'Kar_Zarar_Yuzde'],
    ...holdings.map((h) => [
      h.name,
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

  const sortedBySpread = [...adjustedBanks].sort((a, b) => a.spreadPct - b.spreadPct);
  const bestSellBank = [...adjustedBanks].sort((a, b) => a.sell - b.sell)[0];
  const bestBuyBank = [...adjustedBanks].sort((a, b) => b.buy - a.buy)[0];
  const tightestBank = sortedBySpread[0];

  $('bankSessionState').textContent = data.session?.sessionLabel || '—';
  $('bankSessionTime').textContent = `İstanbul: ${data.session?.istanbulTime || '—'} TRT`;
  $('bankHaremSpotTag').textContent = `Harem Spot: ${formatTRY(data.haremSpot.buy, dec)} / ${formatTRY(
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

  const maxSpreadPct = Math.max(...list.map((b) => b.spreadPct), 1);

  $('banksTbody').innerHTML = list
    .map((b) => {
      const isBestSell = bestSellBank?.id === b.id;
      const isBestBuy = bestBuyBank?.id === b.id;
      const widthPct = Math.min(100, (b.spreadPct / maxSpreadPct) * 100);
      const diffCls = b.haremSellDiff > 0 ? 'change-down' : 'change-up';

      const bankTypeLabel =
        b.type === 'Dijital'
          ? 'Dijital Banka'
          : b.type === 'Özel'
            ? 'Özel Banka'
            : `${b.type} Bankası`;

      return `<tr>
        <td>
          <div class="inst-name">${b.name}
            ${isBestSell ? '<span class="tag up" style="margin-left:6px">En Ucuz Alım</span>' : ''}
            ${isBestBuy ? '<span class="tag gold" style="margin-left:6px">En İyi Bozdurma</span>' : ''}
          </div>
          <div class="inst-code">${bankTypeLabel}</div>
        </td>
        <td class="right mono price-cell">${formatTRY(b.buy, dec)}</td>
        <td class="right mono price-cell">${formatTRY(b.sell, dec)}</td>
        <td class="right mono">${formatTRY(b.spread, dec)}</td>
        <td class="right mono">
          <span class="spread-meter"><span class="spread-meter-fill" style="width:${widthPct.toFixed(0)}%"></span></span>
          <strong>%${formatNumber(b.spreadPct, 2)}</strong>
        </td>
        <td class="right hide-sm mono ${diffCls}">
          ${b.haremSellDiff >= 0 ? '+' : ''}${formatTRY(b.haremSellDiff, dec)}
        </td>
      </tr>`;
    })
    .join('');
}

// =========================================================================
// BIST View & Chart
// =========================================================================
function renderBistView() {
  const { indices = [], stocks = [], source } = state.bist;
  $('bistSourceTag').textContent = source === 'yahoo-live' ? 'Borsa İstanbul Canlı' : 'BIST Önbellek';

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

  $('bistIndexGrid').querySelectorAll('[data-bist-sym]').forEach((card) => {
    card.addEventListener('click', () => {
      state.bistSelectedSymbol = card.dataset.bistSym;
      renderBistView();
      loadBistChart();
    });
  });

  const q = state.bistSearch.trim().toLowerCase();
  const filtered = stocks.filter(
    (s) => !q || s.id.toLowerCase().includes(q) || s.name.toLowerCase().includes(q) || s.sector.toLowerCase().includes(q)
  );

  $('bistStocksTbody').innerHTML = filtered
    .map((s) => {
      const cls = s.changePct >= 0 ? 'change-up' : 'change-down';
      const sel = s.id === state.bistSelectedSymbol ? 'selected' : '';
      const span = Math.max(0.0001, s.high - s.low);
      const posPct = Math.max(4, Math.min(96, ((s.price - s.low) / span) * 100));

      return `<tr class="clickable ${sel}" data-bist-sym="${s.id}">
        <td>
          <div class="inst-name">${s.id}</div>
          <div class="inst-code">${s.name} • ${s.sector}</div>
        </td>
        <td class="right price-cell">${formatTRY(s.price, 2)}</td>
        <td class="right mono ${cls}" style="font-weight:700">${formatPct(s.changePct)}</td>
        <td class="right hide-sm">
          <div style="display:inline-flex;align-items:center;gap:6px;font-size:0.72rem" class="mono">
            <span>${formatNumber(s.low, 1)}</span>
            <span class="range-bar"><span class="range-dot" style="left:${posPct.toFixed(0)}%"></span></span>
            <span>${formatNumber(s.high, 1)}</span>
          </div>
        </td>
        <td class="right hide-sm mono" style="color:var(--text-secondary)">${formatCompactVolume(s.volume)}</td>
      </tr>`;
    })
    .join('');

  $('bistStocksTbody').querySelectorAll('tr[data-bist-sym]').forEach((row) => {
    row.addEventListener('click', () => {
      state.bistSelectedSymbol = row.dataset.bistSym;
      renderBistView();
      loadBistChart();
    });
  });
}

async function loadBistChart() {
  if (!bistChart) return;
  const all = [...(state.bist.indices || []), ...(state.bist.stocks || [])];
  const item = all.find((x) => x.id === state.bistSelectedSymbol) || all[0];
  if (!item) return;

  $('bistChartTitle').textContent = item.name;
  $('bistChartSub').textContent = `${item.id} • ${item.sector}`;
  $('bistChartPrice').textContent = item.isIndex ? formatNumber(item.price, 2) : formatTRY(item.price, 2);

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
// Live Price Alerts
// =========================================================================
function getCurrentPriceForAnySymbol(symbol) {
  if (state.quotesMap[symbol]) return state.quotesMap[symbol].sell;
  const allBist = [...(state.bist.indices || []), ...(state.bist.stocks || [])];
  const b = allBist.find((x) => x.id === symbol);
  return b ? b.price : 0;
}

function getSymbolDisplayName(symbol) {
  if (state.quotesMap[symbol]) return state.quotesMap[symbol].name;
  const allBist = [...(state.bist.indices || []), ...(state.bist.stocks || [])];
  const b = allBist.find((x) => x.id === symbol);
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
  if (changed) saveJson(STORAGE_KEYS.alerts, state.alerts);
}

function renderAlertsTable() {
  const activeCount = state.alerts.filter((a) => a.active).length;
  $('alertsCountTag').textContent = `${activeCount} Aktif Alarm`;
  const badge = $('activeAlertsBadge');
  badge.textContent = String(activeCount);
  badge.classList.toggle('hidden', activeCount === 0);

  const tbody = $('alertsTbody');
  if (state.alerts.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-state">Henüz fiyat alarmı kurmadınız. Yukarıdan hedef fiyat belirleyebilirsiniz.</td></tr>`;
    return;
  }

  tbody.innerHTML = state.alerts
    .map((al) => {
      const live = getCurrentPriceForAnySymbol(al.symbol);
      const dec = live < 100 ? 4 : 2;
      const statusHtml = al.triggeredAt
        ? `<span class="tag gold">Tetiklendi (${new Date(al.triggeredAt).toLocaleTimeString('tr-TR', {
            hour: '2-digit',
            minute: '2-digit'
          })})</span>`
        : `<span class="tag up">Aktif İzleniyor</span>`;

      return `<tr>
        <td>
          <div class="inst-name">${getSymbolDisplayName(al.symbol)}</div>
          ${al.note ? `<div class="inst-code">${al.note}</div>` : ''}
        </td>
        <td>${al.condition === 'above' ? 'Üzerine çıkınca (≥)' : 'Altına inince (≤)'}</td>
        <td class="right mono" style="font-weight:700">${formatNumber(al.targetPrice, dec)}</td>
        <td class="right mono">${live > 0 ? formatNumber(live, dec) : '—'}</td>
        <td>${statusHtml}</td>
        <td class="right">
          <button class="mini-btn danger" data-del-alert="${al.id}">Sil</button>
        </td>
      </tr>`;
    })
    .join('');

  tbody.querySelectorAll('[data-del-alert]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.alerts = state.alerts.filter((a) => a.id !== btn.dataset.delAlert);
      saveJson(STORAGE_KEYS.alerts, state.alerts);
      renderAlertsTable();
    });
  });
}

// =========================================================================
// VIP Demo Experience
// =========================================================================
function updateVipButtons() {
  const active = Boolean(state.vipDemo);
  $('headerVipBtn').classList.toggle('active', active);
  $('headerVipBtn').innerHTML = active ? '<span>VIP AKTİF</span>' : '<span>VIP</span>';
  $('vipStatusBadge').textContent = active ? 'VIP DEMO AKTİF' : 'VIP DEMO HAZIR';
  $('toggleVipDemoBtn').textContent = active ? 'VIP Demo Modunu Kapat' : 'VIP Demo Modunu Başlat';
}

function renderVipView() {
  updateVipButtons();
  const lockedOverlay = !state.vipDemo;

  // 1. Arbitrage Scanner
  const arbBox = $('vipArbitrageContent');
  const goldBanks = state.banksByAsset.GRAM24;
  const usdBanks = state.banksByAsset.USDTRY;
  if (lockedOverlay) {
    arbBox.innerHTML = `
      <p style="color:var(--text-secondary);font-size:0.86rem;margin-top:0">
        12 Türkiye bankası ile Harem Altın Kapalıçarşı spot fiyatları arasındaki anlık makas ve arbitraj fırsatlarını tarar.
      </p>
      <div class="signal-item">
        <span>Gram 24K En İyi Banka ↔ Harem Farkı</span>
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
          <strong>Harem Spot ↔ En Ucuz Banka (Gram)</strong>
          <div class="inst-code">Harem ${formatTRY(goldBanks.haremSpot.sell, 2)} • ${gBest.name} ${formatTRY(gBest.sell, 2)}</div>
        </div>
        <span class="tag gold mono">${formatTRY(gBest.sell - goldBanks.haremSpot.sell, 2)}</span>
      </div>`;
  }

  // 2. Live Momentum & Spread Signals
  const sigBox = $('vipSignalsContent');
  if (lockedOverlay) {
    sigBox.innerHTML = `
      <p style="color:var(--text-secondary);font-size:0.86rem;margin-top:0">
        Harem Altın canlı akışı ve gün içi yüksek/düşük bandına göre anlık güç & volatilite sinyalleri üretir.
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
          label = 'Güçlü Alım Bölgesi';
          tone = 'up';
        } else if (pos <= 25) {
          label = 'Destek / Dip Yakını';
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
// Event Listeners & Service Worker Auto-Update
// =========================================================================
function bindInteractions() {
  // Market category filter
  $('marketFilterGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-filter]');
    if (!btn) return;
    state.marketFilter = btn.dataset.filter;
    $('marketFilterGroup').querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === btn));
    renderMarketsTable([]);
  });

  // Main chart 1G / 1H / 1A range switcher
  $('chartRangeGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-range]');
    if (!btn) return;
    state.chartRange = btn.dataset.range;
    $('chartRangeGroup').querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === btn));
    loadMainChart();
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
    $('convRateModeGroup').querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === btn));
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

  // Portfolio form
  $('pfAsset').addEventListener('change', syncPortfolioDefaultPrice);
  $('pfSide').addEventListener('change', syncPortfolioDefaultPrice);

  $('portfolioTxForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const asset = $('pfAsset').value;
    const side = $('pfSide').value;
    const qty = Number.parseFloat($('pfQty').value);
    const unitPrice = Number.parseFloat($('pfUnitPrice').value);
    const date = $('pfDate').value;
    const includeBsmv = $('pfTxBsmv').checked;

    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(unitPrice) || unitPrice <= 0) {
      showToast('Lütfen geçerli miktar ve birim fiyat girin.', 'down');
      return;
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
    renderPortfolio();
    showToast(`${getAssetLabel(asset)} ${side === 'buy' ? 'alış' : 'satış'} işlemi portföye eklendi.`, 'up');
  });

  $('pfValuationModeGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-val-mode]');
    if (!btn) return;
    state.pfValuationMode = btn.dataset.valMode;
    $('pfValuationModeGroup').querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === btn));
    renderPortfolio();
  });

  $('loadSamplePortfolioBtn').addEventListener('click', loadSamplePortfolio);
  $('exportPortfolioCsvBtn').addEventListener('click', exportPortfolioCsv);
  $('clearPortfolioBtn').addEventListener('click', () => {
    if (state.portfolioTx.length === 0) return;
    state.portfolioTx = [];
    saveJson(STORAGE_KEYS.portfolio, []);
    renderPortfolio();
    showToast('Tüm portföy işlemleri temizlendi.');
  });

  // Banks controls
  $('bankAssetGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-bank-asset]');
    if (!btn) return;
    state.bankAsset = btn.dataset.bankAsset;
    $('bankAssetGroup').querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === btn));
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

  // BIST controls
  $('bistSearchInput').addEventListener('input', (e) => {
    state.bistSearch = e.target.value;
    renderBistView();
  });
  $('refreshBistBtn').addEventListener('click', async () => {
    try {
      const res = await fetch('/api/bist?refresh=1', { cache: 'no-store' });
      if (res.ok) {
        state.bist = await res.json();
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
    $('bistRangeGroup').querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === btn));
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
  $('toggleVipDemoBtn').addEventListener('click', () => {
    state.vipDemo = !state.vipDemo;
    saveJson(STORAGE_KEYS.vip, state.vipDemo);
    renderVipView();
    showToast(
      state.vipDemo ? 'VIP Demo Modu etkinleştirildi! Tüm pro araçlar açıldı.' : 'VIP Demo Modu kapatıldı.',
      state.vipDemo ? 'up' : 'gold'
    );
  });
  ['dcaAsset', 'dcaMonthly', 'dcaMonths'].forEach((id) => {
    $(id).addEventListener('input', renderDcaSimulator);
    $(id).addEventListener('change', renderDcaSimulator);
  });

  // PWA Install Prompt
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredPrompt = e;
    $('installPwaBtn').style.display = 'inline-flex';
  });

  $('installPwaBtn').addEventListener('click', async () => {
    if (!state.deferredPrompt) return;
    state.deferredPrompt.prompt();
    await state.deferredPrompt.userChoice;
    state.deferredPrompt = null;
    $('installPwaBtn').style.display = 'none';
  });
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

      // Periodically poll for deploys on Render & when tab returns to foreground
      setInterval(() => reg.update().catch(() => {}), 60000);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') reg.update().catch(() => {});
      });
    } catch (err) {
      console.warn('[PWA] Service Worker registration failed:', err);
    }
  });
}

// =========================================================================
// Boot
// =========================================================================
function boot() {
  initTheme();
  bindNavigation();
  bindInteractions();
  updateVipButtons();

  mainChart = new RadarChart($('mainChartCanvas'), $('mainChartTooltip'));
  bistChart = new RadarChart($('bistChartCanvas'), $('bistChartTooltip'));

  fetchInitialSnapshot();
  connectWebSocket();
  registerAutoUpdatingServiceWorker();
}

boot();

/**
 * TEFAS Yatırım Fonları Feed & Short-Term Liquidity Calculator.
 * Supports T+0 / T+1 liquid funds (Para Piyasası, Katılım PPF, Kısa Vadeli Borçlanma)
 * with 2026 Turkish stopaj tax (%17,5 PPF/Borçlanma/Altın, %0 Hisse Yoğun) and valör rules.
 */

const TEFAS_CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours (~6 refreshes/day; TEFAS publishes 1 official price/business day)
const TEFAS_API_URL = 'https://www.tefas.gov.tr/api/DB/BindHistoryInfo';
const TEFAS_MIRROR_BASE = 'https://fon.org.tr/fon';

export const TEFAS_STOPAJ_RATES = {
  ppf: 17.5,
  katilim_ppf: 17.5,
  borclanma: 17.5,
  altin: 17.5,
  hisse: 0.0
};

// SPK 17.09.2026 (2026/60-61) liquidated/closed funds — excluded from active catalog & recommendations
export const LIQUIDATED_FUNDS = new Set(['PRY', 'PNU', 'PKM', 'PPT', 'PSE']);

// Verified active Turkish TEFAS fund catalog (offline fallback synced to 14 Dec 2026 official prices)
// Live server automatically refreshes every 4 hours from tefas.gov.tr or secondary live TEFAS mirror
export const SEED_TEFAS_FUNDS = [
  {
    code: 'HVT',
    name: 'Allbatross Portföy Birinci Para Piyasası (TL) Fonu',
    founder: 'Allbatross Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 5.323800,
    priceDate: '2026-12-14',
    return1m: 3.16,
    return3m: 9.59,
    return1y: 50.47,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'T+0 aynı gün nakit • Yüksek günlük bileşik getiri (1/7 risk)'
  },
  {
    code: 'BGP',
    name: 'Ak Portföy Üçüncü Para Piyasası (TL) Fonu',
    founder: 'Ak Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 7.316499,
    priceDate: '2026-12-14',
    return1m: 3.00,
    return3m: 9.21,
    return1y: 45.75,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Akbank & TEFAS • Yüksek hacimli T+0 aynı gün likit PPF'
  },
  {
    code: 'AAL',
    name: 'Ata Portföy Para Piyasası (TL) Fonu',
    founder: 'Ata Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 3.847978,
    priceDate: '2026-12-14',
    return1m: 3.00,
    return3m: 7.68,
    return1y: 39.35,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'T+0 aynı gün valör • Düşük riskli (1/7) nakit park fonu'
  },
  {
    code: 'FIL',
    name: 'Fiba Portföy Para Piyasası (TL) Fonu',
    founder: 'Fiba Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 0.415440,
    priceDate: '2026-12-14',
    return1m: 2.96,
    return3m: 9.08,
    return1y: 45.22,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'T+0 aynı gün likidite • Kısa vadeli nakit yönetimi'
  },
  {
    code: 'ALE',
    name: 'Ak Portföy Para Piyasası (TL) Fonu',
    founder: 'Ak Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 15.082686,
    priceDate: '2026-12-14',
    return1m: 2.93,
    return3m: 8.98,
    return1y: 44.68,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Akbank & TEFAS üzerinden T+0 aynı gün nakit'
  },
  {
    code: 'ZBJ',
    name: 'Ziraat Portföy Başak Para Piyasası (TL) Fonu',
    founder: 'Ziraat Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 5.794100,
    priceDate: '2026-12-14',
    return1m: 2.92,
    return3m: 9.17,
    return1y: 46.11,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Ziraat Bankası & TEFAS • Kamu bankası güvencesi, T+0 aynı gün nakit'
  },
  {
    code: 'GTL',
    name: 'Garanti Portföy Birinci Para Piyasası (TL) Fonu',
    founder: 'Garanti Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 0.150304,
    priceDate: '2026-12-14',
    return1m: 2.91,
    return3m: 8.95,
    return1y: 44.37,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Garanti BBVA & TEFAS • Türkiye\'nin en büyük PPF\'lerinden, T+0 aynı gün'
  },
  {
    code: 'YLB',
    name: 'Yapı Kredi Portföy Para Piyasası Fonu (YFBL1 / YLB)',
    founder: 'Yapı Kredi Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 2.030641,
    priceDate: '2026-12-14',
    return1m: 2.90,
    return3m: 8.96,
    return1y: 44.71,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Yapı Kredi banka kodu YFBL1 / TEFAS kodu YLB • 7/24 T+0 aynı gün nakit'
  },
  {
    code: 'YFBL1',
    tefasCode: 'YLB',
    name: 'Yapı Kredi Portföy Para Piyasası Fonu (YFBL1 / YLB)',
    founder: 'Yapı Kredi Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 2.030641,
    priceDate: '2026-12-14',
    return1m: 2.90,
    return3m: 8.96,
    return1y: 44.71,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Yapı Kredi banka kodu YFBL1 (TEFAS: YLB) • 7/24 T+0 aynı gün nakit'
  },
  {
    code: 'TI1',
    name: 'İş Portföy Para Piyasası (TL) Fonu',
    founder: 'İş Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 1860.521139,
    priceDate: '2026-12-14',
    return1m: 2.85,
    return3m: 8.92,
    return1y: 44.69,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 2,
    isKatilim: false,
    note: 'İş Bankası & TEFAS • Türkiye\'nin en yüksek hacimli PPF\'lerinden, T+0 aynı gün'
  },
  {
    code: 'PPI',
    name: 'Yapı Kredi Portföy Üçüncü Para Piyasası (TL) Fonu (YFPPI / PPI)',
    founder: 'Yapı Kredi Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 2.551909,
    priceDate: '2026-12-14',
    return1m: 2.84,
    return3m: 9.04,
    return1y: 44.72,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Yapı Kredi Portföy (YFPPI / PPI) • T+0 aynı gün nakit'
  },
  {
    code: 'YVD',
    name: 'Yapı Kredi Portföy İkinci Para Piyasası (TL) Fonu (YFBL7 / YVD)',
    founder: 'Yapı Kredi Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 4.924448,
    priceDate: '2026-12-14',
    return1m: 2.83,
    return3m: 8.87,
    return1y: 43.90,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Yapı Kredi Portföy (YFBL7 / YVD) • T+0 aynı gün nakit'
  },
  {
    code: 'DLY',
    name: 'Deniz Portföy Para Piyasası (TL) Fonu',
    founder: 'Deniz Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 6.774468,
    priceDate: '2026-12-14',
    return1m: 2.82,
    return3m: 8.86,
    return1y: 44.58,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'DenizBank & TEFAS • T+0 aynı gün likidite'
  },
  {
    code: 'PPN',
    name: 'Nurol Portföy Para Piyasası (TL) Fonu',
    founder: 'Nurol Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 6.444955,
    priceDate: '2026-12-14',
    return1m: 2.81,
    return3m: 8.89,
    return1y: 46.14,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'T+0 aynı gün nakde dönüş • 1 yıllık yüksek kümülatif getiri'
  },
  {
    code: 'EIL',
    name: 'Astra Portföy Para Piyasası (TL) Fonu',
    founder: 'Astra Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 5.904759,
    priceDate: '2026-12-14',
    return1m: 2.72,
    return3m: 9.02,
    return1y: 46.64,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 2,
    isKatilim: false,
    note: 'T+0 aynı gün nakit • Kısa vadeli repo & özel sektör tahvili ağırlıklı'
  },
  {
    code: 'PPG',
    name: 'Albaraka Portföy Para Piyasası Katılım (TL) Fonu',
    founder: 'Albaraka Portföy',
    category: 'katilim_ppf',
    categoryLabel: 'Katılım PPF',
    unitPrice: 1.624408,
    priceDate: '2026-12-14',
    return1m: 3.05,
    return3m: 9.09,
    return1y: 44.41,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: true,
    note: 'Katılım esaslı kira sertifikası ağırlıklı • T+0 aynı gün'
  },
  {
    code: 'KLU',
    name: 'Kuveyt Türk Portföy Para Piyasası Katılım (TL) Fonu',
    founder: 'Kuveyt Türk Portföy',
    category: 'katilim_ppf',
    categoryLabel: 'Katılım PPF',
    unitPrice: 5.402090,
    priceDate: '2026-12-14',
    return1m: 2.97,
    return3m: 9.00,
    return1y: 43.92,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: true,
    note: 'Faizsiz (Katılım esaslı) • T+0 aynı gün nakit'
  },
  {
    code: 'YKT',
    name: 'Yapı Kredi Portföy Altın Fonu',
    founder: 'Yapı Kredi Portföy',
    category: 'altin',
    categoryLabel: 'Altın Fonu',
    unitPrice: 0.798103,
    priceDate: '2026-12-14',
    return1m: -4.04,
    return3m: -9.75,
    return1y: 3.64,
    buyValor: 1,
    sellValor: 1,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 6,
    isKatilim: false,
    note: 'T+1 valör • Altın fiyatına bağlı dalgalanır (kısa süreli borç ödemesi için riskli)'
  },
  {
    code: 'GTA',
    name: 'Garanti Portföy Altın Fonu',
    founder: 'Garanti Portföy',
    category: 'altin',
    categoryLabel: 'Altın Fonu',
    unitPrice: 1.447021,
    priceDate: '2026-12-14',
    return1m: -4.11,
    return3m: -9.59,
    return1y: 3.11,
    buyValor: 1,
    sellValor: 1,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 6,
    isKatilim: false,
    note: 'Garanti BBVA & TEFAS • T+1 valör, altın fiyatına endeksli'
  },
  {
    code: 'IIH',
    name: 'İstanbul Portföy Üçüncü Hisse Senedi Fonu',
    founder: 'İstanbul Portföy',
    category: 'hisse',
    categoryLabel: 'Hisse Yoğun (%0 Stopaj)',
    unitPrice: 28.195906,
    priceDate: '2026-12-14',
    return1m: -8.98,
    return3m: -17.43,
    return1y: 2.68,
    buyValor: 1,
    sellValor: 2,
    cutoffTime: '13:30',
    stopajPct: 0.0,
    risk: 6,
    isKatilim: false,
    note: 'Satım T+2 (2 iş günü) • Stopaj %0 ancak kısa vadede borsa dalgalanması yüksek'
  }
];

function enrichFund(raw, liveMeta = null) {
  const unitPrice = Number(raw.unitPrice);
  const return1m = Number(raw.return1m);
  const dailyRatePct = Number(((Math.pow(1 + return1m / 100, 1 / 30) - 1) * 100).toFixed(4));
  const return1w = Number.isFinite(Number(raw.return1w))
    ? Number(Number(raw.return1w).toFixed(2))
    : Number(((Math.pow(1 + return1m / 100, 7 / 30) - 1) * 100).toFixed(2));
  const annualizedGrossPct = Number(((Math.pow(1 + dailyRatePct / 100, 365) - 1) * 100).toFixed(2));
  const valorTag = raw.sellValor === 0 ? 'T+0 Aynı Gün' : `T+${raw.sellValor} (${raw.sellValor} İş Günü)`;
  const isLiquidT1 = raw.sellValor <= 1 && raw.risk <= 2;
  const tefasCode = raw.tefasCode || raw.code;

  return {
    ...raw,
    unitPrice,
    return1w,
    return1m,
    dailyRatePct,
    annualizedGrossPct,
    valorTag,
    isLiquidT1,
    tefasUrl: `https://www.tefas.gov.tr/FonAnaliz.aspx?FonKod=${encodeURIComponent(tefasCode)}`,
    isLive: Boolean(liveMeta?.isLive),
    priceDate: liveMeta?.priceDate || raw.priceDate || '2026-12-11'
  };
}

/**
 * Pure TEFAS fund return calculator for any TL principal and holding horizon (days).
 * Uses daily compounding from 30-day realized rate and applies 2026 Turkish stopaj.
 */
export function calculateFundReturn({ fund, principal = 40000, days = 11 }) {
  if (!fund) return null;
  const cleanPrincipal = Math.max(100, Number(principal) || 40000);
  const cleanDays = Math.max(1, Math.min(3650, Math.round(Number(days) || 11)));
  const unitPrice = Math.max(0.0001, Number(fund.unitPrice) || 1);
  const dailyRate = Math.pow(1 + (Number(fund.return1m) || 0) / 100, 1 / 30) - 1;
  const stopajPct = Number.isFinite(Number(fund.stopajPct))
    ? Number(fund.stopajPct)
    : (TEFAS_STOPAJ_RATES[fund.category] ?? 17.5);

  const unitsBought = Math.floor(cleanPrincipal / unitPrice);
  const investedAmount = unitsBought > 0 ? Number((unitsBought * unitPrice).toFixed(2)) : cleanPrincipal;
  const fractionalRemainder = Number(Math.max(0, cleanPrincipal - investedAmount).toFixed(2));
  // For exact TL projection (many brokers allow fractional or full-principal comparison)
  const effectivePrincipal = unitsBought >= 1 ? cleanPrincipal : cleanPrincipal;
  const projectedUnitPrice = Number((unitPrice * Math.pow(1 + dailyRate, cleanDays)).toFixed(6));
  const grossBalance = effectivePrincipal * Math.pow(1 + dailyRate, cleanDays);
  const grossGain = Math.max(0, grossBalance - effectivePrincipal);
  const stopajTax = grossGain * (stopajPct / 100);
  const netGain = grossGain - stopajTax;
  const finalBalance = effectivePrincipal + netGain;
  const netPct = (netGain / effectivePrincipal) * 100;
  const dailyNetTl = netGain / cleanDays;

  let settlementWarning = '';
  if (fund.sellValor === 0) {
    settlementWarning = `13:30'dan önce satış emri verirseniz para T+0 AYNI GÜN hesabınıza geçer (13:30 sonrası T+1).`;
  } else if (fund.sellValor === 1) {
    settlementWarning = `T+1 valörlüdür: Ödeme gününüzden 1 iş günü önce (13:30'dan önce) satış emri vermeniz gerekir.`;
  } else {
    settlementWarning = `T+${fund.sellValor} valörlüdür (${fund.sellValor} iş günü bekleme) ve yüksek risklidir (${fund.risk}/7); kısa vadeli ödeme parası için önerilmez.`;
  }

  return {
    fund: {
      code: fund.code,
      name: fund.name,
      founder: fund.founder,
      category: fund.category,
      categoryLabel: fund.categoryLabel,
      unitPrice,
      return1m: fund.return1m,
      return3m: fund.return3m,
      return1y: fund.return1y,
      buyValor: fund.buyValor,
      sellValor: fund.sellValor,
      valorTag: fund.valorTag || (fund.sellValor === 0 ? 'T+0 Aynı Gün' : `T+${fund.sellValor}`),
      cutoffTime: fund.cutoffTime || '13:30',
      stopajPct,
      risk: fund.risk,
      isKatilim: Boolean(fund.isKatilim),
      isLiquidT1: fund.sellValor <= 1 && fund.risk <= 2,
      tefasUrl: fund.tefasUrl || `https://www.tefas.gov.tr/FonAnaliz.aspx?FonKod=${encodeURIComponent(fund.code)}`,
      note: fund.note || ''
    },
    principal: Number(cleanPrincipal.toFixed(2)),
    days: cleanDays,
    unitsBought,
    investedAmount,
    fractionalRemainder,
    unitPrice,
    projectedUnitPrice,
    dailyRatePct: Number((dailyRate * 100).toFixed(4)),
    grossGain: Number(grossGain.toFixed(2)),
    stopajPct,
    stopajTax: Number(stopajTax.toFixed(2)),
    netGain: Number(netGain.toFixed(2)),
    netPct: Number(netPct.toFixed(3)),
    dailyNetTl: Number(dailyNetTl.toFixed(2)),
    finalBalance: Number(finalBalance.toFixed(2)),
    settlementWarning
  };
}

/**
 * Ranks liquid T+0 / T+1 TEFAS funds for a short-term cash horizon (e.g. 40.000 TL for 11 days).
 */
export function recommendBestLiquidFunds({
  funds,
  principal = 40000,
  days = 11,
  maxValorDays = 1,
  onlyKatilim = false,
  limit = 5
}) {
  const list = Array.isArray(funds) && funds.length ? funds : SEED_TEFAS_FUNDS.map((f) => enrichFund(f));
  const eligible = list.filter((f) => {
    if (f.sellValor > maxValorDays) return false;
    if (f.risk > 2) return false;
    if (onlyKatilim && !f.isKatilim) return false;
    return true;
  });

  const ranked = eligible
    .map((fund) => calculateFundReturn({ fund, principal, days }))
    .filter(Boolean)
    .sort((a, b) => {
      // Prioritize netGain; tie-break by faster T+0 settlement
      if (Math.abs(b.netGain - a.netGain) > 0.5) return b.netGain - a.netGain;
      return a.fund.sellValor - b.fund.sellValor;
    });

  // Also explicitly find best strict T+0 same-day fund
  const bestSameDay = ranked.find((r) => r.fund.sellValor === 0) || ranked[0] || null;
  const topFund = ranked[0] || null;

  return {
    principal: Number((Number(principal) || 40000).toFixed(2)),
    days: Math.max(1, Math.round(Number(days) || 11)),
    maxValorDays,
    onlyKatilim,
    topFund,
    bestSameDay,
    alternatives: ranked.slice(0, limit)
  };
}

function formatTefasDate(date) {
  const d = String(date.getDate()).padStart(2, '0');
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const y = date.getFullYear();
  return `${d}.${m}.${y}`;
}

export class TefasFeed {
  constructor() {
    this.cache = null;
    this.cacheTs = 0;
    this.liveMap = null;
    this.lookupCache = new Map();
    this.inFlightRefresh = null;
    this.refreshTimer = null;
  }

  start() {
    if (this.refreshTimer) return;
    // Warm TEFAS prices in background on server boot (non-blocking)
    this.getFunds({ allowNetwork: true }).catch(() => {});
    // TEFAS publishes 1 official price per business day; 4h interval (~6x/day) stays fresh without spamming
    this.refreshTimer = setInterval(() => {
      this.cacheTs = 0;
      this.getFunds({ allowNetwork: true }).catch(() => {});
    }, TEFAS_CACHE_TTL_MS);
    if (typeof this.refreshTimer.unref === 'function') this.refreshTimer.unref();
  }

  stop() {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  async fetchMirrorFund(rawCode) {
    const code = String(rawCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!code || LIQUIDATED_FUNDS.has(code)) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const res = await fetch(`${TEFAS_MIRROR_BASE}/${encodeURIComponent(code)}`, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
          'Accept-Language': 'tr-TR,tr;q=0.9'
        }
      });
      if (!res.ok) return null;
      const html = await res.text();
      const u = html.replace(/\\"/g, '"');
      const priceMatch =
        u.match(new RegExp(`"code":"${code}"[^\\}]{0,140}"dailyPrice":([0-9.]+)`)) ||
        u.match(/"dailyPrice":([0-9.]+)/);
      const price = priceMatch ? Number(priceMatch[1]) : NaN;
      if (!Number.isFinite(price) || price <= 0) return null;

      let meta = null;
      const metaMatch = u.match(new RegExp(`\\{"code":"${code}","management_company_id"[^\\}]+\\}`));
      if (metaMatch) {
        try {
          meta = JSON.parse(metaMatch[0]);
        } catch {
          meta = null;
        }
      }
      if (meta?.stale === true) return null;

      const return1w = Number.isFinite(Number(meta?.return_1w)) ? Number(Number(meta.return_1w).toFixed(2)) : null;
      const return1m = Number.isFinite(Number(meta?.return_1m)) ? Number(Number(meta.return_1m).toFixed(2)) : null;
      const return3m = Number.isFinite(Number(meta?.return_3m)) ? Number(Number(meta.return_3m).toFixed(2)) : null;
      const return1y = Number.isFinite(Number(meta?.one_year_return_try))
        ? Number(Number(meta.one_year_return_try).toFixed(2))
        : null;
      const stopajPct = Number.isFinite(Number(meta?.stopaj))
        ? Number((Number(meta.stopaj) * 100).toFixed(1))
        : null;
      const risk = Number.isFinite(Number(meta?.risk_value)) ? Number(meta.risk_value) : null;
      const priceDate =
        typeof meta?.last_seen === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(meta.last_seen)
          ? meta.last_seen
          : new Date().toISOString().slice(0, 10);

      return {
        code,
        unitPrice: Number(price.toFixed(6)),
        priceDate,
        return1w,
        return1m,
        return3m,
        return1y,
        stopajPct,
        risk,
        founder: meta?.derived_founder_name || null,
        name: meta?.title || null,
        categoryName: meta?.category_name || ''
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async tryFetchMirrorBatch(codes) {
    const unique = [...new Set(codes.filter((c) => c && !LIQUIDATED_FUNDS.has(c)))];
    if (!unique.length) return null;
    const out = new Map();
    const concurrency = 6;
    for (let i = 0; i < unique.length; i += concurrency) {
      const slice = unique.slice(i, i + concurrency);
      const results = await Promise.all(slice.map((c) => this.fetchMirrorFund(c)));
      for (const item of results) {
        if (item && item.unitPrice > 0) out.set(item.code, item);
      }
    }
    return out.size >= 3 ? out : null;
  }

  async tryFetchTefasLive(fonkod = '') {
    const end = new Date();
    const start = new Date(end.getTime() - 32 * 24 * 60 * 60 * 1000);
    const body = new URLSearchParams({
      fontip: 'YAT',
      sfontur: '',
      fonkod: String(fonkod || '').trim().toUpperCase(),
      fongrup: '',
      bastarih: formatTefasDate(start),
      bittarih: formatTefasDate(end),
      fonturkod: '',
      fonunvantip: ''
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetch(TEFAS_API_URL, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
          Referer: 'https://www.tefas.gov.tr/TarihselVeriler.aspx',
          Origin: 'https://www.tefas.gov.tr'
        },
        body: body.toString()
      });
      if (!res.ok) return null;
      const json = await res.json();
      if (!json || !Array.isArray(json.data) || !json.data.length) return null;

      // Group latest and ~30-day-ago prices by FONKODU
      const byCode = new Map();
      for (const row of json.data) {
        const code = String(row.FONKODU || '').trim().toUpperCase();
        const name = String(row.FONUNVAN || '').trim();
        const price = Number(row.FIYAT);
        const ts = Number(row.TARIH);
        if (!code || !Number.isFinite(price) || price <= 0) continue;
        if (!byCode.has(code)) {
          byCode.set(code, { name, first: { price, ts }, last: { price, ts } });
        } else {
          const entry = byCode.get(code);
          if (name && !entry.name) entry.name = name;
          if (ts < entry.first.ts) entry.first = { price, ts };
          if (ts > entry.last.ts) entry.last = { price, ts };
        }
      }
      const minSize = fonkod ? 1 : 5;
      return byCode.size >= minSize ? byCode : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Official TEFAS price for a fund on (or just before) a given date.
   * Returns { price, date } or null when TEFAS is unreachable / no data.
   */
  async fetchFundPriceOnDate(tefasCode, isoDate) {
    const code = String(tefasCode || '').trim().toUpperCase();
    const targetTs = Date.parse(`${isoDate}T12:00:00Z`);
    if (!code || !Number.isFinite(targetTs)) return null;
    const key = `${code}|${isoDate}`;
    if (this.lookupCache.has(key)) return this.lookupCache.get(key);

    const start = new Date(targetTs - 7 * 86400000);
    const end = new Date(Math.min(targetTs, Date.now()));
    const body = new URLSearchParams({
      fontip: 'YAT',
      sfontur: '',
      fonkod: code,
      fongrup: '',
      bastarih: formatTefasDate(start),
      bittarih: formatTefasDate(end),
      fonturkod: '',
      fonunvantip: ''
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const res = await fetch(TEFAS_API_URL, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
          Referer: 'https://www.tefas.gov.tr/TarihselVeriler.aspx',
          Origin: 'https://www.tefas.gov.tr'
        },
        body: body.toString()
      });
      if (!res.ok) return null;
      const json = await res.json();
      const rows = (json?.data || []).filter(
        (r) => String(r.FONKODU || '').toUpperCase() === code && Number(r.FIYAT) > 0
      );
      if (!rows.length) return null;
      // closest trading day on/before target (fallback: closest overall)
      let best = null;
      for (const r of rows) {
        const ts = Number(r.TARIH);
        const before = ts <= targetTs + 86400000;
        const diff = Math.abs(ts - targetTs);
        if (!best || (before && !best.before) || (before === best.before && diff < best.diff)) {
          best = { price: Number(r.FIYAT), ts, diff, before };
        }
      }
      const out = { price: best.price, date: new Date(best.ts).toISOString().slice(0, 10) };
      this.lookupCache.set(key, out);
      return out;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async lookupFund(rawCode, { allowNetwork = true } = {}) {
    const BANK_FUND_ALIASES = {
      YFBL1: 'YLB',
      YFBL7: 'YVD',
      YFPPI: 'PPI',
      YFBL2: 'YHT',
      YFBL5: 'YDK'
    };
    const cleaned = String(rawCode || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9._-]/g, '')
      .slice(0, 16);
    if (!cleaned) return null;
    const tefasCode = BANK_FUND_ALIASES[cleaned] || cleaned;
    if (LIQUIDATED_FUNDS.has(cleaned) || LIQUIDATED_FUNDS.has(tefasCode)) return null;

    // 1. Check main catalog first (exact code or resolved TEFAS alias)
    const catalog = await this.getFunds({ allowNetwork });
    const inCatalog =
      catalog.funds.find((f) => f.code === cleaned) ||
      catalog.funds.find((f) => f.code === tefasCode);
    if (inCatalog) return inCatalog;

    // 2. Check cached liveMap from bulk TEFAS pull
    const fromBulk = this.liveMap?.get(tefasCode);
    if (fromBulk && fromBulk.last.price > 0) {
      const calc1m =
        fromBulk.first.price > 0 && fromBulk.last.ts > fromBulk.first.ts
          ? Number((((fromBulk.last.price - fromBulk.first.price) / fromBulk.first.price) * 100).toFixed(2))
          : 2.8;
      const isHisse = /hisse/i.test(fromBulk.name || '');
      return enrichFund(
        {
          code: tefasCode,
          name: fromBulk.name || `${tefasCode} Yatırım Fonu`,
          founder: 'TEFAS',
          category: isHisse ? 'hisse' : 'ppf',
          categoryLabel: isHisse ? 'Hisse Fonu' : 'TEFAS Fonu',
          unitPrice: Number(fromBulk.last.price.toFixed(6)),
          return1m: calc1m,
          return3m: Number((calc1m * 3.05).toFixed(2)),
          return1y: Number((calc1m * 13.5).toFixed(2)),
          buyValor: 0,
          sellValor: isHisse ? 2 : 0,
          cutoffTime: '13:30',
          stopajPct: isHisse ? 0 : 17.5,
          risk: isHisse ? 6 : 1,
          isKatilim: /katılım|katilim/i.test(fromBulk.name || ''),
          note: 'TEFAS.gov.tr canlı aramadan eklendi'
        },
        { isLive: true, priceDate: new Date(fromBulk.last.ts).toISOString().slice(0, 10) }
      );
    }

    // 3. Check per-code lookup cache
    const cached = this.lookupCache.get(tefasCode);
    if (cached && Date.now() - cached.ts < TEFAS_CACHE_TTL_MS) {
      return cached.fund;
    }

    // 4. Query tefas.gov.tr live first, then fallback to live TEFAS mirror for any unlisted code
    if (!allowNetwork) return null;
    let resolved = null;
    const liveSingle = await this.tryFetchTefasLive(tefasCode);
    const live = liveSingle?.get(tefasCode);
    if (live && live.last.price > 0) {
      const calc1m =
        live.first.price > 0 && live.last.ts > live.first.ts
          ? Number((((live.last.price - live.first.price) / live.first.price) * 100).toFixed(2))
          : 2.8;
      const isHisse = /hisse/i.test(live.name || '');
      resolved = enrichFund(
        {
          code: tefasCode,
          name: live.name || `${tefasCode} Yatırım Fonu`,
          founder: 'TEFAS',
          category: isHisse ? 'hisse' : 'ppf',
          categoryLabel: isHisse ? 'Hisse Fonu' : 'TEFAS Fonu',
          unitPrice: Number(live.last.price.toFixed(6)),
          return1m: calc1m,
          return3m: Number((calc1m * 3.05).toFixed(2)),
          return1y: Number((calc1m * 13.5).toFixed(2)),
          buyValor: 0,
          sellValor: isHisse ? 2 : 0,
          cutoffTime: '13:30',
          stopajPct: isHisse ? 0 : 17.5,
          risk: isHisse ? 6 : 1,
          isKatilim: /katılım|katilim/i.test(live.name || ''),
          note: 'TEFAS.gov.tr canlı sorgudan getirildi'
        },
        { isLive: true, priceDate: new Date(live.last.ts).toISOString().slice(0, 10) }
      );
    } else {
      const mirrored = await this.fetchMirrorFund(tefasCode);
      if (mirrored && mirrored.unitPrice > 0) {
        const label = `${mirrored.name || ''} ${mirrored.categoryName || ''}`;
        const isHisse = /hisse/i.test(label);
        const isAltin = /altın|altin|kıymetli maden/i.test(label);
        const isKatilim = /katılım|katilim/i.test(label);
        const cat = isHisse ? 'hisse' : isAltin ? 'altin' : isKatilim ? 'katilim_ppf' : 'ppf';
        resolved = enrichFund(
          {
            code: tefasCode,
            name: mirrored.name || `${tefasCode} Yatırım Fonu`,
            founder: mirrored.founder || 'TEFAS',
            category: cat,
            categoryLabel: mirrored.categoryName || (isHisse ? 'Hisse Fonu' : 'TEFAS Fonu'),
            unitPrice: mirrored.unitPrice,
            return1m: mirrored.return1m ?? 2.8,
            return3m: mirrored.return3m ?? 8.9,
            return1y: mirrored.return1y ?? 44.0,
            buyValor: isHisse || isAltin ? 1 : 0,
            sellValor: isHisse ? 2 : isAltin ? 1 : 0,
            cutoffTime: '13:30',
            stopajPct: mirrored.stopajPct ?? (isHisse ? 0 : 17.5),
            risk: mirrored.risk ?? (isHisse || isAltin ? 6 : 1),
            isKatilim,
            note: 'TEFAS günlük canlı veriden getirildi'
          },
          { isLive: true, priceDate: mirrored.priceDate }
        );
      }
    }

    if (this.lookupCache.size >= 100) {
      const oldestKey = this.lookupCache.keys().next().value;
      if (oldestKey) this.lookupCache.delete(oldestKey);
    }
    this.lookupCache.set(tefasCode, { ts: Date.now(), fund: resolved });
    return resolved;
  }

  async refreshCatalog({ allowNetwork = true } = {}) {
    const now = Date.now();
    const activeSeeds = SEED_TEFAS_FUNDS.filter((seed) => !LIQUIDATED_FUNDS.has(seed.code));
    let liveMap = null;
    let mirrorMap = null;

    if (allowNetwork) {
      liveMap = await this.tryFetchTefasLive();
      if (liveMap) {
        this.liveMap = liveMap;
      } else {
        const uniqueCodes = activeSeeds.map((s) => s.tefasCode || s.code);
        mirrorMap = await this.tryFetchMirrorBatch(uniqueCodes);
      }
    }

    const funds = activeSeeds.map((seed) => {
      const lookupCode = seed.tefasCode || seed.code;
      const live = liveMap?.get(seed.code) || liveMap?.get(lookupCode);
      if (live && live.last.price > 0) {
        const calc1m =
          live.first.price > 0 && live.last.ts > live.first.ts
            ? Number((((live.last.price - live.first.price) / live.first.price) * 100).toFixed(2))
            : seed.return1m;
        return enrichFund(
          { ...seed, unitPrice: Number(live.last.price.toFixed(6)), return1m: calc1m },
          { isLive: true, priceDate: new Date(live.last.ts).toISOString().slice(0, 10) }
        );
      }

      const mirrored = mirrorMap?.get(lookupCode);
      if (mirrored && mirrored.unitPrice > 0) {
        return enrichFund(
          {
            ...seed,
            unitPrice: mirrored.unitPrice,
            return1w: mirrored.return1w ?? seed.return1w,
            return1m: mirrored.return1m ?? seed.return1m,
            return3m: mirrored.return3m ?? seed.return3m,
            return1y: mirrored.return1y ?? seed.return1y
          },
          { isLive: true, priceDate: mirrored.priceDate }
        );
      }

      return enrichFund(seed, { isLive: false });
    });

    const source = liveMap ? 'tefas-live' : mirrorMap ? 'tefas-daily-live' : 'tefas-catalog';
    const sourceLabel = liveMap
      ? 'TEFAS.gov.tr Canlı Veri'
      : mirrorMap
        ? 'TEFAS Günlük Canlı Veri (4 saatte bir otomatik güncellenir • tefas.gov.tr Linkli)'
        : 'TEFAS Doğrulanmış Katalog (14 Aralık 2026 Fiyatları • tefas.gov.tr Linkli)';

    this.cache = {
      source,
      sourceLabel,
      stopajNote: '2026 Bireysel Stopaj: Para Piyasası & Borçlanma %17,5 • Hisse Yoğun %0',
      updatedAt: now,
      funds
    };
    this.cacheTs = now;
    return this.cache;
  }

  async getFunds({ allowNetwork = true, category = 'all', maxValor = null } = {}) {
    const now = Date.now();
    if (!this.cache || now - this.cacheTs >= TEFAS_CACHE_TTL_MS) {
      if (!this.inFlightRefresh) {
        this.inFlightRefresh = this.refreshCatalog({ allowNetwork }).finally(() => {
          this.inFlightRefresh = null;
        });
      }
      await this.inFlightRefresh;
    }

    let filtered = this.cache.funds;
    if (category && category !== 'all') {
      if (category === 'liquid') {
        filtered = filtered.filter((f) => f.sellValor <= 1 && f.risk <= 2);
      } else {
        filtered = filtered.filter((f) => f.category === category);
      }
    }
    if (maxValor !== null && maxValor !== undefined && maxValor !== '') {
      const mv = Number(maxValor);
      if (Number.isFinite(mv)) {
        filtered = filtered.filter((f) => f.sellValor <= mv);
      }
    }

    return {
      ...this.cache,
      count: filtered.length,
      funds: filtered
    };
  }
}

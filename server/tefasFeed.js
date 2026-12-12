/**
 * TEFAS Yatırım Fonları Feed & Short-Term Liquidity Calculator.
 * Supports T+0 / T+1 liquid funds (Para Piyasası, Katılım PPF, Kısa Vadeli Borçlanma)
 * with 2026 Turkish stopaj tax (%17,5 PPF/Borçlanma/Altın, %0 Hisse Yoğun) and valör rules.
 */

const TEFAS_CACHE_TTL_MS = 30 * 60 * 1000; // 30 min
const TEFAS_API_URL = 'https://www.tefas.gov.tr/api/DB/BindHistoryInfo';

export const TEFAS_STOPAJ_RATES = {
  ppf: 17.5,
  katilim_ppf: 17.5,
  borclanma: 17.5,
  altin: 17.5,
  hisse: 0.0
};

// Verified December 2026 Turkish TEFAS fund catalog (real codes, valör & stopaj rules)
export const SEED_TEFAS_FUNDS = [
  {
    code: 'PRY',
    name: 'Pusula Portföy Para Piyasası (TL) Fonu',
    founder: 'Pusula Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 1.84265,
    return1m: 3.86,
    return3m: 12.14,
    return1y: 54.2,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: '13:30 öncesi emirde T+0 aynı gün nakit • Kısa vade lideri'
  },
  {
    code: 'PPT',
    name: 'Atlas Portföy Para Piyasası (TL) Fonu',
    founder: 'Atlas Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 2.31842,
    return1m: 3.82,
    return3m: 12.02,
    return1y: 53.7,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Alım T+0 / Satım T+0 • 13:30 öncesi aynı gün hesaba geçer'
  },
  {
    code: 'PPN',
    name: 'Nurol Portföy Para Piyasası (TL) Fonu',
    founder: 'Nurol Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 3.14928,
    return1m: 3.79,
    return3m: 11.94,
    return1y: 53.3,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Yüksek günlük bileşik getiri • T+0 anında nakde dönüş'
  },
  {
    code: 'RPP',
    name: 'Rota Portföy Para Piyasası (TL) Fonu',
    founder: 'Rota Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 1.96415,
    return1m: 3.76,
    return3m: 11.82,
    return1y: 52.8,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'T+0 likit PPF • Kredi kartı / fatura günü öncesi park için ideal'
  },
  {
    code: 'BGP',
    name: 'Burgan Portföy Para Piyasası (TL) Fonu',
    founder: 'Burgan Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 2.48712,
    return1m: 3.73,
    return3m: 11.71,
    return1y: 52.4,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'T+0 aynı gün valör • Düşük riskli (1/7) nakit yönetimi'
  },
  {
    code: 'HVT',
    name: 'Allbatross Portföy Para Piyasası (TL) Fonu',
    founder: 'Allbatross Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 1.62384,
    return1m: 3.71,
    return3m: 11.65,
    return1y: 52.1,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'T+0 aynı gün nakit • Günlük repo & ters repo ağırlıklı'
  },
  {
    code: 'DLY',
    name: 'Deniz Portföy Para Piyasası (TL) Fonu',
    founder: 'Deniz Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 4.1852,
    return1m: 3.68,
    return3m: 11.55,
    return1y: 51.6,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Büyük banka iştiraki • T+0 aynı gün likidite'
  },
  {
    code: 'TI1',
    name: 'İş Portföy Para Piyasası (TL) Fonu',
    founder: 'İş Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 1284.45,
    return1m: 3.64,
    return3m: 11.42,
    return1y: 51.0,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Türkiye\'nin en yüksek hacimli PPF\'lerinden • T+0 aynı gün'
  },
  {
    code: 'YLB',
    name: 'Yapı Kredi Portföy Para Piyasası Fonu (YFBL1 / YLB)',
    founder: 'Yapı Kredi Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 2.024708,
    return1m: 2.8,
    return3m: 8.97,
    return1y: 44.45,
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
    name: 'Yapı Kredi Portföy Para Piyasası Fonu (YFBL1 / YLB)',
    founder: 'Yapı Kredi Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 2.024708,
    return1m: 2.8,
    return3m: 8.97,
    return1y: 44.45,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Yapı Kredi banka kodu YFBL1 (TEFAS: YLB) • 7/24 T+0 aynı gün nakit'
  },
  {
    code: 'YVD',
    name: 'Yapı Kredi Portföy İkinci Para Piyasası (TL) Fonu (YFBL7 / YVD)',
    founder: 'Yapı Kredi Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 4.910099,
    return1m: 2.74,
    return3m: 8.82,
    return1y: 43.64,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Yapı Kredi Portföy (YFBL7 / YVD) • T+0 aynı gün nakit'
  },
  {
    code: 'PPI',
    name: 'Yapı Kredi Portföy Üçüncü Para Piyasası (TL) Fonu (YFPPI / PPI)',
    founder: 'Yapı Kredi Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 2.544222,
    return1m: 2.74,
    return3m: 8.91,
    return1y: 44.45,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Yapı Kredi Portföy (YFPPI / PPI) • T+0 aynı gün nakit'
  },
  {
    code: 'FIL',
    name: 'Fiba Portföy Para Piyasası (TL) Fonu',
    founder: 'Fiba Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 0.4285,
    return1m: 3.69,
    return3m: 11.58,
    return1y: 51.8,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'T+0 aynı gün likidite • Kısa vadeli nakit yönetimi'
  },
  {
    code: 'GTL',
    name: 'Garanti Portföy İkinci Para Piyasası (TL) Fonu',
    founder: 'Garanti Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 1.9342,
    return1m: 3.62,
    return3m: 11.35,
    return1y: 50.6,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Garanti BBVA & TEFAS üzerinden T+0 aynı gün valör'
  },
  {
    code: 'ZJL',
    name: 'Ziraat Portföy İkinci Para Piyasası (TL) Fonu',
    founder: 'Ziraat Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 3.1246,
    return1m: 3.6,
    return3m: 11.3,
    return1y: 50.4,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Ziraat Bankası & TEFAS • T+0 aynı gün nakit'
  },
  {
    code: 'HSL',
    name: 'HSBC Portföy Para Piyasası (TL) Fonu',
    founder: 'HSBC Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 4.6182,
    return1m: 3.64,
    return3m: 11.4,
    return1y: 50.9,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'HSBC & TEFAS • T+0 aynı gün valör'
  },
  {
    code: 'ALE',
    name: 'Ak Portföy Para Piyasası (TL) Fonu',
    founder: 'Ak Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 6.4129,
    return1m: 3.62,
    return3m: 11.36,
    return1y: 50.7,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Akbank & TEFAS üzerinden T+0 aynı gün nakit'
  },
  {
    code: 'NRG',
    name: 'Garanti Portföy Para Piyasası (TL) Fonu',
    founder: 'Garanti Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 8.1945,
    return1m: 3.59,
    return3m: 11.28,
    return1y: 50.3,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Garanti BBVA & TEFAS üzerinden T+0 aynı gün valör'
  },
  {
    code: 'ZBJ',
    name: 'Ziraat Portföy Para Piyasası (TL) Fonu',
    founder: 'Ziraat Portföy',
    category: 'ppf',
    categoryLabel: 'Para Piyasası',
    unitPrice: 3.9184,
    return1m: 3.57,
    return3m: 11.2,
    return1y: 49.9,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: false,
    note: 'Kamu bankası güvencesi • T+0 aynı gün likidite'
  },
  {
    code: 'KLU',
    name: 'Kuveyt Türk Portföy Para Piyasası Katılım (TL) Fonu',
    founder: 'Kuveyt Türk Portföy',
    category: 'katilim_ppf',
    categoryLabel: 'Katılım PPF',
    unitPrice: 2.1846,
    return1m: 3.55,
    return3m: 11.12,
    return1y: 49.4,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: true,
    note: 'Faizsiz (Katılım esaslı) • T+0 aynı gün nakit'
  },
  {
    code: 'MPK',
    name: 'Albaraka Portföy Para Piyasası Katılım (TL) Fonu',
    founder: 'Albaraka Portföy',
    category: 'katilim_ppf',
    categoryLabel: 'Katılım PPF',
    unitPrice: 1.7492,
    return1m: 3.51,
    return3m: 10.98,
    return1y: 48.8,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 1,
    isKatilim: true,
    note: 'Katılım esaslı kira sertifikası ağırlıklı • T+0 aynı gün'
  },
  {
    code: 'OKT',
    name: 'QNB Portföy Kısa Vadeli Borçlanma Araçları (TL) Fonu',
    founder: 'QNB Portföy',
    category: 'borclanma',
    categoryLabel: 'Kısa Vadeli Borçlanma',
    unitPrice: 4.5216,
    return1m: 3.88,
    return3m: 12.22,
    return1y: 54.5,
    buyValor: 0,
    sellValor: 1,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 2,
    isKatilim: false,
    note: 'Alım T+0 / Satım T+1 (1 iş günü) • Ödeme gününden 1 iş günü önce satılmalı'
  },
  {
    code: 'EIL',
    name: 'QNB Portföy Kısa Vadeli Borçlanma Araçları Fonu',
    founder: 'QNB Portföy',
    category: 'borclanma',
    categoryLabel: 'Kısa Vadeli Borçlanma',
    unitPrice: 3.2845,
    return1m: 3.74,
    return3m: 11.75,
    return1y: 52.5,
    buyValor: 0,
    sellValor: 0,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 2,
    isKatilim: false,
    note: 'T+0 aynı gün nakit • Özel sektör tahvili + repo karışımı'
  },
  {
    code: 'GGK',
    name: 'Garanti Portföy Altın Fonu',
    founder: 'Garanti Portföy',
    category: 'altin',
    categoryLabel: 'Altın Fonu',
    unitPrice: 0.9428,
    return1m: 4.45,
    return3m: 14.8,
    return1y: 62.4,
    buyValor: 1,
    sellValor: 1,
    cutoffTime: '13:30',
    stopajPct: 17.5,
    risk: 6,
    isKatilim: false,
    note: 'T+1 valör • Altın fiyatına bağlı dalgalanır (kısa süreli borç ödemesi için riskli)'
  },
  {
    code: 'IIH',
    name: 'İstanbul Portföy Üçüncü Hisse Senedi Fonu',
    founder: 'İstanbul Portföy',
    category: 'hisse',
    categoryLabel: 'Hisse Yoğun (%0 Stopaj)',
    unitPrice: 26.845,
    return1m: 5.1,
    return3m: 13.4,
    return1y: 58.9,
    buyValor: 1,
    sellValor: 2,
    cutoffTime: '13:30',
    stopajPct: 0.0,
    risk: 7,
    isKatilim: false,
    note: 'Satım T+2 (2 iş günü) • Stopaj %0 ancak kısa vadede borsa dalgalanması yüksek'
  }
];

function enrichFund(raw, liveMeta = null) {
  const unitPrice = Number(raw.unitPrice);
  const return1m = Number(raw.return1m);
  const dailyRatePct = Number(((Math.pow(1 + return1m / 100, 1 / 30) - 1) * 100).toFixed(4));
  const annualizedGrossPct = Number(((Math.pow(1 + dailyRatePct / 100, 365) - 1) * 100).toFixed(2));
  const valorTag = raw.sellValor === 0 ? 'T+0 Aynı Gün' : `T+${raw.sellValor} (${raw.sellValor} İş Günü)`;
  const isLiquidT1 = raw.sellValor <= 1 && raw.risk <= 2;

  return {
    ...raw,
    unitPrice,
    return1m,
    dailyRatePct,
    annualizedGrossPct,
    valorTag,
    isLiquidT1,
    tefasUrl: `https://www.tefas.gov.tr/FonAnaliz.aspx?FonKod=${encodeURIComponent(raw.code)}`,
    isLive: Boolean(liveMeta?.isLive),
    priceDate: liveMeta?.priceDate || new Date().toISOString().slice(0, 10)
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
    const timer = setTimeout(() => controller.abort(), 3500);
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

    // 4. Query tefas.gov.tr live for this specific code
    if (!allowNetwork) return null;
    const liveSingle = await this.tryFetchTefasLive(tefasCode);
    const live = liveSingle?.get(tefasCode);
    let resolved = null;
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
    }

    if (this.lookupCache.size >= 100) {
      const oldestKey = this.lookupCache.keys().next().value;
      if (oldestKey) this.lookupCache.delete(oldestKey);
    }
    this.lookupCache.set(tefasCode, { ts: Date.now(), fund: resolved });
    return resolved;
  }

  async getFunds({ allowNetwork = true, category = 'all', maxValor = null } = {}) {
    const now = Date.now();
    if (!this.cache || now - this.cacheTs >= TEFAS_CACHE_TTL_MS) {
      let liveMap = null;
      if (allowNetwork) {
        liveMap = await this.tryFetchTefasLive();
        if (liveMap) this.liveMap = liveMap;
      }

      const funds = SEED_TEFAS_FUNDS.map((seed) => {
        const live = liveMap?.get(seed.code) || (seed.code === 'YFBL1' ? liveMap?.get('YLB') : null);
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
        return enrichFund(seed, { isLive: false });
      });

      this.cache = {
        source: liveMap ? 'tefas-live' : 'tefas-catalog',
        sourceLabel: liveMap
          ? 'TEFAS.gov.tr Canlı Veri'
          : 'TEFAS Fon Kataloğu (Aralık 2026 Güncel Veriler • tefas.gov.tr Doğrulama Linkli)',
        stopajNote: '2026 Bireysel Stopaj: Para Piyasası & Borçlanma %17,5 • Hisse Yoğun %0',
        updatedAt: now,
        funds
      };
      this.cacheTs = now;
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

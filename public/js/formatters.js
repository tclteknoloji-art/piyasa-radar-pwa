/**
 * Turkish market formatters, bidirectional BSMV (%0,2) converter,
 * and weighted average cost (Ağırlıklı Ortalama Maliyet) portfolio math.
 */

export const BSMV_RATE = 0.002; // %0,2

const numberFormatCache = new Map();

function getNumberFormatter(decimals) {
  let formatter = numberFormatCache.get(decimals);
  if (!formatter) {
    formatter = new Intl.NumberFormat('tr-TR', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals
    });
    numberFormatCache.set(decimals, formatter);
  }
  return formatter;
}

export function formatNumber(val, decimals = 2) {
  if (!Number.isFinite(val)) return '—';
  return getNumberFormatter(decimals).format(val);
}

export function formatTRY(val, decimals = 2) {
  if (!Number.isFinite(val)) return '—';
  return `${formatNumber(val, decimals)} ₺`;
}

export function formatCurrency(val, currency = 'TRY', decimals = 2) {
  if (!Number.isFinite(val)) return '—';
  if (currency === '' || currency === null) {
    return formatNumber(val, decimals);
  }
  if (currency === 'USD' || currency === '$') {
    return `$${formatNumber(val, decimals)}`;
  }
  if (currency === 'EUR' || currency === '€') {
    return `€${formatNumber(val, decimals)}`;
  }
  const symbol = currency === 'TRY' || currency === '₺' ? '₺' : currency;
  return `${formatNumber(val, decimals)} ${symbol}`;
}

export function formatPct(val, showPlus = true) {
  if (!Number.isFinite(val)) return '0,00%';
  const sign = showPlus && val > 0 ? '+' : '';
  return `${sign}%${formatNumber(val, 2)}`;
}

export function formatCompactVolume(v) {
  if (!Number.isFinite(v) || v <= 0) return '—';
  if (v >= 1e9) return `${formatNumber(v / 1e9, 2)} Mr`;
  if (v >= 1e6) return `${formatNumber(v / 1e6, 2)} Mn`;
  if (v >= 1e3) return `${formatNumber(v / 1e3, 1)} B`;
  return String(Math.round(v));
}

export function getUnitTryPrice(assetId, quotesMap, rateMode = 'sell') {
  if (assetId === 'TRY') return 1;
  const q = quotesMap && typeof quotesMap === 'object' ? quotesMap[assetId] : null;
  if (!q) return 0;

  const base = rateMode === 'buy' ? q.buy : rateMode === 'mid' ? (q.buy + q.sell) / 2 : q.sell;
  if (q.currency === 'USD') {
    const usd = quotesMap.USDTRY;
    const usdRate = usd
      ? rateMode === 'buy'
        ? usd.buy
        : rateMode === 'mid'
          ? (usd.buy + usd.sell) / 2
          : usd.sell
      : 1;
    return base * usdRate;
  }
  return base;
}

/**
 * Bidirectional TL / Gold / USD / EUR conversion with %0,2 BSMV support.
 * direction: 'forward' (amount is in fromAsset -> computes toAsset)
 *         or 'reverse' (amount is in toAsset   -> computes required fromAsset)
 */
export function convertAssets({
  fromAsset,
  toAsset,
  amount,
  quotesMap,
  rateMode = 'sell',
  includeBsmv = true,
  direction = 'forward'
}) {
  const safeAmount = Number.isFinite(amount) && amount >= 0 ? amount : 0;
  const fromTry = getUnitTryPrice(fromAsset, quotesMap, rateMode === 'sell' && fromAsset !== 'TRY' ? 'buy' : rateMode);
  const toTry = getUnitTryPrice(toAsset, quotesMap, rateMode);

  if (fromTry <= 0 || toTry <= 0) {
    return {
      fromAmount: 0,
      toAmount: 0,
      grossTry: 0,
      bsmvTry: 0,
      netTry: 0,
      effectiveRate: 0,
      taxApplied: false
    };
  }

  // BSMV (%0,2) applies in Türkiye when purchasing FX or Gold (i.e. target is non-TRY and differs from source)
  const taxApplied = Boolean(includeBsmv && fromAsset !== toAsset && toAsset !== 'TRY');
  const taxMultiplier = taxApplied ? 1 + BSMV_RATE : 1;

  if (direction === 'forward') {
    const grossTry = safeAmount * fromTry;
    const netTryForAsset = grossTry / taxMultiplier;
    const bsmvTry = grossTry - netTryForAsset;
    const toAmount = netTryForAsset / toTry;
    return {
      fromAmount: safeAmount,
      toAmount,
      grossTry,
      bsmvTry,
      netTry: netTryForAsset,
      effectiveRate: safeAmount > 0 ? toAmount / safeAmount : fromTry / (toTry * taxMultiplier),
      taxApplied
    };
  }

  // Reverse direction: user entered desired target amount -> calculate required source amount
  const assetValueTry = safeAmount * toTry;
  const bsmvTry = taxApplied ? assetValueTry * BSMV_RATE : 0;
  const totalRequiredTry = assetValueTry + bsmvTry;
  const fromAmount = totalRequiredTry / fromTry;

  return {
    fromAmount,
    toAmount: safeAmount,
    grossTry: totalRequiredTry,
    bsmvTry,
    netTry: assetValueTry,
    effectiveRate: fromAmount > 0 ? safeAmount / fromAmount : fromTry / (toTry * taxMultiplier),
    taxApplied
  };
}

/**
 * Weighted Average Cost (Ağırlıklı Ortalama Maliyet) Portfolio Engine.
 * Processes chronological BUY & SELL transactions per asset.
 */
export function calculatePortfolio(transactions, quotesMap, valuationMode = 'buy') {
  const sorted = [...transactions].sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  const positions = new Map();
  let totalRealizedPnl = 0;

  for (const tx of sorted) {
    const qty = Number(tx.qty);
    const unitPrice = Number(tx.unitPrice);
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(unitPrice) || unitPrice < 0) continue;

    const current = positions.get(tx.asset) || {
      asset: tx.asset,
      qty: 0,
      totalCost: 0,
      avgCost: 0,
      realizedPnl: 0,
      txCount: 0,
      firstBuyDate: null
    };

    if (tx.side === 'buy') {
      const effectiveUnitCost = tx.includeBsmv ? unitPrice * (1 + BSMV_RATE) : unitPrice;
      current.totalCost += qty * effectiveUnitCost;
      current.qty += qty;
      current.avgCost = current.qty > 0 ? current.totalCost / current.qty : 0;
      current.txCount += 1;
      if (!current.firstBuyDate && tx.date) current.firstBuyDate = tx.date;
    } else if (tx.side === 'sell') {
      const sellQty = Math.min(qty, current.qty);
      if (sellQty > 0) {
        const costBasis = sellQty * current.avgCost;
        const proceeds = sellQty * unitPrice;
        const pnl = proceeds - costBasis;
        current.realizedPnl += pnl;
        totalRealizedPnl += pnl;
        current.qty = Math.max(0, current.qty - sellQty);
        current.totalCost = Math.max(0, current.qty * current.avgCost);
        if (current.qty <= 1e-9) {
          current.qty = 0;
          current.totalCost = 0;
          current.avgCost = 0;
          current.firstBuyDate = null;
        }
        current.txCount += 1;
      }
    }

    positions.set(tx.asset, current);
  }

  let totalValue = 0;
  let totalCost = 0;
  let totalDayChange = 0;

  const holdings = [];
  for (const pos of positions.values()) {
    if (pos.qty <= 1e-9) continue;
    const livePrice = getUnitTryPrice(pos.asset, quotesMap, valuationMode);
    const q = quotesMap[pos.asset];
    const currentValue = pos.qty * livePrice;
    const unrealizedPnl = currentValue - pos.totalCost;
    const unrealizedPnlPct = pos.totalCost > 0 ? (unrealizedPnl / pos.totalCost) * 100 : 0;
    const dayChangePct = q?.changePct || 0;
    const dayChangeTry = currentValue - currentValue / (1 + dayChangePct / 100);

    totalValue += currentValue;
    totalCost += pos.totalCost;
    totalDayChange += dayChangeTry;

    holdings.push({
      ...pos,
      name: q?.name || pos.asset,
      shortName: q?.shortName || pos.asset,
      category: q?.category || 'gold',
      unit: q?.unit || 'adet',
      livePrice,
      currentValue,
      unrealizedPnl,
      unrealizedPnlPct,
      dayChangeTry
    });
  }

  holdings.sort((a, b) => b.currentValue - a.currentValue);
  for (const h of holdings) {
    h.weightPct = totalValue > 0 ? (h.currentValue / totalValue) * 100 : 0;
  }

  const totalUnrealizedPnl = totalValue - totalCost;
  const totalUnrealizedPnlPct = totalCost > 0 ? (totalUnrealizedPnl / totalCost) * 100 : 0;

  return {
    holdings,
    summary: {
      totalValue,
      totalCost,
      totalUnrealizedPnl,
      totalUnrealizedPnlPct,
      totalRealizedPnl,
      totalDayChange
    }
  };
}

export const CAPITAL_TIERS = [1000, 100000, 5000000];

const STOPAJ_PPF_RATE = 0.175; // 2026 %17,5 TEFAS PPF stopaj oranı

/**
 * Computes exact TL spread cost for a given TL transaction amount and spread percentage.
 */
export function computeSpreadCostTry(amountTry, spreadPct) {
  const amt = Number(amountTry);
  const pct = Number(spreadPct);
  if (!Number.isFinite(amt) || amt <= 0 || !Number.isFinite(pct) || pct <= 0) {
    return 0;
  }
  const cost = amt * (pct / 100);
  return Number.isFinite(cost) && cost >= 0 ? Number(cost.toFixed(2)) : 0;
}

const ALLOCATION_MATRIX = {
  micro: {
    cautious: { ppf: 60, gold: 40, bist: 0, fx: 0 },
    balanced: { gold: 45, ppf: 35, bist: 20, fx: 0 },
    growth: { bist: 50, gold: 35, ppf: 15, fx: 0 }
  },
  mid: {
    cautious: { ppf: 45, gold: 35, fx: 10, bist: 10 },
    balanced: { gold: 35, ppf: 25, bist: 25, fx: 15 },
    growth: { bist: 45, gold: 30, ppf: 15, fx: 10 }
  },
  large: {
    cautious: { ppf: 40, gold: 30, fx: 20, bist: 10 },
    balanced: { gold: 30, ppf: 25, bist: 25, fx: 20 },
    growth: { bist: 40, gold: 25, fx: 20, ppf: 15 }
  }
};

const TIER_META = {
  micro: {
    tierLabel: 'Başlangıç Ölçeği',
    tierNote:
      'Küçük tutarlarda fiziki işçilik yerine gram altın ve T+0 likit fon ile maliyeti düşük tutarak düzenli birikim yapabilirsin.'
  },
  mid: {
    tierLabel: 'Büyüme Ölçeği',
    tierNote:
      'Orta ölçekte altın, T+0 likit fon, BIST ve döviz dengesi kurarak hem enflasyona karşı koruma hem nakit esnekliği sağlanır.'
  },
  large: {
    tierLabel: 'Varlık Yönetimi',
    tierNote:
      'Yüksek tutarlı işlemlerde banka makası ve BSMV on binlerce TL fark yaratır; kademeli alım ve en dar makaslı kanal seçimi kritik önem taşır.'
  }
};

const BUCKET_META = {
  gold: { label: 'Gram Altın 24K', unitLabel: 'gr', annualReturnPct: 38 },
  ppf: { label: 'TEFAS T+0 Likit Fon', unitLabel: 'pay', annualReturnPct: null },
  bist: { label: 'BIST Lider Hisseler', unitLabel: 'TL pay', annualReturnPct: 44 },
  fx: { label: 'Döviz Sepeti (USD)', unitLabel: '$', annualReturnPct: 24 }
};

/**
 * Deterministic multi-tier capital allocation & net return simulator.
 * Pure math — no side effects, weights always sum to 100, zero NaN/Infinity.
 */
export function simulateCapitalPlan({
  amountTry,
  riskProfile = 'balanced',
  horizonDays = 90,
  quotesMap = {},
  ppfMonthlyReturnPct = 3.2,
  avgBankSpreadPct = 1.4
} = {}) {
  const safeTotal = Number.isFinite(Number(amountTry)) && Number(amountTry) > 0 ? Number(amountTry) : 100000;
  const safeHorizon = Number.isFinite(Number(horizonDays)) && Number(horizonDays) > 0 ? Math.max(1, Math.round(Number(horizonDays))) : 90;
  const safePpfMonthly = Number.isFinite(Number(ppfMonthlyReturnPct)) && Number(ppfMonthlyReturnPct) >= 0 ? Number(ppfMonthlyReturnPct) : 3.2;
  const safeSpreadPct = Number.isFinite(Number(avgBankSpreadPct)) && Number(avgBankSpreadPct) >= 0 ? Number(avgBankSpreadPct) : 1.4;
  const safeQuotes = quotesMap && typeof quotesMap === 'object' ? quotesMap : {};

  const tierId = safeTotal < 10000 ? 'micro' : safeTotal >= 1000000 ? 'large' : 'mid';
  const normalizedRisk = ['cautious', 'balanced', 'growth'].includes(riskProfile) ? riskProfile : 'balanced';
  const weights = ALLOCATION_MATRIX[tierId][normalizedRisk];
  const meta = TIER_META[tierId];

  const goldPrice = getUnitTryPrice('GRAM24', safeQuotes, 'sell') || 0;
  const usdPrice = getUnitTryPrice('USDTRY', safeQuotes, 'sell') || 0;
  const ppfUnitPrice = safeQuotes.PRY?.sell || safeQuotes.PPF?.sell || 0;

  const ppfNetPeriodFactor = (safePpfMonthly / 100) * (safeHorizon / 30) * (1 - STOPAJ_PPF_RATE);

  const bucketOrder = ['gold', 'ppf', 'bist', 'fx'];
  let totalEstReturn = 0;
  let goldFxSliceTry = 0;

  const buckets = bucketOrder.map((id) => {
    const weightPct = weights[id] || 0;
    const bucketAmount = Number(((safeTotal * weightPct) / 100).toFixed(2));
    const bMeta = BUCKET_META[id];

    let units = null;
    if (id === 'gold' && goldPrice > 0) {
      units = Number((bucketAmount / goldPrice).toFixed(3));
    } else if (id === 'fx' && usdPrice > 0) {
      units = Number((bucketAmount / usdPrice).toFixed(2));
    } else if (id === 'ppf' && ppfUnitPrice > 0) {
      units = Number((bucketAmount / ppfUnitPrice).toFixed(0));
    }

    if (id === 'gold' || id === 'fx') {
      goldFxSliceTry += bucketAmount;
    }

    let estReturnTry = 0;
    if (bucketAmount > 0) {
      if (id === 'ppf') {
        estReturnTry = bucketAmount * ppfNetPeriodFactor;
      } else {
        const periodRate = (bMeta.annualReturnPct / 100) * (safeHorizon / 365);
        estReturnTry = bucketAmount * periodRate;
      }
    }
    estReturnTry = Number.isFinite(estReturnTry) ? Number(estReturnTry.toFixed(2)) : 0;
    totalEstReturn += estReturnTry;

    return {
      id,
      label: bMeta.label,
      weightPct,
      amountTry: bucketAmount,
      units,
      unitLabel: bMeta.unitLabel,
      estReturnTry
    };
  });

  const bsmvCostTry = Number((goldFxSliceTry * BSMV_RATE).toFixed(2));
  const bankSpreadCostTry = computeSpreadCostTry(goldFxSliceTry, safeSpreadPct);
  const estimatedNetReturnTry = Number(totalEstReturn.toFixed(2));
  const estimatedFinalTry = Number((safeTotal + estimatedNetReturnTry).toFixed(2));

  return {
    tierId,
    tierLabel: meta.tierLabel,
    tierNote: meta.tierNote,
    totalTry: Number(safeTotal.toFixed(2)),
    horizonDays: safeHorizon,
    estimatedNetReturnTry,
    estimatedFinalTry,
    bsmvCostTry,
    bankSpreadCostTry,
    buckets
  };
}


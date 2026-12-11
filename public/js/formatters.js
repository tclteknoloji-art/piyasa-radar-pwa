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
  const q = quotesMap[assetId];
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

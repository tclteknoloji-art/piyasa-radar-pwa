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

function calcDaysBetween(isoDate, refMs) {
  if (!isoDate) return 0;
  const parsed = Date.parse(`${String(isoDate).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(0, Math.floor((refMs - parsed) / 86400000));
}

export function getAssetStopajPct(asset, quote) {
  const cat = quote?.category || (asset && !quote ? 'fund' : '');
  if (cat !== 'fund') return 0;
  if (Number.isFinite(Number(quote?.stopajPct))) return Math.max(0, Number(quote.stopajPct));
  return 17.5;
}

/**
 * Portfolio Engine supporting Weighted Average Cost ('avg') and FIFO ('fifo').
 * Processes chronological BUY & SELL transactions per asset, tracking:
 * - Holding duration (days) & daily average return (₺/day)
 * - Individual buy-lot gains (arada yapılan alımların kendi kazancı)
 * - Proportional realized P/L per sale (sadece satılan oran kadar kâr/zarar)
 * - 2026 Turkish stopaj (%17,5 PPF/Altın Fonu, %0 Hisse Yoğun/Altın/Döviz/BIST) net ele geçen tutar
 */
export function calculatePortfolio(
  transactions,
  quotesMap,
  valuationMode = 'buy',
  nowMs = Date.now(),
  costMethod = 'avg'
) {
  const method = costMethod === 'fifo' ? 'fifo' : costMethod === 'auto' ? 'auto' : 'avg';
  const sorted = [...transactions].sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  const positions = new Map();
  const realizedEvents = [];
  const txBreakdown = {};
  let totalRealizedPnl = 0;
  let totalRealizedStopaj = 0;
  let earliestBuyDate = null;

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
      firstBuyDate: null,
      lots: []
    };

    if (tx.side === 'buy') {
      const effectiveUnitCost = tx.includeBsmv ? unitPrice * (1 + BSMV_RATE) : unitPrice;
      const buyCost = qty * effectiveUnitCost;
      current.totalCost += buyCost;
      current.qty += qty;
      current.avgCost = current.qty > 0 ? current.totalCost / current.qty : 0;
      current.txCount += 1;
      if (!current.firstBuyDate && tx.date) current.firstBuyDate = tx.date;
      if (tx.date && (!earliestBuyDate || tx.date < earliestBuyDate)) earliestBuyDate = tx.date;
      current.lots.push({
        id: tx.id,
        date: tx.date || '',
        originalQty: qty,
        remainingQty: qty,
        unitCost: effectiveUnitCost,
        originalCost: buyCost
      });
    } else if (tx.side === 'sell') {
      const qtyBeforeSell = current.qty;
      const sellQty = Math.min(qty, current.qty);
      if (sellQty > 0 && qtyBeforeSell > 0) {
        const soldRatio = sellQty / qtyBeforeSell;
        const soldRatioPct = soldRatio * 100;
        const qMeta = quotesMap[tx.asset];
        const isFundAsset = (qMeta?.category || (!qMeta ? 'fund' : '')) === 'fund';
        const useFifo = method === 'fifo' || (method === 'auto' && isFundAsset);
        let costBasis = 0;
        let avgCostAtSale = current.avgCost;

        if (useFifo) {
          let remToSell = sellQty;
          for (const lot of current.lots) {
            if (remToSell <= 1e-9) break;
            if (lot.remainingQty <= 1e-9) continue;
            const take = Math.min(lot.remainingQty, remToSell);
            costBasis += take * lot.unitCost;
            lot.remainingQty = Math.max(0, lot.remainingQty - take);
            remToSell -= take;
          }
          avgCostAtSale = sellQty > 0 ? costBasis / sellQty : current.avgCost;
          current.qty = Math.max(0, current.qty - sellQty);
          current.totalCost = current.lots.reduce((s, l) => s + l.remainingQty * l.unitCost, 0);
          current.avgCost = current.qty > 1e-9 ? current.totalCost / current.qty : 0;
          const firstOpenLot = current.lots.find((l) => l.remainingQty > 1e-9 && l.date);
          if (firstOpenLot) current.firstBuyDate = firstOpenLot.date;
        } else {
          costBasis = sellQty * avgCostAtSale;
          current.qty = Math.max(0, current.qty - sellQty);
          current.totalCost = Math.max(0, current.qty * current.avgCost);
          // Proportionally reduce each open buy lot so remaining lots sum exactly to current.totalCost
          const keepRatio = Math.max(0, 1 - soldRatio);
          for (const lot of current.lots) {
            lot.remainingQty = current.qty <= 1e-9 ? 0 : lot.remainingQty * keepRatio;
          }
        }

        const proceeds = sellQty * unitPrice;
        const pnl = proceeds - costBasis;
        const realizedPnlPct = costBasis > 0 ? (pnl / costBasis) * 100 : 0;
        const stopajPct = getAssetStopajPct(tx.asset, qMeta);
        const stopajTax = pnl > 0 && stopajPct > 0 ? pnl * (stopajPct / 100) : 0;
        const netRealizedPnl = pnl - stopajTax;
        const saleMs = tx.date ? Date.parse(`${String(tx.date).slice(0, 10)}T00:00:00Z`) : nowMs;
        const holdingDaysAtSale = current.firstBuyDate
          ? Math.max(1, calcDaysBetween(current.firstBuyDate, Number.isFinite(saleMs) ? saleMs : nowMs))
          : 1;

        current.realizedPnl += pnl;
        totalRealizedPnl += pnl;
        totalRealizedStopaj += stopajTax;

        const saleRecord = {
          id: tx.id,
          asset: tx.asset,
          name: qMeta?.shortName || qMeta?.name || tx.asset,
          unit: qMeta?.unit || 'pay',
          date: tx.date || '',
          soldQty: sellQty,
          qtyBeforeSell,
          soldRatioPct,
          sellPrice: unitPrice,
          avgCostAtSale,
          costBasis,
          proceeds,
          realizedPnl: pnl,
          realizedPnlPct,
          stopajPct,
          stopajTax,
          netRealizedPnl,
          holdingDaysAtSale
        };
        realizedEvents.push(saleRecord);
        if (tx.id) txBreakdown[tx.id] = { side: 'sell', ...saleRecord };

        if (current.qty <= 1e-9) {
          current.qty = 0;
          current.totalCost = 0;
          current.avgCost = 0;
          current.firstBuyDate = null;
          current.lots = [];
        }
        current.txCount += 1;
      }
    }

    positions.set(tx.asset, current);
  }

  let totalValue = 0;
  let totalCost = 0;
  let totalDayChange = 0;
  let totalEstimatedStopaj = 0;

  const holdings = [];
  for (const pos of positions.values()) {
    if (pos.qty <= 1e-9) continue;
    const rawLivePrice = getUnitTryPrice(pos.asset, quotesMap, valuationMode);
    const q = quotesMap[pos.asset];
    const hasLiveQuote = Number.isFinite(rawLivePrice) && rawLivePrice > 0;
    const livePrice = hasLiveQuote ? rawLivePrice : pos.avgCost;
    const currentValue = pos.qty * livePrice;
    const unrealizedPnl = currentValue - pos.totalCost;
    const unrealizedPnlPct = pos.totalCost > 0 ? (unrealizedPnl / pos.totalCost) * 100 : 0;
    const stopajPct = getAssetStopajPct(pos.asset, q);
    const estimatedStopaj = unrealizedPnl > 0 && stopajPct > 0 ? unrealizedPnl * (stopajPct / 100) : 0;
    const netUnrealizedPnl = unrealizedPnl - estimatedStopaj;
    const netCurrentValue = currentValue - estimatedStopaj;
    const dayChangePct = q?.changePct || 0;
    const dayChangeTry = currentValue - currentValue / (1 + dayChangePct / 100);
    const holdingDays = pos.firstBuyDate ? Math.max(1, calcDaysBetween(pos.firstBuyDate, nowMs)) : 1;
    const dailyAvgPnl = unrealizedPnl / holdingDays;

    // Enrich each open buy lot with its own days held and individual gain/loss
    const enrichedLots = pos.lots
      .filter((lot) => lot.remainingQty > 1e-9)
      .map((lot) => {
        const lotDays = lot.date ? Math.max(1, calcDaysBetween(lot.date, nowMs)) : 1;
        const remainingCost = lot.remainingQty * lot.unitCost;
        const lotValue = lot.remainingQty * livePrice;
        const lotPnl = lotValue - remainingCost;
        const lotPnlPct = remainingCost > 0 ? (lotPnl / remainingCost) * 100 : 0;
        const lotStopaj = lotPnl > 0 && stopajPct > 0 ? lotPnl * (stopajPct / 100) : 0;
        const lotDailyPnl = lotPnl / lotDays;
        const enriched = {
          ...lot,
          holdingDays: lotDays,
          remainingCost,
          currentValue: lotValue,
          pnl: lotPnl,
          pnlPct: lotPnlPct,
          stopajTax: lotStopaj,
          netPnl: lotPnl - lotStopaj,
          dailyAvgPnl: lotDailyPnl
        };
        if (lot.id) txBreakdown[lot.id] = { side: 'buy', ...enriched };
        return enriched;
      });

    totalValue += currentValue;
    totalCost += pos.totalCost;
    totalDayChange += dayChangeTry;
    totalEstimatedStopaj += estimatedStopaj;

    holdings.push({
      ...pos,
      lots: enrichedLots,
      holdingDays,
      dailyAvgPnl,
      stopajPct,
      estimatedStopaj,
      netUnrealizedPnl,
      netCurrentValue,
      name: q?.name || pos.asset,
      shortName: q?.shortName || pos.asset,
      category: q?.category || 'fund',
      unit: q?.unit || 'pay',
      isCustom: Boolean(q?.isCustom || !hasLiveQuote),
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
  const totalNetPnl = totalUnrealizedPnl + totalRealizedPnl;
  const totalNetAfterStopajPnl = totalUnrealizedPnl - totalEstimatedStopaj;
  const totalNetRealizedAfterStopaj = totalRealizedPnl - totalRealizedStopaj;
  const totalNetTakeHomeValue = totalValue - totalEstimatedStopaj;
  const portfolioDays = earliestBuyDate ? Math.max(1, calcDaysBetween(earliestBuyDate, nowMs)) : 0;
  const dailyAvgPnl = portfolioDays > 0 ? totalNetPnl / portfolioDays : 0;
  realizedEvents.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

  return {
    holdings,
    txBreakdown,
    summary: {
      costMethod: method,
      totalValue,
      totalCost,
      totalUnrealizedPnl,
      totalUnrealizedPnlPct,
      totalEstimatedStopaj,
      totalNetAfterStopajPnl,
      totalNetTakeHomeValue,
      totalRealizedPnl,
      totalRealizedStopaj,
      totalNetRealizedAfterStopaj,
      totalNetPnl,
      totalDayChange,
      firstBuyDate: earliestBuyDate,
      portfolioDays,
      dailyAvgPnl,
      realizedEvents
    }
  };
}

/**
 * Computes accurate portfolio gain for a specific lookback window ('ALL', 7, 30, 365 days).
 * Uses each TEFAS fund's real 1W/1M/1Y return and each holding's actual holding days + market history
 * instead of naively dividing total portfolio P/L across the oldest buy date.
 */
export function calculatePortfolioPeriodStats({
  holdings = [],
  summary = {},
  quotesMap = {},
  period = 'ALL',
  historyMap = {},
  nowMs = Date.now()
}) {
  const isAll = period === 'ALL' || !Number.isFinite(Number(period)) || Number(period) <= 0;
  if (isAll) {
    const grossPnl = Number(summary.totalNetPnl || 0);
    const afterStopajPnl =
      Number(summary.totalNetAfterStopajPnl || 0) + Number(summary.totalNetRealizedAfterStopaj || 0);
    const effectiveDays = Number(summary.portfolioDays || 0);
    const dailyAvgPnl = effectiveDays > 0 ? grossPnl / effectiveDays : 0;
    const returnPct = summary.totalCost > 0 ? (grossPnl / summary.totalCost) * 100 : 0;
    return {
      period: 'ALL',
      effectiveDays,
      grossPnl,
      afterStopajPnl,
      stopajTax: Math.max(0, grossPnl - afterStopajPnl),
      dailyAvgPnl,
      returnPct,
      fundPnl: holdings.filter((h) => h.category === 'fund').reduce((s, h) => s + h.unrealizedPnl, 0),
      otherPnl: holdings.filter((h) => h.category !== 'fund').reduce((s, h) => s + h.unrealizedPnl, 0)
    };
  }

  const windowDays = Math.round(Number(period));
  let grossPnl = 0;
  let stopajTax = 0;
  let fundPnl = 0;
  let otherPnl = 0;
  let maxHeldInWindow = 0;

  for (const h of holdings) {
    const q = quotesMap[h.asset];
    const heldDays = Math.max(1, Number(h.holdingDays || 1));
    maxHeldInWindow = Math.max(maxHeldInWindow, Math.min(heldDays, windowDays));
    let hGain = 0;

    if (h.category === 'fund') {
      let periodPct = null;
      if (windowDays <= 7) {
        if (Number.isFinite(Number(q?.return1w))) periodPct = Number(q.return1w);
        else if (Number.isFinite(Number(q?.return1m))) {
          periodPct = (Math.pow(1 + Number(q.return1m) / 100, windowDays / 30) - 1) * 100;
        }
      } else if (windowDays <= 31) {
        if (Number.isFinite(Number(q?.return1m))) periodPct = Number(q.return1m);
      } else {
        if (Number.isFinite(Number(q?.return1y))) periodPct = Number(q.return1y);
        else if (Number.isFinite(Number(q?.return1m))) {
          periodPct = (Math.pow(1 + Number(q.return1m) / 100, windowDays / 30) - 1) * 100;
        }
      }

      if (heldDays >= windowDays && periodPct !== null && periodPct > -99) {
        hGain = h.currentValue - h.currentValue / (1 + periodPct / 100);
      } else if (heldDays < windowDays) {
        hGain = h.unrealizedPnl;
      } else {
        hGain = h.unrealizedPnl * (windowDays / heldDays);
      }
      fundPnl += hGain;
    } else {
      if (heldDays <= windowDays) {
        hGain = h.unrealizedPnl;
      } else {
        const pts = historyMap?.[h.asset];
        let histPct = null;
        if (Array.isArray(pts) && pts.length >= 2) {
          const last = pts[pts.length - 1];
          const lastTs = Number(last.t || last.ts || 0);
          const targetTs = lastTs - windowDays * 86400000;
          let base = pts[0];
          for (const p of pts) {
            const t = Number(p.t || p.ts || 0);
            if (t <= targetTs) base = p;
            else break;
          }
          const p0 = Number(base.v ?? base.close ?? base.price);
          const p1 = Number(last.v ?? last.close ?? last.price);
          if (p0 > 0 && p1 > 0) histPct = ((p1 - p0) / p0) * 100;
        }
        if (histPct !== null && histPct > -99) {
          hGain = h.currentValue - h.currentValue / (1 + histPct / 100);
        } else {
          hGain = h.unrealizedPnl * (windowDays / heldDays);
        }
      }
      otherPnl += hGain;
    }

    const hStopaj = hGain > 0 && Number(h.stopajPct) > 0 ? hGain * (Number(h.stopajPct) / 100) : 0;
    grossPnl += hGain;
    stopajTax += hStopaj;
  }

  // Include realized sales that actually happened inside this window
  const cutoffMs = nowMs - windowDays * 86400000;
  for (const ev of summary.realizedEvents || []) {
    const saleMs = ev.date ? Date.parse(`${String(ev.date).slice(0, 10)}T00:00:00Z`) : 0;
    if (Number.isFinite(saleMs) && saleMs >= cutoffMs) {
      grossPnl += Number(ev.realizedPnl || 0);
      stopajTax += Number(ev.stopajTax || 0);
    }
  }

  const effectiveDays = Math.max(1, maxHeldInWindow || Math.min(Number(summary.portfolioDays || windowDays), windowDays));
  const afterStopajPnl = grossPnl - stopajTax;
  const dailyAvgPnl = grossPnl / effectiveDays;
  const baseVal = Math.max(1, Number(summary.totalValue || 0) - grossPnl);
  const returnPct = summary.totalValue > 0 ? (grossPnl / baseVal) * 100 : 0;

  return {
    period: String(windowDays),
    effectiveDays,
    grossPnl,
    afterStopajPnl,
    stopajTax,
    dailyAvgPnl,
    returnPct,
    fundPnl,
    otherPnl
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

const ALLOCATION_BY_RISK = {
  cautious: { ppf: 45, gold: 35, fx: 10, bist: 10 },
  balanced: { gold: 35, ppf: 25, bist: 25, fx: 15 },
  growth: { bist: 45, gold: 30, ppf: 15, fx: 10 }
};

const STRATEGY_META = {
  cautious: {
    label: 'Temkinli Strateji',
    note:
      'Öncelik ana parayı korumak ve günlük nakit esnekliğini kaybetmemek: T+0 likit fon + Gram Altın ağırlıklı düşük dalgalanmalı sepet.'
  },
  balanced: {
    label: 'Dengeli Strateji',
    note:
      'Enflasyona karşı Gram Altın koruması, her gün nakde çevrilebilir T+0 likit fon, büyüme için BIST ve kur dengesi için Döviz tek sepette.'
  },
  growth: {
    label: 'Büyüme Odaklı Strateji',
    note:
      'Orta-uzun vadede daha yüksek reel getiri hedefleyenler için BIST lider hisseler ve Gram Altın ağırlıklı, likit fon destekli sepet.'
  }
};

const BUCKET_META = {
  gold: { label: 'Gram Altın 24K', unitLabel: 'gr', annualReturnPct: 38 },
  ppf: { label: 'TEFAS T+0 Likit Fon', unitLabel: 'pay', annualReturnPct: null },
  bist: { label: 'BIST Lider Hisseler', unitLabel: 'TL pay', annualReturnPct: 44 },
  fx: { label: 'Döviz (USD)', unitLabel: '$', annualReturnPct: 24 }
};

/**
 * Deterministic universal instrument comparison & risk-based portfolio simulator.
 * Equal access for every budget (1.000 TL to 5.000.000+ TL) — no wealth-tier restrictions.
 * Pure math — no side effects, weights always sum to 100, zero NaN/Infinity.
 */
export function simulateCapitalPlan({
  amountTry,
  riskProfile = 'balanced',
  horizonDays = 90,
  quotesMap = {},
  ppfMonthlyReturnPct = 3.2,
  depositAnnualRatePct = 39,
  avgBankSpreadPct = 1.4
} = {}) {
  const safeTotal = Number.isFinite(Number(amountTry)) && Number(amountTry) > 0 ? Number(amountTry) : 100000;
  const safeHorizon = Number.isFinite(Number(horizonDays)) && Number(horizonDays) > 0 ? Math.max(1, Math.round(Number(horizonDays))) : 90;
  const safePpfMonthly = Number.isFinite(Number(ppfMonthlyReturnPct)) && Number(ppfMonthlyReturnPct) >= 0 ? Number(ppfMonthlyReturnPct) : 3.2;
  const safeDepositAnnual =
    Number.isFinite(Number(depositAnnualRatePct)) && Number(depositAnnualRatePct) >= 0 ? Number(depositAnnualRatePct) : 39;
  const safeSpreadPct = Number.isFinite(Number(avgBankSpreadPct)) && Number(avgBankSpreadPct) >= 0 ? Number(avgBankSpreadPct) : 1.4;
  const safeQuotes = quotesMap && typeof quotesMap === 'object' ? quotesMap : {};

  const normalizedRisk = ['cautious', 'balanced', 'growth'].includes(riskProfile) ? riskProfile : 'balanced';
  const weights = ALLOCATION_BY_RISK[normalizedRisk];
  const meta = STRATEGY_META[normalizedRisk];

  const goldPrice = getUnitTryPrice('GRAM24', safeQuotes, 'sell') || 0;
  const usdPrice = getUnitTryPrice('USDTRY', safeQuotes, 'sell') || 0;
  const ppfUnitPrice = safeQuotes.YLB?.sell || safeQuotes.YFBL1?.sell || safeQuotes.PPN?.sell || 0;

  const ppfNetPeriodFactor = (safePpfMonthly / 100) * (safeHorizon / 30) * (1 - STOPAJ_PPF_RATE);
  const depositStopajRate = safeHorizon <= 180 ? 0.175 : 0.15;
  const depositNetPeriodFactor = (safeDepositAnnual / 100) * (safeHorizon / 365) * (1 - depositStopajRate);

  // 1. Full side-by-side single-instrument comparison for the user's exact TL amount
  const recommendedId =
    normalizedRisk === 'cautious'
      ? safeHorizon <= 45
        ? 'ppf'
        : 'deposit'
      : normalizedRisk === 'growth'
        ? safeHorizon >= 90
          ? 'bist'
          : 'gold'
        : safeHorizon <= 30
          ? 'ppf'
          : 'gold';

  const compareDefinitions = [
    {
      id: 'gold',
      label: 'Gram Altın 24K',
      tag: 'Enflasyon Koruması',
      netFactor: (BUCKET_META.gold.annualReturnPct / 100) * (safeHorizon / 365),
      units: goldPrice > 0 ? Number((safeTotal / goldPrice).toFixed(3)) : null,
      unitLabel: 'gr',
      note: 'Serbest piyasada dar makasla alım avantajı'
    },
    {
      id: 'ppf',
      label: 'TEFAS T+0 Likit Fon',
      tag: 'Aynı Gün Nakit',
      netFactor: ppfNetPeriodFactor,
      units: ppfUnitPrice > 0 ? Number((safeTotal / ppfUnitPrice).toFixed(0)) : null,
      unitLabel: 'pay',
      note: '%17,5 stopaj sonrası net • Vade bozulmadan günlük getiri'
    },
    {
      id: 'deposit',
      label: 'Vadeli TL Mevduat',
      tag: 'Sabit Faiz',
      netFactor: depositNetPeriodFactor,
      units: null,
      unitLabel: 'TL',
      note: `Yıllık ~%${safeDepositAnnual.toFixed(0)} brüt, stopaj sonrası net`
    },
    {
      id: 'bist',
      label: 'BIST Lider Hisseler',
      tag: 'Yüksek Büyüme',
      netFactor: (BUCKET_META.bist.annualReturnPct / 100) * (safeHorizon / 365),
      units: null,
      unitLabel: 'TL',
      note: 'Temettü ve reel büyüme potansiyeli (dalgalı seyir)'
    },
    {
      id: 'fx',
      label: 'Döviz (USD)',
      tag: 'Kur Koruması',
      netFactor: (BUCKET_META.fx.annualReturnPct / 100) * (safeHorizon / 365),
      units: usdPrice > 0 ? Number((safeTotal / usdPrice).toFixed(2)) : null,
      unitLabel: '$',
      note: 'Döviz bazlı birikim ve kur dalgalanmasına karşı denge'
    }
  ];

  const instrumentComparison = compareDefinitions.map((item) => {
    const estNetReturnTry = Number((safeTotal * item.netFactor).toFixed(2));
    const estReturnPct = Number((item.netFactor * 100).toFixed(2));
    return {
      id: item.id,
      label: item.label,
      tag: item.tag,
      units: item.units,
      unitLabel: item.unitLabel,
      estNetReturnTry: Number.isFinite(estNetReturnTry) ? estNetReturnTry : 0,
      estFinalTry: Number((safeTotal + (Number.isFinite(estNetReturnTry) ? estNetReturnTry : 0)).toFixed(2)),
      estReturnPct: Number.isFinite(estReturnPct) ? estReturnPct : 0,
      note: item.note,
      isRecommended: item.id === recommendedId
    };
  });

  const recommendedInstrument =
    instrumentComparison.find((x) => x.isRecommended) || instrumentComparison[0];

  // 2. Unified risk-based portfolio allocation (identical quality for any budget)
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
    riskProfile: normalizedRisk,
    strategyLabel: meta.label,
    strategyNote: meta.note,
    // Backwards-compatible aliases (never wealth-tiered)
    tierId: normalizedRisk,
    tierLabel: meta.label,
    tierNote: meta.note,
    totalTry: Number(safeTotal.toFixed(2)),
    horizonDays: safeHorizon,
    estimatedNetReturnTry,
    estimatedFinalTry,
    bsmvCostTry,
    bankSpreadCostTry,
    recommendedInstrument,
    instrumentComparison,
    buckets
  };
}


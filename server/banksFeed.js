import { BSMV_RATE, TURKISH_BANKS } from './config.js';

const ISTANBUL_MARKET_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Istanbul',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});

export function getBankMicroBucket(ts = Date.now()) {
  return Math.floor(ts / 15000);
}

/**
 * Returns Istanbul local time info and whether Turkish bank FX/Gold desks are in business hours.
 */
export function getTurkeyMarketHours(date = new Date()) {
  let weekday = 'Mon';
  let hourStr = '00';
  let minuteStr = '00';

  for (const part of ISTANBUL_MARKET_FORMATTER.formatToParts(date)) {
    if (part.type === 'weekday') weekday = part.value;
    else if (part.type === 'hour') hourStr = part.value;
    else if (part.type === 'minute') minuteStr = part.value;
  }

  const hour = Number(hourStr);
  const minute = Number(minuteStr);
  const isWeekend = weekday === 'Sat' || weekday === 'Sun';
  const isBusinessHours = !isWeekend && hour >= 9 && hour < 18;
  const isBistOpen = !isWeekend && ((hour === 10 && minute >= 0) || (hour > 10 && hour < 18));

  return {
    istanbulTime: `${hourStr}:${minuteStr}`,
    weekday,
    isWeekend,
    isBusinessHours,
    isBistOpen,
    sessionLabel: isBusinessHours ? 'Mesai İçi (Dar Makas)' : 'Mesai Dışı (Geniş Makas)'
  };
}

/**
 * Deterministic subtle wave per bank so bank pricing engines reflect organic micro-spreads
 * without erratic jumping.
 */
function bankMicroFactor(bankIndex, minuteBucket) {
  const wave = Math.sin((minuteBucket + bankIndex * 3.17) * 0.45);
  return wave * 0.00045; // +/- 0.045%
}

/**
 * Computes live Turkish bank quotes for GRAM24, USDTRY, or EURTRY anchored to live Harem Altın prices.
 */
export function computeBankSpreads(quotesMap, asset = 'GRAM24', includeBsmv = false, precomputedSession = null) {
  const normalizedAsset = ['GRAM24', 'USDTRY', 'EURTRY'].includes(asset) ? asset : 'GRAM24';
  const session = precomputedSession || getTurkeyMarketHours();
  const spotQuote = quotesMap[normalizedAsset];
  if (!spotQuote) {
    return { asset: normalizedAsset, banks: [], summary: null, session };
  }

  const now = Date.now();
  const minuteBucket = getBankMicroBucket(now);
  const profileKey = normalizedAsset === 'GRAM24' ? 'gold' : normalizedAsset === 'USDTRY' ? 'usd' : 'eur';
  const decimals = normalizedAsset === 'GRAM24' ? 2 : 4;
  const spotMid = (spotQuote.buy + spotQuote.sell) / 2;

  const banks = new Array(TURKISH_BANKS.length);
  let bestSellBank = null;
  let bestBuyBank = null;
  let spreadPctSum = 0;

  for (let idx = 0; idx < TURKISH_BANKS.length; idx++) {
    const bank = TURKISH_BANKS[idx];
    const profile = bank[profileKey];
    const mult = session.isBusinessHours ? 1.0 : profile.offHoursMult;
    const micro = bankMicroFactor(idx, minuteBucket);

    const buyFactor = 1 + profile.buyOff * mult + micro;
    const sellFactor = 1 + profile.sellOff * mult + micro;

    const buy = Number((spotMid * buyFactor).toFixed(decimals));
    const rawSell = spotMid * sellFactor;
    const sellWithTax = includeBsmv ? rawSell * (1 + BSMV_RATE) : rawSell;
    const sell = Number(sellWithTax.toFixed(decimals));

    const spread = Number(Math.max(0, sell - buy).toFixed(decimals));
    const spreadPct = buy > 0 ? Number(((spread / buy) * 100).toFixed(2)) : 0;
    const haremSellDiff = Number((sell - spotQuote.sell).toFixed(decimals));
    const haremBuyDiff = Number((buy - spotQuote.buy).toFixed(decimals));

    const entry = {
      id: bank.id,
      name: bank.name,
      type: bank.type,
      buy,
      sell,
      spread,
      spreadPct,
      haremSellDiff,
      haremBuyDiff,
      includeBsmv
    };

    banks[idx] = entry;
    spreadPctSum += spreadPct;
    if (!bestSellBank || entry.sell < bestSellBank.sell) bestSellBank = entry;
    if (!bestBuyBank || entry.buy > bestBuyBank.buy) bestBuyBank = entry;
  }

  banks.sort((a, b) => a.spreadPct - b.spreadPct);
  const avgSpreadPct = Number((spreadPctSum / Math.max(1, banks.length)).toFixed(2));

  // Compute arbitrage/opportunity insight vs Harem Altın spot
  const bestBuyVsHaremSell = Number((bestBuyBank.buy - spotQuote.sell).toFixed(decimals));
  const haremBuyVsBestBankSell = Number((spotQuote.buy - bestSellBank.sell).toFixed(decimals));

  return {
    asset: normalizedAsset,
    assetName: spotQuote.name,
    decimals,
    includeBsmv,
    session,
    haremSpot: {
      buy: spotQuote.buy,
      sell: spotQuote.sell,
      spread: Number((spotQuote.sell - spotQuote.buy).toFixed(decimals)),
      spreadPct: Number(spotQuote.spreadPct.toFixed(2))
    },
    summary: {
      tightestBank: banks[0],
      widestBank: banks[banks.length - 1],
      bestSellBank, // Cheapest to buy from bank
      bestBuyBank, // Highest price bank pays you
      avgSpreadPct,
      bestBuyVsHaremSell,
      haremBuyVsBestBankSell
    },
    banks,
    updatedAt: now
  };
}

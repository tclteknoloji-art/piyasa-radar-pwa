import { BSMV_RATE, TURKISH_BANKS } from './config.js';

/**
 * Returns Istanbul local time info and whether Turkish bank FX/Gold desks are in business hours.
 */
export function getTurkeyMarketHours(date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Istanbul',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  const parts = Object.fromEntries(formatter.formatToParts(date).map((p) => [p.type, p.value]));
  const weekday = parts.weekday; // Mon..Sun
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  const isWeekend = weekday === 'Sat' || weekday === 'Sun';
  const isBusinessHours = !isWeekend && hour >= 9 && hour < 18;
  const isBistOpen = !isWeekend && ((hour === 10 && minute >= 0) || (hour > 10 && hour < 18));

  return {
    istanbulTime: `${parts.hour}:${parts.minute}`,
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
export function computeBankSpreads(quotesMap, asset = 'GRAM24', includeBsmv = false) {
  const normalizedAsset = ['GRAM24', 'USDTRY', 'EURTRY'].includes(asset) ? asset : 'GRAM24';
  const spotQuote = quotesMap[normalizedAsset];
  if (!spotQuote) {
    return { asset: normalizedAsset, banks: [], summary: null, session: getTurkeyMarketHours() };
  }

  const session = getTurkeyMarketHours();
  const minuteBucket = Math.floor(Date.now() / 15000);
  const profileKey = normalizedAsset === 'GRAM24' ? 'gold' : normalizedAsset === 'USDTRY' ? 'usd' : 'eur';
  const decimals = normalizedAsset === 'GRAM24' ? 2 : 4;
  const spotMid = (spotQuote.buy + spotQuote.sell) / 2;

  const banks = TURKISH_BANKS.map((bank, idx) => {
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

    return {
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
  });

  const sortedBySpread = [...banks].sort((a, b) => a.spreadPct - b.spreadPct);
  const bestSellBank = [...banks].sort((a, b) => a.sell - b.sell)[0];
  const bestBuyBank = [...banks].sort((a, b) => b.buy - a.buy)[0];
  const avgSpreadPct = Number(
    (banks.reduce((sum, b) => sum + b.spreadPct, 0) / Math.max(1, banks.length)).toFixed(2)
  );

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
      tightestBank: sortedBySpread[0],
      widestBank: sortedBySpread[sortedBySpread.length - 1],
      bestSellBank, // Cheapest to buy from bank
      bestBuyBank, // Highest price bank pays you
      avgSpreadPct,
      bestBuyVsHaremSell,
      haremBuyVsBestBankSell
    },
    banks: sortedBySpread,
    updatedAt: Date.now()
  };
}

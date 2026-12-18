import { BIST_SYMBOLS, INSTRUMENT_BY_ID } from './config.js';
import { computeBankSpreads } from './banksFeed.js';
import { TefasFeed, calculateFundReturn, recommendBestLiquidFunds } from './tefasFeed.js';
import { getUpcomingEconomicEvents } from './economicCalendar.js';

const NEWS_CACHE_TTL_MS = 10 * 60 * 1000; // 10 min

const RSS_FEEDS = [
  {
    id: 'tr_economy',
    region: 'Türkiye Ekonomi & Altın',
    url: 'https://news.google.com/rss/search?q=alt%C4%B1n+ekonomi+TCMB+dolar+borsa&hl=tr&gl=TR&ceid=TR:tr'
  },
  {
    id: 'tr_politics',
    region: 'Türkiye Siyaset & Politika',
    url: 'https://news.google.com/rss/search?q=T%C3%BCrkiye+siyaset+enflasyon+faiz+ekonomi&hl=tr&gl=TR&ceid=TR:tr'
  },
  {
    id: 'world_macro',
    region: 'Dünya & Jeopolitik',
    url: 'https://news.google.com/rss/search?q=gold+price+Fed+geopolitics+inflation&hl=en-US&gl=US&ceid=US:en'
  }
];

const FALLBACK_NEWS = [
  {
    title: 'Merkez bankalarının fiziki altın rezerv talebi küresel fiyatları desteklemeye devam ediyor',
    source: 'Piyasa Özeti',
    region: 'Dünya & Jeopolitik',
    pubDate: new Date().toISOString(),
    link: '',
    sentiment: 'positive',
    impactLabel: 'Altın Pozitif'
  },
  {
    title: 'TCMB para politikası duruşu, enflasyon görünümü ve döviz kuru dengesi yakından izleniyor',
    source: 'Türkiye Ekonomi',
    region: 'Türkiye Ekonomi & Altın',
    pubDate: new Date().toISOString(),
    link: '',
    sentiment: 'neutral',
    impactLabel: 'Dengeli / İzle'
  },
  {
    title: 'Küresel jeopolitik gelişmeler ve Fed faiz patikası güvenli liman talebini canlı tutuyor',
    source: 'Küresel Makro',
    region: 'Dünya & Jeopolitik',
    pubDate: new Date().toISOString(),
    link: '',
    sentiment: 'positive',
    impactLabel: 'Jeopolitik Destek'
  }
];

const POSITIVE_GOLD_KEYWORDS = [
  'yüksel', 'rekor', 'ralli', 'arttı', 'artış', 'destek', 'güvenli liman', 'jeopolitik',
  'savaş', 'gerilim', 'kriz', 'enflasyon', 'faiz indirim', 'merkez bankası alım', 'rezerv',
  'rise', 'rises', 'rally', 'surge', 'record', 'geopolitic', 'war', 'tension', 'conflict',
  'inflation', 'rate cut', 'central bank', 'safe haven', 'softer dollar', 'risk'
];

const NEGATIVE_GOLD_KEYWORDS = [
  'düştü', 'düşüş', 'geriledi', 'satış baskısı', 'fren', 'faiz artır', 'sıkılaşma',
  'ateşkes', 'barış', 'güçlü dolar', 'kâr satışı', 'sert düş',
  'fall', 'falls', 'drop', 'loss', 'decline', 'rate hike', 'hawkish', 'strong dollar',
  'ceasefire', 'sell-off', 'slump', 'retreat'
];

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .trim();
}

export function classifyHeadline(title, region) {
  const lower = String(title || '').toLowerCase();
  let posHits = 0;
  let negHits = 0;

  for (const kw of POSITIVE_GOLD_KEYWORDS) {
    if (lower.includes(kw)) posHits += 1;
  }
  for (const kw of NEGATIVE_GOLD_KEYWORDS) {
    if (lower.includes(kw)) negHits += 1;
  }

  let sentiment = 'neutral';
  let score = 0;
  let impactLabel = 'Nötr / İzle';

  if (posHits > negHits) {
    sentiment = 'positive';
    score = Math.min(2, posHits - negHits);
    impactLabel = region.includes('Dünya') ? 'Küresel Destek' : 'Altın / Kur Pozitif';
  } else if (negHits > posHits) {
    sentiment = 'negative';
    score = -Math.min(2, negHits - posHits);
    impactLabel = 'Kısa Vade Baskı';
  }

  return { sentiment, score, impactLabel };
}

function parseRssXml(xml, region) {
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRegex.exec(xml)) !== null && items.length < 6) {
    const block = match[1];
    const rawTitle = block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '';
    const rawLink = block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] || '';
    const rawDate = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] || '';
    const rawSource = block.match(/<source[^>]*>([\s\S]*?)<\/source>/i)?.[1] || '';

    let title = decodeXmlEntities(rawTitle);
    let source = decodeXmlEntities(rawSource);
    // Google News appends " - Source Name" to title
    const dashIdx = title.lastIndexOf(' - ');
    if (dashIdx > 18) {
      if (!source) source = title.slice(dashIdx + 3).trim();
      title = title.slice(0, dashIdx).trim();
    }
    if (!title || title.length < 12) continue;

    const cls = classifyHeadline(title, region);
    items.push({
      title,
      source: source || region,
      region,
      pubDate: rawDate ? new Date(rawDate).toISOString() : new Date().toISOString(),
      link: decodeXmlEntities(rawLink),
      sentiment: cls.sentiment,
      score: cls.score,
      impactLabel: cls.impactLabel
    });
  }
  return items;
}

function sma(values, period) {
  if (!values.length) return 0;
  const slice = values.slice(-Math.min(period, values.length));
  return slice.reduce((acc, v) => acc + v, 0) / slice.length;
}

export function computeRSI(values, period = 14) {
  if (!Array.isArray(values) || values.length < 3) return 50;
  const effectivePeriod = Math.min(period, values.length - 1);
  let gains = 0;
  let losses = 0;
  for (let i = values.length - effectivePeriod; i < values.length; i++) {
    const diff = values[i] - values[i - 1];
    if (diff > 0) gains += diff;
    else losses += Math.abs(diff);
  }
  const avgGain = gains / effectivePeriod;
  const avgLoss = losses / effectivePeriod;
  if (avgLoss === 0) return avgGain === 0 ? 50 : 95;
  const rs = avgGain / avgLoss;
  return Number((100 - 100 / (1 + rs)).toFixed(1));
}

function computeVolatilityPct(values) {
  if (values.length < 4) return 15;
  const returns = [];
  for (let i = 1; i < values.length; i++) {
    if (values[i - 1] > 0) {
      returns.push((values[i] - values[i - 1]) / values[i - 1]);
    }
  }
  if (!returns.length) return 15;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, r) => a + (r - mean) ** 2, 0) / returns.length;
  // Weekly series -> annualize with sqrt(52)
  return Number((Math.sqrt(variance) * Math.sqrt(52) * 100).toFixed(1));
}

/**
 * Pure quantitative & Investing.com-style technical summary engine over 5Y + 1M series.
 */
export function computeTechnicalProfile(points5Y, points1M, livePrice, decimals = 2) {
  const vals5Y = (points5Y || []).map((p) => p.v).filter((v) => Number.isFinite(v) && v > 0);
  const vals1M = (points1M || []).map((p) => p.v).filter((v) => Number.isFinite(v) && v > 0);

  const current = livePrice > 0 ? livePrice : vals5Y[vals5Y.length - 1] || 100;
  const min5Y = vals5Y.length ? Math.min(...vals5Y, current) : current * 0.4;
  const max5Y = vals5Y.length ? Math.max(...vals5Y, current) : current * 1.1;
  const start5Y = vals5Y[0] || current;
  const start1Y = vals5Y.length >= 52 ? vals5Y[vals5Y.length - 52] : start5Y;
  const start1M = vals1M[0] || (vals5Y.length >= 5 ? vals5Y[vals5Y.length - 5] : current);
  const start1W = vals1M.length >= 6 ? vals1M[vals1M.length - 6] : start1M;

  const return5YPct = start5Y > 0 ? Number((((current - start5Y) / start5Y) * 100).toFixed(1)) : 0;
  const return1YPct = start1Y > 0 ? Number((((current - start1Y) / start1Y) * 100).toFixed(1)) : 0;
  const return1MPct = start1M > 0 ? Number((((current - start1M) / start1M) * 100).toFixed(2)) : 0;
  const momentum5dPct = start1W > 0 ? Number((((current - start1W) / start1W) * 100).toFixed(2)) : 0;

  const range5Y = Math.max(0.0001, max5Y - min5Y);
  const percentile5Y = Number(Math.max(0, Math.min(100, ((current - min5Y) / range5Y) * 100)).toFixed(1));
  const distFromAthPct = max5Y > 0 ? Number((((current - max5Y) / max5Y) * 100).toFixed(2)) : 0;

  const sma20w = Number(sma(vals5Y, 20).toFixed(decimals));
  const sma50w = Number(sma(vals5Y, 50).toFixed(decimals));
  const sma200w = Number(sma(vals5Y, 200).toFixed(decimals));
  const rsiDaily = computeRSI(vals1M.length >= 10 ? vals1M : vals5Y, 14);
  const rsiWeekly = computeRSI(vals5Y, 14);
  const volatilityPct = computeVolatilityPct(vals5Y.slice(-52));

  // Support & resistance levels derived from recent 1M range + SMA20w/50w
  const recentLow = vals1M.length ? Math.min(...vals1M) : current * 0.96;
  const recentHigh = vals1M.length ? Math.max(...vals1M) : current * 1.04;
  const support1 = Number(Math.min(current * 0.985, Math.max(recentLow, current * 0.955)).toFixed(decimals));
  const support2 = Number(Math.min(support1 * 0.965, Math.max(sma20w || current * 0.91, current * 0.90)).toFixed(decimals));
  const resistance1 = Number(Math.max(current * 1.02, recentHigh).toFixed(decimals));
  const resistance2 = Number(Math.max(resistance1 * 1.045, max5Y).toFixed(decimals));

  // Investing.com-style multi-indicator voting
  let buyVotes = 0;
  let sellVotes = 0;
  let neutralVotes = 0;

  const vote = (signal) => {
    if (signal === 'buy') buyVotes += 1;
    else if (signal === 'sell') sellVotes += 1;
    else neutralVotes += 1;
  };

  // 1. SMA-20w trend
  vote(current > sma20w * 1.005 ? 'buy' : current < sma20w * 0.995 ? 'sell' : 'neutral');
  // 2. SMA-50w trend
  vote(current > sma50w * 1.01 ? 'buy' : current < sma50w * 0.99 ? 'sell' : 'neutral');
  // 3. SMA-200w structural 5Y trend
  vote(current > sma200w ? 'buy' : 'sell');
  // 4. Daily RSI-14
  vote(rsiDaily < 38 ? 'buy' : rsiDaily > 72 ? 'sell' : rsiDaily >= 52 ? 'buy' : 'neutral');
  // 5. Weekly RSI-14
  vote(rsiWeekly < 42 ? 'buy' : rsiWeekly > 76 ? 'sell' : rsiWeekly >= 50 ? 'buy' : 'neutral');
  // 6. Short-term 5-day momentum
  vote(momentum5dPct > 0.6 ? 'buy' : momentum5dPct < -0.6 ? 'sell' : 'neutral');
  // 7. 1-month momentum
  vote(return1MPct > 1.2 ? 'buy' : return1MPct < -1.2 ? 'sell' : 'neutral');

  const totalVotes = buyVotes + sellVotes + neutralVotes;
  const rawScore = Math.round(((buyVotes - sellVotes) / Math.max(1, totalVotes)) * 100);

  const isOverbought = rsiDaily > 72 || rsiWeekly > 76;
  const isOversold = rsiDaily < 32 || rsiWeekly < 35;

  let technicalSummary = 'Yatay / Kararsız';
  let technicalTone = 'gold';
  if (rawScore >= 55) {
    technicalSummary = isOverbought ? 'Yükseliş (Aşırı Alım)' : 'Güçlü Yükseliş';
    technicalTone = isOverbought ? 'gold' : 'up';
  } else if (rawScore >= 20) {
    technicalSummary = isOverbought ? 'Yükseliş (Aşırı Alım)' : 'Yükseliş Eğilimi';
    technicalTone = isOverbought ? 'gold' : 'up';
  } else if (rawScore <= -55) {
    technicalSummary = isOversold ? 'Düşüş (Aşırı Satım)' : 'Güçlü Düşüş';
    technicalTone = isOversold ? 'gold' : 'down';
  } else if (rawScore <= -20) {
    technicalSummary = isOversold ? 'Düşüş (Aşırı Satım)' : 'Düşüş Eğilimi';
    technicalTone = isOversold ? 'gold' : 'down';
  }

  let decisionNote = `${buyVotes}/${totalVotes} gösterge pozitif • RSI ${rsiDaily}`;
  if (isOverbought) {
    decisionNote = `RSI ${rsiDaily} aşırı alım — tek seferde girişte düzeltme riski`;
  } else if (isOversold) {
    decisionNote = `RSI ${rsiDaily} aşırı satım — dip tepkisi için kademeli izle`;
  } else if (distFromAthPct > -2.5 && rawScore > 0) {
    decisionNote = `${buyVotes}/${totalVotes} yukarı • 5Y zirvesine yakın (%${Math.abs(distFromAthPct).toFixed(1)}), kademeli izle`;
  } else if (rawScore >= 20) {
    decisionNote = `${buyVotes}/${totalVotes} gösterge yukarı • RSI ${rsiDaily} (dengeli)`;
  } else if (rawScore <= -20) {
    decisionNote = `${sellVotes}/${totalVotes} gösterge aşağı • RSI ${rsiDaily} • destekleri izle`;
  }

  return {
    current,
    min5Y: Number(min5Y.toFixed(decimals)),
    max5Y: Number(max5Y.toFixed(decimals)),
    return5YPct,
    return1YPct,
    return1MPct,
    momentum5dPct,
    percentile5Y,
    distFromAthPct,
    sma20w,
    sma50w,
    sma200w,
    rsiDaily,
    rsiWeekly,
    volatilityPct,
    levels: { support1, support2, resistance1, resistance2 },
    gauge: {
      summary: technicalSummary,
      tone: technicalTone,
      score: rawScore,
      buyVotes,
      neutralVotes,
      sellVotes,
      overbought: isOverbought,
      oversold: isOversold,
      decisionNote
    }
  };
}

export const DEPOSIT_DEFAULTS = {
  welcomeRatePct: 44.0, // 2026 Aralık güncel Hoş Geldin (ilk 32 gün) ortalama üst bandı
  followUpRatePct: 37.5, // Hoş geldin sonrası devam/standart mevduat oranı
  welcomeDays: 32,
  bsmvRate: 0.002,
  bankPresets: [
    { name: 'Ziraat Dinamik', welcomeRate: 45.0, followUpRate: 38.0, welcomeDays: 32 },
    { name: 'Enpara.com', welcomeRate: 42.5, followUpRate: 38.5, welcomeDays: 32 },
    { name: 'Garanti BBVA e-Vadeli', welcomeRate: 44.0, followUpRate: 37.0, welcomeDays: 32 },
    { name: 'Akbank / İş Bankası', welcomeRate: 43.0, followUpRate: 36.5, welcomeDays: 32 },
    { name: 'Fibabanka Kiraz', welcomeRate: 44.5, followUpRate: 38.0, welcomeDays: 32 }
  ]
};

const TR_MONTHS = {
  ocak: 0,
  subat: 1,
  şubat: 1,
  mart: 2,
  nisan: 3,
  mayis: 4,
  mayıs: 4,
  haziran: 5,
  temmuz: 6,
  agustos: 7,
  ağustos: 7,
  eylul: 8,
  eylül: 8,
  ekim: 9,
  kasim: 10,
  kasım: 10,
  aralik: 11,
  aralık: 11
};

export function getDepositStopajRate(days) {
  if (days <= 180) return 0.175; // 6 aya kadar %17,5
  if (days <= 365) return 0.15; // 1 yıla kadar %15
  return 0.10; // 1 yıl üzeri %10
}

/**
 * Parses natural Turkish investor questions like:
 * "300 bin tl var şubat ayının 14 üne kadar kalacak altın mı faizde mi kalsın"
 */
const BANK_TO_FUND_MAP = [
  { re: /(yap[ıi]\s*kredi|\bykb\b|yfbl1|\bylb\b)/i, code: 'YFBL1', bank: 'Yapı Kredi' },
  { re: /(i[şs]\s*bank|\bti1\b|\bti2\b)/i, code: 'TI1', bank: 'İş Bankası' },
  { re: /(garanti|\bgtl\b|\bgal\b)/i, code: 'GTL', bank: 'Garanti BBVA' },
  { re: /(akbank|\bale\b|\bapf\b)/i, code: 'ALE', bank: 'Akbank' },
  { re: /(ziraat|\bzbj\b|\btzl\b)/i, code: 'ZBJ', bank: 'Ziraat Bankası' },
  { re: /(kuveyt|\bklu\b|\bktm\b)/i, code: 'KLU', bank: 'Kuveyt Türk' },
  { re: /(denizbank|deniz\s*portf|\bdly\b)/i, code: 'DLY', bank: 'DenizBank' },
  { re: /(\bqnb\b|finansbank|\bfi5\b)/i, code: 'FI5', bank: 'QNB' },
  { re: /(vak[ıi]f|\bvk6\b)/i, code: 'VK6', bank: 'VakıfBank' }
];

const KNOWN_FUND_CODES_RE = /\b(YFBL1|YLB|TI1|TI2|PPN|HVT|ALE|ZBJ|KLU|RPP|BGP|NVB|DLY|NRG|GTL|FI5|VK6|IJP|AC4|PPZ|HYV|EIL|MPF|DCB|GO6|OJK|TP2|KTV|KZL|AFT|YAY|MAC|NNF|IIH|GMR|TCD|TCA|GGK|MKG|KZL)\b/i;

export function parseTurkishQuestionParams(question, now = new Date()) {
  const q = String(question || '').toLowerCase();
  const qRaw = String(question || '');
  const parsed = {
    amount: null,
    days: null,
    targetDateIso: null,
    isCompare: false,
    isFund: false,
    onlyKatilim: false,
    requestedFundCode: null,
    requestedBank: null,
    isCreditCard: false
  };
  if (!q) return parsed;

  const explicitCodeMatch = qRaw.match(KNOWN_FUND_CODES_RE);
  if (explicitCodeMatch) {
    parsed.requestedFundCode = explicitCodeMatch[1].toUpperCase();
    parsed.isFund = true;
  }
  for (const entry of BANK_TO_FUND_MAP) {
    if (entry.re.test(qRaw)) {
      parsed.requestedBank = entry.bank;
      if (!parsed.requestedFundCode) parsed.requestedFundCode = entry.code;
      break;
    }
  }
  if (/(kredi kart|kart borc|ekstre|son [öo]deme|son g[üu]n)/.test(q)) {
    parsed.isCreditCard = true;
    parsed.isFund = true;
  }
  if (/(fon|fonda|fondan|fonu|tefas|para piyasas|ppf|kredi kart|t\+1|t\+0|\bt1\b|\bt0\b|likit)/.test(q)) {
    parsed.isFund = true;
  }
  if (/(katılım|katilim|faizsiz|helal)/.test(q)) {
    parsed.onlyKatilim = true;
  }
  if (!parsed.isFund && /(faiz|mevduat|vadeli|altın mı faiz|faizde mi|faiz mi)/.test(q)) {
    parsed.isCompare = true;
  }

  // Amount parsing: "300 bin tl", "1,5 milyon tl", "300.000 tl", "100000 binliram"
  const milyonMatch = q.match(/(\d+(?:[.,]\d+)?)\s*milyon/);
  const binMatch = q.match(/(\d+(?:[.,]\d+)?)\s*bin/);
  const rawTryMatch = q.match(/(\d{1,3}(?:\.\d{3})+|\d{4,9})\s*(?:tl|₺|lira|liram)/);

  if (milyonMatch) {
    parsed.amount = Math.round(Number.parseFloat(milyonMatch[1].replace(',', '.')) * 1_000_000);
  } else if (binMatch) {
    const n = Number.parseFloat(binMatch[1].replace(',', '.'));
    // Guard against user writing "100000 binliram" (already written in full TL)
    parsed.amount = Math.round(n >= 10000 ? n : n * 1_000);
  } else if (rawTryMatch) {
    parsed.amount = Math.round(Number.parseFloat(rawTryMatch[1].replace(/\./g, '')));
  }

  // Date parsing: "14 şubat" or "şubat ayının 14 üne kadar" or "65 gün" or "2 ay"
  const monthNames = Object.keys(TR_MONTHS).join('|');
  const dayFirst = q.match(new RegExp(`(\\d{1,2})\\s*(${monthNames})`, 'i'));
  const monthFirst = q.match(new RegExp(`(${monthNames})(?:\\s+ay[ıi]n[ıi]n|\\s+at[ıi]n[ıi]n)?\\s*(\\d{1,2})`, 'i'));

  let targetDay = null;
  let targetMonth = null;
  if (dayFirst) {
    targetDay = Number.parseInt(dayFirst[1], 10);
    targetMonth = TR_MONTHS[dayFirst[2].toLowerCase()];
  } else if (monthFirst) {
    targetMonth = TR_MONTHS[monthFirst[1].toLowerCase()];
    targetDay = Number.parseInt(monthFirst[2], 10);
  }

  if (targetMonth !== null && Number.isFinite(targetDay) && targetDay >= 1 && targetDay <= 31) {
    const startUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    let year = now.getUTCFullYear();
    let cand = Date.UTC(year, targetMonth, targetDay);
    if (cand <= startUtc) {
      year += 1;
      cand = Date.UTC(year, targetMonth, targetDay);
    }
    const diffDays = Math.max(1, Math.round((cand - startUtc) / 86400000));
    parsed.days = Math.min(730, diffDays);
    parsed.targetDateIso = new Date(cand).toISOString().slice(0, 10);
  } else {
    const daysMatch = q.match(/(\d{1,3})\s*g[üu]n/);
    const weeksNumMatch = q.match(/(\d{1,2})\s*hafta/);
    const weeksWordMatch = q.match(/\b(bir|iki|[üu][çc]|d[öo]rt|be[şs]|alt[ıi])\s*hafta/);
    const thisWeekMatch = /\bbu\s+hafta\b/.test(q);
    const monthsMatch = q.match(/(\d{1,2})\s*ay/);
    const wordMap = { bir: 1, iki: 2, uc: 3, üç: 3, dort: 4, dört: 4, bes: 5, beş: 5, alti: 6, altı: 6 };
    if (daysMatch) {
      parsed.days = Math.max(1, Math.min(730, Number.parseInt(daysMatch[1], 10)));
    } else if (weeksNumMatch) {
      parsed.days = Math.max(7, Math.min(730, Number.parseInt(weeksNumMatch[1], 10) * 7));
    } else if (weeksWordMatch) {
      const wKey = weeksWordMatch[1].replace(/[üçöşı]/g, (c) => ({ ü: 'u', ç: 'c', ö: 'o', ş: 's', ı: 'i' }[c] || c));
      parsed.days = (wordMap[wKey] || 1) * 7;
    } else if (thisWeekMatch) {
      parsed.days = 7;
    } else if (monthsMatch) {
      parsed.days = Math.max(7, Math.min(730, Number.parseInt(monthsMatch[1], 10) * 30));
    }
  }

  // Detect BIST stock / index mentioned in free-text question (all 52 BIST_SYMBOLS + common Turkish aliases)
  const normTr = (s) =>
    String(s || '')
      .toLowerCase()
      .replace(/ç/g, 'c')
      .replace(/ğ/g, 'g')
      .replace(/ı/g, 'i')
      .replace(/İ/g, 'i')
      .replace(/ö/g, 'o')
      .replace(/ş/g, 's')
      .replace(/ü/g, 'u');
  const qNorm = normTr(qRaw);
  const asksStock = /(hisse|borsa|bist|senedi|senet|lot|temettu|temettü|f\/k|pd\/dd|teknik|grafik)/.test(qNorm);

  // Detect portfolio review, general allocation/budget planning, risk preference, and silver
  parsed.isPortfolioReview = /(portfoyum|sepetim|varliklarim)/.test(qNorm);
  parsed.isAllocation =
    !parsed.isPortfolioReview &&
    /(neye\s+yat|nereye\s+yat|nerede\s+yat|nerede\s+degerlendir|nasil\s+degerlendir|sepet\s+oner|ne\s+almaliyim|yatirim\s+yapmaliyim)/.test(
      qNorm
    );
  parsed.riskPref = /(dusuk\s*risk|riskim\s*dusuk|risksiz|guvenli|garanti|kaybetmek\s*isteme)/.test(qNorm)
    ? 'low'
    : /(yuksek\s*getiri|agresif|risk\s*al)/.test(qNorm)
      ? 'high'
      : 'balanced';
  parsed.asksSilver = /\bgumus\b/.test(qNorm);

  const BIST_ALIASES = [
    { re: /\b(tupras|tuprash|tuprs)\b/, id: 'TUPRS' },
    { re: /\b(thy|thyao|turk\s*hava)\b/, id: 'THYAO' },
    { re: /\b(aselsan|asels)\b/, id: 'ASELS' },
    { re: /\b(koc\s*holding|kchol)\b/, id: 'KCHOL' },
    { re: /\b(sabanci|sahol)\b/, id: 'SAHOL' },
    { re: /\b(eregli|eregl|erdemir)\b/, id: 'EREGL' },
    { re: /\b(sisecam|sise)\b/, id: 'SISE' },
    { re: /\b(bim|bimas)\b/, id: 'BIMAS' },
    { re: /\b(ford\s*otosan|froto)\b/, id: 'FROTO' },
    { re: /\b(tofas|toaso)\b/, id: 'TOASO' },
    { re: /\b(pegasus|pgsus)\b/, id: 'PGSUS' },
    { re: /\b(tav\s*hava|tavhl)\b/, id: 'TAVHL' },
    { re: /\b(turkcell|tcell)\b/, id: 'TCELL' },
    { re: /\b(turk\s*telekom|ttkom)\b/, id: 'TTKOM' },
    { re: /\b(migros|mgros)\b/, id: 'MGROS' },
    { re: /\b(arcelik|arclk)\b/, id: 'ARCLK' },
    { re: /\b(vestel|vestl)\b/, id: 'VESTL' },
    { re: /\b(astor)\b/, id: 'ASTOR' },
    { re: /\b(sasa)\b/, id: 'SASA' },
    { re: /\b(petkim|petkm)\b/, id: 'PETKM' },
    { re: /\b(kardemir|krdmd)\b/, id: 'KRDMD' },
    { re: /\b(koza\s*altin|kozal)\b/, id: 'KOZAL' },
    { re: /\b(koza\s*anadolu|kozaa)\b/, id: 'KOZAA' },
    { re: /\b(ulker)\b/, id: 'ULKER' },
    { re: /\b(emlak\s*konut|ekgyo)\b/, id: 'EKGYO' },
    { re: /\b(dogus\s*oto|doas)\b/, id: 'DOAS' },
    { re: /\b(turk\s*traktor|ttrak)\b/, id: 'TTRAK' },
    { re: /\b(coca\s*cola|ccola)\b/, id: 'CCOLA' },
    { re: /\b(anadolu\s*efes|aefes)\b/, id: 'AEFES' },
    { re: /\b(enerjisa|enjsa)\b/, id: 'ENJSA' },
    { re: /\b(aksa\s*enerji|aksen)\b/, id: 'AKSEN' },
    { re: /\b(kontrolmatik|kontr)\b/, id: 'KONTR' },
    { re: /\b(hektas|hekts)\b/, id: 'HEKTS' },
    { re: /\b(gubre\s*fabrik|gubrf)\b/, id: 'GUBRF' },
    { re: /\b(enka|enkai)\b/, id: 'ENKAI' },
    { re: /\b(oyak\s*cimento|oyakc)\b/, id: 'OYAKC' },
    { re: /\b(cimsa)\b/, id: 'CIMSA' },
    { re: /\b(sok\s*market|sokm)\b/, id: 'SOKM' },
    { re: /\b(mia\s*teknoloji|miatk)\b/, id: 'MIATK' },
    { re: /\b(logo\s*yazilim|\blogo\b)\b/, id: 'LOGO' },
    { re: /\b(turkiye\s*sigorta|tursg)\b/, id: 'TURSG' },
    { re: /\b(anadolu\s*sigorta|ansgr)\b/, id: 'ANSGR' },
    { re: /\b(anadolu\s*grubu|aghol)\b/, id: 'AGHOL' },
    { re: /\b(dogan\s*holding|dohol)\b/, id: 'DOHOL' },
    { re: /\b(bist\s*100|xu100)\b/, id: 'XU100' },
    { re: /\b(bist\s*30|xu030)\b/, id: 'XU030' }
  ];

  // Bank stocks: only match as BIST stock if explicit ticker OR user mentions "hisse/borsa/senet" (not TEFAS fund!)
  const BANK_STOCK_ALIASES = [
    { ticker: /\bgaran\b/, nameRe: /\bgaranti\b/, id: 'GARAN' },
    { ticker: /\bakbnk\b/, nameRe: /\bakbank\b/, id: 'AKBNK' },
    { ticker: /\bykbnk\b/, nameRe: /yapi\s*kredi/, id: 'YKBNK' },
    { ticker: /\bisctr\b/, nameRe: /is\s*bank/, id: 'ISCTR' },
    { ticker: /\bvakbn\b/, nameRe: /vakif\s*bank/, id: 'VAKBN' },
    { ticker: /\bhalkb\b/, nameRe: /halk\s*bank/, id: 'HALKB' },
    { ticker: /\btskb\b/, nameRe: /\btskb\b/, id: 'TSKB' }
  ];

  let detectedBist = null;
  for (const b of BIST_ALIASES) {
    if (b.re.test(qNorm)) {
      detectedBist = b.id;
      break;
    }
  }
  if (!detectedBist) {
    for (const bs of BANK_STOCK_ALIASES) {
      if (bs.ticker.test(qNorm) || (asksStock && !parsed.isFund && bs.nameRe.test(qNorm))) {
        detectedBist = bs.id;
        break;
      }
    }
  }
  if (!detectedBist) {
    // Fallback: match any BIST_SYMBOLS exact ticker word in question
    for (const item of BIST_SYMBOLS) {
      const codeRe = new RegExp(`\\b${item.id.toLowerCase()}\\b`, 'i');
      if (codeRe.test(qNorm)) {
        detectedBist = item.id;
        break;
      }
    }
  }

  // Detect specific instrument mentioned in free-text question
  if (detectedBist) {
    parsed.detectedSymbol = detectedBist;
    parsed.isBist = true;
    // If user explicitly named a BIST stock (e.g. Tüpraş / TUPRS), do not hijack as TEFAS fund unless fund explicitly mentioned
    if (!/(fon|tefas|para piyasas|ppf|kredi kart)/.test(q)) {
      parsed.isFund = false;
      parsed.requestedFundCode = null;
    }
  } else if (/[çc]eyrek/.test(q)) parsed.detectedSymbol = 'CEYREK';
  else if (/yar[ıi]m\s*alt[ıi]n/.test(q)) parsed.detectedSymbol = 'YARIM';
  else if (/tam\s*alt[ıi]n/.test(q)) parsed.detectedSymbol = 'TAM';
  else if (/(ata\s*alt[ıi]n|cumhuriyet\s*alt[ıi]n)/.test(q)) parsed.detectedSymbol = 'ATA';
  else if (/has\s*alt[ıi]n/.test(q)) parsed.detectedSymbol = 'HAS';
  else if (/ons\s*alt[ıi]n|\bons\b/.test(q)) parsed.detectedSymbol = 'ONS';
  else if (/gram\s*alt[ıi]n|\bgram\b/.test(q)) parsed.detectedSymbol = 'GRAM24';
  else if (/(dolar|\busd\b)/.test(q) && !parsed.isFund) parsed.detectedSymbol = 'USDTRY';
  else if (/(euro|avro|\beur\b)/.test(q) && !parsed.isFund) parsed.detectedSymbol = 'EURTRY';

  // Detect single indivisible piece (e.g. "bir adet çeyrek altın", "1 tam altın") so advisor never says "split into 2-3 pieces"
  const pluralCountMatch = q.match(/\b([2-9]|\d{2,})\s*(adet|tane|[çc]eyrek|yar[ıi]m|tam|ata|gram)/);
  const explicitSingle = /(bir\s+adet|\b1\s+adet|tek\s+adet|bir\s+tane|\b1\s+tane|tek\s+[çc]eyrek|bir\s+[çc]eyrek|tek\s+yar[ıi]m|bir\s+yar[ıi]m|tek\s+tam|bir\s+tam|tek\s+ata|bir\s+ata|bir\s+gram|\b1\s+gram)/.test(
    q
  );
  parsed.isSinglePiece =
    !parsed.isBist &&
    (explicitSingle || (['CEYREK', 'YARIM', 'TAM', 'ATA'].includes(parsed.detectedSymbol) && !pluralCountMatch));

  return parsed;
}

/**
 * Computes institutional multi-timeframe BIST equity analysis:
 * - Intraday / Short-term: 15 dk, 1 Saat, 4 Saat momentum & direction
 * - Swing / Mid-term: Günlük, 7 Gün, 15 Gün, 30 Gün real returns
 * - Institutional Trend: 50 Gün (SMA50), 100 Gün (SMA100), 200 Gün (SMA200) moving averages + Golden/Death Cross
 */
export function computeBistMultiTimeframe(points1G, points1M, points1Y, livePrice, decimals = 2) {
  const valid1G = (points1G || []).filter((p) => p && Number.isFinite(p.v) && p.v > 0);
  const valid1M = (points1M || []).filter((p) => p && Number.isFinite(p.v) && p.v > 0);
  const valid1Y = (points1Y || []).filter((p) => p && Number.isFinite(p.v) && p.v > 0);
  const current = livePrice > 0 ? livePrice : valid1Y[valid1Y.length - 1]?.v || 100;

  const pctMove = (base) => (base > 0 ? Number((((current - base) / base) * 100).toFixed(2)) : 0);
  const labelDir = (pct, thresh = 0.25) => (pct > thresh ? 'Alıcılı' : pct < -thresh ? 'Satıcılı' : 'Yatay');

  // Short-term intraday (15dk / 1s / 4s) from 1G or 1M tail
  const intra = valid1G.length >= 6 ? valid1G : valid1M;
  const p15m = intra.length >= 2 ? intra[Math.max(0, intra.length - 2)].v : current;
  const p1h = intra.length >= 4 ? intra[Math.max(0, intra.length - 4)].v : p15m;
  const p4h = intra.length >= 12 ? intra[Math.max(0, intra.length - 12)].v : intra[0]?.v || current;
  const ret15m = pctMove(p15m);
  const ret1h = pctMove(p1h);
  const ret4h = pctMove(p4h);

  // Daily return windows: 7g, 15g, 30g, 50g, 100g, 200g
  const latestT = valid1Y.length ? valid1Y[valid1Y.length - 1].t : Date.now();
  const findDaysAgo = (days) => {
    if (!valid1Y.length) return current;
    const targetT = latestT - days * 86400000;
    let nearest = valid1Y[0];
    let bestDiff = Infinity;
    for (const p of valid1Y) {
      const diff = Math.abs(p.t - targetT);
      if (diff < bestDiff) {
        bestDiff = diff;
        nearest = p;
      }
    }
    return nearest.v > 0 ? nearest.v : current;
  };

  const ret7d = pctMove(findDaysAgo(7));
  const ret15d = pctMove(findDaysAgo(15));
  const ret30d = pctMove(findDaysAgo(30));
  const ret50d = pctMove(findDaysAgo(50));
  const ret100d = pctMove(findDaysAgo(100));
  const ret200d = pctMove(findDaysAgo(200));

  // Moving averages (SMA50, SMA100, SMA200) from 1Y daily closes
  const closes = valid1Y.map((p) => p.v);
  const calcSma = (n) => {
    if (!closes.length) return current;
    const slice = closes.slice(-Math.min(n, closes.length));
    const avg = slice.reduce((a, b) => a + b, 0) / slice.length;
    return Number(avg.toFixed(decimals));
  };
  const sma50 = calcSma(50);
  const sma100 = calcSma(100);
  const sma200 = calcSma(200);
  const above50 = current >= sma50;
  const above100 = current >= sma100;
  const above200 = current >= sma200;
  const goldenCross = sma50 >= sma200;

  const shortScore = (ret15m > 0.15 ? 1 : ret15m < -0.15 ? -1 : 0) + (ret1h > 0.25 ? 1 : ret1h < -0.25 ? -1 : 0) + (ret4h > 0.4 ? 1 : ret4h < -0.4 ? -1 : 0);
  const midScore = (ret7d > 0.8 ? 1 : ret7d < -0.8 ? -1 : 0) + (ret15d > 1.2 ? 1 : ret15d < -1.2 ? -1 : 0) + (ret30d > 2 ? 1 : ret30d < -2 ? -1 : 0);
  const longScore = (above50 ? 1 : -1) + (above100 ? 1 : -1) + (above200 ? 1 : -1);

  return {
    intraday: {
      m15: { label: '15 dk', pct: ret15m, dir: labelDir(ret15m, 0.15) },
      h1: { label: '1 Saat', pct: ret1h, dir: labelDir(ret1h, 0.25) },
      h4: { label: '4 Saat', pct: ret4h, dir: labelDir(ret4h, 0.4) },
      summary: shortScore >= 1 ? 'Kısa vade alıcılı' : shortScore <= -1 ? 'Kısa vade satıcılı' : 'Kısa vade yatay'
    },
    swing: {
      d7: { label: '7 Gün', pct: ret7d },
      d15: { label: '15 Gün', pct: ret15d },
      d30: { label: '30 Gün', pct: ret30d },
      summary: midScore >= 1 ? 'Orta vade pozitif' : midScore <= -1 ? 'Orta vade zayıf' : 'Orta vade dengeli'
    },
    movingAverages: {
      sma50,
      sma100,
      sma200,
      ret50d,
      ret100d,
      ret200d,
      above50,
      above100,
      above200,
      goldenCross,
      summary:
        longScore === 3
          ? '50/100/200g üstünde — Ana Trend Yukarı'
          : longScore === -3
            ? '50/100/200g altında — Ana Trend Baskılı'
            : above200
              ? '200g üstünde — Uzun Vade Pozitif, Kısa Düzeltme'
              : '200g altında — Kırılım Beklenmeli'
    },
    shortScore,
    midScore,
    longScore
  };
}

/**
 * Computes exact Turkish stepped deposit return:
 * - Period 1 (first welcomeDays, e.g. 32d): high welcome rate (Hoş Geldin Faizi)
 * - Period 2+ (remaining days, rolled every 32d): lower follow-up rate (Devam Faizi)
 * - Automatic 2026 TL stopaj deduction (17.5% <=180d, 15% <=365d, 10% >365d)
 * Also computes bank-hopping (switching to another bank's welcome rate after Period 1).
 */
export function calculateSteppedDeposit({
  principal = 300000,
  days = 65,
  welcomeRatePct = DEPOSIT_DEFAULTS.welcomeRatePct,
  followUpRatePct = DEPOSIT_DEFAULTS.followUpRatePct,
  welcomeDays = DEPOSIT_DEFAULTS.welcomeDays
} = {}) {
  const safePrincipal = Math.max(1000, Number(principal) || 300000);
  const safeDays = Math.max(1, Math.min(730, Math.round(Number(days) || 65)));
  const wRate = Math.max(1, Math.min(100, Number(welcomeRatePct) || DEPOSIT_DEFAULTS.welcomeRatePct));
  const fRate = Math.max(1, Math.min(100, Number(followUpRatePct) || DEPOSIT_DEFAULTS.followUpRatePct));
  const wDays = Math.max(1, Math.min(90, Math.round(Number(welcomeDays) || DEPOSIT_DEFAULTS.welcomeDays)));
  const stopajRate = getDepositStopajRate(safeDays);

  const periods = [];
  let balance = safePrincipal;
  let remaining = safeDays;
  let totalGross = 0;
  let totalStopaj = 0;
  let totalNet = 0;
  let periodIndex = 1;

  while (remaining > 0) {
    const isWelcome = periodIndex === 1;
    const chunkDays = isWelcome ? Math.min(remaining, wDays) : Math.min(remaining, 32);
    const rate = isWelcome ? wRate : fRate;
    const gross = balance * (rate / 100) * (chunkDays / 365);
    const stopaj = gross * stopajRate;
    const net = gross - stopaj;
    const endBalance = balance + net;

    periods.push({
      index: periodIndex,
      label: isWelcome
        ? `1. Dönem — Hoş Geldin (${chunkDays} gün)`
        : `${periodIndex}. Dönem — Devam Faizi (${chunkDays} gün)`,
      days: chunkDays,
      ratePct: rate,
      startBalance: Number(balance.toFixed(2)),
      grossGain: Number(gross.toFixed(2)),
      stopajTax: Number(stopaj.toFixed(2)),
      netGain: Number(net.toFixed(2)),
      endBalance: Number(endBalance.toFixed(2))
    });

    balance = endBalance;
    totalGross += gross;
    totalStopaj += stopaj;
    totalNet += net;
    remaining -= chunkDays;
    periodIndex += 1;
  }

  // Bank-hopping comparison: keep welcomeRate across all 32-day rollovers
  let hopBalance = safePrincipal;
  let hopRem = safeDays;
  while (hopRem > 0) {
    const chunk = Math.min(hopRem, wDays);
    const gross = hopBalance * (wRate / 100) * (chunk / 365);
    hopBalance += gross * (1 - stopajRate);
    hopRem -= chunk;
  }
  const bankHopNetGain = Number((hopBalance - safePrincipal).toFixed(2));
  const bankHopBonus = Number(Math.max(0, bankHopNetGain - totalNet).toFixed(2));

  const effectiveNetPct = Number(((totalNet / safePrincipal) * 100).toFixed(2));
  const effectiveAnnualNetPct = Number(((totalNet / safePrincipal) * (365 / safeDays) * 100).toFixed(2));
  const blendedGrossRatePct = Number(
    (
      periods.reduce((acc, p) => acc + p.ratePct * p.days, 0) /
      Math.max(1, safeDays)
    ).toFixed(2)
  );

  return {
    principal: Number(safePrincipal.toFixed(2)),
    days: safeDays,
    welcomeRatePct: wRate,
    followUpRatePct: fRate,
    welcomeDays: wDays,
    stopajRatePct: Number((stopajRate * 100).toFixed(1)),
    blendedGrossRatePct,
    totalGrossGain: Number(totalGross.toFixed(2)),
    totalStopajTax: Number(totalStopaj.toFixed(2)),
    totalNetGain: Number(totalNet.toFixed(2)),
    finalBalance: Number(balance.toFixed(2)),
    effectiveNetPct,
    effectiveAnnualNetPct,
    bankHopNetGain,
    bankHopFinalBalance: Number(hopBalance.toFixed(2)),
    bankHopBonus,
    periods
  };
}

/**
 * Computes real 10 / 15 / 30 / 50 / 180-day market return windows from 1Y daily price history.
 */
export function computeMultiWindowReturns(points1Y, livePrice, decimals = 2) {
  const pts = (points1Y || []).filter((p) => p && Number.isFinite(p.t) && Number.isFinite(p.v) && p.v > 0);
  const current = livePrice > 0 ? livePrice : pts[pts.length - 1]?.v || 100;
  const latestT = pts.length ? pts[pts.length - 1].t : Date.now();
  const windows = [10, 15, 30, 50, 180];

  return windows.map((days) => {
    const targetT = latestT - days * 86400000;
    let nearest = pts[0] || { t: targetT, v: current };
    let bestDiff = Infinity;
    for (const p of pts) {
      const diff = Math.abs(p.t - targetT);
      if (diff < bestDiff) {
        bestDiff = diff;
        nearest = p;
      }
    }
    const startPrice = nearest.v > 0 ? nearest.v : current;
    const returnPct = Number((((current - startPrice) / startPrice) * 100).toFixed(2));
    const dailyRatePct = Number((returnPct / days).toFixed(3));
    const trend = returnPct > 0.5 ? 'up' : returnPct < -0.5 ? 'down' : 'flat';

    return {
      days,
      label: `${days} Gün`,
      startPrice: Number(startPrice.toFixed(decimals)),
      endPrice: Number(current.toFixed(decimals)),
      returnPct,
      dailyRatePct,
      trend
    };
  });
}

/**
 * Builds the complete Altın (or selected asset) vs Stepped TL Deposit decision dossier.
 */
export function buildGoldVsDepositComparison({
  principal,
  days,
  targetDateIso,
  welcomeRatePct,
  followUpRatePct,
  welcomeDays,
  liveBuy,
  liveSell,
  decimals,
  name,
  windows,
  tech,
  news
}) {
  const deposit = calculateSteppedDeposit({
    principal,
    days,
    welcomeRatePct,
    followUpRatePct,
    welcomeDays
  });

  // Realistic entry cost: BSMV %0,2 + live buy/sell spread
  const bsmvRate = DEPOSIT_DEFAULTS.bsmvRate;
  const entryUnitCost = liveSell * (1 + bsmvRate);
  const unitsBought = entryUnitCost > 0 ? deposit.principal / entryUnitCost : 0;
  const spreadRatio = liveSell > 0 ? Math.max(0.001, (liveSell - liveBuy) / liveSell) : 0.014;
  const entryExitFrictionPct = Number(((bsmvRate + spreadRatio) * 100).toFixed(2));

  // Exact breakeven price for Gold to match Deposit net final balance when sold at buy price
  const breakevenBuyPrice = unitsBought > 0 ? deposit.finalBalance / unitsBought : liveBuy;
  const requiredRisePct = liveBuy > 0 ? Number((((breakevenBuyPrice - liveBuy) / liveBuy) * 100).toFixed(2)) : 0;

  // Weighted historical daily drift from 10 / 15 / 30 / 50 / 180-day windows
  const weightMap = { 10: 0.14, 15: 0.16, 30: 0.24, 50: 0.24, 180: 0.22 };
  let weightedDailyPct = 0;
  for (const w of windows) {
    weightedDailyPct += (w.dailyRatePct || 0) * (weightMap[w.days] || 0.2);
  }
  // Temper extreme outliers & incorporate macro news bias
  const newsAdjDaily = (news?.sentimentScore || 0) * 0.008;
  const basePeriodPct = Math.max(-12, Math.min(28, (weightedDailyPct + newsAdjDaily) * deposit.days));
  const volScale = Math.max(2.5, Math.min(18, (tech.volatilityPct || 18) * Math.sqrt(deposit.days / 365) * 0.65));

  const makeScenario = (id, label, projectedMovePct) => {
    const cleanMove = Number(projectedMovePct.toFixed(2));
    const exitBuyPrice = Number((liveBuy * (1 + cleanMove / 100)).toFixed(decimals));
    const finalBalance = Number((unitsBought * exitBuyPrice).toFixed(2));
    const netGain = Number((finalBalance - deposit.principal).toFixed(2));
    const netPct = Number(((netGain / deposit.principal) * 100).toFixed(2));
    const diffVsDeposit = Number((netGain - deposit.totalNetGain).toFixed(2));
    return {
      id,
      label,
      projectedMovePct: cleanMove,
      exitBuyPrice,
      finalBalance,
      netGain,
      netPct,
      diffVsDeposit
    };
  };

  const conservative = makeScenario('conservative', 'Temkinli / Yatay', basePeriodPct - volScale * 0.75);
  const base = makeScenario('base', 'Baz / Gerçekçi Trend', basePeriodPct);
  const optimistic = makeScenario('optimistic', 'İyimser / Güçlü Ralli', basePeriodPct + volScale * 0.85);

  const w10 = windows.find((w) => w.days === 10);
  const w30 = windows.find((w) => w.days === 30);
  const w50 = windows.find((w) => w.days === 50);
  const w180 = windows.find((w) => w.days === 180);

  // Clear, honest winner determination
  let winner = 'deposit';
  let winnerTitle = 'Mevduat Faizinde Tut (Net & Garantili Avantaj)';
  let winnerTone = 'gold';
  let splitSuggestion = '%70 Vadeli Mevduat + %30 Altın';

  const goldBeatsDepositBase = base.netGain > deposit.totalNetGain * 1.15;
  const goldCloseToDeposit = base.netGain >= deposit.totalNetGain * 0.85;

  if (deposit.days <= 45 && !goldBeatsDepositBase) {
    winner = 'deposit';
    winnerTitle = `Mevduat Faizinde Tut (${deposit.days} Günlük Kısa Vadede Net Avantaj)`;
    winnerTone = 'gold';
    splitSuggestion = '%80 Vadeli Mevduat + %20 Altın';
  } else if (goldBeatsDepositBase && tech.gauge.score >= 20 && (w30?.returnPct || 0) > 0) {
    winner = 'gold';
    winnerTitle = `${name} Tarafında Tut (Trend Getirisi Faizi Geçiyor)`;
    winnerTone = 'up';
    splitSuggestion = '%65 Altın + %35 Vadeli Mevduat';
  } else if (goldCloseToDeposit && tech.gauge.score >= 20) {
    winner = 'split';
    winnerTitle = 'Karma Strateji: %60 Mevduat + %40 Altın';
    winnerTone = 'up';
    splitSuggestion = '%60 Vadeli Mevduat + %40 Altın';
  } else {
    winner = 'deposit';
    winnerTitle = `Mevduat Faizinde Tut (${deposit.days} Günde Risksiz Net Kazanç)`;
    winnerTone = 'gold';
    splitSuggestion = '%70 Vadeli Mevduat + %30 Altın';
  }

  const whyDeposit = [
    `${fmtTR(deposit.principal, 0)} ₺ için ${deposit.days} günde %${fmtTR(
      deposit.stopajRatePct,
      1
    )} stopaj sonrası KESİN net kazanç: +${fmtTR(deposit.totalNetGain, 2)} ₺ (vade sonu ${fmtTR(
      deposit.finalBalance,
      2
    )} ₺).`,
    `İlk ${Math.min(deposit.days, deposit.welcomeDays)} gün %${fmtTR(
      deposit.welcomeRatePct,
      1
    )} Hoş Geldin, kalan günlerde %${fmtTR(
      deposit.followUpRatePct,
      1
    )} devam faiziyle hesaplandı.${
      deposit.bankHopBonus > 50
        ? ` 32. günde başka bankanın Hoş Geldin faizine geçersen +${fmtTR(
            deposit.bankHopBonus,
            0
          )} ₺ ekstra net getiri elde edebilirsin.`
        : ''
    }`,
    `${name} alımında %0,2 BSMV + alış-satış makası toplam %${fmtTR(
      entryExitFrictionPct,
      2
    )} maliyet yaratır; altının sadece faizi yakalaması için ${deposit.days} günde en az +%${fmtTR(
      requiredRisePct,
      2
    )} yükselmesi gerekir.`,
    `Belirli bir tarihte (${targetDateIso || `${deposit.days} gün sonra`}) paraya kesin ihtiyacın varsa anapara dalgalanma riski sıfırdır.`
  ];

  const whyGold = [
    `Yakın dönem fiyat performansı: 10G %${fmtTR(w10?.returnPct || 0, 2)}, 30G %${fmtTR(
      w30?.returnPct || 0,
      2
    )}, 50G %${fmtTR(w50?.returnPct || 0, 2)}, 180G %${fmtTR(w180?.returnPct || 0, 2)}.`,
    `Baz trend senaryosunda ${deposit.days} gün sonunda tahmini net getiri ${
      base.netGain >= 0 ? '+' : ''
    }${fmtTR(base.netGain, 2)} ₺; iyimser ralli senaryosunda +${fmtTR(optimistic.netGain, 2)} ₺ potansiyel sunar.`,
    `Kur artışı, enflasyon sürprizi veya küresel jeopolitik gerilim dönemlerinde TL mevduatın sabit tavanını aşan koruma sağlar.`,
    `Altın kazancında mevduattaki gibi %${fmtTR(deposit.stopajRatePct, 1)} gelir stopajı yoktur (yalnızca girişte %0,2 BSMV ve makas bulunur).`
  ];

  return {
    targetDateIso,
    deposit,
    gold: {
      name,
      unitsBought: Number(unitsBought.toFixed(4)),
      entryUnitCost: Number(entryUnitCost.toFixed(decimals)),
      entryExitFrictionPct,
      breakevenBuyPrice: Number(breakevenBuyPrice.toFixed(decimals)),
      requiredRisePct,
      scenarios: { conservative, base, optimistic }
    },
    windows,
    winner,
    winnerTitle,
    winnerTone,
    splitSuggestion,
    whyDeposit,
    whyGold
  };
}

/**
 * Smart Execution Optimizer ("En Karlı Nereden Alınır / Bozdurulur?"):
 * Supports BOTH:
 * - mode='try'  (TL Bütçe ile: e.g. "5.000 ₺ ile kaç Gram Altın / EUR / USD alırım?")
 * - mode='unit' (Birim ile: e.g. "10 gr altın veya 100 EUR en ucuza nereden alınır?")
 * Compares Preferred Bank (e.g. Yapı Kredi) vs Best Bank vs Serbest Piyasa (Harem / Dövizci).
 */
export function computeBestExecution({
  quotesMap,
  asset = 'GRAM24',
  amount = 5000,
  mode = 'try', // 'try' (budget in TL) | 'unit' (quantity in asset units)
  side = 'buy', // 'buy' (TL -> asset) | 'sell' (asset -> TL)
  preferredBankId = 'yapikredi'
} = {}) {
  const cleanAsset = ['GRAM24', 'USDTRY', 'EURTRY'].includes(asset) ? asset : 'GRAM24';
  const cleanSide = side === 'sell' ? 'sell' : 'buy';
  const cleanMode = mode === 'unit' || cleanSide === 'sell' ? 'unit' : 'try';
  const defaultAmt = cleanMode === 'try' ? 5000 : cleanAsset === 'GRAM24' ? 10 : 100;
  const safeAmount = Math.max(0.01, Number(amount) || defaultAmt);

  // On BUY side, bank purchases include %0,2 BSMV; on SELL side, BSMV is 0
  const bankData = computeBankSpreads(quotesMap, cleanAsset, cleanSide === 'buy');
  if (!bankData || !bankData.banks?.length) {
    return null;
  }

  const dec = bankData.decimals || 2;
  const spot = bankData.haremSpot;
  const unitLabel = cleanAsset === 'GRAM24' ? 'gr Altın' : cleanAsset === 'USDTRY' ? 'USD' : 'EUR';
  const unitDecimals = cleanAsset === 'GRAM24' ? 4 : 2;
  const streetLabel = cleanAsset === 'GRAM24' ? 'Kapalıçarşı / Serbest Piyasa' : 'Serbest Piyasa / Dövizci';
  const streetFromSuffix = cleanAsset === 'GRAM24' ? `${streetLabel}'dan` : `${streetLabel}'den`;
  const streetAtSuffix = cleanAsset === 'GRAM24' ? `${streetLabel}'da` : `${streetLabel}'de`;

  const streetUnitPrice = cleanSide === 'buy' ? spot.sell : spot.buy;
  const preferredBank =
    bankData.banks.find((b) => b.id === preferredBankId) ||
    bankData.banks.find((b) => b.id === 'yapikredi') ||
    bankData.banks[0];
  const bestBank =
    cleanSide === 'buy' ? bankData.summary.bestSellBank : bankData.summary.bestBuyBank;

  const prefUnitPrice = cleanSide === 'buy' ? preferredBank.sell : preferredBank.buy;
  const bestBankUnitPrice = cleanSide === 'buy' ? bestBank.sell : bestBank.buy;

  const buildChannel = (id, name, type, unitPrice, spreadPct, includesBsmv) => {
    const cleanUnit = Number(unitPrice.toFixed(dec));
    if (cleanMode === 'try') {
      const unitsReceived = cleanUnit > 0 ? Number((safeAmount / cleanUnit).toFixed(unitDecimals)) : 0;
      return {
        id,
        name,
        type,
        unitPrice: cleanUnit,
        totalTry: Number(safeAmount.toFixed(2)),
        unitsReceived,
        spreadPct,
        includesBsmv
      };
    }
    return {
      id,
      name,
      type,
      unitPrice: cleanUnit,
      totalTry: Number((safeAmount * cleanUnit).toFixed(2)),
      unitsReceived: Number(safeAmount.toFixed(unitDecimals)),
      spreadPct,
      includesBsmv
    };
  };

  const streetCh = buildChannel('street', streetLabel, 'Serbest Piyasa', streetUnitPrice, spot.spreadPct, false);
  const bestBankCh = buildChannel(
    bestBank.id,
    bestBank.name,
    'En İyi Banka',
    bestBankUnitPrice,
    bestBank.spreadPct,
    cleanSide === 'buy'
  );
  const prefBankCh = buildChannel(
    preferredBank.id,
    preferredBank.name,
    'Senin Bankan',
    prefUnitPrice,
    preferredBank.spreadPct,
    cleanSide === 'buy'
  );

  // Deduplicate if user's preferred bank IS already the best bank
  const uniqueChannels = [];
  const seenIds = new Set();
  for (const ch of [streetCh, bestBankCh, prefBankCh]) {
    if (seenIds.has(ch.id)) continue;
    seenIds.add(ch.id);
    uniqueChannels.push(ch);
  }

  // Rank:
  // - mode='try'  (buy with TL budget): highest unitsReceived wins
  // - mode='unit' buy: lowest totalTry wins
  // - mode='unit' sell: highest totalTry wins
  const ranked = [...uniqueChannels].sort((a, b) => {
    if (cleanMode === 'try') return b.unitsReceived - a.unitsReceived;
    return cleanSide === 'buy' ? a.totalTry - b.totalTry : b.totalTry - a.totalTry;
  });
  const winner = ranked[0];

  const extraUnitsVsPreferred = Number(Math.max(0, winner.unitsReceived - prefBankCh.unitsReceived).toFixed(unitDecimals));
  const bestBankExtraUnitsVsPreferred = Number(
    Math.max(0, bestBankCh.unitsReceived - prefBankCh.unitsReceived).toFixed(unitDecimals)
  );

  const savingsVsPreferred =
    cleanMode === 'try'
      ? Number((extraUnitsVsPreferred * streetCh.unitPrice).toFixed(2))
      : Number(
          (cleanSide === 'buy' ? prefBankCh.totalTry - winner.totalTry : winner.totalTry - prefBankCh.totalTry).toFixed(2)
        );

  const bestBankSavingsVsPreferred =
    cleanMode === 'try'
      ? Number((bestBankExtraUnitsVsPreferred * streetCh.unitPrice).toFixed(2))
      : Number(
          (
            cleanSide === 'buy'
              ? prefBankCh.totalTry - bestBankCh.totalTry
              : bestBankCh.totalTry - prefBankCh.totalTry
          ).toFixed(2)
        );

  const streetVsBestBankDiff =
    cleanMode === 'try'
      ? Number(((streetCh.unitsReceived - bestBankCh.unitsReceived) * streetCh.unitPrice).toFixed(2))
      : Number(
          (
            cleanSide === 'buy'
              ? bestBankCh.totalTry - streetCh.totalTry
              : streetCh.totalTry - bestBankCh.totalTry
          ).toFixed(2)
        );

  // Generate Ali Cahit's direct, businessman-style executive warning with proper Turkish grammar
  let headline = '';
  let aliCahitWarning = '';

  if (cleanMode === 'try') {
    const budgetText = `${fmtTR(safeAmount, 0)} ₺`;
    const prefUnitsText = `${fmtTR(prefBankCh.unitsReceived, unitDecimals)} ${unitLabel}`;
    const winUnitsText = `${fmtTR(winner.unitsReceived, unitDecimals)} ${unitLabel}`;
    const extraUnitsText = `+${fmtTR(extraUnitsVsPreferred, unitDecimals)} ${unitLabel}`;

    if (winner.id === 'street') {
      headline = `${streetFromSuffix} Al — ${winUnitsText} (${extraUnitsText} Fazla!)`;
      aliCahitWarning = `${budgetText} ile ${preferredBank.name}'den alma! ${preferredBank.name} (%0,2 BSMV dahil) bu bütçeyle ${prefUnitsText} verirken ${streetLabel} ${winUnitsText} veriyor — aynı parayla anında ${extraUnitsText} (yaklaşık ${fmtTR(
        savingsVsPreferred,
        2
      )} ₺) daha fazla alırsın.${
        bestBank.id !== preferredBank.id && bestBankExtraUnitsVsPreferred > 0
          ? ` Mutlaka bankadan alacaksan ${preferredBank.name} yerine ${bestBank.name} (${fmtTR(
              bestBankCh.unitsReceived,
              unitDecimals
            )} ${unitLabel}) ile +${fmtTR(bestBankSavingsVsPreferred, 2)} ₺ avantaj sağlarsın.`
          : ''
      }`;
    } else if (winner.id === preferredBank.id) {
      headline = `${preferredBank.name} En Uygun — ${winUnitsText} Alırsın!`;
      aliCahitWarning = `Harika denk geldi: ${budgetText} ile ${preferredBank.name} (${winUnitsText}) hem diğer bankalardan hem serbest piyasadan (${fmtTR(
        streetCh.unitsReceived,
        unitDecimals
      )} ${unitLabel}) daha fazla miktar veriyor.`;
    } else {
      headline = `${bestBank.name}'den Al — ${winUnitsText} (${extraUnitsText} Fazla!)`;
      aliCahitWarning = `${budgetText} ile ${preferredBank.name} (${prefUnitsText}) yerine ${bestBank.name}'den al: %0,2 BSMV dahil ${winUnitsText} alırsın (${extraUnitsText} / ~${fmtTR(
        savingsVsPreferred,
        2
      )} ₺ avantaj).`;
    }
  } else {
    const amtText = `${fmtTR(safeAmount, safeAmount % 1 === 0 ? 0 : 2)} ${unitLabel}`;
    if (cleanSide === 'buy') {
      if (winner.id === 'street') {
        headline = `${streetFromSuffix} Al — ${fmtTR(savingsVsPreferred, 0)} ₺ Tasarruf!`;
        aliCahitWarning = `${preferredBank.name}'den alma! ${amtText} için ${preferredBank.name} (%0,2 BSMV dahil) ${fmtTR(
          prefBankCh.totalTry,
          2
        )} ₺ istiyor. ${streetLabel} fiyatı ${fmtTR(streetCh.totalTry, 2)} ₺ — serbest piyasadan alarak anında ${fmtTR(
          savingsVsPreferred,
          2
        )} ₺ kârdasın.${
          bestBank.id !== preferredBank.id && bestBankSavingsVsPreferred > 1
            ? ` Mutlaka bankadan alacaksan da ${preferredBank.name} yerine ${bestBank.name} (${fmtTR(
                bestBankCh.totalTry,
                2
              )} ₺) ile ${fmtTR(bestBankSavingsVsPreferred, 2)} ₺ daha ucuza alırsın.`
            : ''
        }`;
      } else if (winner.id === preferredBank.id) {
        headline = `${preferredBank.name} Şu An En Uygun — Bankandan Al!`;
        aliCahitWarning = `Harika denk geldi: ${amtText} için ${preferredBank.name} (${fmtTR(
          prefBankCh.totalTry,
          2
        )} ₺) hem diğer bankalardan hem serbest piyasadan (${fmtTR(
          streetCh.totalTry,
          2
        )} ₺) daha avantajlı. Doğrudan kendi bankandan alabilirsin.`;
      } else {
        headline = `Git ${bestBank.name}'den Al — ${fmtTR(savingsVsPreferred, 0)} ₺ Daha Ucuz!`;
        aliCahitWarning = `${preferredBank.name} yerine ${bestBank.name}'den al! ${amtText} için ${preferredBank.name} ${fmtTR(
          prefBankCh.totalTry,
          2
        )} ₺, ${streetLabel} ${fmtTR(streetCh.totalTry, 2)} ₺ isterken ${bestBank.name} (%0,2 BSMV dahil) ${fmtTR(
          bestBankCh.totalTry,
          2
        )} ₺ ile en karlı seçeneği sunuyor (+${fmtTR(savingsVsPreferred, 2)} ₺ tasarruf).`;
      }
    } else {
      if (winner.id === 'street') {
        headline = `${streetAtSuffix} Bozdur — +${fmtTR(savingsVsPreferred, 0)} ₺ Fazla Al!`;
        aliCahitWarning = `${preferredBank.name}'de bozdurma! ${amtText} satışında ${preferredBank.name} ${fmtTR(
          prefBankCh.totalTry,
          2
        )} ₺ öderken ${streetLabel} ${fmtTR(streetCh.totalTry, 2)} ₺ veriyor — anında +${fmtTR(
          savingsVsPreferred,
          2
        )} ₺ fazla nakit alırsın.${
          bestBank.id !== preferredBank.id && bestBankSavingsVsPreferred > 1
            ? ` Bankada bozduracaksan ${bestBank.name} (${fmtTR(bestBankCh.totalTry, 2)} ₺) ${preferredBank.name}'den +${fmtTR(
                bestBankSavingsVsPreferred,
                2
              )} ₺ daha yüksek ödüyor.`
            : ''
        }`;
      } else {
        headline = `${winner.name} En Yüksek Ödemeyi Yapıyor (+${fmtTR(savingsVsPreferred, 0)} ₺)`;
        aliCahitWarning = `${amtText} bozdurmak için en kârlı kanal ${winner.name} (${fmtTR(
          winner.totalTry,
          2
        )} ₺). ${preferredBank.name} (${fmtTR(prefBankCh.totalTry, 2)} ₺) ile aradaki fark +${fmtTR(
          savingsVsPreferred,
          2
        )} ₺.`;
      }
    }
  }

  return {
    asset: cleanAsset,
    unitLabel,
    unitDecimals,
    mode: cleanMode,
    amount: safeAmount,
    side: cleanSide,
    decimals: dec,
    session: bankData.session,
    preferredBank: prefBankCh,
    bestBank: bestBankCh,
    street: streetCh,
    winner,
    ranked,
    extraUnitsVsPreferred,
    savingsVsPreferred,
    bestBankSavingsVsPreferred,
    streetVsBestBankDiff,
    headline,
    aliCahitWarning
  };
}

function detectIntent(intentParam, question) {
  const q = String(question || '').toLowerCase();
  if (q) {
    if (/(fon|fonda|fondan|fonu|tefas|para piyasas|ppf|kredi kart|t\+1|t\+0|\bt1\b|\bt0\b|likit)/.test(q)) {
      return 'fund';
    }
    if (/(faiz|mevduat|vadeli|altın mı faiz|faizde mi|faiz mi)/.test(q)) {
      return 'compare';
    }
    const explicitSell = /(sat|bozdur|çıkayım|kar al|kâr al|satayım|satmalı|elden çıkar)/.test(q);
    const explicitBuy = /(alacağım|alayım|almam|alınır mı|ne zaman al|alım|düğün|nişan|hemen al|düşer mi|yükselir mi)/.test(q);
    if (explicitSell && !explicitBuy) {
      return 'sell';
    }
    if (explicitBuy) {
      return 'buy';
    }
    if (/(bekleyeyim|beklesin|iki gün|2 gün|3 gün)/.test(q)) {
      return 'sell';
    }
    if (/(al|yatırım|uygun zaman)/.test(q)) {
      return 'buy';
    }
  }
  if (['buy', 'sell', 'overview', 'compare', 'fund'].includes(intentParam)) {
    return intentParam;
  }
  return 'buy';
}

function fmtTR(val, dec = 2) {
  return new Intl.NumberFormat('tr-TR', {
    minimumFractionDigits: dec,
    maximumFractionDigits: dec
  }).format(val);
}

export class AliCahitAdvisor {
  constructor(haremFeed, bistFeed, tefasFeed = null) {
    this.haremFeed = haremFeed;
    this.bistFeed = bistFeed;
    this.tefasFeed = tefasFeed || new TefasFeed();
    this.newsCache = null;
    this.newsCacheTs = 0;
    this.newsInFlight = null;
  }

  async getLiveNews({ allowNetwork = true } = {}) {
    const now = Date.now();
    if (this.newsCache && now - this.newsCacheTs < NEWS_CACHE_TTL_MS) {
      return this.newsCache;
    }

    if (!allowNetwork) {
      return this._summarizeNews(FALLBACK_NEWS, 'fallback');
    }

    if (this.newsInFlight) return this.newsInFlight;

    this.newsInFlight = (async () => {
      const results = await Promise.all(
        RSS_FEEDS.map(async (feed) => {
          try {
            const res = await fetch(feed.url, {
              headers: {
                'User-Agent': 'Mozilla/5.0 (compatible; PiyasaRadarBot/1.0)',
                Accept: 'application/rss+xml, application/xml, text/xml'
              },
              signal: AbortSignal.timeout(5500)
            });
            if (!res.ok) return [];
            const xml = await res.text();
            return parseRssXml(xml, feed.region);
          } catch {
            return [];
          }
        })
      );

      const merged = [];
      const seen = new Set();
      for (const list of results) {
        for (const item of list) {
          const key = item.title.slice(0, 48).toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push(item);
        }
      }

      const payload =
        merged.length >= 3
          ? this._summarizeNews(merged.slice(0, 12), 'live-rss')
          : this._summarizeNews(FALLBACK_NEWS, 'fallback');

      this.newsCache = payload;
      this.newsCacheTs = Date.now();
      return payload;
    })();

    try {
      return await this.newsInFlight;
    } finally {
      this.newsInFlight = null;
    }
  }

  _summarizeNews(items, source) {
    let positiveCount = 0;
    let negativeCount = 0;
    let neutralCount = 0;
    let totalScore = 0;

    for (const item of items) {
      if (item.sentiment === 'positive') positiveCount += 1;
      else if (item.sentiment === 'negative') negativeCount += 1;
      else neutralCount += 1;
      totalScore += item.score || 0;
    }

    let macroTone = 'Dengeli / Temkinli';
    if (totalScore >= 3) macroTone = 'Altın ve Güvenli Liman Destekleyici';
    else if (totalScore <= -2) macroTone = 'Kısa Vadede Baskılı / Dalgalı';

    return {
      source,
      updatedAt: Date.now(),
      counts: { positive: positiveCount, negative: negativeCount, neutral: neutralCount },
      sentimentScore: totalScore,
      macroTone,
      items
    };
  }

  async analyze({
    symbol = 'GRAM24',
    intent = 'buy',
    question = '',
    amount = null,
    days = null,
    targetDate = null,
    welcomeRate = DEPOSIT_DEFAULTS.welcomeRatePct,
    followUpRate = DEPOSIT_DEFAULTS.followUpRatePct,
    welcomeDays = DEPOSIT_DEFAULTS.welcomeDays,
    userContext = null,
    allowNetwork = true
  } = {}) {
    const parsedQ = parseTurkishQuestionParams(question);
    let resolvedIntent = detectIntent(intent, question);
    if (parsedQ.isBist && !parsedQ.isFund && !/(faiz|mevduat|vadeli)/.test(String(question || '').toLowerCase())) {
      if (resolvedIntent === 'compare') resolvedIntent = 'buy';
    }
    if (parsedQ.isAllocation && !parsedQ.detectedSymbol && !parsedQ.asksSilver && parsedQ.days && parsedQ.days <= 25) {
      resolvedIntent = 'fund';
    }
    const cleanSymbol = (parsedQ.detectedSymbol && !parsedQ.isFund ? parsedQ.detectedSymbol : String(symbol || 'GRAM24'))
      .trim()
      .toUpperCase();
    const haremQuote = this.haremFeed.getQuote(cleanSymbol);
    const bistItem = BIST_SYMBOLS.find((b) => b.id === cleanSymbol);
    const bistQuote = bistItem
      ? this.bistFeed.getBistSnapshot().indices.concat(this.bistFeed.getBistSnapshot().stocks).find((x) => x.id === cleanSymbol)
      : null;

    const inst = INSTRUMENT_BY_ID[cleanSymbol];
    const name = haremQuote?.name || bistQuote?.name || cleanSymbol;
    const currency = haremQuote?.currency || (bistQuote?.isIndex ? '' : 'TRY');
    const decimals = haremQuote?.decimals ?? 2;
    const livePrice = haremQuote?.sell || bistQuote?.price || 0;
    const liveBuy = haremQuote?.buy || livePrice;
    const spreadPct = haremQuote?.spreadPct ?? 0;

    const [hist5Y, hist1Y, hist1M, hist1G, news] = await Promise.all([
      this.bistFeed.getHistory(cleanSymbol, '5Y'),
      this.bistFeed.getHistory(cleanSymbol, '1Y'),
      this.bistFeed.getHistory(cleanSymbol, '1A'),
      this.bistFeed.getHistory(cleanSymbol, '1G'),
      this.getLiveNews({ allowNetwork })
    ]);

    const tech = computeTechnicalProfile(hist5Y.points, hist1M.points, livePrice, decimals);
    const windows = computeMultiWindowReturns(hist1Y.points, livePrice, decimals);
    const multiTimeframe = computeBistMultiTimeframe(hist1G.points, hist1M.points, hist1Y.points, livePrice, decimals);
    const unitSymbol = currency === 'USD' ? '$' : currency === 'TRY' ? '₺' : 'puan';

    // Normalize optional personal user context (portfolio holdings, favorites, preferred bank)
    const personal = {
      preferredBank: String(userContext?.preferredBank || '').trim() || null,
      portfolio: Array.isArray(userContext?.portfolio) ? userContext.portfolio.slice(0, 12) : [],
      favorites: Array.isArray(userContext?.favorites) ? userContext.favorites.slice(0, 20).map((x) => String(x).toUpperCase()) : [],
      totalPortfolioTry: Number(userContext?.totalPortfolioTry) || 0
    };

    // Resolve principal & horizon days (explicit free-text NLP takes priority if typed in question)
    let resolvedDays = parsedQ.days || (Number.isFinite(Number(days)) && Number(days) > 0 ? Math.round(Number(days)) : null);
    let resolvedTargetDate = parsedQ.targetDateIso || targetDate || null;
    if (!resolvedDays && targetDate) {
      const targetTs = Date.parse(targetDate);
      if (Number.isFinite(targetTs)) {
        const nowDay = new Date();
        const startUtc = Date.UTC(nowDay.getUTCFullYear(), nowDay.getUTCMonth(), nowDay.getUTCDate());
        resolvedDays = Math.max(1, Math.min(730, Math.round((targetTs - startUtc) / 86400000)));
      }
    }
    if (!resolvedDays) resolvedDays = resolvedIntent === 'fund' ? 11 : 65;

    const resolvedPrincipal =
      parsedQ.amount && parsedQ.amount >= 100
        ? parsedQ.amount
        : Number.isFinite(Number(amount)) && Number(amount) >= 100
          ? Number(amount)
          : resolvedIntent === 'fund'
            ? 40000
            : 300000;

    // Helper: match TEFAS fund by code or tefasCode alias (e.g. YFBL1 <-> YLB)
    const findTefasFund = (fundsList, codeOrAlias) => {
      if (!codeOrAlias) return null;
      const target = String(codeOrAlias).trim().toUpperCase();
      return (
        fundsList.find((f) => String(f.code || '').toUpperCase() === target) ||
        fundsList.find((f) => String(f.tefasCode || '').toUpperCase() === target) ||
        null
      );
    };

    // TEFAS T+0 / T+1 Liquid Fund Recommendation (always computed for fund intent or short <= 25d horizons)
    let fundRecommendation = null;
    if (resolvedIntent === 'fund' || resolvedDays <= 25) {
      const tefasData = await this.tefasFeed.getFunds({ allowNetwork });
      const rec = recommendBestLiquidFunds({
        funds: tefasData.funds,
        principal: resolvedPrincipal,
        days: resolvedDays,
        maxValorDays: 1,
        onlyKatilim: parsedQ.onlyKatilim,
        limit: 5
      });

      const eligibleFunds = parsedQ.onlyKatilim ? tefasData.funds.filter((f) => f.isKatilim) : tefasData.funds;

      // Resolve user's PERSONAL focus fund: 1) explicitly named in question, 2) held in portfolio, 3) favorite, 4) preferred bank
      let focusFundObj = null;
      let requestedReason = 'top';
      if (parsedQ.requestedFundCode) {
        focusFundObj = findTefasFund(eligibleFunds, parsedQ.requestedFundCode);
        if (focusFundObj) requestedReason = 'question';
      }
      const portfolioFundHolding = personal.portfolio.find((h) => findTefasFund(eligibleFunds, h.id));
      if (!focusFundObj && portfolioFundHolding) {
        focusFundObj = findTefasFund(eligibleFunds, portfolioFundHolding.id);
        if (focusFundObj) requestedReason = 'portfolio';
      }
      if (!focusFundObj && personal.favorites.length) {
        for (const fav of personal.favorites) {
          const hit = findTefasFund(eligibleFunds, fav);
          if (hit) {
            focusFundObj = hit;
            requestedReason = 'favorite';
            break;
          }
        }
      }
      if (!focusFundObj && personal.preferredBank) {
        for (const entry of BANK_TO_FUND_MAP) {
          if (entry.re.test(personal.preferredBank)) {
            const hit = findTefasFund(eligibleFunds, entry.code);
            if (hit) {
              focusFundObj = hit;
              requestedReason = 'preferredBank';
              break;
            }
          }
        }
      }

      const requestedFund = focusFundObj
        ? calculateFundReturn({ fund: focusFundObj, principal: resolvedPrincipal, days: resolvedDays })
        : null;
      const inUserPortfolio = Boolean(
        focusFundObj &&
          personal.portfolio.some((h) => {
            const hid = String(h.id || '').toUpperCase();
            return (
              hid === String(focusFundObj.code || '').toUpperCase() ||
              (focusFundObj.tefasCode && hid === String(focusFundObj.tefasCode).toUpperCase())
            );
          })
      );

      fundRecommendation = {
        ...rec,
        requestedFund,
        requestedReason,
        inUserPortfolio,
        source: tefasData.source,
        sourceLabel: tefasData.sourceLabel,
        stopajNote: tefasData.stopajNote
      };
    }

    const comparison = buildGoldVsDepositComparison({
      principal: resolvedPrincipal,
      days: resolvedDays,
      targetDateIso: resolvedTargetDate,
      welcomeRatePct: welcomeRate,
      followUpRatePct: followUpRate,
      welcomeDays,
      liveBuy,
      liveSell: livePrice,
      decimals,
      name,
      windows,
      tech,
      news
    });

    // Bank spread context for gold/FX
    let bankNote = '';
    if (['GRAM24', 'HAS', 'USDTRY', 'EURTRY'].includes(cleanSymbol)) {
      const bankKey = cleanSymbol === 'HAS' ? 'GRAM24' : cleanSymbol;
      const bankData = computeBankSpreads(this.haremFeed.getQuotesMap(), bankKey, true);
      if (bankData?.summary?.bestSellBank) {
        bankNote = `Şu an en dar banka makası ${bankData.summary.bestSellBank.name} (%${fmtTR(
          bankData.summary.bestSellBank.spreadPct,
          2
        )}, %0,2 BSMV dahil).`;
      }
    }

    // Buy vs Sell vs Compare vs Fund Decision Synthesis
    let verdict = 'Kademeli Alım Uygun';
    let verdictTone = 'up';
    let sellWaitDecision = 'Kademeli Satış / Kâr Koruması';
    let waitDaysHint = '2-3 gün';
    let confidence = 74;

    const isOverbought = tech.rsiDaily >= 68 || tech.percentile5Y >= 92;
    const isDipOpportunity = tech.rsiDaily <= 42 || tech.distFromAthPct <= -10;
    const hasUpwardMomentum = tech.momentum5dPct > 0.5 && tech.current >= tech.sma20w;
    const newsBullish = news.sentimentScore >= 2;
    const newsBearish = news.sentimentScore <= -2;

    const primaryFundScenario = fundRecommendation?.requestedFund || fundRecommendation?.topFund || null;

    if (resolvedIntent === 'fund' && primaryFundScenario) {
      verdict = fundRecommendation?.requestedFund
        ? `${primaryFundScenario.fund.code}: +${fmtTR(primaryFundScenario.netGain, 2)} ₺ Net (${resolvedDays} Gün)`
        : `En İyi T+0/T+1 Fon: ${primaryFundScenario.fund.code} (+${fmtTR(primaryFundScenario.netGain, 2)} ₺ Net)`;
      verdictTone = 'up';
      confidence = 91;
    } else if (resolvedIntent === 'compare') {
      verdict = comparison.winnerTitle;
      verdictTone = comparison.winnerTone;
      confidence = comparison.deposit.days <= 45 ? 84 : 79;
    } else if (resolvedIntent === 'buy') {
      if (isDipOpportunity && tech.gauge.score >= 0) {
        verdict = parsedQ.isSinglePiece ? 'Uygun Alım Bölgesi — Hafta İçi Al' : 'Güçlü Kademeli Alım Bölgesi';
        verdictTone = 'up';
        confidence = 82;
      } else if (isOverbought) {
        verdict = parsedQ.isSinglePiece ? 'Kısa Vadede Şişkin — 3–5 Gün İzle' : 'Tek Seferde Alma — Geri Çekilme Bekle';
        verdictTone = 'gold';
        confidence = 79;
      } else if (tech.gauge.score >= 20 || newsBullish) {
        verdict = parsedQ.isSinglePiece ? 'Yukarı İvme — Mesai Saatinde Al' : 'Kademeli Alım Uygun';
        verdictTone = 'up';
        confidence = 77;
      } else if (tech.gauge.score <= -20 && newsBearish) {
        verdict = 'Temkinli Ol — Destek Testini İzle';
        verdictTone = 'down';
        confidence = 75;
      } else {
        verdict = parsedQ.isSinglePiece ? 'Dengeli Seyir — Hafta İçi Almak Mantıklı' : 'Dengeli — 3 Kademede Giriş Planla';
        verdictTone = 'gold';
        confidence = 73;
      }
    } else if (resolvedIntent === 'sell') {
      if (hasUpwardMomentum && tech.rsiDaily < 68 && !newsBearish) {
        verdict = '2-3 Gün Daha Beklemek Mantıklı (Trend Yukarı)';
        verdictTone = 'up';
        sellWaitDecision = 'Hemen tamamını satma; yükseliş ivmesi devam ediyor, 2-3 gün direnç testini izle.';
        confidence = 78;
      } else if (isOverbought || tech.current >= tech.levels.resistance1 * 0.992) {
        verdict = 'Kademeli Satış / Kâr Realizasyonu Uygun';
        verdictTone = 'gold';
        sellWaitDecision = 'Fiyat direnç / aşırı alım bandına yakın; %40-%50 kâr alımı yapıp kalanını stop ile taşıyabilirsin.';
        confidence = 81;
      } else if (tech.momentum5dPct < -0.8) {
        verdict = 'Kısa Vade Zayıf — Tepki Yükselişini Bekle veya Kısmi Sat';
        verdictTone = 'down';
        sellWaitDecision = 'Kısa vadeli momentum negatif. Acil nakit ihtiyacın yoksa destekten gelecek tepkiyi bekle; acilse zararı sınırlayarak çıkış yap.';
        confidence = 76;
      } else {
        verdict = 'Acil Nakit Yoksa 2 Gün İzle, Varsa Kademeli Sat';
        verdictTone = 'gold';
        sellWaitDecision = 'Piyasa yatay-dengeli. Makas maliyetini kurtarıyorsa ihtiyacın kadarını bozdur, kalanını trend netleşene kadar tut.';
        confidence = 72;
      }
    } else {
      verdict = `5 Yıllık Görünüm: ${tech.gauge.summary}`;
      verdictTone = tech.gauge.tone;
      confidence = 76;
    }

    const fmtPrice = (v) => (currency === 'USD' ? `$${fmtTR(v, decimals)}` : `${fmtTR(v, decimals)} ${unitSymbol}`);
    const topHeadlineTR = news.items.find((n) => n.region.startsWith('Türkiye'))?.title || '';
    const topHeadlineWorld = news.items.find((n) => n.region.startsWith('Dünya'))?.title || '';

    // Senior Advisor First-Person Commentary
    const paragraphs = [];
    if (resolvedIntent === 'fund' && primaryFundScenario) {
      const fScen = primaryFundScenario;
      const top = fundRecommendation.topFund;
      const sameDay = fundRecommendation.bestSameDay;
      const isPersonalFund = Boolean(fundRecommendation.requestedFund);
      const isYkb = /(YFBL1|YLB)/i.test(fScen.fund.code);

      if (isPersonalFund) {
        const reasonTag =
          fundRecommendation.requestedReason === 'question'
            ? `Sorduğun ${fScen.fund.code} (${fScen.fund.name})`
            : fundRecommendation.requestedReason === 'portfolio'
              ? `Portföyünde zaten bulunan ${fScen.fund.code} (${fScen.fund.name})`
              : `${fScen.fund.code} (${fScen.fund.name})`;
        paragraphs.push(
          `Merhaba, ben Ali Cahit. ${reasonTag} fonu için ${fmtTR(resolvedPrincipal, 0)} ₺ tutarının ${resolvedDays} günlük net getirisini güncel TEFAS birim fiyatı (${fmtTR(
            fScen.unitPrice,
            5
          )} ₺) ve %${fmtTR(fScen.stopajPct, 1)} bireysel stopaj üzerinden birebir hesapladım.${
            fundRecommendation.inUserPortfolio
              ? ' Bu fon halihazırda portföyünde yer aldığı için mevcut pozisyonuna geçici ekleme yapıp vade günü sadece borç tutarını satarak tek hesaptan yönetebilirsin.'
              : ''
          }`
        );
        paragraphs.push(
          `NET HESAP (${fScen.fund.code}): ${fmtTR(resolvedPrincipal, 0)} ₺ ile yaklaşık ${fmtTR(fScen.unitsBought, 0)} pay alırsın. Son 30 günlük %${fmtTR(
            fScen.fund.return1m,
            2
          )} performansıyla ${resolvedDays} günde brüt +${fmtTR(fScen.grossGain, 2)} ₺ getiri oluşur; %${fmtTR(
            fScen.stopajPct,
            1
          )} stopaj (-${fmtTR(fScen.stopajTax, 2)} ₺) kesildikten sonra cebine KALACAK NET KAZANÇ +${fmtTR(
            fScen.netGain,
            2
          )} ₺ olur (günde ortalama +${fmtTR(fScen.dailyNetTl, 2)} ₺ net, dönem sonu bakiye ${fmtTR(fScen.finalBalance, 2)} ₺).`
        );
        paragraphs.push(
          parsedQ.isCreditCard
            ? `KREDİ KARTI SON ÖDEME GÜNÜ STRATEJİSİ: ${fScen.fund.code} fonu T+${fScen.fund.sellValor} valörlüdür.${
                fScen.fund.sellValor === 0
                  ? ` ${isYkb ? "Yapı Kredi'de YFBL1/YLB 7/24 (diğer bankalarda 13:30 öncesi) aynı gün nakde döner." : "Saat 13:30'dan önce satış verdiğinde para aynı gün hesabına geçer."} Dolayısıyla son ödeme günü sabahı ${fmtTR(
                      resolvedPrincipal,
                      0
                    )} ₺'lik kısmı bozup kart borcunu sıfır gecikme faiziyle ödeyebilir, +${fmtTR(fScen.netGain, 2)} ₺ net kazancı cebinde bırakabilirsin.`
                  : ` Ödeme gününden 1 iş günü önce saat 13:30'a kadar satış emri vermeyi unutma.`
              }`
            : `VALÖR VE LİKİDİTE: ${fScen.fund.code} fonu T+${fScen.fund.sellValor} valörlüdür (${
                fScen.fund.sellValor === 0 ? 'aynı gün nakit' : '1 iş günü sonra nakit'
              }).`
        );
        if (top && top.fund.code !== fScen.fund.code && top.netGain > fScen.netGain + 5) {
          const diff = top.netGain - fScen.netGain;
          paragraphs.push(
            `TEFAS KIYAS NOTU: Piyasadaki en yüksek getirili alternatif olan ${top.fund.code} fonu aynı ${resolvedDays} günde +${fmtTR(
              top.netGain,
              2
            )} ₺ net verir (aradaki fark sadece +${fmtTR(diff, 2)} ₺). Banka değiştirmeden kendi hesabında ${
              fScen.fund.code
            } ile devam etmek bu kadar küçük fark için çok daha pratik ve zahmetsizdir.`
          );
        }
      } else {
        paragraphs.push(
          `Merhaba, ben Ali Cahit. ${fmtTR(resolvedPrincipal, 0)} ₺ tutarını ${resolvedDays} gün boyunca vadeli mevduata bağlamadan, ödeme gününde anında nakde dönebileceğin T+0 / T+1 TEFAS fonlarında değerlendirmek için en yüksek getirili likit fonları taradım.`
        );
        paragraphs.push(
          `EN İYİ T+0/T+1 FON ÖNERİSİ — ${top.fund.code} (${top.fund.name}): Güncel birim fiyatı ${fmtTR(
            top.unitPrice,
            5
          )} ₺ (${fmtTR(top.unitsBought, 0)} pay). Son 30 günlük %${fmtTR(
            top.fund.return1m,
            2
          )} performansıyla ${resolvedDays} günde brüt +${fmtTR(top.grossGain, 2)} ₺ getiri sağlar. %${fmtTR(
            top.stopajPct,
            1
          )} bireysel stopaj (-${fmtTR(top.stopajTax, 2)} ₺) düşüldükten sonra cebine KALACAK NET KAZANÇ +${fmtTR(
            top.netGain,
            2
          )} ₺ (toplam ${fmtTR(top.finalBalance, 2)} ₺, günde ort. +${fmtTR(top.dailyNetTl, 2)} ₺ net).`
        );
        if (sameDay && sameDay.fund.code !== top.fund.code) {
          paragraphs.push(
            `VALÖR VE ÖDEME GÜNÜ UYARISI: ${top.fund.code} fonu T+${top.fund.sellValor} valörlüdür (ödeme gününden 1 iş günü önce satmalısın). Eğer ödeme günü sabahı 13:30'a kadar bozup AYNI GÜN hesaba geçmesini istiyorsan en iyi T+0 alternatifin ${sameDay.fund.code} (${sameDay.fund.name}) fonudur: Birim fiyat ${fmtTR(
              sameDay.unitPrice,
              5
            )} ₺, ${resolvedDays} günde stopaj sonrası +${fmtTR(sameDay.netGain, 2)} ₺ net kazanç verir.`
          );
        } else {
          paragraphs.push(
            `VALÖR AVANTAJI: ${top.fund.code} fonu T+0 aynı gün valörlüdür. Kredi kartı veya fatura ödeme gününde saat 13:30'dan önce satış emri verdiğinde para aynı gün hesabına geçer. ${resolvedDays} gün gibi kısa sürede altın/döviz al-sat makası (%0,2 BSMV + banka makası) ve 32 günlük mevduat kilidi yerine Para Piyasası Fonu (Risk 1/7) en rasyonel ve güvenli nakit yönetimidir.`
          );
        }
      }
    } else if (resolvedIntent === 'compare') {
      const dep = comparison.deposit;
      const gBase = comparison.gold.scenarios.base;
      const gOpt = comparison.gold.scenarios.optimistic;
      const gCons = comparison.gold.scenarios.conservative;
      const dateLabel = comparison.targetDateIso
        ? `${comparison.targetDateIso} tarihine kadar (${dep.days} gün)`
        : `${dep.days} gün boyunca`;

      paragraphs.push(
        `Merhaba, ben Ali Cahit. ${fmtTR(dep.principal, 0)} ₺ tutarının ${dateLabel} ${name} tarafında mı yoksa TL Vadeli Mevduatta mı kalması gerektiğini net rakamlarla, bankaların ilk ay yüksek Hoş Geldin (%${fmtTR(
          dep.welcomeRatePct,
          1
        )}) → sonraki ay düşük Devam Faizi (%${fmtTR(
          dep.followUpRatePct,
          1
        )}) kademesini ve %${fmtTR(dep.stopajRatePct, 1)} stopajı birebir hesaba katarak karşılaştırdım.`
      );
      paragraphs.push(
        `NET RAKAMLAR: Parayı TL Mevduatta tutarsan ${dep.days} gün sonunda stopaj sonrası KESİN net kazancın +${fmtTR(
          dep.totalNetGain,
          2
        )} ₺ (toplam ${fmtTR(dep.finalBalance, 2)} ₺). Aynı tutarı bugün ${name} olarak alırsan (%0,2 BSMV + makas sonrası ${fmtTR(
          comparison.gold.unitsBought,
          2
        )} birim); 10/15/30/50/180 günlük trend analizine göre baz senaryoda ${
          gBase.netGain >= 0 ? '+' : ''
        }${fmtTR(gBase.netGain, 2)} ₺, temkinli senaryoda ${
          gCons.netGain >= 0 ? '+' : ''
        }${fmtTR(gCons.netGain, 2)} ₺, güçlü ralli senaryosunda +${fmtTR(
          gOpt.netGain,
          2
        )} ₺ net getiri oluşur. Altının sadece faizi yakalaması için alış kurunun ${fmtPrice(
          comparison.gold.breakevenBuyPrice
        )} seviyesine (+%${fmtTR(comparison.gold.requiredRisePct, 2)}) çıkması şarttır.`
      );
      paragraphs.push(
        `NET YORUMUM (${comparison.winnerTitle}): ${
          comparison.winner === 'deposit'
            ? `${dep.days} gün gibi belirli tarihli kısa-orta vadede faizdeki +${fmtTR(
                dep.totalNetGain,
                2
              )} ₺ risksiz net getiri çok güçlü bir çıpadır. Paraya ${dateLabel} kesin ihtiyacın varsa ağırlığı mevduatta tutman (ör. ${comparison.splitSuggestion}) daha mantıklıdır.${
                dep.bankHopBonus > 50
                  ? ` Dikkat: İlk ${dep.welcomeDays} gün bitince bankan faizi %${fmtTR(
                      dep.followUpRatePct,
                      1
                    )}'e düşürecek; 32. günde başka bankanın Hoş Geldin faizine geçersen +${fmtTR(
                      dep.bankHopBonus,
                      0
                    )} ₺ ekstra kazanırsın.`
                  : ''
              }`
            : comparison.winner === 'gold'
              ? `Son 10/15/30/50/180 günlük fiyat ivmesi ve makro gündem ${name} lehine güçlü çalışıyor. Baz senaryoda altın getirisi mevduatı +${fmtTR(
                  Math.max(0, gBase.diffVsDeposit),
                  0
                )} ₺ geride bırakıyor. Yine de tek risk almamak için ${comparison.splitSuggestion} dağılımı en profesyonel stratejidir.`
              : `Faizin garantili getirisi (+${fmtTR(dep.totalNetGain, 0)} ₺) ile altının baz trend getirisi (${
                  gBase.netGain >= 0 ? '+' : ''
                }${fmtTR(gBase.netGain, 0)} ₺) birbirine çok yakın. Tek ata oynamak yerine ${
                  comparison.splitSuggestion
                } karma stratejisiyle hem garantili faiz akışı hem kur/enflasyon koruması sağlayabilirsin.`
        }`
      );
    } else {
      paragraphs.push(
        `Merhaba, ben Ali Cahit. ${name} için son 5 yılın haftalık veri setini (${hist5Y.points.length} dönem), 10/15/30/50/180 günlük yakın dönem performansını, güncel serbest piyasa makasını ve Türkiye + Dünya ekonomi/siyaset başlıklarını birlikte taradım.`
      );
      paragraphs.push(
        `5 yıllık tabloda ${name} toplam %${fmtTR(tech.return5YPct, 1)} (son 1 yılda %${fmtTR(
          tech.return1YPct,
          1
        )}) performans gösterdi. Güncel ${fmtPrice(tech.current)} seviyesi, 5 yıllık zirveden (${fmtPrice(
          tech.max5Y
        )}) %${fmtTR(Math.abs(tech.distFromAthPct), 2)} ${
          tech.distFromAthPct < 0 ? 'aşağıda' : 'zirve bandında'
        } ve 5 yıllık fiyat aralığının %${fmtTR(tech.percentile5Y, 0)}. yüzdelik diliminde yer alıyor. Günlük RSI-14 değeri ${fmtTR(
          tech.rsiDaily,
          1
        )}, son 5 günlük ivme %${fmtTR(tech.momentum5dPct, 2)}.`
      );

      if (resolvedIntent === 'buy') {
        paragraphs.push(
          isOverbought
            ? `Alım tarafında aceleci olmamak gerekir: Fiyat kısa vadede ısınmış görünüyor. Tek seferde toplu alım yerine bütçeni 3 parçaya bölüp ilk %30'luk kısmı ${fmtPrice(
                tech.levels.support1
              )} desteği civarında, devamını ${fmtPrice(tech.levels.support2)} bandına olası geri çekilmelerde toplaman riskini ciddi biçimde azaltır.`
            : `Alım için yapısal uzun vade trendi korunuyor. Tek fiyat riskine girmemek adına bütçenin %35'i ile mevcut ${fmtPrice(
                tech.current
              )} seviyesinden ilk kademeyi açıp, olası sarkmalarda ${fmtPrice(
                tech.levels.support1
              )} ve ${fmtPrice(tech.levels.support2)} desteklerinden maliyeti ortalama stratejisi en sağlıklı yaklaşımdır. ${bankNote}`
        );
      } else if (resolvedIntent === 'sell') {
        paragraphs.push(
          `Satış ve bekleme kararında: ${sellWaitDecision} Kısa vadede ${fmtPrice(
            tech.levels.resistance1
          )} seviyesi ilk kâr realizasyonu direnci; aşağıda ise ${fmtPrice(
            tech.levels.support1
          )} seviyesi kâr koruma (stop) eşiği olarak izlenmelidir.${
            spreadPct > 1.2 ? ` Mevcut %${fmtTR(spreadPct, 2)} alış-satış makasını da hesaba katarak çok kısa vadeli al-sat yerine net kırılımları beklemek daha verimlidir.` : ''
          }`
        );
      } else {
        paragraphs.push(
          `Genel strateji olarak ${name} tarafında teknik özet "${tech.gauge.summary}" (${tech.gauge.buyVotes} Al / ${tech.gauge.neutralVotes} Nötr / ${tech.gauge.sellVotes} Sat) sinyali üretiyor. Kritik destek ${fmtPrice(
            tech.levels.support1
          )}, ilk direnç ise ${fmtPrice(tech.levels.resistance1)} seviyesinde.`
        );
      }
    }

    if (topHeadlineTR || topHeadlineWorld) {
      paragraphs.push(
        `Güncel haber ve siyaset akışı "${news.macroTone}" görünümünde (${news.counts.positive} pozitif, ${news.counts.negative} baskılı, ${news.counts.neutral} nötr başlık). ${
          topHeadlineTR ? `Türkiye gündeminde "${topHeadlineTR}"` : ''
        }${topHeadlineTR && topHeadlineWorld ? ' ve ' : ''}${
          topHeadlineWorld ? `küresel cephede "${topHeadlineWorld}"` : ''
        } başlıkları fiyatlamada öne çıkıyor.`
      );
    }

    const calendar = getUpcomingEconomicEvents({ limit: 3 });
    if (calendar.nextCritical && calendar.nextCritical.daysLeft <= 7) {
      paragraphs.push(
        `KRİTİK TAKVİM UYARISI: ${calendar.nextCritical.title} (${calendar.nextCritical.date} ${calendar.nextCritical.time}) için ${calendar.nextCritical.countdownLabel}. Bu tür kritik veri/faiz günleri öncesi tek seferde tüm parayla işlem yapmak yerine kademeli hareket etmek daha güvenlidir.`
      );
    }

    // Senior Private Wealth Advisor direct answer (context-aware, zero canned nonsense)
    const qLower = String(question || '').toLowerCase();
    const isUrgentBuy = /(düğün|dugun|nişan|nisan|bu hafta|yarın|yarin|hemen|acil|taksit)/.test(qLower);
    const horizonText =
      resolvedDays === 14
        ? '2 hafta (14 gün)'
        : resolvedDays === 7
          ? '1 hafta (7 gün)'
          : `${resolvedDays} gün`;
    const win15 = (windows || []).find((w) => w.days === 15) || (windows || []).find((w) => w.days === 10);
    const recentMovePct = win15 ? win15.returnPct : tech.return1MPct;
    const recentMoveText = `${recentMovePct >= 0 ? '+' : ''}%${fmtTR(recentMovePct, 1)}`;
    const eventWithinHorizon =
      calendar.nextCritical && calendar.nextCritical.daysLeft <= Math.max(14, resolvedDays)
        ? calendar.nextCritical
        : null;

    let simpleBadge = 'KADEMELİ AL — BÖLEREK AL';
    let simpleTone = 'gold';
    let simpleShort = '';

    if (resolvedIntent === 'fund' && primaryFundScenario) {
      const fScen = primaryFundScenario;
      const isYkb = /(YFBL1|YLB)/i.test(fScen.fund.code);
      const isPersonalFund = Boolean(fundRecommendation.requestedFund);
      simpleBadge = `${fScen.fund.code} İLE +${fmtTR(fScen.netGain, 0)} ₺ NET KAZANÇ`;
      simpleTone = 'up';
      if (parsedQ.isCreditCard) {
        simpleShort = `${fmtTR(resolvedPrincipal, 0)} ₺ kredi kartı borcunu ${resolvedDays} gün boyunca ${
          isYkb ? 'Yapı Kredi YFBL1 (YLB)' : `${fScen.fund.code} (${fScen.fund.name})`
        } fonunda tutup son ödeme günü bozarak ödersen, %${fmtTR(fScen.stopajPct, 1)} stopaj sonrası cebine net yaklaşık +${fmtTR(
          fScen.netGain,
          2
        )} ₺ (günde ~${fmtTR(fScen.dailyNetTl, 2)} ₺) kalır.${
          fScen.fund.sellValor === 0
            ? isYkb
              ? " Yapı Kredi'de YFBL1/YLB 7/24 aynı gün nakde döndüğü için son ödeme günü sabahı bozup gecikme faizi yemeden kartını ödeyebilirsin."
              : " T+0 aynı gün valörlü olduğu için son ödeme günü 13:30'dan önce satıp kartını aynı gün ödeyebilirsin."
            : ' Valör T+1 olduğu için son ödeme gününden 1 iş günü önce 13:30’a kadar satış vermeyi unutma.'
        }${
          fundRecommendation.inUserPortfolio
            ? ' Bu fon zaten portföyünde olduğu için ek hesap açmadan mevcut pozisyonun üzerinden kolayca yönetebilirsin.'
            : ''
        }`;
      } else {
        simpleShort = `${fmtTR(resolvedPrincipal, 0)} ₺ için ${resolvedDays} günde ${
          isPersonalFund ? (fundRecommendation.requestedReason === 'portfolio' ? 'portföyündeki ' : 'sorduğun ') : 'öne çıkan '
        }${fScen.fund.code} (${fScen.fund.name}) fonu %${fmtTR(fScen.stopajPct, 1)} stopaj sonrası yaklaşık +${fmtTR(
          fScen.netGain,
          2
        )} ₺ net kazanç (günde ~${fmtTR(fScen.dailyNetTl, 2)} ₺) getirir.${
          fScen.fund.sellValor === 0 ? ' Üstelik T+0 olduğu için ihtiyaç anında aynı gün nakde dönebilirsin.' : ''
        }`;
      }
    } else if (parsedQ.isPortfolioReview) {
      if (personal.portfolio.length > 0 && personal.totalPortfolioTry > 0) {
        const sorted = [...personal.portfolio].sort((a, b) => (b.valueTry || 0) - (a.valueTry || 0));
        const topH = sorted[0];
        const topPct = Math.round(((topH.valueTry || 0) / personal.totalPortfolioTry) * 100);
        const listStr = sorted
          .slice(0, 3)
          .map((h) => `${h.name || h.id} (%${Math.round(((h.valueTry || 0) / personal.totalPortfolioTry) * 100)})`)
          .join(', ');
        const hasGold = sorted.some((h) => /GRAM|HAS|CEYREK|YARIM|TAM|ATA|ALTIN/i.test(`${h.id} ${h.name}`));
        const hasBist = sorted.some((h) => BIST_SYMBOLS.some((b) => b.id === String(h.id || '').toUpperCase()));
        simpleBadge = topPct >= 65 ? 'PORTFÖYÜN TEK VARLIĞA AĞIR — DENGELE' : 'PORTFÖY DAĞILIMIN DENGELİ';
        simpleTone = topPct >= 65 ? 'gold' : 'up';
        simpleShort = `Toplam ${fmtTR(personal.totalPortfolioTry, 0)} ₺ portföyün şu an ${listStr} ağırlığında. ${
          topPct >= 65
            ? `Portföyünün %${topPct}'i tek varlıkta (${topH.name || topH.id}) toplanmış — riski dağıtmak için yeni nakit girişlerini ${
                !hasGold ? 'Gram Altın' : !hasBist ? 'temettü ödeyen BIST 30 hisseleri' : 'farklı enstrümanlar'
              } tarafına yönlendirmek daha sağlıklı olur.`
            : `Dağılımın tek varlığa aşırı yığılmamış. ${
                !hasGold ? 'Enflasyon ve kur koruması için portföyün %15–20’sine kademeli Altın eklemeyi düşünebilirsin.' : 'Mevcut dengeni koruyup düşüşlerde kademeli ekleme yapabilirsin.'
              }`
        }`;
      } else {
        simpleBadge = 'PORTFÖYÜN HENÜZ BOŞ';
        simpleTone = 'gold';
        simpleShort =
          'Portföyüm sekmesinde henüz kayıtlı varlık görünmüyor. Elindeki Altın, Döviz, TEFAS Fon veya BIST hisselerini Portföyüm ekranına eklediğinde ağırlık dağılımını, riskini ve getiri dengesini anında analiz edebilirim.';
      }
    } else if (parsedQ.asksSilver) {
      simpleBadge = 'GÜMÜŞ — YÜKSEK OYNAKLIK, KADEMELİ';
      simpleTone = 'gold';
      simpleShort =
        'Gümüş şu an canlı fiyat akışımızda yer almıyor; ancak kıymetli maden uzmanı olarak şunu net söyleyeyim: Gümüş uzun vadede altına paralel ama 2 kat daha sert inip çıkar, ayrıca bankalarda alış-satış makası yüksektir. Kısa vade için uygun değil; uzun vadede portföyün en fazla %10–15’i kadar ve makasın dar olduğu TEFAS gümüş fonları (GMSTR / Gümüş Fonu) üzerinden kademeli almak daha mantıklıdır.';
    } else if (parsedQ.isAllocation && !parsedQ.detectedSymbol && resolvedIntent !== 'fund') {
      const p = resolvedPrincipal;
      if (p <= 10000) {
        simpleBadge = `${fmtTR(p, 0)} ₺ İÇİN SIFIR MAKASLI BAŞLANGIÇ`;
        simpleTone = 'up';
        simpleShort = `${fmtTR(p, 0)} ₺ gibi küçük tutarlarda fiziki altın/döviz al-sat makası getiriyi eritir. En verimli yol: %50’sini (${fmtTR(
          p * 0.5,
          0
        )} ₺) T+0 Para Piyasası Fonunda günlük bileşik getiride tutup, %50’sini (${fmtTR(
          p * 0.5,
          0
        )} ₺) düşük komisyonlu TEFAS Altın Fonu veya parça gram altında düzenli biriktirmektir.`;
      } else if (parsedQ.riskPref === 'low') {
        const b1 = Math.round(p * 0.55);
        const b2 = Math.round(p * 0.3);
        const b3 = p - b1 - b2;
        simpleBadge = 'DÜŞÜK RİSKLİ KURUMSAL SEPET';
        simpleTone = 'up';
        simpleShort = `${fmtTR(p, 0)} ₺ için düşük riskli en dengeli dağılım: %55 (${fmtTR(b1, 0)} ₺) T+0 Para Piyasası Fonu / Kademeli TL Mevduat (garanti nakit akışı), %30 (${fmtTR(
          b2,
          0
        )} ₺) Gram Altın / Altın Fonu (enflasyon ve kur kalkanı), %15 (${fmtTR(
          b3,
          0
        )} ₺) Döviz veya yüksek temettülü BIST 30 hisseleri. Büyük tutarlarda tek banka yerine makas ve hoş geldin faizini bölerek kullanmak ekstra avantaj sağlar.`;
      } else {
        const b1 = Math.round(p * 0.4);
        const b2 = Math.round(p * 0.35);
        const b3 = p - b1 - b2;
        simpleBadge = `${fmtTR(p, 0)} ₺ İÇİN DENGELİ SEPET ÖNERİSİ`;
        simpleTone = 'up';
        simpleShort = `${fmtTR(p, 0)} ₺ için tek enstrümana bağlanmak yerine 3’lü denge en akıllıca strateji: %40 (${fmtTR(
          b1,
          0
        )} ₺) T+0 Para Piyasası Fonu (günlük nakit getiri + fırsat nakdi), %35 (${fmtTR(b2, 0)} ₺) Gram Altın (uzun vadeli koruma), %25 (${fmtTR(
          b3,
          0
        )} ₺) güçlü bilançolu BIST 30 temettü hisseleri (TUPRS, THYAO, FROTO gibi).`;
      }
    } else if (resolvedIntent === 'compare' && comparison?.deposit && comparison?.gold) {
      const depNet = comparison.deposit.totalNetGain;
      const goldBase = comparison.gold.scenarios.base.netGain;
      const diff = goldBase - depNet;
      if (diff > depNet * 0.12) {
        simpleBadge = 'ALTIN BİR ADIM ÖNDE';
        simpleTone = 'up';
        simpleShort = `${comparison.deposit.days} günde mevduat kesin +${fmtTR(depNet, 0)} ₺ verir. Altın mevcut temposunu korursa yaklaşık +${fmtTR(goldBase, 0)} ₺ getirebilir; ama garanti değildir. Risk almak istemiyorsan yarısını faizde yarısını altında tut.`;
      } else if (diff < -depNet * 0.08) {
        simpleBadge = 'FAİZ DAHA GÜVENLİ VE AVANTAJLI';
        simpleTone = 'gold';
        simpleShort = `${comparison.deposit.days} gün gibi kısa sürede TL mevduat kesin +${fmtTR(depNet, 0)} ₺ kazandırır. Altının alış-satış farkını çıkarıp bunu geçmesi zor; bu vadede mevduat daha mantıklı görünüyor.`;
      } else {
        simpleBadge = 'YARI YARIYA BÖLMEK EN MANTIKLISI';
        simpleTone = 'gold';
        simpleShort = `Mevduat kesin +${fmtTR(depNet, 0)} ₺ veriyor, altın ise buna yakın bir senaryoda. Tek tarafa bağlanmak yerine parayı yarı yarıya bölmek seni sürprizden korur.`;
      }
    } else if (bistItem && resolvedIntent !== 'fund' && resolvedIntent !== 'compare') {
      // Authentic Borsa Uzmanı (Institutional Equity Multi-Timeframe 15dk/1s/4s/7g/15g/30g/50g/100g/200g + Fundamentals)
      const f = bistItem.fundamentals || null;
      const ma = multiTimeframe.movingAverages;
      const intr = multiTimeframe.intraday;
      const sw = multiTimeframe.swing;
      const totalEqScore = multiTimeframe.shortScore + multiTimeframe.midScore + multiTimeframe.longScore;
      const fundTag = f
        ? ` Temel tarafta F/K ${fmtTR(f.fk, 1)}, PD/DD ${fmtTR(f.pddd, 2)}, ROE %${fmtTR(f.roe, 1)}${
            f.temettu > 0 ? `, temettü verimi %${fmtTR(f.temettu, 1)}` : ''
          } ile ${bistItem.sector} sektöründe ${fmtTR(f.score, 1)}/5 kalite skorunda.`
        : '';

      if (resolvedIntent === 'sell') {
        if (tech.gauge.overbought) {
          simpleBadge = `${cleanSymbol} — DİRENÇTE KISMİ KÂR AL`;
          simpleTone = 'gold';
          simpleShort = `${name} (${cleanSymbol}) şu an ${fmtPrice(tech.current)}. Kısa vade (15dk–4s) alıcılı ama RSI ${fmtTR(
            tech.rsiDaily,
            0
          )} ile dirence (${fmtPrice(tech.levels.resistance1)}) yaklaştı. Ana trend (${ma.summary}) korunurken pozisyonun bir kısmında kâr realizasyonu mantıklı.`;
        } else if (ma.above200 && multiTimeframe.midScore >= 0) {
          simpleBadge = `${cleanSymbol} — ANA TREND POZİTİF, ACELE ETME`;
          simpleTone = 'up';
          simpleShort = `${name} (${cleanSymbol}) ${fmtPrice(tech.current)} ile 200 günlük ortalamanın (${fmtPrice(
            ma.sma200
          )}) üzerinde. Acil nakdin yoksa ${fmtPrice(tech.levels.support1)} stop eşiğiyle trendi izlemek daha verimli.${fundTag}`;
        } else {
          simpleBadge = `${cleanSymbol} — BASKI ALTINDA, STOP İZLE`;
          simpleTone = 'down';
          simpleShort = `${name} (${cleanSymbol}) ${fmtPrice(tech.current)} seviyesinde; kısa/orta vade (${sw.d7.pct >= 0 ? '+' : ''}%${fmtTR(
            sw.d7.pct,
            1
          )} / 7g, ${sw.d30.pct >= 0 ? '+' : ''}%${fmtTR(sw.d30.pct, 1)} / 30g) zayıf. Nakit ihtiyacın varsa ${fmtPrice(
            tech.levels.support1
          )} altında riski büyütmeden kademeli azaltabilirsin.`;
        }
      } else if (totalEqScore >= 3 && ma.above200) {
        simpleBadge = `${cleanSymbol} — ANA TREND YUKARI, KADEMELİ TOPLA`;
        simpleTone = 'up';
        simpleShort = `${name} (${cleanSymbol}) şu an ${fmtPrice(tech.current)}. Kısa vade (15dk/1s/4s: ${intr.summary}), orta vade (7g ${
          sw.d7.pct >= 0 ? '+' : ''
        }%${fmtTR(sw.d7.pct, 1)}, 30g ${sw.d30.pct >= 0 ? '+' : ''}%${fmtTR(
          sw.d30.pct,
          1
        )}) ve uzun vade (50/100/200g ortalamaların üstü, SMA200: ${fmtPrice(ma.sma200)}) uyumlu pozitif.${fundTag} ${fmtPrice(
          tech.levels.support1
        )} desteği üzerinde geri çekilmelerde kademeli alım stratejisi güçlü görünüyor.`;
      } else if (ma.above200) {
        simpleBadge = `${cleanSymbol} — UZUN VADE POZİTİF, DESTEKTE İZLE`;
        simpleTone = 'gold';
        simpleShort = `${name} (${cleanSymbol}) şu an ${fmtPrice(tech.current)}. Uzun vadeli ana trend 200 günlük ortalamanın (${fmtPrice(
          ma.sma200
        )}) üzerinde pozitif; ancak kısa vadede (15dk–4s: ${intr.summary}, 15g: ${sw.d15.pct >= 0 ? '+' : ''}%${fmtTR(
          sw.d15.pct,
          1
        )}) dinlenme/düzeltme var.${fundTag} Tek seferde atlamak yerine ${fmtPrice(tech.levels.support1)}–${fmtPrice(
          ma.sma50
        )} bandında kademeli alım daha sağlıklı olur.`;
      } else {
        simpleBadge = `${cleanSymbol} — 200G ALTI, TEMKİNLİ İZLE`;
        simpleTone = 'down';
        simpleShort = `${name} (${cleanSymbol}) şu an ${fmtPrice(tech.current)} ile 200 günlük ana ortalamanın (${fmtPrice(
          ma.sma200
        )}) altında işlem görüyor (50g: ${fmtPrice(ma.sma50)}, 100g: ${fmtPrice(ma.sma100)}). Kısa vadede (15dk–4s: ${intr.summary}) tepki gelse de kalıcı yükseliş için ${fmtPrice(
          tech.levels.resistance1
        )} üzeri kapanış görmek gerekir.${fundTag}`;
      }
    } else if (resolvedIntent === 'sell') {
      if (tech.gauge.score >= 25 && !tech.gauge.overbought) {
        simpleBadge = 'HAYIR — 2–3 GÜN BEKLE';
        simpleTone = 'up';
        simpleShort = `${name} şu an ${fmtPrice(tech.current)} seviyesinde; ${
          recentMovePct >= 0
            ? `son dönemde ${recentMoveText} ile yukarı yönlü ivmesini koruyor`
            : `son günlerde hafif yatay/geri çekilme (${recentMoveText}) yaşasa da ana teknik görünüm pozitif`
        }. Acil nakit ihtiyacın yoksa hemen bozdurmak yerine 2–3 gün daha izlemen daha iyi fiyat yakalamanı sağlayabilir.`;
      } else if (tech.gauge.overbought) {
        simpleBadge = 'EVET — ŞİMDİ SATABİLİRSİN';
        simpleTone = 'gold';
        simpleShort = `${name} ${fmtPrice(tech.current)} ile kısa vadede hızlı yükselip dirence yaklaştı; ufak bir geri çekilme gelebilir. Satmayı düşünüyorsan bugün en azından bir kısmını nakde dönmek mantıklı.`;
      } else {
        simpleBadge = 'EVET — İHTİYACIN VARSA SAT';
        simpleTone = 'down';
        simpleShort = `${name} şu an ${fmtPrice(tech.current)} seviyesinde ve güçlü bir yükseliş ivmesi göstermiyor. Nakit ihtiyacın varsa beklemek ekstra kazanç garantisi vermiyor, ihtiyacın kadarını bozdurabilirsin.`;
      }
    } else if (parsedQ.isSinglePiece) {
      // Indivisible single physical piece (e.g. 1 adet Çeyrek / Yarım / Tam Altın) — Senior Private Wealth Advisor tone
      const timingAdvice =
        'Alımı mutlaka hafta içi 10:00–17:00 arasında serbest piyasa/kuyumcu makası en darkken yap; hafta sonu veya akşam makas açılır.';
      const calHint = eventWithinHorizon
        ? ` Önümüzdeki ${horizonText} içinde "${eventWithinHorizon.title}" (${eventWithinHorizon.countdownLabel}) verisi olduğu için o gün ani oynaklık görülebilir.`
        : '';

      if (tech.gauge.overbought) {
        simpleBadge = '3–5 GÜN İZLE, DÜŞÜŞTE AL';
        simpleTone = 'gold';
        simpleShort = `Tek adet ${name} şu an ${fmtPrice(tech.current)} ve son günlerde hızlı yükseldi (${recentMoveText}). ${horizonText} vaden varken bugün zirveden almak yerine 3–5 gün izleyip ${fmtPrice(
          tech.levels.support1
        )} civarına olası bir gevşemede alman daha akıllıca olur; düşmezse düğünden birkaç gün önce alırsın. ${timingAdvice}`;
      } else if (tech.gauge.score >= 20 || newsBullish) {
        simpleBadge = 'EVET — BU HAFTA İÇİ AL';
        simpleTone = 'up';
        simpleShort = `Tek adet ${name} şu an ${fmtPrice(tech.current)} ve kısa vadeli yön yukarı (${recentMoveText}). Tek bir ürünü bölerek alma şansın olmadığı için ${horizonText} beklemek daha pahalıya alma riski taşır.${calHint} En doğru hamle bu hafta içi mesai saatlerinde alıp işini garantiye almak. ${timingAdvice}`;
      } else if (tech.gauge.score <= -20 || newsBearish) {
        simpleBadge = 'ACELE ETME — 4–5 GÜN İZLE';
        simpleTone = 'gold';
        simpleShort = `Tek adet ${name} şu an ${fmtPrice(tech.current)} ve kısa vadede hafif satıcılı (${recentMoveText}). Önünde ${horizonText} varken bugün acele etmene gerek yok; ${fmtPrice(
          tech.levels.support1
        )} bandına doğru gevşeme yakalarsan daha ucuza alabilirsin.${calHint} ${timingAdvice}`;
      } else {
        simpleBadge = 'BU HAFTA İÇİ AL — SONA BIRAKMA';
        simpleTone = 'up';
        simpleShort = `Tek adet ${name} şu an ${fmtPrice(tech.current)} civarında ve son dönemde ${recentMoveText} ile sakin seyrediyor; ${horizonText} içinde sert bir düşüş sinyali yok. Tek parça bir altını son güne bırakıp kur/ons sıçraması riskine girmek yerine bu hafta içi alıp kenara koymak en rahat ve mantıklı karar.${calHint} Sadece ${fmtPrice(
          tech.levels.support1
        )} altına sarkma görürsen o an fırsat olur. ${timingAdvice}`;
      }
    } else {
      // Multi-unit / general buy / overview
      if (tech.gauge.overbought) {
        simpleBadge = isUrgentBuy ? 'HEPSİNİ ALMA — YARISINI BEKLE' : 'HAYIR — BİRAZ BEKLE';
        simpleTone = 'gold';
        simpleShort = isUrgentBuy
          ? `${name} (${fmtPrice(tech.current)}) son günlerde çok hızlı yükseldi (${recentMoveText}), kısa bir geri çekilme olabilir. Hepsini bugün alma; acil kısmını al, kalanını ${fmtPrice(tech.levels.support1)} civarına olası sarkmada tamamla.`
          : `${name} (${fmtPrice(tech.current)}) son günlerde fazla hızlı yükseldi. Bugün acele etmek yerine ${fmtPrice(tech.levels.support1)} civarına inmesini beklemen daha avantajlı olur.`;
      } else if (tech.gauge.score >= 20) {
        simpleBadge = isUrgentBuy ? 'EVET — YARISINI BUGÜN AL' : 'EVET — KADEMELİ AL';
        simpleTone = 'up';
        simpleShort = isUrgentBuy
          ? `${name} (${fmtPrice(tech.current)}) yukarı yönlü gidiyor (${recentMoveText}); tamamen beklersen daha pahalıya alma riskin var. İhtiyacının yarısını bugün al, kalanını hafta içi ufak bir düşüş olursa tamamla.`
          : `${name} (${fmtPrice(tech.current)}) şu an yükseliş eğiliminde. Tek seferde tüm paranla girmek yerine yarısını bugün alıp kalanını düşüş günlerine bırakmak en güvenli yol.`;
      } else if (tech.gauge.score <= -20) {
        simpleBadge = 'HAYIR — ŞİMDİ ACELE ETME';
        simpleTone = 'down';
        simpleShort = isUrgentBuy
          ? `${name} (${fmtPrice(tech.current)}) şu an düşüş baskısı altında. Bugün hepsini almak yerine birkaç gün bekle; fiyat ${fmtPrice(tech.levels.support1)} civarında durulursa daha ucuza alabilirsin.`
          : `${name} (${fmtPrice(tech.current)}) şu an zayıf seyrediyor. Hemen almak yerine fiyatın durulmasını bekleyip ${fmtPrice(tech.levels.support1)} civarından parça parça almak daha mantıklı.`;
      } else {
        simpleBadge = 'KADEMELİ AL — BÖLEREK AL';
        simpleTone = 'gold';
        simpleShort = isUrgentBuy
          ? `${name} (${fmtPrice(tech.current)}) şu an ${recentMoveText} ile dengeli seyrediyor. Bütçeni 2 parçaya bölüp yarısını bugün, kalanını hafta içi makas en darkken almak seni ters zamandan korur.`
          : `${name} (${fmtPrice(tech.current)}) şu an ne çok ucuz ne çok pahalı, dengeli seyrediyor. Paranı 2–3 parçaya bölerek farklı günlerde almak seni ters zamandan korur.`;
      }
    }

    const plainTrend =
      tech.return1MPct >= 3
        ? `Son 1 ayda %${fmtTR(tech.return1MPct, 1)} yükseldi — piyasa alıcılı ama hızlı çıktığı için ara sıra ufak düşüşler normal.`
        : tech.return1MPct <= -2
          ? `Son 1 ayda %${fmtTR(Math.abs(tech.return1MPct), 1)} geriledi — satıcılar biraz daha baskın, acele etmeye gerek yok.`
          : `Son 1 ayda %${fmtTR(tech.return1MPct, 1)} ile sakin ve yatay bir seyir var.`;

    const plainPolitics =
      topHeadlineTR || topHeadlineWorld
        ? `Gündem: ${topHeadlineTR ? `Türkiye'de "${topHeadlineTR}"` : ''}${topHeadlineTR && topHeadlineWorld ? '; ' : ''}${
            topHeadlineWorld ? `Dünyada "${topHeadlineWorld}"` : ''
          }. ${
            news.sentimentScore >= 1
              ? 'Haber akışı genel olarak fiyatları yukarı destekliyor.'
              : news.sentimentScore <= -1
                ? 'Haber akışı kısa vadede fiyatlar üzerinde biraz baskı yaratıyor.'
                : 'Siyasi ve ekonomik gündem şu an dengeli, sert bir şok görünmüyor.'
          }`
        : 'Merkez bankalarının faiz kararları, enflasyon ve dünya gündemi fiyatları doğrudan etkiliyor; önemli veri günlerinde ani oynaklık olabilir.';

    const plainCalendar =
      calendar.nextCritical && calendar.nextCritical.daysLeft <= Math.max(7, resolvedDays)
        ? `Ekonomik takvim: Önümüzdeki günlerde "${calendar.nextCritical.title}" açıklaması var (${calendar.nextCritical.countdownLabel}). Açıklama günü fiyatlar bir anda oynayabilir.`
        : null;

    // Personal Portfolio & Watchlist Context Line (always shown when user has portfolio/favorites/bank)
    let personalContextLine = null;
    if (personal.portfolio.length > 0) {
      const topHoldingsText = personal.portfolio
        .slice(0, 3)
        .map((h) => `${h.name || h.id} (${fmtTR(h.valueTry || 0, 0)} ₺)`)
        .join(', ');
      personalContextLine = `Senin portföy profilin (${fmtTR(personal.totalPortfolioTry, 0)} ₺): ${topHoldingsText}${
        personal.preferredBank ? ` • Tercih ettiğin banka: ${personal.preferredBank}` : ''
      }.`;
    } else if (personal.favorites.length > 0 || personal.preferredBank) {
      personalContextLine = `Kişisel profilin: ${
        personal.preferredBank ? `Bankan ${personal.preferredBank}` : ''
      }${personal.preferredBank && personal.favorites.length ? ' • ' : ''}${
        personal.favorites.length ? `Takip ettiklerin: ${personal.favorites.slice(0, 5).join(', ')}` : ''
      }.`;
    }

    const plainWhy = [];
    if (resolvedIntent === 'fund' && primaryFundScenario) {
      const fScen = primaryFundScenario;
      const top = fundRecommendation.topFund;
      plainWhy.push(
        `Net hesap (${fScen.fund.code}): ${fmtTR(resolvedPrincipal, 0)} ₺ → ${resolvedDays} günde brüt +${fmtTR(
          fScen.grossGain,
          2
        )} ₺, %${fmtTR(fScen.stopajPct, 1)} stopaj (-${fmtTR(fScen.stopajTax, 2)} ₺) sonrası net +${fmtTR(
          fScen.netGain,
          2
        )} ₺ (günde +${fmtTR(fScen.dailyNetTl, 2)} ₺).`
      );
      if (top && top.fund.code !== fScen.fund.code) {
        const diff = top.netGain - fScen.netGain;
        plainWhy.push(
          `TEFAS alternatifiyle kıyas: En yüksek getirili ${top.fund.code} aynı sürede +${fmtTR(
            top.netGain,
            2
          )} ₺ verir (fark ${diff >= 0 ? '+' : ''}${fmtTR(diff, 2)} ₺). Küçük fark için banka değiştirmeye gerek kalmadan ${
            fScen.fund.code
          } ile pratikçe ilerleyebilirsin.`
        );
      }
      if (personalContextLine) plainWhy.push(personalContextLine);
    } else if (bistItem && resolvedIntent !== 'compare') {
      const intr = multiTimeframe.intraday;
      const sw = multiTimeframe.swing;
      const ma = multiTimeframe.movingAverages;
      const f = bistItem.fundamentals;
      plainWhy.push(
        `Kısa Vade (15dk / 1s / 4s): 15dk ${intr.m15.dir} (${intr.m15.pct >= 0 ? '+' : ''}%${fmtTR(intr.m15.pct, 2)}), 1 Saat ${intr.h1.dir} (${
          intr.h1.pct >= 0 ? '+' : ''
        }%${fmtTR(intr.h1.pct, 2)}), 4 Saat ${intr.h4.dir} (${intr.h4.pct >= 0 ? '+' : ''}%${fmtTR(intr.h4.pct, 2)}).`
      );
      plainWhy.push(
        `Orta Vade (Günlük / 7g / 15g / 30g): 7 Gün ${sw.d7.pct >= 0 ? '+' : ''}%${fmtTR(sw.d7.pct, 1)} • 15 Gün ${
          sw.d15.pct >= 0 ? '+' : ''
        }%${fmtTR(sw.d15.pct, 1)} • 30 Gün ${sw.d30.pct >= 0 ? '+' : ''}%${fmtTR(sw.d30.pct, 1)} • RSI-14: ${fmtTR(tech.rsiDaily, 1)}.`
      );
      plainWhy.push(
        `Uzun Vade Hareketli Ortalamalar (50g / 100g / 200g): SMA50 ${fmtPrice(ma.sma50)} (${ma.above50 ? 'Üstünde' : 'Altında'}) • SMA100 ${fmtPrice(
          ma.sma100
        )} (${ma.above100 ? 'Üstünde' : 'Altında'}) • SMA200 ${fmtPrice(ma.sma200)} (${ma.above200 ? 'Üstünde' : 'Altında'}) — ${
          ma.goldenCross ? 'Altın Kesişim (50g > 200g) Pozitif' : '50g < 200g Temkinli'
        }.`
      );
      if (f) {
        plainWhy.push(
          `Temel Analiz (${cleanSymbol} • ${bistItem.sector}): F/K ${fmtTR(f.fk, 1)} • PD/DD ${fmtTR(f.pddd, 2)} • ROE %${fmtTR(
            f.roe,
            1
          )} • Temettü %${fmtTR(f.temettu, 1)} • Piyasa Değeri ${fmtTR(f.mcapBn, 0)} Milyar ₺ (Skor ${fmtTR(f.score, 1)}/5).`
        );
      }
      plainWhy.push(`Kritik Seviyeler: İlk Destek ${fmtPrice(tech.levels.support1)}, İlk Direnç ${fmtPrice(tech.levels.resistance1)}.`);
      if (personalContextLine) plainWhy.push(personalContextLine);
    } else {
      if (personalContextLine) plainWhy.push(personalContextLine);
      plainWhy.push(`Piyasa durumu: ${plainTrend}`);
      plainWhy.push(plainPolitics);
      plainWhy.push(
        `Fiyat rehberi (${name}): Şu an ${fmtPrice(tech.current)}. Geri çekilmede ${fmtPrice(
          tech.levels.support1
        )} civarı daha uygun alım yeri; ${fmtPrice(tech.levels.resistance1)} üzeri ise kısa vadede pahalı bölge.`
      );
      if (plainCalendar) plainWhy.push(plainCalendar);
    }

    const simpleAnswer = {
      badge: simpleBadge,
      tone: simpleTone,
      shortSummary: simpleShort,
      plainWhy,
      subjectLabel:
        parsedQ.isPortfolioReview
          ? `Portföy Röntgeni • ${fmtTR(personal.totalPortfolioTry, 0)} ₺`
          : parsedQ.asksSilver
            ? 'Gümüş (Kıymetli Maden)'
            : parsedQ.isAllocation && !parsedQ.detectedSymbol && resolvedIntent !== 'fund'
              ? `Kişisel Sepet Planı • ${fmtTR(resolvedPrincipal, 0)} ₺`
              : resolvedIntent === 'fund' && primaryFundScenario
                ? `${primaryFundScenario.fund.code} • ${resolvedDays} Gün • ${fmtTR(resolvedPrincipal, 0)} ₺`
                : bistItem
                  ? `${cleanSymbol} • ${name} (${bistItem.sector})`
                  : name,
      priceGuide:
        resolvedIntent === 'fund' && primaryFundScenario
          ? {
              now: `${fmtTR(primaryFundScenario.unitPrice, 5)} ₺`,
              goodBuy: `+${fmtTR(primaryFundScenario.netGain, 2)} ₺ Net`,
              expensive: `-${fmtTR(primaryFundScenario.stopajTax, 2)} ₺ Stopaj`
            }
          : {
              now: fmtPrice(tech.current),
              goodBuy: fmtPrice(tech.levels.support1),
              expensive: fmtPrice(tech.levels.resistance1)
            }
    };

    return {
      advisor: {
        name: 'Ali Cahit',
        title: 'Kişisel Finans Asistanı',
        generatedAt: Date.now()
      },
      symbol: cleanSymbol,
      name,
      category: inst?.category || (bistQuote ? 'bist' : 'market'),
      currency,
      decimals,
      intent: resolvedIntent,
      question: question || null,
      verdict,
      verdictTone,
      confidence,
      simpleAnswer,
      multiTimeframe,
      fundamentals: bistItem?.fundamentals || null,
      live: {
        buy: liveBuy,
        sell: livePrice,
        spreadPct: Number(spreadPct.toFixed(2))
      },
      technical: tech,
      windows,
      comparison,
      fundRecommendation,
      upcomingCalendar: calendar,
      depositPresets: DEPOSIT_DEFAULTS.bankPresets,
      buyPlan: {
        step1: { pct: 35, price: Number(tech.current.toFixed(decimals)), label: '1. Kademe (Mevcut Seviye / İlk Giriş)' },
        step2: { pct: 35, price: tech.levels.support1, label: '2. Kademe (1. Destek Geri Çekilmesi)' },
        step3: { pct: 30, price: tech.levels.support2, label: '3. Kademe (Güçlü Ana Destek)' },
        bankNote
      },
      sellPlan: {
        recommendation: sellWaitDecision,
        waitWindow: waitDaysHint,
        takeProfit: tech.levels.resistance1,
        stretchTarget: tech.levels.resistance2,
        stopProtect: tech.levels.support1
      },
      macroPillars: [
        {
          title: '5 Yıllık Veri & Değerleme',
          badge: `5Y: %${fmtTR(tech.return5YPct, 1)}`,
          tone: tech.return5YPct >= 0 ? 'up' : 'down',
          detail: `5Y Dip: ${fmtPrice(tech.min5Y)} • 5Y Zirve: ${fmtPrice(tech.max5Y)} • 5Y Bant Konumu: %${fmtTR(
            tech.percentile5Y,
            0
          )} • Yıllık Volatilite: %${fmtTR(tech.volatilityPct, 1)}`
        },
        {
          title: 'Teknik Özet & İvme',
          badge: tech.gauge.summary,
          tone: tech.gauge.tone,
          detail: `RSI(14): ${fmtTR(tech.rsiDaily, 1)} • 5G İvme: %${fmtTR(tech.momentum5dPct, 2)} • SMA20H: ${fmtPrice(
            tech.sma20w
          )} • SMA50H: ${fmtPrice(tech.sma50w)}`
        },
        {
          title: 'Türkiye Ekonomi & Siyaset',
          badge: `${news.items.filter((i) => i.region.startsWith('Türkiye')).length} Başlık Tarandı`,
          tone: 'gold',
          detail:
            topHeadlineTR ||
            'TCMB faiz/rezerv adımları, enflasyon beklentileri ve USD/TL kuru iç piyasa altın fiyatlamasında belirleyici.'
        },
        {
          title: 'Dünya & Jeopolitik Gündem',
          badge: news.macroTone,
          tone: news.sentimentScore >= 1 ? 'up' : news.sentimentScore <= -1 ? 'down' : 'gold',
          detail:
            topHeadlineWorld ||
            'Fed faiz patikası, küresel enflasyon ve merkez bankası rezerv alımları Ons Altın yönünü şekillendiriyor.'
        }
      ],
      commentary: paragraphs,
      news,
      disclaimer:
        'Bilgilendirme: Ali Cahit Asistan yanıtları geçmiş fiyat verileri, mevduat matematiği ve güncel ekonomi haberlerinin özetidir. SPK kapsamında yatırım tavsiyesi değildir.'
    };
  }
}

/**
 * Ali Cahit AI Portfolio X-Ray Analyzer (Fintables-style Basket Checkup).
 * Evaluates multi-asset diversification (Gold, FX, BIST, TEFAS), concentration risk,
 * best/worst performers since purchase date, and concrete rebalancing steps.
 */
export function analyzePortfolioXray({ holdings = [], summary = {} } = {}) {
  const cleanHoldings = Array.isArray(holdings) ? holdings.filter((h) => Number(h.currentValue) > 0) : [];
  if (!cleanHoldings.length) {
    return {
      score: 0,
      grade: 'Sepet Boş',
      tone: 'gold',
      headline: 'Portföyünde henüz açık pozisyon yok.',
      bullets: ['Sepetine Altın, Döviz, BIST hissesi veya TEFAS fonu ekleyerek Ali Cahit röntgenini çalıştırabilirsin.'],
      allocation: { gold: 0, fx: 0, bist: 0, fund: 0 },
      disclaimer:
        'Yasal Uyarı (SPK): Ali Cahit Portföy Röntgeni otomatik çeşitlendirme ve risk metriği özetidir; yatırım danışmanlığı kapsamında değildir.'
    };
  }

  const totalValue = Number(summary.totalValue) || cleanHoldings.reduce((s, h) => s + Number(h.currentValue || 0), 0);
  const totalPnl = Number(summary.totalUnrealizedPnl) || 0;
  const totalPnlPct = Number(summary.totalUnrealizedPnlPct) || 0;

  const allocTry = { gold: 0, fx: 0, bist: 0, fund: 0 };
  for (const h of cleanHoldings) {
    const cat = String(h.category || 'gold').toLowerCase();
    if (cat === 'fx') allocTry.fx += Number(h.currentValue || 0);
    else if (cat === 'bist') allocTry.bist += Number(h.currentValue || 0);
    else if (cat === 'fund') allocTry.fund += Number(h.currentValue || 0);
    else allocTry.gold += Number(h.currentValue || 0);
  }
  const allocation = {
    gold: totalValue > 0 ? Number(((allocTry.gold / totalValue) * 100).toFixed(1)) : 0,
    fx: totalValue > 0 ? Number(((allocTry.fx / totalValue) * 100).toFixed(1)) : 0,
    bist: totalValue > 0 ? Number(((allocTry.bist / totalValue) * 100).toFixed(1)) : 0,
    fund: totalValue > 0 ? Number(((allocTry.fund / totalValue) * 100).toFixed(1)) : 0
  };

  const activeClasses = Object.values(allocation).filter((v) => v >= 5).length;
  const sortedByWeight = [...cleanHoldings].sort((a, b) => Number(b.weightPct || 0) - Number(a.weightPct || 0));
  const topHolding = sortedByWeight[0];
  const maxWeight = Number(topHolding?.weightPct || 0);

  const sortedByPct = [...cleanHoldings].sort((a, b) => Number(b.unrealizedPnlPct || 0) - Number(a.unrealizedPnlPct || 0));
  const best = sortedByPct[0];
  const worst = sortedByPct[sortedByPct.length - 1];

  // Health score (0-100): diversification + concentration + liquid buffer + return
  let score = 55;
  score += Math.min(24, activeClasses * 7);
  if (cleanHoldings.length >= 3) score += 8;
  if (maxWeight <= 45) score += 10;
  else if (maxWeight >= 75) score -= 18;
  if (allocation.fund >= 8) score += 6;
  if (totalPnlPct > 0) score += 5;
  score = Math.max(25, Math.min(96, Math.round(score)));

  let grade = 'Dengeli Sepet';
  let tone = 'up';
  if (score >= 80) {
    grade = 'Güçlü & Dengeli Sepet';
    tone = 'up';
  } else if (score >= 60) {
    grade = 'Orta Dengeli — Geliştirilebilir';
    tone = 'gold';
  } else {
    grade = 'Tek Varlık Yoğun — Risk Yüksek';
    tone = 'down';
  }

  const bullets = [];
  bullets.push(
    `GENEL DURUM: ${cleanHoldings.length} varlıktan oluşan ${fmtTR(totalValue, 2)} ₺ büyüklüğündeki sepetin, alım tarihlerinden bugüne toplam ${
      totalPnl >= 0 ? '+' : ''
    }${fmtTR(totalPnl, 2)} ₺ (${totalPnlPct >= 0 ? '+' : ''}%${fmtTR(totalPnlPct, 2)}) net sonuç üretti.`
  );
  if (best) {
    bullets.push(
      `LİDER VARLIK: Sepeti sırtlayan en güçlü kalem ${best.name || best.asset} (${
        best.unrealizedPnl >= 0 ? '+' : ''
      }${fmtTR(best.unrealizedPnl, 2)} ₺ / ${best.unrealizedPnlPct >= 0 ? '+' : ''}%${fmtTR(
        best.unrealizedPnlPct,
        2
      )}).${
        worst && worst.asset !== best.asset
          ? ` En zayıf halka ise ${worst.name || worst.asset} (${
              worst.unrealizedPnl >= 0 ? '+' : ''
            }${fmtTR(worst.unrealizedPnl, 2)} ₺ / ${worst.unrealizedPnlPct >= 0 ? '+' : ''}%${fmtTR(
              worst.unrealizedPnlPct,
              2
            )}).`
          : ''
      }`
    );
  }
  if (maxWeight >= 65) {
    bullets.push(
      `YOĞUNLAŞMA UYARISI: Portföyünün %${fmtTR(maxWeight, 1)}'i tek başına ${
        topHolding.name || topHolding.asset
      } içinde. Kıdemli risk yönetimi gereği tek varlık ağırlığını %45-%50 bandına çekip ${
        allocation.fund < 10
          ? 'en az %10-%15 T+0 Para Piyasası Fonu (PPF) likit tamponu'
          : allocation.bist < 10
            ? 'güçlü temettü/büyüme BIST hisseleri'
            : 'altın/döviz dengesi'
      } eklemen dalgalanmayı ciddi ölçüde azaltır.`
    );
  } else {
    bullets.push(
      `ÇEŞİTLENDİRME: Altın %${fmtTR(allocation.gold, 0)} • Döviz %${fmtTR(allocation.fx, 0)} • BIST %${fmtTR(
        allocation.bist,
        0
      )} • TEFAS Fon %${fmtTR(allocation.fund, 0)} dağılımın sağlıklı bir denge sunuyor.${
        allocation.fund < 8
          ? ' Kısa vadeli fırsatlar ve acil nakit için %10 civarında T+0 Para Piyasası Fonu bulundurmak esneklik kazandırır.'
          : ' Likit fon tamponun sayesinde düşüşlerde kademeli alım gücün hazır.'
      }`
    );
  }

  return {
    score,
    grade,
    tone,
    headline: `Ali Cahit Portföy Skoru: ${score}/100 — ${grade}`,
    allocation,
    bestPerformer: best ? { asset: best.asset, name: best.name || best.asset, pnl: best.unrealizedPnl, pct: best.unrealizedPnlPct } : null,
    worstPerformer: worst && worst.asset !== best?.asset ? { asset: worst.asset, name: worst.name || worst.asset, pnl: worst.unrealizedPnl, pct: worst.unrealizedPnlPct } : null,
    bullets,
    disclaimer:
      'Yasal Uyarı (SPK): Ali Cahit Portföy Röntgeni; sepet ağırlıkları, alım tarihinden bu yana kâr/zarar ve çeşitlendirme metriklerinin otomatik özetidir. Yatırım danışmanlığı kapsamında değildir.'
  };
}

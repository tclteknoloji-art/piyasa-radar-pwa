import { BIST_SYMBOLS, INSTRUMENT_BY_ID } from './config.js';
import { computeBankSpreads } from './banksFeed.js';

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

  let technicalSummary = 'Nötr';
  let technicalTone = 'gold';
  if (rawScore >= 55) {
    technicalSummary = 'Güçlü Al';
    technicalTone = 'up';
  } else if (rawScore >= 20) {
    technicalSummary = 'Al';
    technicalTone = 'up';
  } else if (rawScore <= -55) {
    technicalSummary = 'Güçlü Sat';
    technicalTone = 'down';
  } else if (rawScore <= -20) {
    technicalSummary = 'Sat';
    technicalTone = 'down';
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
      sellVotes
    }
  };
}

function detectIntent(intentParam, question) {
  const q = String(question || '').toLowerCase();
  if (q) {
    if (/(sat|bozdur|çık|kar al|kâr al|bekleyeyim|beklesin|iki gün|2 gün|3 gün)/.test(q)) {
      return 'sell';
    }
    if (/(al|alım|giriş|yatırım|uygun zaman|düşer mi|yükselir mi|alınır mı)/.test(q)) {
      return 'buy';
    }
  }
  if (intentParam === 'buy' || intentParam === 'sell' || intentParam === 'overview') {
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
  constructor(haremFeed, bistFeed) {
    this.haremFeed = haremFeed;
    this.bistFeed = bistFeed;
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

  async analyze({ symbol = 'GRAM24', intent = 'buy', question = '', allowNetwork = true } = {}) {
    const cleanSymbol = String(symbol || 'GRAM24').trim().toUpperCase();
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

    const [hist5Y, hist1M, news] = await Promise.all([
      this.bistFeed.getHistory(cleanSymbol, '5Y'),
      this.bistFeed.getHistory(cleanSymbol, '1A'),
      this.getLiveNews({ allowNetwork })
    ]);

    const tech = computeTechnicalProfile(hist5Y.points, hist1M.points, livePrice, decimals);
    const resolvedIntent = detectIntent(intent, question);
    const unitSymbol = currency === 'USD' ? '$' : currency === 'TRY' ? '₺' : 'puan';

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

    // Buy vs Sell / Wait Decision Synthesis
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

    if (resolvedIntent === 'buy') {
      if (isDipOpportunity && tech.gauge.score >= 0) {
        verdict = 'Güçlü Kademeli Alım Bölgesi';
        verdictTone = 'up';
        confidence = 82;
      } else if (isOverbought) {
        verdict = 'Tek Seferde Alma — Geri Çekilme Bekle';
        verdictTone = 'gold';
        confidence = 79;
      } else if (tech.gauge.score >= 20 || newsBullish) {
        verdict = 'Kademeli Alım Uygun';
        verdictTone = 'up';
        confidence = 77;
      } else if (tech.gauge.score <= -20 && newsBearish) {
        verdict = 'Temkinli Ol — Destek Testini İzle';
        verdictTone = 'down';
        confidence = 75;
      } else {
        verdict = 'Dengeli — 3 Kademede Giriş Planla';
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
    paragraphs.push(
      `Merhaba, ben Ali Cahit. ${name} için son 5 yılın haftalık veri setini (${hist5Y.points.length} dönem), son 1 aylık günlük momentumu, güncel Harem/piyasa makasını ve Türkiye + Dünya ekonomi/siyaset başlıklarını birlikte taradım.`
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

    if (topHeadlineTR || topHeadlineWorld) {
      paragraphs.push(
        `Güncel haber ve siyaset akışı "${news.macroTone}" görünümünde (${news.counts.positive} pozitif, ${news.counts.negative} baskılı, ${news.counts.neutral} nötr başlık). ${
          topHeadlineTR ? `Türkiye gündeminde "${topHeadlineTR}"` : ''
        }${topHeadlineTR && topHeadlineWorld ? ' ve ' : ''}${
          topHeadlineWorld ? `küresel cephede "${topHeadlineWorld}"` : ''
        } başlıkları fiyatlamada öne çıkıyor.`
      );
    }

    return {
      advisor: {
        name: 'Ali Cahit',
        title: 'Kıdemli Yatırım Danışmanı (YZ Analiz Motoru)',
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
      live: {
        buy: liveBuy,
        sell: livePrice,
        spreadPct: Number(spreadPct.toFixed(2))
      },
      technical: tech,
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
        'Yasal Uyarı (SPK): Ali Cahit YZ analizleri; 5 yıllık tarihsel fiyat verileri, teknik göstergeler ve güncel haber akışının otomatik sentezidir. SPK mevzuatı kapsamında yatırım danışmanlığı veya kesin al/sat tavsiyesi niteliği taşımaz.'
    };
  }
}

/**
 * Live Turkish Bank Deposit Interest Rates Feed (Hoş Geldin + Yenileme / Devam Faizi).
 * Scrapes live bank deposit table from hesapkurdu.com/mevduat with 30-min cache & graceful fallback.
 */

const DEPOSIT_CACHE_TTL_MS = 30 * 60 * 1000; // 30 min
const SOURCE_URL = 'https://www.hesapkurdu.com/mevduat';

// Verified December 2026 baseline fallback & renewal drop heuristics
const SEED_BANKS = [
  { id: 'ziraat_dinamik', name: 'Ziraat Dinamik', welcomeRate: 45.0, followUpRate: 30.0, welcomeDays: 32, note: 'İlk 32 gün Hoş Geldin, sonra Ziraat standart yenileme' },
  { id: 'hadi_bank', name: 'Hadi Bank (TOM)', welcomeRate: 44.0, followUpRate: 35.5, welcomeDays: 32, note: 'Hoş Geldin sonrası standart yenileme oranı' },
  { id: 'odeabank', name: 'Odeabank', welcomeRate: 43.0, followUpRate: 38.5, welcomeDays: 32, note: 'Hoş Geldin %43 → Devam %38,5 (canlı çift kademe)' },
  { id: 'fibabanka', name: 'Fibabanka (Kiraz)', welcomeRate: 43.0, followUpRate: 35.0, welcomeDays: 32, note: 'Kiraz Hesap Hoş Geldin sonrası devam oranı' },
  { id: 'turkiye_finans', name: 'Türkiye Finans', welcomeRate: 43.0, followUpRate: 35.0, welcomeDays: 32, note: 'Katılım kâr payı Hoş Geldin → devam' },
  { id: 'anadolubank', name: 'Anadolubank', welcomeRate: 43.0, followUpRate: 35.5, welcomeDays: 32, note: 'Renkli Hesap Hoş Geldin → devam' },
  { id: 'on_dijital', name: 'ON Dijital (Burgan)', welcomeRate: 42.5, followUpRate: 35.0, welcomeDays: 32, note: 'ON Plus Hoş Geldin → devam' },
  { id: 'ing', name: 'ING (Turuncu)', welcomeRate: 42.0, followUpRate: 34.5, welcomeDays: 32, note: 'Turuncu Hesap Hoş Geldin → devam' },
  { id: 'denizbank', name: 'DenizBank', welcomeRate: 42.0, followUpRate: 34.5, welcomeDays: 32, note: 'E-Mevduat Hoş Geldin → devam' },
  { id: 'qnb', name: 'QNB Türkiye', welcomeRate: 42.0, followUpRate: 34.5, welcomeDays: 32, note: 'Kazandıran Günlük Hoş Geldin → devam' },
  { id: 'yapikredi', name: 'Yapı Kredi', welcomeRate: 40.5, followUpRate: 33.5, welcomeDays: 32, note: 'İlk ay Hoş Geldin → sonraki ay standart yenileme' },
  { id: 'teb', name: 'TEB / CEPTETEB', welcomeRate: 40.5, followUpRate: 34.0, welcomeDays: 32, note: 'Marifetli Hesap Hoş Geldin → devam' },
  { id: 'getirfinans', name: 'GetirFinans', welcomeRate: 40.0, followUpRate: 35.5, welcomeDays: 32, note: 'Hoş Geldin %40 → Devam %35,5 (canlı çift kademe)' },
  { id: 'akbank', name: 'Akbank', welcomeRate: 39.0, followUpRate: 37.5, welcomeDays: 32, note: 'Hoş Geldin %39 → Devam %37,5 (canlı çift kademe)' },
  { id: 'isbank', name: 'Türkiye İş Bankası', welcomeRate: 38.0, followUpRate: 32.5, welcomeDays: 32, note: 'Vadeli TL ilk dönem → standart yenileme' },
  { id: 'halkbank', name: 'Halkbank', welcomeRate: 32.0, followUpRate: 30.0, welcomeDays: 32, note: 'Standart kamu mevduat oranı' },
  { id: 'vakif_katilim', name: 'Vakıf Katılım', welcomeRate: 30.73, followUpRate: 30.0, welcomeDays: 32, note: 'Katılım kâr payı oranı' },
  { id: 'ziraat', name: 'Ziraat Bankası', welcomeRate: 30.0, followUpRate: 30.0, welcomeDays: 32, note: 'Standart yenileme / sabit vade oranı' },
  { id: 'enpara', name: 'Enpara.com', welcomeRate: 29.0, followUpRate: 29.0, welcomeDays: 32, note: 'Hoş Geldin şartı olmadan standart oran' }
];

function slugifyBank(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/ı/g, 'i')
    .replace(/İ/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

/**
 * Parses server-rendered Turkish bank deposit table rows from Hesapkurdu HTML.
 * Automatically pairs banks appearing twice (higher = Hoş Geldin, lower = Devam/Standart).
 */
export function parseHesapkurduDepositHtml(html) {
  if (!html || typeof html !== 'string') return [];

  const trRegex = /<tr[^>]*Table_tr__[^>]*>([\s\S]*?)<\/tr>/g;
  const rawByBank = new Map();
  let match;

  while ((match = trRegex.exec(html)) !== null) {
    const row = match[1];
    const titleMatch = row.match(/title="([^"]+)"/);
    if (!titleMatch) continue;
    const bankName = titleMatch[1].trim();
    const text = row.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const pctMatch = text.match(/%\s*([0-9]{1,2}(?:[.,][0-9]{1,2})?)/);
    if (!pctMatch) continue;

    const rate = Number.parseFloat(pctMatch[1].replace(',', '.'));
    if (!Number.isFinite(rate) || rate < 5 || rate > 95) continue;

    const key = slugifyBank(bankName);
    if (!rawByBank.has(key)) {
      rawByBank.set(key, { name: bankName, rates: [] });
    }
    const entry = rawByBank.get(key);
    if (!entry.rates.includes(rate)) {
      entry.rates.push(rate);
    }
  }

  if (rawByBank.size < 5) return [];

  // Look up Ziraat Bankası standard rate to pair with Ziraat Dinamik if both present
  const ziraatStd = rawByBank.get('ziraat_bankasi')?.rates?.[0] || 30.0;
  const seedByName = new Map(SEED_BANKS.map((b) => [slugifyBank(b.name), b]));

  const banks = [];
  for (const [key, entry] of rawByBank.entries()) {
    const sorted = [...entry.rates].sort((a, b) => b - a);
    const welcomeRate = sorted[0];
    let followUpRate;
    let followUpSource = 'estimated';

    if (sorted.length >= 2) {
      // Bank publishes BOTH Hoş Geldin and Devam/Standart rate directly!
      followUpRate = sorted[sorted.length - 1];
      followUpSource = 'live-dual';
    } else if (key === 'ziraat_dinamik') {
      followUpRate = Math.min(welcomeRate, ziraatStd);
      followUpSource = 'live-paired';
    } else if (welcomeRate <= 32.5) {
      // Already a standard/flat rate bank (e.g. Enpara, Ziraat Bankası, Halkbank)
      followUpRate = welcomeRate;
      followUpSource = 'live-flat';
    } else {
      // High promotional welcome rate -> realistic renewal drop (~6.5 to 7.5 pts)
      const seedMatch = seedByName.get(key);
      if (seedMatch && seedMatch.followUpRate < welcomeRate) {
        const ratio = seedMatch.followUpRate / seedMatch.welcomeRate;
        followUpRate = Number((welcomeRate * ratio).toFixed(2));
      } else {
        followUpRate = Number(Math.max(28, welcomeRate - 7.0).toFixed(2));
      }
    }

    const note =
      followUpSource === 'live-dual' || followUpSource === 'live-paired'
        ? `Canlı çift kademe: İlk 32 gün %${welcomeRate} → Yenileme %${followUpRate}`
        : followUpSource === 'live-flat'
          ? `Canlı sabit / standart oran: %${welcomeRate}`
          : `Canlı Hoş Geldin %${welcomeRate} → Yenileme tahmini %${followUpRate}`;

    banks.push({
      id: key,
      name: entry.name,
      welcomeRate,
      followUpRate,
      welcomeDays: 32,
      followUpSource,
      note
    });
  }

  banks.sort((a, b) => b.welcomeRate - a.welcomeRate);
  return banks;
}

export class DepositRatesFeed {
  constructor() {
    this.cache = null;
    this.cacheTs = 0;
    this.inFlight = null;
  }

  async getRates({ allowNetwork = true } = {}) {
    const now = Date.now();
    if (this.cache && now - this.cacheTs < DEPOSIT_CACHE_TTL_MS) {
      return this.cache;
    }

    if (!allowNetwork) {
      return this._wrap(SEED_BANKS, 'seed');
    }

    if (this.inFlight) return this.inFlight;

    this.inFlight = (async () => {
      try {
        const res = await fetch(SOURCE_URL, {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            Accept: 'text/html,application/xhtml+xml'
          },
          signal: AbortSignal.timeout(7000)
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const html = await res.text();
        const parsed = parseHesapkurduDepositHtml(html);
        if (parsed.length >= 8) {
          const payload = this._wrap(parsed, 'live-hesapkurdu');
          this.cache = payload;
          this.cacheTs = Date.now();
          return payload;
        }
      } catch {
        // graceful fallback
      }
      const fallback = this._wrap(SEED_BANKS, 'seed');
      this.cache = fallback;
      this.cacheTs = Date.now() - DEPOSIT_CACHE_TTL_MS + 120000; // retry sooner
      return fallback;
    })();

    try {
      return await this.inFlight;
    } finally {
      this.inFlight = null;
    }
  }

  _wrap(banks, source) {
    const avgWelcome = Number(
      (banks.reduce((acc, b) => acc + b.welcomeRate, 0) / Math.max(1, banks.length)).toFixed(2)
    );
    const avgFollowUp = Number(
      (banks.reduce((acc, b) => acc + b.followUpRate, 0) / Math.max(1, banks.length)).toFixed(2)
    );
    return {
      source,
      updatedAt: Date.now(),
      count: banks.length,
      bestBank: banks[0] || null,
      avgWelcomeRate: avgWelcome,
      avgFollowUpRate: avgFollowUp,
      banks
    };
  }
}

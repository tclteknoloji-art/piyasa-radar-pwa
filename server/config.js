import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));

export const PORT = Number(process.env.PORT || 3000);
export const HOST = process.env.HOST || '0.0.0.0';
export const APP_VERSION = pkg.version || '1.0.0';
export const BUILD_ID = (
  process.env.RENDER_GIT_COMMIT ||
  process.env.GIT_COMMIT ||
  `${APP_VERSION}-${Date.now().toString(36)}`
).slice(0, 12);

export const HAREM_SOCKET_URL = process.env.HAREM_SOCKET_URL || 'https://socket.haremaltin.com';
export const BSMV_RATE = 0.002; // %0,2 Banka ve Sigorta Muameleleri Vergisi

/**
 * Core Turkish market instruments mapped to live Harem Altın Socket.IO codes.
 */
export const INSTRUMENTS = [
  {
    id: 'HAS',
    haremCode: 'ALTIN',
    name: 'Has Altın',
    shortName: 'Has (999.9)',
    category: 'gold',
    currency: 'TRY',
    unit: 'gr',
    decimals: 2,
    gramEquivalent: 1.0,
    seed: { buy: 6157.52, sell: 6193.46, prevClose: 6128.62, low: 6036.78, high: 6205.32 }
  },
  {
    id: 'GRAM24',
    haremCode: 'KULCEALTIN',
    name: 'Gram Altın (24K)',
    shortName: 'Gram 24K',
    category: 'gold',
    currency: 'TRY',
    unit: 'gr',
    decimals: 2,
    gramEquivalent: 0.995,
    seed: { buy: 6126.90, sell: 6218.40, prevClose: 6152.31, low: 6060.18, high: 6229.81 }
  },
  {
    id: 'CEYREK',
    haremCode: 'CEYREK_YENI',
    name: 'Çeyrek Altın',
    shortName: 'Çeyrek',
    category: 'gold',
    currency: 'TRY',
    unit: 'adet',
    decimals: 0,
    gramEquivalent: 1.6065,
    seed: { buy: 10006, sell: 10132, prevClose: 10036, low: 9886, high: 10150 }
  },
  {
    id: 'YARIM',
    haremCode: 'YARIM_YENI',
    name: 'Yarım Altın',
    shortName: 'Yarım',
    category: 'gold',
    currency: 'TRY',
    unit: 'adet',
    decimals: 0,
    gramEquivalent: 3.213,
    seed: { buy: 19828, sell: 20232, prevClose: 20048, low: 19718, high: 20269 }
  },
  {
    id: 'TAM',
    haremCode: 'TEK_YENI',
    name: 'Tam Altın',
    shortName: 'Tam',
    category: 'gold',
    currency: 'TRY',
    unit: 'adet',
    decimals: 0,
    gramEquivalent: 6.426,
    seed: { buy: 39809, sell: 40372, prevClose: 39973, low: 39345, high: 40446 }
  },
  {
    id: 'ATA',
    haremCode: 'ATA_YENI',
    name: 'Ata Altın',
    shortName: 'Ata',
    category: 'gold',
    currency: 'TRY',
    unit: 'adet',
    decimals: 0,
    gramEquivalent: 6.605,
    seed: { buy: 41103, sell: 41486, prevClose: 41046, low: 40431, high: 41562 }
  },
  {
    id: 'AYAR22',
    haremCode: 'AYAR22',
    name: '22 Ayar Bilezik',
    shortName: '22 Ayar',
    category: 'gold',
    currency: 'TRY',
    unit: 'gr',
    decimals: 2,
    gramEquivalent: 0.916,
    seed: { buy: 5601.34, sell: 5801.86, prevClose: 5740.90, low: 5654.57, high: 5813.00 }
  },
  {
    id: 'ONS',
    haremCode: 'ONS',
    name: 'Ons Altın',
    shortName: 'Ons ($)',
    category: 'gold',
    currency: 'USD',
    unit: 'oz',
    decimals: 2,
    gramEquivalent: 31.1034768,
    seed: { buy: 3717.80, sell: 3718.20, prevClose: 3693.70, low: 3642.50, high: 3739.80 }
  },
  {
    id: 'USDTRY',
    haremCode: 'USDTRY',
    name: 'Amerikan Doları',
    shortName: 'USD / TL',
    category: 'fx',
    currency: 'TRY',
    unit: '$',
    decimals: 4,
    gramEquivalent: null,
    seed: { buy: 51.1390, sell: 51.2340, prevClose: 50.7980, low: 51.0840, high: 51.2870 }
  },
  {
    id: 'EURTRY',
    haremCode: 'EURTRY',
    name: 'Euro',
    shortName: 'EUR / TL',
    category: 'fx',
    currency: 'TRY',
    unit: '€',
    decimals: 4,
    gramEquivalent: null,
    seed: { buy: 54.9900, sell: 55.1920, prevClose: 55.6240, low: 54.9240, high: 55.4370 }
  }
];

export const INSTRUMENT_BY_ID = Object.fromEntries(INSTRUMENTS.map((i) => [i.id, i]));
export const INSTRUMENT_BY_HAREM = Object.fromEntries(INSTRUMENTS.map((i) => [i.haremCode, i]));

/**
 * Major Turkish Banks spread model anchored to live Harem Altın spot prices.
 * Spreads adapt automatically to Istanbul business hours (Mon-Fri 09:00-18:00 TRT).
 */
export const TURKISH_BANKS = [
  {
    id: 'kuveytturk',
    name: 'Kuveyt Türk',
    type: 'Katılım',
    gold: { buyOff: -0.0085, sellOff: 0.0068, offHoursMult: 1.75 },
    usd: { buyOff: -0.0062, sellOff: 0.0058, offHoursMult: 1.85 },
    eur: { buyOff: -0.0068, sellOff: 0.0065, offHoursMult: 1.85 }
  },
  {
    id: 'enpara',
    name: 'Enpara.com',
    type: 'Dijital',
    gold: { buyOff: -0.0092, sellOff: 0.0075, offHoursMult: 1.65 },
    usd: { buyOff: -0.0055, sellOff: 0.0055, offHoursMult: 1.70 },
    eur: { buyOff: -0.0062, sellOff: 0.0060, offHoursMult: 1.70 }
  },
  {
    id: 'ziraat',
    name: 'Ziraat Bankası',
    type: 'Kamu',
    gold: { buyOff: -0.0115, sellOff: 0.0095, offHoursMult: 2.05 },
    usd: { buyOff: -0.0085, sellOff: 0.0082, offHoursMult: 2.15 },
    eur: { buyOff: -0.0092, sellOff: 0.0089, offHoursMult: 2.15 }
  },
  {
    id: 'vakifbank',
    name: 'VakıfBank',
    type: 'Kamu',
    gold: { buyOff: -0.0118, sellOff: 0.0092, offHoursMult: 2.00 },
    usd: { buyOff: -0.0082, sellOff: 0.0078, offHoursMult: 2.10 },
    eur: { buyOff: -0.0088, sellOff: 0.0084, offHoursMult: 2.10 }
  },
  {
    id: 'halkbank',
    name: 'Halkbank',
    type: 'Kamu',
    gold: { buyOff: -0.0124, sellOff: 0.0102, offHoursMult: 2.10 },
    usd: { buyOff: -0.0088, sellOff: 0.0086, offHoursMult: 2.20 },
    eur: { buyOff: -0.0094, sellOff: 0.0091, offHoursMult: 2.20 }
  },
  {
    id: 'isbank',
    name: 'Türkiye İş Bankası',
    type: 'Özel',
    gold: { buyOff: -0.0132, sellOff: 0.0110, offHoursMult: 1.95 },
    usd: { buyOff: -0.0095, sellOff: 0.0092, offHoursMult: 2.00 },
    eur: { buyOff: -0.0102, sellOff: 0.0098, offHoursMult: 2.00 }
  },
  {
    id: 'garanti',
    name: 'Garanti BBVA',
    type: 'Özel',
    gold: { buyOff: -0.0128, sellOff: 0.0105, offHoursMult: 1.90 },
    usd: { buyOff: -0.0090, sellOff: 0.0088, offHoursMult: 1.95 },
    eur: { buyOff: -0.0098, sellOff: 0.0094, offHoursMult: 1.95 }
  },
  {
    id: 'yapikredi',
    name: 'Yapı Kredi',
    type: 'Özel',
    gold: { buyOff: -0.0135, sellOff: 0.0114, offHoursMult: 1.95 },
    usd: { buyOff: -0.0094, sellOff: 0.0091, offHoursMult: 2.05 },
    eur: { buyOff: -0.0101, sellOff: 0.0097, offHoursMult: 2.05 }
  },
  {
    id: 'akbank',
    name: 'Akbank',
    type: 'Özel',
    gold: { buyOff: -0.0130, sellOff: 0.0108, offHoursMult: 1.90 },
    usd: { buyOff: -0.0092, sellOff: 0.0089, offHoursMult: 2.00 },
    eur: { buyOff: -0.0099, sellOff: 0.0095, offHoursMult: 2.00 }
  },
  {
    id: 'qnb',
    name: 'QNB Türkiye',
    type: 'Özel',
    gold: { buyOff: -0.0122, sellOff: 0.0098, offHoursMult: 1.85 },
    usd: { buyOff: -0.0086, sellOff: 0.0082, offHoursMult: 1.90 },
    eur: { buyOff: -0.0091, sellOff: 0.0088, offHoursMult: 1.90 }
  },
  {
    id: 'denizbank',
    name: 'DenizBank',
    type: 'Özel',
    gold: { buyOff: -0.0140, sellOff: 0.0118, offHoursMult: 2.05 },
    usd: { buyOff: -0.0098, sellOff: 0.0096, offHoursMult: 2.10 },
    eur: { buyOff: -0.0105, sellOff: 0.0102, offHoursMult: 2.10 }
  },
  {
    id: 'teb',
    name: 'TEB',
    type: 'Özel',
    gold: { buyOff: -0.0126, sellOff: 0.0104, offHoursMult: 1.92 },
    usd: { buyOff: -0.0089, sellOff: 0.0085, offHoursMult: 1.98 },
    eur: { buyOff: -0.0096, sellOff: 0.0092, offHoursMult: 1.98 }
  }
];

export const BIST_SYMBOLS = [
  { id: 'XU100', yahoo: 'XU100.IS', name: 'BIST 100 Endeksi', sector: 'Endeks', isIndex: true, seed: { price: 10775.95, prevClose: 10692.40, low: 10661.89, high: 10852.10, volume: 0 } },
  { id: 'XU030', yahoo: 'XU030.IS', name: 'BIST 30 Endeksi', sector: 'Endeks', isIndex: true, seed: { price: 11920.40, prevClose: 11815.20, low: 11780.00, high: 12005.60, volume: 0 } },
  // Havacılık & Ulaştırma
  { id: 'THYAO', yahoo: 'THYAO.IS', name: 'Türk Hava Yolları', sector: 'Ulaştırma', fundamentals: { fk: 4.8, pddd: 0.85, roe: 21.4, temettu: 2.1, mcapBn: 448, score: 4.6 }, seed: { price: 324.50, prevClose: 319.75, low: 318.25, high: 327.00, volume: 28450000 } },
  { id: 'PGSUS', yahoo: 'PGSUS.IS', name: 'Pegasus Hava Taşımacılığı', sector: 'Ulaştırma', fundamentals: { fk: 7.6, pddd: 1.72, roe: 24.8, temettu: 0.0, mcapBn: 132, score: 4.4 }, seed: { price: 264.00, prevClose: 259.50, low: 258.00, high: 266.50, volume: 6420000 } },
  { id: 'TAVHL', yahoo: 'TAVHL.IS', name: 'TAV Havalimanları', sector: 'Ulaştırma', fundamentals: { fk: 10.4, pddd: 1.54, roe: 16.5, temettu: 1.2, mcapBn: 108, score: 4.3 }, seed: { price: 298.50, prevClose: 294.00, low: 292.50, high: 301.00, volume: 3150000 } },
  // Savunma & Teknoloji
  { id: 'ASELS', yahoo: 'ASELS.IS', name: 'Aselsan Elektronik', sector: 'Savunma', fundamentals: { fk: 18.2, pddd: 3.15, roe: 19.8, temettu: 0.6, mcapBn: 432, score: 4.6 }, seed: { price: 94.80, prevClose: 92.60, low: 92.10, high: 95.40, volume: 41200000 } },
  { id: 'MIATK', yahoo: 'MIATK.IS', name: 'MİA Teknoloji', sector: 'Teknoloji', fundamentals: { fk: 16.4, pddd: 4.10, roe: 28.2, temettu: 0.4, mcapBn: 26, score: 4.1 }, seed: { price: 52.40, prevClose: 51.60, low: 51.10, high: 53.20, volume: 18400000 } },
  { id: 'LOGO', yahoo: 'LOGO.IS', name: 'Logo Yazılım', sector: 'Teknoloji', fundamentals: { fk: 19.5, pddd: 3.85, roe: 22.6, temettu: 2.8, mcapBn: 14, score: 4.2 }, seed: { price: 141.20, prevClose: 139.80, low: 138.90, high: 142.80, volume: 1420000 } },
  { id: 'TCELL', yahoo: 'TCELL.IS', name: 'Turkcell İletişim', sector: 'İletişim', fundamentals: { fk: 9.8, pddd: 1.48, roe: 17.4, temettu: 3.9, mcapBn: 238, score: 4.5 }, seed: { price: 108.40, prevClose: 106.90, low: 106.20, high: 109.50, volume: 24500000 } },
  { id: 'TTKOM', yahoo: 'TTKOM.IS', name: 'Türk Telekom', sector: 'İletişim', fundamentals: { fk: 11.2, pddd: 1.35, roe: 14.9, temettu: 2.2, mcapBn: 196, score: 4.2 }, seed: { price: 56.10, prevClose: 55.45, low: 55.10, high: 56.75, volume: 32100000 } },
  // Bankacılık & Sigorta
  { id: 'GARAN', yahoo: 'GARAN.IS', name: 'Garanti BBVA', sector: 'Bankacılık', fundamentals: { fk: 5.9, pddd: 1.62, roe: 31.2, temettu: 3.4, mcapBn: 598, score: 4.7 }, seed: { price: 142.30, prevClose: 140.10, low: 139.50, high: 143.90, volume: 19800000 } },
  { id: 'AKBNK', yahoo: 'AKBNK.IS', name: 'Akbank', sector: 'Bankacılık', fundamentals: { fk: 6.4, pddd: 1.38, roe: 24.5, temettu: 3.2, mcapBn: 356, score: 4.4 }, seed: { price: 68.45, prevClose: 67.80, low: 67.20, high: 69.10, volume: 53600000 } },
  { id: 'YKBNK', yahoo: 'YKBNK.IS', name: 'Yapı Kredi Bankası', sector: 'Bankacılık', fundamentals: { fk: 6.1, pddd: 1.29, roe: 23.8, temettu: 2.9, mcapBn: 286, score: 4.3 }, seed: { price: 33.92, prevClose: 33.44, low: 33.10, high: 34.30, volume: 112000000 } },
  { id: 'ISCTR', yahoo: 'ISCTR.IS', name: 'İş Bankası (C)', sector: 'Bankacılık', fundamentals: { fk: 5.7, pddd: 1.16, roe: 22.1, temettu: 3.1, mcapBn: 382, score: 4.5 }, seed: { price: 15.28, prevClose: 15.05, low: 14.96, high: 15.44, volume: 168000000 } },
  { id: 'VAKBN', yahoo: 'VAKBN.IS', name: 'VakıfBank', sector: 'Bankacılık', fundamentals: { fk: 5.2, pddd: 1.05, roe: 20.8, temettu: 1.4, mcapBn: 248, score: 4.1 }, seed: { price: 25.04, prevClose: 24.70, low: 24.56, high: 25.32, volume: 76400000 } },
  { id: 'HALKB', yahoo: 'HALKB.IS', name: 'Halkbank', sector: 'Bankacılık', fundamentals: { fk: 7.8, pddd: 0.92, roe: 13.4, temettu: 0.9, mcapBn: 138, score: 3.7 }, seed: { price: 19.24, prevClose: 19.02, low: 18.88, high: 19.48, volume: 61500000 } },
  { id: 'TSKB', yahoo: 'TSKB.IS', name: 'TSKB Kalkınma Bankası', sector: 'Bankacılık', fundamentals: { fk: 4.4, pddd: 1.18, roe: 29.4, temettu: 2.6, mcapBn: 39, score: 4.5 }, seed: { price: 13.86, prevClose: 13.68, low: 13.58, high: 14.02, volume: 42300000 } },
  { id: 'TURSG', yahoo: 'TURSG.IS', name: 'Türkiye Sigorta', sector: 'Sigorta', fundamentals: { fk: 6.2, pddd: 2.35, roe: 42.6, temettu: 4.1, mcapBn: 82, score: 4.7 }, seed: { price: 16.42, prevClose: 16.15, low: 16.05, high: 16.64, volume: 29400000 } },
  { id: 'ANSGR', yahoo: 'ANSGR.IS', name: 'Anadolu Sigorta', sector: 'Sigorta', fundamentals: { fk: 5.4, pddd: 1.94, roe: 39.2, temettu: 4.6, mcapBn: 54, score: 4.6 }, seed: { price: 108.60, prevClose: 107.10, low: 106.40, high: 109.90, volume: 3850000 } },
  // Holdingler
  { id: 'KCHOL', yahoo: 'KCHOL.IS', name: 'Koç Holding', sector: 'Holding', fundamentals: { fk: 8.1, pddd: 0.96, roe: 16.2, temettu: 3.8, mcapBn: 497, score: 4.5 }, seed: { price: 196.20, prevClose: 194.50, low: 193.10, high: 198.40, volume: 16400000 } },
  { id: 'SAHOL', yahoo: 'SAHOL.IS', name: 'Sabancı Holding', sector: 'Holding', fundamentals: { fk: 7.2, pddd: 0.74, roe: 14.5, temettu: 3.5, mcapBn: 213, score: 4.3 }, seed: { price: 101.40, prevClose: 99.85, low: 99.30, high: 102.20, volume: 18500000 } },
  { id: 'ENKAI', yahoo: 'ENKAI.IS', name: 'Enka İnşaat', sector: 'Holding', fundamentals: { fk: 11.4, pddd: 1.12, roe: 12.8, temettu: 4.4, mcapBn: 342, score: 4.4 }, seed: { price: 57.15, prevClose: 56.40, low: 56.05, high: 57.80, volume: 21800000 } },
  { id: 'AGHOL', yahoo: 'AGHOL.IS', name: 'Anadolu Grubu Holding', sector: 'Holding', fundamentals: { fk: 9.1, pddd: 1.24, roe: 15.8, temettu: 2.3, mcapBn: 96, score: 4.2 }, seed: { price: 394.00, prevClose: 389.50, low: 387.00, high: 398.50, volume: 1120000 } },
  { id: 'DOHOL', yahoo: 'DOHOL.IS', name: 'Doğan Holding', sector: 'Holding', fundamentals: { fk: 8.6, pddd: 0.72, roe: 11.9, temettu: 2.1, mcapBn: 42, score: 3.9 }, seed: { price: 16.12, prevClose: 15.94, low: 15.82, high: 16.28, volume: 34500000 } },
  // Enerji & Petrokimya
  { id: 'TUPRS', yahoo: 'TUPRS.IS', name: 'Tüpraş', sector: 'Enerji', fundamentals: { fk: 7.4, pddd: 1.18, roe: 18.6, temettu: 7.2, mcapBn: 314, score: 4.6 }, seed: { price: 162.80, prevClose: 164.10, low: 161.50, high: 165.20, volume: 14200000 } },
  { id: 'ASTOR', yahoo: 'ASTOR.IS', name: 'Astor Enerji', sector: 'Enerji', fundamentals: { fk: 16.8, pddd: 4.25, roe: 29.4, temettu: 1.8, mcapBn: 118, score: 4.5 }, seed: { price: 118.40, prevClose: 115.90, low: 115.20, high: 119.80, volume: 16900000 } },
  { id: 'ENJSA', yahoo: 'ENJSA.IS', name: 'Enerjisa Enerji', sector: 'Enerji', fundamentals: { fk: 9.6, pddd: 1.22, roe: 14.8, temettu: 5.4, mcapBn: 76, score: 4.3 }, seed: { price: 64.50, prevClose: 63.80, low: 63.30, high: 65.10, volume: 9400000 } },
  { id: 'AKSEN', yahoo: 'AKSEN.IS', name: 'Aksa Enerji', sector: 'Enerji', fundamentals: { fk: 10.2, pddd: 1.15, roe: 13.6, temettu: 2.6, mcapBn: 51, score: 4.0 }, seed: { price: 41.80, prevClose: 41.30, low: 40.96, high: 42.34, volume: 12800000 } },
  { id: 'KONTR', yahoo: 'KONTR.IS', name: 'Kontrolmatik Teknoloji', sector: 'Enerji', fundamentals: { fk: 24.5, pddd: 4.80, roe: 21.2, temettu: 0.3, mcapBn: 38, score: 4.0 }, seed: { price: 58.60, prevClose: 57.40, low: 56.90, high: 59.40, volume: 14100000 } },
  { id: 'PETKM', yahoo: 'PETKM.IS', name: 'Petkim Petrokimya', sector: 'Kimya', fundamentals: { fk: 14.8, pddd: 0.89, roe: 7.4, temettu: 0.0, mcapBn: 54, score: 3.5 }, seed: { price: 21.34, prevClose: 21.52, low: 21.14, high: 21.70, volume: 78500000 } },
  { id: 'SASA', yahoo: 'SASA.IS', name: 'SASA Polyester', sector: 'Kimya', fundamentals: { fk: 21.4, pddd: 2.42, roe: 12.1, temettu: 0.0, mcapBn: 194, score: 3.8 }, seed: { price: 4.48, prevClose: 4.42, low: 4.38, high: 4.55, volume: 215000000 } },
  { id: 'HEKTS', yahoo: 'HEKTS.IS', name: 'Hektaş Ticaret', sector: 'Kimya', fundamentals: { fk: 26.2, pddd: 2.15, roe: 8.5, temettu: 0.0, mcapBn: 34, score: 3.4 }, seed: { price: 4.02, prevClose: 3.98, low: 3.94, high: 4.09, volume: 142000000 } },
  { id: 'GUBRF', yahoo: 'GUBRF.IS', name: 'Gübre Fabrikaları', sector: 'Kimya', fundamentals: { fk: 15.8, pddd: 3.12, roe: 19.4, temettu: 0.0, mcapBn: 86, score: 4.0 }, seed: { price: 257.50, prevClose: 253.00, low: 251.25, high: 260.00, volume: 5120000 } },
  // Otomotiv & Sanayi
  { id: 'FROTO', yahoo: 'FROTO.IS', name: 'Ford Otosan', sector: 'Otomotiv', fundamentals: { fk: 8.9, pddd: 3.65, roe: 38.4, temettu: 6.8, mcapBn: 381, score: 4.8 }, seed: { price: 1086.00, prevClose: 1074.00, low: 1068.00, high: 1095.00, volume: 1450000 } },
  { id: 'TOASO', yahoo: 'TOASO.IS', name: 'Tofaş Oto Fabrika', sector: 'Otomotiv', fundamentals: { fk: 9.8, pddd: 2.48, roe: 26.5, temettu: 6.2, mcapBn: 124, score: 4.4 }, seed: { price: 248.50, prevClose: 245.20, low: 243.80, high: 251.00, volume: 4280000 } },
  { id: 'DOAS', yahoo: 'DOAS.IS', name: 'Doğuş Otomotiv', sector: 'Otomotiv', fundamentals: { fk: 5.1, pddd: 1.12, roe: 24.2, temettu: 8.9, mcapBn: 52, score: 4.5 }, seed: { price: 236.40, prevClose: 233.10, low: 231.50, high: 238.90, volume: 3620000 } },
  { id: 'TTRAK', yahoo: 'TTRAK.IS', name: 'Türk Traktör', sector: 'Otomotiv', fundamentals: { fk: 9.4, pddd: 3.92, roe: 41.2, temettu: 7.6, mcapBn: 78, score: 4.6 }, seed: { price: 782.00, prevClose: 774.50, low: 770.00, high: 789.00, volume: 680000 } },
  { id: 'ARCLK', yahoo: 'ARCLK.IS', name: 'Arçelik', sector: 'Sanayi', fundamentals: { fk: 14.2, pddd: 1.38, roe: 10.6, temettu: 2.1, mcapBn: 104, score: 3.9 }, seed: { price: 154.20, prevClose: 152.60, low: 151.40, high: 155.80, volume: 4920000 } },
  { id: 'VESTL', yahoo: 'VESTL.IS', name: 'Vestel Elektronik', sector: 'Sanayi', fundamentals: { fk: 13.5, pddd: 0.94, roe: 8.2, temettu: 1.1, mcapBn: 24, score: 3.6 }, seed: { price: 71.80, prevClose: 71.10, low: 70.45, high: 72.60, volume: 6850000 } },
  { id: 'SISE', yahoo: 'SISE.IS', name: 'Şişecam', sector: 'Sanayi', fundamentals: { fk: 11.2, pddd: 0.78, roe: 11.4, temettu: 1.9, mcapBn: 141, score: 3.8 }, seed: { price: 46.18, prevClose: 46.50, low: 45.84, high: 46.90, volume: 22100000 } },
  // Metal, Maden & Çimento
  { id: 'EREGL', yahoo: 'EREGL.IS', name: 'Ereğli Demir Çelik', sector: 'Metal', fundamentals: { fk: 12.5, pddd: 0.84, roe: 9.8, temettu: 2.4, mcapBn: 193, score: 3.8 }, seed: { price: 27.64, prevClose: 27.40, low: 27.18, high: 28.02, volume: 64300000 } },
  { id: 'KRDMD', yahoo: 'KRDMD.IS', name: 'Kardemir (D)', sector: 'Metal', fundamentals: { fk: 11.8, pddd: 0.76, roe: 8.9, temettu: 1.5, mcapBn: 34, score: 3.7 }, seed: { price: 29.84, prevClose: 29.42, low: 29.18, high: 30.16, volume: 58200000 } },
  { id: 'KOZAL', yahoo: 'KOZAL.IS', name: 'Koza Altın İşletmeleri', sector: 'Maden', fundamentals: { fk: 13.4, pddd: 2.45, roe: 19.2, temettu: 2.2, mcapBn: 81, score: 4.3 }, seed: { price: 25.42, prevClose: 24.96, low: 24.80, high: 25.74, volume: 47800000 } },
  { id: 'KOZAA', yahoo: 'KOZAA.IS', name: 'Koza Anadolu Metal', sector: 'Maden', fundamentals: { fk: 10.6, pddd: 1.62, roe: 16.4, temettu: 1.1, mcapBn: 29, score: 4.1 }, seed: { price: 74.85, prevClose: 73.60, low: 73.10, high: 75.70, volume: 11400000 } },
  { id: 'OYAKC', yahoo: 'OYAKC.IS', name: 'OYAK Çimento', sector: 'Çimento', fundamentals: { fk: 8.8, pddd: 1.92, roe: 23.4, temettu: 3.4, mcapBn: 106, score: 4.4 }, seed: { price: 21.84, prevClose: 21.52, low: 21.38, high: 22.10, volume: 36400000 } },
  { id: 'CIMSA', yahoo: 'CIMSA.IS', name: 'Çimsa Çimento', sector: 'Çimento', fundamentals: { fk: 9.5, pddd: 1.78, roe: 20.6, temettu: 3.2, mcapBn: 46, score: 4.3 }, seed: { price: 48.60, prevClose: 47.90, low: 47.54, high: 49.20, volume: 14600000 } },
  // Perakende, Gıda & GYO
  { id: 'BIMAS', yahoo: 'BIMAS.IS', name: 'BİM Birleşik Mağazalar', sector: 'Perakende', fundamentals: { fk: 15.6, pddd: 3.42, roe: 25.1, temettu: 2.5, mcapBn: 332, score: 4.6 }, seed: { price: 548.00, prevClose: 542.50, low: 540.00, high: 553.50, volume: 3900000 } },
  { id: 'MGROS', yahoo: 'MGROS.IS', name: 'Migros Ticaret', sector: 'Perakende', fundamentals: { fk: 12.4, pddd: 2.68, roe: 24.4, temettu: 2.1, mcapBn: 99, score: 4.5 }, seed: { price: 546.50, prevClose: 539.00, low: 536.50, high: 551.00, volume: 1860000 } },
  { id: 'SOKM', yahoo: 'SOKM.IS', name: 'Şok Marketler', sector: 'Perakende', fundamentals: { fk: 10.8, pddd: 1.44, roe: 15.2, temettu: 1.9, mcapBn: 32, score: 4.0 }, seed: { price: 53.85, prevClose: 53.20, low: 52.80, high: 54.40, volume: 12900000 } },
  { id: 'CCOLA', yahoo: 'CCOLA.IS', name: 'Coca-Cola İçecek', sector: 'Gıda', fundamentals: { fk: 11.6, pddd: 2.42, roe: 22.8, temettu: 2.8, mcapBn: 174, score: 4.5 }, seed: { price: 62.40, prevClose: 61.75, low: 61.30, high: 63.10, volume: 9850000 } },
  { id: 'AEFES', yahoo: 'AEFES.IS', name: 'Anadolu Efes', sector: 'Gıda', fundamentals: { fk: 8.4, pddd: 1.32, roe: 17.6, temettu: 3.1, mcapBn: 132, score: 4.3 }, seed: { price: 223.40, prevClose: 220.60, low: 219.20, high: 225.80, volume: 4120000 } },
  { id: 'ULKER', yahoo: 'ULKER.IS', name: 'Ülker Bisküvi', sector: 'Gıda', fundamentals: { fk: 8.2, pddd: 1.74, roe: 23.1, temettu: 1.6, mcapBn: 54, score: 4.3 }, seed: { price: 146.50, prevClose: 144.80, low: 143.90, high: 148.20, volume: 5340000 } },
  { id: 'EKGYO', yahoo: 'EKGYO.IS', name: 'Emlak Konut GYO', sector: 'GYO', fundamentals: { fk: 7.4, pddd: 0.68, roe: 11.2, temettu: 2.4, mcapBn: 56, score: 4.1 }, seed: { price: 14.78, prevClose: 14.52, low: 14.42, high: 14.96, volume: 194000000 } }
];

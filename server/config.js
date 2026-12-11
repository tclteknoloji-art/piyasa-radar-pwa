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
  { id: 'THYAO', yahoo: 'THYAO.IS', name: 'Türk Hava Yolları', sector: 'Ulaştırma', fundamentals: { fk: 4.8, pddd: 0.85, roe: 21.4, temettu: 2.1, score: 4.6 }, seed: { price: 324.50, prevClose: 319.75, low: 318.25, high: 327.00, volume: 28450000 } },
  { id: 'ASELS', yahoo: 'ASELS.IS', name: 'Aselsan Elektronik', sector: 'Savunma', fundamentals: { fk: 18.2, pddd: 3.15, roe: 19.8, temettu: 0.6, score: 4.5 }, seed: { price: 94.80, prevClose: 92.60, low: 92.10, high: 95.40, volume: 41200000 } },
  { id: 'GARAN', yahoo: 'GARAN.IS', name: 'Garanti BBVA', sector: 'Bankacılık', fundamentals: { fk: 5.9, pddd: 1.62, roe: 31.2, temettu: 3.4, score: 4.7 }, seed: { price: 142.30, prevClose: 140.10, low: 139.50, high: 143.90, volume: 19800000 } },
  { id: 'AKBNK', yahoo: 'AKBNK.IS', name: 'Akbank', sector: 'Bankacılık', fundamentals: { fk: 6.4, pddd: 1.38, roe: 24.5, temettu: 3.2, score: 4.4 }, seed: { price: 68.45, prevClose: 67.80, low: 67.20, high: 69.10, volume: 53600000 } },
  { id: 'KCHOL', yahoo: 'KCHOL.IS', name: 'Koç Holding', sector: 'Holding', fundamentals: { fk: 8.1, pddd: 0.96, roe: 16.2, temettu: 3.8, score: 4.5 }, seed: { price: 196.20, prevClose: 194.50, low: 193.10, high: 198.40, volume: 16400000 } },
  { id: 'TUPRS', yahoo: 'TUPRS.IS', name: 'Tüpraş', sector: 'Enerji', fundamentals: { fk: 7.4, pddd: 1.18, roe: 18.6, temettu: 7.2, score: 4.6 }, seed: { price: 162.80, prevClose: 164.10, low: 161.50, high: 165.20, volume: 14200000 } },
  { id: 'BIMAS', yahoo: 'BIMAS.IS', name: 'BİM Birleşik Mağazalar', sector: 'Perakende', fundamentals: { fk: 15.6, pddd: 3.42, roe: 25.1, temettu: 2.5, score: 4.5 }, seed: { price: 548.00, prevClose: 542.50, low: 540.00, high: 553.50, volume: 3900000 } },
  { id: 'SISE', yahoo: 'SISE.IS', name: 'Şişecam', sector: 'Sanayi', fundamentals: { fk: 11.2, pddd: 0.78, roe: 11.4, temettu: 1.9, score: 3.8 }, seed: { price: 46.18, prevClose: 46.50, low: 45.84, high: 46.90, volume: 22100000 } },
  { id: 'EREGL', yahoo: 'EREGL.IS', name: 'Ereğli Demir Çelik', sector: 'Metal', fundamentals: { fk: 12.5, pddd: 0.84, roe: 9.8, temettu: 2.4, score: 3.7 }, seed: { price: 27.64, prevClose: 27.40, low: 27.18, high: 28.02, volume: 64300000 } },
  { id: 'SAHOL', yahoo: 'SAHOL.IS', name: 'Sabancı Holding', sector: 'Holding', fundamentals: { fk: 7.2, pddd: 0.74, roe: 14.5, temettu: 3.5, score: 4.3 }, seed: { price: 101.40, prevClose: 99.85, low: 99.30, high: 102.20, volume: 18500000 } },
  { id: 'YKBNK', yahoo: 'YKBNK.IS', name: 'Yapı Kredi Bankası', sector: 'Bankacılık', fundamentals: { fk: 6.1, pddd: 1.29, roe: 23.8, temettu: 2.9, score: 4.3 }, seed: { price: 33.92, prevClose: 33.44, low: 33.10, high: 34.30, volume: 112000000 } },
  { id: 'FROTO', yahoo: 'FROTO.IS', name: 'Ford Otosan', sector: 'Otomotiv', fundamentals: { fk: 8.9, pddd: 3.65, roe: 38.4, temettu: 6.8, score: 4.8 }, seed: { price: 1086.00, prevClose: 1074.00, low: 1068.00, high: 1095.00, volume: 1450000 } }
];

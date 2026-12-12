/**
 * Critical Economic Calendar (Türkiye & Global Macro Events).
 * Tracks upcoming TCMB PPK, TÜİK Enflasyon, Fed FOMC, and US CPI/NFP dates
 * with live day countdowns and expected Gold/FX/BIST impact labels.
 */

const MACRO_EVENTS_SCHEDULE = [
  { id: 'fed_2026_12', date: '2026-12-16', time: '22:00', region: 'ABD', title: 'Fed (FOMC) Faiz Kararı', impact: 'high', effect: 'Ons Altın & USD yüksek oynaklık' },
  { id: 'tcmb_2026_12', date: '2026-12-24', time: '14:00', region: 'TR', title: 'TCMB PPK Faiz Kararı', impact: 'high', effect: 'Mevduat, TEFAS PPF & BIST doğrudan etkilenir' },
  { id: 'tuik_2027_01', date: '2027-01-04', time: '10:00', region: 'TR', title: 'TÜİK Aylık Enflasyon (TÜFE)', impact: 'high', effect: 'TL varlıklar, altın & faiz beklentisi' },
  { id: 'us_nfp_2027_01', date: '2027-01-08', time: '16:30', region: 'ABD', title: 'ABD Tarım Dışı İstihdam (NFP)', impact: 'high', effect: 'Ons Altın & Dolar endeksi anlık tepki' },
  { id: 'us_cpi_2027_01', date: '2027-01-13', time: '16:30', region: 'ABD', title: 'ABD Tüketici Enflasyonu (CPI)', impact: 'high', effect: 'Fed faiz patikası & Ons Altın yönü' },
  { id: 'tcmb_2027_01', date: '2027-01-21', time: '14:00', region: 'TR', title: 'TCMB PPK Faiz Kararı', impact: 'high', effect: 'Mevduat faizi, BIST Bankacılık & Kur' },
  { id: 'fed_2027_01', date: '2027-01-27', time: '22:00', region: 'ABD', title: 'Fed (FOMC) Faiz Kararı', impact: 'high', effect: 'Küresel altın & döviz akışları' },
  { id: 'tuik_2027_02', date: '2027-02-03', time: '10:00', region: 'TR', title: 'TÜİK Ocak Enflasyonu (TÜFE)', impact: 'high', effect: 'Yıllık enflasyon & faiz indirimi beklentisi' },
  { id: 'us_nfp_2027_02', date: '2027-02-05', time: '16:30', region: 'ABD', title: 'ABD Tarım Dışı İstihdam (NFP)', impact: 'high', effect: 'Ons Altın & USD/TL oynaklığı' },
  { id: 'tcmb_2027_02', date: '2027-02-18', time: '14:00', region: 'TR', title: 'TCMB PPK Faiz Kararı', impact: 'high', effect: 'TL mevduat & para piyasası fon getirileri' },
  { id: 'tuik_2027_03', date: '2027-03-03', time: '10:00', region: 'TR', title: 'TÜİK Şubat Enflasyonu (TÜFE)', impact: 'high', effect: 'Enflasyon trendi & BIST tepkisi' },
  { id: 'fed_2027_03', date: '2027-03-17', time: '21:00', region: 'ABD', title: 'Fed (FOMC) Faiz Kararı', impact: 'high', effect: 'Küresel güvenli liman & ons altın' }
];

export function getUpcomingEconomicEvents({ now = new Date(), limit = 6 } = {}) {
  const startUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const upcoming = [];

  for (const ev of MACRO_EVENTS_SCHEDULE) {
    const evTs = Date.parse(`${ev.date}T00:00:00Z`);
    if (!Number.isFinite(evTs)) continue;
    const daysLeft = Math.round((evTs - startUtc) / 86400000);
    if (daysLeft < 0) continue;

    let countdownLabel = `${daysLeft} gün kaldı`;
    if (daysLeft === 0) countdownLabel = 'BUGÜN';
    else if (daysLeft === 1) countdownLabel = 'YARIN';

    upcoming.push({
      ...ev,
      daysLeft,
      countdownLabel
    });
  }

  upcoming.sort((a, b) => a.daysLeft - b.daysLeft);
  const items = upcoming.slice(0, limit);
  const nextCritical = items[0] || null;
  const alertBanner =
    nextCritical && nextCritical.daysLeft <= 7
      ? `${nextCritical.title} için ${nextCritical.countdownLabel} (${nextCritical.date} ${nextCritical.time} TRT) — ${nextCritical.effect}.`
      : null;

  return {
    updatedAt: Date.now(),
    nextCritical,
    alertBanner,
    events: items
  };
}

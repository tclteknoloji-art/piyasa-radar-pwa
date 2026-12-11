# Piyasa Radar PWA

Türkiye finans piyasaları için geliştirilmiş, gerçek zamanlı **Harem Altın WebSocket** destekli, çevrimdışı çalışabilen ve otomatik güncellenen **Web PWA** uygulaması.

## Özellikler

- **Canlı Harem Altın WebSocket (`socket.haremaltin.com`)**: Has Altın (`ALTIN`), Gram Altın 24K (`KULCEALTIN`), Çeyrek (`CEYREK_YENI`), Yarım (`YARIM_YENI`), Tam (`TEK_YENI`), Ata (`ATA_YENI`), 22 Ayar Bilezik (`AYAR22`), Ons Altın (`ONS`) + **USD/TRY** ve **EUR/TRY** canlı fiyatları.
- **1G / 1H / 1A Etkileşimli Grafikler**: Yüksek çözünürlüklü dokunmatik & fare destekli Canvas grafikleri.
- **Çift Yönlü TL / Altın / USD / EUR Çevirici (%0,2 BSMV Dahil)**: İki yönlü anlık hesaplama, alış/satış/orta kur seçenekleri ve ayrıntılı %0,2 BSMV vergi dökümü.
- **Ağırlıklı Ortalama Maliyetli Portföy Takibi**: Alış/satış işlemleri, isteğe bağlı %0,2 BSMV maliyet ekleme, açık & realize K/Z, varlık dağılım çubuğu, CSV dışa aktarma ve `localStorage` kalıcılığı.
- **Canlı Türkiye Banka Makasları**: 12 büyük Türkiye bankasının (Kuveyt Türk, Enpara, Ziraat, VakıfBank, Halkbank, İş Bankası, Garanti BBVA, Yapı Kredi, Akbank, QNB, DenizBank, TEB) İstanbul mesai içi/dışı canlı makasları ve Harem Altın farkı.
- **BIST (Borsa İstanbul)**: BIST 100, BIST 30 ve öne çıkan BIST hisseleri + 1G/1H/1A grafikler.
- **Canlı Fiyat Alarmları**: Hedef fiyat aşımı/düşüşünde sesli uyarı, uygulama içi bildirim ve Web Notifications API desteği.
- **VIP Demo Modu**: Tek tıkla Banka ↔ Kapalıçarşı Arbitraj Radarı, Momentum/Makas Sinyalleri ve Kademeli Alım (DCA) Simülatörü.
- **Mobil PWA & Otomatik Güncellenen Service Worker**: 192/512 PNG & maskable mobil ikonlar, Apple Touch Icon (`180x180`), `manifest.webmanifest` ve her deploy'da sürüm damgalı otomatik güncellenen `sw.js`.
- **Docker & Render Ready**: Üretime hazır `Dockerfile` ve `autoDeploy: true` ayarlı `render.yaml`.

## Kurulum ve Çalıştırma

```bash
npm install
npm start
```

Uygulama varsayılan olarak `http://localhost:3000` adresinde başlar.

## Testler

```bash
npm test
```

## Docker ile Çalıştırma

```bash
docker build -t piyasa-radar-pwa .
docker run -p 3000:3000 piyasa-radar-pwa
```

## Render Deploy

Repo kökündeki `render.yaml` Blueprint dosyası `runtime: docker`, `region: frankfurt`, `healthCheckPath: /healthz` ve `autoDeploy: true` ile hazırdır. Render üzerinde **New → Blueprint** seçerek doğrudan bağlayabilirsiniz.
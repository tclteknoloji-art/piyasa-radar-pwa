import { formatCurrency, formatNumber } from './formatters.js';

/**
 * Crisp High-DPI Canvas 2D financial chart with touch/mouse crosshair scrubbing.
 */
export class RadarChart {
  constructor(canvas, tooltipEl) {
    this.canvas = canvas;
    this.tooltipEl = tooltipEl;
    this.ctx = canvas.getContext('2d');
    this.points = [];
    this.meta = { currency: 'TRY', decimals: 2, range: '1G' };
    this.hoverIdx = -1;

    this._bindEvents();
  }

  _bindEvents() {
    const handlePointer = (clientX) => {
      if (!this.points.length) return;
      const rect = this.canvas.getBoundingClientRect();
      const padL = 12;
      const padR = 58;
      const plotW = Math.max(1, rect.width - padL - padR);
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left - padL) / plotW));
      this.hoverIdx = Math.round(ratio * (this.points.length - 1));
      this.draw();
    };

    this.canvas.addEventListener('mousemove', (e) => handlePointer(e.clientX));
    this.canvas.addEventListener('mouseleave', () => {
      this.hoverIdx = -1;
      if (this.tooltipEl) this.tooltipEl.classList.remove('visible');
      this.draw();
    });
    this.canvas.addEventListener(
      'touchmove',
      (e) => {
        if (e.touches[0]) handlePointer(e.touches[0].clientX);
      },
      { passive: true }
    );
    this.canvas.addEventListener('touchend', () => {
      this.hoverIdx = -1;
      if (this.tooltipEl) this.tooltipEl.classList.remove('visible');
      this.draw();
    });

    window.addEventListener('resize', () => this.draw());
  }

  setData(points, meta = {}) {
    this.points = Array.isArray(points) ? points : [];
    this.meta = { ...this.meta, ...meta };
    this.hoverIdx = -1;
    this.draw();
  }

  appendLiveTick(value) {
    if (!Number.isFinite(value) || value <= 0 || this.points.length < 2) return;
    const last = this.points[this.points.length - 1];
    const now = Date.now();
    if (now - last.t > 12000) {
      this.points.push({ t: now, v: value });
      if (this.points.length > 160) this.points.shift();
    } else {
      last.v = value;
    }
    this.draw();
  }

  draw() {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(rect.width * dpr);
    this.canvas.height = Math.round(rect.height * dpr);

    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);

    if (this.points.length < 2) {
      ctx.fillStyle = '#6c7686';
      ctx.font = '500 13px Inter, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Grafik verisi yükleniyor...', rect.width / 2, rect.height / 2);
      return;
    }

    const styles = getComputedStyle(document.documentElement);
    const upColor = styles.getPropertyValue('--up').trim() || '#16c784';
    const downColor = styles.getPropertyValue('--down').trim() || '#ea3943';
    const mutedColor = styles.getPropertyValue('--text-muted').trim() || '#6c7686';
    const borderColor = styles.getPropertyValue('--border').trim() || 'rgba(255,255,255,0.08)';

    const firstVal = this.points[0].v;
    const lastVal = this.points[this.points.length - 1].v;
    const isUp = lastVal >= firstVal;
    const lineColor = isUp ? upColor : downColor;

    const vals = this.points.map((p) => p.v);
    let minVal = Math.min(...vals);
    let maxVal = Math.max(...vals);
    if (maxVal === minVal) {
      minVal *= 0.995;
      maxVal *= 1.005;
    }
    const padRange = (maxVal - minVal) * 0.12;
    minVal -= padRange;
    maxVal += padRange;

    const padL = 12;
    const padR = 60;
    const padT = 18;
    const padB = 26;
    const plotW = rect.width - padL - padR;
    const plotH = rect.height - padT - padB;

    const xOf = (idx) => padL + (idx / (this.points.length - 1)) * plotW;
    const yOf = (val) => padT + (1 - (val - minVal) / (maxVal - minVal)) * plotH;

    // Horizontal gridlines & right-axis labels
    const gridSteps = 4;
    ctx.strokeStyle = borderColor;
    ctx.lineWidth = 1;
    ctx.fillStyle = mutedColor;
    ctx.font = '500 10px "JetBrains Mono", monospace';
    ctx.textAlign = 'left';

    for (let i = 0; i <= gridSteps; i++) {
      const y = padT + (i / gridSteps) * plotH;
      const val = maxVal - (i / gridSteps) * (maxVal - minVal);
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(rect.width - padR, y);
      ctx.stroke();

      ctx.fillText(formatNumber(val, this.meta.decimals), rect.width - padR + 6, y + 3);
    }

    // Bottom time labels
    ctx.textAlign = 'center';
    const labelCount = Math.min(4, this.points.length);
    for (let i = 0; i < labelCount; i++) {
      const idx = Math.round((i / Math.max(1, labelCount - 1)) * (this.points.length - 1));
      const p = this.points[idx];
      const dt = new Date(p.t);
      const label =
        this.meta.range === '1G'
          ? dt.toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })
          : dt.toLocaleDateString('tr-TR', { day: '2-digit', month: 'short' });
      const x = Math.max(padL + 22, Math.min(rect.width - padR - 22, xOf(idx)));
      ctx.fillText(label, x, rect.height - 7);
    }

    // Area gradient fill
    const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
    grad.addColorStop(0, isUp ? 'rgba(22, 199, 132, 0.24)' : 'rgba(234, 57, 67, 0.24)');
    grad.addColorStop(1, 'rgba(0, 0, 0, 0)');

    ctx.beginPath();
    this.points.forEach((p, idx) => {
      const x = xOf(idx);
      const y = yOf(p.v);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.lineTo(xOf(this.points.length - 1), padT + plotH);
    ctx.lineTo(xOf(0), padT + plotH);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // Main price curve
    ctx.beginPath();
    this.points.forEach((p, idx) => {
      const x = xOf(idx);
      const y = yOf(p.v);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.stroke();

    // Live right-edge beacon dot
    const lastX = xOf(this.points.length - 1);
    const lastY = yOf(lastVal);
    ctx.beginPath();
    ctx.arc(lastX, lastY, 4, 0, Math.PI * 2);
    ctx.fillStyle = lineColor;
    ctx.fill();

    // Hover crosshair & tooltip
    if (this.hoverIdx >= 0 && this.hoverIdx < this.points.length) {
      const hp = this.points[this.hoverIdx];
      const hx = xOf(this.hoverIdx);
      const hy = yOf(hp.v);

      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = mutedColor;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, padT);
      ctx.lineTo(hx, padT + plotH);
      ctx.stroke();
      ctx.restore();

      ctx.beginPath();
      ctx.arc(hx, hy, 5, 0, Math.PI * 2);
      ctx.fillStyle = lineColor;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#0b0e11';
      ctx.stroke();

      if (this.tooltipEl) {
        const dt = new Date(hp.t);
        const tsStr =
          this.meta.range === '1A'
            ? dt.toLocaleDateString('tr-TR', { day: '2-digit', month: 'long', year: 'numeric' })
            : dt.toLocaleString('tr-TR', {
                day: '2-digit',
                month: 'short',
                hour: '2-digit',
                minute: '2-digit'
              });
        this.tooltipEl.innerHTML = `<div class="mono" style="font-weight:700">${formatCurrency(
          hp.v,
          this.meta.currency,
          this.meta.decimals
        )}</div><div style="color:var(--text-muted);font-size:0.7rem">${tsStr}</div>`;
        this.tooltipEl.classList.add('visible');
      }
    }
  }
}

import { formatCurrency, formatNumber } from './formatters.js';

const fmtTimeHHMM = new Intl.DateTimeFormat('tr-TR', {
  hour: '2-digit',
  minute: '2-digit'
});
const fmtDateShort = new Intl.DateTimeFormat('tr-TR', {
  day: '2-digit',
  month: 'short'
});
const fmtMonthYear = new Intl.DateTimeFormat('tr-TR', {
  month: 'short',
  year: '2-digit'
});
const fmtDateLong = new Intl.DateTimeFormat('tr-TR', {
  day: '2-digit',
  month: 'long',
  year: 'numeric'
});
const fmtDateTime = new Intl.DateTimeFormat('tr-TR', {
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit'
});

/**
 * Crisp High-DPI Canvas 2D financial chart with touch/mouse crosshair scrubbing,
 * ResizeObserver cached dimensions, cached theme tokens, and rAF coalescing.
 */
export class RadarChart {
  constructor(canvas, tooltipEl) {
    this.canvas = canvas;
    this.tooltipEl = tooltipEl;
    this.ctx = canvas.getContext('2d');
    this.points = [];
    this.meta = { currency: 'TRY', decimals: 2, range: '1G' };
    this.hoverIdx = -1;

    this._width = 0;
    this._height = 0;
    this._dpr = Math.min(window.devicePixelRatio || 1, 2);
    this._rect = null;
    this._rafId = 0;
    this._pendingPointerX = null;
    this._theme = {
      up: '#16c784',
      down: '#ea3943',
      muted: '#8b95a5',
      border: 'rgba(255,255,255,0.08)',
      bg: '#0b0e11'
    };

    this._tooltipValEl = null;
    this._tooltipTsEl = null;
    if (this.tooltipEl) {
      this._initTooltipNodes();
    }

    this.refreshTheme(false);
    this._initResizeObserver();
    this._bindEvents();
  }

  _initTooltipNodes() {
    this.tooltipEl.textContent = '';
    const valEl = document.createElement('div');
    valEl.className = 'mono';
    valEl.style.fontWeight = '700';
    const tsEl = document.createElement('div');
    tsEl.style.color = 'var(--text-muted)';
    tsEl.style.fontSize = '0.7rem';
    this.tooltipEl.append(valEl, tsEl);
    this._tooltipValEl = valEl;
    this._tooltipTsEl = tsEl;
  }

  _getPadding() {
    return {
      padL: 12,
      padR: this._width < 380 ? 54 : 60,
      padT: 18,
      padB: 26
    };
  }

  refreshTheme(redraw = true) {
    const styles = getComputedStyle(document.documentElement);
    this._theme = {
      up: styles.getPropertyValue('--up').trim() || '#16c784',
      down: styles.getPropertyValue('--down').trim() || '#ea3943',
      muted: styles.getPropertyValue('--text-muted').trim() || '#8b95a5',
      border: styles.getPropertyValue('--border').trim() || 'rgba(255,255,255,0.08)',
      bg: styles.getPropertyValue('--bg').trim() || '#0b0e11'
    };
    if (redraw) this.scheduleDraw();
  }

  _syncCanvasSize(width, height) {
    if (width < 10 || height < 10) return false;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);

    this._width = width;
    this._height = height;
    this._dpr = dpr;

    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
      return true;
    }
    return false;
  }

  _initResizeObserver() {
    const target = this.canvas.parentElement || this.canvas;
    const measureFromRect = () => {
      const rect = this.canvas.getBoundingClientRect();
      if (rect.width >= 10 && rect.height >= 10) {
        this._rect = rect;
        this._syncCanvasSize(rect.width, rect.height);
        this.scheduleDraw();
      }
    };

    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        const { width, height } = entry.contentRect;
        if (width >= 10 && height >= 10) {
          this._rect = null; // refresh rect lazily on next pointer interaction
          this._syncCanvasSize(width, height);
          this.scheduleDraw();
        }
      });
      this._resizeObserver.observe(target);
    } else {
      window.addEventListener('resize', measureFromRect, { passive: true });
    }

    // Initial synchronous capture if already laid out
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    if (w >= 10 && h >= 10) {
      this._syncCanvasSize(w, h);
    }
  }

  _bindEvents() {
    const refreshRect = () => {
      const rect = this.canvas.getBoundingClientRect();
      if (rect.width >= 10 && rect.height >= 10) {
        this._rect = rect;
        this._syncCanvasSize(rect.width, rect.height);
      }
    };

    const queuePointer = (clientX) => {
      if (!this.points.length) return;
      this._pendingPointerX = clientX;
      this.scheduleDraw();
    };

    const clearHover = () => {
      this._pendingPointerX = null;
      if (this.hoverIdx !== -1) {
        this.hoverIdx = -1;
        if (this.tooltipEl) this.tooltipEl.classList.remove('visible');
        this.scheduleDraw();
      } else if (this.tooltipEl) {
        this.tooltipEl.classList.remove('visible');
      }
    };

    this.canvas.addEventListener('mouseenter', refreshRect, { passive: true });
    this.canvas.addEventListener(
      'mousemove',
      (e) => {
        if (!this._rect) refreshRect();
        queuePointer(e.clientX);
      },
      { passive: true }
    );
    this.canvas.addEventListener('mouseleave', clearHover, { passive: true });

    this.canvas.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches[0]) {
          refreshRect();
          queuePointer(e.touches[0].clientX);
        }
      },
      { passive: true }
    );
    this.canvas.addEventListener(
      'touchmove',
      (e) => {
        if (e.touches[0]) {
          if (!this._rect) refreshRect();
          queuePointer(e.touches[0].clientX);
        }
      },
      { passive: true }
    );
    this.canvas.addEventListener('touchend', clearHover, { passive: true });
    this.canvas.addEventListener('touchcancel', clearHover, { passive: true });
  }

  setData(points, meta = {}) {
    this.points = Array.isArray(points) ? points : [];
    this.meta = { ...this.meta, ...meta };
    this.hoverIdx = -1;
    this._pendingPointerX = null;
    if (this.tooltipEl) this.tooltipEl.classList.remove('visible');
    this.scheduleDraw();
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
    this.scheduleDraw();
  }

  scheduleDraw() {
    if (document.hidden) return;
    if (this._rafId) return;
    this._rafId = requestAnimationFrame(() => {
      this._rafId = 0;
      this._render();
    });
  }

  draw() {
    this.scheduleDraw();
  }

  _render() {
    if (document.hidden) return;

    if (this._width < 10 || this._height < 10) {
      const w = this.canvas.clientWidth;
      const h = this.canvas.clientHeight;
      if (w < 10 || h < 10) return;
      this._syncCanvasSize(w, h);
    }

    const width = this._width;
    const height = this._height;
    const dpr = this._dpr;
    const { padL, padR, padT, padB } = this._getPadding();
    const plotW = Math.max(1, width - padL - padR);
    const plotH = Math.max(1, height - padT - padB);

    // Apply coalesced pointer position using exact same padding as draw
    if (this._pendingPointerX !== null && this.points.length > 0) {
      const left = this._rect ? this._rect.left : 0;
      const ratio = Math.max(0, Math.min(1, (this._pendingPointerX - left - padL) / plotW));
      this.hoverIdx = Math.round(ratio * (this.points.length - 1));
      this._pendingPointerX = null;
    }

    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    if (this.points.length < 2) {
      ctx.fillStyle = this._theme.muted;
      ctx.font = '500 13px Inter, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Grafik verisi yükleniyor...', width / 2, height / 2);
      return;
    }

    const { up: upColor, down: downColor, muted: mutedColor, border: borderColor, bg: bgColor } =
      this._theme;

    const firstVal = this.points[0].v;
    const lastVal = this.points[this.points.length - 1].v;
    const isUp = lastVal >= firstVal;
    const lineColor = isUp ? upColor : downColor;

    let minVal = Infinity;
    let maxVal = -Infinity;
    for (let i = 0; i < this.points.length; i++) {
      const v = this.points[i].v;
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
    if (maxVal === minVal) {
      minVal *= 0.995;
      maxVal *= 1.005;
    }
    const padRange = (maxVal - minVal) * 0.12;
    minVal -= padRange;
    maxVal += padRange;

    const denomIdx = Math.max(1, this.points.length - 1);
    const valSpan = Math.max(1e-9, maxVal - minVal);
    const xOf = (idx) => padL + (idx / denomIdx) * plotW;
    const yOf = (val) => padT + (1 - (val - minVal) / valSpan) * plotH;

    // Horizontal gridlines & right-axis labels
    const gridSteps = 4;
    ctx.strokeStyle = borderColor;
    ctx.lineWidth = 1;
    ctx.fillStyle = mutedColor;
    ctx.font = '500 10px "JetBrains Mono", monospace';
    ctx.textAlign = 'left';

    for (let i = 0; i <= gridSteps; i++) {
      const y = padT + (i / gridSteps) * plotH;
      const val = maxVal - (i / gridSteps) * valSpan;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(width - padR, y);
      ctx.stroke();

      ctx.fillText(formatNumber(val, this.meta.decimals), width - padR + 5, y + 3);
    }

    // Bottom time labels (cached DateTimeFormat)
    ctx.textAlign = 'center';
    const labelCount = Math.min(4, this.points.length);
    const axisFmt =
      this.meta.range === '1G'
        ? fmtTimeHHMM
        : this.meta.range === '1Y' || this.meta.range === '5Y'
          ? fmtMonthYear
          : fmtDateShort;
    for (let i = 0; i < labelCount; i++) {
      const idx = Math.round((i / Math.max(1, labelCount - 1)) * denomIdx);
      const p = this.points[idx];
      const label = axisFmt.format(p.t);
      const x = Math.max(padL + 22, Math.min(width - padR - 22, xOf(idx)));
      ctx.fillText(label, x, height - 7);
    }

    // Area gradient fill
    const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
    grad.addColorStop(0, isUp ? 'rgba(22, 199, 132, 0.24)' : 'rgba(234, 57, 67, 0.24)');
    grad.addColorStop(1, 'rgba(0, 0, 0, 0)');

    ctx.beginPath();
    for (let idx = 0; idx < this.points.length; idx++) {
      const x = xOf(idx);
      const y = yOf(this.points[idx].v);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.lineTo(xOf(denomIdx), padT + plotH);
    ctx.lineTo(xOf(0), padT + plotH);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // Main price curve
    ctx.beginPath();
    for (let idx = 0; idx < this.points.length; idx++) {
      const x = xOf(idx);
      const y = yOf(this.points[idx].v);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.stroke();

    // Live right-edge beacon dot
    const lastX = xOf(denomIdx);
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
      ctx.strokeStyle = bgColor;
      ctx.stroke();

      if (this.tooltipEl && this._tooltipValEl && this._tooltipTsEl) {
        const tsFmt =
          this.meta.range === '1A' || this.meta.range === '1Y' || this.meta.range === '5Y'
            ? fmtDateLong
            : fmtDateTime;
        this._tooltipValEl.textContent = formatCurrency(
          hp.v,
          this.meta.currency,
          this.meta.decimals
        );
        this._tooltipTsEl.textContent = tsFmt.format(hp.t);
        this.tooltipEl.classList.add('visible');
      }
    }
  }
}

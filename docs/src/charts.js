// Легкий графік реального часу на canvas (без сторонніх бібліотек)
'use strict';

export class LiveChart {
  constructor(canvas, series, opts = {}) {
    this.c = canvas; this.ctx = canvas.getContext('2d');
    this.series = series.map(s => ({ ...s, pts: [] }));
    this.window = opts.window || 600;        // секунд на екрані
    this.unit = opts.unit || '';
    this.min = opts.min; this.max = opts.max;
    this.hover = null;
    const ro = new ResizeObserver(() => this.draw());
    ro.observe(canvas);
    canvas.addEventListener('mousemove', e => { const r = canvas.getBoundingClientRect(); this.hover = e.clientX - r.left; this.draw(); });
    canvas.addEventListener('mouseleave', () => { this.hover = null; this.draw(); });
  }

  push(ts, values) {
    this.series.forEach(s => {
      const v = values[s.key];
      if (typeof v === 'number' && isFinite(v)) s.pts.push([ts, v]);
      const cut = ts - this.window;
      while (s.pts.length && s.pts[0][0] < cut) s.pts.shift();
    });
    this.draw();
  }

  draw() {
    const c = this.c, ctx = this.ctx, dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth, h = c.clientHeight;
    if (!w || !h) return;
    if (c.width !== w * dpr || c.height !== h * dpr) { c.width = w * dpr; c.height = h * dpr; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const css = getComputedStyle(document.documentElement);
    const grid = css.getPropertyValue('--line').trim() || '#2a3140';
    const muted = css.getPropertyValue('--muted').trim() || '#8a94a6';
    const pad = { l: 44, r: 10, t: 10, b: 22 };
    const all = this.series.flatMap(s => s.pts);
    if (!all.length) {
      ctx.fillStyle = muted; ctx.font = '13px system-ui'; ctx.textAlign = 'center';
      ctx.fillText('Очікуємо дані…', w / 2, h / 2); return;
    }
    // вісь часу: від першої точки (але не більше вікна), щонайменше 60 с
    const tMax = Math.max(...all.map(p => p[0]));
    let tMin = Math.max(tMax - this.window, Math.min(...all.map(p => p[0])));
    if (tMax - tMin < 60) tMin = tMax - 60;
    let vMin = Math.min(...all.map(p => p[1])), vMax = Math.max(...all.map(p => p[1]));
    if (vMax - vMin < 1e-6) { vMax += 1; vMin -= 1; }
    const span = vMax - vMin; vMin -= span * 0.1; vMax += span * 0.1;
    if (this.min !== undefined) vMin = Math.max(vMin, this.min);   // межі - лише як обмеження
    if (this.max !== undefined) vMax = Math.min(vMax, this.max);
    if (vMax - vMin < 1e-6) vMax = vMin + 1;
    const X = t => pad.l + (t - tMin) / (tMax - tMin) * (w - pad.l - pad.r);
    const Y = v => pad.t + (1 - (v - vMin) / (vMax - vMin)) * (h - pad.t - pad.b);
    // сітка
    ctx.strokeStyle = grid; ctx.lineWidth = 1; ctx.fillStyle = muted; ctx.font = '11px system-ui'; ctx.textAlign = 'right';
    for (let i = 0; i <= 4; i++) {
      const v = vMin + (vMax - vMin) * i / 4, y = Y(v);
      ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
      ctx.fillText(v >= 100 ? Math.round(v) : v.toFixed(1), pad.l - 6, y + 4);
    }
    ctx.textAlign = 'center';
    for (let i = 0; i <= 4; i++) {
      const t = tMin + (tMax - tMin) * i / 4;
      ctx.fillText(new Date(t * 1000).toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit', second: '2-digit' }), X(t), h - 6);
    }
    // лінії
    this.series.forEach(s => {
      if (!s.pts.length) return;
      ctx.strokeStyle = s.color; ctx.lineWidth = 2; ctx.lineJoin = 'round';
      ctx.beginPath();
      s.pts.forEach(([t, v], i) => i ? ctx.lineTo(X(t), Y(v)) : ctx.moveTo(X(t), Y(v)));
      ctx.stroke();
      if (s.fill) {
        ctx.lineTo(X(s.pts[s.pts.length - 1][0]), h - pad.b); ctx.lineTo(X(s.pts[0][0]), h - pad.b); ctx.closePath();
        ctx.globalAlpha = 0.12; ctx.fillStyle = s.color; ctx.fill(); ctx.globalAlpha = 1;
      }
    });
    // підказка під курсором
    if (this.hover !== null && this.hover > pad.l) {
      const t = tMin + (this.hover - pad.l) / (w - pad.l - pad.r) * (tMax - tMin);
      ctx.strokeStyle = muted; ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(this.hover, pad.t); ctx.lineTo(this.hover, h - pad.b); ctx.stroke(); ctx.setLineDash([]);
      const lines = this.series.map(s => {
        let best = null; for (const p of s.pts) if (!best || Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p;
        return best ? `${s.label}: ${best[1]}${s.unit ?? this.unit}` : null;
      }).filter(Boolean);
      ctx.font = '12px system-ui'; ctx.textAlign = 'left';
      const bw = Math.max(...lines.map(l => ctx.measureText(l).width)) + 16, bh = lines.length * 17 + 8;
      const bx = Math.min(this.hover + 8, w - bw - 4);
      ctx.fillStyle = css.getPropertyValue('--card').trim() || '#151a23'; ctx.strokeStyle = grid;
      ctx.fillRect(bx, pad.t, bw, bh); ctx.strokeRect(bx, pad.t, bw, bh);
      lines.forEach((l, i) => { ctx.fillStyle = this.series[i].color; ctx.fillText(l, bx + 8, pad.t + 18 + i * 17); });
    }
  }
}

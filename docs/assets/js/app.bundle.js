// Згенеровано build.py з папки src/. Редагуйте файли в src/.
(() => {
'use strict';
// ===== config.js =====
// Налаштування сайту. Тут можна змінити контакти й параметри підключення.
const CONFIG = {
  // Контакти на головній сторінці (заміни на свої)
  contacts: {
    telegram: '@your_telegram',
    phone: '+380 XX XXX XX XX',
    email: 'hello@example.com'
  },
  // Підключення до вузла (має збігатися з прошивкою ESP32)
  houseId: '9yub7aayg3lv',
  brokerUrl: 'wss://broker.hivemq.com:8884/mqtt',
  // Через скільки хвилин бездіяльності панель блокується
  autoLockMinutes: 15
};

// ===== secure.js =====
// Криптографія сайту: ті самі алгоритми, що й у вузлі ESP32.
//  PBKDF2-SHA256 (20 000 ітерацій) -> ключ AES-256-GCM.
//  Сирі байти ключа живуть лише мить: з них рахується відбиток,
//  потім ключ імпортується як «non-extractable» - навіть скрипт сторінки
//  більше не може його прочитати.


const SH_KDF_ITER = 20000;
const enc = new TextEncoder();
const dec = new TextDecoder();

function b64encode(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}
function b64decode(str) {
  const s = atob(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function deriveHouseKey(passphrase, houseId) {
  const base = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('smarthome-v4:' + houseId), iterations: SH_KDF_ITER },
    base, 256));
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bits));
  const fingerprint = Array.from(h.slice(0, 4), b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  const key = await crypto.subtle.importKey('raw', bits, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  bits.fill(0);                       // затираємо сирі байти
  return { key, fingerprint };
}

// Шифрує об'єкт; AAD = назва топіка (як у прошивці)
async function seal(key, topic, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(topic), tagLength: 128 },
    key, enc.encode(JSON.stringify(obj))));
  return JSON.stringify({ v: 1, iv: b64encode(iv), ct: b64encode(ct) });
}

// Повертає об'єкт або null, якщо пакет підроблений чи зашифрований іншим ключем
async function unseal(key, topic, text) {
  try {
    if (typeof text !== 'string' || text.length > 16384) return null;
    const env = JSON.parse(text);
    if (!env || typeof env.iv !== 'string' || typeof env.ct !== 'string') return null;
    const iv = b64decode(env.iv);
    if (iv.length !== 12) return null;
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: enc.encode(topic), tagLength: 128 },
      key, b64decode(env.ct));
    return JSON.parse(dec.decode(pt));
  } catch (e) {
    return null;
  }
}

// Команда з часом і одноразовим номером - захист від повтору
function makeCommand(c, v) {
  const n = (crypto.getRandomValues(new Uint32Array(1))[0] & 0x7fffffff) || 1;   // 31 біт - сумісно з будь-яким парсером
  return { c, v, ts: Math.floor(Date.now() / 1000), n };
}

// ===== mqtt.js =====
// Мінімальний клієнт MQTT 3.1.1 поверх WebSocket (без сторонніх бібліотек).
// Підтримує: CONNECT, SUBSCRIBE, PUBLISH (QoS 0, retain), PINGREQ, автопідключення.


const te = new TextEncoder();
const td = new TextDecoder();

function encodeLength(n) {
  const out = [];
  do {
    let b = n % 128; n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return out;
}
function str(s) {
  const b = te.encode(s);
  return [b.length >> 8, b.length & 0xff, ...b];
}
function packet(type, body) {
  return new Uint8Array([type, ...encodeLength(body.length), ...body]);
}

class MqttClient {
  constructor(url, opts = {}) {
    this.url = url;
    this.keepalive = opts.keepalive || 30;
    this.clientId = opts.clientId || ('sh4-web-' + crypto.getRandomValues(new Uint32Array(1))[0].toString(36));
    this.subs = new Set();
    this.onMessage = () => {};
    this.onState = () => {};
    this.buf = new Uint8Array(0);
    this.pid = 1;
    this.retry = 1000;
    this.closed = false;
    this.connected = false;
  }

  start() { this.closed = false; this._open(); }

  stop() {
    this.closed = true;
    clearInterval(this.pingTimer); clearTimeout(this.retryTimer);
    if (this.ws) { try { this.ws.send(new Uint8Array([0xe0, 0])); } catch (e) {} this.ws.close(); }
    this._set(false, 'stopped');
  }

  subscribe(topic) {
    this.subs.add(topic);
    if (this.connected) this._sendSub(topic);
  }

  publish(topic, payload, retain = false) {
    if (!this.connected) return false;
    const body = [...str(topic), ...te.encode(payload)];
    this.ws.send(packet(0x30 | (retain ? 1 : 0), body));
    return true;
  }

  _set(ok, why) { this.connected = ok; this.onState(ok, why); }

  _open() {
    this._set(false, 'connecting');
    let ws;
    try { ws = new WebSocket(this.url, 'mqtt'); } catch (e) { return this._reconnect(); }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      const body = [...str('MQTT'), 4, 0x02, this.keepalive >> 8, this.keepalive & 0xff, ...str(this.clientId)];
      ws.send(packet(0x10, body));
    };
    ws.onmessage = ev => this._feed(new Uint8Array(ev.data));
    ws.onclose = () => { clearInterval(this.pingTimer); this._set(false, 'closed'); this._reconnect(); };
    ws.onerror = () => {};
  }

  _reconnect() {
    if (this.closed) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this._open(), this.retry);
    this.retry = Math.min(this.retry * 2, 15000);
  }

  _sendSub(topic) {
    const id = this.pid++ & 0xffff || 1;
    this.ws.send(packet(0x82, [id >> 8, id & 0xff, ...str(topic), 0]));
  }

  _feed(chunk) {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf); merged.set(chunk, this.buf.length);
    this.buf = merged;
    for (;;) {
      if (this.buf.length < 2) return;
      let mult = 1, len = 0, i = 1, b;
      do {
        if (i >= this.buf.length) return;
        b = this.buf[i++]; len += (b & 0x7f) * mult; mult *= 128;
        if (i > 5) { this.ws.close(); return; }       // некоректний пакет
      } while (b & 0x80);
      if (this.buf.length < i + len) return;
      const type = this.buf[0], body = this.buf.slice(i, i + len);
      this.buf = this.buf.slice(i + len);
      this._handle(type, body);
    }
  }

  _handle(type, body) {
    const kind = type >> 4;
    if (kind === 2) {                                  // CONNACK
      if (body[1] !== 0) { this.ws.close(); return; }
      this.retry = 1000;
      this._set(true, 'online');
      this.subs.forEach(t => this._sendSub(t));
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        try { this.ws.send(new Uint8Array([0xc0, 0])); } catch (e) {}
      }, this.keepalive * 800);
    } else if (kind === 3) {                           // PUBLISH
      const qos = (type >> 1) & 3;
      const tl = (body[0] << 8) | body[1];
      const topic = td.decode(body.slice(2, 2 + tl));
      const start = 2 + tl + (qos > 0 ? 2 : 0);
      this.onMessage(topic, td.decode(body.slice(start)), (type & 1) === 1);
    }
    // SUBACK (9), PINGRESP (13) - нічого не потрібно
  }
}

// ===== sim.js =====
// Демо-симулятор вузла: генерує телеметрію та події в тому ж форматі,
// що й справжній ESP32, і виконує ті самі команди. Логіка спрощено повторює прошивку.


const rnd = (a, b) => a + Math.random() * (b - a);

function heatIndexC(t, h) {
  // модель Ротфуса, як у бібліотеці DHT
  const f = t * 1.8 + 32;
  let hi = 0.5 * (f + 61 + (f - 68) * 1.2 + h * 0.094);
  if (hi > 79) {
    hi = -42.379 + 2.04901523 * f + 10.14333127 * h - 0.22475541 * f * h - 0.00683783 * f * f
      - 0.05481717 * h * h + 0.00122874 * f * f * h + 0.00085282 * f * h * h - 0.00000199 * f * f * h * h;
  }
  return (hi - 32) / 1.8;
}

class DemoNode {
  constructor(onTele, onEvent) {
    this.onTele = onTele; this.onEvent = onEvent;
    this.start = Date.now();
    this.s = {
      t: 23.8, h: 46, hi: 23.5, gas: 420, air: 'NORM', fan: false, damper: 0, mode: 'AUTO', set: 25,
      occ: true, ovr: false, sec: 'OFF', door: false, pir: false, yard: false, night: false, light: false,
      cam: 0, guard: false, tds: 140, filt: false, leak: false, valve: 'OPEN', mains: true, bat: 96,
      shed: false, muted: false, rssi: -58, fp: 'DEMO'
    };
    this.manualFan = false; this.heat = false; this.fanUntil = 0; this.camUntil = 0; this.yardUntil = 0;
    this.alarmAt = 0; this.events = [];
    this.scenario = 0; this.phaseAt = Date.now();
    this._seedHistory();
  }

  _seedHistory() {
    // історія минулої ночі, щоб ШІ-аналітику було що розповісти
    const d = new Date(); d.setHours(0, 0, 0, 0);
    const mid = Math.floor(d.getTime() / 1000);            // сьогоднішня північ
    const at = (h, m) => mid + Math.round(h * 3600 + m * 60);
    const seed = [
      [at(-1, -38), 'SECURITY', 'ARMED (site)'], [at(-1, -20), 'LIGHT', 'night'],
      [at(1, 42), 'YARD', 'motion at night, light ON 20 s'], [at(1, 42), 'CAMERA', 'CAM2: yard, motion'],
      [at(3, 15), 'POWER', 'mains lost, running on UPS'], [at(3, 52), 'POWER', 'mains restored'],
      [at(6, 31), 'LIGHT', 'day'], [at(7, 48), 'SECURITY', 'DISARMED (button)'],
      [at(8, 5), 'AIR', 'NORM -> VENT, 430 ppm'], [at(8, 21), 'AIR', 'VENT -> NORM, 410 ppm']
    ].filter(([ts]) => ts < Date.now() / 1000);
    this.events = seed.map(([ts, type, msg]) => ({ ts, up: 0, type, msg }));
  }

  history() { return this.events.slice(-40); }

  log(type, msg) {
    const e = { ts: Math.floor(Date.now() / 1000), up: Math.floor((Date.now() - this.start) / 1000), type, msg };
    this.events.push(e); if (this.events.length > 200) this.events.shift();
    this.onEvent(e);
  }

  command(cmd) {
    const s = this.s;
    switch (cmd.c) {
      case 'mode': s.mode = cmd.v === 'AUTO' ? 'AUTO' : 'MANUAL'; this.manualFan = s.fan; this.log('MODE', `${s.mode} (site)`); break;
      case 'fan':
        if (s.mode === 'AUTO') return this.log('REJECT', 'fan: switch to MANUAL first');
        this.manualFan = !!cmd.v; this.log('FAN', this.manualFan ? 'manual ON (site)' : 'manual OFF (site)'); break;
      case 'set': s.set = Math.min(30, Math.max(18, Math.round(cmd.v * 2) / 2)); this.log('SETPOINT', `setpoint ${s.set.toFixed(1)} C (site)`); break;
      case 'arm': s.sec = cmd.v ? 'ARMED' : 'OFF'; s.guard = false; this.log('SECURITY', `${cmd.v ? 'ARMED' : 'DISARMED'} (site)`); break;
      case 'silence': this.mutedUntil = Date.now() + 60000; this.log('SIREN', 'silenced 60 s (site)'); break;
      case 'valve':
        if (s.leak) return this.log('REJECT', 'valve: leak still present');
        s.valve = cmd.v === 'close' ? 'CLOSED' : 'OPEN'; this.log('WATER', `valve ${s.valve} (site)`); break;
      default: break;
    }
    this.tick();
  }

  // Сценарій демо: кожні ~25 с щось відбувається, щоб було що показати
  _script(now) {
    const s = this.s, dt = now - this.phaseAt;
    const step = this.scenario % 8;
    if (dt < 25000) return;
    this.phaseAt = now; this.scenario++;
    if (step === 0) { s.night = true; this.log('LIGHT', 'night'); }
    if (step === 1) { s.yard = true; setTimeout(() => { s.yard = false; }, 4000);
      this.yardUntil = now + 20000; this.log('YARD', 'motion at night, light ON 20 s');
      if (s.sec !== 'OFF') this._cam(2, 'yard, motion'); }
    if (step === 2) { this.cooking = true; this.log('AIR', 'cooking: humidity rising'); }
    if (step === 3) { this.cooking = false; this.gasSpike = true; }
    if (step === 4) { this.gasSpike = false; s.tds = 330; }
    if (step === 5) { s.mains = false; this.log('POWER', 'mains lost, running on UPS'); }
    if (step === 6) { s.mains = true; this.log('POWER', 'mains restored'); s.tds = 150; }
    if (step === 7) { s.night = false; this.log('LIGHT', 'day'); }
  }

  _cam(id, why) { this.s.cam = id; this.camUntil = Date.now() + 10000; this.log('CAMERA', `CAM${id}: ${why}`); }

  tick() {
    const s = this.s, now = Date.now();
    this._script(now);
    // клімат
    const targetH = this.cooking ? 78 : 46;
    s.h = Math.round(s.h + (targetH - s.h) * 0.15 + rnd(-0.6, 0.6));
    s.t = Math.round((s.t + ((this.cooking ? 26.4 : 23.8) - s.t) * 0.08 + rnd(-0.08, 0.08)) * 10) / 10;
    s.hi = Math.round(heatIndexC(s.t, s.h) * 10) / 10;
    const gasTarget = this.gasSpike ? 1700 : 420;
    s.gas = Math.max(1, Math.round(s.gas + (gasTarget - s.gas) * 0.25 + rnd(-15, 15)));
    const prev = s.air;
    if (s.gas >= 3000) s.air = 'DANGER';
    else if (s.gas >= 1000 || (prev === 'WARN' && s.gas >= 800)) s.air = 'WARN';
    else if (s.h > 70 || (prev === 'VENT' && s.h > 65)) s.air = 'VENT';
    else s.air = 'NORM';
    if (s.air !== prev) this.log(s.air === 'DANGER' ? 'GAS_ALARM' : 'AIR', `${prev} -> ${s.air}, ${s.gas} ppm`);
    if (s.hi > s.set + 0.5) this.heat = true; else if (s.hi < s.set - 0.5) this.heat = false;
    s.ovr = s.air === 'DANGER' || s.air === 'FAULT';
    let demand;
    if (s.ovr) { demand = true; s.damper = 90; }
    else if (s.mode === 'AUTO') { const comfort = this.heat && s.occ && !s.shed; demand = s.air !== 'NORM' || comfort; s.damper = demand ? 45 : 0; }
    else { demand = this.manualFan; s.damper = demand ? 45 : 0; }
    if (demand) this.fanUntil = now + 15000;
    s.fan = (s.mode === 'AUTO' || s.ovr) ? this.fanUntil > now : this.manualFan;
    // вода
    const fb = s.filt;
    if (!s.filt && s.tds > 300) s.filt = true; else if (s.filt && s.tds < 250) s.filt = false;
    if (s.filt && !fb) this.log('FILTER', 'TDS high, replace cartridge');
    s.tds = Math.max(0, Math.round(s.tds + rnd(-3, 3)));
    // енергія
    this.batF = Math.min(100, Math.max(5, (this.batF ?? s.bat) + (s.mains ? 0.4 : -0.8)));
    s.bat = Math.round(this.batF);
    s.shed = !s.mains && s.bat < 30;
    // безпека / територія
    s.light = s.night && !s.shed && this.yardUntil > now;
    if (this.camUntil <= now) s.cam = 0;
    s.muted = (this.mutedUntil || 0) > now;
    s.ts = Math.floor(now / 1000); s.up = Math.floor((now - this.start) / 1000);
    s.rssi = Math.round(-58 + rnd(-3, 3));
    this.onTele({ ...s });
  }
}

// ===== charts.js =====
// Легкий графік реального часу на canvas (без сторонніх бібліотек)


class LiveChart {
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

// ===== ai.js =====
// ШІ-аналітик дому (демо-версія, працює локально в браузері).
// Аналізує журнал подій і телеметрію, відповідає на питання власника.
// У продукті цю роль виконує мовна модель (LLM) на домашньому сервері власника;
// тут - прозорий аналітик на правилах, щоб дані не залишали браузер.


const TR = [
  [/^ARMED \((.+)\)$/, m => `охорону поставлено (${src(m[1])})`],
  [/^DISARMED \((.+)\)$/, m => `охорону знято (${src(m[1])})`],
  [/^AUTO \((.+)\)$/, m => `автоматичний режим клімату (${src(m[1])})`],
  [/^MANUAL \((.+)\)$/, m => `ручний режим клімату (${src(m[1])})`],
  [/^night$/, () => 'настала ніч'], [/^day$/, () => 'настав день'],
  [/^motion at night, light ON 20 s$/, () => 'рух у дворі вночі, увімкнено світло на 20 с'],
  [/^CAM(\d): (.+)$/, m => `камера ${m[1]} почала запис: ${cam(m[2])}`],
  [/^door opened while armed$/, () => 'двері відчинено під час охорони'],
  [/^motion in house while armed$/, () => 'рух у будинку під час охорони'],
  [/^door opened$/, () => 'відчинено вхідні двері'],
  [/^security company notified$/, () => 'сповіщено пульт охоронної компанії'],
  [/^mains lost, running on UPS$/, () => 'зникла мережа 220 В, працюємо від ДБЖ'],
  [/^mains restored$/, () => 'мережу 220 В відновлено'],
  [/^UPS battery low$/, () => 'низький заряд акумулятора ДБЖ'],
  [/^load shedding ON$/, () => 'режим економії: другорядні навантаження вимкнено'],
  [/^load shedding OFF$/, () => 'режим економії вимкнено'],
  [/^water detected, main valve CLOSED$/, () => 'протікання! головний клапан перекрито'],
  [/^leak sensor dry, valve stays closed until confirmed$/, () => 'датчик протікання сухий, клапан чекає підтвердження'],
  [/^TDS high, replace cartridge$/, () => 'погіршилась якість води, час міняти картридж фільтра'],
  [/^valve (OPEN|CLOSED) \(site\)$/, m => m[1] === 'OPEN' ? 'клапан води відкрито з сайту' : 'клапан води закрито з сайту'],
  [/^setpoint ([\d.]+) C \(site\)$/, m => `уставку комфорту змінено на ${m[1]} °C`],
  [/^manual ON \(site\)$/, () => 'вентилятор увімкнено вручну'], [/^manual OFF \(site\)$/, () => 'вентилятор вимкнено вручну'],
  [/^silenced 60 s \(site\)$/, () => 'сирену приглушено на 60 с'],
  [/^connected to broker$/, () => 'вузол підключився до мережі'],
  [/^(\w+) -> (\w+), (\d+) ppm$/, m => `повітря: ${air(m[1])} → ${air(m[2])} (газ ${m[3]} ppm)`],
  [/^cooking: humidity rising$/, () => 'готування їжі: зростає вологість'],
  [/^command too old(\/new)?$/, () => 'відхилено застарілу команду'],
  [/^replayed command$/, () => 'відхилено повторену (підозрілу) команду'],
  [/^rate limit$/, () => 'забагато команд, захист від перевантаження'],
  [/^fan: switch to MANUAL first$/, () => 'вентилятор: спершу перейдіть у ручний режим'],
  [/^valve: leak still present$/, () => 'клапан не відкрито: протікання ще є'],
  [/^pong$/, () => 'вузол на зв’язку']
];
function src(s) { return s === 'site' ? 'з сайту' : s === 'button' ? 'кнопкою' : s; }
function cam(s) { return s.replace('entrance, door opened', 'вхід, відчинено двері').replace('hall, motion', 'хол, рух').replace('yard, motion', 'двір, рух'); }
function air(s) { return { NORM: 'норма', VENT: 'провітрювання', WARN: 'увага', DANGER: 'небезпека', FAULT: 'збій датчика' }[s] || s; }

const CATEGORY = {
  INTRUSION: 'security', SECURITY: 'security', DOOR: 'security', GUARD: 'security', SIREN: 'security',
  CAMERA: 'camera', YARD: 'yard', LIGHT: 'yard',
  AIR: 'air', GAS_ALARM: 'air', MODE: 'air', FAN: 'air', SETPOINT: 'air',
  LEAK: 'water', WATER: 'water', FILTER: 'water', POWER: 'power',
  NET: 'system', PING: 'system', REJECT: 'system'
};
const CRITICAL = new Set(['INTRUSION', 'GAS_ALARM', 'LEAK', 'GUARD']);

function humanize(e) {
  for (const [re, fn] of TR) { const m = e.msg.match(re); if (m) return fn(m); }
  return e.msg;
}

const fmtTime = ts => ts ? new Date(ts * 1000).toLocaleString('uk-UA', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : 'час невідомий';
const isNight = ts => { if (!ts) return false; const h = new Date(ts * 1000).getHours(); return h >= 22 || h < 6; };

class HomeAnalyst {
  constructor() { this.events = []; this.stats = {}; this.tele = null; }

  addEvent(e) {
    const key = `${e.ts}|${e.type}|${e.msg}`;
    if (this.events.some(x => `${x.ts}|${x.type}|${x.msg}` === key)) return;
    this.events.push(e); this.events.sort((a, b) => a.ts - b.ts);
    if (this.events.length > 500) this.events.shift();
  }

  addTele(t) {
    this.tele = t;
    for (const k of ['t', 'h', 'hi', 'gas', 'tds', 'bat']) {
      const v = t[k]; if (typeof v !== 'number') continue;
      const s = this.stats[k] || (this.stats[k] = { min: v, max: v, sum: 0, n: 0 });
      s.min = Math.min(s.min, v); s.max = Math.max(s.max, v); s.sum += v; s.n++;
    }
  }

  ask(q) {
    const t = q.toLowerCase();
    const has = (...w) => w.some(x => t.includes(x));
    if (has('ніч', 'вночі', 'нічн')) return this.night();
    if (has('камер', 'відео', 'запис')) return this.cameras();
    if (has('вод', 'протік', 'фільтр', 'клапан')) return this.byCat('water', 'Вода');
    if (has('газ', 'повітр', 'клімат', 'температур', 'волог')) return this.airReport();
    if (has('енерг', 'світло', 'дбж', 'акум', 'мереж')) return this.byCat('power', 'Енергія і ДБЖ');
    if (has('охорон', 'безпек', 'двер', 'проник')) return this.byCat('security', 'Безпека');
    if (has('порад', 'рекоменд', 'що робити')) return this.advice();
    if (has('звіт', 'підсум', 'що сталось', 'що сталося', 'що відбу', 'статус', 'стан')) return this.report();
    return ['Я аналізую журнал подій і показники вашого дому. Спробуйте запитати:',
      '• «Коротко: що сталося вдома?»', '• «Що було вночі?»', '• «Покажи події камер»',
      '• «Як справи з водою?»', '• «Що з повітрям?»', '• «Що порадиш?»'];
  }

  report() {
    const ev = this.events, out = [];
    if (!ev.length) return ['Подій поки немає. Щойно вузол передасть журнал, я його проаналізую.'];
    const from = ev[0].ts, crit = ev.filter(e => CRITICAL.has(e.type));
    out.push(`Звіт за період з ${fmtTime(from)} (подій: ${ev.length}).`);
    const by = {}; ev.forEach(e => { const c = CATEGORY[e.type] || 'system'; by[c] = (by[c] || 0) + 1; });
    const names = { security: 'безпека', camera: 'камери', yard: 'двір', air: 'повітря', water: 'вода', power: 'енергія', system: 'система' };
    out.push('За категоріями: ' + Object.entries(by).map(([k, v]) => `${names[k]} – ${v}`).join(', ') + '.');
    if (crit.length) {
      out.push(`Критичних подій: ${crit.length}.`);
      crit.slice(-5).forEach(e => out.push(`• ${fmtTime(e.ts)} – ${humanize(e)}`));
    } else out.push('Критичних подій не було: газ, протікання і проникнення не фіксувались.');
    const cams = ev.filter(e => e.type === 'CAMERA').length;
    if (cams) out.push(`Камери запускали запис ${cams} раз(и). Деталі – запитайте «покажи події камер».`);
    out.push(...this.now());
    return out;
  }

  now() {
    const s = this.tele; if (!s) return [];
    const out = ['Зараз:'];
    out.push(`• повітря – ${air(s.air)}, ${s.t ?? '—'} °C, вологість ${s.h ?? '—'} %, відчувається як ${s.hi} °C`);
    out.push(`• охорона – ${{ OFF: 'знята', ARMED: 'поставлена', ALARM: 'ТРИВОГА' }[s.sec]}, двері ${s.door ? 'відчинені' : 'зачинені'}`);
    out.push(`• вода – ${s.leak ? 'ПРОТІКАННЯ' : 'сухо'}, клапан ${s.valve === 'OPEN' ? 'відкритий' : 'закритий'}, TDS ${s.tds} ppm${s.filt ? ' (фільтр на заміну)' : ''}`);
    out.push(`• живлення – ${s.mains ? 'мережа 220 В' : 'ДБЖ'}, акумулятор ${s.bat} %`);
    return out;
  }

  night() {
    const ev = this.events.filter(e => isNight(e.ts));
    if (!ev.length) return ['Нічних подій (22:00–06:00) у журналі немає. Ніч минула спокійно.'];
    return [`Вночі зафіксовано подій: ${ev.length}.`, ...ev.slice(-12).map(e => `• ${fmtTime(e.ts)} – ${humanize(e)}`),
      ev.some(e => CRITICAL.has(e.type)) ? 'Є критичні події – перегляньте записи камер.' : 'Критичних подій уночі не було.'];
  }

  cameras() {
    const ev = this.events.filter(e => e.type === 'CAMERA' || e.type === 'INTRUSION');
    if (!ev.length) return ['Камери не запускали запис. Рух під охороною не фіксувався.'];
    const out = [`Записів камер: ${ev.filter(e => e.type === 'CAMERA').length}.`];
    ev.slice(-10).forEach(e => out.push(`• ${fmtTime(e.ts)} – ${humanize(e)}`));
    out.push('У повній системі тут також буде результат відеоаналітики: людина, тварина чи авто на кадрі.');
    return out;
  }

  byCat(cat, title) {
    const ev = this.events.filter(e => (CATEGORY[e.type] || 'system') === cat);
    const out = [`${title}: подій – ${ev.length}.`];
    ev.slice(-8).forEach(e => out.push(`• ${fmtTime(e.ts)} – ${humanize(e)}`));
    const s = this.tele;
    if (s && cat === 'water') out.push(`Зараз: ${s.leak ? 'протікання' : 'сухо'}, клапан ${s.valve === 'OPEN' ? 'відкритий' : 'закритий'}, якість води TDS ${s.tds} ppm.`);
    if (s && cat === 'power') out.push(`Зараз: ${s.mains ? 'живлення від мережі' : 'живлення від ДБЖ'}, заряд ${s.bat} %${s.shed ? ', діє режим економії' : ''}.`);
    if (s && cat === 'security') out.push(`Зараз охорона ${{ OFF: 'знята', ARMED: 'поставлена', ALARM: 'у стані ТРИВОГИ' }[s.sec]}.`);
    return out;
  }

  airReport() {
    const st = this.stats, s = this.tele, out = [];
    if (s) out.push(`Зараз: ${air(s.air)}, газ ${s.gas} ppm, ${s.t ?? '—'} °C, вологість ${s.h ?? '—'} %, Heat Index ${s.hi} °C.`);
    const f = (k, u) => st[k] ? `${k === 't' ? 'температура' : k === 'h' ? 'вологість' : k === 'gas' ? 'газ' : 'Heat Index'}: мін ${st[k].min}${u}, макс ${st[k].max}${u}, середнє ${(st[k].sum / st[k].n).toFixed(1)}${u}` : null;
    const lines = [f('t', ' °C'), f('h', ' %'), f('hi', ' °C'), f('gas', ' ppm')].filter(Boolean);
    if (lines.length) { out.push('За час спостереження:'); lines.forEach(l => out.push('• ' + l)); }
    this.events.filter(e => e.type === 'AIR' || e.type === 'GAS_ALARM').slice(-5).forEach(e => out.push(`• ${fmtTime(e.ts)} – ${humanize(e)}`));
    return out.length ? out : ['Даних про повітря ще немає.'];
  }

  advice() {
    const s = this.tele, out = ['Рекомендації:'];
    if (!s) return ['Поки немає даних для порад.'];
    if (s.filt) out.push('• Замініть картридж фільтра води: TDS вище 300 ppm.');
    if (s.leak || s.valve === 'CLOSED') out.push('• Перевірте місце протікання, перш ніж відкривати клапан.');
    if (!s.mains) out.push(`• Живлення від ДБЖ (${s.bat} %): не вмикайте потужні прилади.`);
    if (s.air === 'WARN' || s.air === 'DANGER') out.push('• Перевірте газову плиту й котел, провітріть приміщення.');
    if (s.h > 65) out.push('• Висока вологість: залиште витяжку працювати довше.');
    if (s.sec === 'OFF' && s.night) out.push('• Зараз ніч, а охорона знята. Поставте дім на охорону.');
    if (this.events.some(e => e.type === 'REJECT' && /replayed|old/.test(e.msg))) out.push('• Були відхилені підозрілі команди. Змініть пароль доступу.');
    if (out.length === 1) out.push('• Усе гаразд, дій не потрібно.');
    return out;
  }
}

// ===== app.js =====
// Панель керування: вхід за паролем, живі дані з вузла (або демо), команди, ШІ







// Захист від clickjacking: всередині чужої сторінки (iframe) живе керування вимкнено
const FRAMED = (() => { try { return window.top !== window.self; } catch (e) { return true; } })();

const $ = id => document.getElementById(id);
const S = { key: null, fp: '—', live: false, client: null, demo: null, tele: null, lastTele: 0, badPackets: 0,
            nodeOnline: null, filter: 'all', events: [], cooldown: 0 };
const analyst = new HomeAnalyst();
let charts = null;

// ---------------- ВХІД ----------------
$('houseId').value = CONFIG.houseId;
if (FRAMED) {
  $('loginBtn').disabled = true; $('pass').disabled = true;
  $('loginErr').textContent = 'Сторінку відкрито всередині іншого сайту. З міркувань безпеки живе керування тут вимкнене – відкрийте панель напряму. Демо-режим доступний.';
}
$('loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  if (FRAMED) return;
  const pass = $('pass').value, house = $('houseId').value.trim();
  $('loginErr').textContent = '';
  if (pass.length < 8) { $('loginErr').textContent = 'Пароль має містити щонайменше 8 символів.'; return; }
  if (!/^[a-z0-9]{6,32}$/.test(house)) { $('loginErr').textContent = 'Некоректний ідентифікатор дому.'; return; }
  $('loginBtn').disabled = true; $('loginBtn').textContent = 'Генерую ключ…';
  try {
    const { key, fingerprint } = await deriveHouseKey(pass, house);
    $('pass').value = '';                                   // пароль більше не потрібен
    S.key = key; S.fp = fingerprint; S.house = house; S.live = true;
    openDashboard();
    startLive();
  } catch (err) {
    $('loginErr').textContent = 'Браузер не підтримує WebCrypto. Відкрийте сайт через https.';
  } finally { $('loginBtn').disabled = false; $('loginBtn').textContent = 'Увійти до живої системи'; }
});
$('demoBtn').addEventListener('click', () => { S.live = false; S.fp = 'DEMO'; openDashboard(); startDemo(); });

function openDashboard() {
  $('loginView').classList.add('hidden');
  $('dashView').classList.remove('hidden');
  $('lockBtn').classList.remove('hidden');
  $('modeBadge').textContent = S.live ? 'LIVE · шифровано' : 'ДЕМО';
  $('modeBadge').className = 'badge ' + (S.live ? 'ok' : 'warn');
  $('fpBadge').textContent = 'ключ: ' + S.fp;
  charts = {
    climate: new LiveChart($('chClimate'), [
      { key: 't', label: 'Температура', color: '#2ee6a6', unit: ' °C' },
      { key: 'hi', label: 'Відчувається', color: '#4ea8ff', unit: ' °C' },
      { key: 'set', label: 'Уставка', color: '#a78bfa', unit: ' °C' }], { window: 900 }),
    hum: new LiveChart($('chHum'), [{ key: 'h', label: 'Вологість', color: '#4ea8ff', unit: ' %', fill: true }], { window: 900, min: 0, max: 100 }),
    gas: new LiveChart($('chGas'), [{ key: 'gas', label: 'Газ', color: '#ffc24b', unit: ' ppm', fill: true }], { window: 900, min: 0 }),
    water: new LiveChart($('chWater'), [
      { key: 'tds', label: 'TDS', color: '#4ea8ff', unit: ' ppm' },
      { key: 'bat', label: 'Заряд ДБЖ', color: '#ff9f43', unit: ' %' }], { window: 900, min: 0 })
  };
  aiSay('Привіт! Я стежу за подіями й показниками дому. Запитайте, наприклад: «що сталося вночі?»');
  armAutoLock();
  setInterval(refreshAges, 1000);
  setInterval(drawCams, 120);
}

// ---------------- ЖИВИЙ РЕЖИМ ----------------
const T = leaf => `sh4/${S.house}/${leaf}`;

function startLive() {
  const c = new MqttClient(CONFIG.brokerUrl, { keepalive: 30 });
  S.client = c;
  c.onState = (ok) => {
    setBadge($('netBadge'), ok ? 'ok' : 'warn', ok ? 'брокер: на зв’язку' : 'брокер: підключення…');
    if (ok) setTimeout(() => sendCmd('hist', null, true), 800);
  };
  c.onMessage = async (topic, payload) => {
    if (topic === T('status')) { S.nodeOnline = payload === 'online'; updateNodeBadge(); return; }
    const leaf = topic.split('/').pop();
    if (!['tele', 'evt', 'hist'].includes(leaf)) return;
    const msg = await unseal(S.key, topic, payload);
    if (!msg) {                                             // чужий ключ або підробка
      S.badPackets++;
      if (S.badPackets >= 2 && !S.tele) wrongKey();
      return;
    }
    S.badPackets = 0;
    if (leaf === 'tele') onTele(msg);
    else if (leaf === 'evt') onEvent(msg);
    else if (leaf === 'hist' && Array.isArray(msg.events)) msg.events.forEach(e => onEvent(e, true));
  };
  ['status', 'tele', 'evt', 'hist'].forEach(l => c.subscribe(T(l)));
  c.start();
  setTimeout(() => { if (!S.tele) showAlert('warn', 'Даних від вузла поки немає. Запустіть симуляцію у Wokwi і введіть пароль у Serial Monitor.', null, 'nodata'); }, 15000);
}

function wrongKey() {
  S.client.stop();
  showAlert('bad', 'Пароль не підходить: дані вузла не розшифровуються. Панель заблоковано.', null, 'wrongkey');
  setTimeout(() => location.reload(), 4000);
}

async function sendCmd(c, v, silent) {
  if (!S.live) { S.demo.command({ c, v }); return; }
  if (!S.client || !S.client.connected) { if (!silent) toast('Немає зв’язку з брокером'); return; }
  const now = Date.now();
  if (!silent && now - S.cooldown < 400) return;            // захист від подвійних натискань
  S.cooldown = now;
  S.client.publish(T('cmd'), await seal(S.key, T('cmd'), makeCommand(c, v)));
}

// ---------------- ДЕМО ----------------
function startDemo() {
  setBadge($('netBadge'), 'info', 'брокер: не потрібен');
  S.nodeOnline = true; updateNodeBadge();
  S.demo = new DemoNode(onTele, e => onEvent(e));
  S.demo.history().forEach(e => onEvent(e, true));
  S.demo.tick();
  setInterval(() => S.demo.tick(), 2000);
}

// ---------------- ОБРОБКА ДАНИХ ----------------
function onTele(s) {
  S.tele = s; S.lastTele = Date.now();
  if (S.live && S.nodeOnline === null) { S.nodeOnline = true; updateNodeBadge(); }
  clearAlert('nodata');
  analyst.addTele(s);
  const ts = s.ts || Math.floor(Date.now() / 1000);
  for (const ch of Object.values(charts)) ch.push(ts, s);
  if (S.live && s.fp && s.fp !== S.fp) $('fpBadge').textContent = `ключ: ${S.fp} ≠ вузол ${s.fp}`;
  render(s);
}

function onEvent(e, fromHistory) {
  if (!e.ts) e.ts = Math.floor(Date.now() / 1000) - (S.tele && e.up ? Math.max(0, S.tele.up - e.up) : 0);
  const key = `${e.ts}|${e.type}|${e.msg}`;
  if (S.events.some(x => x.key === key)) return;
  S.events.push({ ...e, key }); S.events.sort((a, b) => b.ts - a.ts);
  if (S.events.length > 300) S.events.pop();
  analyst.addEvent(e);
  renderLog();
  if (!fromHistory && CRITICAL.has(e.type)) aiSay('⚠ ' + humanize(e));
}

// ---------------- ВІДОБРАЖЕННЯ ----------------
const AIR = { NORM: ['ok', 'норма'], VENT: ['info', 'провітрювання'], WARN: ['warn', 'увага: газ'], DANGER: ['bad', 'НЕБЕЗПЕКА'], FAULT: ['bad', 'збій датчика'] };
const setText = (id, v) => { $(id).firstChild.textContent = v; };
function setBadge(el, cls, text) { el.className = 'badge ' + cls; el.textContent = text; }

function render(s) {
  setText('kT', s.t ?? '—'); setText('kH', s.h ?? '—'); setText('kHI', s.hi); setText('kG', s.gas); setText('kW', s.tds); setText('kB', s.bat);
  $('kTs').textContent = s.occ ? 'у будинку хтось є' : 'нікого немає';
  $('kHs').textContent = s.h > 70 ? 'висока' : 'норма';
  $('kHIs').textContent = `уставка ${s.set.toFixed(1)} °C`;
  $('kGs').textContent = AIR[s.air][1];
  $('kWs').textContent = s.filt ? 'міняйте фільтр' : 'фільтр у нормі';
  $('kBs').textContent = s.mains ? 'мережа 220 В' : s.shed ? 'ДБЖ · економія' : 'працює ДБЖ';
  // план
  zone('zKitchen', s.air === 'DANGER' || s.air === 'FAULT' ? 'bad' : s.air === 'WARN' ? 'warn' : s.air === 'VENT' ? 'info' : 'ok');
  $('tKitchen').textContent = `${AIR[s.air][1]} · ${s.gas} ppm · ${s.t ?? '—'} °C`;
  $('fanIcon').classList.toggle('spin', !!s.fan);
  zone('zLiving', s.occ ? 'info' : 'ok');
  $('tLiving').textContent = s.occ ? 'присутність: так' : 'присутність: ні';
  zone('zHall', s.sec === 'ALARM' ? 'bad' : s.door ? 'warn' : s.sec === 'ARMED' ? 'info' : 'ok');
  $('tHall').textContent = s.door ? 'двері відчинені' : 'двері зачинені';
  $('tHall2').textContent = { OFF: 'охорона знята', ARMED: 'під охороною', ALARM: 'ТРИВОГА!' }[s.sec];
  $('doorBar').setAttribute('fill', s.door ? '#ff5a6a' : '#2ee6a6');
  zone('zBoiler', s.leak ? 'bad' : s.valve === 'CLOSED' || s.filt ? 'warn' : 'ok');
  $('tBoiler').textContent = s.leak ? 'ПРОТІКАННЯ!' : 'сухо';
  $('tBoiler2').textContent = 'клапан ' + (s.valve === 'OPEN' ? 'відкритий' : 'закритий');
  zone('zPower', !s.mains ? (s.shed ? 'bad' : 'warn') : 'ok');
  $('tPower').textContent = (s.mains ? '220 В' : 'ДБЖ') + ` · ${s.bat}%`;
  $('tYard').textContent = (s.night ? 'ніч' : 'день') + (s.yard ? ' · рух!' : '');
  $('lampYard').classList.toggle('on', !!s.light);
  $('rec1').classList.toggle('hidden', s.cam !== 1); $('rec2').classList.toggle('hidden', s.cam !== 2);
  $('recb1').classList.toggle('hidden', s.cam !== 1); $('recb2').classList.toggle('hidden', s.cam !== 2);
  // керування
  segOn('segMode', s.mode); segOn('segFan', s.fan ? '1' : '0'); segOn('segArm', s.sec === 'OFF' ? '0' : '1'); segOn('segValve', s.valve === 'OPEN' ? 'open' : 'close');
  $('segFan').querySelectorAll('button').forEach(b => { b.disabled = s.mode === 'AUTO'; });
  $('fanHint').textContent = s.mode === 'AUTO' ? 'зараз керує автоматика' : s.ovr ? 'газ: примусово увімкнено' : 'ручне керування';
  $('setVal').textContent = s.set.toFixed(1) + ' °C';
  $('secHint').textContent = { OFF: 'знята', ARMED: 'поставлена', ALARM: 'ТРИВОГА!' }[s.sec];
  $('valveHint').textContent = s.leak ? 'протікання – клапан перекрито' : s.valve === 'OPEN' ? 'вода подається' : 'перекрито';
  // охорона
  setBadge($('bDoor'), s.door ? 'warn' : 'ok', s.door ? 'відчинені' : 'зачинені');
  setBadge($('bPir'), s.pir ? 'info' : '', s.pir ? 'рух' : 'тихо');
  setBadge($('bYard'), s.yard ? 'warn' : '', s.yard ? 'рух' : 'тихо');
  setBadge($('bGuard'), s.guard ? 'bad' : s.sec === 'ALARM' ? 'warn' : 'ok', s.guard ? 'ВИКЛИКАНО' : s.sec === 'ALARM' ? 'очікує 30 с' : 'спокій');
  setBadge($('guardBadge'), s.sec === 'ALARM' ? 'bad' : s.sec === 'ARMED' ? 'info' : '', { OFF: 'охорона знята', ARMED: 'під охороною', ALARM: 'ТРИВОГА' }[s.sec]);
  $('rssi').textContent = s.rssi ? `${s.rssi} dBm` : '—';
  $('uptime').textContent = fmtDur(s.up || 0);
  // тривоги
  alertIf(s.ovr, 'gas', 'bad', s.air === 'FAULT' ? 'Збій датчика газу: витяжку відкрито про всяк випадок.' : `Небезпечна концентрація газу: ${s.gas} ppm. Витяжку увімкнено примусово.`);
  alertIf(s.sec === 'ALARM', 'intr', 'bad', s.guard ? 'ПРОНИКНЕННЯ! Пульт охорони викликано.' : 'ПРОНИКНЕННЯ! Пульт охорони буде викликано через 30 с.', s.muted ? null : ['Тиша 60 с', () => sendCmd('silence')]);
  alertIf(s.leak, 'leak', 'bad', 'Протікання води! Головний клапан перекрито автоматично.');
  alertIf(!s.mains, 'power', 'warn', `Немає мережі 220 В, система працює від ДБЖ (${s.bat}%)${s.shed ? ', діє режим економії' : ''}.`);
  alertIf(s.filt, 'filt', 'warn', `Якість води погіршилась (TDS ${s.tds} ppm): час міняти картридж фільтра.`);
}

function zone(id, cls) { $(id).setAttribute('class', 'zone ' + cls); }
function segOn(id, v) { $(id).querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === v)); }
function fmtDur(sec) { const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60; return h ? `${h} год ${m} хв` : m ? `${m} хв ${s} с` : `${s} с`; }

function updateNodeBadge() {
  const on = S.nodeOnline;
  setBadge($('nodeBadge'), on ? 'ok' : on === false ? 'bad' : 'warn', on ? 'вузол: онлайн' : on === false ? 'вузол: офлайн' : 'вузол: очікуємо');
}
function refreshAges() {
  if (!S.lastTele) return;
  const age = Math.round((Date.now() - S.lastTele) / 1000);
  $('upd').textContent = age < 2 ? 'щойно' : `${age} с тому`;
  if (S.live && age > 20 && S.nodeOnline) { S.nodeOnline = false; updateNodeBadge(); }
  else if (S.live && age <= 20 && S.nodeOnline === false) { S.nodeOnline = true; updateNodeBadge(); }
}

const alertEls = {};
function showAlert(cls, text, action, id) {
  let el = alertEls[id];
  if (!el) { el = document.createElement('div'); alertEls[id] = el; $('alerts').appendChild(el); }
  el.className = 'alert ' + cls; el.textContent = '';
  const span = document.createElement('span'); span.textContent = (cls === 'bad' ? '⚠ ' : 'ℹ ') + text; el.appendChild(span);
  if (action) { const b = document.createElement('button'); b.className = 'btn small'; b.type = 'button'; b.textContent = action[0]; b.onclick = action[1]; el.appendChild(b); }
}
function clearAlert(id) { if (alertEls[id]) { alertEls[id].remove(); delete alertEls[id]; } }
function alertIf(cond, id, cls, text, action) { if (cond) showAlert(cls, text, action, id); else clearAlert(id); }
function toast(t) { showAlert('warn', t, null, 'toast'); setTimeout(() => clearAlert('toast'), 3000); }

// ---------------- ЖУРНАЛ ----------------
function renderLog() {
  const list = S.events.filter(e => S.filter === 'all' || (S.filter === 'crit' ? CRITICAL.has(e.type) : CATEGORY[e.type] === S.filter));
  const box = $('log'); box.textContent = '';
  const names = { security: 'охорона', camera: 'камера', yard: 'двір', air: 'повітря', water: 'вода', power: 'енергія', system: 'система' };
  list.slice(0, 120).forEach(e => {
    const row = document.createElement('div'); row.className = 'e' + (CRITICAL.has(e.type) ? ' crit' : '');
    const t = document.createElement('time'); t.textContent = new Date(e.ts * 1000).toLocaleString('uk-UA', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const d = document.createElement('div');
    const c = document.createElement('span'); c.className = 'cat'; c.textContent = names[CATEGORY[e.type] || 'system'];
    d.appendChild(c); d.appendChild(document.createTextNode(humanize(e)));
    row.appendChild(t); row.appendChild(d); box.appendChild(row);
  });
  $('logCount').textContent = S.events.length;
}
$('logFilters').addEventListener('click', e => {
  const f = e.target.dataset && e.target.dataset.f; if (!f) return;
  S.filter = f; $('logFilters').querySelectorAll('.chip').forEach(b => b.style.borderColor = b.dataset.f === f ? 'var(--accent)' : '');
  renderLog();
});

// ---------------- КЕРУВАННЯ ----------------
function confirmDo(text, fn) {
  $('modalText').textContent = text; $('modal').classList.remove('hidden');
  $('modalYes').onclick = () => { $('modal').classList.add('hidden'); fn(); };
  $('modalNo').onclick = () => $('modal').classList.add('hidden');
}
$('segMode').addEventListener('click', e => { const v = e.target.dataset.v; if (v && S.tele && v !== S.tele.mode) sendCmd('mode', v); });
$('segFan').addEventListener('click', e => { const v = e.target.dataset.v; if (v && !e.target.disabled) sendCmd('fan', v === '1'); });
$('setUp').addEventListener('click', () => S.tele && sendCmd('set', Math.min(30, S.tele.set + 0.5)));
$('setDown').addEventListener('click', () => S.tele && sendCmd('set', Math.max(18, S.tele.set - 0.5)));
$('segArm').addEventListener('click', e => {
  const v = e.target.dataset.v; if (!v) return;
  if (v === '0') confirmDo('Зняти будинок з охорони? Датчики руху й дверей перестануть викликати тривогу.', () => sendCmd('arm', false));
  else sendCmd('arm', true);
});
$('segValve').addEventListener('click', e => {
  const v = e.target.dataset.v; if (!v) return;
  if (v === 'open') confirmDo('Відкрити головний клапан води? Переконайтесь, що протікання усунуто.', () => sendCmd('valve', 'open'));
  else sendCmd('valve', 'close');
});
$('silenceBtn').addEventListener('click', () => sendCmd('silence'));

// ---------------- ШІ ----------------
function aiSay(text, who = 'ai') {
  const m = document.createElement('div'); m.className = 'msg ' + who;
  m.textContent = Array.isArray(text) ? text.join('\n') : text;
  $('aiMsgs').appendChild(m); $('aiMsgs').scrollTop = $('aiMsgs').scrollHeight;
}
function ask(q) { q = q.trim().slice(0, 200); if (!q) return; aiSay(q, 'me'); setTimeout(() => aiSay(analyst.ask(q)), 300); }
$('aiChips').addEventListener('click', e => { if (e.target.classList.contains('chip')) ask(e.target.textContent); });
$('aiForm').addEventListener('submit', e => { e.preventDefault(); ask($('aiInput').value); $('aiInput').value = ''; });

// ---------------- КАМЕРИ (емуляція кадру) ----------------
function drawCams() {
  [1, 2].forEach(id => {
    const c = $('cam' + id), ctx = c.getContext('2d');
    const w = c.clientWidth, h = c.clientHeight; if (!w) return;
    if (c.width !== w) { c.width = w; c.height = h; }
    const s = S.tele || {}, night = !!s.night, active = s.cam === id;
    ctx.fillStyle = night ? '#0a1218' : '#1b2633'; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = night ? '#101c24' : '#24364a'; ctx.fillRect(0, h * 0.62, w, h * 0.38);
    ctx.strokeStyle = night ? '#1f3340' : '#3b5570'; ctx.lineWidth = 2;
    if (id === 1) { ctx.strokeRect(w * 0.42, h * 0.2, w * 0.16, h * 0.44); ctx.fillStyle = s.door ? '#2a0f14' : '#162230'; ctx.fillRect(w * 0.42 + 2, h * 0.2 + 2, w * 0.16 - 4, h * 0.44 - 4); }
    else { for (let x = 0; x < w; x += 14) { ctx.beginPath(); ctx.moveTo(x, h * 0.5); ctx.lineTo(x, h * 0.66); ctx.stroke(); }
      ctx.fillStyle = night ? '#0e2018' : '#1f3d2c'; ctx.beginPath(); ctx.arc(w * 0.18, h * 0.42, h * 0.16, 0, 7); ctx.fill();
      if (s.light) { const g = ctx.createRadialGradient(w * 0.85, h * 0.15, 4, w * 0.85, h * 0.15, w * 0.5); g.addColorStop(0, 'rgba(255,211,107,.45)'); g.addColorStop(1, 'rgba(255,211,107,0)'); ctx.fillStyle = g; ctx.fillRect(0, 0, w, h); } }
    if (active || (id === 2 && s.yard) || (id === 1 && (s.pir || s.door) && s.sec !== 'OFF')) {
      const t = Date.now() / 900, x = w * (0.35 + 0.25 * Math.sin(t)), y = h * 0.38;
      ctx.fillStyle = night ? '#4a5a66' : '#6b7d8c'; ctx.beginPath(); ctx.arc(x, y, 7, 0, 7); ctx.fill(); ctx.fillRect(x - 6, y + 8, 12, 24);
      ctx.strokeStyle = '#ff5a6a'; ctx.lineWidth = 2; ctx.strokeRect(x - 16, y - 14, 32, 52);
      ctx.fillStyle = '#ff5a6a'; ctx.font = 'bold 11px system-ui'; ctx.fillText('рух', x - 16, y - 18);
    }
    for (let i = 0; i < 140; i++) { ctx.fillStyle = `rgba(255,255,255,${Math.random() * 0.05})`; ctx.fillRect(Math.random() * w, Math.random() * h, 1, 1); }
    ctx.fillStyle = 'rgba(255,255,255,.75)'; ctx.font = '11px monospace';
    ctx.fillText(new Date().toLocaleTimeString('uk-UA'), w - 64, h - 8);
  });
}

// ---------------- АВТОБЛОКУВАННЯ ----------------
function lock() { if (S.client) S.client.stop(); S.key = null; location.reload(); }
$('lockBtn').addEventListener('click', lock);
function armAutoLock() {
  let last = Date.now();
  ['mousemove', 'keydown', 'click', 'touchstart'].forEach(ev => addEventListener(ev, () => { last = Date.now(); }, { passive: true }));
  setInterval(() => { if (Date.now() - last > CONFIG.autoLockMinutes * 60000) lock(); }, 10000);
}

})();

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

// ===== landing.js =====
// Головна сторінка: живий демо-віджет, ШІ-чат на демо-даних, форма заявки





const $ = id => document.getElementById(id);

// меню на мобільних
$('navToggle').addEventListener('click', () => $('navLinks').classList.toggle('open'));
$('navLinks').addEventListener('click', e => { if (e.target.tagName === 'A') $('navLinks').classList.remove('open'); });

// контакти з конфігурації
$('cTelegram').textContent = CONFIG.contacts.telegram;
$('cPhone').textContent = CONFIG.contacts.phone;
$('cEmail').textContent = CONFIG.contacts.email;
$('year').textContent = new Date().getFullYear();

// плавна поява секцій
const io = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } }), { threshold: 0.12 });
document.querySelectorAll('.reveal').forEach(el => io.observe(el));

// ---------- живий віджет ----------
const analyst = new HomeAnalyst();
const chart = new LiveChart($('heroChart'), [
  { key: 't', label: 'Температура', color: '#2ee6a6', unit: ' °C' },
  { key: 'hi', label: 'Відчувається', color: '#4ea8ff', unit: ' °C' }
], { window: 120 });

const SEC = { OFF: 'знята', ARMED: 'під охороною', ALARM: 'ТРИВОГА' };
const node = new DemoNode(s => {
  analyst.addTele(s);
  $('hT').firstChild.textContent = s.t.toFixed(1);
  $('hH').firstChild.textContent = s.h;
  $('hG').firstChild.textContent = s.gas;
  $('hS').textContent = SEC[s.sec];
  $('hW').textContent = s.leak ? 'протікання' : s.filt ? 'фільтр!' : 'сухо';
  $('hE').textContent = s.mains ? '220 В' : `ДБЖ ${s.bat}%`;
  const st = $('heroState');
  const bad = s.air === 'DANGER' || s.sec === 'ALARM' || s.leak;
  const warn = s.air !== 'NORM' || !s.mains || s.filt;
  st.className = 'badge ' + (bad ? 'bad' : warn ? 'warn' : 'ok');
  st.lastChild.textContent = bad ? ' Тривога' : warn ? ' Увага' : ' Усе гаразд';
  chart.push(s.ts, s);
}, e => {
  analyst.addEvent(e);
  $('heroTicker').textContent = '● ' + new Date(e.ts * 1000).toLocaleTimeString('uk-UA') + ' – ' + humanize(e);
});
node.history().forEach(e => analyst.addEvent(e));
const lastEv = node.history().slice(-1)[0];
if (lastEv) $('heroTicker').textContent = '● ' + new Date(lastEv.ts * 1000).toLocaleTimeString('uk-UA') + ' – ' + humanize(lastEv);
node.tick();
setInterval(() => node.tick(), 2000);

// ---------- ШІ-чат ----------
function addMsg(text, who) {
  const m = document.createElement('div');
  m.className = 'msg ' + who;
  m.textContent = Array.isArray(text) ? text.join('\n') : text;
  $('aiMsgs').appendChild(m);
  $('aiMsgs').scrollTop = $('aiMsgs').scrollHeight;          // прокручуємо лише чат, не сторінку
}
function ask(q) {
  q = q.trim().slice(0, 200);
  if (!q) return;
  addMsg(q, 'me');
  setTimeout(() => addMsg(analyst.ask(q), 'ai'), 350);
}
addMsg('Привіт! Я ШІ-аналітик вашого дому. Запитайте, що сталося, і я підсумую події та показники.', 'ai');
$('aiChips').addEventListener('click', e => { if (e.target.classList.contains('chip')) ask(e.target.textContent); });
$('aiForm').addEventListener('submit', e => { e.preventDefault(); ask($('aiInput').value); $('aiInput').value = ''; });

// ---------- форма заявки ----------
document.querySelectorAll('[data-plan]').forEach(a => a.addEventListener('click', () => { $('fPlan').value = a.dataset.plan; }));
$('leadForm').addEventListener('submit', e => {
  e.preventDefault();
  const name = $('fName').value.trim(), phone = $('fPhone').value.trim();
  if (!name || !/^[+\d\s()-]{7,20}$/.test(phone)) {
    $('leadResult').textContent = 'Вкажіть ім’я і коректний номер телефону.';
    $('leadResult').classList.remove('hidden'); return;
  }
  const text = `Заявка «Розумний Дім»\nІм’я: ${name}\nТелефон: ${phone}\nОб’єкт: ${$('fType').value}\nПакет: ${$('fPlan').value}\nПобажання: ${$('fMsg').value.trim() || '—'}`;
  $('leadResult').textContent = text + `\n\nНадішліть цей текст у Telegram ${CONFIG.contacts.telegram} або на ${CONFIG.contacts.email}.`;
  $('leadResult').classList.remove('hidden');
  $('leadCopy').classList.remove('hidden');
  $('leadCopy').onclick = async () => {
    try { await navigator.clipboard.writeText(text); $('leadCopy').textContent = 'Скопійовано ✓'; }
    catch (err) { $('leadCopy').textContent = 'Виділіть текст вище й скопіюйте вручну'; }
  };
});

})();

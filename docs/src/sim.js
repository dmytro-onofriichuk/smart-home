// Демо-симулятор вузла: генерує телеметрію та події в тому ж форматі,
// що й справжній ESP32, і виконує ті самі команди. Логіка спрощено повторює прошивку.
'use strict';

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

export class DemoNode {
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

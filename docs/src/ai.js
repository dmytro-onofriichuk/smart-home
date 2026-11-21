// ШІ-аналітик дому (демо-версія, працює локально в браузері).
// Аналізує журнал подій і телеметрію, відповідає на питання власника.
// У продукті цю роль виконує мовна модель (LLM) на домашньому сервері власника;
// тут - прозорий аналітик на правилах, щоб дані не залишали браузер.
'use strict';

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

export const CATEGORY = {
  INTRUSION: 'security', SECURITY: 'security', DOOR: 'security', GUARD: 'security', SIREN: 'security',
  CAMERA: 'camera', YARD: 'yard', LIGHT: 'yard',
  AIR: 'air', GAS_ALARM: 'air', MODE: 'air', FAN: 'air', SETPOINT: 'air',
  LEAK: 'water', WATER: 'water', FILTER: 'water', POWER: 'power',
  NET: 'system', PING: 'system', REJECT: 'system'
};
export const CRITICAL = new Set(['INTRUSION', 'GAS_ALARM', 'LEAK', 'GUARD']);

export function humanize(e) {
  for (const [re, fn] of TR) { const m = e.msg.match(re); if (m) return fn(m); }
  return e.msg;
}

const fmtTime = ts => ts ? new Date(ts * 1000).toLocaleString('uk-UA', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : 'час невідомий';
const isNight = ts => { if (!ts) return false; const h = new Date(ts * 1000).getHours(); return h >= 22 || h < 6; };

export class HomeAnalyst {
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

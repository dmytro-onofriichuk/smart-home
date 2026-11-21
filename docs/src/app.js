// Панель керування: вхід за паролем, живі дані з вузла (або демо), команди, ШІ
'use strict';
import { CONFIG } from './config.js';
import { deriveHouseKey, seal, unseal, makeCommand } from './secure.js';
import { MqttClient } from './mqtt.js';
import { DemoNode } from './sim.js';
import { LiveChart } from './charts.js';
import { HomeAnalyst, humanize, CATEGORY, CRITICAL } from './ai.js';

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

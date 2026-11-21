// Головна сторінка: живий демо-віджет, ШІ-чат на демо-даних, форма заявки
'use strict';
import { CONFIG } from './config.js';
import { DemoNode } from './sim.js';
import { LiveChart } from './charts.js';
import { HomeAnalyst, humanize } from './ai.js';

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

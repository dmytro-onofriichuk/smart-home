// Криптографія сайту: ті самі алгоритми, що й у вузлі ESP32.
//  PBKDF2-SHA256 (20 000 ітерацій) -> ключ AES-256-GCM.
//  Сирі байти ключа живуть лише мить: з них рахується відбиток,
//  потім ключ імпортується як «non-extractable» - навіть скрипт сторінки
//  більше не може його прочитати.
'use strict';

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

export async function deriveHouseKey(passphrase, houseId) {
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
export async function seal(key, topic, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(topic), tagLength: 128 },
    key, enc.encode(JSON.stringify(obj))));
  return JSON.stringify({ v: 1, iv: b64encode(iv), ct: b64encode(ct) });
}

// Повертає об'єкт або null, якщо пакет підроблений чи зашифрований іншим ключем
export async function unseal(key, topic, text) {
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
export function makeCommand(c, v) {
  const n = (crypto.getRandomValues(new Uint32Array(1))[0] & 0x7fffffff) || 1;   // 31 біт - сумісно з будь-яким парсером
  return { c, v, ts: Math.floor(Date.now() / 1000), n };
}

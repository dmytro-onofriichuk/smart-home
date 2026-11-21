// Мінімальний клієнт MQTT 3.1.1 поверх WebSocket (без сторонніх бібліотек).
// Підтримує: CONNECT, SUBSCRIBE, PUBLISH (QoS 0, retain), PINGREQ, автопідключення.
'use strict';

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

export class MqttClient {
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

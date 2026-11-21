// Модульний тест MQTT-клієнта з підробленим WebSocket (перевірка кадрування)
const sent = [];
class FakeWS { constructor(u,p){ FakeWS.last=this; this.p=p; setTimeout(()=>this.onopen(),0);} send(d){ sent.push(Array.from(d)); } close(){ this.onclose && this.onclose(); } }
globalThis.WebSocket = FakeWS;
const { MqttClient } = await import('../docs/src/mqtt.js');
const c = new MqttClient('wss://x/mqtt', { clientId: 'abc' });
const got = [];
c.onMessage = (t, p, r) => got.push([t, p, r]);
c.subscribe('sh4/h/tele');
c.start();
await new Promise(r => setTimeout(r, 5));
const hex = a => a.map(b => b.toString(16).padStart(2,'0')).join(' ');
console.log('CONNECT', hex(sent[0]));
FakeWS.last.onmessage({ data: new Uint8Array([0x20, 2, 0, 0]).buffer });     // CONNACK
console.log('SUBSCRIBE', hex(sent[1]));
// PUBLISH retained з довгим тілом (>127 байт, 2-байтна довжина), розбитий на 3 шматки
const topic = new TextEncoder().encode('sh4/h/tele');
const payload = new TextEncoder().encode('x'.repeat(300) + 'ЄНД');
const body = [0, topic.length, ...topic, ...payload];
const len = body.length; const lb = [ (len % 128) | 0x80, Math.floor(len / 128) ];
const pkt = new Uint8Array([0x31, ...lb, ...body]);
for (const part of [pkt.slice(0, 1), pkt.slice(1, 50), pkt.slice(50)]) FakeWS.last.onmessage({ data: part.buffer });
console.log('received', got.length, got[0][0], got[0][1].length, got[0][1].slice(-3), 'retain', got[0][2]);
c.publish('sh4/h/cmd', 'hi');
console.log('PUBLISH', hex(sent[sent.length - 1]));
c.stop();

import { DemoNode } from '../docs/src/sim.js';
import { HomeAnalyst, humanize } from '../docs/src/ai.js';
const a = new HomeAnalyst(); let n = 0;
const node = new DemoNode(t => a.addTele(t), e => { a.addEvent(e); n++; });
node.history().forEach(e => a.addEvent(e));
node.phaseAt -= 26000*9;
for (let i=0;i<200;i++){ node.phaseAt -= 26000; node.tick(); }
node.command({c:'mode',v:'MANUAL'}); node.command({c:'fan',v:true}); node.command({c:'arm',v:true});
console.log('events', a.events.length);
for (const q of ['Коротко: що сталося вдома?','Що було вночі?','Покажи події камер','Що порадиш?','як вода']) { console.log('Q:',q); console.log(a.ask(q).join('\n')); }
const unk = a.events.filter(e => humanize(e) === e.msg).map(e=>e.msg); console.log('untranslated:', [...new Set(unk)]);

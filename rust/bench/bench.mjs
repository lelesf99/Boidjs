// Sim-only benchmark in Node (V8, same engine as Chrome). Usage: node bench/bench.mjs [w] [h]
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const JSRef = require('../web/jsref.js');
const JSGrid = require('../web/jsgrid.js');
const JSQuad = require('../web/jsquad.js');
const W = +(process.argv[2] || 1920), H = +(process.argv[3] || 1080);
const { instance } = await WebAssembly.instantiate(readFileSync(new URL('../web/boids.wasm', import.meta.url)));
const X = instance.exports;

function timeIt(step, warm = 30, frames = 60) {
  for (let i = 0; i < warm; i++) step();
  const t = [];
  for (let i = 0; i < frames; i++) { const a = performance.now(); step(); t.push(performance.now() - a); }
  t.sort((a, b) => a - b);
  return t[t.length >> 1]; // median ms/frame
}
const engines = {
  js: n => { const s = new JSRef(n, W, H); return () => s.step(); },
  jsquad: n => { const s = new JSQuad(n, W, H); return () => s.step(); },
  jsgrid: n => { const s = new JSGrid(n, W, H); return () => s.step(); },
  wasm: n => { const s = X.sim_new(n, W, H, 12345); return () => X.sim_step(s); },
};
// Largest N whose median sim step fits in budget (ms). Exponential search + bisection.
function maxN(make, budget) {
  let lo = 500, hi = 500;
  while (timeIt(make(hi)) <= budget) { lo = hi; hi *= 2; if (hi > 4e6) break; }
  while (hi - lo > lo * 0.05) { const m = Math.round((lo + hi) / 2); if (timeIt(make(m)) <= budget) lo = m; else hi = m; }
  return lo;
}
console.log(`canvas ${W}x${H}, median ms per sim step`);
console.log('N\t' + Object.keys(engines).join('\t'));
for (const n of [1000, 5000, 10000, 20000, 50000]) {
  const t = Object.values(engines).map(m => timeIt(m(n)).toFixed(2));
  console.log(`${n}\t${t.join('\t')}`);
}
for (const budget of [16.6]) {
  console.log(`max N with sim <= ${budget} ms: ` + Object.entries(engines).map(([k, m]) => `${k}=${maxN(m, budget)}`).join(' '));
}

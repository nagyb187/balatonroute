#!/usr/bin/env node
// Regressziós teszt a bőszeles (C2) polár-folytatáshoz: szélsebesség-söprés 0–30 kt, TWA 0–180°.
// Hiba volt: Aiolosnál ~7,8 kt körül a run szög átlépte a tábla utolsó szögét (150°), a VMG-parabola
// A együtthatója közel nullával osztott (A ≈ 6171), és 180°-on ~1700 kt sebesség jött ki.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
function extract(re, label) { const m = html.match(re); if (!m) throw new Error('could not extract ' + label); return m[0]; }
const polarsSrc = extract(/const polarElan310 = \{[\s\S]*?\};\s*const polarAiolos = \{[\s\S]*?\};\s*const polars = \{[^;]+\};/, 'polars');
const helpersSrc = extract(/const NO_GO_TWA = \d+;[\s\S]*?function polarActions\(polar, wind\) \{[\s\S]*?\n    \}\n/, 'helpers');
const ctx = { Math, console };
vm.createContext(ctx);
vm.runInContext(polarsSrc + '\n' + helpersSrc + '\nthis.__P = { polars, getBoatSpeed, runAngleAt };', ctx);
const { polars, getBoatSpeed, runAngleAt } = ctx.__P;

let passed = 0, failed = 0;
function check(cond, msg) { if (cond) passed++; else { failed++; console.log('FAIL ' + msg); } }

// Az adott szél legnagyobb tábla-/bizonylat-sebessége (a söprés plafonja)
function tableMax(p, w) {
  const W = Math.min(Math.max(w, p.winds[0]), p.winds[p.winds.length - 1]);
  let i = 0; while (i < p.winds.length - 2 && W > p.winds[i + 1]) i++;
  const r = (W - p.winds[i]) / (p.winds[i + 1] - p.winds[i] || 1);
  const sc = w < p.winds[0] ? w / p.winds[0] : 1;
  let m = 0;
  for (let k = 0; k < p.angles.length; k++) {
    const a = p.speeds[p.winds[i]][k], b = p.speeds[p.winds[Math.min(i + 1, p.winds.length - 1)]][k];
    m = Math.max(m, sc * (a + Math.max(0, Math.min(1, r)) * (b - a)));
  }
  if (p.runAngles) {
    const lerp = arr => sc * (arr[i] + Math.max(0, Math.min(1, r)) * (arr[Math.min(i + 1, arr.length - 1)] - arr[i]));
    const ra = runAngleAt(p, w), rv = lerp(p.runVMG);
    m = Math.max(m, rv / Math.abs(Math.cos(ra * Math.PI / 180)));
  }
  const ba = lerp2(p.beatVMG, i, r, sc) / Math.cos(lerp2(p.beatAngles, i, r, 1) * Math.PI / 180);
  return Math.max(m, ba);
}
function lerp2(arr, i, r, sc) { const rr = Math.max(0, Math.min(1, r)); return sc * (arr[i] + rr * (arr[Math.min(i + 1, arr.length - 1)] - arr[i])); }

for (const boat of Object.keys(polars)) {
  const p = polars[boat];
  let maxSpeed = 0, maxAt = '', bad = 0, vmgBad = 0, spdBad = 0, nanBad = 0;
  for (let w100 = 0; w100 <= 3000; w100 += 1) {
    const w = w100 / 100;
    const cap = tableMax(p, w) * 1.03 + 1e-9;
    const vs = [];
    for (let t10 = 0; t10 <= 1800; t10 += 5) {
      const t = t10 / 10;
      const s = getBoatSpeed(p, w, t).speed;
      if (!(s >= 0) || !isFinite(s)) { if (nanBad++ < 3) console.log(`  ${boat} w=${w} twa=${t}: speed=${s}`); continue; }
      if (s > maxSpeed) { maxSpeed = s; maxAt = `${w} kt / ${t}°`; }
      if (w > 0 && s > cap) { if (bad++ < 3) console.log(`  ${boat} w=${w} twa=${t}: ${s.toFixed(2)} kt > plafon ${cap.toFixed(2)}`); }
      vs.push([t, s, s * Math.cos(t * Math.PI / 180)]);
    }
    if (!(w > 0)) continue;
    // lefelé VMG = −vmg; a globális bőszeles optimum után nem nőhet
    let iBest = 0; vs.forEach((x, i) => { if (-x[2] > -vs[iBest][2]) iBest = i; });
    for (let i = iBest + 1; i < vs.length; i++) {
      if (-vs[i][2] > -vs[i - 1][2] + 1e-9) { if (vmgBad++ < 3) console.log(`  ${boat} w=${w}: VMG nő az optimum (${vs[iBest][0]}°) után, ${vs[i][0]}°-nál`); break; }
    }
    // a bőszeles optimum után mélyebbre a hajósebesség nem nőhet
    for (let i = Math.max(iBest, 1) + 1; i < vs.length; i++) {
      if (vs[i][1] > vs[i - 1][1] + 1e-9) { if (spdBad++ < 3) console.log(`  ${boat} w=${w}: sebesség nő ${vs[i][0]}°-nál az optimum után`); break; }
    }
  }
  console.log(`${boat}: legnagyobb sebesség a söprésben ${maxSpeed.toFixed(2)} kt (${maxAt})`);
  check(nanBad === 0, `${boat}: nincs NaN/negatív sebesség`);
  check(bad === 0, `${boat}: egy sebesség sem lépi túl a szél tábla-maximumát (+3%)`);
  check(maxSpeed < 15, `${boat}: abszolút maximum < 15 kt (${maxSpeed.toFixed(2)})`);
  check(vmgBad === 0, `${boat}: a bőszeles VMG nem nő az optimum után`);
  check(spdBad === 0, `${boat}: a sebesség csökken az optimumon túl`);
}

// A konkrét hibás pontok (Aiolos 7,80 / 7,85 / 7,90 / 8,00 kt)
const A = polars.aiolos;
for (const w of [7.79, 7.8, 7.81, 7.85, 7.9, 8.0, 8.25, 8.5]) {
  const s150 = getBoatSpeed(A, w, 150).speed, s180 = getBoatSpeed(A, w, 180).speed;
  check(s180 < s150 && s180 > 2.5 && s180 < 5, `Aiolos ${w} kt: 180° ${s180.toFixed(2)} kt értelmes (150°: ${s150.toFixed(2)})`);
}
// Folytonosság a szélsebességben: 0,01 kt lépésre 180°-on legfeljebb 0,2 kt ugrás a javított sávban
let maxJump = 0;
for (let w100 = 700; w100 <= 1000; w100++) {
  const a = getBoatSpeed(A, w100 / 100, 165).speed, b = getBoatSpeed(A, (w100 + 1) / 100, 165).speed;
  maxJump = Math.max(maxJump, Math.abs(a - b));
}
check(maxJump < 0.2, `Aiolos 7–10 kt: 165°-on folytonos a szél szerint (max ugrás ${maxJump.toFixed(3)} kt)`);
// Változatlan, jól kondicionált tartományok (a régi illesztéssel azonos értékek)
const keep = [[12, 165, 6.12], [12, 180, 5.29], [16, 175, null], [6, 165, 3.20], [6, 180, 2.34]];
for (const [w, t, v] of keep) if (v != null) {
  const s = getBoatSpeed(A, w, t).speed;
  check(Math.abs(s - v) < 0.006, `Aiolos ${w} kt / ${t}°: változatlan (${s.toFixed(3)} ≈ ${v})`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

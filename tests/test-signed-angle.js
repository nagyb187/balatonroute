#!/usr/bin/env node
// Előjeles TWA/AWA a térkép alatti táblázatban.
// Run: node tests/test-signed-angle.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

function extract(re, label) {
  const m = html.match(re);
  if (!m) throw new Error('could not extract ' + label);
  return m[0];
}

const polarsSrc = extract(
  /const polarElan310 = \{[\s\S]*?\};\s*const polarAiolos = \{[\s\S]*?\};\s*const polars = \{[^;]+\};/,
  'polars'
);
const helpersSrc = extract(
  /const NO_GO_TWA = \d+;[\s\S]*?function polarActions\(polar, wind\) \{[\s\S]*?\n    \}\n/,
  'helpers'
);
const angleSrc = extract(
  /function angleDiff\(a, b\) \{[\s\S]*?\n    function formatSignedDeg\(deg\) \{[\s\S]*?\n    \}\n/,
  'signed-angle helpers'
);
const awSrc = extract(
  /function apparentWind\(tws, twd, sog, heading\) \{[\s\S]*?\n    \}\n/,
  'apparentWind'
);

const ctx = { Math, console };
vm.createContext(ctx);
vm.runInContext(
  polarsSrc + '\n' + helpersSrc + '\n' + angleSrc + '\n' + awSrc +
  '\nthis.__P = { polarElan310, getBoatSpeed, angleDiff, signedWindAngle, signedApparentAngle, formatSignedDeg, apparentWind };',
  ctx
);
const {
  polarElan310: E, getBoatSpeed, angleDiff, signedWindAngle,
  signedApparentAngle, formatSignedDeg, apparentWind
} = ctx.__P;

let passed = 0, failed = 0;
const errors = [];
function ok(name) { passed++; console.log('ok  ', name); }
function fail(name, msg) { failed++; errors.push(name + ': ' + msg); console.log('FAIL', name, msg); }
function almost(a, b, eps) { return Math.abs(a - b) <= (eps == null ? 1e-9 : eps); }

// --- sign convention: + from the right (starboard), − from the left (port)
const cases = [
  { h: 0, twd: 45, exp: 45, name: 'É-nak tart, szél ÉK-ről: jobb felől (+45)' },
  { h: 0, twd: 315, exp: -45, name: 'É-nak tart, szél ÉNy-ról: bal felől (−45)' },
  { h: 90, twd: 180, exp: 90, name: 'K-nek tart, szél D-ről: jobb felől (+90)' },
  { h: 90, twd: 0, exp: -90, name: 'K-nek tart, szél É-ról: bal felől (−90)' },
  { h: 0, twd: 0, exp: 0, name: 'szélbe orral: 0' },
  { h: 0, twd: 180, exp: 180, name: 'hátszél pontosan: +180 (nincs −180)' },
  { h: 180, twd: 0, exp: 180, name: 'ellentétes irány, hátszél: +180' },
  { h: 10, twd: 350, exp: -20, name: 'átlép 0°-on, bal felől (−20)' },
  { h: 350, twd: 10, exp: 20, name: 'átlép 0°-on, jobb felől (+20)' },
  { h: 0, twd: 179, exp: 179, name: 'majdnem hátszél jobb felől (+179)' },
  { h: 0, twd: 181, exp: -179, name: 'majdnem hátszél bal felől (−179)' },
  { h: 45, twd: 45 + 360, exp: 0, name: '360°-os wrapping: azonos irány' }
];
for (const c of cases) {
  const got = signedWindAngle(c.h, c.twd);
  if (almost(got, c.exp)) ok(c.name);
  else fail(c.name, 'got ' + got + ', expected ' + c.exp);
}

// abs(signed) matches angleDiff (display uses the same magnitude)
let magOk = true, magDetail = '';
for (let h = 0; h < 360; h += 15) {
  for (let w = 0; w < 360; w += 15) {
    const s = signedWindAngle(h, w);
    const a = angleDiff(h, w);
    if (!almost(Math.abs(s), a) || s < -180 || s > 180 || s === -180) {
      magOk = false;
      magDetail = 'h=' + h + ' w=' + w + ' signed=' + s + ' abs=' + a;
    }
  }
}
if (magOk) ok('abs(signedWindAngle) = angleDiff, tartomány (−180, 180]');
else fail('magnitude/range', magDetail);

// polar lookup ignores sign
const speeds = [45, -45, 90, -90, 135, -135].map(t => getBoatSpeed(E, 12, t).speed);
if (speeds[0] === speeds[1] && speeds[2] === speeds[3] && speeds[4] === speeds[5]
    && speeds[0] > 0) {
  ok('getBoatSpeed: azonos sebesség +/− TWA-n (12 kt, Elan 310)');
} else fail('getBoatSpeed sign invariance', JSON.stringify(speeds));

// AWA sign follows TWA side, and natural apparent wind is on the same side when reaching
function checkAwa(heading, twd, tws, sog, twaExp, name) {
  const twa = signedWindAngle(heading, twd);
  const aw = apparentWind(tws, twd, sog, heading);
  const awa = signedApparentAngle(heading, aw.awd, twa);
  const okMag = almost(Math.abs(awa), aw.awa);
  const okSide = Math.sign(twa) === 0 || Math.sign(awa) === Math.sign(twa) || almost(awa, 0);
  const okTwa = almost(twa, twaExp);
  if (okMag && okSide && okTwa) ok(name + ' (TWA ' + twa.toFixed(1) + ', AWA ' + awa.toFixed(1) + ')');
  else fail(name, JSON.stringify({ twa, twaExp, awa, awaAbs: aw.awa, awd: aw.awd }));
}
checkAwa(0, 45, 10, 5, 45, 'AWA előjele TWA-val egyezik, jobbcsapás (+)');
checkAwa(0, 315, 10, 5, -45, 'AWA előjele TWA-val egyezik, balcsapás (−)');
checkAwa(0, 120, 12, 6, 120, 'bőszél jobb felől: AWA is pozitív');
checkAwa(0, 240, 12, 6, -120, 'bőszél bal felől: AWA is negatív');

// Forced match even if raw AWA side were opposite (synthetic awd)
{
  const forced = signedApparentAngle(0, 315, 40); // TWA starboard, AWD would be port
  if (forced > 0 && almost(forced, angleDiff(0, 315))) ok('signedApparentAngle a TWA oldalára kényszeríti az AWA-t');
  else fail('forced AWA side', String(forced));
}

// format
const fmtCases = [
  [45.4, '45°'], [-45.4, '-45°'], [0.4, '0°'], [-0.4, '0°'],
  [179.6, '180°'], [-179.6, '180°'], [-180, '180°'], [180, '180°']
];
// Wait: -179.6 rounds to -180, then we display 180°. That's intentional.
// 179.6 rounds to 180°. Good.
let fmtOk = true, fmtDetail = '';
for (const [v, exp] of fmtCases) {
  const got = formatSignedDeg(v);
  if (got !== exp) { fmtOk = false; fmtDetail += v + '→' + got + ' (expected ' + exp + '); '; }
}
if (fmtOk) ok('formatSignedDeg: előjel, 0 és 180°');
else fail('formatSignedDeg', fmtDetail);

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
  errors.forEach(e => console.log('  ', e));
  process.exit(1);
}

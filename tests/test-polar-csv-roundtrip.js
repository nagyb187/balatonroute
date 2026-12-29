#!/usr/bin/env node
// Regressziós teszt a #2 hibajegyhez: a polár CSV normalizálása ne vonja össze
// a közeli szélsebesség- (TWS) és szögértékeket (TWA), és minden elfogadott CSV
// normalizált alakja legyen újra beolvasható, ugyanazokkal az értékekkel.
// Futtatás: node tests/test-polar-csv-roundtrip.js
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
let passed = 0, failed = 0;
const errors = [];
function ok(name) { passed++; console.log('ok  ', name); }
function fail(name, msg) { failed++; errors.push(name + ': ' + msg); console.log('FAIL', name, msg); }
function check(name, cond, msg) { if (cond) ok(name); else fail(name, msg || ''); }
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

(async () => {
  const { parsePolarCsv } = await import(pathToFileURL(path.join(ROOT, 'js/polar-csv.js')).href);

  function roundTrip(name, text) {
    const a = parsePolarCsv(text);
    if (!a.ok) { fail(name, 'az eredeti nem fogadható el: ' + a.errors.join(' | ')); return null; }
    const b = parsePolarCsv(a.normalized);
    if (!b.ok) { fail(name, 'a normalizált nem olvasható újra: ' + b.errors.join(' | ') + ' :: ' + JSON.stringify(a.normalized)); return null; }
    const problems = [];
    if (!same(a.tws, b.tws)) problems.push('TWS ' + JSON.stringify(a.tws) + ' != ' + JSON.stringify(b.tws));
    if (!same(a.twa, b.twa)) problems.push('TWA ' + JSON.stringify(a.twa) + ' != ' + JSON.stringify(b.twa));
    if (!same(a.speeds, b.speeds)) problems.push('sebességek eltérnek');
    if (a.normalized !== b.normalized) problems.push('a normalizálás nem stabil');
    if (problems.length) fail(name, problems.join(' | ')); else ok(name);
    return a;
  }

  // A hibajegy példája
  {
    const a = roundTrip('#2 példa: 6 és 6.004 kt TWS oda-vissza', 'TWA,6,6.004\n52,4,5\n90,5,6');
    if (a) check('#2 példa: a normalizált fejléc megőrzi a 6.004-et', a.normalized.split('\n')[0] === 'TWA\\TWS,6,6.004', a.normalized.split('\n')[0]);
  }
  roundTrip('Közeli TWA-értékek: 52 és 52.004°', 'TWA,6,8\n52,4,5\n52.004,4.1,5.1\n90,5,6');
  roundTrip('Közeli TWS három tizedessel: 10, 10.001, 10.004', 'TWA,10,10.001,10.004\n52,4,5,5.1\n90,5,6,6.1');
  roundTrip('Közeli értékek pontosvesszővel és tizedesvesszővel', 'TWA;6;6,004\n52;4,123;5\n52,004;4,2;5,1\n90;5,6;6,1234');
  roundTrip('Nagyon kis TWS (exponenciális alak helyett tizedes)', 'TWA,0.0000001,6\n52,4,5\n90,5,6');
  roundTrip('Sok tizedesjegy a sebességekben', 'TWA,6,8\n52,4.123456,5.000001\n90,5.987654,6');
  roundTrip('Üres cellák megmaradnak', 'TWA,6,6.004,8\n40,,,3\n52,4,5,\n90,5,6,6.5');

  // A sablon (Elan 310) változatlanul, kerekítés nélkül megy át
  {
    const tpl = fs.readFileSync(path.join(ROOT, 'polars/template.csv'), 'utf8');
    const a = roundTrip('Sablon CSV oda-vissza', tpl);
    if (a) {
      // A szám alakja változhat (6.90 -> 6.9), az értéke nem.
      const nums = rows => rows.map(l => l.split(',').map((c, i) => (i === 0 && rows.indexOf(l) === 0) ? 'h' : (c === '' ? '' : Number(c))));
      const body = tpl.replace(/^\uFEFF/, '').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#')).map(l => l.split(',').map(c => c === '' ? '' : Number(c)));
      const norm = a.normalized.split('\n').map(l => l.split(',').map(c => c === '' ? '' : Number(c)));
      body[0][0] = 'h'; norm[0][0] = 'h';
      check('Sablon: a normalizált CSV értékei azonosak az eredetivel', same(norm, body), a.normalized);
      void nums;
    }
  }

  // Továbbra is hiba, ha két tengelyérték ténylegesen azonos
  check('Azonos TWS továbbra is hiba', !parsePolarCsv('TWA,6,6\n52,4,5\n90,5,6').ok);
  check('Azonos TWA továbbra is hiba', !parsePolarCsv('TWA,6,8\n52,4,5\n52,4.1,5.1\n90,5,6').ok);

  // Determinisztikus söprés: sok közeli tengelyérték-pár
  {
    let seed = 20261229;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    let bad = 0, n = 0;
    for (let i = 0; i < 300; i++) {
      const base = 1 + Math.floor(rnd() * 30);
      const d1 = [0.001, 0.004, 0.005, 0.0001, 0.01][i % 5];
      const w2 = +(base + d1).toFixed(6);
      const a1 = 30 + Math.floor(rnd() * 100);
      const a2 = +(a1 + [0.001, 0.004, 0.0025][i % 3]).toFixed(6);
      const sp = () => +(2 + rnd() * 8).toFixed(4);
      const text = ['TWA,' + base + ',' + w2 + ',' + (base + 4),
        [a1, sp(), sp(), sp()].join(','),
        [a2, sp(), sp(), sp()].join(','),
        [a1 + 40, sp(), sp(), sp()].join(',')].join('\n');
      const a = parsePolarCsv(text);
      n++;
      if (!a.ok) { bad++; continue; }
      const b = parsePolarCsv(a.normalized);
      if (!b.ok || !same(a.tws, b.tws) || !same(a.twa, b.twa) || !same(a.speeds, b.speeds)) bad++;
    }
    check('Söprés: ' + n + ' közeli tengelyértékű CSV mind oda-vissza olvasható', bad === 0, bad + ' hibás');
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) { errors.forEach(e => console.log(' -', e)); process.exit(1); }
})().catch(e => { console.error(e); process.exit(1); });

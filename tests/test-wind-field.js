#!/usr/bin/env node
// Unit tests for js/wind-field.js (MEANDER provider, chain, fromFunction).
// Run: node tests/test-wind-field.js
// Optional real-data smoke test: MEANDER_JSON=/path/to/meander.json (default: /workspace/br-meander/dev-out/meander-real.json, skipped if missing).
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'js', 'wind-field.js'), 'utf8');
const ctx = { console, Promise, setTimeout };
vm.createContext(ctx);
vm.runInContext(src, ctx);
const WF = ctx.BalatonWindField;
if (!WF || typeof WF.createMeanderProvider !== 'function') throw new Error('BalatonWindField not exported');
const KT = 1 / 0.514444;

let passed = 0, failed = 0;
const errors = [];
function ok(name) { passed++; console.log('ok  ', name); }
function fail(name, msg) { failed++; errors.push(name + ': ' + msg); console.log('FAIL', name, msg); }
function almost(a, b, eps) { return Math.abs(a - b) <= (eps == null ? 1e-9 : eps); }
function check(name, cond, detail) { if (cond) ok(name); else fail(name, detail || ''); }
function throws(name, fn, re) {
  try { fn(); fail(name, 'did not throw'); } catch (e) { check(name, re.test(e.message), e.message); }
}

const T0 = Date.parse('2026-12-02T10:00:00.000Z');
const MIN = 60000;

// Synthetic doc. lats north->south, lons west->east, index = j*nx + i. scale 10 (ints = m/s*10).
function makeDoc(over) {
  over = over || {};
  const lats = over.lats || [47.0, 46.9, 46.8];
  const lons = over.lons || [17.0, 17.1, 17.2, 17.3];
  const ny = lats.length, nx = lons.length;
  const leads = over.leads || [0, 15, 30, 45, 60, 75, 90, 105, 120];
  const fill = over.fill || ((s, j, i) => ({ u: 10 * i, v: -10 * j, gust: 10 * i + 5 }));
  const steps = leads.map((lead, s) => {
    const u = [], v = [], g = [];
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const f = fill(s, j, i);
      u.push(f.u); v.push(f.v); g.push(f.gust);
    }
    return { lead, time: new Date(T0 + lead * MIN).toISOString(), u, v, gust: over.noGust ? null : g };
  });
  return {
    schema: 1, source: 'test', attribution: 'Adatbázis: teszt', run: new Date(T0).toISOString(), runId: '20261202_1000',
    generatedAt: '2026-12-02T10:25:00Z', units: 'm/s', scale: 10,
    bbox: { south: 46.7, north: 47.1, west: 16.9, east: 17.4 },
    grid: { nx, ny, latOrder: 'north-to-south', lonOrder: 'west-to-east', lats, lons },
    steps
  };
}
function provider(doc) { return WF.createMeanderProvider().setData(doc); }

// ---------------------------------------------------------------- grid orientation
{
  // u grows with column (eastwards), v = -10*j: more negative towards the south (row index grows to the south).
  const p = provider(makeDoc());
  const NW = p.getComponentsAt(47.0, 17.0, T0);   // j=0,i=0
  const NE = p.getComponentsAt(47.0, 17.3, T0);   // j=0,i=3
  const SW = p.getComponentsAt(46.8, 17.0, T0);   // j=2,i=0
  check('orientation: north-west corner = row 0, col 0', almost(NW.u, 0) && almost(NW.v, 0), JSON.stringify(NW));
  check('orientation: north-east corner = row 0, last col (u grows eastwards)', almost(NE.u, 3) && almost(NE.v, 0), JSON.stringify(NE));
  check('orientation: south-west corner = last row, col 0 (rows run north to south)', almost(SW.u, 0) && almost(SW.v, -2), JSON.stringify(SW));
  // A distinctive single hot cell: j=1 (lat 46.9), i=2 (lon 17.2)
  const doc = makeDoc({ fill: (s, j, i) => ({ u: (j === 1 && i === 2) ? 100 : 0, v: 0, gust: 0 }) });
  const q = provider(doc);
  check('orientation: marked cell is at lat 46.9 / lon 17.2', almost(q.getComponentsAt(46.9, 17.2, T0).u, 10), JSON.stringify(q.getComponentsAt(46.9, 17.2, T0)));
  check('orientation: not at lat 46.9 / lon 17.0 (west) or lat 47.0 (north)', almost(q.getComponentsAt(46.9, 17.0, T0).u, 0) && almost(q.getComponentsAt(47.0, 17.2, T0).u, 0));
}

// ---------------------------------------------------------------- bilinear correctness
{
  // field linear in lat/lon -> bilinear must reproduce it exactly anywhere inside
  const lats = [47.0, 46.9, 46.8], lons = [17.0, 17.1, 17.2, 17.3];
  const f = (lat, lon) => 20 + 100 * (lon - 17) - 50 * (lat - 46.8);   // ints = m/s*10
  const doc = makeDoc({ fill: (s, j, i) => ({ u: f(lats[j], lons[i]), v: -f(lats[j], lons[i]) / 2, gust: f(lats[j], lons[i]) + 10 }) });
  const p = provider(doc);
  let maxErr = 0;
  for (let a = 0; a <= 20; a++) for (let b = 0; b <= 20; b++) {
    const lat = 46.8 + 0.2 * a / 20, lon = 17.0 + 0.3 * b / 20;
    const c = p.getComponentsAt(lat, lon, T0 + 20 * MIN);
    maxErr = Math.max(maxErr, Math.abs(c.u - f(lat, lon) / 10), Math.abs(c.v + f(lat, lon) / 20), Math.abs(c.gust - (f(lat, lon) + 10) / 10));
  }
  check('bilinear reproduces a field linear in lat/lon exactly (441 points)', maxErr < 1e-9, 'max err ' + maxErr);

  // hand computed: cell lat 46.9..47.0, lon 17.1..17.2, corners u = 0,10,20,30 -> centre = 15
  const d2 = makeDoc({ fill: (s, j, i) => ({ u: [0, 100, 200, 300][j * 2 + (i - 1)] !== undefined && i >= 1 && i <= 2 && j <= 1 ? [0, 100, 200, 300][j * 2 + (i - 1)] : 0, v: 0, gust: 0 }) });
  const c = provider(d2).getComponentsAt(46.95, 17.15, T0);
  check('bilinear: centre of a cell is the mean of its four corners', almost(c.u, 15), String(c.u));
  const e = provider(d2).getComponentsAt(46.95, 17.125, T0);   // 25% from west edge, 50% north-south
  check('bilinear: quarter point weights (hand computed 12.5)', almost(e.u, 0.5 * (0 * 0.75 + 10 * 0.25) + 0.5 * (20 * 0.75 + 30 * 0.25)), String(e.u));
  const n = provider(d2).getComponentsAt(47.0, 17.1, T0);
  check('bilinear: exactly on a grid node returns the node value', almost(n.u, 0));
  const nn = provider(d2).getComponentsAt(46.9, 17.2, T0);
  check('bilinear: node (46.9, 17.2) = 30', almost(nn.u, 30), String(nn.u));
}

// ---------------------------------------------------------------- non-uniform grid spacing
{
  const doc = makeDoc({ lats: [47.0, 46.97, 46.8], lons: [17.0, 17.01, 17.3], fill: (s, j, i) => ({ u: 100 * i, v: 0, gust: 0 }) });
  const p = provider(doc);
  check('non-uniform lons: weights use the real spacing (17.005 -> 0.5 of first cell)', almost(p.getComponentsAt(46.98, 17.005, T0).u, 5), String(p.getComponentsAt(46.98, 17.005, T0).u));
  check('non-uniform lons: second cell (17.155 -> 15)', almost(p.getComponentsAt(46.98, 17.155, T0).u, 15), String(p.getComponentsAt(46.98, 17.155, T0).u));
}

// ---------------------------------------------------------------- time interpolation
{
  // u rises 10 m/s per hour-step: u = lead/15 m/s... use ints: u(s) = 10*s  -> s m/s per 15 min
  const p = provider(makeDoc({ fill: (s, j, i) => ({ u: 10 * s, v: -5 * s, gust: 20 * s }) }));
  check('time: exact at first step', almost(p.getComponentsAt(46.9, 17.1, T0).u, 0));
  check('time: exact at step 3 (45 min)', almost(p.getComponentsAt(46.9, 17.1, T0 + 45 * MIN).u, 3));
  check('time: linear halfway between steps (7.5 min -> 0.5)', almost(p.getComponentsAt(46.9, 17.1, T0 + 7.5 * MIN).u, 0.5));
  const c = p.getComponentsAt(46.9, 17.1, T0 + 100 * MIN);        // between 90 (s=6) and 105 (s=7): r = 2/3
  check('time: 100 min = 6 + 2/3 for u, v and gust', almost(c.u, 6 + 2 / 3) && almost(c.v, -(6 + 2 / 3) / 2) && almost(c.gust, 2 * (6 + 2 / 3)), JSON.stringify(c));
  check('time: inclusive upper bound (120 min) works', p.getComponentsAt(46.9, 17.1, T0 + 120 * MIN) && almost(p.getComponentsAt(46.9, 17.1, T0 + 120 * MIN).u, 8));
  check('time: before window (-1 ms) -> null', p.getWindAt(46.9, 17.1, T0 - 1) === null);
  check('time: after window (+120 min + 1 ms) -> null', p.getWindAt(46.9, 17.1, T0 + 120 * MIN + 1) === null);
  check('time: far outside -> null', p.getWindAt(46.9, 17.1, T0 + 5 * 3600000) === null && p.getWindAt(46.9, 17.1, T0 - 5 * 3600000) === null);
  check('time: NaN / undefined / string -> null', p.getWindAt(46.9, 17.1, NaN) === null && p.getWindAt(46.9, 17.1, undefined) === null && p.getWindAt(46.9, 17.1, '2026-12-02T10:30:00Z') === null);
  const cov = p.coverage();
  check('coverage(): from/until = first/last step, bounds = grid extent', cov.from === T0 && cov.until === T0 + 120 * MIN && cov.north === 47.0 && cov.south === 46.8 && cov.west === 17.0 && cov.east === 17.3, JSON.stringify(cov));
}

// ---------------------------------------------------------------- space bounds
{
  const p = provider(makeDoc());
  const t = T0 + 10 * MIN;
  check('bounds: all four grid corners are inside (inclusive)', [[47.0, 17.0], [47.0, 17.3], [46.8, 17.0], [46.8, 17.3]].every(([a, b]) => p.getWindAt(a, b, t) !== null));
  check('bounds: just north / south / west / east outside -> null', p.getWindAt(47.0001, 17.1, t) === null && p.getWindAt(46.7999, 17.1, t) === null && p.getWindAt(46.9, 16.9999, t) === null && p.getWindAt(46.9, 17.3001, t) === null);
  check('bounds: grid smaller than the advertised bbox -> no extrapolation between them (46.75 is in bbox, not in grid)', p.getWindAt(46.75, 17.1, t) === null);
  check('bounds: NaN / non-numeric coordinates -> null', p.getWindAt(NaN, 17.1, t) === null && p.getWindAt(46.9, undefined, t) === null && p.getWindAt('46.9', 17.1, t) === null);
  check('bounds: swapped lat/lon -> null', p.getWindAt(17.1, 46.9, t) === null);
  check('not loaded -> null and isLoaded false', WF.createMeanderProvider().getWindAt(46.9, 17.1, t) === null && !WF.createMeanderProvider().isLoaded() && WF.createMeanderProvider().coverage() === null);
}

// ---------------------------------------------------------------- units and direction
{
  const mk = (u, v) => provider(makeDoc({ fill: () => ({ u, v, gust: 150 }) })).getWindAt(46.9, 17.1, T0);
  const w = mk(0, -100);   // 10 m/s towards south = wind FROM north
  check('units: 10 m/s = 19.438 kt', almost(w.spd, 10 * KT, 1e-9), String(w.spd));
  check('units: gust 15 m/s in kt', almost(w.gust, 15 * KT, 1e-9), String(w.gust));
  check('dir: v<0 (blows to the south) = from 0° (N)', almost(w.dir, 0) || almost(w.dir, 360), String(w.dir));
  check('dir: u<0 (blows to the west) = from 90° (E)', almost(mk(-100, 0).dir, 90));
  check('dir: v>0 (blows to the north) = from 180° (S)', almost(mk(0, 100).dir, 180));
  check('dir: u>0 (blows to the east) = from 270° (W)', almost(mk(100, 0).dir, 270));
  check('dir: SW wind (u>0, v>0) = from 225°', almost(mk(70.7106781, 70.7106781).dir, 225, 1e-6), String(mk(70.7106781, 70.7106781).dir));
  const calm = mk(0, 0);
  check('calm: speed 0, dir 0, finite', calm.spd === 0 && calm.dir === 0 && calm.gust !== null);
  check('result shape: spd, dir, gust, source "meander"', Object.keys(w).sort().join() === 'dir,gust,source,spd' && w.source === 'meander');
  check('dir always in [0,360)', [[-1, -1], [1, -1], [-1, 1], [1, 1], [0.001, -100], [-0.001, -100]].every(([a, b]) => { const d = mk(a, b).dir; return d >= 0 && d < 360; }));
  // vector interpolation: opposite winds average to (near) calm, not to the mean speed
  const opp = provider(makeDoc({ fill: (s, j, i) => ({ u: i % 2 === 0 ? 100 : -100, v: 0, gust: 0 }) })).getWindAt(46.9, 17.05, T0);
  check('vector interpolation: +10 and -10 m/s u average to calm (not 10 m/s)', opp.spd < 1e-9, String(opp.spd));
  // vector across time with a 90° turn
  const turn = provider(makeDoc({ fill: (s) => (s === 0 ? { u: 0, v: -100, gust: 0 } : { u: -100, v: 0, gust: 0 }) })).getWindAt(46.9, 17.1, T0 + 7.5 * MIN);
  check('vector interpolation in time: N -> E wind halfway = from 45°, 7.07 m/s', almost(turn.dir, 45, 1e-9) && almost(turn.spd, 5 * Math.SQRT2 * KT, 1e-9), JSON.stringify(turn));
}

// ---------------------------------------------------------------- missing values
{
  const NULL = null;
  // one corner (j=1,i=1) missing for both u and v: the other three are renormalised
  const doc = makeDoc({ fill: (s, j, i) => (j === 1 && i === 1 ? { u: NULL, v: NULL, gust: NULL } : { u: 100, v: 0, gust: 100 }) });
  const p = provider(doc);
  const c = p.getComponentsAt(46.95, 17.15, T0);   // cell j0-1, i1-2: corner (1,1) missing
  check('missing corner: remaining corners renormalised (uniform 10 m/s stays 10)', c && almost(c.u, 10) && almost(c.gust, 10), JSON.stringify(c));
  check('missing node itself (point exactly on it) -> valid via neighbours of the cell, no NaN', p.getWindAt(46.9, 17.1, T0) !== null && isFinite(p.getWindAt(46.9, 17.1, T0).spd));
  // all four corners missing
  const holes = makeDoc({ fill: (s, j, i) => ((j <= 1 && i >= 1 && i <= 2) ? { u: NULL, v: NULL, gust: NULL } : { u: 100, v: 0, gust: 0 }) });
  check('all four corners missing -> null', provider(holes).getWindAt(46.95, 17.15, T0) === null);
  check('... but the neighbouring cell still works', provider(holes).getWindAt(46.85, 17.25, T0) !== null);
  // one of the two time steps missing at the point: use the other (no NaN, not null)
  const tm = makeDoc({ fill: (s, j, i) => (s === 1 ? { u: NULL, v: NULL, gust: NULL } : { u: 100, v: 0, gust: 100 }) });
  const w = provider(tm).getWindAt(46.9, 17.1, T0 + 5 * MIN);
  check('time bracket with one fully missing step -> value from the other step', w && almost(w.spd, 10 * KT), JSON.stringify(w));
  const tm2 = makeDoc({ fill: (s) => (s <= 1 ? { u: NULL, v: NULL, gust: NULL } : { u: 100, v: 0, gust: 100 }) });
  check('both bracketing steps missing -> null', provider(tm2).getWindAt(46.9, 17.1, T0 + 5 * MIN) === null);
  // gust
  const ng = provider(makeDoc({ noGust: true })).getWindAt(46.9, 17.1, T0);
  check('gust array null -> gust null, wind still returned', ng && ng.gust === null && ng.spd >= 0);
  const pg = makeDoc({ fill: (s) => ({ u: 100, v: 0, gust: s === 0 ? 150 : NULL }) });
  const g = provider(pg).getWindAt(46.9, 17.1, T0 + 5 * MIN);
  check('gust only in one of the two steps -> that gust is used', almost(g.gust, 15 * KT), String(g.gust));
  const gm = provider(makeDoc({ fill: () => ({ u: 100, v: 0, gust: NULL }) })).getWindAt(46.9, 17.1, T0);
  check('gust values all missing -> gust null', gm.gust === null);
}

// ---------------------------------------------------------------- validation (setData keeps old data on error)
{
  const good = makeDoc();
  const p = provider(good);
  const bad = (name, mut, re) => throws(name, () => { const d = JSON.parse(JSON.stringify(makeDoc())); mut(d); p.setData(d); }, re);
  bad('invalid: wrong schema', d => { d.schema = 2; }, /schema/);
  bad('invalid: latOrder', d => { d.grid.latOrder = 'south-to-north'; }, /latOrder/);
  bad('invalid: lons not increasing', d => { d.grid.lons = [17.0, 17.2, 17.1, 17.3]; }, /lons/);
  bad('invalid: lats increasing', d => { d.grid.lats = [46.8, 46.9, 47.0]; }, /lats/);
  bad('invalid: u length', d => { d.steps[2].u.pop(); }, /u: hossza/);
  bad('invalid: missing v', d => { d.steps[0].v = null; }, /u vagy v/);
  bad('invalid: time order', d => { d.steps[3].time = d.steps[1].time; }, /időlépések/);
  bad('invalid: bad time', d => { d.steps[1].time = 'nonsense'; }, /idő/);
  bad('invalid: too few steps', d => { d.steps = d.steps.slice(0, 1); }, /2 időlépés/);
  bad('invalid: scale', d => { d.scale = 0; }, /scale/);
  bad('invalid: units', d => { d.units = 'kn'; }, /units/);
  throws('invalid: null doc', () => p.setData(null), /érvénytelen/);
  check('after rejected documents the previous data is still served', p.getWindAt(46.9, 17.1, T0) !== null);
  // lead only (no time) is accepted via run + lead
  const d2 = makeDoc(); d2.steps.forEach(s => delete s.time);
  check('time derived from run + lead when "time" is absent', almost(provider(d2).coverage().until, T0 + 120 * MIN));
  // scale 100 honoured
  const d3 = makeDoc({ fill: () => ({ u: 1000, v: 0, gust: 0 }) }); d3.scale = 100;
  check('scale 100: 1000 -> 10 m/s', almost(provider(d3).getWindAt(46.9, 17.1, T0).spd, 10 * KT));
}

// ---------------------------------------------------------------- loading (fetch, url configuration)
async function loadTests() {
  const doc = makeDoc();
  const calls = [];
  const fakeFetch = (resp) => (u, init) => { calls.push([u, init]); return Promise.resolve(resp); };
  const okResp = { ok: true, status: 200, json: () => Promise.resolve(doc) };

  const p = WF.createMeanderProvider({ url: 'http://x.test/meander.json', fetch: fakeFetch(okResp) });
  await p.load();
  check('load(): fetches the configured URL and parses', calls[0][0] === 'http://x.test/meander.json' && p.isLoaded() && p.getWindAt(46.9, 17.1, T0) !== null);
  check('load(): bypasses stale browser cache (cache: no-cache)', calls[0][1] && calls[0][1].cache === 'no-cache');

  const noUrl = WF.createMeanderProvider({ fetch: fakeFetch(okResp) });
  let err = null; try { await noUrl.load(); } catch (e) { err = e; }
  check('load(): without URL rejects with a clear error', err && /URL/.test(err.message));

  ctx.BR_MEANDER_URL = 'http://global.test/m.json';
  calls.length = 0;
  await WF.createMeanderProvider({ fetch: fakeFetch(okResp) }).load();
  check('load(): falls back to the global BR_MEANDER_URL', calls[0][0] === 'http://global.test/m.json');
  delete ctx.BR_MEANDER_URL;
  calls.length = 0;
  await WF.createMeanderProvider({ url: 'http://a.test/', fetch: fakeFetch(okResp) }).load({ url: 'http://b.test/' });
  check('load({url}) overrides the configured URL', calls[0][0] === 'http://b.test/');

  // HTTP error / bad JSON keep previously loaded data
  const q = WF.createMeanderProvider({ url: 'http://x.test/', fetch: fakeFetch(okResp) });
  await q.load();
  err = null; try { await q.load({ fetch: fakeFetch({ ok: false, status: 503, json: () => Promise.resolve({}) }) }); } catch (e) { err = e; }
  check('load(): HTTP 503 rejects, lastError set, old data kept', err && /503/.test(err.message) && q.lastError() === err && q.getWindAt(46.9, 17.1, T0) !== null);
  err = null; try { await q.load({ fetch: fakeFetch({ ok: true, status: 200, json: () => Promise.resolve({ schema: 1 }) }) }); } catch (e) { err = e; }
  check('load(): invalid document rejects, old data kept', err && q.getWindAt(46.9, 17.1, T0) !== null);
  await q.load();
  check('load(): successful reload clears lastError', q.lastError() === null);

  // ageMs / attribution
  check('ageMs(): now - run', almost(q.ageMs(T0 + 3600000), 3600000));
  check('attribution() from the document', q.attribution() === 'Adatbázis: teszt');
  check('disclaimer() is null when the document has none', q.disclaimer() === null);
  const qd = WF.createMeanderProvider({ url: 'http://x.test/', fetch: fakeFetch({ ok: true, status: 200, json: () => Promise.resolve(Object.assign({}, makeDoc(), { disclaimer: 'Jogi nyilatkozat' })) }) });
  await qd.load();
  check('disclaimer() from the document', qd.disclaimer() === 'Jogi nyilatkozat');
  check('modified() is false when the document has none', q.modified() === false);
  const qm = WF.createMeanderProvider({ url: 'http://x.test/', fetch: fakeFetch({ ok: true, status: 200, json: () => Promise.resolve(Object.assign({}, makeDoc(), {
    disclaimer: 'Jogi nyilatkozat',
    modified: true,
    modifiedNote: 'Módosított adat: teszt.'
  })) }) });
  await qm.load();
  check('modified() from the document', qm.modified() === true);
  check('modifiedNote() from the document', qm.modifiedNote() === 'Módosított adat: teszt.');
  err = null; try { await qd.load({ fetch: fakeFetch({ ok: false, status: 503, json: () => Promise.resolve({}) }) }); } catch (e) { err = e; }
  check('load(): HTTP 503 error carries .status', err && err.status === 503);
  err = null; try { await qd.load({ fetch: fakeFetch({ ok: true, status: 200, json: () => Promise.resolve({ disabled: true }) }) }); } catch (e) { err = e; }
  check('load(): {disabled:true} rejects with .disabled', err && err.disabled === true);
  qd.clear();
  check('clear() drops the data (kill switch)', !qd.isLoaded() && qd.getWindAt(46.9, 17.1, T0) === null && qd.attribution() === null && qd.disclaimer() === null && qd.modified() === null && qd.modifiedNote() === null);
  qm.clear();
  check('clear() also drops modified fields', !qm.isLoaded() && qm.modified() === null && qm.modifiedNote() === null);

  // real HTTP round trip with a static copy served like `wrangler dev` would (global fetch of node)
  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(doc)); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/meander.json';
    const h = WF.createMeanderProvider({ url, fetch: (u, i) => fetch(u, i) });
    await h.load();
    check('load(): real HTTP round trip against a local static server', h.isLoaded() && almost(h.getComponentsAt(47.0, 17.3, T0).u, 3));
  } finally { server.close(); }
}

// ---------------------------------------------------------------- chain / fromFunction (hook for the fallback)
{
  const m = provider(makeDoc());
  const om = WF.fromFunction((lat, lon, tms) => ({ dir: 225, spd: 6 }), 'open-meteo');
  const fell = [];
  const both = WF.chain([m, om], { onFallback: (k, p, lat, lon, tms) => fell.push([k, p.name]) });
  const inside = both.getWindAt(46.9, 17.1, T0 + 10 * MIN);
  check('chain: inside coverage the primary (meander) answers, no fallback callback', inside.source === 'meander' && fell.length === 0);
  const outsideSpace = both.getWindAt(46.0, 17.1, T0 + 10 * MIN);
  check('chain: outside the bbox the fallback answers (source "open-meteo", gust null)', outsideSpace.source === 'open-meteo' && outsideSpace.spd === 6 && outsideSpace.dir === 225 && outsideSpace.gust === null);
  const outsideTime = both.getWindAt(46.9, 17.1, T0 + 3 * 3600000);
  check('chain: outside the 0-120 min window the fallback answers', outsideTime.source === 'open-meteo');
  check('chain: onFallback called with provider index and name', fell.length === 2 && fell[0][0] === 1 && fell[0][1] === 'open-meteo');
  check('chain: name lists providers', both.name === 'meander>open-meteo');
  const none = WF.chain([m, WF.fromFunction(() => null, 'x')]);
  check('chain: everything null -> null', none.getWindAt(46.0, 17.1, T0) === null);
  check('fromFunction passes gust through and maps falsy to null', WF.fromFunction(() => ({ spd: 1, dir: 2, gust: 3 }), 'y').getWindAt(1, 2, 3).gust === 3 && WF.fromFunction(() => null).getWindAt(1, 2, 3) === null);
  // identical call signature on both: (lat, lon, tms) -> {spd, dir}
  check('same interface: meander and fromFunction providers both expose getWindAt(lat, lon, tms)', typeof m.getWindAt === 'function' && typeof om.getWindAt === 'function' && m.getWindAt.length === 3 && om.getWindAt.length === 3);
}

// ---------------------------------------------------------------- real data smoke test (optional)
{
  const real = process.env.MEANDER_JSON || '/workspace/br-meander/dev-out/meander-real.json';
  if (fs.existsSync(real)) {
    const doc = JSON.parse(fs.readFileSync(real, 'utf8'));
    const p = provider(doc);
    const g = doc.grid, nx = g.nx;
    const s0 = doc.steps[0];
    const t0 = Date.parse(s0.time);
    // node values: pick several (j,i) nodes with valid data and compare exactly
    let exact = true, n = 0;
    for (let j = 1; j < g.ny - 1; j += 7) for (let i = 1; i < nx - 1; i += 9) {
      const idx = j * nx + i;
      if (s0.u[idx] == null || s0.v[idx] == null) continue;
      const c = p.getComponentsAt(g.lats[j], g.lons[i], t0);
      if (!c || !almost(c.u, s0.u[idx] / doc.scale, 1e-9) || !almost(c.v, s0.v[idx] / doc.scale, 1e-9)) exact = false;
      n++;
    }
    check('real data: grid nodes reproduce stored u/v exactly (' + n + ' nodes)', exact && n > 20);
    // cell centre = mean of four corners
    const j = 20, i = 25, idx = j * nx + i;
    const mean = k => (s0[k][idx] + s0[k][idx + 1] + s0[k][idx + nx] + s0[k][idx + nx + 1]) / 4 / doc.scale;
    const cc = p.getComponentsAt((g.lats[j] + g.lats[j + 1]) / 2, (g.lons[i] + g.lons[i + 1]) / 2, t0);
    check('real data: cell centre = mean of 4 corners', almost(cc.u, mean('u'), 1e-9) && almost(cc.v, mean('v'), 1e-9));
    // time midpoint
    const s1 = doc.steps[1];
    const tm = p.getComponentsAt(g.lats[j], g.lons[i], t0 + 7.5 * MIN);
    check('real data: halfway between step 0 and 1 = mean', almost(tm.u, (s0.u[idx] + s1.u[idx]) / 2 / doc.scale, 1e-9));
    // Balaton: Siófok, Keszthely, Tihany, Balatonkenese, Badacsony inside, all valid and plausible
    const places = { Siófok: [46.905, 18.05], Keszthely: [46.76, 17.25], Tihany: [46.92, 17.89], Balatonkenese: [47.03, 18.12], Badacsony: [46.79, 17.5] };
    const bad = [];
    for (const k in places) {
      const w = p.getWindAt(places[k][0], places[k][1], t0 + 40 * MIN);
      if (!w || !(w.spd >= 0 && w.spd < 60) || !(w.dir >= 0 && w.dir < 360)) bad.push(k + ':' + JSON.stringify(w));
    }
    check('real data: Balaton sites return plausible wind (0-60 kt, dir 0-360)', bad.length === 0, bad.join('; '));
    // every point of a 50x50 lake raster is non-null across the whole window
    let nulls = 0, cnt = 0;
    for (let a = 0; a <= 50; a++) for (let b = 0; b <= 50; b++) for (const dt of [0, 33, 77, 120]) {
      cnt++;
      if (!p.getWindAt(46.72 + 0.34 * a / 50, 17.2 + 0.95 * b / 50, t0 + dt * MIN)) nulls++;
    }
    check('real data: no nulls over the lake box at 0/33/77/120 min (' + cnt + ' samples)', nulls === 0, nulls + ' nulls');
    console.log('  real run ' + doc.runId + ': Siófok ' + (() => { const w = p.getWindAt(46.905, 18.05, t0 + 40 * MIN); return w.spd.toFixed(1) + ' kt from ' + w.dir.toFixed(0) + '°, gust ' + (w.gust == null ? '-' : w.gust.toFixed(1)); })());
    // performance (informational, generous bound)
    const tt = Date.now();
    let acc = 0;
    for (let k = 0; k < 300000; k++) acc += p.getWindAt(46.72 + 0.34 * ((k * 7919) % 1000) / 1000, 17.2 + 0.95 * ((k * 104729) % 1000) / 1000, t0 + ((k * 31) % 7200) * 1000).spd;
    const ms = Date.now() - tt;
    check('real data: 300k getWindAt calls in ' + ms + ' ms (< 3000 ms)', ms < 3000 && acc > 0, ms + ' ms');
  } else {
    console.log('skip real-data smoke test (no ' + real + ')');
  }
}


// ---------------------------------------------------------------- source helpers (NSC-15)
{
  check('sourceLabel HU: obs/meander/forecast', WF.sourceLabel('obs') === 'mért' && WF.sourceLabel('meander') === 'MEANDER' && WF.sourceLabel('forecast') === 'előrejelzés');
  check('sourceLabel EN', WF.sourceLabel('obs', 'en') === 'measured' && WF.sourceLabel('forecast', 'en') === 'forecast');
  check('sourceColor: obs and meander are fixed, forecast uses fallback', WF.sourceColor('obs') === '#94a3b8' && WF.sourceColor('meander') === '#10b981' && WF.sourceColor('forecast', '#3b82f6') === '#3b82f6');
  check('sourceDash: obs dotted, meander dashed, forecast solid', WF.sourceDash('obs') === '3 6' && WF.sourceDash('meander') === '8 6' && WF.sourceDash('forecast') === null);
  const segs = [
    { src: 'obs', t: 0 },
    { src: 'obs', t: 0.1 },
    { src: 'meander', t: 0.2 },
    { src: 'meander', t: 0.8 },
    { src: 'forecast', t: 1.6 }
  ];
  const runs = WF.sourceRuns(segs, 3);
  check('sourceRuns merges contiguous sources and uses totalTime as last end',
    runs.length === 3 && runs[0].src === 'obs' && runs[0].n === 2 && runs[0].t0 === 0 && runs[0].t1 === 0.2
    && runs[1].src === 'meander' && runs[1].t0 === 0.2 && runs[1].t1 === 1.6
    && runs[2].src === 'forecast' && runs[2].t0 === 1.6 && runs[2].t1 === 3);
  check('sourceRuns: empty input', WF.sourceRuns([]).length === 0 && WF.sourceRuns(null).length === 0);
}

loadTests().then(() => {
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) {
    errors.forEach(e => console.log(' -', e));
    process.exit(1);
  }
}).catch(e => { console.log('FATAL', e); process.exit(1); });

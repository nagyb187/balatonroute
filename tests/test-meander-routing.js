#!/usr/bin/env node
// NSC-14: MEANDER bekötése az izokrón-útvonaltervező szélkeresésébe.
//
//   node tests/test-meander-routing.js                 futtatás (egységtesztek + headless Chrome)
//   node tests/test-meander-routing.js --update-golden [REF]
//                                                      az arany-fixture újragenerálása a REF (alap: 88ca385,
//                                                      a MEANDER előtti main) index.html-jéből
//
// A) Node egységtesztek: composeMeanderWind / meanderCoverage (tartalék, elavult, folytonosság).
// B) Chrome (valódi index.html): regresszió a MEANDER nélküli main ellen rögzített útvonalakon
//    (kikapcsolva, elavultan, betöltési hibánál pontosan ugyanaz), tartalék bbox-on / időn kívül,
//    folytonosság a valódi getWindAt-ban, szakaszonkénti forrás.
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const GOLDEN = path.join(__dirname, 'fixtures', 'meander-routing-golden.json');
const BASE_REF_DEFAULT = '88ca385'; // a MEANDER-integráció előtti main
const REAL_JSON = process.env.MEANDER_JSON || '/workspace/br-meander/dev-out/meander-real.json';
const MIN = 60000;
const NOW = Date.parse('2026-12-02T10:40:00.000Z'); // a futás (10:00Z) 40 perces
const KT = 1 / 0.514444;

let passed = 0, failed = 0;
function ok(name, extra) { passed++; console.log('ok  ', name + (extra ? '  [' + extra + ']' : '')); }
function bad(name, msg) { failed++; console.log('FAIL', name, msg || ''); }
function check(name, cond, detail) { if (cond) ok(name, cond === true ? '' : ''); else bad(name, detail); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function angDiff(a, b) { return Math.abs(((a - b + 540) % 360) - 180); }

// ------------------------------------------------------------------ A) Node egységtesztek
const wfCtx = { console, Promise, setTimeout };
vm.createContext(wfCtx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'wind-field.js'), 'utf8'), wfCtx);
const WF = wfCtx.BalatonWindField;

const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const blendSrc = html.match(/function blendWind\(a, b, wA\) \{[\s\S]*?\n    \}\n/);
if (!blendSrc) throw new Error('blendWind nem található az index.html-ben');
const blendCtx = {};
vm.createContext(blendCtx);
vm.runInContext(blendSrc[0] + '\nthis.blendWind = blendWind;', blendCtx);
const blendWind = blendCtx.blendWind;

const clockSrc = html.match(/function formatMeanderRunClock\(runId, runIso\) \{[\s\S]*?\n    function meanderFcStatusTextFrom\(opts\) \{[\s\S]*?\n    \}/);
if (!clockSrc) throw new Error('formatMeanderRunClock / meanderFcStatusTextFrom nem található az index.html-ben');
const clockCtx = {};
vm.createContext(clockCtx);
vm.runInContext(clockSrc[0] + '\nthis.formatMeanderRunClock = formatMeanderRunClock; this.meanderRunLabel = meanderRunLabel; this.formatMeanderClockMs = formatMeanderClockMs; this.meanderFcStatusTextFrom = meanderFcStatusTextFrom;', clockCtx);

function unitTests() {
  console.log('--- A) egységtesztek');
  check('futásóra: 07:00 UTC télen = 08:00 Budapest', clockCtx.formatMeanderRunClock('20261204_0700') === '08:00');
  check('futásóra: run ISO mezőből is', clockCtx.formatMeanderRunClock(null, '2026-12-04T07:00:00.000Z') === '08:00');
  check('futásóra: 07:00 UTC nyáron = 09:00 Budapest', clockCtx.formatMeanderRunClock('20260704_0700') === '09:00');
  check('futásfelirat helyi idővel', clockCtx.meanderRunLabel('20261204_0700') === 'Legutóbbi MEANDER-futás: 08:00 (frissül óránként)');
  check('futásfelirat üres adatnál üres', clockCtx.meanderRunLabel('', null) === '');
  const fcSt = (o) => clockCtx.meanderFcStatusTextFrom(o);
  const fcWin = {
    url: 'https://example.test/meander.json', loaded: true, usable: true,
    runId: '20261204_0800', run: '2026-12-04T08:00:00.000Z',
    from: Date.parse('2026-12-04T08:00:00Z'), until: Date.parse('2026-12-04T10:00:00Z')
  };
  check('fcStatus: használható ablak Budapest szerint', fcSt(fcWin) === 'MEANDER: 09:00–11:00 (HungaroMet, óránként frissül)');
  check('fcStatus: ki van kapcsolva', fcSt({ url: '' }) === 'MEANDER: ki van kapcsolva.');
  check('fcStatus: nincs adat', fcSt({ url: 'https://example.test/meander.json', loaded: false }) === 'MEANDER: most nem elérhető.');
  check('fcStatus: elavult, ablakkal', fcSt(Object.assign({}, fcWin, { usable: false })) === 'MEANDER: az adat elavult (09:00–11:00).');
  const howto = fs.readFileSync(path.join(ROOT, 'howto.html'), 'utf8');
  check('howto: 10 perces belső vs óránkénti nyílt adat',
    /A met\.hu belső rendszere tízpercenként készít új analízist, a nyílt adatportál viszont csak óránként közli, ezért a tervező is óránként frissül\./.test(howto));

  const cover = { from: Date.parse('2026-12-02T10:00:00Z'), until: Date.parse('2026-12-02T12:00:00Z') };
  const obs = { spd: 12, dir: 200 };
  const m = { spd: 8, dir: 250 };
  const base = (hours) => {
    const wObs = Math.max(0, 1 - hours / 2);
    const w = blendWind(obs, { spd: 6, dir: 300 }, wObs);
    w.srcW = { obs: wObs, fc: 1 - wObs };
    return w;
  };
  const startMs = NOW;
  const at = (tms, extra) => WF.composeMeanderWind(Object.assign({
    m, cover, tms, startMs, obs, base: base(Math.max(0, (tms - startMs) / 3600000))
  }, extra || {}));

  // t0: a mérés a horgony
  let w = at(startMs);
  check('t0: a mérés a horgony (spd/dir egyezik)', almostW(w, obs) && w.src === 'obs', JSON.stringify(w));
  // horgony után a MEANDER
  w = at(startMs + 40 * MIN);
  check('horgony után tiszta MEANDER', almostW(w, m) && w.src === 'meander' && w.srcW.obs === 0, JSON.stringify(w));
  // az ablak vége: tartalék (mérés/előrejelzés keverék)
  const endBase = base((cover.until - startMs) / 3600000);
  w = at(cover.until);
  check('az ablak végén pontosan a tartalék', almostW(w, endBase), JSON.stringify(w) + ' vs ' + JSON.stringify(endBase));
  // forrássúlyok összege 1
  let sumOk = true;
  for (let t = startMs; t <= cover.until + 10 * MIN; t += MIN) {
    const r = at(t);
    const s = r.srcW.obs + r.srcW.meander + r.srcW.fc + (r.srcW['default'] || 0);
    if (Math.abs(s - 1) > 1e-9) sumOk = false;
  }
  check('a forrássúlyok összege mindenhol 1', sumOk);

  // folytonosság: percenkénti seprés a teljes úton (t0 → ablak vége + 30 perc), nincs ugrás
  const maxStep = sweep((t) => at(t), startMs, cover.until, MIN);
  check('folytonosság (1 perces léptékben max ugrás < 0,3 kt és < 2,5°)', maxStep.spd < 0.3 && maxStep.dir < 2.5,
    'max ' + maxStep.spd.toFixed(3) + ' kt, ' + maxStep.dir.toFixed(2) + '°');
  console.log('      max percenkénti változás: ' + maxStep.spd.toFixed(3) + ' kt, ' + maxStep.dir.toFixed(2) + '°');
  // a teszt "foga": keverés nélkül (anchor=0, edge=0) lenne ugrás
  const hard = sweep((t) => at(t, { anchorHours: 0, edgeHours: 0 }), startMs, cover.until + 5 * MIN, MIN);
  check('keverés nélkül mérhető ugrás lenne (a teszt érzékeny)', hard.spd > 2 || hard.dir > 20,
    'max ' + hard.spd.toFixed(2) + ' kt, ' + hard.dir.toFixed(1) + '°');

  // az útvonal az ablak előtt indul -> belépő keverés (nincs ugrás a futás kezdeténél)
  const early = (t) => WF.composeMeanderWind({
    m, cover, tms: t, startMs: cover.from - 30 * MIN, obs: null,
    base: Object.assign({ spd: 5, dir: 100 }, { srcW: { fc: 1 } })
  });
  const e0 = early(cover.from);
  check('ablak előtti indulás: a MEANDER belépésénél a tartalék', almostW(e0, { spd: 5, dir: 100 }) && e0.src === 'forecast', JSON.stringify(e0));
  const eMax = sweep(early, cover.from - 10 * MIN, cover.from + 30 * MIN, MIN);
  check('ablak előtti indulás: folytonos', eMax.spd < 0.3 && eMax.dir <= 5.1, JSON.stringify(eMax));

  // nincs mérés (jövőbeli indulás / mérés ki): a MEANDER rögtön, a végén keverés
  const noObs = WF.composeMeanderWind({ m, cover, tms: startMs, startMs, obs: null, base: Object.assign({ spd: 5, dir: 100 }, { srcW: { fc: 1 } }) });
  check('mérés nélkül a MEANDER t0-tól', almostW(noObs, m) && noObs.src === 'meander');

  // majdnem ellentétes irányok: a rövid íves keverés korlátos sebességgel fordul, a vektoros átlag ugrik
  const opp = (blend) => (t) => WF.composeMeanderWind({
    m: { spd: 5, dir: 80 }, cover, tms: t, startMs, obs: null,
    base: { spd: 5, dir: 255, srcW: { fc: 1 } }, blend
  });
  const arcSw = sweep(opp(undefined), cover.until - 40 * MIN, cover.until, MIN);
  const vecSw = sweep(opp(blendWind), cover.until - 40 * MIN, cover.until, MIN);
  check('ellentétes irányoknál a rövid ív korlátos (<= 6,2°/perc)', arcSw.dir <= 6.2, arcSw.dir.toFixed(2));
  check('(összehasonlítás) a vektoros átlag ugyanott sokkal gyorsabban fordulna', vecSw.dir > 3 * arcSw.dir, vecSw.dir.toFixed(1) + '° vs ' + arcSw.dir.toFixed(2) + '°');
  const ab = WF.arcBlend({ spd: 10, dir: 350 }, { spd: 20, dir: 10 }, 0.5);
  check('arcBlend: 350° és 10° között 0° (nem 180°)', almostW(ab, { spd: 15, dir: 0 }), JSON.stringify(ab));

  // meanderCoverage: tartalék feltételek
  const fake = (loaded, runMs) => ({
    isLoaded: () => loaded, ageMs: (n) => loaded ? n - runMs : null,
    coverage: () => ({ from: runMs, until: runMs + 120 * MIN })
  });
  const run0 = Date.parse('2026-12-02T10:00:00Z');
  check('coverage: nincs provider -> null', WF.meanderCoverage(null, NOW) === null);
  check('coverage: nincs betöltve -> null', WF.meanderCoverage(fake(false, run0), NOW) === null);
  check('coverage: friss (40 perc) -> van', !!WF.meanderCoverage(fake(true, run0), run0 + 40 * MIN));
  check('coverage: 90 perc még használható', !!WF.meanderCoverage(fake(true, run0), run0 + 90 * MIN));
  check('coverage: 91 perc elavult -> null', WF.meanderCoverage(fake(true, run0), run0 + 91 * MIN) === null);
  check('coverage: jövőbeli (negatív kor) futás nem elavult', !!WF.meanderCoverage(fake(true, run0), run0 - MIN));
  check('coverage: ismeretlen kor -> null', WF.meanderCoverage({ isLoaded: () => true, ageMs: () => null, coverage: () => ({}) }, NOW) === null);

  // a provider bbox-on / időn kívül null-t ad (a hívó erre a régi logikára esik vissza)
  if (fs.existsSync(REAL_JSON)) {
    const p = WF.createMeanderProvider({ url: 'x' });
    p.setData(JSON.parse(fs.readFileSync(REAL_JSON, 'utf8')));
    check('provider: Balaton közepén van adat', !!p.getWindAt(46.9, 17.8, NOW));
    check('provider: bbox-on kívül (Budapest) null', p.getWindAt(47.5, 19.04, NOW) === null);
    check('provider: időn kívül (+3 óra) null', p.getWindAt(46.9, 17.8, NOW + 3 * 3600000) === null);
  }
}
function almostW(a, b) { return Math.abs(a.spd - b.spd) < 1e-9 && angDiff(a.dir, b.dir) < 1e-6; }
function sweep(fn, t0, t1, step) {
  let prev = fn(t0), mx = { spd: 0, dir: 0 };
  for (let t = t0 + step; t <= t1; t += step) {
    const w = fn(t);
    mx.spd = Math.max(mx.spd, Math.abs(w.spd - prev.spd));
    mx.dir = Math.max(mx.dir, angDiff(w.dir, prev.dir));
    prev = w;
  }
  return mx;
}

// ------------------------------------------------------------------ B) Chrome
function serve(dir, extra) {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.webmanifest': 'application/json' };
  const srv = http.createServer((req, res) => {
    const u = decodeURIComponent(req.url.split('?')[0]);
    if (extra && extra[u] != null) {
      let e = extra[u];
      if (typeof e === 'function') e = e();
      if (typeof e === 'string') e = { status: 200, body: e };
      res.writeHead(e.status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      return res.end(e.body);
    }
    const f = path.join(dir, u === '/' ? 'index.html' : u);
    if (!f.startsWith(dir) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('nf'); }
    res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream' });
    res.end(fs.readFileSync(f));
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port })));
}

async function startChrome() {
  const dbg = 9400 + Math.floor(Math.random() * 400);
  const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'br-chrome-'));
  const proc = spawn('google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--user-data-dir=' + udd, '--remote-debugging-port=' + dbg, '--window-size=1200,900', 'about:blank'], { stdio: 'ignore' });
  let tabs = null;
  for (let i = 0; i < 60 && !tabs; i++) {
    try { const r = await fetch(`http://127.0.0.1:${dbg}/json`); if (r.ok) tabs = await r.json(); } catch (e) {}
    if (!tabs) await sleep(200);
  }
  if (!tabs) throw new Error('Chrome nem indult');
  const page = tabs.find(t => t.type === 'page') || tabs[0];
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pend = {}; const errs = [];
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pend[d.id]) { pend[d.id](d); delete pend[d.id]; }
    if (d.method === 'Runtime.exceptionThrown') errs.push('EXC ' + String((d.params.exceptionDetails.exception && d.params.exceptionDetails.exception.description) || d.params.exceptionDetails.text).split('\n')[0]);
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const i = ++id; pend[i] = res; ws.send(JSON.stringify({ id: i, method, params }));
    setTimeout(() => { if (pend[i]) { delete pend[i]; rej(new Error('CDP timeout ' + method)); } }, 180000);
  });
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.alert = m => { (window.__alerts = window.__alerts || []).push(String(m)); };
    window.__NOW = ${NOW};
    const __realNow = Date.now.bind(Date);
    Date.now = () => (window.__NOW != null ? window.__NOW : __realNow());
    try { window.BR_MEANDER_URL = sessionStorage.getItem('t_url') || ''; } catch (e) { window.BR_MEANDER_URL = ''; }
  ` });
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) { const d = r.result.exceptionDetails; throw new Error((d.exception && (d.exception.description || d.exception.value)) || d.text); }
    return r.result.result.value;
  };
  const close = () => { try { ws.close(); } catch (e) {} proc.kill('SIGKILL'); };
  return { ev, send, errs, close };
}

async function openPage(chrome, base, meanderUrl, waitMeander) {
  await chrome.send('Page.navigate', { url: 'about:blank' });
  await sleep(100);
  await chrome.send('Page.navigate', { url: base + '/' });
  // sessionStorage csak azonos origin alatt: első betöltés után beállítjuk, majd újratöltjük
  for (let i = 0; i < 100; i++) { if (await chrome.ev(`document.readyState`) === 'complete') break; await sleep(100); }
  await chrome.ev(`sessionStorage.setItem('t_url', ${JSON.stringify(meanderUrl || '')}); 1`);
  await chrome.send('Page.reload');
  await sleep(300);
  for (let i = 0; i < 100; i++) { if (await chrome.ev(`document.readyState`) === 'complete' && await chrome.ev(`typeof isochroneRoute`) === 'function') break; await sleep(100); }
  if (waitMeander) {
    for (let i = 0; i < 50; i++) { if (await chrome.ev(`!!(window.meanderProviderReady || (typeof meanderProvider !== 'undefined' && meanderProvider && meanderProvider.isLoaded()))`)) break; await sleep(100); }
  } else await sleep(600);
}

// Rögzített szélkörnyezet: szintetikus (determinisztikus) előrejelzés és állomásmérések.
const SETUP = `
  (function () {
    const grid = [];
    for (const la of [46.72, 46.85, 46.98, 47.05]) for (const lo of [17.2, 17.5, 17.8, 18.1]) grid.push([la, lo]);
    const t0 = ${NOW} - 3 * 3600000;
    const times = []; for (let h = 0; h <= 60; h++) times.push(t0 + h * 3600000);
    const points = grid.map(([lat, lon], k) => ({
      lat, lon, times,
      spd: times.map((t, h) => 9 + 4 * Math.sin(h / 5 + k * 0.3) + (lon - 17.6) * 2),
      dir: times.map((t, h) => (235 + 40 * Math.sin(h / 7 + k * 0.2) + (lat - 46.9) * 60 + 360) % 360)
    }));
    window.__fc = { model: 'TESZT', fetched: ${NOW}, points, from: times[0], until: times[times.length - 1], days: 3, runMs: ${NOW} - 3600000, runLabel: 'teszt' };
    const st = {};
    const names = Object.keys(stationCoords);
    names.forEach((n, i) => { st[n] = { avg_kt: 14 + (i % 4), direction: 215 + (i * 7) % 40, avg_kmh: 26, gust_kmh: 34 }; });
    window.__stations = st;
    return true;
  })()`;

function runRouteExpr(from, to, o) {
  return `(async () => {
    window._routeStartMs = ${o.startMs != null ? o.startMs : NOW};
    window._allowObs = ${o.allowObs !== false};
    window._blendHours = ${o.blendH != null ? o.blendH : 2};
    window._nowcastMode = ${JSON.stringify(o.mode || 'station')};
    window._meanderOnly = ${!!o.meanderOnly};
    allStations = ${o.allowObs === false ? '{}' : 'window.__stations'};
    activeForecast = ${o.meanderOnly ? 'null' : 'window.__fc'};
    const polar = polars[document.getElementById('boat').value];
    const r = isochroneRoute(presets['${from}'], presets['${to}'], polar, false);
    return JSON.stringify({ path: r.path, totalNM: r.totalNM, totalTime: r.totalTime, ok: r.ok, partial: r.partial,
      distLeftNM: r.distLeftNM, horizonH: r.horizonH, nodes: r.nodes, isos: r.isos, seg: r.windSegments || null });
  })()`;
}

const CASES = [
  { id: 'rajt-keszthely-obs-2h', from: 'szolo_rajt', to: 'szolo_keszthely', o: { allowObs: true, blendH: 2 } },
  { id: 'keszthely-aliga-obs-1h', from: 'szolo_keszthely', to: 'szolo_aliga', o: { allowObs: true, blendH: 1 } },
  { id: 'fured-almadi-forecast-only', from: 'fured', to: 'szolo_almadi', o: { allowObs: false, blendH: 2 } },
  { id: 'rajt-aliga-obs-0h', from: 'szolo_rajt', to: 'szolo_aliga', o: { allowObs: true, blendH: 0 } },
];

async function runCases(chrome, mode) {
  await chrome.ev(SETUP);
  const out = {};
  for (const c of CASES) {
    const r = JSON.parse(await chrome.ev(runRouteExpr(c.from, c.to, Object.assign({}, c.o, { mode: mode || 'station' }))));
    out[c.id] = r;
  }
  return out;
}
function core(r) { const { seg, ...rest } = r; return rest; }

async function updateGolden(ref) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'br-base-'));
  execFileSync('sh', ['-c', `git -C ${JSON.stringify(ROOT)} archive ${ref} | tar -x -C ${JSON.stringify(tmp)}`]);
  const { srv, port } = await serve(tmp);
  const chrome = await startChrome();
  try {
    await openPage(chrome, 'http://127.0.0.1:' + port, '', false);
    const res = await runCases(chrome, 'meander');
    const commit = execFileSync('git', ['-C', ROOT, 'rev-parse', '--short', ref]).toString().trim();
    const outObj = { generatedFrom: commit, note: 'MEANDER nélküli index.html (main) kimenete a CASES útvonalakon, NOW=' + new Date(NOW).toISOString(), cases: {} };
    for (const k in res) outObj.cases[k] = core(res[k]);
    fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
    fs.writeFileSync(GOLDEN, JSON.stringify(outObj));
    console.log('golden írva:', GOLDEN, 'ref', commit, Object.keys(res).map(k => k + ' ' + res[k].totalTime.toFixed(3) + ' h / ' + res[k].path.length + ' pont').join('; '));
  } finally { chrome.close(); srv.close(); }
}

async function chromeTests() {
  console.log('--- B) Chrome (valódi index.html)');
  if (!fs.existsSync(GOLDEN)) { bad('golden fixture hiányzik', GOLDEN); return; }
  const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));
  const realJson = fs.existsSync(REAL_JSON) ? fs.readFileSync(REAL_JSON, 'utf8') : null;
  const DISCLAIMER = 'Teszt jogi nyilatkozat: a származtatott adat tájékoztató jellegű.';
  let switchMode = 'on';
  const MODIFIED_NOTE = 'Módosított adat: teszt (NSC-15).';
  const withDisc = realJson ? JSON.stringify(Object.assign(JSON.parse(realJson), { disclaimer: DISCLAIMER, modified: true, modifiedNote: MODIFIED_NOTE })) : null;
  const extra = {
    '/_t/broken.json': '{"schema": 99}',
    '/_t/disabled.json': '{"disabled": true}',
    '/_t/unavailable.json': { status: 503, body: '{"error":"no MEANDER data yet"}' },
    '/_t/switch.json': () => switchMode === 'on' ? { status: 200, body: withDisc } : { status: 503, body: '{"error":"disabled"}' }
  };
  if (realJson) extra['/_t/meander.json'] = realJson;
  const { srv, port } = await serve(ROOT, extra);
  const base = 'http://127.0.0.1:' + port;
  const chrome = await startChrome();
  try {
    // 1) kikapcsolva (BR_MEANDER_URL üres) = main
    await openPage(chrome, base, '', false);
    check('kikapcsolva: nincs provider', await chrome.ev(`meanderProvider === null`));
    let res = await runCases(chrome, 'meander');
    for (const c of CASES) {
      const same = JSON.stringify(core(res[c.id])) === JSON.stringify(golden.cases[c.id]);
      check('regresszió (kikapcsolva) azonos a main-nel: ' + c.id, same, same ? '' : 'eltér');
      const segs = res[c.id].seg;
      check('windSegments elérhető és nem MEANDER: ' + c.id, Array.isArray(segs) && segs.length === res[c.id].path.length - 1 && segs.every(s => s.src && s.src !== 'meander'));
    }
    check('kikapcsolva: az első szakasz forrása a mérés (obs) a mérős esetben', res[CASES[0].id].seg[0].src === 'obs');

    if (!realJson) { bad('valós MEANDER JSON hiányzik, a bekapcsolt tesztek kihagyva', REAL_JSON); return; }

    // 2) bekapcsolva, de a futás elavult (100 perces) -> pontosan main
    await openPage(chrome, base, '/_t/meander.json', true);
    check('betöltve: a provider él', await chrome.ev(`meanderProvider.isLoaded()`));
    await chrome.ev(`window.__NOW = ${Date.parse('2026-12-02T10:00:00Z') + 100 * MIN}; 1`);
    await chrome.ev(SETUP);
    // a SETUP fix NOW-hoz kötött előrejelzése miatt itt csak a getWindAt-egyezést nézzük pontonként
    const stale = JSON.parse(await chrome.ev(`(() => {
      window._routeStartMs = window.__NOW; window._allowObs = true; window._blendHours = 2; window._nowcastMode = 'meander';
      allStations = window.__stations; activeForecast = window.__fc;
      let diff = 0, n = 0, srcs = {};
      for (let k = 0; k < 40; k++) {
        const la = 46.7 + k * 0.009, lo = 17.2 + k * 0.025, t = window.__NOW + k * 150000;
        const a = getWindAt(la, lo, t), b = getWindAtBase(la, lo, t);
        if (a.spd !== b.spd || a.dir !== b.dir) diff++;
        srcs[a.src] = (srcs[a.src] || 0) + 1; n++;
      }
      return JSON.stringify({ diff, n, srcs, age: meanderProvider.ageMs() });
    })()`));
    check('elavult futás (100 perc), meander mód: getWindAt == régi logika minden mintán', stale.diff === 0 && !stale.srcs.meander, JSON.stringify(stale));

    // 3) betöltési hiba (rossz schema) -> provider null, régi logika, útvonal == golden
    await openPage(chrome, base, '/_t/broken.json', false);
    await sleep(500);
    check('rossz MEANDER JSON: nincs provider', await chrome.ev(`meanderProvider === null`));
    res = await runCases(chrome, 'meander');
    let allSame = CASES.every(c => JSON.stringify(core(res[c.id])) === JSON.stringify(golden.cases[c.id]));
    check('betöltési hiba: az útvonalak azonosak a main-nel', allSame);
    await openPage(chrome, base, '/_t/missing404.json', false);
    await sleep(500);
    res = await runCases(chrome, 'meander');
    allSame = CASES.every(c => JSON.stringify(core(res[c.id])) === JSON.stringify(golden.cases[c.id]));
    check('404 a MEANDER URL-en: az útvonalak azonosak a main-nel', allSame);

    // 3b) kill switch: 503 / disabled -> csendben a régi működés
    for (const u of ['/_t/unavailable.json', '/_t/disabled.json']) {
      await openPage(chrome, base, u, false);
      await sleep(500);
      check('kill switch (' + u + '): nincs provider, nincs info', await chrome.ev(`meanderProvider === null && getMeanderInfo() === null`));
      res = await runCases(chrome, 'meander');
      check('kill switch (' + u + '): az útvonalak azonosak a main-nel', CASES.every(c => JSON.stringify(core(res[c.id])) === JSON.stringify(golden.cases[c.id])));
    }
    check('kill switch: a 503/disabled nem dob oldal-hibát', chrome.errs.length === 0, chrome.errs.join(' | '));
    if (realJson) {
      // működő Worker, majd kikapcsolják: a betöltött adat is eldobódik a következő frissítésnél
      await openPage(chrome, base, '/_t/switch.json', true);
      let info = JSON.parse(await chrome.ev(`JSON.stringify(getMeanderInfo())`));
      check('attribution() elérhető', info && /Meteorológiai Adattár, HungaroMet/.test(info.attribution), JSON.stringify(info));
      check('disclaimer elérhető a JSON-ból', info && info.disclaimer === DISCLAIMER, JSON.stringify(info));
      check('modified és modifiedNote elérhető a JSON-ból', info && info.modified === true && info.modifiedNote === MODIFIED_NOTE, JSON.stringify(info));
      check('getMeanderInfo: run azonosító', info && info.runId === '20261202_1000');
      check('getMeanderInfo: érvényességi idő', info && Number.isFinite(info.from) && Number.isFinite(info.until) && info.until > info.from, JSON.stringify(info));
      switchMode = 'off';
      await chrome.ev(`(async () => { meanderLoadedAt = 0; await ensureMeanderFresh(); return 1; })()`);
      check('kill switch menet közben (503 a frissítésnél): a provider eldobva', await chrome.ev(`meanderProvider === null && getMeanderInfo() === null`));
      await chrome.ev(SETUP);
      res = await runCases(chrome, 'meander');
      check('kill switch menet közben: az útvonalak azonosak a main-nel', CASES.every(c => JSON.stringify(core(res[c.id])) === JSON.stringify(golden.cases[c.id])));
      switchMode = 'on';
      // átmeneti hálózati hiba (nem 503): a friss adat marad
      await openPage(chrome, base, '/_t/switch.json', true);
      await chrome.ev(`(async () => { window.fetch = () => Promise.reject(new Error('offline')); meanderLoadedAt = 0; await ensureMeanderFresh(); return 1; })()`);
      check('átmeneti hálózati hiba: a friss adat marad', await chrome.ev(`!!(meanderProvider && meanderProvider.isLoaded())`));
    }

    // 4) friss MEANDER, valódi adat
    await openPage(chrome, base, '/_t/meander.json', true);
    await chrome.ev(`window.__NOW = ${NOW}; 1`);
    const st = await runCases(chrome, 'station');
    check('station mód (alap) friss MEANDER mellett is pontosan a main', CASES.every(c => JSON.stringify(core(st[c.id])) === JSON.stringify(golden.cases[c.id])));
    const on = await runCases(chrome, 'meander');
    const k0 = CASES[0].id;
    const segs = on[k0].seg;
    check('bekapcsolva: az első szakasz a mérés (t0-horgony)', segs[0].src === 'obs', segs[0].src);
    check('bekapcsolva: van MEANDER-es szakasz', segs.some(s => s.src === 'meander'), JSON.stringify(segs.map(s => s.src)));
    check('bekapcsolva: az ablak után előrejelzés', segs.some(s => s.src === 'forecast'));
    const order = segs.map(s => s.src).join(',');
    check('szakaszforrások sorrendje: obs -> meander -> forecast', /^(obs,)*(meander,)*(forecast,?)*$/.test(order + ','), order);
    let anyDiff = false;
    for (const c of CASES) if (JSON.stringify(core(on[c.id])) !== JSON.stringify(golden.cases[c.id])) anyDiff = true;
    check('bekapcsolva: legalább egy útvonal eltér (a MEANDER számít)', anyDiff);

    // 5) tartalék bbox-on és időn kívül (valódi getWindAt)
    const fb = JSON.parse(await chrome.ev(`(() => {
      window._routeStartMs = ${NOW}; window._allowObs = true; window._blendHours = 2; window._nowcastMode = 'meander';
      allStations = window.__stations; activeForecast = window.__fc;
      const cmp = (la, lo, t) => { const a = getWindAt(la, lo, t), b = getWindAtBase(la, lo, t, { noObs: true }); return { same: a.spd === b.spd && a.dir === b.dir, src: a.src }; };
      return JSON.stringify({
        bboxOut: cmp(47.5, 17.5, ${NOW} + 20 * 60000),
        bboxOutW: cmp(46.9, 16.8, ${NOW} + 20 * 60000),
        timeOut: cmp(46.9, 17.8, ${NOW} + 3 * 3600000),
        inside: cmp(46.9, 17.8, ${NOW} + 20 * 60000)
      });
    })()`));
    check('bbox-on kívül (É) tartalék == tiszta előrejelzés', fb.bboxOut.same && fb.bboxOut.src !== 'meander', JSON.stringify(fb.bboxOut));
    check('bbox-on kívül (Ny) tartalék == tiszta előrejelzés', fb.bboxOutW.same && fb.bboxOutW.src !== 'meander', JSON.stringify(fb.bboxOutW));
    check('időn kívül (+3 óra) tartalék == tiszta előrejelzés', fb.timeOut.same && fb.timeOut.src !== 'meander', JSON.stringify(fb.timeOut));
    check('bbox-on belül, ablakban MEANDER van', fb.inside.src === 'meander' || fb.inside.src === 'obs', JSON.stringify(fb.inside));

    // 6) folytonosság a valódi getWindAt-ban (állópont és "mozgó hajó" mintavétel), percenkénti seprés
    const sw = JSON.parse(await chrome.ev(`(() => {
      window._routeStartMs = ${NOW}; window._allowObs = true; window._blendHours = 2; window._nowcastMode = 'meander';
      allStations = window.__stations; activeForecast = window.__fc;
      const res = [];
      const pts = [[46.95, 17.9], [46.80, 17.5], [47.00, 18.10], [46.76, 17.27]];
      const modes = [{ obs: true }, { obs: false }];
      for (const md of modes) for (const p of pts) {
        window._allowObs = md.obs;
        let prev = null, mxS = 0, mxD = 0, srcSeq = [];
        for (let m = 0; m <= 200; m++) {
          const t = ${NOW} + m * 60000;
          const w = getWindAt(p[0], p[1], t);
          if (!srcSeq.length || srcSeq[srcSeq.length - 1] !== w.src) srcSeq.push(w.src);
          if (prev) { mxS = Math.max(mxS, Math.abs(w.spd - prev.spd)); mxD = Math.max(mxD, Math.abs(((w.dir - prev.dir + 540) % 360) - 180)); }
          prev = w;
        }
        res.push({ obs: md.obs, p, mxS, mxD, srcSeq });
      }
      return JSON.stringify(res);
    })()`));
    for (const r of sw) {
      const label = 'folytonosság valódi getWindAt-ban (' + (r.obs ? 'mérés+' : 'mérés nélkül, ') + r.p.join(',') + ')';
      check(label, r.mxS < 0.6 && r.mxD < 8, 'max ' + r.mxS.toFixed(3) + ' kt/perc, ' + r.mxD.toFixed(2) + '°/perc; források: ' + r.srcSeq.join('>'));
      console.log('      ' + r.srcSeq.join(' > ') + '  max ' + r.mxS.toFixed(3) + ' kt/perc, ' + r.mxD.toFixed(2) + '°/perc');
    }
    // 7) a három indulási mód (nowcastMode) és az önálló MEANDER-forrás, friss MEANDER mellett
    await chrome.ev(`window.__NOW = ${NOW}; 1`);
    const noneRes = await runCases(chrome, 'none');
    const noObsRoutes = await chrome.ev(`(async () => {
      const out = {};
      const pairs = [['szolo_rajt','szolo_keszthely'], ['szolo_keszthely','szolo_aliga'], ['szolo_rajt','szolo_aliga']];
      for (const [a, b] of pairs) {
        window._routeStartMs = ${NOW}; window._allowObs = false; window._blendHours = 2; window._nowcastMode = 'station'; window._meanderOnly = false;
        allStations = {}; activeForecast = window.__fc;
        const r = isochroneRoute(presets[a], presets[b], polars[document.getElementById('boat').value], false);
        out[a + '>' + b] = JSON.stringify({ path: r.path, totalNM: r.totalNM, totalTime: r.totalTime, ok: r.ok, partial: r.partial, distLeftNM: r.distLeftNM, horizonH: r.horizonH, nodes: r.nodes, isos: r.isos });
      }
      return JSON.stringify(out);
    })()`);
    const pureFc = JSON.parse(noObsRoutes);
    const mapCase = { 'rajt-keszthely-obs-2h': 'szolo_rajt>szolo_keszthely', 'keszthely-aliga-obs-1h': 'szolo_keszthely>szolo_aliga', 'rajt-aliga-obs-0h': 'szolo_rajt>szolo_aliga' };
    for (const id in mapCase) {
      check('none mód (mérés elérhető): azonos a tiszta előrejelzéssel: ' + id, JSON.stringify(core(noneRes[id])) === pureFc[mapCase[id]]);
      check('none mód: minden szakasz forrása az előrejelzés: ' + id, noneRes[id].seg.every(x => x.src === 'forecast'));
    }
    check('none mód eltér a station módtól (a mérés számít a station módban)', JSON.stringify(core(noneRes['rajt-keszthely-obs-2h'])) !== JSON.stringify(golden.cases['rajt-keszthely-obs-2h']));
    const meanderRes = await runCases(chrome, 'meander');
    check('meander mód: az útvonal más, mint station/none módban', JSON.stringify(core(meanderRes['rajt-keszthely-obs-2h'])) !== JSON.stringify(golden.cases['rajt-keszthely-obs-2h'])
      && JSON.stringify(core(meanderRes['rajt-keszthely-obs-2h'])) !== JSON.stringify(core(noneRes['rajt-keszthely-obs-2h'])));
    check('meander mód: a mérés az ablakon túl NEM keveredik vissza (előrejelzés a végén)', meanderRes['rajt-keszthely-obs-2h'].seg.slice(-1)[0].src === 'forecast');
    const allModesSrc = (r) => r.seg.map(x => x.src);
    check('meander mód nem enged obs-t a meander után', !/meander,(.*,)?obs/.test(allModesSrc(meanderRes['rajt-keszthely-obs-2h']).join(',')));
    // ismeretlen/hibás módérték = station
    const bogus = await chrome.ev(`(() => { window._nowcastMode = 'xyz'; return getNowcastMode(); })()`);
    check('ismeretlen mód -> station', bogus === 'station');

    // önálló MEANDER-forrás
    const only = JSON.parse(await chrome.ev(`(async () => {
      window._routeStartMs = ${NOW}; window._allowObs = false; window._blendHours = 2; window._nowcastMode = 'station'; window._meanderOnly = true;
      allStations = {}; activeForecast = null;
      const cov = meanderCoverageNow();
      const w1 = getWindAt(46.9, 17.8, ${NOW} + 30 * 60000);
      const wEnd = getWindAt(46.9, 17.8, cov.until), wLate = getWindAt(46.9, 17.8, cov.until + 3 * 3600000);
      const wOut = getWindAt(47.5, 17.5, ${NOW} + 30 * 60000);
      const r = isochroneRoute(presets['fured'], presets['szolo_almadi'], polars[document.getElementById('boat').value], false);
      window._meanderOnly = false;
      return JSON.stringify({ w1src: w1.src, wEnd, wLate: { spd: wLate.spd, dir: wLate.dir, src: wLate.src }, wOutSrc: wOut.src, ok: r.ok, horizonH: r.horizonH, time: r.totalTime, segs: r.windSegments.map(x => x.src), until: cov.until });
    })()`));
    check('önálló MEANDER: az ablakban meander a forrás', only.w1src === 'meander');
    check('önálló MEANDER: az ablak után az utolsó időlépés marad (nincs kitalált 225°/6 kt)', only.wLate.spd === only.wEnd.spd && only.wLate.dir === only.wEnd.dir && only.wLate.src === 'meander');
    check('önálló MEANDER: bbox-on kívül a régi logika (nem meander)', only.wOutSrc !== 'meander');
    check('önálló MEANDER: a horizont az ablak végéig tart', only.horizonH <= (only.until - NOW) / 3600000 + 1e-6, String(only.horizonH));
    check('önálló MEANDER: az útvonal kiszámolódik, minden szakasz meander', only.segs.length > 0 && only.segs.every(x => x === 'meander'), only.segs.join(','));
    console.log('      önálló MEANDER: fured -> almadi ' + only.time.toFixed(3) + ' h, beért: ' + only.ok);

    // vezérlők: MEANDER-opció tiltva/szürke, ha nincs használható MEANDER
    const ui1 = JSON.parse(await chrome.ev(`(() => { updateMeanderControls(); return JSON.stringify({
      optDisabled: document.querySelector('#nowcastMode option[value=meander]').disabled,
      cbDisabled: document.getElementById('useMeander').disabled, hint: document.getElementById('meanderHint').textContent,
      def: document.getElementById('nowcastMode').value,
      cadence: (document.getElementById('meanderCadenceNote') || {}).textContent,
      run: (document.getElementById('meanderRunInfo') || {}).textContent,
      runHidden: !!(document.getElementById('meanderRunInfo') || {}).hidden,
      fc: (document.getElementById('meanderFcStatus') || {}).textContent }); })()`));
    check('vezérlők: friss MEANDER mellett a MEANDER-opció és az önálló jelölő engedélyezett', !ui1.optDisabled && !ui1.cbDisabled && ui1.hint === '', JSON.stringify(ui1));
    check('vezérlők: a letöltés alatt a MEANDER-sor üres betöltéskor (nincs kijelölés, nincs letöltés)', ui1.fc === '', JSON.stringify(ui1));
    check('vezérlők: óránkénti közlés a MEANDER-opció mellett', /óránként egy MEANDER-futást közölnek/.test(ui1.cadence || '') && /HH:10 UTC/.test(ui1.cadence || '') && /20 perccel később/.test(ui1.cadence || ''), JSON.stringify(ui1));
    check('vezérlők: a futás ideje Budapest szerint (10:00 UTC = 11:00)', ui1.run === 'Legutóbbi MEANDER-futás: 11:00 (frissül óránként)' && !ui1.runHidden, JSON.stringify(ui1));
    check('vezérlők: az alapérték a station (mostani működés)', ui1.def === 'station');
    const WIN = 'MEANDER: 11:00–13:00 (HungaroMet, óránként frissül)';
    const STALE = 'MEANDER: az adat elavult (11:00–13:00).';
    const visSel = JSON.parse(await chrome.ev(`(() => {
      const out = {};
      const read = () => (document.getElementById('meanderFcStatus') || {}).textContent || '';
      const set = (cb, mode) => {
        document.getElementById('useMeander').checked = !!cb;
        document.getElementById('nowcastMode').value = mode;
      };
      set(true, 'station');
      updateMeanderFcStatus();
      out.selNoDl = read();
      set(false, 'meander');
      updateMeanderFcStatus();
      out.modeNoDl = read();
      set(false, 'station');
      noteMeanderFcDownload();
      out.dlUnselected = read();
      set(true, 'station');
      noteMeanderFcDownload();
      out.dlStandalone = read();
      set(false, 'station');
      updateMeanderFcStatus();
      out.unselectedAfter = read();
      set(true, 'station');
      updateMeanderFcStatus();
      out.reselected = read();
      set(false, 'meander');
      updateMeanderFcStatus();
      out.dlNowcast = read();
      set(true, 'meander');
      updateMeanderFcStatus();
      out.dlBoth = read();
      set(false, 'station');
      meanderFcDownloaded = false;
      updateMeanderFcStatus();
      out.reset = read();
      return JSON.stringify(out);
    })()`));
    check('fcStatus: kijelölve, letöltés nélkül üres (önálló és keverés)', visSel.selNoDl === '' && visSel.modeNoDl === '', JSON.stringify(visSel));
    check('fcStatus: letöltés kijelölés nélkül üres', visSel.dlUnselected === '', JSON.stringify(visSel));
    check('fcStatus: önálló MEANDER + letöltés mutatja az ablakot', visSel.dlStandalone === WIN, JSON.stringify(visSel));
    check('fcStatus: kijelölés levétele után a sor eltűnik', visSel.unselectedAfter === '', JSON.stringify(visSel));
    check('fcStatus: újrakijelölés letöltés után újra mutatja', visSel.reselected === WIN, JSON.stringify(visSel));
    check('fcStatus: MEANDER keverése + letöltés mutatja az ablakot', visSel.dlNowcast === WIN && visSel.dlBoth === WIN, JSON.stringify(visSel));
    await chrome.ev(`window.__NOW = ${Date.parse('2026-12-02T10:00:00Z') + 100 * MIN}; 1`);
    const staleBefore = JSON.parse(await chrome.ev(`(() => {
      document.getElementById('nowcastMode').value = 'meander';
      document.getElementById('useMeander').checked = true;
      meanderFcDownloaded = true;
      updateMeanderFcStatus();
      return JSON.stringify({ fc: (document.getElementById('meanderFcStatus') || {}).textContent });
    })()`));
    check('fcStatus: elavult adat kijelölve és letöltve után jelez', staleBefore.fc === STALE, JSON.stringify(staleBefore));
    const ui2 = JSON.parse(await chrome.ev(`(() => { document.getElementById('nowcastMode').value = 'meander'; document.getElementById('useMeander').checked = true; updateMeanderControls(); return JSON.stringify({
      optDisabled: document.querySelector('#nowcastMode option[value=meander]').disabled,
      cbDisabled: document.getElementById('useMeander').disabled, cbChecked: document.getElementById('useMeander').checked,
      val: document.getElementById('nowcastMode').value, hint: document.getElementById('meanderHint').textContent,
      run: (document.getElementById('meanderRunInfo') || {}).textContent,
      runHidden: !!(document.getElementById('meanderRunInfo') || {}).hidden,
      fc: (document.getElementById('meanderFcStatus') || {}).textContent }); })()`));
    check('vezérlők: elavult MEANDER -> opció tiltva, jelölő tiltva, a kijelölés visszaáll station-ra', ui2.optDisabled && ui2.cbDisabled && !ui2.cbChecked && ui2.val === 'station' && /MEANDER/.test(ui2.hint), JSON.stringify(ui2));
    check('vezérlők: elavult MEANDER a letöltés alatt nem látszik, ha a kijelölés visszaáll', ui2.fc === '', JSON.stringify(ui2));
    check('vezérlők: elavult adatnál is látszik a legutóbbi futás ideje', ui2.run === 'Legutóbbi MEANDER-futás: 11:00 (frissül óránként)' && !ui2.runHidden, JSON.stringify(ui2));
    await chrome.ev(`window.__NOW = ${NOW}; 1`);
    await openPage(chrome, base, '', false);
    const ui3 = JSON.parse(await chrome.ev(`JSON.stringify({ optDisabled: document.querySelector('#nowcastMode option[value=meander]').disabled, cbDisabled: document.getElementById('useMeander').disabled, hint: document.getElementById('meanderHint').textContent, cadence: (document.getElementById('meanderCadenceNote') || {}).textContent, runHidden: !!(document.getElementById('meanderRunInfo') || {}).hidden, run: (document.getElementById('meanderRunInfo') || {}).textContent, fc: (document.getElementById('meanderFcStatus') || {}).textContent })`));
    check('vezérlők: BR_MEANDER_URL üres -> MEANDER-opció és jelölő tiltva, tájékoztató szöveg', ui3.optDisabled && ui3.cbDisabled && /nincs bekapcsolva/.test(ui3.hint), JSON.stringify(ui3));
    check('vezérlők: kikapcsolt MEANDER a letöltés alatt nem jelez, ha nincs kijelölve', ui3.fc === '', JSON.stringify(ui3));
    check('vezérlők: adat nélkül is ott az óránkénti magyarázat, futásidő rejtve', /óránként egy MEANDER-futást közölnek/.test(ui3.cadence || '') && ui3.runHidden && !ui3.run, JSON.stringify(ui3));
    // megosztási link: csak nem alap mód kerül bele
    const sh = JSON.parse(await chrome.ev(`(() => { window._nowcastMode = 'none'; const a = buildShareQuery({}); window._nowcastMode = 'station'; const b = buildShareQuery({}); return JSON.stringify({ a, b }); })()`));
    check('megosztási link: nm=none benne van, station esetén nincs', /(^|&)nm=none(&|$)/.test(sh.a) && !/(^|&)nm=/.test(sh.b), JSON.stringify(sh));
    await openPage(chrome, base, '/_t/meander.json', true);
    await chrome.ev(SETUP);

    // a "met.hu mérés" útvonal (nincs előrejelzés) tisztán mérés marad
    const nc = JSON.parse(await chrome.ev(`(() => {
      window._routeStartMs = ${NOW}; window._allowObs = true; window._blendHours = 2;
      allStations = window.__stations; activeForecast = null;
      const a = getWindAt(46.9, 17.8, ${NOW} + 30 * 60000), b = getWindAtBase(46.9, 17.8, ${NOW} + 30 * 60000);
      return JSON.stringify({ same: a.spd === b.spd && a.dir === b.dir, src: a.src });
    })()`));
    check('"met.hu mérés" útvonal (nincs előrejelzés): MEANDER nélkül, tisztán mérés', nc.same && nc.src === 'obs', JSON.stringify(nc));
    check('nincs oldal-hiba (JS kivétel)', chrome.errs.length === 0, chrome.errs.join(' | '));
  } finally { chrome.close(); srv.close(); }
}

(async () => {
  const argv = process.argv.slice(2);
  if (argv[0] === '--update-golden') { await updateGolden(argv[1] || BASE_REF_DEFAULT); process.exit(0); }
  unitTests();
  await chromeTests();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('HIBA', e); process.exit(2); });

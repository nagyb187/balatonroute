#!/usr/bin/env node
// NSC-16: Pálya mód (többbójás pálya).
//
//   node tests/test-course.js [BASE_REF]
//
// A) Node: a pálya linkformátuma (pts), a szakaszidők kerekítése, átrendezés.
// B) Chrome (valódi index.html, szintetikus, determinisztikus szél és rögzített idő):
//    - A→B regresszió: ugyanaz az eredmény, megosztási link és GPX, mint a BASE_REF (alap: f2cc81e) main-en
//    - régi link (új paraméterek nélkül) A→B módban nyílik
//    - Pálya: felvétel, átrendezés, törlés; 3 szakaszos számítás; a szakaszidők összege = összidő,
//      minden szakasz indulása = az előző érkezése; a 2. szakasz tényleg a későbbi időpont szelével számol
//    - megosztási link oda-vissza (mód + pálya + mentett útvonal szakaszokkal), GPX minden szakasszal
//    - nincs angol felirat, nincs JS-hiba
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BASE_REF = process.argv[2] || 'f2cc81e';
const NOW = Date.parse('2026-12-09T09:00:00.000Z');

let passed = 0, failed = 0;
function ok(name, extra) { passed++; console.log('ok  ', name + (extra ? '  [' + extra + ']' : '')); }
function bad(name, msg) { failed++; console.log('FAIL', name, msg || ''); }
function check(name, cond, detail) { if (cond) ok(name); else bad(name, detail); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ------------------------------------------------------------------ A) Node
(function nodeTests() {
  const ctx = { console };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'course.js'), 'utf8'), ctx);
  const C = ctx.BalatonCourse;
  const presets = {
    szolo_rajt: { lat: 46.948063, lon: 17.897098, name: 'Szóló Rajt' },
    kekszalag_1: { lat: 47.0231667, lon: 18.10535, name: 'Kenese 1.', raceId: 'kekszalag-2026' },
    saved_x: { lat: 46.9, lon: 17.9, name: 'Saját', saved: true }
  };
  const pts = [
    { key: 'szolo_rajt', lat: 46.948063, lon: 17.897098, name: 'Szóló Rajt' },
    { key: null, lat: 46.81234, lon: 17.71234, name: 'Bója ~ egy!' },
    { key: 'saved_x', lat: 46.9, lon: 17.9, name: 'Saját', saved: true },
    { key: 'kekszalag_1', lat: 47.0231667, lon: 18.10535, name: 'Kenese 1.' },
    { key: null, lat: 46.8, lon: 17.6, name: null }
  ];
  const s = C.encodePts(pts, presets);
  check('pts: ismert pont azonosítóval, a többi koordinátával', s === 'szolo_rajt~46.81234,17.71234!Bója egy~46.90000,17.90000!Saját~kekszalag_1~46.80000,17.60000', s);
  const back = C.decodePts(s, presets);
  check('pts: visszaolvasás (5 pont, sorrend, nevek)', back.length === 5 && back[0].key === 'szolo_rajt' && back[1].name === 'Bója egy'
    && back[2].key === null && back[2].name === 'Saját' && back[3].key === 'kekszalag_1' && back[4].name === null, JSON.stringify(back));
  check('pts: saját pont azonosítója nem kerül a linkbe', s.indexOf('saved_x') === -1);
  const junk = C.decodePts('nincs_ilyen~1,2~46.9,17.9~~szolo_rajt', presets);
  check('pts: hibás elemek kimaradnak', junk.length === 2 && junk[0].lat === 46.9 && junk[1].key === 'szolo_rajt', JSON.stringify(junk));
  check('pts: üres / hiányzó', C.decodePts('', presets).length === 0 && C.decodePts(null, presets).length === 0);
  const start = Date.parse('2026-12-09T09:00:20Z');
  const hrs = [1.2345, 0.5011, 2.0049, 0.0083];
  const sch = C.legSchedule(start, hrs);
  const sum = sch.legs.reduce((a, l) => a + l.min, 0);
  check('ütemezés: a szakaszidők összege = összidő', sum === sch.totalMin, sum + ' vs ' + sch.totalMin);
  check('ütemezés: indulás = előző érkezés', sch.legs.every((l, i) => i === 0 || l.depMs === sch.legs[i - 1].arrMs));
  check('ütemezés: az összidő a pontos összeg kerekítése (±1 perc)', Math.abs(sch.totalMin - hrs.reduce((a, b) => a + b) * 60) <= 1);
  check('fmtDur', C.fmtDur(125) === '2 ó 5 p' && C.fmtDur(0) === '0 ó 0 p');
  check('szerepek', C.roleLabel(0, 4) === 'Rajt' && C.roleLabel(1, 4) === '1. bója' && C.roleLabel(3, 4) === 'Cél');
  const arr = ['a', 'b', 'c'];
  C.moveItem(arr, 0, 1); C.moveItem(arr, 2, 1); C.moveItem(arr, 0, -1);
  check('átrendezés (szélek nem mozdulnak)', arr.join('') === 'bac', arr.join(''));
})();

// ------------------------------------------------------------------ B) Chrome
function serve(dir) {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.webmanifest': 'application/json' };
  const srv = http.createServer((req, res) => {
    const u = decodeURIComponent(req.url.split('?')[0]);
    const f = path.join(dir, u === '/' ? 'index.html' : u);
    if (!f.startsWith(dir) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('nf'); }
    res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream' });
    res.end(fs.readFileSync(f));
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port })));
}

async function startChrome() {
  const dbg = 9500 + Math.floor(Math.random() * 400);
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
    if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') errs.push('CONSOLE ' + d.params.args.map(a => a.value || a.description || '').join(' '));
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const i = ++id; pend[i] = res; ws.send(JSON.stringify({ id: i, method, params }));
    setTimeout(() => { if (pend[i]) { delete pend[i]; rej(new Error('CDP timeout ' + method)); } }, 300000);
  });
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.alert = m => { (window.__alerts = window.__alerts || []).push(String(m)); };
    window.__NOW = ${NOW};
    const __realNow = Date.now.bind(Date);
    Date.now = () => (window.__NOW != null ? window.__NOW : __realNow());
    window.BR_MEANDER_URL = '';
    try { localStorage.setItem('balatonrouting.savedPoints.v1', JSON.stringify([{ id: 'saved_t1', name: 'Saját bója', lat: 46.86, lon: 17.80, created: 1 }])); } catch (e) {}
  ` });
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) { const d = r.result.exceptionDetails; throw new Error((d.exception && (d.exception.description || d.exception.value)) || d.text); }
    return r.result.result.value;
  };
  const close = () => { try { ws.close(); } catch (e) {} proc.kill('SIGKILL'); };
  return { ev, send, errs, close };
}

async function open(chrome, url) {
  await chrome.send('Page.navigate', { url: 'about:blank' });
  await sleep(100);
  await chrome.send('Page.navigate', { url });
  for (let i = 0; i < 150; i++) {
    try {
      if (await chrome.ev(`document.readyState === 'complete' && !!(window.BalatonMarks && BalatonMarks.isReady())`)) break;
    } catch (e) {}
    await sleep(100);
  }
  await sleep(500);
}

// Determinisztikus szél: a szélirány időben gyorsan fordul, hogy a szakasz indulási ideje számítson.
const SETUP = `
  (function () {
    const grid = [];
    for (const la of [46.72, 46.85, 46.98, 47.05]) for (const lo of [17.2, 17.5, 17.8, 18.1]) grid.push([la, lo]);
    const t0 = ${NOW} - 3 * 3600000;
    const times = []; for (let h = 0; h <= 60; h++) times.push(t0 + h * 3600000);
    const points = grid.map(([lat, lon], k) => ({
      lat, lon, times,
      spd: times.map((t, h) => 9 + 4 * Math.sin(h / 5 + k * 0.3) + (lon - 17.6) * 2),
      dir: times.map((t, h) => (235 + 70 * Math.sin(h / 3 + k * 0.2) + (lat - 46.9) * 60 + 360) % 360)
    }));
    const fc = { model: 'icon_d2', fetched: ${NOW}, points, from: times[0], until: times[times.length - 1], days: 2, runMs: ${NOW} - 3600000, runLabel: '08 UTC' };
    forecasts = { icon_d2: fc };
    document.querySelectorAll('input[name="fcModel"]').forEach(inp => { inp.checked = inp.value === 'icon_d2'; });
    document.getElementById('departNow').checked = false;
    document.getElementById('departAt').value = localDateTimeValue(new Date(${NOW}));
    onDepartChange();
    document.getElementById('boat').value = 'aiolos';
    return true;
  })()`;

const AB_RUN = `(async () => {
  document.getElementById('startSelect').value = 'szolo_rajt'; applyStartPosition();
  document.getElementById('targetSelect').value = 'szolo_keszthely'; onTargetChange();
  await planFullRoute();
  const g = buildGpx(lastSnapshot);
  return JSON.stringify({ text: document.getElementById('result').innerText, q: lastShareQuery, gpx: g && g.xml, t: lastSnapshot && lastSnapshot.t, alerts: window.__alerts || [] });
})()`;


// Lejátszás / táblázat: a router saját csomóponti idői és szakaszsebessége (nem a távolságarányos, nem friss polár-keresés).
const SCRUB_CHECK = `(() => {
  const out = [];
  const rows = timedRoutes;
  for (const r of rows) {
    const t = r.timed, n = t.length;
    let sumDt = 0, sumD = 0, sumSogDt = 0, mono = true, maxSeg = 0, zero = 0;
    for (let i = 1; i < n; i++) {
      const dt = t[i].t - t[i - 1].t, d = haversineNM(t[i-1].lat, t[i-1].lon, t[i].lat, t[i].lon);
      if (dt < -1e-12) mono = false;
      sumDt += dt; sumD += d;
      if (dt > 1e-9 && d > 1e-5) { sumSogDt += (d / dt) * dt; maxSeg = Math.max(maxSeg, d / dt); } else zero++;
    }
    // a lejátszó pozíciója a csomópont idejében a csomópont
    let posOk = true;
    for (let i = 0; i < n; i++) { const p = posAtTime(t, t[i].t); if (Math.abs(p.lat - t[i].lat) > 1e-9 && !(i > 0 && t[i].t === t[i-1].t)) posOk = false; }
    // a táblázat SOG-ja a csomópontok között pontosan a szakasz sebessége (a csúszka percenként léptet)
    out.push({ label: r.label, rt: !!t[0].rt, n, mono, t0: t[0].t, tEnd: t[n - 1].t, rowT: r.t, sumDt, sumD, sumSogDt, maxSeg, zero, posOk });
  }
  const el = document.getElementById('scrub');
  const checks = [];
  const row0 = rows[0];
  const tMaxMin = Math.floor(row0.t * 60);
  for (const frac of [0.1, 0.3, 0.5, 0.75]) {
    el.value = String(Math.max(1, Math.round(tMaxMin * frac))); onScrub();
    const T = (+el.value) / 60;
    const trs = Array.from(document.querySelectorAll('#scrubBoats tbody tr'));
    trs.forEach((tr, i) => {
      const r = rows[i]; const exp = segmentSogAt(r.timed, T);
      const cells = tr.querySelectorAll('td');
      const shown = parseFloat(cells[5].textContent);
      checks.push({ T, row: r.label, exp, shown });
    });
  }
  return JSON.stringify({ routes: out, checks });
})()`;

function checkScrub(prefix, S) {
  check(prefix + ': minden útvonal router-időkkel készült (rt)', S.routes.length > 0 && S.routes.every(r => r.rt), JSON.stringify(S.routes.map(r => r.rt)));
  check(prefix + ': csomóponti idők nem csökkennek, 0-tól az összidőig', S.routes.every(r => r.mono && Math.abs(r.t0) < 1e-12 && Math.abs(r.tEnd - r.rowT) < 1e-9), JSON.stringify(S.routes.map(r => [r.t0, r.tEnd, r.rowT])));
  check(prefix + ': a szakaszidők összege = összidő', S.routes.every(r => Math.abs(r.sumDt - r.rowT) < 1e-9), JSON.stringify(S.routes.map(r => [r.sumDt, r.rowT])));
  check(prefix + ': Σ(szakaszsebesség × időtartam) = az útvonal hossza', S.routes.every(r => Math.abs(r.sumSogDt - r.sumD) < 1e-6), JSON.stringify(S.routes.map(r => [r.sumSogDt, r.sumD])));
  check(prefix + ': a lejátszó a csomópont idejében a csomópontban áll', S.routes.every(r => r.posOk));
  check(prefix + ': nincs észszerűtlen szakaszsebesség (< 25 kt)', S.routes.every(r => r.maxSeg < 25), JSON.stringify(S.routes.map(r => r.maxSeg)));
  check(prefix + ': a táblázat SOG-ja = a router szakaszsebessége (4 időpont × minden modell)', S.checks.length > 0 && S.checks.every(c => c.exp != null && Math.abs(c.exp - c.shown) < 0.051), JSON.stringify(S.checks.filter(c => c.exp == null || Math.abs(c.exp - c.shown) >= 0.051)).slice(0, 400));
}

async function chromeTests() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'br-base-'));
  execFileSync('bash', ['-c', `git -C ${JSON.stringify(ROOT)} archive ${BASE_REF} | tar -x -C ${JSON.stringify(tmp)}`]);
  const baseSrv = await serve(tmp);
  const newSrv = await serve(ROOT);
  const BASE = 'http://127.0.0.1:' + baseSrv.port;
  const NEW = 'http://127.0.0.1:' + newSrv.port;
  const chrome = await startChrome();
  try {
    // --- A→B regresszió a main ellen
    await open(chrome, BASE + '/');
    await chrome.ev(SETUP);
    const a = JSON.parse(await chrome.ev(AB_RUN));
    await open(chrome, NEW + '/');
    check('alapból A→B mód', await chrome.ev(`!BalatonCourse.isCourseMode() && !document.getElementById('abPointsRow').hidden && document.getElementById('courseBlock').hidden
      && document.getElementById('planModeAb').getAttribute('aria-checked') === 'true'`));
    check('a kapcsoló a kezdőpont és célpont mezők fölött van', await chrome.ev(`(() => {
      const sw = document.getElementById('planModeSwitch').getBoundingClientRect();
      const row = document.getElementById('abPointsRow').getBoundingClientRect();
      return sw.bottom <= row.top && sw.height > 30;
    })()`));
    await chrome.ev(SETUP);
    const b = JSON.parse(await chrome.ev(AB_RUN));
    check('A→B: az eredmény szövege azonos a main-nel', a.text === b.text, '\nmain: ' + a.text.slice(0, 300) + '\nnew:  ' + b.text.slice(0, 300));
    check('A→B: a megosztási link azonos a main-nel', a.q === b.q, a.q + ' vs ' + b.q);
    // A GPX-ben csak az időbélyegek változhatnak: most a router saját csomóponti idejeit követik (nem a távolságarányosat).
    const noTime = x => String(x).replace(/<time>[^<]*<\/time>/g, '<time/>');
    check('A→B: a GPX az időbélyegeken kívül azonos a main-nel', noTime(a.gpx) === noTime(b.gpx));
    const trkTimes = x => (String(x).match(/<trkpt[\s\S]*?<\/trkpt>/g) || []).map(m => Date.parse((m.match(/<time>([^<]*)<\/time>/) || [])[1]));
    const tt = trkTimes(b.gpx);
    check('A→B: GPX trkpt-idők nem csökkennek, az utolsó = indulás + összidő', tt.length > 2 && tt.every((v, i) => i === 0 || v >= tt[i - 1]) && Math.abs((tt[tt.length - 1] - tt[0]) / 3600000 - b.t) < 0.003, JSON.stringify([tt[0], tt[tt.length - 1], b.t]));
    check('A→B: nincs figyelmeztető ablak', !b.alerts.length, b.alerts.join(' | '));
    checkScrub('A→B lejátszás', JSON.parse(await chrome.ev(SCRUB_CHECK)));
    check('A→B link: nincs benne mode/pts', !/(^|&)(mode|pts)=/.test(b.q));

    // --- régi link: A→B
    await open(chrome, NEW + '/?' + a.q);
    const oldLink = JSON.parse(await chrome.ev(`JSON.stringify({ course: BalatonCourse.isCourseMode(), start: document.getElementById('startSelect').value,
      target: document.getElementById('targetSelect').value, res: document.getElementById('result').innerText })`));
    check('régi link (mode nélkül) A→B módban nyílik, a mentett útvonallal', !oldLink.course && oldLink.start === 'szolo_rajt' && oldLink.target === 'szolo_keszthely' && /mentett útvonal/.test(oldLink.res), JSON.stringify(oldLink));

    // --- Pálya: felvétel, átrendezés, törlés
    await open(chrome, NEW + '/');
    await chrome.ev(SETUP);
    await chrome.ev(`document.getElementById('startSelect').value = 'szolo_rajt'; applyStartPosition(); document.getElementById('targetSelect').value = 'szolo_almadi'; onTargetChange(); 1`);
    await chrome.ev(`document.getElementById('planModeCourse').click(); 1`);
    check('Pálya mód: a lista látszik, az A→B mezők nem', await chrome.ev(`BalatonCourse.isCourseMode() && document.getElementById('abPointsRow').hidden && !document.getElementById('courseBlock').hidden
      && document.getElementById('planBtn').textContent.indexOf('pálya') >= 0`));
    const pre = await chrome.ev(`BalatonCourse.getPoints().map(p => p.key).join(',')`);
    check('Pálya mód: az A→B kezdő- és célpontja előtöltve', pre === 'szolo_rajt,szolo_almadi', pre);
    const addSel = await chrome.ev(`Array.from(document.getElementById('courseAddSelect').options).map(o => o.value).join(',')`);
    check('a hozzáadó listában a versenypontok és a saját pontok', addSel.indexOf('szolo_keszthely') >= 0 && addSel.indexOf('saved_t1') >= 0, addSel);
    await chrome.ev(`(() => { const s = document.getElementById('courseAddSelect'); s.value = 'szolo_aliga'; document.getElementById('courseAddBtn').click();
      s.value = 'saved_t1'; document.getElementById('courseAddBtn').click(); return 1; })()`);
    await chrome.ev(`document.getElementById('courseLat').value = '46,95'; document.getElementById('courseLon').value = '18.0'; document.getElementById('courseAddManualBtn').click(); 1`);
    let order = await chrome.ev(`BalatonCourse.getPoints().map(p => p.key || (p.lat + ',' + p.lon)).join(' | ')`);
    check('felvétel: listából, saját pontból, koordinátával', order === 'szolo_rajt | szolo_almadi | szolo_aliga | saved_t1 | 46.95,18', order);
    await chrome.ev(`map.fire('click', { latlng: L.latLng(46.80, 17.55) }); 1`);
    await sleep(100);
    const pickBtns = await chrome.ev(`Array.from(document.querySelectorAll('.map-pick-popup button')).map(b => b.textContent).join(',')`);
    check('térképi koppintás Pálya módban: Pályához adás gomb', pickBtns.indexOf('Pályához adás') >= 0 && pickBtns.indexOf('Kezdőpontnak') < 0, pickBtns);
    await chrome.ev(`document.getElementById('pickAsCourse').click(); 1`);
    check('térképi pont felvéve', (await chrome.ev(`BalatonCourse.getPoints().length`)) === 6);
    await chrome.ev(`document.querySelector('#courseList li[data-idx="5"] .course-up').click(); 1`);
    order = await chrome.ev(`BalatonCourse.getPoints().map(p => p.key || 'x').join(',')`);
    check('átrendezés gombbal (↑)', order === 'szolo_rajt,szolo_almadi,szolo_aliga,saved_t1,x,x', order);
    await chrome.ev(`document.querySelector('#courseList li[data-idx="1"] .course-down').click(); 1`);
    order = await chrome.ev(`BalatonCourse.getPoints().map(p => p.key || 'x').join(',')`);
    check('átrendezés gombbal (↓)', order === 'szolo_rajt,szolo_aliga,szolo_almadi,saved_t1,x,x', order);
    check('az első ↑ és az utolsó ↓ tiltva', await chrome.ev(`document.querySelector('#courseList li[data-idx="0"] .course-up').disabled && document.querySelector('#courseList li[data-idx="5"] .course-down').disabled`));
    for (const idx of [5, 4, 3]) await chrome.ev(`document.querySelector('#courseList li[data-idx="${idx}"] .course-del').click(); 1`);
    await chrome.ev(`(() => { const s = document.getElementById('courseAddSelect'); s.value = 'szolo_rajt'; document.getElementById('courseAddBtn').click(); return 1; })()`);
    order = await chrome.ev(`BalatonCourse.getPoints().map(p => p.key).join(',')`);
    check('törlés gombbal, és a rajt célként újra felvehető', order === 'szolo_rajt,szolo_aliga,szolo_almadi,szolo_rajt', order);
    const labels = await chrome.ev(`Array.from(document.querySelectorAll('#courseList .course-role')).map(e => e.textContent).join(',')`);
    check('szerepek a listában', labels === 'Rajt,1. bója,2. bója,Cél', labels);
    check('a pálya pontjai a térképen (közös R/C jelölővel 3)', (await chrome.ev(`Array.from(document.querySelectorAll('.course-mark')).map(e => e.textContent).join(',')`)) === '1,2,R/C');

    // --- számítás
    const t0 = Date.now();
    await chrome.ev(`planFullRoute()`);
    const calcMs = Date.now() - t0;
    const R = JSON.parse(await chrome.ev(`(() => {
      const rows = BalatonCourse.lastRows();
      const r = rows[0];
      const tbl = document.querySelector('#courseLegsBest table');
      const durs = Array.from(tbl.querySelectorAll('tbody td.leg-dur')).map(td => +td.dataset.min);
      const deps = Array.from(tbl.querySelectorAll('tbody td.leg-dep')).map(td => td.textContent);
      const arrs = Array.from(tbl.querySelectorAll('tbody td.leg-arr')).map(td => td.textContent);
      const total = +tbl.querySelector('td.leg-total').dataset.min;
      return JSON.stringify({ n: rows.length, ok: r.ok, legs: r.legs, t: r.t, nm: r.nm, durs, deps, arrs, total,
        pathN: r.path.length, timedN: r.timed.length, lastT: r.timed[r.timed.length - 1].t,
        text: document.getElementById('result').innerText, alerts: window.__alerts || [], legStart: window._legStartMs });
    })()`));
    check('3 szakasz kiszámolva, beért', R.ok && R.legs.length === 3 && R.legs.every(l => l.ok), JSON.stringify(R.legs.map(l => [l.ok, l.durationH])) + ' ' + R.alerts.join('|'));
    ok('számítási idő', calcMs + ' ms; szakaszok: ' + R.durs.join(' + ') + ' = ' + R.total + ' perc; ' + R.deps.join(',') + ' → ' + R.arrs.join(','));
    const sumH = R.legs.reduce((s, l) => s + l.durationH, 0);
    check('összidő = a szakaszidők összege (pontos)', Math.abs(sumH - R.t) < 1e-9, sumH + ' vs ' + R.t);
    checkScrub('Pálya lejátszás', JSON.parse(await chrome.ev(SCRUB_CHECK)));
    const LG = JSON.parse(await chrome.ev(`(() => { const r = BalatonCourse.lastRows()[0]; const t = r.timed;
      return JSON.stringify(r.legs.map(l => { let d = 0, dt = 0;
        for (let i = l.startIdx + 1; i <= l.endIdx; i++) { d += haversineNM(t[i-1].lat, t[i-1].lon, t[i].lat, t[i].lon); dt += t[i].t - t[i-1].t; }
        return { t0: l.t0, dur: l.durationH, nm: l.nm, tStart: t[l.startIdx].t, tEnd: t[l.endIdx].t, sumDt: dt, sumD: d }; })); })()`));
    check('Pálya: minden szakasz kezdő/vég csomóponti ideje = a szakasz indulása/érkezése', LG.every(l => Math.abs(l.tStart - l.t0) < 1e-9 && Math.abs(l.tEnd - (l.t0 + l.dur)) < 1e-9), JSON.stringify(LG));
    check('Pálya: szakaszonként a csomóponti idők összege = a szakasz ideje, a hossz = a szakasz hossza', LG.every(l => Math.abs(l.sumDt - l.dur) < 1e-9 && Math.abs(l.sumD - l.nm) < 1e-6), JSON.stringify(LG));
    check('kijelzett összidő = a kijelzett szakaszidők összege', R.durs.reduce((s, x) => s + x, 0) === R.total, R.durs.join('+') + ' vs ' + R.total);
    check('minden szakasz indulása = az előző érkezése (adat)', R.legs.every((l, i) => i === 0 || Math.abs(l.depMs - R.legs[i - 1].arrMs) < 1 && Math.abs(l.t0 - (R.legs[i - 1].t0 + R.legs[i - 1].durationH)) < 1e-9));
    check('minden szakasz indulása = az előző érkezése (táblázat)', R.deps.every((d, i) => i === 0 || d === R.arrs[i - 1]), R.deps.join(',') + ' / ' + R.arrs.join(','));
    check('a görgetősáv ideje a teljes pálya', Math.abs(R.lastT - R.t) < 1e-6 && R.pathN === R.timedN, [R.lastT, R.t, R.pathN, R.timedN].join(' '));
    check('a szakaszok a pálya pontjain érnek véget', await chrome.ev(`(() => {
      const r = BalatonCourse.lastRows()[0], pts = BalatonCourse.getPoints();
      return r.legs.every((l, i) => { const p = r.path[l.endIdx]; return Math.abs(p[0] - pts[i + 1].lat) < 1e-6 && Math.abs(p[1] - pts[i + 1].lon) < 1e-6; });
    })()`));
    check('a számítás után a _legStartMs visszaáll', R.legStart == null);
    const L2 = JSON.parse(await chrome.ev(`(() => {
      const r = BalatonCourse.lastRows()[0], pts = BalatonCourse.getPoints();
      const polar = polars[document.getElementById('boat').value];
      activeForecast = forecasts.icon_d2;
      window._legStartMs = r.legs[1].depMs;
      const chained = isochroneRoute(pts[1], pts[2], polar, false).totalTime;
      window._legStartMs = window._routeStartMs;
      const atStart = isochroneRoute(pts[1], pts[2], polar, false).totalTime;
      window._legStartMs = null; activeForecast = null;
      return JSON.stringify({ chained, atStart, got: r.legs[1].durationH });
    })()`));
    check('2. szakasz = önálló izokrón az 1. szakasz érkezésétől', Math.abs(L2.chained - L2.got) < 1e-9, JSON.stringify(L2));
    check('2. szakasz: az indulási idő számít (más, mint a pálya kezdetén)', Math.abs(L2.atStart - L2.got) > 1e-3, JSON.stringify(L2));
    check('eredmény: Pálya cím, Szakaszidők, Összesen', /Pálya: Szóló Rajt → Szóló Aliga → Szóló Almádi → Szóló Rajt/.test(R.text) && /Szakaszidők/.test(R.text) && /Összesen/.test(R.text), R.text.slice(0, 200));

    // --- GPX
    const G = JSON.parse(await chrome.ev(`(() => {
      const g = buildGpx(lastSnapshot);
      const doc = new DOMParser().parseFromString(g.xml, 'application/xml');
      return JSON.stringify({ err: !!doc.querySelector('parsererror'), trk: doc.getElementsByTagName('trk').length, wpt: doc.getElementsByTagName('wpt').length,
        wptNames: Array.from(doc.getElementsByTagName('wpt')).map(w => w.getElementsByTagName('name')[0].textContent),
        trkNames: Array.from(doc.getElementsByTagName('trk')).map(w => w.getElementsByTagName('name')[0].textContent),
        rteLast: Array.from(doc.getElementsByTagName('rtept')).slice(-1).map(w => w.getElementsByTagName('name')[0].textContent)[0],
        trkpt: doc.getElementsByTagName('trkpt').length, fn: shareFilenameParts() });
    })()`));
    check('GPX: érvényes XML, 3 szakasz (trk), 4 bója (wpt)', !G.err && G.trk === 3 && G.wpt === 4, JSON.stringify(G).slice(0, 400));
    check('GPX: nevek', G.wptNames[0] === 'Rajt: Szóló Rajt' && G.wptNames[3] === 'Cél: Szóló Rajt' && G.trkNames[1] === '2. szakasz: 1. bója → 2. bója' && G.rteLast === 'Cél: Szóló Rajt', JSON.stringify([G.wptNames, G.trkNames, G.rteLast]));
    check('GPX: fájlnév', G.fn.from === 'palya_szolo_rajt' && G.fn.to === 'szolo_rajt', JSON.stringify(G.fn));

    // --- megosztás oda-vissza
    const q = await chrome.ev(`lastShareQuery`);
    check('a link tartalmazza a módot és a pályát, from/to nélkül', /(^|&)mode=palya(&|$)/.test(q) && /(^|&)pts=szolo_rajt~szolo_aliga~szolo_almadi~szolo_rajt(&|$)/.test(q) && !/(^|&)(from|to)=/.test(q) && /(^|&)r=/.test(q), q);
    ok('link hossza', q.length + ' karakter');
    await open(chrome, NEW + '/?' + q);
    const S = JSON.parse(await chrome.ev(`(() => {
      const tbl = document.querySelector('#courseLegsBest table');
      return JSON.stringify({ course: BalatonCourse.isCourseMode(), pts: BalatonCourse.getPoints().map(p => p.key).join(','),
        durs: tbl ? Array.from(tbl.querySelectorAll('tbody td.leg-dur')).map(td => +td.dataset.min) : null,
        total: tbl ? +tbl.querySelector('td.leg-total').dataset.min : null,
        deps: tbl ? Array.from(tbl.querySelectorAll('tbody td.leg-dep')).map(td => td.textContent) : null,
        text: document.getElementById('result').innerText, recalc: !document.getElementById('recalcBtn').hidden,
        ab: document.getElementById('abPointsRow').hidden, legs: lastSnapshot && lastSnapshot.legs && lastSnapshot.legs.length,
        q2: lastShareQuery });
    })()`));
    check('megosztott link: Pálya mód és a pálya visszajön', S.course && S.ab && S.pts === 'szolo_rajt,szolo_aliga,szolo_almadi,szolo_rajt', JSON.stringify(S).slice(0, 300));
    check('megosztott link: a mentett pálya szakaszidői megegyeznek', S.durs && S.durs.join(',') === R.durs.join(',') && S.total === R.total && S.deps.join(',') === R.deps.join(','), JSON.stringify([S.durs, R.durs, S.deps, R.deps]));
    check('megosztott link: mentett útvonal felirat és Számold újra gomb', /mentett útvonal/.test(S.text) && S.recalc);
    check('megosztott link újramegosztva változatlan', S.q2 === q);
    const G2 = JSON.parse(await chrome.ev(`(() => { const g = buildGpx(lastSnapshot); const d = new DOMParser().parseFromString(g.xml, 'application/xml');
      return JSON.stringify({ trk: d.getElementsByTagName('trk').length, wpt: d.getElementsByTagName('wpt').length }); })()`));
    check('megosztott linkből is GPX minden szakasszal', G2.trk === 3 && G2.wpt === 4, JSON.stringify(G2));
    await chrome.ev(SETUP);
    await chrome.ev(`document.getElementById('recalcBtn').click(); 1`);
    for (let i = 0; i < 150; i++) { if (await chrome.ev(`!!(BalatonCourse.lastRows() && !/mentett útvonal/.test(document.getElementById('result').innerText) && /Összesen/.test(document.getElementById('result').innerText))`)) break; await sleep(200); }
    const RC = JSON.parse(await chrome.ev(`JSON.stringify(BalatonCourse.lastRows() ? BalatonCourse.lastRows()[0].legs.map(l => l.durationH) : [])`));
    check('Számold újra a megosztott pályán ugyanazt adja', RC.length === 3 && RC.every((d, i) => Math.abs(d - R.legs[i].durationH) < 1e-9), JSON.stringify([RC, R.legs.map(l => l.durationH)]));

    // --- vissza A→B módba
    await chrome.ev(`document.getElementById('planModeAb').click(); 1`);
    check('vissza A→B: a mezők és az eredeti gombfelirat', await chrome.ev(`!BalatonCourse.isCourseMode() && !document.getElementById('abPointsRow').hidden && document.getElementById('planBtn').textContent === 'Isochrone útvonal (összes kijelölt)' && document.querySelectorAll('.course-mark').length === 0`));

    // --- hibák
    await chrome.ev(`window.__alerts = []; BalatonCourse.setMode('course'); BalatonCourse.setPoints([{ key: 'szolo_rajt', lat: 46.948063, lon: 17.897098, name: 'Szóló Rajt' }]); 1`);
    await chrome.ev(`planFullRoute()`);
    check('egy pont: magyar hibaüzenet', /legalább két pont/.test((await chrome.ev(`(window.__alerts || []).join('|')`))));
    await chrome.ev(`window.__alerts = []; BalatonCourse.setPoints([{ key: 'szolo_rajt', lat: 46.948063, lon: 17.897098, name: 'Szóló Rajt' }, { key: 'szolo_rajt', lat: 46.948063, lon: 17.897098, name: 'Szóló Rajt' }]); 1`);
    await chrome.ev(`planFullRoute()`);
    check('azonos szomszédos pontok: magyar hibaüzenet', /ugyanaz/.test((await chrome.ev(`(window.__alerts || []).join('|')`))));

    // --- Verseny teljes pályájának betöltése
    await open(chrome, NEW + '/');
    await chrome.ev(SETUP);
    check('A→B módban a betöltés gomb rejtve van', await chrome.ev(`document.getElementById('courseLoadBlock').hidden`));
    await chrome.ev(`document.getElementById('planModeCourse').click(); 1`);
    check('Pálya módban a gomb látszik, magyar felirattal', await chrome.ev(`!document.getElementById('courseLoadBlock').hidden && document.getElementById('courseLoadBtn').textContent === 'Verseny teljes pályájának betöltése'`));
    const RACES = {
      'byc-szolo': null,
      'kekszalag-2026': 'kekszalag_rajt_cel,kekszalag_1,kekszalag_2s,kekszalag_3,kekszalag_rajt_cel',
      'feher-szalag-2026': 'feher_rajt_cel,feher_1,feher_2s,feher_3,feher_rajt_cel',
      'flexfleet-2026': null,
      'ezustszalag-2025': null
    };
    for (const id of Object.keys(RACES)) {
      const r = JSON.parse(await chrome.ev(`(() => { BalatonMarks.selectRace(${JSON.stringify(id)}, { silent: true }); BalatonCourse.setPoints([]); window.confirm = () => { window.__asked = (window.__asked || 0) + 1; return true; };
        const b = document.getElementById('courseLoadBtn'); const dis = b.disabled; if (!dis) b.click();
        return JSON.stringify({ dis, note: document.getElementById('courseLoadNote').textContent, keys: BalatonCourse.getPoints().map(p => p.key).join(','), asked: window.__asked || 0 }); })()`));
      if (RACES[id]) check('betöltés: ' + id + ' a hivatalos sorrendben', !r.dis && r.keys === RACES[id] && r.asked === 0, JSON.stringify(r));
      else check('betöltés: ' + id + ' inaktív, magyar megjegyzéssel, nem talál ki pályát', r.dis && r.keys === '' && /nem tölthető be/.test(r.note), JSON.stringify(r));
    }
    // megerősítés
    const C1 = JSON.parse(await chrome.ev(`(() => { BalatonMarks.selectRace('feher-szalag-2026', { silent: true });
      BalatonCourse.setPoints([{ key: 'szolo_rajt', lat: 46.948063, lon: 17.897098, name: 'Szóló Rajt' }, { key: 'szolo_aliga', lat: 46.983157, lon: 18.156025, name: 'Szóló Aliga' }]);
      let asked = null; window.confirm = (m) => { asked = m; return false; };
      document.getElementById('courseLoadBtn').click();
      const keptNo = BalatonCourse.getPoints().map(p => p.key).join(',');
      window.confirm = (m) => { asked = m; return true; };
      document.getElementById('courseLoadBtn').click();
      return JSON.stringify({ asked, keptNo, after: BalatonCourse.getPoints().map(p => p.key).join(',') }); })()`));
    check('megerősítés: elutasítva a lista marad', C1.keptNo === 'szolo_rajt,szolo_aliga', JSON.stringify(C1));
    check('megerősítés: magyar kérdés, elfogadva a lista lecserélődik', /Lecseréled/.test(C1.asked) && C1.after === RACES['feher-szalag-2026'], JSON.stringify(C1));
    check('a betöltött pálya a térképen is megjelenik (R/C + 3 bója)', (await chrome.ev(`Array.from(document.querySelectorAll('.course-mark')).map(e => e.textContent).join(',')`)) === '1,2,3,R/C');
    // számítás a betöltött pályán, link oda-vissza
    await chrome.ev(`planFullRoute()`);
    const LR = JSON.parse(await chrome.ev(`(() => { const r = BalatonCourse.lastRows()[0]; const tbl = document.querySelector('#courseLegsBest table');
      return JSON.stringify({ ok: r.ok, n: r.legs.length, t: r.t, sum: r.legs.reduce((a, l) => a + l.durationH, 0),
        durs: Array.from(tbl.querySelectorAll('tbody td.leg-dur')).map(td => +td.dataset.min), total: +tbl.querySelector('td.leg-total').dataset.min, q: lastShareQuery }); })()`));
    check('betöltött pálya kiszámolva: 4 szakasz, összeg = összidő', LR.ok && LR.n === 4 && Math.abs(LR.sum - LR.t) < 1e-9 && LR.durs.reduce((a, b) => a + b, 0) === LR.total, JSON.stringify(LR));
    check('betöltött pálya linkje: mode + pts', /mode=palya/.test(LR.q) && /pts=feher_rajt_cel~feher_1~feher_2s~feher_3~feher_rajt_cel/.test(LR.q), LR.q);
    await open(chrome, NEW + '/?' + LR.q);
    const LS = JSON.parse(await chrome.ev(`(() => { const tbl = document.querySelector('#courseLegsBest table');
      return JSON.stringify({ course: BalatonCourse.isCourseMode(), pts: BalatonCourse.getPoints().map(p => p.key).join(','), durs: Array.from(tbl.querySelectorAll('tbody td.leg-dur')).map(td => +td.dataset.min), btnDis: document.getElementById('courseLoadBtn').disabled }); })()`));
    check('betöltött pálya linkje oda-vissza', LS.course && LS.pts === RACES['feher-szalag-2026'] && LS.durs.join(',') === LR.durs.join(','), JSON.stringify(LS));

    // --- angol szöveg
    await open(chrome, NEW + '/?' + q);
    const texts = await chrome.ev(`(() => {
      const els = [document.getElementById('pointsCard'), document.getElementById('result')];
      const attrs = Array.from(document.querySelectorAll('#pointsCard [aria-label], #pointsCard [title], #pointsCard [placeholder], .course-mark-icon')).map(e => [e.getAttribute('aria-label'), e.getAttribute('title'), e.getAttribute('placeholder')].filter(Boolean).join(' '));
      return els.map(e => e.innerText).join('\\n') + '\\n' + attrs.join('\\n');
    })()`);
    const EN = /\b(the|and|start|finish|course|leg|legs|add|remove|delete|move|up|down|total|mark|marks|point|points|clear|share|download|time|from|to|route|reorder|empty|saved|current|position)\b/i;
    const enHit = texts.split('\n').filter(l => EN.test(l));
    check('nincs angol felirat (Pálya mód, eredmény)', !enHit.length, enHit.join(' | '));
    check('nincs JS-hiba / konzolhiba', !chrome.errs.length, chrome.errs.join(' | '));
  } finally {
    chrome.close(); baseSrv.srv.close(); newSrv.srv.close();
  }
}

chromeTests().then(() => {
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}).catch(e => { console.error(e); process.exit(2); });

#!/usr/bin/env node
// GitHub #4 és #5 (+ A→B GPS) regressziós tesztek:
//   - #4: Aiolos Keszthely–Balatonfüred minden szakasza 5 m-es sűrű mintázással is 100% vízen marad.
//   - #5: Vízen kívüli cél / rajt (motor + A→B UI + Pálya mód + A→B GPS) elutasítása magyar üzenettel.
//   - Kontroll: minden beépített preset és versenybója vízen van; érvényes közeli cél tervezhető marad.
//
// Futtatás: node tests/test-issue4-5-water.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const NOW = Date.parse('2026-07-12T07:50:00.000Z');

let passed = 0, failed = 0;
function ok(name, extra) { passed++; console.log('ok  ', name + (extra ? '  [' + extra + ']' : '')); }
function bad(name, msg) { failed++; console.log('FAIL', name, msg || ''); }
function check(name, cond, detail) { if (cond) ok(name, typeof detail === 'string' && cond ? detail : ''); else bad(name, detail); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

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
  const dbg = 9700 + Math.floor(Math.random() * 200);
  const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'br-issue45-'));
  const proc = spawn('google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--user-data-dir=' + udd, '--remote-debugging-port=' + dbg, '--window-size=1200,900', 'about:blank'], { stdio: 'ignore' });
  let tabs = null;
  for (let i = 0; i < 60 && !tabs; i++) {
    try { const r = await fetch('http://127.0.0.1:' + dbg + '/json'); if (r.ok) tabs = await r.json(); } catch (e) {}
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
    const i = ++id;
    const tm = setTimeout(() => { if (pend[i]) { delete pend[i]; rej(new Error('CDP timeout ' + method)); } }, 180000);
    pend[i] = (d) => { clearTimeout(tm); res(d); };
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source:
    'window.alert = m => { (window.__alerts = window.__alerts || []).push(String(m)); };\n' +
    'window.__NOW = ' + NOW + ';\n' +
    'const __realNow = Date.now.bind(Date);\n' +
    'Date.now = () => (window.__NOW != null ? window.__NOW : __realNow());\n' +
    'window.BR_MEANDER_URL = "";\n'
  });
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) { const d = r.result.exceptionDetails; throw new Error((d.exception && (d.exception.description || d.exception.value)) || d.text); }
    return r.result.result.value;
  };
  const close = () => { try { ws.close(); } catch (e) {} proc.kill('SIGKILL'); try { fs.rmSync(udd, { recursive: true, force: true }); } catch (e) {} };
  return { ev, send, errs, close };
}

async function open(chrome, url) {
  await chrome.send('Page.navigate', { url: 'about:blank' });
  await sleep(100);
  await chrome.send('Page.navigate', { url });
  for (let i = 0; i < 150; i++) {
    try {
      if (await chrome.ev('document.readyState === "complete" && !!(window.BalatonMarks && BalatonMarks.isReady())')) break;
    } catch (e) {}
    await sleep(100);
  }
  await sleep(300);
}

(async () => {
  const { srv, port } = await serve(ROOT);
  const chrome = await startChrome();
  try {
    await open(chrome, 'http://127.0.0.1:' + port + '/');

    const res = JSON.parse(await chrome.ev(`(async () => {
      const T0 = Date.parse('2026-07-12T08:00:00Z');
      const times = [0, 15, 16, 2160].map(m => T0 + m * 60000);
      function mkFc(dirs) {
        const lons = [17.35, 17.72, 18.04];
        const pts = lons.map((lon, i) => ({
          lat: 46.90, lon, times,
          spd: times.map(() => 12),
          dir: times.map(() => dirs[i])
        }));
        return { model: 'icon_d2', fetched: T0, points: pts, from: times[0], until: times[times.length - 1], days: 2, runLabel: '06 UTC' };
      }
      window._routeStartMs = T0; window._legStartMs = T0;
      window._nowcastMode = 'none'; window._allowObs = false; window._blendHours = 0; window._meanderOnly = false;

      // --- #4: Aiolos Keszthely -> Balatonfüred előtt, 5m dense water check across ALL segments ---
      activeForecast = mkFc([315, 0, 45]);
      const t0 = performance.now();
      const r4 = isochroneRoute({ lat: 46.756538, lon: 17.262328 }, { lat: 46.93878, lon: 17.91093 }, polars.aiolos, false);
      const ms4 = Math.round(performance.now() - t0);
      let offSamples = 0, totalSamples = 0;
      for (let i = 0; i + 1 < r4.path.length; i++) {
        const a = { lat: r4.path[i][0], lon: r4.path[i][1] };
        const b = { lat: r4.path[i+1][0], lon: r4.path[i+1][1] };
        const N = Math.max(20, Math.ceil(haversineKm(a.lat, a.lon, b.lat, b.lon) / 0.005));
        for (let k = 0; k <= N; k++) {
          totalSamples++;
          const u = k / N;
          if (!onWater(a.lat + (b.lat - a.lat) * u, a.lon + (b.lon - a.lon) * u)) offSamples++;
        }
      }

      // --- #5: Off-water goal, off-water start, and nearby valid control ---
      activeForecast = mkFc([0, 0, 0]);
      const r5Goal = isochroneRoute({ lat: 46.93, lon: 17.92 }, { lat: 46.97, lon: 17.92 }, polars.elan310, false);
      const r5Start = isochroneRoute({ lat: 46.97, lon: 17.92 }, { lat: 46.93, lon: 17.92 }, polars.elan310, false);
      const r5Ctrl = isochroneRoute({ lat: 46.93, lon: 17.92 }, { lat: 46.95, lon: 17.92 }, polars.elan310, false);

      // --- Presets & race marks water check ---
      const offPresets = Object.entries(presets).filter(([, p]) => !onWater(p.lat, p.lon)).map(([k]) => k);
      const offMarks = [];
      const rList = (BalatonMarks.getRaces ? BalatonMarks.getRaces() : []);
      for (const race of rList) {
        for (const m of (race.marks || [])) if (!onWater(m.lat, m.lon)) offMarks.push(race.id + ':' + m.id);
      }

      // --- UI pre-run blocking: A->B off-water goal & start ---
      const fc0 = mkFc([0, 0, 0]);
      forecasts = { icon_d2: fc0 };
      allStations = {};
      document.querySelectorAll('input[name="fcModel"]').forEach(i => i.checked = i.value === 'icon_d2');
      document.getElementById('boat').value = 'elan310';
      document.getElementById('departNow').checked = false;
      document.getElementById('departAt').value = localDateTimeValue(new Date(T0)); onDepartChange();

      window.__alerts = [];
      currentPos = { lat: 46.93, lon: 17.92 };
      document.getElementById('targetSelect').value = 'manual'; onTargetChange();
      document.getElementById('manualLat').value = '46.97000';
      document.getElementById('manualLon').value = '17.92000';
      await planFullRouteGo();
      const uiGoalAlert = (window.__alerts || []).slice();
      const uiGoalText = document.getElementById('result').innerText;

      window.__alerts = [];
      currentPos = { lat: 46.97, lon: 17.92 };
      document.getElementById('manualLat').value = '46.93000';
      document.getElementById('manualLon').value = '17.92000';
      await planFullRouteGo();
      const uiStartAlert = (window.__alerts || []).slice();

      // --- Pálya mode addPoint off-water rejection ---
      window.__alerts = [];
      const courseOffAdded = BalatonCourse.addPoint({ lat: 46.97, lon: 17.92, name: 'Szárazföld' });
      const courseOffAlert = (window.__alerts || []).slice();

      // --- A->B GPS getLocation() checks (mocked geolocation) ---
      const origGeo = navigator.geolocation;
      function runGeoMock(lat, lon) {
        window.__alerts = [];
        const before = currentPos ? Object.assign({}, currentPos) : null;
        Object.defineProperty(navigator, 'geolocation', {
          configurable: true,
          value: { getCurrentPosition: (okCb) => okCb({ coords: { latitude: lat, longitude: lon } }) }
        });
        getLocation();
        return {
          alerts: window.__alerts.slice(),
          status: document.getElementById('locStatus').textContent,
          changed: !before || Math.abs(currentPos.lat - before.lat) > 1e-6 || Math.abs(currentPos.lon - before.lon) > 1e-6,
          pos: currentPos ? Object.assign({}, currentPos) : null,
          posOnWater: currentPos ? onWater(currentPos.lat, currentPos.lon) : false
        };
      }
      currentPos = { lat: 46.93, lon: 17.92 };
      const gpsOutLake = runGeoMock(47.4979, 19.0402); // Budapest
      const gpsFarLand = runGeoMock(46.97, 17.92);     // >300m inland north of Balaton
      // Find a real shore point ~100m inland that snaps to water within 300m
      let shorePt = null;
      for (let dLat = 0.0005; dLat < 0.02; dLat += 0.0005) {
        const la = 46.93878 + dLat, lo = 17.91093;
        if (!onWater(la, lo) && BalatonMarks.nearestNavigable(la, lo, 300)) { shorePt = { lat: la, lon: lo }; break; }
      }
      const gpsShoreSnap = shorePt ? runGeoMock(shorePt.lat, shorePt.lon) : null;
      Object.defineProperty(navigator, 'geolocation', { configurable: true, value: origGeo });

      return JSON.stringify({
        i4: { ok: r4.ok, totalMin: +(r4.totalTime * 60).toFixed(2), pathLen: r4.path.length, ms4, totalSamples, offSamples },
        i5: {
          goal: { ok: r5Goal.ok, pathLen: r5Goal.path.length, offWater: r5Goal.offWater },
          start: { ok: r5Start.ok, pathLen: r5Start.path.length, offWater: r5Start.offWater },
          ctrl: { ok: r5Ctrl.ok, pathLen: r5Ctrl.path.length, totalMin: +(r5Ctrl.totalTime * 60).toFixed(2) }
        },
        presetCount: Object.keys(presets).length, offPresets, offMarks,
        uiGoalAlert, uiGoalText, uiStartAlert,
        courseOffAdded, courseOffAlert,
        gpsOutLake, gpsFarLand, gpsShoreSnap
      });
    })()`));

    console.log('--- #4: Partérintés-ellenőrzés (5 m sűrű mintázás)');
    check('#4 Aiolos Keszthely–Balatonfüred: célba ér, 0 vízen kívüli pont (5 m mintázás)',
      res.i4.ok === true && res.i4.offSamples === 0,
      res.i4.totalMin + ' p, ' + res.i4.pathLen + ' pont, ' + res.i4.offSamples + '/' + res.i4.totalSamples + ' kívüli minta, ' + res.i4.ms4 + ' ms');

    console.log('--- #5: Vízen kívüli cél és rajt (motor + UI + Pálya + GPS)');
    check('#5 motor: vízen kívüli cél (46.97, 17.92) -> ok=false, üres path',
      res.i5.goal.ok === false && res.i5.goal.pathLen === 0 && res.i5.goal.offWater === 'goal',
      JSON.stringify(res.i5.goal));
    check('#5 motor: vízen kívüli rajt (46.97, 17.92) -> ok=false, üres path',
      res.i5.start.ok === false && res.i5.start.pathLen === 0 && res.i5.start.offWater === 'start',
      JSON.stringify(res.i5.start));
    check('#5 kontroll: közeli vízi cél (46.95, 17.92) tervezhető marad',
      res.i5.ctrl.ok === true && res.i5.ctrl.pathLen >= 2,
      JSON.stringify(res.i5.ctrl));
    check('Minden beépített preset (' + res.presetCount + ' db) és versenybója vízen van',
      res.offPresets.length === 0 && res.offMarks.length === 0,
      'offPresets=' + res.offPresets.length + ', offMarks=' + res.offMarks.length);
    check('#5 A→B UI: vízen kívüli cél megakadályozva magyar üzenettel',
      res.uiGoalAlert.some(m => m.includes('célpont') && m.includes('vízfelületén')) && res.uiGoalText.includes('vízfelületén'),
      res.uiGoalAlert.join(' | '));
    check('#5 A→B UI: vízen kívüli rajt megakadályozva magyar üzenettel',
      res.uiStartAlert.some(m => m.includes('kezdőpont') && m.includes('vízfelületén')),
      res.uiStartAlert.join(' | '));
    check('#5 Pálya mód: vízen kívüli pont felvétele elutasítva magyar üzenettel',
      res.courseOffAdded === false && res.courseOffAlert.some(m => m.includes('vízfelületén')),
      res.courseOffAlert.join(' | '));
    check('A→B GPS: Balatonon kívüli pozíció elutasítva, currentPos változatlan',
      !res.gpsOutLake.changed && res.gpsOutLake.alerts.some(m => m.includes('Balaton környékén')),
      res.gpsOutLake.alerts.join(' | '));
    check('A→B GPS: >300 m-re parton lévő pozíció elutasítva, currentPos változatlan',
      !res.gpsFarLand.changed && res.gpsFarLand.alerts.some(m => m.includes('300 m')),
      res.gpsFarLand.alerts.join(' | '));
    check('A→B GPS: partközeli (<300 m) pozíció vízi pontra igazítva magyar jelzéssel',
      !!res.gpsShoreSnap && res.gpsShoreSnap.changed && res.gpsShoreSnap.posOnWater && (res.gpsShoreSnap.status.includes('vízi pont') || res.gpsShoreSnap.status.includes('igazítva')),
      res.gpsShoreSnap ? res.gpsShoreSnap.status : 'nincs partközeli tesztpont');
    check('Nincs JS konzolhiba', chrome.errs.length === 0, chrome.errs.join(' | '));

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed > 0) process.exitCode = 1;
  } finally {
    chrome.close();
    srv.close();
  }
})();

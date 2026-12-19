#!/usr/bin/env node
// GitHub #3 regressziós tesztek:
//   1) Előrejelzési időablakon túli célba érés tiltása, forrásfeliratozás és összefoglaló összhangja.
//   2) Félszeles / rövid szakaszos menetidő pontossága (törtlépéses célba érés, többbójás pálya, hosszabb utak).
//
// Futtatás: node tests/test-issue3-routing.js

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
  const dbg = 9600 + Math.floor(Math.random() * 300);
  const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'br-issue3-'));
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
    const i = ++id; pend[i] = res; ws.send(JSON.stringify({ id: i, method, params }));
    setTimeout(() => { if (pend[i]) { delete pend[i]; rej(new Error('CDP timeout ' + method)); } }, 180000);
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

    // ---------------- Case 2: Félszeles / rövid és hosszabb szakaszok ----------------
    console.log('--- 2. eset: félszeles és rövid szakaszok menetideje');
    const c2 = JSON.parse(await chrome.ev(`(() => {
      const T0 = Date.parse('2026-07-12T08:00:00Z');
      const times = []; for (let h = 0; h <= 36; h++) times.push(T0 + h * 3600000);
      function mkFc(dir, spd) {
        const pts = [];
        for (const la of [46.70, 46.85, 46.95, 47.05]) {
          for (const lo of [17.20, 17.50, 17.80, 17.97, 18.10]) {
            pts.push({ lat: la, lon: lo, times, spd: times.map(() => spd), dir: times.map(() => dir) });
          }
        }
        return { model: 'icon_d2', fetched: T0, points: pts, from: times[0], until: times[36], days: 2 };
      }
      window._routeStartMs = T0; window._legStartMs = null;
      window._nowcastMode = 'none'; window._allowObs = false; window._blendHours = 0; window._meanderOnly = false;

      // 2a: Exact Issue #3 Case 2 (Elan 310 & Aiolos)
      activeForecast = mkFc(90, 12);
      const S = { lat: 46.93, lon: 17.97 }, G = { lat: 46.96, lon: 17.97 };
      const d = haversineNM(S.lat, S.lon, G.lat, G.lon);
      const resBoats = {};
      for (const b of ['elan310', 'aiolos']) {
        const P = polars[b];
        const r = isochroneRoute(S, G, P, false);
        const v = getBoatSpeed(P, 12, 90).speed;
        const expMin = d / v * 60;
        const gotMin = r.totalTime * 60;
        const segSog = r.timed.length === 2 ? (haversineNM(r.timed[0].lat, r.timed[0].lon, r.timed[1].lat, r.timed[1].lon) / (r.timed[1].t - r.timed[0].t)) : null;
        resBoats[b] = { d, v, expMin, gotMin, pct: (gotMin / expMin - 1) * 100, pathN: r.path.length, ok: r.ok, segSog };
      }

      // 2b: Broad reach (135 deg) on same 1.8 NM leg
      activeForecast = mkFc(135, 12);
      const rBroad = isochroneRoute(S, G, polars.elan310, false);
      const vBroad = getBoatSpeed(polars.elan310, 12, 135).speed;
      const broad = { expMin: d / vBroad * 60, gotMin: rBroad.totalTime * 60, ok: rBroad.ok, pathN: rBroad.path.length };

      // 2c: Very short unobstructed leg (0.45 NM, reachable in < 1 step) + monotonicity across distances
      activeForecast = mkFc(90, 12);
      const mono = [];
      for (const dLat of [0.0075, 0.015, 0.03, 0.05]) {
        const g2 = { lat: 46.93 + dLat, lon: 17.97 };
        const dd = haversineNM(S.lat, S.lon, g2.lat, g2.lon);
        const r2 = isochroneRoute(S, g2, polars.elan310, false);
        const v2 = getBoatSpeed(polars.elan310, 12, 90).speed;
        mono.push({ d: dd, expMin: dd / v2 * 60, gotMin: r2.totalTime * 60, ok: r2.ok });
      }

      // 2d: Longer Balaton routes (10 NM & ~21 NM)
      const longer = [];
      for (const [name, s, g] of [
        ['10NM', { lat: 46.78, lon: 17.50 }, { lat: 46.86, lon: 17.72 }],
        ['22NM', { lat: 46.75, lon: 17.28 }, { lat: 46.89, lon: 17.81 }]
      ]) {
        const brg = calcBearing(s.lat, s.lon, g.lat, g.lon);
        activeForecast = mkFc((brg + 90) % 360, 12);
        const rL = isochroneRoute(s, g, polars.elan310, false);
        const vL = getBoatSpeed(polars.elan310, 12, 90).speed;
        const expAlongPath = rL.totalNM / vL * 60;
        longer.push({ name, ok: rL.ok, totalNM: rL.totalNM, gotMin: rL.totalTime * 60, expAlongPath, pct: (rL.totalTime * 60 / expAlongPath - 1) * 100 });
      }

      // 2e: Multi-mark course (2 short beam-reach legs)
      activeForecast = mkFc(90, 12);
      const pts3 = [
        { lat: 46.93, lon: 17.97, name: 'Rajt' },
        { lat: 46.96, lon: 17.97, name: '1. bója' },
        { lat: 46.93, lon: 17.97, name: 'Cél' }
      ];
      let legSum = 0, legOk = true;
      for (let k = 0; k < 2; k++) {
        window._legStartMs = T0 + legSum * 3600000;
        const rl = isochroneRoute(pts3[k], pts3[k + 1], polars.elan310, false);
        legSum += rl.totalTime;
        legOk = legOk && rl.ok;
      }
      window._legStartMs = null;
      const course2 = { ok: legOk, gotMin: legSum * 60, expMin: (2 * d / getBoatSpeed(polars.elan310, 12, 90).speed) * 60 };

      return JSON.stringify({ resBoats, broad, mono, longer, course2 });
    })()`));

    check('Elan 310 félszél 1,8 NM: célba ér, 2 pont, pontos poláridő (±1%)',
      c2.resBoats.elan310.ok && c2.resBoats.elan310.pathN === 2 && Math.abs(c2.resBoats.elan310.pct) < 1.0,
      'várt ' + c2.resBoats.elan310.expMin.toFixed(2) + ' p, kapott ' + c2.resBoats.elan310.gotMin.toFixed(2) + ' p (' + c2.resBoats.elan310.pct.toFixed(2) + '%)');
    check('Elan 310 lejátszó SOG = polársebesség (±0,05 kt)',
      Math.abs(c2.resBoats.elan310.segSog - c2.resBoats.elan310.v) < 0.05,
      'SOG ' + c2.resBoats.elan310.segSog.toFixed(2) + ' vs ' + c2.resBoats.elan310.v.toFixed(2) + ' kt');
    check('Aiolos félszél 1,8 NM: célba ér, 2 pont, pontos poláridő (±1%)',
      c2.resBoats.aiolos.ok && c2.resBoats.aiolos.pathN === 2 && Math.abs(c2.resBoats.aiolos.pct) < 1.0,
      'várt ' + c2.resBoats.aiolos.expMin.toFixed(2) + ' p, kapott ' + c2.resBoats.aiolos.gotMin.toFixed(2) + ' p (' + c2.resBoats.aiolos.pct.toFixed(2) + '%)');
    check('Elan 310 bőszél (135°) 1,8 NM: pontos poláridő (±1%)',
      c2.broad.ok && Math.abs(c2.broad.gotMin / c2.broad.expMin - 1) < 0.01,
      'várt ' + c2.broad.expMin.toFixed(2) + ' p, kapott ' + c2.broad.gotMin.toFixed(2) + ' p');
    check('Rövid távok (0,45–3,0 NM) pontosak (±1%) és szigorúan monotonok',
      c2.mono.every((m, i) => m.ok && Math.abs(m.gotMin / m.expMin - 1) < 0.01 && (i === 0 || m.gotMin > c2.mono[i - 1].gotMin)),
      c2.mono.map(m => m.d.toFixed(2) + 'NM:' + m.gotMin.toFixed(2) + 'p').join(', '));
    for (const L of c2.longer) {
      check('Hosszabb útvonal (' + L.name + '): célba ér és reális menetidő',
        L.ok && L.pct > -2 && L.pct < 8,
        L.totalNM.toFixed(1) + ' NM, ' + L.gotMin.toFixed(1) + ' p (polár a nyomvonalon: ' + L.expAlongPath.toFixed(1) + ' p, ' + L.pct.toFixed(1) + '%)');
    }
    check('2 szakaszos oda-vissza pálya: összidő = 2× poláridő (±1%)',
      c2.course2.ok && Math.abs(c2.course2.gotMin / c2.course2.expMin - 1) < 0.01,
      'várt ' + c2.course2.expMin.toFixed(2) + ' p, kapott ' + c2.course2.gotMin.toFixed(2) + ' p');

    // ---------------- Case 1: Előrejelzési időablakon túli célba érés ----------------
    console.log('--- 1. eset: előrejelzési időablak vége és szélforrás-összhang');
    const c1 = JSON.parse(await chrome.ev(`(async () => {
      const T0 = Date.parse('2027-07-12T08:00:00Z'); // 10:00 Europe/Budapest (CEST)
      window.__NOW = T0 - 5 * 60000;
      const times = [
        Date.parse('2027-07-12T06:05:00Z'),
        Date.parse('2027-07-12T07:05:00Z'),
        Date.parse('2027-07-12T08:05:00Z')
      ];
      const pts = [[46.95, 17.90], [46.95, 18.10]].map(([lat, lon]) => ({
        lat, lon, times, spd: [12, 12, 12], dir: [0, 0, 0]
      }));
      const fc = { model: 'icon_d2', fetched: T0, points: pts, from: times[0], until: times[2], days: 1, runLabel: '06 UTC' };
      forecasts = { icon_d2: fc };
      allStations = {};
      document.querySelectorAll('input[name="fcModel"]').forEach(inp => { inp.checked = inp.value === 'icon_d2'; });
      const ncSel = document.getElementById('nowcastMode');
      if (ncSel) { ncSel.value = 'none'; ncSel.dispatchEvent(new Event('change')); }
      window._nowcastMode = 'none';
      window._allowObs = false;
      window._blendHours = 0;
      document.getElementById('boat').value = 'elan310';
      document.getElementById('departNow').checked = false;
      document.getElementById('departAt').value = localDateTimeValue(new Date(T0));
      onDepartChange();
      document.getElementById('startSelect').value = 'fured'; applyStartPosition();
      document.getElementById('targetSelect').value = 'manual'; onTargetChange();
      document.getElementById('manualLat').value = '46.93000';
      document.getElementById('manualLon').value = '17.97000';

      await planFullRouteGo();
      const uiHtml = document.getElementById('result').innerHTML;
      const uiText = document.getElementById('result').innerText;

      // Direct router check for same scenario
      activeForecast = fc;
      window._routeStartMs = T0; window._legStartMs = null; window._meanderOnly = false;
      const r5 = isochroneRoute({ lat: 46.93878, lon: 17.91093 }, { lat: 46.93, lon: 17.97 }, polars.elan310, false);

      // Expired forecast (until < start)
      window._routeStartMs = times[2] + 10 * 60000;
      const rExp = isochroneRoute({ lat: 46.93878, lon: 17.91093 }, { lat: 46.93, lon: 17.97 }, polars.elan310, false);

      // Short leg genuinely reachable within the 5-minute window (~0.4 NM)
      window._routeStartMs = T0;
      const rShortOk = isochroneRoute({ lat: 46.93878, lon: 17.91093 }, { lat: 46.93878, lon: 17.9206 }, polars.elan310, false);

      // nowcastNote when default wind IS present in windSegments
      const defNote = nowcastNote([{ windSegments: [{ t: 0, src: 'forecast' }, { t: 0.1, src: 'default' }] }]);

      return JSON.stringify({
        uiText,
        hasLeggyorsabb: uiHtml.includes('leggyorsabb'),
        r5: { ok: r5.ok, partial: r5.partial, totalMin: r5.totalTime * 60, horizonMin: r5.horizonH * 60, distLeftNM: r5.distLeftNM, srcs: r5.windSegments.map(s => s.src) },
        rExp: { ok: rExp.ok, partial: rExp.partial, totalMin: rExp.totalTime * 60, horizonMin: rExp.horizonH * 60 },
        rShortOk: { ok: rShortOk.ok, totalMin: rShortOk.totalTime * 60, srcs: rShortOk.windSegments.map(s => s.src) },
        defNote
      });
    })()`));

    check('5 perces ablak: nem ér be (ok=false, partial=true)',
      c1.r5.ok === false && c1.r5.partial === true,
      'ok=' + c1.r5.ok + ', partial=' + c1.r5.partial);
    check('5 perces ablak: horizont és menetidő <= 5 perc',
      Math.abs(c1.r5.horizonMin - 5) < 0.01 && c1.r5.totalMin <= 5.01,
      'horizon=' + c1.r5.horizonMin.toFixed(2) + ' p, t=' + c1.r5.totalMin.toFixed(2) + ' p');
    check('5 perces ablak: nincs alapértelmezett (default) szél a szakaszokban',
      c1.r5.srcs.length > 0 && c1.r5.srcs.every(s => s === 'forecast'),
      'srcs=' + JSON.stringify(c1.r5.srcs));
    check('5 perces ablak UI: "nem ért be" + "5 p után", nincs "leggyorsabb" és nincs "alapértelmezett"',
      c1.uiText.includes('nem ért be') && c1.uiText.includes('5 p után') && !c1.hasLeggyorsabb && !c1.uiText.toLowerCase().includes('alapértelmezett'),
      c1.uiText.replace(/\s+/g, ' ').slice(0, 260));
    check('Lejárt előrejelzés (until < indulás): 0 perc, nem ért be',
      c1.rExp.ok === false && c1.rExp.partial === true && c1.rExp.horizonMin === 0 && c1.rExp.totalMin === 0,
      JSON.stringify(c1.rExp));
    check('5 perces ablakon belül elérhető rövid táv (~0,4 NM): célba ér, csak előrejelzés',
      c1.rShortOk.ok === true && c1.rShortOk.totalMin <= 5 && c1.rShortOk.srcs.every(s => s === 'forecast'),
      JSON.stringify(c1.rShortOk));
    check('nowcastNote jelzi, ha alapértelmezett szél szerepel (nincs ellentmondó felirat)',
      c1.defNote.includes('alapértelmezett') && !c1.defNote.includes('semmi nem keveredik'),
      c1.defNote);
    check('Nincs JS konzolhiba', chrome.errs.length === 0, chrome.errs.join(' | '));

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed > 0) process.exitCode = 1;
  } finally {
    chrome.close();
    srv.close();
  }
})();

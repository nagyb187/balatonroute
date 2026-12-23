#!/usr/bin/env node
// GitHub #6 regressziós tesztek:
//   - Térben indexelt pontos szakasz–vízmaszk határmetszés (mintavételi rés nélkül).
//   - #6 reprodukciós eset: 492,6 m partközeli szakasz 33,5 m kiszögelléssel -> sikeres, végig vízen haladó kerülő (0,5 m és 1 m független mintázással 0 kívüli pont), pontos poláridővel.
//   - Lehetetlen / szárazfölddel blokkolt esetek: nem jelez sikeres érkezést (ok=false, partial=true).
//   - Tihanyi hajóút (csatorna) kivétel működik.
//   - #4 Keszthely–Balatonfüred Aiolos és #5 vízen kívüli rajt/cél kontroll.
//
// Futtatás: node tests/test-issue6-water-detour.js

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
  const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'br-issue6-test-'));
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

(async () => {
  const { srv, port } = await serve(ROOT);
  const chrome = await startChrome();
  try {
    await chrome.send('Page.navigate', { url: 'http://127.0.0.1:' + port + '/' });
    for (let i = 0; i < 150; i++) {
      try { if (await chrome.ev('document.readyState === "complete" && !!(window.BalatonMarks && BalatonMarks.isReady())')) break; } catch (e) {}
      await sleep(100);
    }
    await sleep(300);

    const res = JSON.parse(await chrome.ev(`(() => {
      const T0 = Date.parse('2026-07-12T08:00:00Z');
      function mkFc(dirs, horizonMin = 2160) {
        const times = [0, 15, 16, horizonMin].filter((v, i, a) => v <= horizonMin && a.indexOf(v) === i).map(m => T0 + m * 60000);
        if (times[times.length - 1] < T0 + horizonMin * 60000) times.push(T0 + horizonMin * 60000);
        const lons = [17.35, 17.72, 18.04];
        const pts = lons.map((lon, i) => ({ lat: 46.90, lon, times, spd: times.map(() => 12), dir: times.map(() => dirs[i]) }));
        return { model: 'icon_d2', fetched: T0, points: pts, from: times[0], until: times[times.length - 1], days: 2, runLabel: '06 UTC' };
      }
      function denseCheck(path, spacingM) {
        let total = 0, off = 0, segFail = 0;
        for (let i = 1; i < path.length; i++) {
          const a = { lat: path[i - 1][0], lon: path[i - 1][1] };
          const b = { lat: path[i][0], lon: path[i][1] };
          if (!segmentOnWater(a, b)) segFail++;
          const dM = haversineKm(a.lat, a.lon, b.lat, b.lon) * 1000;
          const n = Math.max(2, Math.ceil(dM / spacingM));
          for (let k = 0; k <= n; k++) {
            const t = k / n;
            total++;
            if (!onWater(a.lat + (b.lat - a.lat) * t, a.lon + (b.lon - a.lon) * t)) off++;
          }
        }
        return { total, off, segFail };
      }
      function polarPathTimeMin(path, polar) {
        let tH = 0;
        for (let i = 1; i < path.length; i++) {
          const a = { lat: path[i - 1][0], lon: path[i - 1][1] };
          const b = { lat: path[i][0], lon: path[i][1] };
          const dNM = haversineNM(a.lat, a.lon, b.lat, b.lon);
          const w = getWindAt(a.lat, a.lon, T0 + tH * 3600000);
          const twa = angleDiff(calcBearing(a.lat, a.lon, b.lat, b.lon), w.dir);
          const spd = Math.max(getBoatSpeed(polar, w.spd, twa).speed, 0.55);
          tH += dNM / spd;
        }
        return tH * 60;
      }

      window._routeStartMs = T0; window._legStartMs = T0;
      window._nowcastMode = 'none'; window._allowObs = false; window._blendHours = 0; window._meanderOnly = false;

      // 1. Issue #6 exact repro
      activeForecast = mkFc([0, 0, 0]);
      const a6 = { lat: 46.74684, lon: 17.34445 };
      const b6 = { lat: 46.74774, lon: 17.35078 };
      const segDirect40 = segmentOnWater(a6, b6, 8, 0.04);
      const segDirect5 = segmentOnWater(a6, b6, 8, 0.005);
      const midOff = !onWater(46.74729, 17.347615);
      const t0 = performance.now();
      const r6 = isochroneRoute(a6, b6, polars.aiolos, false);
      const ms6 = performance.now() - t0;
      const d6_05m = denseCheck(r6.path, 0.5);
      const d6_1m = denseCheck(r6.path, 1.0);
      const directM = haversineKm(a6.lat, a6.lon, b6.lat, b6.lon) * 1000;
      const actualM = r6.totalNM * 1852;
      const expectedMin = polarPathTimeMin(r6.path, polars.aiolos);

      // 2. Land-blocked impossible case (opposite sides of Tihany peninsula, 15 min horizon:
      // straight line over land would take ~11 min, sailing around Tihany takes >35 min -> MUST fail)
      activeForecast = mkFc([0, 0, 0], 25);
      const pWest = { lat: 46.895, lon: 17.850 };
      const pEast = { lat: 46.925, lon: 17.910 };
      const rBlocked = isochroneRoute(pWest, pEast, polars.aiolos, false);
      const dBlocked = denseCheck(rBlocked.path, 1.0);

      // 3. Horizon-blocked detour on #6 (1 min horizon < 2.35 min required -> MUST fail)
      activeForecast = mkFc([0, 0, 0], 1);
      const rShortH = isochroneRoute(a6, b6, polars.aiolos, false);

      // 4. Tihany channel corridor exception
      let channelAllOk = true;
      for (let i = 0; i < TIHANY_CHANNEL.length - 1; i++) {
        if (!segmentOnWater(TIHANY_CHANNEL[i], TIHANY_CHANNEL[i + 1])) channelAllOk = false;
      }

      // 5. #4 Keszthely-Balatonfured Aiolos + #5 off-water guards
      activeForecast = mkFc([315, 0, 45]);
      const t4 = performance.now();
      const r4 = isochroneRoute({ lat: 46.756538, lon: 17.262328 }, { lat: 46.93878, lon: 17.91093 }, polars.aiolos, false);
      const ms4 = performance.now() - t4;
      const d4_5m = denseCheck(r4.path, 5.0);
      const r5Goal = isochroneRoute({ lat: 46.93, lon: 17.92 }, { lat: 46.97, lon: 17.92 }, polars.elan310, false);
      const r5Start = isochroneRoute({ lat: 46.97, lon: 17.92 }, { lat: 46.93, lon: 17.92 }, polars.elan310, false);

      return JSON.stringify({
        segDirect40, segDirect5, midOff,
        r6: { ok: r6.ok, partial: r6.partial, pathLen: r6.path.length, totalMin: r6.totalTime * 60, expectedMin, extraM: actualM - directM, ms: ms6, d05: d6_05m, d1: d6_1m },
        rBlocked: { ok: rBlocked.ok, partial: rBlocked.partial, pathLen: rBlocked.path.length, d1: dBlocked, bothOnWater: onWater(pWest.lat, pWest.lon) && onWater(pEast.lat, pEast.lon) },
        rShortH: { ok: rShortH.ok, partial: rShortH.partial },
        channelAllOk,
        r4: { ok: r4.ok, pathLen: r4.path.length, totalMin: r4.totalTime * 60, ms: ms4, d5: d4_5m },
        r5Goal: { ok: r5Goal.ok, pathLen: r5Goal.path.length, offWater: r5Goal.offWater },
        r5Start: { ok: r5Start.ok, pathLen: r5Start.path.length, offWater: r5Start.offWater },
      });
    })()`));

    console.log('--- #6: Pontos vízmaszk-metszés és helyi kerülő');
    check('#6 közvetlen A–B szakasz elutasítva (segmentOnWater 40 m és 5 m paraméterrel is false)',
      res.segDirect40 === false && res.segDirect5 === false && res.midOff === true,
      JSON.stringify({ segDirect40: res.segDirect40, segDirect5: res.segDirect5, midOff: res.midOff }));
    check('#6 útvonal sikeres kerülővel célba ér (ok=true, >=3 pont, kis többlettáv)',
      res.r6.ok === true && res.r6.partial === false && res.r6.pathLen >= 3 && res.r6.extraM >= 0 && res.r6.extraM < 20,
      res.r6.pathLen + ' pont, +' + res.r6.extraM.toFixed(2) + ' m többlettáv, ' + res.r6.ms.toFixed(1) + ' ms');
    check('#6 végleges nyomvonal 0,5 m és 1 m sűrű mintázással is 100% vízen marad (0 határmetszés)',
      res.r6.d05.off === 0 && res.r6.d1.off === 0 && res.r6.d05.segFail === 0,
      '0.5m: ' + res.r6.d05.off + '/' + res.r6.d05.total + ', 1m: ' + res.r6.d1.off + '/' + res.r6.d1.total);
    const timeErrPct = Math.abs(res.r6.totalMin - res.r6.expectedMin) / res.r6.expectedMin * 100;
    check('#6 kerülő menetideje egyezik a polárral újraszámolt idővel (±1%)',
      timeErrPct < 1.0,
      'router ' + res.r6.totalMin.toFixed(3) + ' p vs polár ' + res.r6.expectedMin.toFixed(3) + ' p (' + timeErrPct.toFixed(2) + '%)');

    console.log('--- Blokkolt / lehetetlen esetek és csatornakivétel');
    check('Szárazfölddel elválasztott két vízi pont (Tihany, 25 p horizont) -> ok=false, partial=true, részleges út 100% vízen',
      res.rBlocked.bothOnWater && res.rBlocked.ok === false && res.rBlocked.partial === true && res.rBlocked.pathLen >= 2 && res.rBlocked.d1.off === 0 && res.rBlocked.d1.segFail === 0,
      JSON.stringify(res.rBlocked));
    check('Időhorizontnál hosszabb kerülő (#6, 1 p horizont) -> ok=false, partial=true',
      res.rShortH.ok === false && res.rShortH.partial === true,
      JSON.stringify(res.rShortH));
    check('Tihanyi hajóút (TIHANY_CHANNEL) szakaszai továbbra is végig vízen érvényesek',
      res.channelAllOk === true);

    console.log('--- #4 és #5 regresszió');
    check('#4 Aiolos Keszthely–Balatonfüred: ok=true, 0 kívüli pont (5 m) és gyors (<2000 ms)',
      res.r4.ok === true && res.r4.d5.off === 0 && res.r4.d5.segFail === 0 && res.r4.ms < 2000,
      res.r4.totalMin.toFixed(2) + ' p, ' + res.r4.pathLen + ' pont, ' + res.r4.d5.off + '/' + res.r4.d5.total + ' kívüli, ' + res.r4.ms.toFixed(0) + ' ms');
    check('#5 vízen kívüli cél és rajt elutasítva',
      res.r5Goal.ok === false && res.r5Goal.offWater === 'goal' && res.r5Start.ok === false && res.r5Start.offWater === 'start');
    check('Nincs JS konzolhiba', chrome.errs.length === 0, chrome.errs.join(' | '));
  } finally {
    chrome.close();
    srv.close();
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();

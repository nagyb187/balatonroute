#!/usr/bin/env node
// Tihanyi-félsziget maszk és kardinális bója alapú hajózóút regressziós tesztek:
//   - Szárazföldi pontok (Tihanyrév, MOL Horgásztanya, keleti part) -> onWater === false.
//   - Kardinális bóják mögötti tiltott sekély zónák (ÉNY-i Q(6)+LFl déli kardinálisok, ÉK-i Gödrös kardinálisok, DK-i Q északi kardinálisok) -> onWater === false.
//   - Tihanyi hajóút (TIHANY_CHANNEL) pontjai, szakaszai és a Tihany rév versenykapu -> onWater === true.
//   - Valódi félszigetkerülő útvonalak (Balatonfüred <-> Örvényes/Sajkod kétféle szélirányban):
//     mindegyik sikeresen célba ér, 2 m sűrű mintázással 0 part- vagy kardinális-zóna sértéssel.
//
// Futtatás: node tests/test-tihany-strait.js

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
  const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'br-tihany-test-'));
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

    const res = JSON.parse(await chrome.ev(`(() => {
      const T0 = Date.parse('2026-07-12T08:00:00.000Z');
      function mkFc(dirs, horizonMin = 2160) {
        const times = [0, 15, 16, horizonMin].filter((v, i, a) => v <= horizonMin && a.indexOf(v) === i).map(m => T0 + m * 60000);
        if (times[times.length - 1] < T0 + horizonMin * 60000) times.push(T0 + horizonMin * 60000);
        const lons = [17.35, 17.72, 18.04];
        const pts = lons.map((lon, i) => ({ lat: 46.90, lon, times, spd: times.map(() => 12), dir: times.map(() => dirs[i]) }));
        return { model: 'icon_d2', fetched: T0, points: pts, from: times[0], until: times[times.length - 1], days: 2, runLabel: '06 UTC' };
      }
      function denseCheck(path, stepM) {
        let total = 0, off = 0, inTihany = 0, inForbidden = 0, segFail = 0;
        for (let i = 0; i < path.length - 1; i++) {
          const a = { lat: path[i][0], lon: path[i][1] };
          const b = { lat: path[i + 1][0], lon: path[i + 1][1] };
          if (!segmentOnWater(a, b)) segFail++;
          const km = haversineKm(a.lat, a.lon, b.lat, b.lon);
          const n = Math.max(2, Math.ceil((km * 1000) / stepM));
          for (let k = 0; k <= n; k++) {
            const t = k / n;
            const la = a.lat + (b.lat - a.lat) * t;
            const lo = a.lon + (b.lon - a.lon) * t;
            total++;
            if (!onWater(la, lo)) off++;
            if (pointInPolygon(la, lo, tihanyLand)) inTihany++;
            for (let f = 0; f < extraForbidden.length; f++) {
              if (pointInPolygon(la, lo, extraForbidden[f])) inForbidden++;
            }
          }
        }
        return { total, off, inTihany, inForbidden, segFail };
      }

      window._routeStartMs = T0; window._legStartMs = T0;
      window._nowcastMode = 'none'; window._allowObs = false; window._blendHours = 0; window._meanderOnly = false;

      // 1. Direct off-water checks (land + cardinal forbidden zones)
      const mustBeOff = [
        ['Tihanyrév szárazföld', 46.8895, 17.8910],
        ['Tihanyrév partközeli szárazföld', 46.8890, 17.8895],
        ['MOL Horgásztanya part', 46.8908, 17.8780],
        ['Tihany keleti part', 46.8965, 17.8955],
        ['ÉNY-i Q(6)+LFl kardinálisok mögött (D)', 46.8965, 17.8995],
        ['ÉNY-i Q(6)+LFl kardinálisok mögött (K)', 46.8980, 17.9010],
        ['Belső Q(6)+LFl déli kardinális (1323098255)', 46.895167, 17.898745],
        ['Tihany-Gödrös ÉK kardinális zátony', 46.9212, 17.8895],
        ['Szántód Q északi kardinálisok alatt (1)', 46.8920, 17.9070],
        ['Szántód Q északi kardinálisok alatt (2)', 46.8960, 17.9120]
      ];
      const offViolations = mustBeOff.filter(([, la, lo]) => onWater(la, lo)).map(([n]) => n);

      // 2. Direct on-water checks (channel + Tihanyrév race gate)
      const mustBeOn = [
        ['Tihany rév versenykapu (flex_kapu_rev)', 46.888248, 17.892599],
        ['Szoros közepe (kardinálisok között)', 46.8972, 17.9058],
        ['Szoros közepe (Tihanyrév előtt)', 46.8860, 17.8920],
        ...TIHANY_CHANNEL.map((c, i) => ['TIHANY_CHANNEL[' + i + '] ' + c.name, c.lat, c.lon])
      ];
      const onViolations = mustBeOn.filter(([, la, lo]) => !onWater(la, lo)).map(([n]) => n);
      let channelSegsOk = true;
      for (let i = 0; i < TIHANY_CHANNEL.length - 1; i++) {
        if (!segmentOnWater(TIHANY_CHANNEL[i], TIHANY_CHANNEL[i + 1])) channelSegsOk = false;
      }

      // 3. Direct segments across Tihanyrév and across north cardinal buoys MUST fail
      const cutAcrossTihanyrev = segmentOnWater({ lat: 46.8875, lon: 17.8840 }, { lat: 46.8920, lon: 17.8960 });
      const cutAcrossNorthCard = segmentOnWater({ lat: 46.8930, lon: 17.8980 }, { lat: 46.9040, lon: 17.9040 });

      // 4. Typical Tihany peninsula-rounding courses (Balatonfüred <-> Örvényes/Sajkod, SW & NE wind)
      const fured = { lat: 46.93878, lon: 17.91093 };
      const orvenyes = { lat: 46.8980, lon: 17.8420 };

      const t0 = performance.now();
      activeForecast = mkFc([225, 225, 225]);
      const rWestSW = isochroneRoute(fured, orvenyes, polars.elan310, false);
      const rEastSW = isochroneRoute(orvenyes, fured, polars.elan310, false);
      activeForecast = mkFc([45, 45, 45]);
      const rWestNE = isochroneRoute(fured, orvenyes, polars.aiolos, false);
      const rEastNE = isochroneRoute(orvenyes, fured, polars.aiolos, false);
      const elapsedMs = Math.round(performance.now() - t0);

      function summarize(r) {
        const d = r.path && r.path.length >= 2 ? denseCheck(r.path, 2) : { total: 0, off: 999, inTihany: 999, inForbidden: 999, segFail: 999 };
        return { ok: r.ok, partial: !!r.partial, pts: r.path ? r.path.length : 0, min: +(r.totalTime * 60).toFixed(1), ...d };
      }

      const idx = getWaterEdgeIndex();
      return JSON.stringify({
        offViolations,
        onViolations,
        channelSegsOk,
        cutAcrossTihanyrev,
        cutAcrossNorthCard,
        tihanyVertices: tihanyLand.length,
        forbiddenCount: extraForbidden.length,
        totalIndexedEdges: idx.eY1.length,
        elapsedMs,
        rWestSW: summarize(rWestSW),
        rEastSW: summarize(rEastSW),
        rWestNE: summarize(rWestNE),
        rEastNE: summarize(rEastNE)
      });
    })()`));

    console.log('--- Tihanyi-félsziget maszk és kardinális bóják');
    check('Szárazföldi és kardinálisok mögötti pontok (10 db) mind onWater=false',
      res.offViolations.length === 0,
      res.offViolations.length ? 'Hibásan víz: ' + res.offViolations.join(', ') : '10/10 tiltott');
    check('Hajózóút pontjai és a Tihany rév kapu mind onWater=true',
      res.onViolations.length === 0 && res.channelSegsOk,
      res.onViolations.length ? 'Hibásan tiltott: ' + res.onViolations.join(', ') : 'mind vízen, hajóút szakaszai OK');
    check('Tihanyréven és ÉNY-i kardinálisokon átvágó egyenes szakasz elutasítva',
      res.cutAcrossTihanyrev === false && res.cutAcrossNorthCard === false,
      JSON.stringify({ cutAcrossTihanyrev: res.cutAcrossTihanyrev, cutAcrossNorthCard: res.cutAcrossNorthCard }));

    console.log('--- Félszigetkerülő útvonalak (Balatonfüred <-> Örvényes/Sajkod, 2 m sűrű ellenőrzés)');
    for (const [label, r] of [
      ['Balatonfüred -> Örvényes (Elan 310, DNy 12 kt)', res.rWestSW],
      ['Örvényes -> Balatonfüred (Elan 310, DNy 12 kt)', res.rEastSW],
      ['Balatonfüred -> Örvényes (Aiolos, ÉK 12 kt)', res.rWestNE],
      ['Örvényes -> Balatonfüred (Aiolos, ÉK 12 kt)', res.rEastNE]
    ]) {
      check(label + ': célba ér, 0 part-/kardinális-sértés',
        r.ok && !r.partial && r.off === 0 && r.inTihany === 0 && r.inForbidden === 0 && r.segFail === 0,
        r.min + ' p, ' + r.pts + ' pont, 0/' + r.total + ' kívüli minta');
    }

    check('Térbeli index gyors és kompakt (4 félszigetkerülő út < 5000 ms)',
      res.elapsedMs < 5000,
      res.elapsedMs + ' ms, ' + res.totalIndexedEdges + ' indexelt él (' + res.tihanyVertices + ' tihanyLand csúcs, ' + res.forbiddenCount + ' kardinális zóna)');

    check('Nincs JS konzolhiba', chrome.errs.length === 0, chrome.errs.join(' | '));
  } finally {
    chrome.close();
    srv.close();
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();

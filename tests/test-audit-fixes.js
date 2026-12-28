#!/usr/bin/env node
// Regressziós tesztek: hiányzó előrejelzés, biztonságos megosztás, időformázás, rövid utak izokronjai.
// Futtatás: node tests/test-audit-fixes.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const NOW = Date.parse('2026-12-28T09:00:00.000Z');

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
  const dbg = 9300 + Math.floor(Math.random() * 200);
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

const INJECT = `(() => {
const T0=Date.parse('2026-12-28T09:00:00Z');
const P={
 Fured:[46.93878,17.91093], Revfulop:[46.820,17.640], Siofok:[46.915,18.040], Fonyod:[46.758,17.550],
 Szantod:[46.884,17.894], Tihany:[46.888248,17.892599], Keszthely:[46.755,17.250], Balatongyorok:[46.752,17.370],
 Vonyarc:[46.748,17.320], Bereny:[46.718,17.310], Szigliget:[46.782,17.440], Badacsony:[46.780,17.505],
 Fuzfo:[47.035,18.075], Almadi:[47.018845,18.017193], Kenese:[47.0231667,18.10535], Lelle:[46.795,17.680]
};
const A={T0,P};
A.pt=x=>{if(typeof x==='string'){const p=P[x];return {lat:p[0],lon:p[1],name:x};}return Array.isArray(x)?{lat:x[0],lon:x[1],name:x.join(',')}:x;};
A.fc=(o={})=>{
 const spd=o.spd??12, dir=o.dir??315, h=o.h??48;
 const times=[];for(let t=0;t<h;t+=1)times.push(T0+t*3600000);times.push(T0+h*3600000);
 const points=[[46.75,17.25],[46.9,17.8],[47.02,18.15]].map(([lat,lon])=>({lat,lon,times,
 spd:times.map((t,i)=>typeof spd==='function'?spd(i):spd),dir:times.map((t,i)=>typeof dir==='function'?dir(i):dir)}));
 return {model:'icon_d2',fetched:T0,points,from:times[0],until:times[times.length-1],days:2,runMs:T0-3600000,runLabel:'08 UTC'};
};
A.setup=(o={})=>{
 const fc=A.fc(o);
 forecasts={icon_d2:fc};activeForecast=fc;
 document.querySelectorAll('input[name="fcModel"]').forEach(inp=>{inp.checked=inp.value==='icon_d2';});
 document.getElementById('departNow').checked=false;
 document.getElementById('departAt').value=localDateTimeValue(new Date(T0+(o.offset||0)*3600000));
 onDepartChange();
 document.getElementById('boat').value=o.boat||'elan310';
 for(const id of ['useMeander','useNowcast']){const e=document.getElementById(id);if(e)e.checked=false;}
 const nc=document.getElementById('nowcastMode');if(nc)nc.value='none';
 window._routeStartMs=T0+(o.offset||0)*3600000;window._legStartMs=null;
 window._nowcastMode='none';window._allowObs=false;window._blendHours=0;window._meanderOnly=false;
 window.__alerts=[];
 return fc;
};
const zones={tihanyLand,tihanyShallow,tihanyNorthShallow,tihanyNeShallow,maras0:marasPolygons[0],maras1:marasPolygons[1]};
const zb=Object.fromEntries(Object.entries(zones).map(([k,v])=>[k,polyBbox(v)]));
function pip(y,x,poly){let c=false;for(let i=0,j=poly.length-1;i<poly.length;j=i++){const a=poly[i],b=poly[j];if(((a[0]>y)!=(b[0]>y))&&(x<(b[1]-a[1])*(y-a[0])/(b[0]-a[0])+a[1]))c=!c;}return c;}
// Independent horizontal-band index for the outer lake polygon.
const bands=new Map();
for(let i=0,j=balatonPolygon.length-1;i<balatonPolygon.length;j=i++){
 const a=balatonPolygon[i],b=balatonPolygon[j];
 for(let k=Math.floor(Math.min(a[0],b[0])*1000);k<=Math.floor(Math.max(a[0],b[0])*1000);k++){
 if(!bands.has(k))bands.set(k,[]);bands.get(k).push([a,b]);
 }
}
function lake(y,x){let c=false;for(const [a,b] of bands.get(Math.floor(y*1000))||[]){if(((a[0]>y)!=(b[0]>y))&&(x<(b[1]-a[1])*(y-a[0])/(b[0]-a[0])+a[1]))c=!c;}return c;}
A.check=(p,step=3)=>{
 const out={samples:0,bad:0,zones:{},segFail:0,examples:[]};
 if(!p)return out;
 for(let i=0;i<p.length;i++){
   const a=p[i],b=p[Math.min(i+1,p.length-1)];
   if(i===p.length-1&&p.length>1)break;
   const km=haversineKm(a[0],a[1],b[0],b[1]);
   const n=Math.max(1,Math.ceil(km*1000/step));
   if(p.length>1&&!segmentOnWater({lat:a[0],lon:a[1]},{lat:b[0],lon:b[1]}))out.segFail++;
   for(let k=(i===0?0:1);k<=n;k++){
     const t=k/n,y=a[0]+(b[0]-a[0])*t,x=a[1]+(b[1]-a[1])*t;
     out.samples++;
     let bad=false;
     if(!lake(y,x)){out.zones.outsideLake=(out.zones.outsideLake||0)+1;bad=true;}
     for(const z in zones){const bb=zb[z];if(y>=bb.minY&&y<=bb.maxY&&x>=bb.minX&&x<=bb.maxX&&pip(y,x,zones[z])){out.zones[z]=(out.zones[z]||0)+1;bad=true;}}
     if(!onWater(y,x))bad=true;
     if(bad){out.bad++;if(out.examples.length<3)out.examples.push([+y.toFixed(6),+x.toFixed(6)]);}
   }
 }
 return out;
};
A.route=(from,to,o={})=>{
 A.setup(o);
 const s=A.pt(from),g=A.pt(to),polar=o.polarObj||polars[o.boat||'elan310'];
 const t=performance.now();
 try{
 const r=isochroneRoute(s,g,polar,!!o.draw);
 const ms=performance.now()-t;
 let badNum=0,mono=true,maxSeg=0,zero=0;
 const scan=v=>{if(typeof v==='number'&&!Number.isFinite(v))badNum++;else if(Array.isArray(v))v.forEach(scan);else if(v&&typeof v==='object')Object.values(v).forEach(scan);};
 scan(r);
 for(let i=1;i<r.timed.length;i++){
 const a=r.timed[i-1],b=r.timed[i],dt=b.t-a.t,d=haversineNM(a.lat,a.lon,b.lat,b.lon);
 if(dt< -1e-9)mono=false;
 if(dt>1e-9)maxSeg=Math.max(maxSeg,d/dt);
 else if(d>1e-5)zero++;
 }
 const last=r.path[r.path.length-1],first=r.path[0];
 const direct=haversineNM(s.lat,s.lon,g.lat,g.lon);
 const out={from,to,boat:o.boat||'elan310',dir:typeof o.dir==='function'?'varying':(o.dir??315),spd:typeof o.spd==='function'?'varying':(o.spd??12),
 ok:r.ok,partial:r.partial,offWater:r.offWater,ms:Math.round(ms),min:+(r.totalTime*60).toFixed(2),nm:+r.totalNM.toFixed(3),direct:+direct.toFixed(3),
 left:+(r.distLeftNM||0).toFixed(3),horizon:+r.horizonH.toFixed(3),nodes:r.nodes,pts:r.path.length,badNum,mono,maxSeg:+maxSeg.toFixed(2),zero,
 startErr:first?+(haversineKm(first[0],first[1],s.lat,s.lon)*1000).toFixed(2):null,
 endErr:last?+(haversineKm(last[0],last[1],g.lat,g.lon)*1000).toFixed(2):null,
 src:[...new Set(r.windSegments.map(w=>w.src))],
 lastWindT:r.windSegments.length?+r.windSegments[r.windSegments.length-1].t.toFixed(3):null,
 check:o.noCheck?null:A.check(r.path,o.step||3)};
 if(o.keep)out.path=r.path;
 return out;
 }catch(e){return {from,to,error:String(e.stack||e),ms:Math.round(performance.now()-t)};}
};
A.ui=()=>{
 const el=document.getElementById('result');
 const tables=[...document.querySelectorAll('#result table')].map(t=>{const b=t.getBoundingClientRect();return {cls:t.className,left:+b.left.toFixed(1),right:+b.right.toFixed(1),width:+b.width.toFixed(1),scroll:t.scrollWidth,client:t.clientWidth};});
 let isoBad=0;
 isoLayers.forEach(l=>l.getLatLngs().forEach(p=>{if(!Number.isFinite(p.lat)||!Number.isFinite(p.lng))isoBad++;}));
 return {text:el?el.innerText:'',alerts:window.__alerts||[],iso:isoLayers.length,isoBad,routeLines:routeLines.length,
 docOverflow:Math.max(0,document.documentElement.scrollWidth-document.documentElement.clientWidth),
 bodyOverflow:Math.max(0,document.body.scrollWidth-document.documentElement.clientWidth),tables,
 width:innerWidth};
};
A.ab=async(from,to,o={})=>{
 A.setup(o);BalatonCourse.setMode('ab');
 const s=A.pt(from),g=A.pt(to);
 currentPos={lat:s.lat,lon:s.lon};
 document.getElementById('targetSelect').value='manual';onTargetChange();
 document.getElementById('manualLat').value=String(g.lat);document.getElementById('manualLon').value=String(g.lon);
 const t=performance.now();await planFullRoute();
 return {...A.ui(),ms:Math.round(performance.now()-t),share:typeof lastShareQuery!=='undefined'?lastShareQuery:null};
};
A.course=async(names,o={})=>{
 A.setup(o);BalatonCourse.setMode('course');
 BalatonCourse.setPoints(names.map(n=>A.pt(n)));
 const t=performance.now();await planFullRoute();
 const rows=BalatonCourse.lastRows()||[];
 return {...A.ui(),ms:Math.round(performance.now()-t),share:typeof lastShareQuery!=='undefined'?lastShareQuery:null,
 rows:rows.map(r=>{
 const legs=(r.legs||[]).map(l=>{const {timed,windSegments,...rest}=l;return rest;});
 const snap=typeof lastSnapshot!=='undefined'?lastSnapshot:null;
 const path=snap&&snap.path?snap.path:(r.timed||[]).map(p=>[p.lat,p.lon]);
 return {keys:Object.keys(r),label:r.label,ok:r.ok,t:r.t,nm:r.nm,eta:r.eta,legs,check:A.check(path,3),path};
 })};
};
window.A=A;
})();
`;
const LEGACY = {"ab":{"q":"boat=elan310&from=46.93878,17.91093&to=47.01884,18.01719&t=2026-12-28T09:00:00Z&mix=2&m=d2&nc=0&nm=none&r=AQc4AJMCECUyawdJQ09OLUQyBjA4IFVUQwYAnDrMApJMEQHMBZIG3gbyBLwGigX6A4wHvgK6BA&race=byc-szolo","path":[[46.93878,17.91093],[46.956556370544604,17.934480461065263],[46.97071414148724,17.96283311111869],[46.985414702370186,17.990067443188575],[47.00595025511127,18.006710646120172],[47.018841516193234,18.017170208436866]],"t":0.9333333333333333,"nm":6.59},"course":{"q":"boat=elan310&mode=palya&pts=46.78200,17.44000!Szigliget~46.78000,17.50500!Badacsony~46.82000,17.64000!Revfulop&t=2026-12-28T09:00:00Z&mix=2&m=d2&nc=0&nm=none&r=AgdHAGgDECUyawdJQ09OLUQyBjA4IFVUQwcAMNbJAgAdCgGeCC2gByn6B7YD-Ae0A_oHtgOoCMgDAgLKCgEG4BYB&race=byc-szolo","path":[[46.782,17.44],[46.780959652614435,17.47456677299415],[46.780009770218925,17.505001275212912],[46.78991568662927,17.53838739941409],[46.7997763705446,17.571707932015666],[46.809682286954946,17.605094056216846],[46.81999529582051,17.639988787209045]],"t":1.1833333333333333,"nm":8.72}};
const BROWSER_TESTS = `async () => {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, cond: !!cond, detail: cond ? '' : JSON.stringify(detail) });
  const H = 3600000;

  // 1. Hiányzó Open-Meteo adatok
  A.setup();
  const realFetch = window.fetch;
  try {
    window.fetch = async url => {
      const u = new URL(String(url), location.href);
      if (u.hostname !== 'api.open-meteo.com') return realFetch(url);
      const lats = u.searchParams.get('latitude').split(',');
      const times = [0,1,2,3,4,5,6].map(h => new Date(A.T0 + h * H).toISOString());
      return { json: async () => lats.map(() => ({ hourly: {
        time: times,
        wind_speed_10m: [null, 8, null, 12, 0, null, null],
        wind_direction_10m: [null, 350, 10, 10, 90, 90, null]
      } })) };
    };
    const fc = await fetchOneModel('icon_eu', [{ lat: 46.94, lon: 17.91 }], null);
    const pt = fc.points[0];
    check('ICON-EU: záró és kezdő hiányzó órák levágva', pt.times.length === 4 && pt.times[0] === A.T0 + H && pt.times[3] === A.T0 + 4 * H, pt);
    check('ICON-EU: érvényesség az utolsó valós adatig', fc.until === A.T0 + 4 * H && fc.from === A.T0 + H && forecastUntil(fc) === fc.until, { from: fc.from, until: fc.until });
    const gap = interpHourly(pt, A.T0 + 2 * H);
    check('Belső null: interpoláció valós szomszédokból', gap && Math.abs(gap.spd - 10) < 1e-9 && (gap.dir < 1e-6 || gap.dir > 360 - 1e-6), gap);
    const calm = interpHourly(pt, A.T0 + 4 * H);
    check('Valódi 0 kt szél érvényes marad', calm && calm.spd === 0 && calm.dir === 90, calm);
    check('Az utolsó valós adat után nincs széladat', interpHourly(pt, A.T0 + 5 * H) === null);

    const raw = { points: [{ times: [0,1,2,3,4].map(h => A.T0 + h * H), spd: [10,10,null,null,null], dir: [90,90,90,90,90] }] };
    raw.until = A.T0 + 4 * H;
    check('Le nem vágott tömb: coverageOf az utolsó valós adatot adja', coverageOf(raw).until === A.T0 + H && forecastUntil(raw) === A.T0 + H, coverageOf(raw));
    check('Le nem vágott tömb: záró null nem lesz 0 kt', interpHourly(raw.points[0], A.T0 + 2 * H) === null && interpHourly(raw.points[0], A.T0 + 4 * H) === null);
    const dirGap = { times: [0,1,2].map(h => A.T0 + h * H), spd: [10,10,10], dir: [90,null,110] };
    const dg = interpHourly(dirGap, A.T0 + H);
    check('Hiányzó szélirány nem lesz északi szél', dg && Math.abs(dg.dir - 100) < 1e-9, dg);

    A.setup();
    const limited = A.fc({ dir: 250, spd: 12, h: 8 });
    limited.points.forEach(p => { for (let i = 2; i < p.times.length; i++) { p.spd[i] = null; p.dir[i] = null; } });
    forecasts = { icon_d2: limited };
    activeForecast = limited;
    const r = isochroneRoute(A.pt('Fured'), A.pt('Keszthely'), polars.elan310, false);
    check('Útvonal megáll az utolsó valós előrejelzésnél', !r.ok && Math.abs(r.horizonH - 1) < 1e-9 && r.totalTime <= 1 + 1e-9 && r.windSegments.every(w => Math.abs(w.spd - 12) < 1e-6 && w.src === 'forecast'), { ok: r.ok, horizon: r.horizonH, t: r.totalTime });

    A.setup({ offset: 3 });
    forecasts = { icon_d2: limited };
    currentPos = A.pt('Fured');
    document.getElementById('targetSelect').value = 'szolo_keszthely'; onTargetChange();
    await planFullRoute();
    check('Hiányzó adatok idejére tervezett indulás: modell kihagyva', (window.__alerts || []).some(a => a.includes('Nincs modell az indulásra')), window.__alerts);

    window.fetch = async () => ({ json: async () => [{ hourly: { time: [new Date(A.T0).toISOString()], wind_speed_10m: [null], wind_direction_10m: [null] } }] });
    let rejected = false;
    try { await fetchOneModel('icon_eu', [{ lat: 46.94, lon: 17.91 }], null); } catch (e) { rejected = true; }
    check('Teljesen hiányzó modell hibát jelez', rejected);
  } finally {
    window.fetch = realFetch;
  }

  // 2. Megosztott útvonalak vízbiztonsága
  for (const [f, t, dir] of [['Fured','Revfulop',270],['Revfulop','Fured',225],['Siofok','Fonyod',270]]) {
    A.setup({ dir });
    const r = isochroneRoute(A.pt(f), A.pt(t), polars.elan310, false);
    const tok = await encodeRoutePayload(r.path, { ok: r.ok, durationH: r.totalTime, nm: r.totalNM, computedAt: Date.now() });
    const d = await decodeRoutePayload(tok);
    const c = A.check(d.path, 1);
    check('Megosztott útvonal vízen marad: ' + f + ' → ' + t, r.ok && d.ok && c.bad === 0 && c.segFail === 0, c);
  }
  const course = await A.course(['Fured','Kenese','Siofok','Keszthely','Fured'], { dir: 225, spd: 12, h: 48 });
  const cd = await decodeRoutePayload(new URLSearchParams(course.share).get('r'));
  const cc = A.check(cd.path, 1);
  check('Megosztott ötpontos pálya vízen marad, szakaszai megmaradnak', cd.ok && cd.legs.length === 4 && cc.bad === 0 && cc.segFail === 0, cc);

  // 3. Időtartam kerekítése
  const rounded = await A.ab([46.782,17.44],[46.778,17.588],{ dir: 270 });
  const eta = document.querySelector('#result .summary-table tbody tr').children[2].textContent.trim();
  check('A→B: 59,93 perc kijelzése 1 ó 0 p', eta === '1 ó 0 p', rounded.text);
  check('Egységes időformázás', fmtDuration(59.93 / 60) === '1 ó 0 p' && fmtDuration(119.8 / 60) === '2 ó 0 p' && fmtDuration(0) === '0 ó 0 p' && fmtDuration(65 / 60) === '1 ó 5 p' && BalatonCourse.fmtDur(59.93) === '1 ó 0 p');
  const roundedToken = await encodeRoutePayload([[46.93878,17.91093],[46.93078,17.91893]], { ok: true, durationH: 59.93 / 60, nm: .6, computedAt: Date.now() });
  const roundedDec = await decodeRoutePayload(roundedToken);
  check('Megosztott útvonal: 1 ó 0 p', roundedDec.eta === '1 ó 0 p', roundedDec.eta);

  // 4. Nem teljesült útvonal időhatára
  const status = h => modelGoalStatusHtml({ ok: false, distLeftNM: .3, horizonH: h });
  check('Nem ért be: 1 ó 5 p után', status(65 / 60).includes('1 ó 5 p után'), status(65 / 60));
  check('Nem ért be: egész óra és rövid időhatár', status(2).includes('2 ó 0 p után') && status(5 / 60).includes('5 p után') && status(59.8 / 60).includes('1 ó 0 p után'), [status(2),status(5/60),status(59.8/60)]);
  const partial = await A.ab('Fured','Keszthely',{ dir: 250, spd: 1, h: 65 / 60 });
  check('Nem ért be: a felület pontos időhatárt mutat', partial.text.includes('1 ó 5 p után'), partial.text);

  // 5. Rövid utak izokronjai
  const s = A.pt('Fured');
  for (const dir of [315,135]) {
    await A.ab([s.lat,s.lon],[s.lat-.008,s.lon+.008],{ dir });
    const duration = timedRoutes[0].t;
    const labels = isoLayers.map(l => l.getTooltip() ? l.getTooltip().getContent() : '');
    check('Rövid út: perces izokronok a menetidőn belül, szél ' + dir + '°',
      duration < 1 && labels.length > 0 && labels.every(l => /^[0-9]+ perc$/.test(l) && parseInt(l,10) <= duration * 60 + 1e-9),
      { duration, labels });
  }
  await A.ab('Siofok','Fonyod',{ dir: 315 });
  const longLabels = isoLayers.map(l => l.getTooltip() ? l.getTooltip().getContent() : '').filter(Boolean);
  check('Hosszabb út: megmaradnak az órás izokronok', longLabels.includes('1 óra'), longLabels);
  // 6. Az izokronok nem kötnek össze pontokat szárazföldön vagy tiltott zónán keresztül.
  function isoCheck() {
    let segments = 0;
    const bad = [];
    isoLayers.forEach(l => {
      const ll = l.getLatLngs();
      for (let i = 1; i < ll.length; i++) {
        segments++;
        const a = { lat: ll[i - 1].lat, lon: ll[i - 1].lng };
        const b = { lat: ll[i].lat, lon: ll[i].lng };
        if (!segmentOnWater(a, b)) bad.push([[a.lat, a.lon], [b.lat, b.lon]]);
      }
    });
    return { segments, bad };
  }

  {
    A.setup({ dir: 172, spd: 8, h: 1 });
    const fc = forecasts.icon_d2;
    fc.model = 'icon_eu';
    forecasts = { icon_eu: fc };
    document.querySelectorAll('input[name="fcModel"]').forEach(i => { i.checked = i.value === 'icon_eu'; });
    BalatonCourse.setMode('ab');
    document.getElementById('startSelect').value = 'fured'; applyStartPosition();
    document.getElementById('targetSelect').value = 'szolo_keszthely'; onTargetChange();
    await planFullRoute();
    const c = isoCheck();
    check('Szóló Keszthely, ICON-EU 1 óra: minden izokron-szakasz vízen marad',
      c.segments > 0 && c.bad.length === 0 && timedRoutes[0] && !timedRoutes[0].ok, c);
  }

  for (const [f, t, dir] of [['Fured','Revfulop',270],['Siofok','Fonyod',315],['Keszthely','Kenese',45]]) {
    A.setup({ dir, spd: 12 });
    isochroneRoute(A.pt(f), A.pt(t), polars.elan310, true);
    const c = isoCheck();
    check('Izokronok vízen maradnak: ' + f + ' → ' + t, c.segments > 0 && c.bad.length === 0, c);
  }

  return results;
}`;

(async () => {
  const { srv, port } = await serve(ROOT);
  const chrome = await startChrome();
  try {
    const base = 'http://127.0.0.1:' + port;
    async function open(url, shared) {
      await chrome.send('Page.navigate', { url: 'about:blank' });
      await chrome.send('Page.navigate', { url });
      for (let i = 0; i < 150; i++) {
        try {
          if (await chrome.ev('document.readyState === "complete" && !!(window.BalatonMarks && BalatonMarks.isReady())' +
            (shared ? ' && /mentett/.test(document.getElementById("result").innerText)' : ''))) break;
        } catch (e) {}
        await sleep(100);
      }
    }
    await open(base + '/');
    await chrome.ev(INJECT);
    const results = await chrome.ev('(' + BROWSER_TESTS + ')()');
    for (const r of results) check(r.name, r.cond, r.detail);

    for (const [kind, legacy] of Object.entries(LEGACY)) {
      await open(base + '/?' + legacy.q, true);
      const d = await chrome.ev("(async () => { const d = await decodeRoutePayload(new URLSearchParams(location.search).get('r')); return { path: d.path, t: d.t, nm: d.nm, course: BalatonCourse.isCourseMode(), text: document.getElementById('result').innerText }; })()");
      check('Korábbi megosztott link továbbra is működik: ' + kind,
        JSON.stringify(d.path) === JSON.stringify(legacy.path) && d.t === legacy.t && d.nm === legacy.nm &&
        d.course === (kind === 'course') && /mentett/.test(d.text), d);
    }
    check('Nincs JS konzolhiba', chrome.errs.length === 0, chrome.errs.join(' | '));
  } finally {
    chrome.close();
    srv.close();
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });

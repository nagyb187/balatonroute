/* Balaton Routing – egységes szélréteg (wind field layer).
 *
 * Közös felület: provider.getWindAt(lat, lon, tms) -> { spd, dir, gust, source } | null
 *   spd   csomó (kt), a 10 m-es szél sebessége
 *   dir   fok (0–360), AHONNAN fúj a szél (ugyanúgy, mint az Open-Meteo wind_direction_10m)
 *   gust  csomó (kt) vagy null, ha nincs lökésadat
 *   tms   időpont, ms (Date.now() jellegű, UTC epoch)
 * null: a pont vagy az időpont a forrás lefedettségén kívül van (vagy nincs adat). Nincs kitalált
 * érték és nincs extrapoláció; a tartalék (pl. Open-Meteo) kezelése a hívó dolga, lásd chain().
 *
 * Szolgáltatók:
 *   createMeanderProvider({ url })  HungaroMet MEANDER nowcast (a br-meander Worker meander.json-ja,
 *                                   schema 1): bilineáris térbeli + lineáris időbeli interpoláció
 *                                   az u/v komponenseken (és a lökésen).
 *   fromFunction(fn, name)          meglévő (lat, lon, tms) -> {spd, dir}|null függvény becsomagolása
 *                                   (pl. az Open-Meteo réteg getForecastOnly-ja).
 *   chain([p1, p2, ...])            az első nem null választ adja; így lesz a MEANDER az elsődleges
 *                                   és az Open-Meteo a tartalék (NSC-14 horgonya).
 */
(function (global) {
  'use strict';

  var MS_TO_KT = 1 / 0.514444; // 1 kt = 0,514444 m/s
  var RAD2DEG = 180 / Math.PI;
  var SUPPORTED_SCHEMA = 1;

  function fail(msg) { throw new Error('MEANDER: ' + msg); }

  function isNum(x) { return typeof x === 'number' && isFinite(x); }

  // Egész (m/s * scale) tömb -> Float64Array m/s-ban, hiányzó érték = NaN.
  function decodeField(arr, scale, n, label) {
    if (arr == null) return null;
    if (!Array.isArray(arr) || arr.length !== n) {
      fail(label + ': hossza ' + (arr && arr.length) + ', várt ' + n);
    }
    var out = new Float64Array(n);
    for (var i = 0; i < n; i++) {
      var v = arr[i];
      out[i] = isNum(v) ? v / scale : NaN;
    }
    return out;
  }

  // Szigorúan monoton tömb ellenőrzése (dir = +1 nő, -1 csökken).
  function checkMonotonic(a, dir, label) {
    if (!Array.isArray(a) || a.length < 2) fail(label + ': legalább 2 elem kell');
    for (var i = 0; i < a.length; i++) if (!isNum(a[i])) fail(label + ': nem szám a ' + i + '. helyen');
    for (var k = 1; k < a.length; k++) {
      if (dir > 0 ? !(a[k] > a[k - 1]) : !(a[k] < a[k - 1])) fail(label + ': nem szigorúan ' + (dir > 0 ? 'növekvő' : 'csökkenő'));
    }
  }

  // Egy meander.json (schema 1) feldolgozása belső, gyors reprezentációra. Hibás adatnál kivételt dob.
  function parseMeander(doc) {
    if (!doc || typeof doc !== 'object') fail('üres vagy érvénytelen dokumentum');
    if (doc.schema !== SUPPORTED_SCHEMA) fail('nem támogatott schema: ' + doc.schema);
    var g = doc.grid;
    if (!g) fail('hiányzik a grid');
    var nx = g.nx, ny = g.ny;
    if (!(nx >= 2 && ny >= 2) || g.lats.length !== ny || g.lons.length !== nx) fail('a grid mérete nem egyezik');
    if (g.latOrder !== 'north-to-south') fail('latOrder: ' + g.latOrder);
    if (g.lonOrder !== 'west-to-east') fail('lonOrder: ' + g.lonOrder);
    checkMonotonic(g.lats, -1, 'grid.lats');
    checkMonotonic(g.lons, +1, 'grid.lons');
    var scale = doc.scale;
    if (!(scale > 0)) fail('scale: ' + scale);
    if (doc.units && doc.units !== 'm/s') fail('units: ' + doc.units);
    if (!Array.isArray(doc.steps) || doc.steps.length < 2) fail('legalább 2 időlépés kell');
    var runMs = doc.run ? Date.parse(doc.run) : NaN;
    var n = nx * ny;
    var steps = [];
    for (var s = 0; s < doc.steps.length; s++) {
      var st = doc.steps[s];
      var t = st.time ? Date.parse(st.time) : (isNum(st.lead) && isFinite(runMs) ? runMs + st.lead * 60000 : NaN);
      if (!isFinite(t)) fail('steps[' + s + ']: nincs érvényes idő');
      if (s > 0 && !(t > steps[s - 1].t)) fail('az időlépések nem szigorúan növekvők');
      var u = decodeField(st.u, scale, n, 'steps[' + s + '].u');
      var v = decodeField(st.v, scale, n, 'steps[' + s + '].v');
      if (!u || !v) fail('steps[' + s + ']: hiányzik u vagy v');
      steps.push({ t: t, lead: st.lead, u: u, v: v, gust: decodeField(st.gust, scale, n, 'steps[' + s + '].gust') });
    }
    return {
      nx: nx, ny: ny,
      lats: Float64Array.from(g.lats), lons: Float64Array.from(g.lons),
      steps: steps,
      runMs: runMs,
      run: doc.run || null, runId: doc.runId || null,
      generatedAt: doc.generatedAt || null,
      attribution: doc.attribution || null,
      disclaimer: typeof doc.disclaimer === 'string' && doc.disclaimer ? doc.disclaimer : null,
      modified: doc.modified === true,
      modifiedNote: typeof doc.modifiedNote === 'string' && doc.modifiedNote ? doc.modifiedNote : null,
      source: doc.source || null,
      bbox: doc.bbox || null
    };
  }

  // Az a legnagyobb i, amire arr[i] <= x (arr növekvő), x ∈ [arr[0], arr[n-1]]; i legfeljebb n-2.
  function floorIndexAsc(arr, x) {
    var lo = 0, hi = arr.length - 1;
    while (hi - lo > 1) {
      var mid = (lo + hi) >> 1;
      if (arr[mid] <= x) lo = mid; else hi = mid;
    }
    return lo;
  }
  // Csökkenő tömb (északról dél felé): a legnagyobb i, amire arr[i] >= x; i legfeljebb n-2.
  function floorIndexDesc(arr, x) {
    var lo = 0, hi = arr.length - 1;
    while (hi - lo > 1) {
      var mid = (lo + hi) >> 1;
      if (arr[mid] >= x) lo = mid; else hi = mid;
    }
    return lo;
  }

  // Bilineáris minta egy mezőből (Float64Array, NaN = hiányzó). A hiányzó sarkokat kihagyja és a
  // maradék súlyokat újraosztja (ha a maradék sarkok súlya 0, az átlagukat adja); ha mind a négy hiányzik: NaN.
  function bilinear(field, nx, j, i, fy, fx) {
    var a = j * nx + i;
    var b = a + 1;
    var c = a + nx;
    var d = c + 1;
    var wa = (1 - fy) * (1 - fx), wb = (1 - fy) * fx, wc = fy * (1 - fx), wd = fy * fx;
    var va = field[a], vb = field[b], vc = field[c], vd = field[d];
    var sw = 0, sv = 0, n = 0, su = 0;
    if (va === va) { sw += wa; sv += wa * va; n++; su += va; }
    if (vb === vb) { sw += wb; sv += wb * vb; n++; su += vb; }
    if (vc === vc) { sw += wc; sv += wc * vc; n++; su += vc; }
    if (vd === vd) { sw += wd; sv += wd * vd; n++; su += vd; }
    if (sw > 1e-12) return sv / sw;
    // a pont éppen egy hiányzó csomópontra esik (a maradék sarkok súlya 0): a meglévők egyszerű átlaga
    return n > 0 ? su / n : NaN;
  }

  function createMeanderProvider(options) {
    options = options || {};
    var data = null;
    var url = options.url || null;
    var fetchFn = options.fetch || null;
    var lastError = null;

    function resolveUrl() {
      return url || (typeof global.BR_MEANDER_URL === 'string' ? global.BR_MEANDER_URL : null);
    }

    function setData(doc) {
      data = parseMeander(doc); // hiba esetén a korábbi adat megmarad
      lastError = null;
      return provider;
    }

    function load(opts) {
      opts = opts || {};
      var u = opts.url || resolveUrl();
      if (!u) return Promise.reject(new Error('MEANDER: nincs beállított URL (options.url vagy BR_MEANDER_URL)'));
      var f = opts.fetch || fetchFn || (typeof fetch === 'function' ? fetch : null);
      if (!f) return Promise.reject(new Error('MEANDER: nincs fetch'));
      return Promise.resolve(f(u, { cache: 'no-cache' })).then(function (res) {
        if (!res.ok) { var he = new Error('MEANDER: HTTP ' + res.status); he.status = res.status; throw he; }
        return res.json();
      }).then(function (doc) {
        // Kill switch: a Worker (vagy a jogi felülvizsgálat) kikapcsolhatja a szolgáltatást.
        if (doc && (doc.disabled === true || doc.enabled === false)) { var de = new Error('MEANDER: a szolgáltatás ki van kapcsolva'); de.disabled = true; throw de; }
        setData(doc);
        return provider;
      }).catch(function (e) {
        lastError = e;
        throw e;
      });
    }

    // Időlépés-pár és súly: { k, r } úgy, hogy t = t[k] + r*(t[k+1]-t[k]); null, ha kívül esik.
    function timeBracket(tms) {
      var st = data.steps;
      var n = st.length;
      if (!(tms >= st[0].t && tms <= st[n - 1].t)) return null; // NaN is ide esik
      var lo = 0, hi = n - 1;
      while (hi - lo > 1) {
        var mid = (lo + hi) >> 1;
        if (st[mid].t <= tms) lo = mid; else hi = mid;
      }
      return { k: lo, r: (tms - st[lo].t) / (st[lo + 1].t - st[lo].t) };
    }

    // Egy időlépés interpolált értéke (m/s): { u, v, gust } vagy null, ha nincs adat.
    function sampleStep(step, j, i, fy, fx) {
      var u = bilinear(step.u, data.nx, j, i, fy, fx);
      var v = bilinear(step.v, data.nx, j, i, fy, fx);
      if (u !== u || v !== v) return null;
      return { u: u, v: v, gust: step.gust ? bilinear(step.gust, data.nx, j, i, fy, fx) : NaN };
    }

    // Nyers komponensek (m/s): { u, v, gust|NaN } vagy null. A getWindAt ebből számol.
    function getComponentsAt(lat, lon, tms) {
      if (!data || !isNum(lat) || !isNum(lon) || !isNum(tms)) return null;
      var lats = data.lats, lons = data.lons;
      if (!(lat <= lats[0] && lat >= lats[lats.length - 1])) return null;
      if (!(lon >= lons[0] && lon <= lons[lons.length - 1])) return null;
      var tb = timeBracket(tms);
      if (!tb) return null;
      var j = floorIndexDesc(lats, lat);
      var i = floorIndexAsc(lons, lon);
      var fy = (lats[j] - lat) / (lats[j] - lats[j + 1]);
      var fx = (lon - lons[i]) / (lons[i + 1] - lons[i]);
      var a = sampleStep(data.steps[tb.k], j, i, fy, fx);
      var b = sampleStep(data.steps[tb.k + 1], j, i, fy, fx);
      if (!a && !b) return null;
      if (!a) return b; // az egyik időlépésben hiányzik az adat: a másikat használjuk
      if (!b) return a;
      var r = tb.r;
      var gust;
      var ga = a.gust, gb = b.gust;
      if (ga === ga && gb === gb) gust = ga + r * (gb - ga);
      else if (ga === ga) gust = ga;
      else if (gb === gb) gust = gb;
      else gust = NaN;
      return { u: a.u + r * (b.u - a.u), v: a.v + r * (b.v - a.v), gust: gust };
    }

    function getWindAt(lat, lon, tms) {
      var c = getComponentsAt(lat, lon, tms);
      if (!c) return null;
      var spdMs = Math.sqrt(c.u * c.u + c.v * c.v);
      var dir = 0;
      if (spdMs > 1e-9) {
        dir = Math.atan2(-c.u, -c.v) * RAD2DEG; // AHONNAN fúj: u=0, v<0 (déli szél északra) -> 0°
        if (dir < 0) dir += 360;
        if (dir >= 360) dir -= 360;
      }
      return {
        spd: spdMs * MS_TO_KT,
        dir: dir,
        gust: c.gust === c.gust ? c.gust * MS_TO_KT : null,
        source: 'meander'
      };
    }

    function coverage() {
      if (!data) return null;
      var la = data.lats, lo = data.lons, st = data.steps;
      return {
        from: st[0].t, until: st[st.length - 1].t,
        south: la[la.length - 1], north: la[0], west: lo[0], east: lo[lo.length - 1],
        run: data.run, runMs: data.runMs, runId: data.runId, generatedAt: data.generatedAt
      };
    }

    var provider = {
      name: 'meander',
      load: load,
      setData: setData,
      getWindAt: getWindAt,
      getComponentsAt: getComponentsAt,
      coverage: coverage,
      isLoaded: function () { return !!data; },
      // A futás (analízis) kora ms-ban; null, ha nincs betöltött adat.
      ageMs: function (nowMs) { return data && isFinite(data.runMs) ? (nowMs == null ? Date.now() : nowMs) - data.runMs : null; },
      attribution: function () { return data ? data.attribution : null; },
      // A forrásmegjelölés és a jogi mezők (disclaimer, modified, modifiedNote) a JSON-ból, a felületen (NSC-15).
      disclaimer: function () { return data ? data.disclaimer : null; },
      modified: function () { return data ? !!data.modified : null; },
      modifiedNote: function () { return data ? data.modifiedNote : null; },
      // Az adat eldobása (kill switch): utána isLoaded() == false.
      clear: function () { data = null; },
      lastError: function () { return lastError; }
    };
    return provider;
  }

  // Meglévő (lat, lon, tms) -> {spd, dir[, gust]}|null függvény (pl. Open-Meteo getForecastOnly) providerré.
  function fromFunction(fn, name) {
    return {
      name: name || 'custom',
      getWindAt: function (lat, lon, tms) {
        var w = fn(lat, lon, tms);
        if (!w) return null;
        return { spd: w.spd, dir: w.dir, gust: w.gust != null ? w.gust : null, source: name || 'custom' };
      }
    };
  }

  // Sorrendben az első nem null válasz. opts.onFallback(index, provider, lat, lon, tms) akkor hívódik,
  // ha nem az első (elsődleges) szolgáltató válaszolt (naplózáshoz / forrásjelöléshez).
  function chain(providers, opts) {
    opts = opts || {};
    var list = providers.slice();
    return {
      name: list.map(function (p) { return p.name; }).join('>'),
      providers: list,
      getWindAt: function (lat, lon, tms) {
        for (var k = 0; k < list.length; k++) {
          var w = list[k].getWindAt(lat, lon, tms);
          if (w) {
            if (k > 0 && opts.onFallback) opts.onFallback(k, list[k], lat, lon, tms);
            return w;
          }
        }
        return null;
      }
    };
  }

  // ---- Útvonaltervező-integráció (NSC-14) ------------------------------------------------------
  // Forrás-prioritás: mért állomásszél t0-nál -> MEANDER az érvényességi ablakában -> Open-Meteo utána.
  // A MEANDER már asszimilálja a méréseket, ezért ott, ahol érvényes, a mérés csak a t0-horgony
  // (rövid keverés a MEANDER-be); az ablak végén (és ha az útvonal az ablak előtt indul, az elején)
  // sima keverés az eddigi (mérés/előrejelzés) logikára. Ha a MEANDER nincs betöltve, elavult vagy a
  // pont/idő kívül esik, a hívó a régi logikát használja változatlanul (meanderCoverage() == null,
  // illetve getWindAt() == null).
  var STALE_AFTER_MS = 90 * 60000; // a futás ennél régebbi -> elavult
  var DEFAULT_ANCHOR_HOURS = 0.5;  // t0-horgony: mérés -> MEANDER keverési ablak (óra)
  var DEFAULT_EDGE_HOURS = 0.5;    // MEANDER -> tartalék keverési ablak az ablak szélén (óra)

  // A MEANDER lefedettsége, ha használható (betöltve, nem elavult), különben null.
  function meanderCoverage(provider, nowMs, staleAfterMs) {
    if (!provider || typeof provider.isLoaded !== 'function' || !provider.isLoaded()) return null;
    var age = provider.ageMs(nowMs);
    if (age == null || !isFinite(age) || age > (staleAfterMs == null ? STALE_AFTER_MS : staleAfterMs)) return null;
    return provider.coverage();
  }

  function clamp01(x) { return x < 0 ? 0 : (x > 1 ? 1 : x); }

  // Átmeneti keverés: a sebesség lineáris, az irány a rövidebb íven (nem egységvektor-átlag).
  // Ellentétes irányoknál a vektoros átlag a nulla közelében szinte ugrik; a rövid ív korlátos
  // (|Δirány|/ablak) sebességgel fordul. wA az a súlya.
  function arcBlend(a, b, wA) {
    if (!a) return b;
    if (!b) return a;
    var d = ((b.dir - a.dir + 540) % 360) - 180; // a -> b, rövid ív, (-180, 180]
    var dir = (a.dir + (1 - wA) * d + 360) % 360;
    return { spd: wA * a.spd + (1 - wA) * b.spd, dir: dir };
  }

  // Domináns forrás a súlyokból: 'obs' | 'meander' | 'forecast' | 'default'.
  function dominantSource(w) {
    var best = 'default', bw = -1;
    var keys = ['obs', 'meander', 'fc', 'default'];
    for (var i = 0; i < keys.length; i++) {
      var x = w[keys[i]] || 0;
      if (x > bw + 1e-12) { bw = x; best = keys[i]; }
    }
    return best === 'fc' ? 'forecast' : best;
  }

  // Egy pont szele, ha érvényes a MEANDER; o:
  //   m        a MEANDER szele ({spd, dir}, kt) erre a pontra/időre (nem null)
  //   cover    { from, until } (ms) a MEANDER időlefedettsége
  //   tms      az időpont (ms); startMs: az útvonal indulása (ms)
  //   obs      a mért (állomás) szél ({spd, dir}) vagy null, ha nincs/nem engedélyezett
  //   base     az eddigi logika szele erre a pontra/időre (mérés/előrejelzés keverék), srcW súlyokkal
  //   blend    (opcionális) blend(a, b, wA); alapértelmezés: arcBlend
  //   anchorHours, edgeHours  keverési ablakok (óra)
  // Visszatér: { spd, dir, src, srcW:{obs, meander, fc, default} }.
  function composeMeanderWind(o) {
    var anchorH = o.anchorHours == null ? DEFAULT_ANCHOR_HOURS : o.anchorHours;
    var edgeH = o.edgeHours == null ? DEFAULT_EDGE_HOURS : o.edgeHours;
    var blend = o.blend || arcBlend;
    var hours = Math.max(0, (o.tms - o.startMs) / 3600000);
    var inner = o.m;
    var wObs = 0;
    if (o.obs && anchorH > 0) {
      wObs = clamp01(1 - hours / anchorH);
      if (wObs > 0) inner = blend(o.obs, o.m, wObs);
    }
    var wOut = 1, wIn = 1;
    if (edgeH > 0) {
      wOut = clamp01((o.cover.until - o.tms) / (edgeH * 3600000));
      if (o.startMs <= o.cover.from) wIn = clamp01((o.tms - o.cover.from) / (edgeH * 3600000));
    } else if (!(o.tms < o.cover.until)) {
      wOut = 0;
    }
    var wM = wIn * wOut;
    var res = wM >= 1 ? { spd: inner.spd, dir: inner.dir } : blend(inner, o.base, wM);
    var bw = o.base && o.base.srcW ? o.base.srcW : { fc: 1 };
    var srcW = {
      obs: wM * wObs + (1 - wM) * (bw.obs || 0),
      meander: wM * (1 - wObs),
      fc: (1 - wM) * (bw.fc || 0),
      'default': (1 - wM) * (bw['default'] || 0)
    };
    res.srcW = srcW;
    res.src = dominantSource(srcW);
    return res;
  }


  // Szakaszonkénti szélforrás megjelenítése (NSC-15): címke, szín, vonalstílus, összefüggő szakaszok.
  var SRC_LABEL_HU = { obs: 'mért', meander: 'MEANDER', forecast: 'előrejelzés', 'default': 'alapértelmezett' };
  var SRC_LABEL_EN = { obs: 'measured', meander: 'MEANDER', forecast: 'forecast', 'default': 'default' };
  var SRC_COLOR = { obs: '#94a3b8', meander: '#10b981', forecast: null, 'default': '#64748b' };
  var SRC_DASH = { obs: '3 6', meander: '8 6' };

  function sourceLabel(src, lang) {
    var map = lang === 'en' ? SRC_LABEL_EN : SRC_LABEL_HU;
    return map[src] || src || map['default'];
  }
  function sourceColor(src, fallback) {
    var c = SRC_COLOR[src];
    return c || fallback || SRC_COLOR['default'];
  }
  function sourceDash(src) {
    return SRC_DASH[src] || null;
  }
  // Összefüggő, azonos forrású szakaszok. segments[i].t a szakasz kezdete (óra); totalTime a cél ideje.
  function sourceRuns(segments, totalTime) {
    var runs = [];
    if (!segments || !segments.length) return runs;
    var i = 0;
    while (i < segments.length) {
      var src = segments[i].src || 'default';
      var t0 = segments[i].t;
      var j = i + 1;
      while (j < segments.length && (segments[j].src || 'default') === src) j++;
      var t1 = j < segments.length ? segments[j].t : (totalTime != null ? totalTime : segments[j - 1].t);
      runs.push({ src: src, t0: t0, t1: t1, n: j - i });
      i = j;
    }
    return runs;
  }

  var api = {
    createMeanderProvider: createMeanderProvider,
    fromFunction: fromFunction,
    chain: chain,
    parseMeander: parseMeander,
    meanderCoverage: meanderCoverage,
    composeMeanderWind: composeMeanderWind,
    arcBlend: arcBlend,
    dominantSource: dominantSource,
    sourceLabel: sourceLabel,
    sourceColor: sourceColor,
    sourceDash: sourceDash,
    sourceRuns: sourceRuns,
    STALE_AFTER_MS: STALE_AFTER_MS,
    DEFAULT_ANCHOR_HOURS: DEFAULT_ANCHOR_HOURS,
    DEFAULT_EDGE_HOURS: DEFAULT_EDGE_HOURS,
    MS_TO_KT: MS_TO_KT
  };

  global.BalatonWindField = api;
})(typeof window !== 'undefined' ? window : this);

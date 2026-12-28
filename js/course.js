/* Balaton Routing – Pálya mód: többbójás pálya (rajt → bóják sorrendben → cél).
 * Minden szakasz a meglévő izokrón-tervezővel számol, és az előző szakasz érkezési idejéről indul,
 * így a későbbi szakaszokra a későbbi időpont szele érvényes. Az A→B mód változatlan.
 * A fő oldal (index.html) globális függvényeit csak futás közben hívjuk (isochroneRoute, prepareRouteJobs stb.). */
(function (global) {
  'use strict';

  var MAX_POINTS = 20;
  var NAME_MAX = 40;
  var KEY_RE = /^[A-Za-z0-9_-]+$/;
  var PT_RE = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)(?:!(.*))?$/;

  var state = {
    mode: 'ab',
    points: [],
    layers: [],
    planLabelAb: null,
    bound: false
  };

  // ------------------------------------------------------------------ tiszta segédfüggvények (Node-ban is tesztelhetők)

  function inLake(lat, lon) {
    return isFinite(lat) && isFinite(lon) && lat >= 46.6 && lat <= 47.2 && lon >= 17.1 && lon <= 18.3;
  }

  function cleanName(name) {
    if (name == null) return null;
    var s = String(name).replace(/[~!\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
    return s || null;
  }

  /* Egy pont a linkben: ismert (nem saját) pont azonosítója, különben "lat,lon" vagy "lat,lon!Név". */
  function encodePoint(p, presetsMap) {
    if (p && p.key && !p.saved && KEY_RE.test(p.key) && presetsMap && presetsMap[p.key] && !presetsMap[p.key].saved
        && Math.abs(presetsMap[p.key].lat - p.lat) < 1e-6 && Math.abs(presetsMap[p.key].lon - p.lon) < 1e-6) {
      return p.key;
    }
    var s = Number(p.lat).toFixed(5) + ',' + Number(p.lon).toFixed(5);
    var n = cleanName(p.name);
    if (n) s += '!' + n;
    return s;
  }

  function encodePts(points, presetsMap) {
    return (points || []).map(function (p) { return encodePoint(p, presetsMap); }).join('~');
  }

  function decodePts(str, presetsMap) {
    var out = [];
    if (str == null) return out;
    String(str).split('~').forEach(function (tok) {
      if (out.length >= MAX_POINTS) return;
      tok = String(tok).trim();
      if (!tok) return;
      if (KEY_RE.test(tok) && presetsMap && presetsMap[tok] && !presetsMap[tok].saved) {
        var pr = presetsMap[tok];
        out.push({ key: tok, lat: pr.lat, lon: pr.lon, name: pr.name || tok });
        return;
      }
      var m = tok.match(PT_RE);
      if (!m) return;
      var lat = parseFloat(m[1]), lon = parseFloat(m[2]);
      if (!inLake(lat, lon)) return;
      out.push({ key: null, lat: lat, lon: lon, name: cleanName(m[3]) });
    });
    return out;
  }

  /* Szakaszidők percre kerekítve úgy, hogy a kijelzett szakaszidők összege pontosan a kijelzett összidő legyen,
   * és minden szakasz indulása pontosan az előző érkezése (a határokat kerekítjük, nem a hosszakat). */
  function legSchedule(startMs, legHours) {
    var bounds = [Math.round(startMs / 60000)];
    var cum = 0;
    for (var i = 0; i < legHours.length; i++) {
      cum += legHours[i];
      bounds.push(Math.round((startMs + cum * 3600000) / 60000));
    }
    var legs = [];
    for (var k = 0; k < legHours.length; k++) {
      legs.push({ depMs: bounds[k] * 60000, arrMs: bounds[k + 1] * 60000, min: bounds[k + 1] - bounds[k] });
    }
    return { legs: legs, totalMin: bounds[bounds.length - 1] - bounds[0], startMs: bounds[0] * 60000, endMs: bounds[bounds.length - 1] * 60000 };
  }

  function fmtDur(min) {
    min = Math.round(min);
    var h = Math.floor(min / 60), m = min - h * 60;
    return h + ' ó ' + m + ' p';
  }

  function fmtClock(ms) {
    var d = new Date(ms);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function roleLabel(i, n) {
    if (i === 0) return 'Rajt';
    if (i === n - 1) return 'Cél';
    return i + '. bója';
  }

  function pointName(p) {
    if (p && p.name) return p.name;
    return Number(p.lat).toFixed(4) + ', ' + Number(p.lon).toFixed(4);
  }

  function moveItem(arr, i, d) {
    var j = i + d;
    if (i < 0 || i >= arr.length || j < 0 || j >= arr.length) return arr;
    var t = arr[i]; arr[i] = arr[j]; arr[j] = t;
    return arr;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  function slug(s) {
    return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'pont';
  }

  // ------------------------------------------------------------------ UI

  function $(id) { return document.getElementById(id); }
  function say(msg) {
    if (typeof global.tell === 'function') global.tell(msg);
    else if (typeof alert === 'function') alert(msg);
  }
  function setStatus(msg) { var el = $('courseStatus'); if (el) el.textContent = msg || ''; }
  function presetsMap() { return global.presets || {}; }

  var css = [
    '.plan-mode { display: flex; gap: 0; margin: 0 0 4px; border: 1px solid #334155; border-radius: 10px; overflow: hidden; }',
    '.plan-mode button.plan-mode-btn { flex: 1; margin: 0; border-radius: 0; background: #0f172a; color: #cbd5e1; padding: 11px 8px; font-size: 1rem; min-height: 44px; }',
    '.plan-mode button.plan-mode-btn + button.plan-mode-btn { border-left: 1px solid #334155; }',
    '.plan-mode button.plan-mode-btn.active { background: #3b82f6; color: #fff; }',
    '.plan-mode button.plan-mode-btn:focus-visible { outline: 2px solid #93c5fd; outline-offset: -2px; }',
    '#planModeHint { margin: 0 0 10px; }',
    '#courseBlock { margin-top: 4px; }',
    '#courseBlock[hidden], #abPointsRow[hidden], #courseLoadBlock[hidden] { display: none !important; }',
    '#courseLoadBlock { margin-top: 8px; }',
    '#courseLoadBtn:disabled { opacity: 0.45; cursor: default; }',
    '#courseHint { font-size: 0.85rem; color: #94a3b8; margin: 0 0 8px; line-height: 1.45; }',
    '#courseList { list-style: none; margin: 0 0 8px; padding: 0; }',
    '#courseList li { display: flex; align-items: center; gap: 8px; padding: 6px 8px; margin: 0 0 6px; background: #0f172a; border: 1px solid #334155; border-radius: 8px; font-size: 0.9rem; }',
    '#courseList li.course-empty { color: #94a3b8; justify-content: center; }',
    '#courseList .course-badge { flex: none; min-width: 28px; height: 28px; border-radius: 14px; display: inline-flex; align-items: center; justify-content: center; font-weight: 700; font-size: 0.8rem; color: #0f172a; background: #f59e0b; padding: 0 6px; }',
    '#courseList .course-badge.start { background: #22c55e; }',
    '#courseList .course-badge.finish { background: #ef4444; color: #fff; }',
    '#courseList .course-text { flex: 1; min-width: 0; overflow-wrap: anywhere; line-height: 1.3; }',
    '#courseList .course-role { display: block; font-size: 0.72rem; color: #94a3b8; }',
    '#courseList .course-actions { display: flex; gap: 4px; flex: none; }',
    '#courseList .course-actions button { width: 38px; height: 38px; margin: 0; padding: 0; font-size: 1rem; background: #334155; color: #e2e8f0; }',
    '#courseList .course-actions button:disabled { opacity: 0.35; cursor: default; }',
    '#courseList .course-actions button.course-del { background: #7f1d1d; }',
    '#courseAddRow, #courseManualRow { align-items: flex-end; margin-top: 6px; }',
    '.course-tools { display: flex; gap: 8px; flex-wrap: wrap; }',
    '.course-tools button { flex: 1 1 160px; }',
    '.course-legs { margin-top: 10px; }',
    '.course-legs summary { cursor: pointer; font-weight: 600; margin: 8px 0 0; }',
    '.course-legs tfoot td { font-weight: 700; border-top: 2px solid #94a3b8; }',
    '.leaflet-div-icon.course-mark-icon { background: transparent; border: none; }',
    '.course-mark { width: 24px; height: 24px; border-radius: 12px; border: 2px solid #fff; display: flex; align-items: center; justify-content: center; font: 700 11px/1 -apple-system, sans-serif; color: #0f172a; background: #f59e0b; box-shadow: 0 0 0 1px rgba(15,23,42,0.5); }',
    '.course-mark.start { background: #22c55e; }',
    '.course-mark.finish { background: #ef4444; color: #fff; }',
    '.course-mark.wide { width: 34px; margin-left: -5px; }',
    '@media (max-width: 600px) { #courseAddRow > div, #courseManualRow > div { width: 100%; } #courseList li { padding: 6px; } .course-legs .wind-table { font-size: 0.70rem; } .course-leg-table th, .course-leg-table td { padding: 5px 3px; line-height: 1.2; } .course-leg-table td:nth-child(2) { overflow-wrap: break-word; } }'
  ].join('\n');

  function injectCss() {
    if ($('course-css')) return;
    var el = document.createElement('style');
    el.id = 'course-css';
    el.textContent = css;
    document.head.appendChild(el);
  }

  function isCourseMode() { return state.mode === 'course'; }

  /* A kiválasztott verseny teljes pályája az adatfájlból (data/races.json), semmi nem kitalált:
   * csak akkor van pálya, ha az adat közli a rajt/cél pontot és legalább egy másik pontot.
   * A sorrend az adatfájlbeli sorrend (rajt, bóják/kapuk, majd a cél = a rajt/cél pont).
   * Ha egy verseny később több pályaváltozatot kap, a race.courses[verzió] / race.course mező (pontazonosítók listája) élvez elsőbbséget. */
  function raceCourseOf(race) {
    if (!race) return { ok: false, reason: 'Nincs kiválasztott verseny.' };
    var byId = {};
    (race.marks || []).forEach(function (m) { byId[m.id] = m; });
    var ids = null;
    if (Array.isArray(race.course) && race.course.length >= 2) ids = race.course;
    if (!ids) {
      if (!race.sourceUrl) return { ok: false, reason: 'Ehhez a listához nincs hivatalosan közölt pálya (csak a megszokott rajt- és fordulópontok), ezért teljes pálya nem tölthető be. Vedd fel a pontokat kézzel.' };
      var marks = race.marks || [];
      var sf = marks.filter(function (m) { return m.role === 'start_and_finish'; });
      var others = marks.filter(function (m) { return m.role !== 'start_and_finish'; });
      if (sf.length !== 1) return { ok: false, reason: 'Ehhez a versenyhez nincs közölt rajt/cél pont, ezért teljes pálya nem tölthető be. Vedd fel a pontokat kézzel.' };
      if (!others.length) return { ok: false, reason: 'Ehhez a versenyhez nincs közölt bója, ezért teljes pálya nem tölthető be.' };
      ids = [sf[0].id].concat(others.map(function (m) { return m.id; }), [sf[0].id]);
    }
    var pts = [];
    for (var i = 0; i < ids.length; i++) {
      var m = byId[ids[i]];
      if (!m || !isFinite(m.lat) || !isFinite(m.lon)) return { ok: false, reason: 'A verseny pályaadata hiányos, ezért nem tölthető be.' };
      pts.push({ key: m.id, lat: m.lat, lon: m.lon, name: m.name });
    }
    return { ok: true, points: pts };
  }

  function currentRaceCourse() {
    var race = (global.BalatonMarks && typeof global.BalatonMarks.currentRace === 'function') ? global.BalatonMarks.currentRace() : null;
    return raceCourseOf(race);
  }

  function updateLoadButton() {
    var blk = $('courseLoadBlock'), btn = $('courseLoadBtn'), note = $('courseLoadNote');
    if (!blk || !btn) return;
    blk.hidden = !isCourseMode();
    var c = currentRaceCourse();
    btn.disabled = !c.ok;
    if (note) note.textContent = c.ok ? 'A rajt, a bóják a hivatalos sorrendben, majd a cél kerül a listára.' : c.reason;
  }

  function loadRaceCourse() {
    var c = currentRaceCourse();
    if (!c.ok) { say(c.reason); return false; }
    if (state.points.length) {
      var ask = typeof global.confirm === 'function' ? global.confirm : function () { return true; };
      if (!ask('A pályalistán már vannak pontok. Lecseréled őket a verseny teljes pályájával?')) return false;
    }
    state.points = c.points.map(function (p) { return Object.assign({}, p); });
    clearResults();
    render();
    fitCourse();
    setStatus('Betöltve: ' + c.points.length + ' pont (' + (c.points.length - 1) + ' szakasz).');
    return true;
  }

  function clearResults() {
    try {
      if (typeof routeLines !== 'undefined') { routeLines.forEach(function (l) { map.removeLayer(l); }); routeLines = []; }
      if (typeof isoLayers !== 'undefined') { isoLayers.forEach(function (l) { map.removeLayer(l); }); isoLayers = []; }
      if (typeof playheadMarkers !== 'undefined') { playheadMarkers.forEach(function (m) { map.removeLayer(m); }); playheadMarkers = []; }
      if (typeof timedRoutes !== 'undefined') timedRoutes = [];
    } catch (e) {}
    var res = $('result'); if (res) { res.style.display = 'none'; res.innerHTML = ''; }
    var row = $('shareRow'); if (row) row.hidden = true;
    var scrub = $('scrubWrap'); if (scrub) scrub.style.display = 'none';
    try { lastSnapshot = null; lastShareQuery = null; } catch (e) {}
  }

  function prefillFromAb() {
    var pts = [];
    var pm = presetsMap();
    var sk = $('startSelect') ? $('startSelect').value : '';
    if (sk && pm[sk]) pts.push({ key: sk, lat: pm[sk].lat, lon: pm[sk].lon, name: pm[sk].name, saved: !!pm[sk].saved });
    else if (global.currentPos && inLake(global.currentPos.lat, global.currentPos.lon)) {
      pts.push({ key: null, lat: global.currentPos.lat, lon: global.currentPos.lon, name: 'Kezdőpont' });
    }
    var tk = $('targetSelect') ? $('targetSelect').value : '';
    var fin = null;
    if (tk && tk !== 'manual' && pm[tk]) fin = { key: tk, lat: pm[tk].lat, lon: pm[tk].lon, name: pm[tk].name, saved: !!pm[tk].saved };
    if (fin && !(pts.length && Math.abs(pts[0].lat - fin.lat) < 1e-6 && Math.abs(pts[0].lon - fin.lon) < 1e-6)) pts.push(fin);
    return pts;
  }

  function setMode(mode, opts) {
    var o = opts || {};
    mode = mode === 'course' ? 'course' : 'ab';
    var changed = mode !== state.mode;
    state.mode = mode;
    ['planModeAb', 'planModeCourse'].forEach(function (id) {
      var b = $(id); if (!b) return;
      var on = b.getAttribute('data-mode') === mode;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    var ab = $('abPointsRow'); if (ab) ab.hidden = mode === 'course';
    var cb = $('courseBlock'); if (cb) cb.hidden = mode !== 'course';
    var plan = $('planBtn');
    if (plan) {
      if (state.planLabelAb == null) state.planLabelAb = plan.textContent;
      plan.textContent = mode === 'course' ? 'Isochrone pálya (összes kijelölt)' : state.planLabelAb;
    }
    if (changed && !o.keepResults) clearResults();
    if (mode === 'course' && changed && !o.noPrefill && !state.points.length) state.points = prefillFromAb();
    if (global.BalatonMarks && typeof global.BalatonMarks.renderSavedList === 'function') global.BalatonMarks.renderSavedList();
    try { if (global.map) global.map.closePopup(); } catch (e) {}
    updateLoadButton();
    if (mode === 'course') {
      rebuildAddSelect();
      render();
      try {
        if (global.targetMarker) { global.map.removeLayer(global.targetMarker); }
      } catch (e) {}
    } else {
      clearMapLayer();
      setStatus('');
      if (changed && global.BalatonMarks && typeof global.BalatonMarks.setTargetFromKey === 'function' && $('targetSelect')
          && $('targetSelect').value && $('targetSelect').value !== 'manual') {
        try { global.BalatonMarks.setTargetFromKey($('targetSelect').value); } catch (e) {}
      }
    }
  }

  function rebuildAddSelect() {
    var sel = $('courseAddSelect');
    if (!sel) return;
    var keep = sel.value;
    sel.innerHTML = '';
    var o0 = document.createElement('option');
    o0.value = '';
    o0.textContent = 'Válassz pontot…';
    sel.appendChild(o0);
    var pm = presetsMap();
    var marks = (global.BalatonMarks && typeof global.BalatonMarks.currentRaceMarks === 'function') ? global.BalatonMarks.currentRaceMarks() : [];
    if (!marks.length) {
      marks = Object.keys(pm).filter(function (k) { return !pm[k].saved && !pm[k].raceId; })
        .map(function (k) { return { id: k, name: pm[k].name }; });
    }
    var race = (global.BalatonMarks && global.BalatonMarks.currentRace) ? global.BalatonMarks.currentRace() : null;
    var og = document.createElement('optgroup');
    og.label = race && race.label ? race.label : 'Versenypontok';
    marks.forEach(function (m) {
      if (!pm[m.id]) return;
      var op = document.createElement('option');
      op.value = m.id;
      op.textContent = m.name || pm[m.id].name;
      og.appendChild(op);
    });
    if (og.children.length) sel.appendChild(og);
    var saved = (global.BalatonMarks && global.BalatonMarks.savedPoints) ? global.BalatonMarks.savedPoints() : [];
    if (saved.length) {
      var ogS = document.createElement('optgroup');
      ogS.label = 'Saját pontok';
      saved.forEach(function (p) {
        var op = document.createElement('option');
        op.value = p.id;
        op.textContent = p.name;
        ogS.appendChild(op);
      });
      sel.appendChild(ogS);
    }
    if (keep && [].some.call(sel.options, function (op) { return op.value === keep; })) sel.value = keep;
  }

  function onPointsChanged() {
    updateLoadButton();
    if (!$('courseAddSelect')) return;
    rebuildAddSelect();
  }

  function addPoint(pt, opts) {
    var o = opts || {};
    if (!pt || !inLake(+pt.lat, +pt.lon)) { say('A pont nincs a Balaton környékén.'); return false; }
    if (typeof global.onWater === 'function' && !global.onWater(+pt.lat, +pt.lon)) {
      say('A megadott pont nincs a Balaton hajózható vízfelületén. Válassz vízi pontot.');
      return false;
    }
    if (state.points.length >= MAX_POINTS) { say('A pályán legfeljebb ' + MAX_POINTS + ' pont lehet.'); return false; }
    var rec = { key: pt.key || null, lat: +pt.lat, lon: +pt.lon, name: cleanName(pt.name), saved: !!pt.saved };
    if (o.atStart) state.points.unshift(rec);
    else state.points.push(rec);
    render();
    setStatus('Hozzáadva: ' + pointName(rec) + (o.atStart ? ' (rajt)' : ' (' + state.points.length + '. pont)') + '.');
    return true;
  }

  function movePoint(i, d) {
    moveItem(state.points, i, d);
    render();
  }

  function removePoint(i) {
    if (i < 0 || i >= state.points.length) return;
    var p = state.points.splice(i, 1)[0];
    render();
    setStatus('Törölve: ' + pointName(p) + '.');
  }

  function clearCourse() {
    state.points = [];
    render();
    setStatus('A pálya üres.');
  }

  function render() {
    var ol = $('courseList');
    if (ol) {
      ol.innerHTML = '';
      var n = state.points.length;
      if (!n) {
        var li0 = document.createElement('li');
        li0.className = 'course-empty';
        li0.textContent = 'Még nincs pont a pályán.';
        ol.appendChild(li0);
      }
      state.points.forEach(function (p, i) {
        var li = document.createElement('li');
        li.setAttribute('data-idx', String(i));
        var badge = document.createElement('span');
        badge.className = 'course-badge' + (i === 0 ? ' start' : (i === n - 1 && n > 1 ? ' finish' : ''));
        badge.textContent = i === 0 ? 'R' : (i === n - 1 && n > 1 ? 'C' : String(i));
        var txt = document.createElement('span');
        txt.className = 'course-text';
        var role = document.createElement('span');
        role.className = 'course-role';
        role.textContent = n > 1 ? roleLabel(i, n) : 'Rajt';
        var nm = document.createElement('span');
        nm.className = 'course-name';
        nm.textContent = pointName(p);
        txt.appendChild(role);
        txt.appendChild(nm);
        var act = document.createElement('span');
        act.className = 'course-actions';
        var up = document.createElement('button');
        up.type = 'button'; up.className = 'course-up'; up.textContent = '↑';
        up.setAttribute('aria-label', 'Feljebb'); up.title = 'Feljebb';
        up.disabled = i === 0;
        up.addEventListener('click', function () { movePoint(i, -1); });
        var dn = document.createElement('button');
        dn.type = 'button'; dn.className = 'course-down'; dn.textContent = '↓';
        dn.setAttribute('aria-label', 'Lejjebb'); dn.title = 'Lejjebb';
        dn.disabled = i === n - 1;
        dn.addEventListener('click', function () { movePoint(i, 1); });
        var del = document.createElement('button');
        del.type = 'button'; del.className = 'course-del'; del.textContent = '×';
        del.setAttribute('aria-label', 'Törlés'); del.title = 'Törlés';
        del.addEventListener('click', function () { removePoint(i); });
        act.appendChild(up); act.appendChild(dn); act.appendChild(del);
        li.appendChild(badge); li.appendChild(txt); li.appendChild(act);
        ol.appendChild(li);
      });
    }
    renderMapLayer();
  }

  function clearMapLayer() {
    if (!global.map) { state.layers = []; return; }
    state.layers.forEach(function (l) { try { global.map.removeLayer(l); } catch (e) {} });
    state.layers = [];
  }

  function renderMapLayer() {
    clearMapLayer();
    if (!isCourseMode() || !global.map || typeof L === 'undefined') return;
    var n = state.points.length;
    if (n >= 2) {
      var line = L.polyline(state.points.map(function (p) { return [p.lat, p.lon]; }),
        { color: '#e2e8f0', weight: 2, opacity: 0.7, dashArray: '6 8', interactive: false }).addTo(global.map);
      state.layers.push(line);
    }
    // Ha a rajt és a cél ugyanaz (pl. Kékszalag), egy közös „R/C” jelölő látszik.
    var sameSF = n > 2 && Math.abs(state.points[0].lat - state.points[n - 1].lat) < 1e-6 && Math.abs(state.points[0].lon - state.points[n - 1].lon) < 1e-6;
    state.points.forEach(function (p, i) {
      if (sameSF && i === 0) return;
      var cls = i === 0 ? 'start' : (i === n - 1 && n > 1 ? 'finish' : '');
      var txt = i === 0 ? 'R' : (i === n - 1 && n > 1 ? (sameSF ? 'R/C' : 'C') : String(i));
      var icon = L.divIcon({ className: 'course-mark-icon', html: '<div class="course-mark ' + cls + (txt.length > 2 ? ' wide' : '') + '">' + txt + '</div>', iconSize: [24, 24], iconAnchor: [12, 12] });
      var mk = L.marker([p.lat, p.lon], { icon: icon, keyboard: false, zIndexOffset: 500, title: (n > 1 ? roleLabel(i, n) : 'Rajt') + ': ' + pointName(p) });
      mk.bindPopup('<b>' + escapeHtml(sameSF && i === n - 1 ? 'Rajt és cél' : (n > 1 ? roleLabel(i, n) : 'Rajt')) + '</b><br>' + escapeHtml(pointName(p)));
      mk.addTo(global.map);
      state.layers.push(mk);
    });
  }

  function fitCourse() {
    if (!global.map || state.points.length < 2 || typeof L === 'undefined') return;
    try { global.map.fitBounds(L.latLngBounds(state.points.map(function (p) { return [p.lat, p.lon]; })).pad(0.2)); } catch (e) {}
  }

  function addFromSelect() {
    var sel = $('courseAddSelect');
    var key = sel ? sel.value : '';
    var pm = presetsMap();
    if (!key || !pm[key]) { say('Válassz pontot a listából.'); return; }
    addPoint({ key: key, lat: pm[key].lat, lon: pm[key].lon, name: pm[key].name, saved: !!pm[key].saved });
  }

  function addFromManual() {
    var pc = typeof global.parseCoord === 'function' ? global.parseCoord : function (v) { return parseFloat(String(v).replace(',', '.')); };
    var lat = pc($('courseLat') && $('courseLat').value);
    var lon = pc($('courseLon') && $('courseLon').value);
    if (!inLake(lat, lon)) { say('Érvényes Balaton-környéki szélesség és hosszúság kell (pl. 46.75654 és 17.26233).'); return; }
    if (addPoint({ lat: lat, lon: lon, name: null })) {
      $('courseLat').value = '';
      $('courseLon').value = '';
    }
  }

  function geoStart() {
    if (!navigator.geolocation) { say('A böngésző nem támogatja a helymeghatározást.'); return; }
    setStatus('Keresés…');
    navigator.geolocation.getCurrentPosition(function (pos) {
      var lat = pos.coords.latitude, lon = pos.coords.longitude;
      if (!inLake(lat, lon)) { setStatus(''); say('A mért pozíció nem a Balaton környékén van.'); return; }
      var snap = (global.BalatonMarks && global.BalatonMarks.nearestNavigable) ? global.BalatonMarks.nearestNavigable(lat, lon, 300) : { lat: lat, lon: lon };
      if (!snap) { setStatus(''); say('A mért pozíció a parton van, és 300 m-en belül nincs hajózható pont.'); return; }
      addPoint({ lat: snap.lat, lon: snap.lon, name: 'Jelenlegi pozíció' }, { atStart: true });
    }, function (err) {
      setStatus('');
      say(err && err.code === 1 ? 'A helymeghatározást a böngésző elutasította.' : 'A pozíció nem állapítható meg.');
    }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 });
  }

  function bind() {
    if (state.bound) return;
    state.bound = true;
    injectCss();
    var a = $('planModeAb'), c = $('planModeCourse');
    if (a) a.addEventListener('click', function () { setMode('ab'); });
    if (c) c.addEventListener('click', function () { setMode('course'); if (state.points.length >= 2) fitCourse(); });
    var sw = $('planModeSwitch');
    if (sw) sw.addEventListener('keydown', function (ev) {
      if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
        ev.preventDefault();
        setMode(state.mode === 'ab' ? 'course' : 'ab');
        var b = $(state.mode === 'ab' ? 'planModeAb' : 'planModeCourse'); if (b) b.focus();
      }
    });
    if ($('courseAddBtn')) $('courseAddBtn').addEventListener('click', addFromSelect);
    if ($('courseAddManualBtn')) $('courseAddManualBtn').addEventListener('click', addFromManual);
    if ($('courseLoadBtn')) $('courseLoadBtn').addEventListener('click', loadRaceCourse);
    if ($('courseClearBtn')) $('courseClearBtn').addEventListener('click', clearCourse);
    if ($('courseGeoBtn')) $('courseGeoBtn').addEventListener('click', geoStart);
  }

  // ------------------------------------------------------------------ számítás

  function legUntil(job) {
    if (job.meanderOnly) return job.cover ? job.cover.until : null;
    if (!job.fc) return null;
    var cov = global.coverageOf ? global.coverageOf(job.fc) : null;
    return cov ? cov.until : job.fc.until;
  }

  /* Egy modell (job) teljes pályája, szakaszonként láncolva. A hívó állítja be az activeForecast/_meanderOnly-t. */
  function computeCourseForJob(points, polar, job, drawIso) {
    var startMs = global._routeStartMs;
    var until = legUntil(job);
    var cumH = 0, nm = 0;
    var path = [], segs = [], timed = [], legs = [];
    var ok = true, stop = null;
    try {
      for (var k = 0; k + 1 < points.length; k++) {
        var legStart = startMs + cumH * 3600000;
        if (k > 0 && until && legStart > until - 60000) {
          ok = false;
          stop = { leg: k, reason: 'nincs előrejelzés ' + fmtShort(until) + ' után' };
          break;
        }
        global._legStartMs = legStart;
        var res = isochroneRoute(points[k], points[k + 1], polar, drawIso);
        var base = path.length ? path.length - 1 : 0;
        var rp = res.path || [];
        for (var i = 0; i < rp.length; i++) {
          if (path.length && i === 0) continue;
          path.push(rp[i]);
        }
        if (!rp.length) path.push([points[k].lat, points[k].lon]);
        (res.windSegments || []).forEach(function (s) {
          segs.push(Object.assign({}, s, { i: s.i + base, t: s.t + cumH, leg: k }));
        });
        var lt = (res.timed && res.timed.length === rp.length && rp.length >= 1) ? res.timed
          : timeAlongPath(rp.length >= 1 ? rp : [[points[k].lat, points[k].lon]], res.totalTime);
        for (var j = 0; j < lt.length; j++) {
          if (timed.length && j === 0) continue;
          timed.push({ lat: lt[j].lat, lon: lt[j].lon, t: lt[j].t + cumH, rt: !!lt[j].rt });
        }
        legs.push({
          from: k, to: k + 1, t0: cumH, durationH: res.totalTime, nm: res.totalNM, ok: !!res.ok,
          startIdx: base, endIdx: path.length - 1,
          depMs: legStart, arrMs: legStart + res.totalTime * 3600000,
          distLeftNM: res.distLeftNM || 0, horizonH: res.horizonH || 0
        });
        cumH += res.totalTime;
        nm += res.totalNM;
        if (!res.ok) { ok = false; stop = { leg: k, reason: 'nem ért be' }; break; }
      }
    } finally {
      global._legStartMs = null;
    }
    return { path: path, windSegments: segs, timed: timed, legs: legs, t: cumH, nm: nm, ok: ok, stop: stop };
  }

  function namesOf(points) { return points.map(pointName); }

  function legRowsHtml(row, points, startMs) {
    var sch = legSchedule(startMs, row.legs.map(function (l) { return l.durationH; }));
    var n = points.length;
    var body = row.legs.map(function (l, i) {
      var s = sch.legs[i];
      var from = pointName(points[l.from]);
      var to = pointName(points[l.to]);
      return '<tr data-leg="' + i + '"><td class="num">' + (i + 1) + '.</td>' +
        '<td>' + escapeHtml(from) + ' → ' + escapeHtml(to) + (l.ok ? '' : ' <b>nem ért be</b>' + (l.distLeftNM ? ' (még ' + l.distLeftNM.toFixed(1) + ' NM)' : '')) + '</td>' +
        '<td class="num leg-dep">' + fmtClock(s.depMs) + '</td>' +
        '<td class="num leg-arr">' + fmtClock(s.arrMs) + '</td>' +
        '<td class="num leg-dur" data-min="' + s.min + '">' + fmtDur(s.min) + '</td>' +
        '<td class="num">' + (isFinite(l.nm) ? l.nm.toFixed(1) + ' NM' : '—') + '</td></tr>';
    }).join('');
    var foot = '<tfoot><tr><td></td><td>Összesen' + (row.legs.length < n - 1 ? ' (' + row.legs.length + '/' + (n - 1) + ' szakasz)' : '') + '</td>' +
      '<td class="num">' + fmtClock(sch.startMs) + '</td><td class="num">' + fmtClock(sch.endMs) + '</td>' +
      '<td class="num leg-total" data-min="' + sch.totalMin + '">' + fmtDur(sch.totalMin) + '</td>' +
      '<td class="num">' + (isFinite(row.nm) ? row.nm.toFixed(1) + ' NM' : '—') + '</td></tr></tfoot>';
    return '<div style="overflow-x:auto"><table class="wind-table course-leg-table">' +
      '<thead><tr><th class="num">#</th><th>Szakasz</th><th class="num">Indulás</th><th class="num">Érkezés</th><th class="num">Idő</th><th class="num">Táv</th></tr></thead>' +
      '<tbody>' + body + '</tbody>' + foot + '</table></div>';
  }

  function courseOkText(row, nLegs) {
    if (row.ok) return 'igen';
    if (!row.stop) return 'nem ért be';
    var k = row.stop.leg + 1;
    return 'nem ért be: ' + k + '. szakasz' + (row.distLeftNM ? ' (még ' + row.distLeftNM.toFixed(1) + ' NM)' : '');
  }

  async function planCourse() {
    var pts = state.points.slice();
    if (pts.length < 2) { say('A pályához legalább két pont kell: rajt és cél.'); return; }
    if (typeof global.onWater === 'function') {
      for (var w = 0; w < pts.length; w++) {
        if (!global.onWater(pts[w].lat, pts[w].lon)) {
          say('A(z) ' + (w + 1) + '. pont (' + pointName(pts[w]) + ') nincs a Balaton hajózható vízfelületén. Cseréld ki vízi pontra.');
          return;
        }
      }
    }
    for (var i = 0; i + 1 < pts.length; i++) {
      if (haversineNM(pts[i].lat, pts[i].lon, pts[i + 1].lat, pts[i + 1].lon) < 0.15) {
        say('A(z) ' + (i + 1) + '. és ' + (i + 2) + '. pont ugyanaz. Törölj egyet, vagy válassz másikat.');
        return;
      }
    }
    var prep = await prepareRouteJobs();
    if (!prep) return;
    var jobs = prep.jobs, skipped = prep.skipped, polar = prep.polar;
    clearResults();
    try { if (global.targetMarker) global.map.removeLayer(global.targetMarker); } catch (e) {}
    renderMapLayer();
    var status = $('result');
    status.style.display = 'block';
    var rows = [];
    var one = jobs.length === 1;
    var startMs = global._routeStartMs;
    for (var j = 0; j < jobs.length; j++) {
      var job = jobs[j];
      status.innerHTML = escapeHtml(job.label) + ' számolása (' + (j + 1) + '/' + jobs.length + '), ' + (pts.length - 1) + ' szakasz…';
      await new Promise(function (r) { setTimeout(r, 40); });
      activeForecast = job.fc;
      global._meanderOnly = !!job.meanderOnly;
      var t0 = performance.now();
      var c = computeCourseForJob(pts, polar, job, one);
      var ms = Math.round(performance.now() - t0);
      var w0 = getWindAt(pts[0].lat, pts[0].lon, startMs);
      var cov = coverageOf(job.fc);
      var until = cov ? cov.until : ((job.fc && job.fc.until) || (job.cover && job.cover.until));
      var from = cov ? cov.from : ((job.fc && job.fc.from) || (job.cover && job.cover.from));
      var clamped = !!(until && (startMs > until - 60000 || (w0 && w0.clamped)));
      drawRouteBySource(c.path, c.windSegments, job, one).forEach(function (line) { routeLines.push(line); });
      var sch = legSchedule(startMs, c.legs.map(function (l) { return l.durationH; }));
      rows.push({
        course: true,
        label: job.label, color: job.color, nm: c.nm, t: c.t,
        eta: fmtDur(sch.totalMin), ok: c.ok, stop: c.stop, legs: c.legs,
        distLeftNM: c.legs.length ? c.legs[c.legs.length - 1].distLeftNM : 0,
        ms: ms, path: c.path, timed: c.timed, wind: w0, clamped: clamped, until: until, from: from,
        run: job.fc ? (job.fc.runLabel || '') : job.meanderOnly ? (job.cover.run ? fmtRunUtc(job.cover.runMs) : '') : (global._obsUpdated ? fmtShort(Date.parse(global._obsUpdated)) : 'most'),
        fc: job.fc || null, meanderOnly: !!job.meanderOnly, windSegments: c.windSegments, cover: job.cover || null
      });
    }
    global._meanderOnly = false;
    var allPts = [];
    routeLines.forEach(function (l) { l.getLatLngs().forEach(function (p) { allPts.push(p); }); });
    pts.forEach(function (p) { allPts.push(L.latLng(p.lat, p.lon)); });
    if (allPts.length) map.fitBounds(allPts, { padding: [40, 40] });
    rows.sort(function (a, b) { return (b.ok - a.ok) || (b.legs.length - a.legs.length) || (a.t - b.t); });
    var best = rows[0];
    var startLabel = new Date(startMs).toLocaleString('hu-HU');
    var clampedRows = rows.filter(function (r) { return r.clamped; });
    var dirTxt = function (d) {
      var nms = ['É', 'ÉK', 'K', 'DK', 'D', 'DNY', 'NY', 'ÉNY'];
      return nms[Math.round((((d % 360) + 360) % 360) / 45) % 8];
    };
    var mInfo = routeUsedMeander(rows) ? getMeanderInfo() : null;
    var usedSrc = collectSources(rows);
    var srcLeg = sourceLegendHtml(usedSrc.length ? usedSrc : ['forecast'], best && best.color);
    var title = namesOf(pts).map(escapeHtml).join(' → ');
    var html = '<strong>Pálya: ' + title + '</strong> • ' + (pts.length - 1) + ' szakasz • ' + jobs.length + ' útvonal<br>' +
      'Indulás: ' + startLabel + '<br>' +
      modelSummaryListHtml(rows, function (r) { return r.ok ? null : courseOkText(r); }) +
      '<div class="legend-row">' + srcLeg + goalLegendHtml() + '</div>' +
      '<table class="wind-table summary-table course-summary">' +
      '<thead><tr><th>Modell</th><th>Szél induláskor</th><th class="num">Összidő</th><th class="num">Táv</th></tr></thead><tbody>' +
      rows.map(function (r) {
        return '<tr' + (r.clamped ? ' style="background:#422006"' : '') + '>' +
          '<td class="model-cell"><span class="swatch" style="background:' + r.color + '"></span>' + r.label + (r === best && r.ok ? '<span class="fastest-tag">leggyorsabb</span>' : '') + '</td>' +
          '<td>' + (r.wind ? (r.wind.spd.toFixed(0) + ' kt ' + dirTxt(r.wind.dir) + ' (' + Math.round(r.wind.dir) + '°)') : '—') + (r.clamped ? ' *' : '') + '</td>' +
          '<td class="num">' + r.eta + '</td>' +
          '<td class="num">' + r.nm.toFixed(1) + ' NM</td></tr>';
      }).join('') + '</tbody></table>' +
      '<div class="course-legs" id="courseLegsBest"><strong>Szakaszidők – ' + best.label + (rows.length > 1 && best.ok ? ' (leggyorsabb)' : '') + '</strong>' +
      legRowsHtml(best, pts, startMs) + '</div>' +
      rows.slice(1).map(function (r) {
        return '<details class="course-legs"><summary>Szakaszidők – ' + r.label + '</summary>' + legRowsHtml(r, pts, startMs) + '</details>';
      }).join('') +
      '<span style="font-size:0.8rem;opacity:0.85;">Minden szakasz az előző érkezési idejétől indul, a szél az akkori időpontra számolódik. ' + nowcastNote(rows) + '</span>' +
      (mInfo ? meanderAttrHtml(mInfo) : '') +
      (skipped.length ? ('<div class="warn">Kihagyva (nincs adat az indulásra): ' + skipped.join('; ') + '.</div>') : '') +
      (clampedRows.length ? ('<div class="warn">Sárga: az indulás (' + startLabel + ') kívül esik a modellből. ' + clampedRows.map(function (r) { return r.label + ' csak ' + fmtShort(r.until) + '-ig tart'; }).join('; ') + '.</div>') : '') +
      (rows.some(function (r) { return !r.ok; }) ? '<div class="warn">Ha egy szakasz nem ér be (például az előrejelzés vége miatt), a további szakaszokat ennél a modellnél nem számoljuk.</div>' : '');
    status.innerHTML = html;
    setupScrub(rows);
    exitSnapshotMode();
    state.lastRows = rows;
    await captureShareState(best);
    showShareButton();
    showDonateBar();
  }

  // ------------------------------------------------------------------ megosztás, mentett útvonal, GPX

  async function captureShareStateCourse(best) {
    var pts = state.points.slice();
    var ptsStr = encodePts(pts, presetsMap());
    var settings = {
      boat: $('boat').value,
      tms: global._routeStartMs || getRouteStartMs(),
      mix: global._blendHours != null ? global._blendHours : getBlendHours(),
      models: selectedModelInputs().map(function (inp) { return inp.value; }),
      nc: global._allowObs && $('useNowcast') && $('useNowcast').checked,
      nm: getNowcastMode(),
      fromKey: '', toKey: '', fromPos: null, target: null,
      course: ptsStr
    };
    var names = namesOf(pts);
    lastShareText = 'Pálya: ' + names.join(' → ') + (best && best.label ? ' (' + best.label + ')' : '');
    var computedAt = Date.now();
    var r = null;
    if (best && best.path && best.path.length >= 2) {
      r = await encodeRoutePayload(best.path, {
        ok: !!best.ok, durationH: best.t, nm: best.nm, computedAt: computedAt,
        label: best.label || '', run: best.run || '',
        legs: best.legs.map(function (l) { return { endIdx: l.endIdx, durationH: l.durationH, ok: l.ok }; })
      });
    }
    lastSnapshot = (best && best.path && best.path.length >= 2) ? {
      course: true,
      points: pts,
      legs: best.legs.map(function (l) { return { startIdx: l.startIdx, endIdx: l.endIdx, durationH: l.durationH, t0: l.t0, ok: l.ok, nm: l.nm, from: l.from, to: l.to }; }),
      path: best.path, timed: best.timed, nm: best.nm, t: best.t, eta: best.eta, ok: best.ok,
      label: best.label || '', run: best.run || '', color: best.color || routeColorForLabel(best.label),
      computedAt: computedAt, fromName: names[0], toName: names[names.length - 1], startMs: settings.tms
    } : null;
    lastShareQuery = buildShareQuery(Object.assign({}, settings, r ? { r: r } : {}));
  }

  function legNm(path, a, b) {
    var d = 0;
    for (var i = a + 1; i <= b && i < path.length; i++) d += haversineNM(path[i - 1][0], path[i - 1][1], path[i][0], path[i][1]);
    return d;
  }

  function displaySnapshotCourse(snap) {
    var pts = state.points.slice();
    snap.color = snap.color || routeColorForLabel(snap.label);
    var startMs = global._routeStartMs || getRouteStartMs();
    var legs = snap.legs.map(function (l, i) {
      return Object.assign({}, l, { from: i, to: i + 1, nm: legNm(snap.path, l.startIdx, l.endIdx) });
    });
    // ha a pontlista nem passzol a szakaszokhoz, a szakaszvégpontokból pótoljuk
    if (pts.length !== legs.length + 1 && pts.length < legs.length + 1) {
      pts = [{ key: null, lat: snap.path[0][0], lon: snap.path[0][1], name: null }].concat(legs.map(function (l) {
        return { key: null, lat: snap.path[l.endIdx][0], lon: snap.path[l.endIdx][1], name: null };
      }));
      state.points = pts;
    }
    var names = namesOf(pts);
    var ok = legs.every(function (l) { return l.ok; }) && legs.length === pts.length - 1;
    var sch = legSchedule(startMs, legs.map(function (l) { return l.durationH; }));
    var row = { legs: legs, nm: snap.nm, ok: ok };
    lastSnapshot = Object.assign({}, snap, {
      course: true, points: pts, legs: legs, ok: ok,
      fromName: names[0], toName: names[names.length - 1], startMs: startMs
    });
    lastShareText = 'Pálya: ' + names.join(' → ') + (snap.label ? ' (' + snap.label + ')' : '');
    try {
      routeLines.forEach(function (l) { map.removeLayer(l); });
      routeLines = [];
      isoLayers.forEach(function (l) { map.removeLayer(l); });
      isoLayers = [];
      if (global.targetMarker) map.removeLayer(global.targetMarker);
    } catch (e) {}
    var line = L.polyline(snap.path, { color: snap.color, weight: 5, opacity: 0.92 }).addTo(map);
    line.bindTooltip(snap.label || 'Megosztott pálya', { sticky: true });
    routeLines.push(line);
    render();
    map.fitBounds(line.getBounds(), { padding: [40, 40] });
    var status = $('result');
    status.style.display = 'block';
    var computed = snap.computedAt ? new Date(snap.computedAt).toLocaleString('hu-HU') : '';
    status.innerHTML =
      '<strong>Pálya: ' + names.map(escapeHtml).join(' → ') + '</strong> • ' + legs.length + ' szakasz • mentett útvonal<br>' +
      'Indulás: ' + new Date(startMs).toLocaleString('hu-HU') + (computed ? '<br>Számítva: ' + computed : '') + '<br>' +
      '<div class="model-summary-list"><div class="model-summary-item">' +
      '<span class="swatch" style="background:' + snap.color + ';margin-right:0"></span>' +
      '<span>' + escapeHtml(snap.label || 'Útvonal') + '</span>' +
      (snap.run ? '<span class="model-summary-meta">(' + escapeHtml(snap.run) + ')</span>' : '') +
      modelGoalStatusHtml({ ok: ok }, ok ? null : 'nem ért be') +
      '</div></div>' +
      '<div class="legend-row">' + goalLegendHtml() + '</div>' +
      '<table class="wind-table summary-table course-summary"><thead><tr><th>Modell</th><th class="num">Összidő</th><th class="num">Táv</th></tr></thead><tbody>' +
      '<tr><td class="model-cell"><span class="swatch" style="background:' + snap.color + '"></span>' + escapeHtml(snap.label || 'Útvonal') + '</td>' +
      '<td class="num">' + fmtDur(sch.totalMin) + '</td><td class="num">' + (isFinite(snap.nm) ? snap.nm.toFixed(1) + ' NM' : '—') + '</td></tr></tbody></table>' +
      '<div class="course-legs" id="courseLegsBest"><strong>Szakaszidők</strong>' + legRowsHtml(row, pts, startMs) + '</div>' +
      '<span style="font-size:0.8rem;opacity:0.85;">Ez a megosztáskor kiszámolt pálya, nem élő számítás.</span>';
    setupScrub([{ label: snap.label || 'Megosztott pálya', color: snap.color, t: snap.t || snap.durationH || 0, timed: snap.timed, run: snap.run || '', fc: null, ok: ok }]);
    showShareButton();
    showDonateBar();
  }

  function buildGpxCourse(s) {
    var pts = s.points || state.points;
    var n = pts.length;
    var startMs = s.startMs || global._routeStartMs || s.computedAt || Date.now();
    var names = namesOf(pts);
    var metaName = 'Balaton Routing – Pálya: ' + names.join(' → ');
    var timed = s.timed;
    function isoAt(h) { return compactIso(startMs + (h || 0) * 3600000); }
    function ptXml(tag, pt, ind) {
      ind = ind || '    ';
      return ind + '<' + tag + ' lat="' + pt.lat.toFixed(6) + '" lon="' + pt.lon.toFixed(6) + '">\n' +
        (pt.t != null ? ind + '  <time>' + isoAt(pt.t) + '</time>\n' : '') +
        (pt.name ? ind + '  <name>' + xmlEsc(pt.name) + '</name>\n' : '') +
        (pt.type ? ind + '  <type>' + xmlEsc(pt.type) + '</type>\n' : '') +
        ind + '</' + tag + '>';
    }
    var markT = [0];
    s.legs.forEach(function (l) { markT.push(l.t0 + l.durationH); });
    var lines = [];
    lines.push('<?xml version="1.0" encoding="UTF-8"?>');
    lines.push('<gpx version="1.1" creator="Balaton Routing https://balatonrouting.hu/"');
    lines.push('     xmlns="http://www.topografix.com/GPX/1/1"');
    lines.push('     xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"');
    lines.push('     xsi:schemaLocation="http://www.topografix.com/GPX/1/1 https://www.topografix.com/GPX/1/1/gpx.xsd">');
    lines.push('  <metadata>');
    lines.push('    <name>' + xmlEsc(metaName) + '</name>');
    var desc = [s.label, s.run, (isFinite(s.nm) ? s.nm.toFixed(1) + ' NM' : ''), s.eta, s.legs.length + ' szakasz'].filter(Boolean).join(', ');
    lines.push('    <desc>' + xmlEsc(desc) + '</desc>');
    lines.push('    <time>' + compactIso(s.computedAt || Date.now()) + '</time>');
    lines.push('  </metadata>');
    for (var i = 0; i < n; i++) {
      lines.push(ptXml('wpt', { lat: pts[i].lat, lon: pts[i].lon, t: markT[i] != null ? markT[i] : null, name: roleLabel(i, n) + ': ' + names[i], type: i === 0 ? 'Rajt' : (i === n - 1 ? 'Cél' : 'Bója') }, '  '));
    }
    lines.push('  <rte>');
    lines.push('    <name>' + xmlEsc(metaName) + '</name>');
    var tackNo = 0;
    s.legs.forEach(function (l, li) {
      if (li === 0) lines.push(ptXml('rtept', { lat: pts[0].lat, lon: pts[0].lon, t: 0, name: roleLabel(0, n) + ': ' + names[0] }));
      var legPath = s.path.slice(l.startIdx, l.endIdx + 1);
      var tacks = tackPointsFromPath(legPath);
      tacks.forEach(function (tp) {
        var gi = l.startIdx + tp.i;
        tackNo++;
        lines.push(ptXml('rtept', { lat: tp.lat, lon: tp.lon, t: (timed[gi] && timed[gi].t) || l.t0, name: 'Pont ' + tackNo }));
      });
      var endPt = pts[l.to] || { lat: s.path[l.endIdx][0], lon: s.path[l.endIdx][1] };
      var endLabel = pts[l.to] ? roleLabel(l.to, n) + ': ' + names[l.to] : (li + 1) + '. szakasz vége';
      lines.push(ptXml('rtept', { lat: l.ok ? endPt.lat : s.path[l.endIdx][0], lon: l.ok ? endPt.lon : s.path[l.endIdx][1], t: l.t0 + l.durationH, name: l.ok ? endLabel : (li + 1) + '. szakasz vége (nem ért be)' }));
    });
    lines.push('  </rte>');
    s.legs.forEach(function (l, li) {
      lines.push('  <trk>');
      lines.push('    <name>' + xmlEsc((li + 1) + '. szakasz: ' + roleLabel(l.from, n) + ' → ' + roleLabel(l.to, n) + (l.ok ? '' : ' (nem ért be)')) + '</name>');
      lines.push('    <number>' + (li + 1) + '</number>');
      lines.push('    <trkseg>');
      for (var k = l.startIdx; k <= l.endIdx && k < timed.length; k++) {
        lines.push(ptXml('trkpt', { lat: timed[k].lat, lon: timed[k].lon, t: timed[k].t }, '      '));
      }
      lines.push('    </trkseg>');
      lines.push('  </trk>');
    });
    lines.push('</gpx>');
    lines.push('');
    return { xml: lines.join('\n'), name: metaName };
  }

  function filenameParts(s) {
    var pts = s.points || state.points;
    var first = pts[0], last = pts[pts.length - 1];
    var f = first ? (first.key && !first.saved ? first.key : slug(pointName(first))) : 'pont';
    var t = last ? (last.key && !last.saved ? last.key : slug(pointName(last))) : 'pont';
    var d = new Date(s.startMs || Date.now());
    var date = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    return { from: 'palya_' + f, to: t, date: date };
  }

  /* Megosztott link: mode=palya&pts=… Ha nincs mode, semmi nem változik (régi linkek: A→B). */
  function applyShareParams(q) {
    if (!q || q.get('mode') !== 'palya') return false;
    var pts = decodePts(q.get('pts') || '', presetsMap());
    state.points = pts;
    setMode('course', { noPrefill: true, keepResults: true });
    render();
    if (pts.length < 2) setStatus('A megosztott pálya pontjai nem olvashatók be teljesen. Vedd fel a pontokat újra.');
    else { setStatus('Megosztott pálya: ' + pts.length + ' pont.'); fitCourse(); }
    return true;
  }

  var api = {
    // tiszta
    encodePts: encodePts, decodePts: decodePts, legSchedule: legSchedule, fmtDur: fmtDur,
    roleLabel: roleLabel, moveItem: moveItem, cleanName: cleanName,
    // állapot / UI
    isCourseMode: isCourseMode, setMode: setMode, addPoint: addPoint, movePoint: movePoint, removePoint: removePoint,
    clearCourse: clearCourse, onPointsChanged: onPointsChanged,
    raceCourseOf: raceCourseOf, loadRaceCourse: loadRaceCourse,
    getPoints: function () { return state.points.map(function (p) { return Object.assign({}, p); }); },
    setPoints: function (arr) { state.points = (arr || []).map(function (p) { return { key: p.key || null, lat: +p.lat, lon: +p.lon, name: cleanName(p.name), saved: !!p.saved }; }); render(); },
    lastRows: function () { return state.lastRows || null; },
    // számítás, megosztás
    planCourse: planCourse, computeCourseForJob: computeCourseForJob,
    captureShareState: captureShareStateCourse, displaySnapshot: displaySnapshotCourse,
    buildGpx: buildGpxCourse, filenameParts: filenameParts, applyShareParams: applyShareParams
  };
  global.BalatonCourse = api;

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
    else bind();
  }
})(typeof window !== 'undefined' ? window : this);

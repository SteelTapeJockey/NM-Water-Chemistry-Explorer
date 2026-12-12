/* Analysis tab of the NM Groundwater Chemistry Explorer.
   Loads every sample for the chosen parameters in the selected area (through the Export tab's collection code, so units,
   censoring and duplicate removal are the same), then runs trend tests, non-detect-aware statistics and standards checks,
   geochemistry and group comparisons. Statistics are in analysis-stats.js (checked by tools/check_analysis_stats.py). */
(function(){
'use strict';
const S = window.WQStats;
let C = null, DS = null, busy = false, view = 'trends', wideOn = false, prevW = '', lastStd = null, curCache = null;
const UI = {trends:{}, nd:{}, geo:{}, cmp:{}, cap:{}};   // cap: per parameter, highest non-detect limit to keep in rank tests (user's choice)
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const css = n => C.cssVar(n);
const IONS = ['calcium', 'magnesium', 'sodium', 'potassium', 'bicarbonate', 'carbonate', 'chloride', 'sulfate'];
const ION_REQ = ['calcium', 'magnesium', 'sodium', 'bicarbonate', 'chloride', 'sulfate'];
const EQ = {calcium:20.04, magnesium:12.15, sodium:22.99, potassium:39.10, bicarbonate:61.02, carbonate:30.00, chloride:35.45, sulfate:48.03};
const PAL = ['#2f7fc1', '#e08a3c', '#7a9c3f', '#a26bc2', '#c9a227', '#0f6e63', '#c25d8f', '#5a8f8c', '#c1652f', '#6b7fd4', '#8a7d5a', '#3e8f5e'];
const TREND_COL = {up:'#c0392b', down:'#2f7fc1', none:'#8d968a'};

/* ---------------- formatting ---------------- */
const fv = v => v == null || !isFinite(v) ? '–' : v === 0 ? '0' : Math.abs(v) >= 1000 ? Math.round(v).toLocaleString() : String(+(+v).toPrecision(3));
const fp = p => p == null || !isFinite(p) ? '–' : p < 0.001 ? '<0.001' : p.toFixed(3);
const fpct = (a, b) => b ? (100*a/b < 1 && a ? '<1' : Math.round(100*a/b)) + '%' : '–';
const kmq = (k, p) => { if(!k || k.allCensored) return k && k.n ? 'all <' : '–'; const q = k.q(p); return q ? (q.lt ? '<' : '') + fv(q.v) : '–'; };
const kmMean = k => !k || k.allCensored || !k.mean ? '–' : fv(k.mean[0]) !== fv(k.mean[1]) ? fv(k.mean[0]) + '–' + fv(k.mean[1]) : fv(k.mean[0]);
const decYear = d => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d || ''); if(!m) return null; const y = +m[1], t0 = Date.UTC(y, 0, 1), t1 = Date.UTC(y + 1, 0, 1); return y + (Date.UTC(y, +m[2] - 1, +m[3]) - t0 + 43200000)/(t1 - t0); };
const pname = k => { const p = C.XP_BY.get(k); return p ? p.label : k; };

/* ---------------- dataset ---------------- */
const srcLabel = r => r.source === 'Weaver API' ? 'Weaver · ' + (/DWB/i.test(r.provider || '') ? 'NMED DWB' : r.provider) : r.source === 'Water Quality Portal' ? (r.provider === 'NWIS' ? 'WQP · USGS' : 'WQP · other agencies') : 'NMBGMR map service';
function buildDataset(res, ps, opt){
  const sites = new Map(), recs = [], drop = {noValue:0, otherUnit:0, noDate:0, rejected:0}, units = {};
  for(const p of ps){
    const uc = new Map(); for(const r of res.samples) if(r.parameter === p.label && r.stat_value != null && r.stat_unit){ const u = r.stat_unit; uc.set(u, (uc.get(u) || 0) + 1); }
    let best = null, bn = 0; for(const [u, n] of uc) if(n > bn || (n === bn && /^mg\/l$/i.test(u))){ best = u; bn = n; }
    units[p.k] = best;
  }
  const keyOf = new Map(ps.map(p=>[p.label, p.k]));
  for(const r of res.samples){
    const k = keyOf.get(r.parameter); if(!k) continue;
    if(/reject/i.test(r.result_status || '')){ drop.rejected++; continue; }   // the lab or agency rejected the result
    if(r.stat_value == null || !isFinite(+r.stat_value)){ drop.noValue++; continue; }
    if(r.stat_unit !== units[k]){ drop.otherUnit++; continue; }
    const t = r.sample_date ? decYear(r.sample_date) : r.sample_year ? r.sample_year + 0.5 : null; if(t == null){ drop.noDate++; continue; }
    let s = sites.get(r.site_id);
    if(!s){ s = {id:r.site_id, name:r.site_name || r.site_id, lat:+r.latitude, lng:+r.longitude, county:r.county || '', huc:r.huc8_name ? r.huc8_name + ' (' + r.huc8 + ')' : '', aq:r.aquifer || '', ws:r.water_source || '', st:r.site_type || (r.source === 'Weaver API' ? 'Well' : ''), depth:r.well_depth_ft != null && r.well_depth_ft !== '' && +r.well_depth_ft > 0 ? +r.well_depth_ft : null}; sites.set(r.site_id, s); }
    else { if(s.depth == null && r.well_depth_ft != null && r.well_depth_ft !== '' && +r.well_depth_ft > 0) s.depth = +r.well_depth_ft; if(!s.st && r.site_type) s.st = r.site_type; }
    const nd = r.censored === '<';
    recs.push({k, s, d:r.sample_date || String(r.sample_year), t, v:+r.stat_value, nd, gt:r.censored === '>', frac:r.fraction || 'Not reported', src:srcLabel(r), sid:r.sample_id || ''});
  }
  // checks: fractions mixed within a parameter, and detected values 1,000 times the parameter's median or more
  const checks = [];
  for(const p of ps){
    const rs = recs.filter(r=>r.k === p.k); if(!rs.length) continue;
    const diss = rs.filter(r=>/dissolved|^filtered/i.test(r.frac) && !/unfiltered/i.test(r.frac)).length, tot = rs.filter(r=>/total|unfiltered|recoverable/i.test(r.frac)).length;
    if(diss && tot) checks.push({k:p.k, kind:'frac', text:`${p.label}: ${diss.toLocaleString()} dissolved and ${tot.toLocaleString()} total results are mixed (${(rs.length - diss - tot).toLocaleString()} don't say). For metals these can differ a lot; the Fraction filter above separates them.`});
    const det = rs.filter(r=>!r.nd && r.v > 0), med = det.length ? S.median(det.map(r=>r.v)) : null;
    if(med > 0){ const sus = det.filter(r=>r.v >= 1000*med); for(const r of sus) r.sus = true;
      if(sus.length) checks.push({k:p.k, kind:'sus', n:sus.length, text:`${p.label}: ${sus.length.toLocaleString()} detected result${sus.length > 1 ? 's are' : ' is'} 1,000 times the area median (${fv(med)} ${units[p.k]}) or more: possible unit errors, or real extremes such as brines. Highest: ` + sus.sort((a, b)=>b.v - a.v).slice(0, 3).map(r=>`${esc(r.s.name)} ${esc(r.d)} ${fv(r.v)}`).join('; ') + '.'}); }
  }
  const years = recs.map(r=>Math.floor(r.t));
  return {recs, sites, units, drop, ps, areaName:C.state.area ? C.state.area.name : 'Statewide', when:new Date(), log:res.log, nDup:res.removed.length,
    yMin:years.length ? Math.min(...years) : null, yMax:years.length ? Math.max(...years) : null, opt, checks, dropSus:false};
}
function filters(){ return {y1:+$('an-y1').value || null, y2:+$('an-y2').value || null, ws:$('an-ws').value, frac:$('an-frac').value}; }
function cur(){
  if(!DS) return [];
  const f = filters(), key = JSON.stringify(f) + DS.dropSus;
  if(curCache && curCache.key === key && curCache.ds === DS) return curCache.recs;
  const recs = DS.recs.filter(r=>{
    const y = Math.floor(r.t);
    if(f.y1 && y < f.y1) return false; if(f.y2 && y > f.y2) return false;
    if(f.ws === 'gw' && !/^groundwater/i.test(r.s.ws)) return false;
    if(DS.dropSus && r.sus) return false;
    if(f.frac === 'diss' && !/dissolved|filtered|not reported/i.test(r.frac) || f.frac === 'diss' && /unfiltered/i.test(r.frac)) return false;
    if(f.frac === 'tot' && !/total|unfiltered|recoverable|not reported/i.test(r.frac)) return false;
    return true;
  });
  curCache = {key, ds:DS, recs}; return recs;
}
const paramsIn = recs => { const n = new Map(); for(const r of recs) n.set(r.k, (n.get(r.k) || 0) + 1); return DS.ps.filter(p=>n.has(p.k)).map(p=>({k:p.k, label:p.label, n:n.get(p.k)})); };
const unitOf = k => DS.units[k] || '';
function stdOf(k){
  if(!/^mg\/l$/i.test(unitOf(k))) return null;
  const a = C.AN[k];
  if(a){ const s = a[C.state.std]; return s ? {v:s.v, label:C.state.std === 'epa' ? 'EPA ' + a.epa.k.split(',')[0] : 'NM groundwater standard'} : null; }
  const p = C.XP_BY.get(k); return p && p.std ? {v:p.std[0], label:'EPA ' + p.std[1]} : null;
}
const groupBy = (arr, f) => { const m = new Map(); for(const x of arr){ const k = f(x); let a = m.get(k); if(!a){ a = []; m.set(k, a); } a.push(x); } return m; };
// one value per sample date: the median of detected results that day, else the lowest limit
function series(recs){
  const out = [];
  for(const [d, rs] of groupBy(recs, r=>r.d)){
    const det = rs.filter(r=>!r.nd);
    if(det.length) out.push({d, t:rs[0].t, v:S.median(det.map(r=>r.v)), nd:false});
    else out.push({d, t:rs[0].t, v:Math.min(...rs.map(r=>r.v)), nd:true});
  }
  return out.sort((a, b)=>a.t - b.t);
}
// one value for a site: the median with non-detects at their limit. When the middle value (or either of the two middle values)
// is a non-detect, the median is a non-detect at that limit rather than an average of a limit and a detection.
function siteMedian(ss){
  const v = ss.map(r=>({v:r.v, nd:r.nd})).sort((a, b)=>a.v - b.v || (b.nd - a.nd)), n = v.length, h = n >> 1;
  if(n % 2) return {v:v[h].v, nd:v[h].nd};
  const a = v[h-1], b = v[h];
  if(a.nd || b.nd){ const c = a.nd ? a : b; return {v:c.v, nd:true}; }
  return {v:(a.v + b.v)/2, nd:false};
}
const depthClass = d => d == null ? 'Depth not reported' : d < 100 ? 'Under 100 ft' : d < 300 ? '100–300 ft' : d < 600 ? '300–600 ft' : d < 1000 ? '600–1,000 ft' : '1,000 ft or more';
const DEPTH_ORDER = ['Under 100 ft', '100–300 ft', '300–600 ft', '600–1,000 ft', '1,000 ft or more', 'Depth not reported'];
const GROUPS = {
  county:{t:'County', f:(r, s)=>s.county || 'Outside NM counties'},
  huc:{t:'HUC-8 watershed', f:(r, s)=>s.huc || 'No HUC-8'},
  aq:{t:'Aquifer (map polygon)', f:(r, s)=>s.aq || 'Outside mapped aquifers'},
  depth:{t:'Well depth', f:(r, s)=>depthClass(s.depth), order:DEPTH_ORDER},
  st:{t:'Site type', f:(r, s)=>s.st || 'Not reported'},
  ws:{t:'Water source', f:(r, s)=>s.ws || 'Not reported'},
  src:{t:'Data source', f:r=>r.src},
  decade:{t:'Decade sampled', f:r=>Math.floor(r.t/10)*10 + 's', sortKey:true}
};

/* ---------------- canvas plotting ---------------- */
function canvasIn(el, h){
  el.innerHTML = '<canvas></canvas>'; const cv = el.firstChild; cv.style.width = '100%'; cv.style.height = h + 'px';
  const W = cv.clientWidth || el.clientWidth || 400, H = h, dpr = window.devicePixelRatio || 1;
  cv.width = W*dpr; cv.height = H*dpr; const ctx = cv.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = css('--surface-1'); ctx.fillRect(0, 0, W, H);
  cv.__hits = []; hookTip(cv); return {cv, ctx, W, H};
}
function niceTicks(lo, hi, n){
  const span = hi - lo || Math.abs(hi) || 1, raw = span/(n || 5), mag = Math.pow(10, Math.floor(Math.log10(raw))), f = raw/mag;
  const step = (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10)*mag, out = [];
  for(let v = Math.ceil(lo/step - 1e-9)*step; v <= hi + step*1e-9; v += step) out.push(+v.toPrecision(12));
  return out;
}
function logTicks(lo, hi){
  const a = Math.floor(Math.log10(lo)), b = Math.ceil(Math.log10(hi)), out = [];
  for(let e=a; e<=b; e++) for(const m of (b - a <= 3 ? [1, 2, 5] : [1])){ const v = m*Math.pow(10, e); if(v >= lo*0.999 && v <= hi*1.001) out.push(v); }
  return out;
}
const pad = (lo, hi, log) => { if(log){ if(lo === hi){ lo /= 2; hi *= 2; } return [lo/Math.pow(hi/lo, 0.05), hi*Math.pow(hi/lo, 0.05)]; } if(lo === hi){ const d = Math.abs(lo) || 1; return [lo - d/2, hi + d/2]; } const d = (hi - lo)*0.06; return [lo - d, hi + d]; };
// axes; o: {xr, yr, ylog, xlog, xlab, ylab, xcats, xfmt}
function axes(P, o){
  const {ctx, W, H} = P, font = css('--font-ui'), mono = css('--font-mono'), ink = css('--ink-2'), mut = css('--muted'), grid = css('--border');
  const m = {l:58, r:14, t:14, b:o.xcats ? Math.min(110, 24 + 6*Math.max(...o.xcats.map(c=>Math.min(22, String(c).length)))) : 38};
  const pw = W - m.l - m.r, ph = H - m.t - m.b, L10 = Math.log10;
  const X = o.xcats ? (i => m.l + pw*(i + 0.5)/o.xcats.length) : o.xlog ? (v => m.l + pw*(L10(v) - L10(o.xr[0]))/(L10(o.xr[1]) - L10(o.xr[0]))) : (v => m.l + pw*(v - o.xr[0])/(o.xr[1] - o.xr[0]));
  const Y = o.ylog ? (v => m.t + ph*(1 - (L10(v) - L10(o.yr[0]))/(L10(o.yr[1]) - L10(o.yr[0])))) : (v => m.t + ph*(1 - (v - o.yr[0])/(o.yr[1] - o.yr[0])));
  ctx.lineWidth = 1; ctx.font = '10px ' + mono; ctx.fillStyle = mut; ctx.strokeStyle = grid;
  const yt = o.ylog ? logTicks(o.yr[0], o.yr[1]) : niceTicks(o.yr[0], o.yr[1], Math.max(3, Math.round(ph/45)));
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for(const v of yt){ const y = Y(v); if(y < m.t - 1 || y > m.t + ph + 1) continue; ctx.beginPath(); ctx.moveTo(m.l, y); ctx.lineTo(m.l + pw, y); ctx.stroke(); ctx.fillText(fv(v), m.l - 5, y); }
  if(o.xcats){
    ctx.save(); ctx.textAlign = 'right'; ctx.textBaseline = 'middle'; ctx.font = '10.5px ' + font; ctx.fillStyle = ink;
    o.xcats.forEach((c, i)=>{ const x = X(i); ctx.save(); ctx.translate(x, m.t + ph + 6); ctx.rotate(-Math.PI/4); const s = String(c); ctx.fillText(s.length > 24 ? s.slice(0, 23) + '…' : s, 0, 0); ctx.restore(); });
    ctx.restore();
  } else {
    const xt = o.xlog ? logTicks(o.xr[0], o.xr[1]) : niceTicks(o.xr[0], o.xr[1], Math.max(3, Math.round(pw/80)));
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    for(const v of xt){ const x = X(v); if(x < m.l - 1 || x > m.l + pw + 1) continue; ctx.beginPath(); ctx.moveTo(x, m.t); ctx.lineTo(x, m.t + ph); ctx.stroke(); ctx.fillText(o.xfmt ? o.xfmt(v) : fv(v), x, m.t + ph + 4); }
  }
  ctx.strokeStyle = ink; ctx.strokeRect(m.l + .5, m.t + .5, pw - 1, ph - 1);
  ctx.fillStyle = ink; ctx.font = '600 11px ' + font;
  if(o.ylab){ ctx.save(); ctx.translate(13, m.t + ph/2); ctx.rotate(-Math.PI/2); ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(o.ylab, 0, 0); ctx.restore(); }
  if(o.xlab && !o.xcats){ ctx.textAlign = 'center'; ctx.textBaseline = 'bottom'; ctx.fillText(o.xlab, m.l + pw/2, H - 2); }
  ctx.save(); ctx.beginPath(); ctx.rect(m.l, m.t, pw, ph); ctx.clip();
  return {X, Y, m, pw, ph, done:()=>ctx.restore()};
}
function dot(ctx, x, y, r, col, nd){
  if(nd){ ctx.beginPath(); ctx.moveTo(x, y - r*1.2); ctx.lineTo(x + r*1.1, y + r*0.8); ctx.lineTo(x - r*1.1, y + r*0.8); ctx.closePath(); ctx.strokeStyle = col; ctx.lineWidth = 1.3; ctx.stroke(); }
  else { ctx.beginPath(); ctx.arc(x, y, r, 0, 6.2832); ctx.fillStyle = col; ctx.fill(); }
}
function hline(ctx, A, y, col, label, dash){
  const py = A.Y(y); if(!isFinite(py)) return;
  ctx.save(); ctx.setLineDash(dash || [6, 4]); ctx.strokeStyle = col; ctx.lineWidth = 1.4; ctx.beginPath(); ctx.moveTo(A.m.l, py); ctx.lineTo(A.m.l + A.pw, py); ctx.stroke();
  if(label){ ctx.setLineDash([]); ctx.fillStyle = col; ctx.font = '600 10.5px ' + css('--font-ui'); ctx.textAlign = 'right'; ctx.textBaseline = 'bottom'; ctx.fillText(label, A.m.l + A.pw - 4, py - 2); }
  ctx.restore();
}
let tipEl = null;
function hookTip(cv){
  if(!tipEl){ tipEl = document.createElement('div'); tipEl.className = 'an-tip'; tipEl.hidden = true; document.body.appendChild(tipEl); }
  cv.addEventListener('mousemove', e=>{
    const b = cv.getBoundingClientRect(), x = e.clientX - b.left, y = e.clientY - b.top; let best = null, bd = 81;
    for(const h of cv.__hits){ const d = (h.x - x)*(h.x - x) + (h.y - y)*(h.y - y); if(d < bd){ bd = d; best = h; } }
    if(!best){ tipEl.hidden = true; cv.style.cursor = ''; return; }
    tipEl.innerHTML = best.html; tipEl.hidden = false; cv.style.cursor = best.click ? 'pointer' : '';
    const tw = tipEl.offsetWidth; tipEl.style.left = Math.min(window.innerWidth - tw - 8, e.clientX + 12) + 'px'; tipEl.style.top = (e.clientY + 14) + 'px';
  });
  cv.addEventListener('mouseleave', ()=>{ tipEl.hidden = true; });
  cv.addEventListener('click', e=>{ const b = cv.getBoundingClientRect(), x = e.clientX - b.left, y = e.clientY - b.top; for(const h of cv.__hits) if(h.click && (h.x - x)*(h.x - x) + (h.y - y)*(h.y - y) < 81){ h.click(); break; } });
}

/* ---------------- tables ---------------- */
// cols: [{k, t, f(row)->html, v(row)->sort value, n:numeric, title}]
function table(el, id, cols, rows, opt){
  opt = opt || {}; const st = UI.sort || (UI.sort = {}); const s = st[id] || opt.sort || {k:cols[0].k, d:1};
  const col = cols.find(c=>c.k === s.k) || cols[0], gv = col.v || (r=>r[col.k]);
  const sorted = rows.slice().sort((a, b)=>{ const x = gv(a), y = gv(b); if(x == null && y == null) return 0; if(x == null) return 1; if(y == null) return -1; return (typeof x === 'string' ? x.localeCompare(y) : x - y)*s.d; });
  const max = opt.max || 400, shown = sorted.slice(0, max);
  el.innerHTML = `<div class="an-tablewrap"><table class="an-table"><thead><tr>${cols.map(c=>`<th data-k="${c.k}" class="${c.n ? 'n' : ''}" ${c.title ? `title="${esc(c.title)}"` : ''}>${esc(c.t)}${c.k === s.k ? (s.d > 0 ? ' ▲' : ' ▼') : ''}</th>`).join('')}</tr></thead><tbody>` +
    shown.map((r, i)=>`<tr data-i="${i}" class="${opt.sel && opt.sel(r) ? 'sel' : ''}">${cols.map(c=>`<td class="${c.n ? 'n' : ''}">${c.f ? c.f(r) : esc(r[c.k])}</td>`).join('')}</tr>`).join('') + '</tbody></table></div>' +
    (sorted.length > max ? `<p class="hint">Showing ${max.toLocaleString()} of ${sorted.length.toLocaleString()} rows; the CSV has them all.</p>` : '');
  el.querySelectorAll('th').forEach(th=>th.onclick = ()=>{ const k = th.dataset.k; st[id] = {k, d:s.k === k ? -s.d : (cols.find(c=>c.k === k).n ? -1 : 1)}; table(el, id, cols, rows, opt); });
  if(opt.click) el.querySelectorAll('tbody tr').forEach(tr=>tr.onclick = ()=>opt.click(shown[+tr.dataset.i]));
}
function csvOf(name, cols, rows){ C.downloadCsv(cols.map(c=>c[0]), rows.map(r=>cols.map(c=>{ const v = c[1](r); return v == null ? '' : v; })), name); }
const fileStem = () => (DS.areaName || 'statewide').replace(/[^\w]+/g, '_').replace(/^_|_$/g, '') + '_' + new Date().toISOString().slice(0, 10);

/* ---------------- shell ---------------- */
function init(ctx){
  C = ctx; lastStd = C.state.std;
  const saved = (C.ls.get('wq-an-params') || 'calcium,magnesium,sodium,potassium,bicarbonate,carbonate,chloride,sulfate,tds,arsenic,uranium,nitrate,fluoride').split(',');
  view = C.ls.get('wq-an-view') || 'trends';
  $('tab-analysis').innerHTML = `
    <details class="an-sec" id="an-loadsec" open>
      <summary><b>Data</b> <span id="an-dsum" class="an-muted"></span></summary>
      <p class="hint">Every sample for the parameters you tick, from the area picked in the Area tab, with the same unit conversions and duplicate removal as Export samples. The map filters don't apply here.</p>
      <div class="an-line"><span class="an-lab">Area</span> <span id="an-area"></span></div>
      <div class="an-line"><span class="an-lab">Parameters</span> <button class="btn small" data-aset="ions">Major ions + TDS</button> <button class="btn small" data-aset="health">Health-based</button> <button class="btn small" data-aset="none">Clear</button></div>
      <div id="an-params" class="an-pgrid">${C.XP_PARAMS.map(p=>`<label title="${p.weaver ? 'Weaver API and WQP' : 'WQP only'}"><input type="checkbox" value="${p.k}" ${saved.includes(p.k) ? 'checked' : ''}> ${esc(p.label)}</label>`).join('')}</div>
      <div class="an-line"><label><input type="checkbox" id="an-w" checked> Weaver API</label> <label><input type="checkbox" id="an-q" checked> Water Quality Portal</label> <label title="WQP site types Well and Spring"><input type="checkbox" id="an-gw" checked> WQP wells and springs only</label></div>
      <button class="btn primary" id="an-go">Load samples</button>
      <p class="hint" id="an-status"></p>
    </details>
    <div id="an-main" hidden>
      <div class="an-filters">
        <span class="an-lab">Use</span> years <input type="number" id="an-y1" class="an-num" placeholder="from"> – <input type="number" id="an-y2" class="an-num" placeholder="to">
        <select id="an-ws" class="selfield an-sel"><option value="gw">Groundwater sites</option><option value="all">All sites</option></select>
        <select id="an-frac" class="selfield an-sel" title="Sample fraction. The Weaver API reports none (Not reported)."><option value="all">Any fraction</option><option value="diss">Dissolved or not reported</option><option value="tot">Total or not reported</option></select>
        <button class="btn small" id="an-csv" title="The samples in use, one row each">Samples CSV</button>
      </div>
      <details class="an-checks" id="an-checks"></details>
      <div class="an-seg" id="an-views">
        <button data-av="trends">Trends</button><button data-av="nd">Non-detects &amp; standards</button><button data-av="geo">Geochemistry</button><button data-av="cmp">Compare groups</button>
      </div>
      <div id="an-view"></div>
    </div>`;
  $('tab-analysis').querySelectorAll('[data-aset]').forEach(b=>b.onclick = ()=>{
    const set = b.dataset.aset, want = set === 'ions' ? [...IONS, 'tds'] : set === 'health' ? ['arsenic', 'uranium', 'nitrate', 'fluoride', 'lead', 'copper', 'selenium', 'barium', 'chromium', 'cadmium', 'mercury', 'antimony', 'beryllium', 'thallium'] : [];
    $('an-params').querySelectorAll('input').forEach(i=>{ if(set === 'none') i.checked = false; else if(want.includes(i.value)) i.checked = true; });
    saveParams();
  });
  $('an-params').addEventListener('change', saveParams);
  $('an-go').onclick = ()=>load();
  for(const id of ['an-y1', 'an-y2', 'an-ws', 'an-frac']) $(id).addEventListener('change', ()=>{ curCache = null; render(); });
  $('an-csv').onclick = samplesCsv;
  $('an-views').querySelectorAll('button').forEach(b=>b.onclick = ()=>{ view = b.dataset.av; C.ls.set('wq-an-view', view); render(); });
  areaLabel();
}
function saveParams(){ C.ls.set('wq-an-params', [...$('an-params').querySelectorAll('input:checked')].map(i=>i.value).join(',')); }
function areaLabel(){
  const a = C.state.area ? C.state.area.name : 'Statewide (no area selected). Pick one in the Area tab; statewide pulls of several parameters take minutes.';
  $('an-area').textContent = a;
  const stale = DS && DS.areaName !== (C.state.area ? C.state.area.name : 'Statewide');
  $('an-dsum').innerHTML = DS ? esc(dsSummary()) + (stale ? ' <span class="an-warn">· area changed since loading: load again to analyse the new area</span>' : '') : '';
}
function dsSummary(){ const r = cur(), sites = new Set(r.map(x=>x.s)); return `${DS.areaName} · ${r.length.toLocaleString()} samples at ${sites.size.toLocaleString()} sites` + (DS.yMin ? ` · ${DS.yMin}–${DS.yMax}` : ''); }
async function load(extra){
  if(busy) return;
  const keys = new Set([...$('an-params').querySelectorAll('input:checked')].map(i=>i.value).concat(extra || []));
  if(extra) $('an-params').querySelectorAll('input').forEach(i=>{ if(keys.has(i.value)) i.checked = true; });
  const ps = C.XP_PARAMS.filter(p=>keys.has(p.k));
  if(!ps.length){ C.toast('Tick at least one parameter.'); return; }
  const useW = $('an-w').checked, useQ = $('an-q').checked;
  if(!useW && !useQ){ C.toast('Pick at least one source.'); return; }
  if(!C.state.area && !confirm('No area is selected, so this pulls ' + ps.length + ' parameter' + (ps.length > 1 ? 's' : '') + ' statewide from ' + (useW && useQ ? 'both sources' : useW ? 'the Weaver API' : 'WQP') + '. That can take several minutes and a lot of memory. Continue?')) return;
  busy = true; $('an-go').disabled = true; saveParams();
  const say = t => { $('an-status').textContent = t; };
  try{
    const res = await C.xpCollect(ps, {useW, useQ, useC:false, wqp:{water:true, gw:$('an-gw').checked}}, say);
    DS = buildDataset(res, ps); curCache = null; $('an-checks').dataset.seen = '';
    const failed = res.log.filter(l=>/^failed/.test(String(l[1])));
    $('an-y1').placeholder = DS.yMin || 'from'; $('an-y2').placeholder = DS.yMax || 'to';
    say(`Loaded ${DS.recs.length.toLocaleString()} samples · ${DS.nDup.toLocaleString()} duplicates removed` + (DS.drop.otherUnit ? ` · ${DS.drop.otherUnit.toLocaleString()} in other units left out` : '') + (DS.drop.noValue ? ` · ${DS.drop.noValue.toLocaleString()} without a value left out` : '') + (DS.drop.rejected ? ` · ${DS.drop.rejected.toLocaleString()} rejected left out` : '') + (failed.length ? ' · FAILED: ' + failed.map(l=>l[0]).join(', ') : ''));
    $('an-main').hidden = false; $('an-loadsec').open = false;
    render();
  }catch(e){ console.error(e); say('Loading failed: ' + e.message); }
  busy = false; $('an-go').disabled = false;
}
function renderChecks(){
  const el = $('an-checks'), c = DS.checks, d = DS.drop, nSus = c.filter(x=>x.kind === 'sus').reduce((a, x)=>a + x.n, 0);
  const items = [];
  if(d.rejected) items.push(`${d.rejected.toLocaleString()} result${d.rejected > 1 ? 's' : ''} marked rejected by the lab or agency left out.`);
  if(d.otherUnit) items.push(`${d.otherUnit.toLocaleString()} result${d.otherUnit > 1 ? 's' : ''} in a unit that doesn't convert to the parameter's main unit left out.`);
  if(d.noValue) items.push(`${d.noValue.toLocaleString()} result${d.noValue > 1 ? 's' : ''} without a value left out.`);
  for(const x of c) items.push(x.text);
  const open = el.open;
  el.innerHTML = `<summary><b>Data checks</b> <span class="an-muted">${items.length ? items.length + ' note' + (items.length > 1 ? 's' : '') : 'nothing to flag'}${DS.dropSus ? ' · suspected unit errors left out' : ''}</span></summary>` +
    (items.length ? '<ul>' + items.map(t=>'<li>' + t + '</li>').join('') + '</ul>' : '<p class="hint">No rejected results, mixed fractions or extreme values found.</p>') +
    (nSus ? `<label><input type="checkbox" id="an-sus" ${DS.dropSus ? 'checked' : ''}> Leave out the ${nSus.toLocaleString()} result${nSus > 1 ? 's' : ''} 1,000 times the median or more</label>` : '');
  el.open = open || (DS.checks.length > 0 && el.dataset.seen !== '1'); el.dataset.seen = '1';
  if($('an-sus')) $('an-sus').onchange = ()=>{ DS.dropSus = $('an-sus').checked; curCache = null; render(); };
}
function render(){
  areaLabel();
  if(!DS) return;
  renderChecks();
  $('an-views').querySelectorAll('button').forEach(b=>b.classList.toggle('active', b.dataset.av === view));
  const el = $('an-view');
  if(!cur().length){ el.innerHTML = '<p class="hint">No samples pass the filters above.</p>'; return; }
  try{ ({trends:renderTrends, nd:renderNd, geo:renderGeo, cmp:renderCmp})[view](el); }
  catch(e){ console.error(e); el.innerHTML = '<p class="an-warn">Something went wrong drawing this view: ' + esc(e.message) + '</p>'; }
}
function samplesCsv(){
  const r = cur();
  csvOf('analysis_samples_' + fileStem() + '.csv', [['parameter', x=>pname(x.k)], ['site_id', x=>x.s.id], ['site_name', x=>x.s.name], ['date', x=>x.d], ['value', x=>x.v], ['unit', x=>unitOf(x.k)], ['censored', x=>x.nd ? '<' : x.gt ? '>' : ''], ['fraction', x=>x.frac], ['source', x=>x.src], ['sample_id', x=>x.sid],
    ['water_source', x=>x.s.ws], ['site_type', x=>x.s.st], ['county', x=>x.s.county], ['huc8', x=>x.s.huc], ['aquifer', x=>x.s.aq], ['well_depth_ft', x=>x.s.depth], ['latitude', x=>x.s.lat], ['longitude', x=>x.s.lng]], r);
}
// a parameter picker for a view
function paramSel(id, ps, val){ return `<select id="${id}" class="selfield an-sel">${ps.map(p=>`<option value="${p.k}" ${p.k === val ? 'selected' : ''}>${esc(p.label)} (${p.n.toLocaleString()})</option>`).join('')}</select>`; }
function pickParam(st, ps){ if(!ps.some(p=>p.k === st.k)) st.k = (ps.find(p=>p.k === C.state.analyte) || ps[0]).k; return st.k; }
const groupSel = (id, val, none) => `<select id="${id}" class="selfield an-sel">${none ? `<option value="">${none}</option>` : ''}${Object.entries(GROUPS).map(([k, g])=>`<option value="${k}" ${k === val ? 'selected' : ''}>${esc(g.t)}</option>`).join('')}</select>`;
function orderGroups(gk, keys, sizeOf){
  const g = GROUPS[gk];
  if(g.order) return keys.sort((a, b)=>g.order.indexOf(a) - g.order.indexOf(b));
  if(g.sortKey) return keys.sort();
  return keys.sort((a, b)=>sizeOf(b) - sizeOf(a) || a.localeCompare(b));
}

// non-detect limit cap: a note and buttons; tied: whether over half the values ended up tied
function capNote(k, tied, recs, rerender){
  const cap = UI.cap[k], u = esc(unitOf(k));
  if(cap != null) return `<div class="an-capnote">Non-detects with limits above <b>${fv(cap)} ${u}</b> are left out of the tests. Leaving non-detects out pushes results upward. <button class="btn small" data-capclear="1">Use every non-detect</button></div>`;
  if(!tied) return '';
  const sug = S.suggestCap(recs.map(r=>({v:r.v, nd:r.nd}))); if(!sug) return '';
  return `<div class="an-capnote">Over half the values are tied below the highest reporting limit, so the test has little to go on. <b>${fv(sug.L)} ${u}</b> is the highest limit that leaves more than half the values ranked: capping there leaves out ${sug.drop.toLocaleString()} non-detect${sug.drop > 1 ? 's' : ''} with higher limits, and ${sug.tied.toLocaleString()} of ${sug.n.toLocaleString()} values stay tied below it. <button class="btn small" data-capset="${sug.L}">Cap at ${fv(sug.L)}</button> <span class="an-muted">(results then lean high)</span></div>`;
}
function bindCap(el, k, rerender){
  el.querySelectorAll('[data-capset]').forEach(b=>b.onclick = ()=>{ UI.cap[k] = +b.dataset.capset; rerender(); });
  el.querySelectorAll('[data-capclear]').forEach(b=>b.onclick = ()=>{ delete UI.cap[k]; rerender(); });
}

/* ================= TRENDS ================= */
let trendLayer = null;
function renderTrends(el){
  const st = UI.trends, recs = cur(), ps = paramsIn(recs), k = pickParam(st, ps);
  if(st.minN == null){ st.minN = 8; st.minSpan = 5; st.alpha = 0.05; st.seasonal = true; st.showAll = false; st.serial = true; st.fdr = true; }
  el.innerHTML = `
    <div class="an-ctl">${paramSel('tr-p', ps, k)}
      <label>at least <input type="number" id="tr-n" class="an-num" value="${st.minN}" min="4"> samples</label>
      <label>over <input type="number" id="tr-span" class="an-num" value="${st.minSpan}" min="1"> years</label>
      <label>α <select id="tr-a" class="selfield an-sel">${[0.01, 0.05, 0.1].map(a=>`<option ${a === st.alpha ? 'selected' : ''}>${a}</option>`).join('')}</select></label>
      <label title="Hamed and Rao (1998): widens the test when successive samples are correlated, which otherwise makes trends look more certain than they are"><input type="checkbox" id="tr-ser" ${st.serial ? 'checked' : ''}> correct for serial correlation</label>
      <label title="Benjamini-Hochberg: with many sites tested, some look significant by chance; judging by q keeps the expected share of false trends at α"><input type="checkbox" id="tr-fdr" ${st.fdr ? 'checked' : ''}> control false discoveries</label>
      <label><input type="checkbox" id="tr-sk" ${st.seasonal ? 'checked' : ''}> seasonal Kendall</label>
      <label><input type="checkbox" id="tr-map" ${trendLayer ? 'checked' : ''}> show on map</label>
    </div>
    <div id="tr-sum" class="an-sum"></div><div id="tr-cap"></div>
    <div id="tr-chart" class="an-chart"></div>
    <div class="an-ctl"><label><input type="checkbox" id="tr-all" ${st.showAll ? 'checked' : ''}> list sites with too few samples</label><span class="an-grow"></span><button class="btn small" id="tr-csv">Table CSV</button></div>
    <div id="tr-table"></div>
    <details class="an-notes"><summary>How the trend test works</summary>
      <p>Each site's samples are reduced to one value per sample date (the median of detected results that day, otherwise the lowest reporting limit). The <b>Mann-Kendall test</b> asks whether later values tend to be higher or lower than earlier ones; p is two-sided, from the normal approximation with the tie correction and a continuity correction. τ is Kendall's tau-b.</p>
      <p><b>Non-detects</b> are re-censored at the site's highest reporting limit: every value below it, detected or not, counts as one tie at the bottom (Helsel 2012). This stops a falling reporting limit from looking like a falling concentration. The "Censored" column says how many values that made. A non-detect whose limit is above every detected value at the site says nothing about the trend and would tie the whole series, so it is left out (shown as −n in red).</p>
      <p><b>Sen's slope</b> is the median of all pairwise slopes, in ${esc(unitOf(k))} per year, with its 95% confidence interval (Gilbert 1987). It isn't given when more than half the values are censored. %/yr divides the slope by the site's median.</p>
      <p>The <b>seasonal Kendall test</b> (Hirsch, Slack and Smith 1982) compares samples only within the same calendar quarter, which removes seasonal swings; it needs two quarters with two or more samples. With no ties and no correction, p is <b>exact</b> (marked e); otherwise it comes from the normal approximation.</p>
      <p><b>Serial correlation</b> (on by default): successive samples from one well are often alike, which makes the ordinary test too confident. The Hamed and Rao (1998) correction ranks the detrended values, finds the significant lag autocorrelations, and widens var(S) accordingly (×n in the p column). It is only ever used to widen: when negative autocorrelation would narrow the test (or, as can happen, make the variance negative), the uncorrected variance is kept. The Sen interval uses the corrected variance. With the correction on, the seasonal test uses one value per year and quarter and adds the covariance between quarters (Hirsch and Slack 1984), so a wet year that lifts every quarter counts once; it needs two quarters sampled in at least three years. Like the serial correction, it is only used to widen the test.</p>
      <p><b>False discoveries</b> (on by default): testing 40 sites at α = 0.05 would flag about 2 by chance alone. Benjamini-Hochberg q-values hold the expected share of false trends among those flagged at α; results are judged on q when this is on, on p when it's off. The <b>regional test</b> (Helsel and Frans 2006) sums the sites' Kendall S on one value per site and year, and adds the covariance between sites, so wells that rise and fall together (one aquifer, one drought) aren't counted as independent confirmations. The p it would give for independent sites is shown alongside. The per-site results and q-values still treat each site on its own.</p>
    </details>`;
  const reget = ()=>{ st.k = $('tr-p').value; st.minN = Math.max(4, +$('tr-n').value || 8); st.minSpan = Math.max(0, +$('tr-span').value || 0); st.alpha = +$('tr-a').value; st.seasonal = $('tr-sk').checked; st.showAll = $('tr-all').checked; st.serial = $('tr-ser').checked; st.fdr = $('tr-fdr').checked; st.sel = null; renderTrends(el); };
  for(const id of ['tr-p', 'tr-n', 'tr-span', 'tr-a', 'tr-sk', 'tr-all', 'tr-ser', 'tr-fdr']) $(id).onchange = reget;
  const res = trendRows(recs.filter(r=>r.k === k), st, UI.cap[k]);
  $('tr-map').onchange = ()=>{ if($('tr-map').checked) trendMap(res, k); else clearTrendMap(); };
  if(trendLayer) trendMap(res, k);
  const T = res.filter(r=>r.mk), up = T.filter(r=>r.dir === 'up').length, dn = T.filter(r=>r.dir === 'down').length;
  // regional Kendall over the sites tested, with the correlation between sites accounted for (Helsel and Frans 2006)
  const RK = T.length >= 2 && T.length <= 400 ? S.regionalKendall(T.map(r=>r.ser), UI.cap[k]) : null; st.rk = RK;
  let reg = '';
  if(T.length > 400){ let s0 = 0, v0 = 0; for(const r of T){ s0 += r.mk.S; v0 += r.mk.varS; } const p0 = S.normP2(v0 > 0 ? (s0 > 0 ? s0 - 1 : s0 < 0 ? s0 + 1 : 0)/Math.sqrt(v0) : 0); reg = ` · regional test assuming independent sites (over 400 sites is too many for the between-site correction here; narrow the area): S = ${s0.toLocaleString()}, p = ${fp(p0)}`; }
  if(RK){ const p = RK.p; reg = ` · regional test, correlation between sites accounted for: ${p < st.alpha ? (RK.S > 0 ? '<b class="up">increasing</b>' : '<b class="down">decreasing</b>') : 'no significant trend'} (S = ${RK.S.toLocaleString()} over ${RK.years} years, p = ${fp(p)}; ${fp(RK.pInd)} if the sites were independent)`; }
  $('tr-sum').innerHTML = `<b>${T.length.toLocaleString()}</b> sites tested: <b class="up">${up} increasing</b>, <b class="down">${dn} decreasing</b>, ${T.length - up - dn} no significant trend (α = ${st.alpha}${st.fdr ? ', judged on Benjamini-Hochberg q' : ''}${st.serial ? ', serial correlation corrected' : ''})` + reg + ` · ${(res.length - T.length).toLocaleString()} sites with fewer than ${st.minN} sample dates over ${st.minSpan} years not tested`;
  { let n = 0, c = 0; for(const r of T){ n += r.mk.n; c += r.mk.nCen; } $('tr-cap').innerHTML = capNote(k, n > 0 && c*2 > n, recs.filter(r=>r.k === k)); bindCap($('tr-cap'), k, ()=>renderTrends(el)); }
  const rows = st.showAll ? res : T, u = unitOf(k);
  const cols = [
    {k:'name', t:'Site', f:r=>esc(r.s.name) + (C.byKey.get(r.s.id) ? ' <a href="#" class="an-open" data-k="' + esc(r.s.id) + '" title="Open the well">↗</a>' : ''), v:r=>r.s.name},
    {k:'n', t:'n', n:true, title:'Sample dates'}, {k:'cen', t:'Censored', n:true, v:r=>r.mk ? r.mk.nCen : r.nd, f:r=>r.mk ? r.mk.nCen + (r.mk.L != null ? ' <span class="an-muted">at ' + fv(r.mk.L) + '</span>' : '') + (r.mk.nDrop ? ' <span class="an-warn" title="Non-detects with a limit above every detected value, left out">−' + r.mk.nDrop + '</span>' : '') : r.nd, title:'Values at or below the highest reporting limit after re-censoring'},
    {k:'yrs', t:'Years', f:r=>Math.floor(r.t0) + '–' + Math.floor(r.t1), v:r=>r.t1 - r.t0},
    {k:'tau', t:'τ', n:true, v:r=>r.mk ? r.mk.tau : null, f:r=>r.mk ? r.mk.tau.toFixed(2) : '–'},
    {k:'p', t:'p', n:true, v:r=>r.mk ? r.mk.p : null, f:r=>r.mk ? fp(r.mk.p) + (r.mk.method === 'exact' ? '<sup class="an-muted" title="Exact p (no ties)">e</sup>' : r.mk.nns !== 1 ? `<sup class="an-muted" title="Variance multiplied by ${r.mk.nns.toFixed(2)} for serial correlation (Hamed-Rao)">×${r.mk.nns.toFixed(1)}</sup>` : '') : '–', title:'Two-sided Mann-Kendall p. e: exact; ×n: variance corrected for serial correlation'},
    {k:'q', t:'q', n:true, v:r=>r.mk ? r.q : null, f:r=>r.mk ? fp(r.q) : '–', title:'Benjamini-Hochberg q-value over the sites tested'},
    {k:'slope', t:'Sen slope/yr', n:true, v:r=>r.mk ? r.mk.slope : null, f:r=>r.mk && r.mk.slope != null ? fv(r.mk.slope) : '–', title:u + ' per year'},
    {k:'ci', t:'95% CI', f:r=>r.mk && r.mk.lo != null ? fv(r.mk.lo) + ' to ' + fv(r.mk.hi) : '–', v:r=>r.mk ? r.mk.lo : null},
    {k:'pct', t:'%/yr', n:true, f:r=>r.pct != null ? (r.pct > 0 ? '+' : '') + fv(r.pct) : '–'},
    ...(st.seasonal ? [{k:'skp', t:st.serial ? 'Seasonal p*' : 'Seasonal p', title:st.serial ? 'Seasonal Kendall on one value per year and quarter, corrected for correlation between seasons (Hirsch-Slack)' : 'Seasonal Kendall, uncorrected', n:true, v:r=>r.sk ? r.sk.p : null, f:r=>r.sk ? fp(r.sk.p) : '–'}] : []),
    {k:'res', t:'Result', f:r=>r.mk ? `<span class="${r.dir === 'up' ? 'up' : r.dir === 'down' ? 'down' : 'an-muted'}">${r.dir === 'up' ? '▲ increasing' : r.dir === 'down' ? '▼ decreasing' : 'no trend'}</span>` : (r.short ? '<span class="an-muted" title="Too few values left once non-detects with limits above every detection are out">too few (−' + r.short + ' ND)</span>' : '<span class="an-muted">too few</span>'), v:r=>r.mk ? (r.dir === 'up' ? 0 : r.dir === 'down' ? 1 : 2) : 3}
  ];
  const draw = ()=>table($('tr-table'), 'trends', cols, rows, {sort:{k:st.fdr ? 'q' : 'p', d:1}, sel:r=>st.sel === r.s.id, click:r=>{ st.sel = r.s.id; trendChart(res.find(x=>x.s.id === st.sel), k, st); draw(); }});
  draw();
  $('tr-table').addEventListener('click', e=>{ const a = e.target.closest('.an-open'); if(!a) return; e.preventDefault(); e.stopPropagation(); const w = C.byKey.get(a.dataset.k); if(w) C.openWell(w); });
  const first = res.find(r=>r.s.id === st.sel) || T.slice().sort((a, b)=>a.mk.p - b.mk.p)[0] || res[0];
  if(first){ st.sel = first.s.id; trendChart(first, k, st); draw(); }
  $('tr-csv').onclick = ()=>csvOf('trends_' + k + '_' + fileStem() + '.csv', [['site_id', r=>r.s.id], ['site_name', r=>r.s.name], ['latitude', r=>r.s.lat], ['longitude', r=>r.s.lng], ['county', r=>r.s.county], ['aquifer', r=>r.s.aq], ['well_depth_ft', r=>r.s.depth],
    ['sample_dates', r=>r.n], ['first_year', r=>Math.floor(r.t0)], ['last_year', r=>Math.floor(r.t1)], ['censored_after_recensoring', r=>r.mk ? r.mk.nCen : ''], ['non_detects_left_out', r=>r.mk ? r.mk.nDrop : ''], ['recensor_limit', r=>r.mk ? r.mk.L : ''], ['mann_kendall_S', r=>r.mk ? r.mk.S : ''], ['var_S', r=>r.mk ? r.mk.varS : ''], ['kendall_tau_b', r=>r.mk ? r.mk.tau : ''], ['p_value', r=>r.mk ? r.mk.p : ''], ['p_method', r=>r.mk ? r.mk.method : ''], ['variance_inflation_hamed_rao', r=>r.mk ? r.mk.nns : ''], ['q_value_bh', r=>r.mk ? r.q : ''], ['decision_on', ()=>st.fdr ? 'q' : 'p'],
    ['sen_slope_per_year', r=>r.mk ? r.mk.slope : ''], ['sen_ci95_low', r=>r.mk ? r.mk.lo : ''], ['sen_ci95_high', r=>r.mk ? r.mk.hi : ''], ['unit', ()=>u], ['percent_per_year', r=>r.pct], ['seasonal_kendall_p', r=>r.sk ? r.sk.p : ''], ['seasonal_method', r=>r.sk ? (r.sk.corrected ? 'Hirsch-Slack corrected, one value per year and quarter' : 'uncorrected') : ''], ['seasonal_sen_slope', r=>r.sk ? r.sk.slope : ''], ['regional_S', ()=>st.rk ? st.rk.S : ''], ['regional_var_correlated', ()=>st.rk ? st.rk.varS : ''], ['regional_p_correlated', ()=>st.rk ? st.rk.p : ''], ['regional_p_if_independent', ()=>st.rk ? st.rk.pInd : ''], ['nd_limit_cap', ()=>UI.cap[k] != null ? UI.cap[k] : ''], ['result', r=>r.mk ? (r.dir === 'up' ? 'increasing' : r.dir === 'down' ? 'decreasing' : 'no significant trend') : 'not tested'], ['alpha', ()=>st.alpha]], st.showAll ? res : T);
}
function trendRows(recs, st, cap){
  const out = [];
  for(const [s, rs] of groupBy(recs, r=>r.s)){
    const ser = series(rs), t0 = ser[0].t, t1 = ser[ser.length - 1].t;
    const row = {s, ser, n:ser.length, nd:ser.filter(x=>x.nd).length, t0, t1, mk:null, sk:null, dir:'none', pct:null};
    if(ser.length >= st.minN && t1 - t0 >= st.minSpan){
      row.mk = S.mannKendall(ser, st.alpha, cap, {serial:st.serial, exact:true});
      if(row.mk.n < st.minN){ row.short = row.mk.nDrop; row.mk = null; out.push(row); continue; }   // too few left once uninformative non-detects are out
      if(st.seasonal) row.sk = st.serial ? S.seasonalKendallHS(ser, cap) : S.seasonalKendall(ser, null, cap);
      const med = S.median(ser.map(x=>x.v)); if(row.mk.slope != null && med > 0) row.pct = 100*row.mk.slope/med;
    }
    out.push(row);
  }
  // false discovery rate over the sites tested, then the decision
  const T = out.filter(r=>r.mk), q = S.bh(T.map(r=>r.mk.p));
  T.forEach((r, i)=>{ r.q = q[i]; const x = st.fdr ? r.q : r.mk.p; r.dir = x < st.alpha ? (r.mk.S > 0 ? 'up' : 'down') : 'none'; });
  return out;
}
function trendChart(r, k, st){
  const el = $('tr-chart'); if(!r){ el.innerHTML = ''; return; }
  const P = canvasIn(el, 260), ser = r.ser, std = stdOf(k), vs = ser.map(x=>x.v).filter(v=>v > 0);
  const log = vs.length && Math.max(...vs)/Math.min(...vs) > 50;
  let lo = Math.min(...ser.map(x=>x.v)), hi = Math.max(...ser.map(x=>x.v)); if(std && std.v < hi*3) hi = Math.max(hi, std.v);
  if(log){ lo = Math.min(...vs); }
  const A = axes(P, {xr:pad(r.t0, r.t1), yr:pad(log ? lo : Math.min(0, lo), hi, log), ylog:log, xfmt:v=>String(Math.round(v)), ylab:pname(k) + ' (' + unitOf(k) + ')'});
  const ctx = P.ctx, acc = css('--accent');
  if(std) hline(ctx, A, std.v, css('--c-over') || '#c0392b', std.label + ' ' + fv(std.v));
  if(r.mk && r.mk.L != null) hline(ctx, A, r.mk.L, css('--muted'), 'highest reporting limit ' + fv(r.mk.L), [2, 3]);
  if(r.mk && r.mk.slope != null){
    const y = t => r.mk.icpt + r.mk.slope*t, col = TREND_COL[r.dir];
    ctx.save(); ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.beginPath();
    const steps = 40; for(let i=0; i<=steps; i++){ const t = r.t0 + (r.t1 - r.t0)*i/steps, v = y(t); if(log && v <= 0) continue; const px = A.X(t), py = A.Y(v); if(i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py); }
    ctx.stroke(); ctx.restore();
  }
  for(const x of ser){ if(log && x.v <= 0) continue; const px = A.X(x.t), py = A.Y(x.v); dot(ctx, px, py, 3.4, x.nd ? css('--muted') : acc, x.nd); P.cv.__hits.push({x:px, y:py, html:`${esc(x.d)}<br><b>${x.nd ? '&lt; ' : ''}${fv(x.v)}</b> ${esc(unitOf(k))}${x.nd ? ' (not detected)' : ''}`}); }
  A.done();
  const cap = document.createElement('p'); cap.className = 'hint';
  cap.innerHTML = `<b>${esc(r.s.name)}</b> · ${r.n} sample dates · ` + (r.mk ? `Mann-Kendall p = ${fp(r.mk.p)}${r.mk.method === 'exact' ? ' (exact)' : r.mk.nns !== 1 ? ' (variance ×' + r.mk.nns.toFixed(2) + ' for serial correlation)' : ''}, q = ${fp(r.q)}, τ = ${r.mk.tau.toFixed(2)}` + (r.mk.slope != null ? `, Sen slope ${fv(r.mk.slope)} ${esc(unitOf(k))}/yr` : ', slope not estimated (over half censored)') + (r.sk ? ` · seasonal p = ${fp(r.sk.p)}` : '') + (r.mk.nDrop ? ` · ${r.mk.nDrop} non-detect${r.mk.nDrop > 1 ? 's' : ''} with a limit above every detection left out` : '') : 'not tested (too few samples)') + ' · open triangles are non-detects at their limit' + (log ? ' · log scale' : '');
  el.appendChild(cap);
}
function trendMap(res, k){
  clearTrendMap();
  if(!C.map.getPane('anPane')){ C.map.createPane('anPane'); C.map.getPane('anPane').style.zIndex = 645; }
  const rend = L.canvas({pane:'anPane'}); trendLayer = L.layerGroup().addTo(C.map);
  for(const r of res){
    if(!isFinite(r.s.lat) || !isFinite(r.s.lng)) continue;
    const col = r.mk ? TREND_COL[r.dir] : '#bbb';
    L.circleMarker([r.s.lat, r.s.lng], {renderer:rend, pane:'anPane', radius:r.mk ? (r.dir === 'none' ? 4.5 : 6.5) : 3, color:'#fff', weight:1, fillColor:col, fillOpacity:r.mk ? .95 : .6})
      .bindTooltip(`<b>${esc(r.s.name)}</b><br>${esc(pname(k))}: ` + (r.mk ? (r.dir === 'up' ? 'increasing' : r.dir === 'down' ? 'decreasing' : 'no significant trend') + `, p = ${fp(r.mk.p)}` + (r.mk.slope != null ? `<br>Sen slope ${fv(r.mk.slope)} ${esc(unitOf(k))}/yr` : '') : 'not tested (' + r.n + ' sample dates)'))
      .on('click', ()=>{ UI.trends.sel = r.s.id; C.showTab('analysis'); view = 'trends'; render(); })
      .addTo(trendLayer);
  }
}
function clearTrendMap(){ if(trendLayer){ C.map.removeLayer(trendLayer); trendLayer = null; } }

/* ================= NON-DETECTS AND STANDARDS ================= */
function ndStats(rs, k){
  const std = stdOf(k), sites = groupBy(rs, r=>r.s), km = S.kaplanMeier(rs.map(r=>({v:r.v, nd:r.nd})));
  const nd = rs.filter(r=>r.nd), lims = nd.map(r=>r.v);
  const mean = f => rs.length ? rs.reduce((a, r)=>a + (r.nd ? f*r.v : r.v), 0)/rs.length : null;
  let over = 0, und = 0, sOverMax = 0, sOverLast = 0;
  if(std){
    for(const r of rs){ if(r.nd){ if(r.v > std.v) und++; } else if(r.v > std.v) over++; }
    for(const [, ss] of sites){ if(ss.some(r=>!r.nd && r.v > std.v)) sOverMax++; const ser = series(ss), l = ser[ser.length - 1]; if(!l.nd && l.v > std.v) sOverLast++; }
  }
  return {n:rs.length, sites:sites.size, nd:nd.length, limLo:lims.length ? Math.min(...lims) : null, limHi:lims.length ? Math.max(...lims) : null, km, m0:mean(0), mh:mean(0.5), m1:mean(1), std, over, und, sOverMax, sOverLast};
}
function renderNd(el){
  const st = UI.nd, recs = cur(), ps = paramsIn(recs), k = pickParam(st, ps);
  if(st.g == null) st.g = '';
  el.innerHTML = `
    <div class="an-ctl"><label>Group by ${groupSel('nd-g', st.g, 'No grouping (every parameter)')}</label> <label id="nd-pl" ${st.g ? '' : 'hidden'}>for ${paramSel('nd-p', ps, k)}</label><span class="an-grow"></span><button class="btn small" id="nd-csv">Table CSV</button></div>
    <div id="nd-table"></div>
    <div class="an-ctl">Distribution of ${st.g ? '' : paramSel('nd-p2', ps, k)} ${st.g ? esc(pname(k)) + ' by group' : ''}</div>
    <div id="nd-chart" class="an-chart"></div>
    <details class="an-notes"><summary>About these numbers</summary>
      <p><b>Kaplan-Meier</b> estimates the distribution without inventing values for non-detects: a result reported as "&lt; limit" only says the value is somewhere below the limit (Helsel 2012). The median and 90th percentile come from it. "&lt;" in front of a percentile means it falls below the lowest detected value, where the data can't say more. The KM mean is shown as a range when some probability sits below the lowest detection: the low end puts it at zero, the high end at the lowest detected value.</p>
      <p>The three substitution means put every non-detect at 0, half its limit, or its limit; how far apart they are shows how much non-detects matter for that parameter. The rest of the explorer counts non-detects as 0.</p>
      <p><b>Over standard</b> counts detected results above the standard (${esc(C.STD_LABEL[C.state.std])}; switch standards in the Filters tab). "Undetermined" are non-detects whose limit is above the standard, so they can't be judged. Sites over: sites with any detected result over the standard, and sites whose latest sample is over. All samples count equally, so heavily sampled sites weigh more.</p>
    </details>`;
  const re = ()=>{ st.g = $('nd-g').value; st.k = ($('nd-p2') || $('nd-p')).value; renderNd(el); };
  $('nd-g').onchange = re; if($('nd-p')) $('nd-p').onchange = ()=>{ st.k = $('nd-p').value; renderNd(el); }; if($('nd-p2')) $('nd-p2').onchange = ()=>{ st.k = $('nd-p2').value; renderNd(el); };
  let rows;
  if(!st.g) rows = ps.map(p=>Object.assign({label:p.label, key:p.k}, ndStats(recs.filter(r=>r.k === p.k), p.k)));
  else { const G = GROUPS[st.g], m = groupBy(recs.filter(r=>r.k === k), r=>G.f(r, r.s)); rows = orderGroups(st.g, [...m.keys()], x=>m.get(x).length).map(g=>Object.assign({label:g, key:k}, ndStats(m.get(g), k))); }
  const cols = [
    {k:'label', t:st.g ? GROUPS[st.g].t : 'Parameter', v:st.g && GROUPS[st.g].order ? (r=>GROUPS[st.g].order.indexOf(r.label)) : null}, {k:'n', t:'Samples', n:true, f:r=>r.n.toLocaleString()}, {k:'sites', t:'Sites', n:true, f:r=>r.sites.toLocaleString()},
    {k:'ndp', t:'% ND', n:true, v:r=>r.nd/r.n, f:r=>fpct(r.nd, r.n), title:'Share of samples below the reporting limit'},
    {k:'lims', t:'Limits', v:r=>r.limHi, f:r=>r.nd ? fv(r.limLo) + (r.limHi !== r.limLo ? '–' + fv(r.limHi) : '') : '–', title:'Range of reporting limits on the non-detects'},
    {k:'kmmed', t:'KM median', n:true, v:r=>r.km.allCensored ? -1 : r.km.q(.5).v, f:r=>kmq(r.km, .5)}, {k:'km90', t:'KM 90th', n:true, v:r=>r.km.allCensored ? -1 : r.km.q(.9).v, f:r=>kmq(r.km, .9)},
    {k:'kmmean', t:'KM mean', n:true, v:r=>r.km.mean ? r.km.mean[0] : null, f:r=>kmMean(r.km)},
    {k:'m0', t:'Mean ND=0', n:true, f:r=>fv(r.m0)}, {k:'mh', t:'ND=DL/2', n:true, f:r=>fv(r.mh)}, {k:'m1', t:'ND=DL', n:true, f:r=>fv(r.m1)},
    {k:'unit', t:'Unit', f:r=>esc(unitOf(r.key)), v:r=>unitOf(r.key)},
    {k:'std', t:'Standard', n:true, v:r=>r.std ? r.std.v : null, f:r=>r.std ? fv(r.std.v) : '–'},
    {k:'over', t:'Over', n:true, v:r=>r.std ? r.over/r.n : null, f:r=>r.std ? r.over.toLocaleString() + ' <span class="an-muted">' + fpct(r.over, r.n) + '</span>' : '–', title:'Detected samples over the standard'},
    {k:'und', t:'Undeter­mined', n:true, v:r=>r.std ? r.und : null, f:r=>r.std ? r.und.toLocaleString() : '–', title:'Non-detects whose limit is above the standard'},
    {k:'smax', t:'Sites ever over', n:true, v:r=>r.std ? r.sOverMax : null, f:r=>r.std ? r.sOverMax + ' <span class="an-muted">' + fpct(r.sOverMax, r.sites) + '</span>' : '–'},
    {k:'slast', t:'Latest over', n:true, v:r=>r.std ? r.sOverLast : null, f:r=>r.std ? r.sOverLast + ' <span class="an-muted">' + fpct(r.sOverLast, r.sites) + '</span>' : '–'}
  ];
  table($('nd-table'), 'nd' + (st.g ? 'g' : ''), cols, rows, {sort:st.g && GROUPS[st.g].order ? {k:'label', d:1} : {k:'n', d:-1}, click:r=>{ if(!st.g){ st.k = r.key; renderNd(el); } }});
  $('nd-csv').onclick = ()=>csvOf('nondetects_standards_' + (st.g ? k + '_by_' + st.g + '_' : '') + fileStem() + '.csv', [[st.g ? GROUPS[st.g].t : 'parameter', r=>r.label], ['parameter', r=>pname(r.key)], ['unit', r=>unitOf(r.key)], ['samples', r=>r.n], ['sites', r=>r.sites], ['non_detects', r=>r.nd], ['limit_low', r=>r.limLo], ['limit_high', r=>r.limHi],
    ['km_median', r=>kmq(r.km, .5)], ['km_p90', r=>kmq(r.km, .9)], ['km_mean_low', r=>r.km.mean ? r.km.mean[0] : ''], ['km_mean_high', r=>r.km.mean ? r.km.mean[1] : ''], ['mean_nd_0', r=>r.m0], ['mean_nd_half_limit', r=>r.mh], ['mean_nd_limit', r=>r.m1],
    ['standard', r=>r.std ? r.std.v : ''], ['standard_type', r=>r.std ? r.std.label : ''], ['samples_over', r=>r.std ? r.over : ''], ['undetermined', r=>r.std ? r.und : ''], ['sites_ever_over', r=>r.std ? r.sOverMax : ''], ['sites_latest_over', r=>r.std ? r.sOverLast : '']], rows);
  // distribution chart: KM cumulative curves on a log scale
  const curves = (st.g ? rows.slice(0, 8) : rows.filter(r=>r.key === k)).filter(r=>!r.km.allCensored && r.km.cdf.length);
  const el2 = $('nd-chart'); if(!curves.length){ el2.innerHTML = '<p class="hint">Nothing detected to draw.</p>'; return; }
  const P = canvasIn(el2, 250), std = stdOf(k);
  let lo = Infinity, hi = -Infinity; for(const r of curves){ for(const p of r.km.cdf) if(p.x > 0){ lo = Math.min(lo, p.x); hi = Math.max(hi, p.x); } if(r.limLo) lo = Math.min(lo, r.limLo); }
  if(std){ lo = Math.min(lo, std.v); hi = Math.max(hi, std.v); }
  if(!isFinite(lo) || lo <= 0){ el2.innerHTML = '<p class="hint">Nothing above zero to draw on a log scale.</p>'; return; }
  const A = axes(P, {xr:pad(lo, hi, true), yr:[0, 100], xlog:true, ylab:'% of samples at or below', xlab:pname(k) + ' (' + unitOf(k) + ', log scale)'}), ctx = P.ctx;
  if(std){ const x = A.X(std.v); ctx.save(); ctx.setLineDash([6, 4]); ctx.strokeStyle = css('--c-over') || '#c0392b'; ctx.lineWidth = 1.4; ctx.beginPath(); ctx.moveTo(x, A.m.t); ctx.lineTo(x, A.m.t + A.ph); ctx.stroke(); ctx.restore(); }
  curves.forEach((r, i)=>{
    const col = st.g ? PAL[i % PAL.length] : css('--accent'), pts = r.km.cdf.filter(p=>p.x > 0);
    ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.beginPath();
    let y0 = r.km.R*100; ctx.moveTo(A.X(pts[0].x), A.Y(y0));
    for(const p of pts){ ctx.lineTo(A.X(p.x), A.Y(y0)); ctx.lineTo(A.X(p.x), A.Y(p.F*100)); y0 = p.F*100; P.cv.__hits.push({x:A.X(p.x), y:A.Y(p.F*100), html:`${esc(r.label)}<br>${Math.round(p.F*1000)/10}% at or below ${fv(p.x)} ${esc(unitOf(k))}`}); }
    ctx.stroke();
    if(r.km.R > 0.005){ ctx.save(); ctx.globalAlpha = .12; ctx.fillStyle = col; ctx.fillRect(A.m.l, A.Y(r.km.R*100), A.X(pts[0].x) - A.m.l, A.Y(0) - A.Y(r.km.R*100)); ctx.restore(); }
  });
  A.done();
  if(st.g){ const lg = document.createElement('div'); lg.className = 'an-legend'; lg.innerHTML = curves.map((r, i)=>`<span><i style="background:${PAL[i % PAL.length]}"></i>${esc(r.label)}</span>`).join('') + (rows.length > 8 ? '<span class="an-muted">first 8 groups</span>' : ''); el2.appendChild(lg); }
  const cap = document.createElement('p'); cap.className = 'hint'; cap.textContent = 'Kaplan-Meier cumulative distribution. Shading on the left: the share of samples known only to be below the lowest detected value.' + (std ? ' Dashed line: ' + std.label + ' ' + fv(std.v) + '.' : ''); el2.appendChild(cap);
}

/* ================= GEOCHEMISTRY ================= */
function analyses(recs){
  const by = new Map();
  for(const r of recs){
    if(!IONS.includes(r.k) && r.k !== 'tds' && r.k !== 'nitrate' && r.k !== 'fluoride') continue;
    if(r.gt || !/^mg\/l$/i.test(unitOf(r.k))) continue;
    const key = r.s.id + '|' + r.d; let a = by.get(key); if(!a){ a = {s:r.s, d:r.d, t:r.t, v:{}}; by.set(key, a); }
    (a.v[r.k] || (a.v[r.k] = [])).push(r.nd ? 0 : r.v);   // non-detects count as 0, as elsewhere in the explorer
  }
  const out = [];
  for(const a of by.values()){
    const g = k => a.v[k] ? S.median(a.v[k]) : null;
    if(!ION_REQ.every(k=>a.v[k])) continue;
    const mg = {}; for(const k of IONS) mg[k] = g(k);
    const m = {ca:mg.calcium/EQ.calcium, mg:mg.magnesium/EQ.magnesium, na:mg.sodium/EQ.sodium, k:(mg.potassium || 0)/EQ.potassium, hco3:mg.bicarbonate/EQ.bicarbonate, co3:(mg.carbonate || 0)/EQ.carbonate, cl:mg.chloride/EQ.chloride, so4:mg.sulfate/EQ.sulfate};
    const cat = m.ca + m.mg + m.na + m.k, an = m.hco3 + m.co3 + m.cl + m.so4; if(!(cat > 0 && an > 0)) continue;
    const pip = {ca:100*m.ca/cat, mg:100*m.mg/cat, nak:100*(m.na + m.k)/cat, alk:100*(m.hco3 + m.co3)/an, cl:100*m.cl/an, so4:100*m.so4/an};
    const dc = pip.ca > 50 ? 'Ca' : pip.mg > 50 ? 'Mg' : pip.nak > 50 ? 'Na' : 'Mixed', da = pip.alk > 50 ? 'HCO₃' : pip.so4 > 50 ? 'SO₄' : pip.cl > 50 ? 'Cl' : 'Mixed';
    const no3 = g('nitrate'), f = g('fluoride'), tdsM = g('tds');
    const tdsC = mg.calcium + mg.magnesium + mg.sodium + (mg.potassium || 0) + mg.chloride + mg.sulfate + (mg.carbonate || 0) + 0.4917*mg.bicarbonate + (no3 != null ? no3*4.427 : 0) + (f || 0);
    out.push({s:a.s, d:a.d, t:a.t, mg, m, cat, an, cbe:100*(cat - an)/(cat + an), pip, fac:dc === 'Mixed' && da === 'Mixed' ? 'Mixed' : dc + '–' + da, tdsM, tdsC,
      r:{naCl:m.cl ? m.na/m.cl : null, caMg:m.mg ? m.ca/m.mg : null, caSo4:m.so4 ? m.ca/m.so4 : null, cm:(m.hco3 + m.so4) ? (m.ca + m.mg)/(m.hco3 + m.so4) : null, naNaCl:(m.na + m.cl) ? m.na/(m.na + m.cl) : null}});
  }
  return out;
}
const BIV = {
  nacl:{t:'Na vs Cl (meq/L)', x:a=>a.m.cl, y:a=>a.m.na, xl:'Cl (meq/L)', yl:'Na (meq/L)', one:true, log:true, note:'Points on the 1:1 line fit halite dissolution or seawater-like salinity; above it, extra sodium (silicate weathering or cation exchange).'},
  camg:{t:'Ca + Mg vs HCO₃ + SO₄ (meq/L)', x:a=>a.m.hco3 + a.m.so4, y:a=>a.m.ca + a.m.mg, xl:'HCO₃ + SO₄ (meq/L)', yl:'Ca + Mg (meq/L)', one:true, log:true, note:'On the 1:1 line: carbonate and gypsum dissolution balance. Below it: Ca and Mg lost to cation exchange.'},
  caso4:{t:'Ca vs SO₄ (meq/L)', x:a=>a.m.so4, y:a=>a.m.ca, xl:'SO₄ (meq/L)', yl:'Ca (meq/L)', one:true, log:true, note:'Gypsum or anhydrite dissolution plots along the 1:1 line.'},
  exch:{t:'Ion exchange: (Na + K − Cl) vs (Ca + Mg − HCO₃ − SO₄)', x:a=>a.m.ca + a.m.mg - a.m.hco3 - a.m.so4, y:a=>a.m.na + a.m.k - a.m.cl, xl:'Ca + Mg − HCO₃ − SO₄ (meq/L)', yl:'Na + K − Cl (meq/L)', minus1:true, note:'A slope near −1 means Ca and Mg are being exchanged for Na on clays.'},
  tds:{t:'Measured vs calculated TDS (mg/L)', x:a=>a.tdsC, y:a=>a.tdsM, xl:'Calculated TDS (mg/L)', yl:'Measured TDS (mg/L)', one:true, log:true, note:'Calculated = sum of the ions with bicarbonate × 0.4917, plus nitrate and fluoride when measured. Big gaps point to a missing ion or a lab problem.'},
  cbe:{t:'Charge balance vs TDS', x:a=>a.tdsM != null ? a.tdsM : a.tdsC, y:a=>a.cbe, xl:'TDS (mg/L, measured or calculated)', yl:'Charge balance error (%)', xlogOnly:true, note:'Dilute waters have larger charge-balance errors for the same lab precision.'}
};
function renderGeo(el){
  const st = UI.geo, recs = cur();
  if(st.cbe == null){ st.cbe = 10; st.latest = true; st.color = 'fac'; st.biv = 'nacl'; st.sel = []; }
  const have = new Set(recs.map(r=>r.k)), miss = ION_REQ.filter(k=>!have.has(k));
  if(miss.length){
    el.innerHTML = `<p class="hint">Geochemistry needs calcium, magnesium, sodium, bicarbonate, chloride and sulfate measured on the same date. Missing from the loaded data: <b>${miss.map(pname).join(', ')}</b>.</p><button class="btn primary" id="geo-add">Add the major ions and TDS, and load again</button>`;
    $('geo-add').onclick = ()=>load([...IONS, 'tds']); return;
  }
  const all = analyses(recs);
  const sitesAll = new Set(all.map(a=>a.s.id));
  let A = all.filter(a=>st.cbe === 0 || Math.abs(a.cbe) <= st.cbe);
  if(st.latest){ const m = new Map(); for(const a of A){ const x = m.get(a.s.id); if(!x || a.t > x.t) m.set(a.s.id, a); } A = [...m.values()]; }
  const colorKey = a => st.color === 'fac' ? a.fac : GROUPS[st.color].f({t:a.t, src:''}, a.s);
  const keys = orderGroups(st.color === 'fac' ? 'st' : st.color, [...new Set(A.map(colorKey))], x=>A.filter(a=>colorKey(a) === x).length);
  if(st.color === 'fac') keys.sort((a, b)=>C.FACIES_ORDER.indexOf(a) - C.FACIES_ORDER.indexOf(b));
  const colOf = k => st.color === 'fac' ? C.facColor(k) : PAL[keys.indexOf(k) % PAL.length];
  el.innerHTML = `
    <div class="an-ctl">
      <label><select id="geo-l" class="selfield an-sel"><option value="1" ${st.latest ? 'selected' : ''}>Latest analysis per site</option><option value="0" ${st.latest ? '' : 'selected'}>Every analysis</option></select></label>
      <label>charge balance within <select id="geo-c" class="selfield an-sel">${[5, 10, 15, 0].map(v=>`<option value="${v}" ${v === st.cbe ? 'selected' : ''}>${v ? '±' + v + '%' : 'any'}</option>`).join('')}</select></label>
      <label>colour by <select id="geo-col" class="selfield an-sel"><option value="fac" ${st.color === 'fac' ? 'selected' : ''}>Water type</option>${Object.entries(GROUPS).filter(([k])=>!['src', 'decade'].includes(k)).map(([k, g])=>`<option value="${k}" ${k === st.color ? 'selected' : ''}>${esc(g.t)}</option>`).join('')}</select></label>
      <span class="an-grow"></span><button class="btn small" id="geo-csv">Analyses CSV</button>
    </div>
    <div class="an-sum">${A.length.toLocaleString()} analyses at ${new Set(A.map(a=>a.s.id)).size.toLocaleString()} sites · ${all.length.toLocaleString()} complete analyses at ${sitesAll.size.toLocaleString()} sites before the filters · ${all.filter(a=>Math.abs(a.cbe) <= 10).length.toLocaleString()} (${fpct(all.filter(a=>Math.abs(a.cbe) <= 10).length, all.length)}) within ±10%</div>
    <div class="an-two"><div><h5>Piper diagram</h5><div id="geo-piper" class="an-chart"></div></div><div><h5>Water types</h5><div id="geo-types"></div></div></div>
    <div class="an-legend" id="geo-leg"></div>
    <h5>Stiff diagrams <span class="an-muted">${st.sel.length ? 'of the analyses picked in the table (click rows; click again to drop)' : 'of the median analysis in each colour group; click table rows to compare single analyses'}</span></h5>
    <div id="geo-stiff" class="an-stiffs"></div>
    <div class="an-ctl"><h5 style="margin:0">Ion plots</h5> <select id="geo-b" class="selfield an-sel">${Object.entries(BIV).map(([k, b])=>`<option value="${k}" ${k === st.biv ? 'selected' : ''}>${esc(b.t)}</option>`).join('')}</select></div>
    <div id="geo-biv" class="an-chart"></div>
    <div id="geo-table"></div>
    <details class="an-notes"><summary>How analyses are put together</summary>
      <p>An analysis is one site on one date with calcium, magnesium, sodium, bicarbonate, chloride and sulfate all measured. Potassium and carbonate count as 0 when missing, and non-detects count as 0, as in the rest of the explorer. Repeat results on the same day are combined by their median. meq/L uses equivalent weights Ca 20.04, Mg 12.15, Na 22.99, K 39.10, HCO₃ 61.02, CO₃ 30.00, Cl 35.45, SO₄ 48.03.</p>
      <p>Charge balance error = (cations − anions) / (cations + anions) × 100. Water type: the cation and anion over 50% of their sums, otherwise "Mixed".</p>
    </details>`;
  const re = ()=>{ st.latest = $('geo-l').value === '1'; st.cbe = +$('geo-c').value; st.color = $('geo-col').value; st.biv = $('geo-b').value; renderGeo(el); };
  for(const id of ['geo-l', 'geo-c', 'geo-col']) $(id).onchange = re;
  $('geo-b').onchange = ()=>{ st.biv = $('geo-b').value; drawBiv(A, st, colorKey, colOf); };
  // Piper
  const pe = $('geo-piper'), W = pe.clientWidth || 380, H = Math.round(Math.min(W*0.92, 420));
  const P = canvasIn(pe, H), G = C.piperFrame(P.ctx, P.W, P.H);
  const r = A.length > 3000 ? 2 : A.length > 800 ? 2.6 : 3.4;
  P.ctx.globalAlpha = A.length > 3000 ? .55 : .85; P.ctx.lineWidth = .6; P.ctx.strokeStyle = C.getTheme() === 'dark' ? 'rgba(0,0,0,.5)' : 'rgba(255,255,255,.8)';
  for(const a of A){ const q = C.piperPts(G, a.pip); P.ctx.fillStyle = colOf(colorKey(a)); for(const p of [q.c, q.a, q.d]){ P.ctx.beginPath(); P.ctx.arc(p[0], p[1], r, 0, 6.2832); P.ctx.fill(); P.ctx.stroke(); } P.cv.__hits.push({x:q.d[0], y:q.d[1], html:`<b>${esc(a.s.name)}</b> ${esc(a.d)}<br>${esc(a.fac)} · CBE ${a.cbe.toFixed(1)}%`}); }
  P.ctx.globalAlpha = 1;
  // types table
  const fc = groupBy(A, a=>a.fac), tot = A.length;
  $('geo-types').innerHTML = `<table class="an-table"><tbody>${C.FACIES_ORDER.filter(f=>fc.has(f)).map(f=>`<tr><td><span class="an-sw" style="background:${C.facColor(f)}"></span>${esc(f)}</td><td class="n">${fc.get(f).length.toLocaleString()}</td><td class="n an-muted">${fpct(fc.get(f).length, tot)}</td></tr>`).join('')}</tbody></table>`;
  $('geo-leg').innerHTML = st.color === 'fac' ? '' : keys.slice(0, 16).map(k=>`<span><i style="background:${colOf(k)}"></i>${esc(k)}</span>`).join('') + (keys.length > 16 ? `<span class="an-muted">+${keys.length - 16} more</span>` : '');
  // Stiff
  const items = st.sel.length ? st.sel.map(id=>A.find(a=>a.s.id + '|' + a.d === id)).filter(Boolean).map(a=>({t:a.s.name, sub:a.d + ' · ' + a.fac, m:a.m, col:C.facColor(a.fac)}))
    : keys.slice(0, 12).map(k=>{ const g = A.filter(a=>colorKey(a) === k), med = x=>S.median(g.map(x)); const m = {ca:med(a=>a.m.ca), mg:med(a=>a.m.mg), na:med(a=>a.m.na), k:med(a=>a.m.k), hco3:med(a=>a.m.hco3), co3:med(a=>a.m.co3), cl:med(a=>a.m.cl), so4:med(a=>a.m.so4)}; return {t:k, sub:'median of ' + g.length.toLocaleString(), m, col:colOf(k)}; });
  drawStiffs($('geo-stiff'), items);
  drawBiv(A, st, colorKey, colOf);
  const cols = [
    {k:'name', t:'Site', v:a=>a.s.name, f:a=>esc(a.s.name)}, {k:'d', t:'Date', v:a=>a.d, f:a=>esc(a.d)}, {k:'fac', t:'Type', v:a=>a.fac, f:a=>`<span class="an-sw" style="background:${C.facColor(a.fac)}"></span>${esc(a.fac)}`},
    {k:'cbe', t:'CBE %', n:true, v:a=>a.cbe, f:a=>`<span class="${Math.abs(a.cbe) > 10 ? 'an-warn' : ''}">${a.cbe.toFixed(1)}</span>`},
    ...['ca', 'mg', 'na', 'k', 'hco3', 'cl', 'so4'].map(i=>({k:i, t:{ca:'Ca', mg:'Mg', na:'Na', k:'K', hco3:'HCO₃', cl:'Cl', so4:'SO₄'}[i], n:true, v:a=>a.m[i], f:a=>fv(a.m[i]), title:'meq/L'})),
    {k:'tdsm', t:'TDS meas.', n:true, v:a=>a.tdsM, f:a=>fv(a.tdsM)}, {k:'tdsc', t:'TDS calc.', n:true, v:a=>a.tdsC, f:a=>fv(a.tdsC)},
    {k:'nacl', t:'Na/Cl', n:true, v:a=>a.r.naCl, f:a=>fv(a.r.naCl)}, {k:'camg', t:'Ca/Mg', n:true, v:a=>a.r.caMg, f:a=>fv(a.r.caMg)}, {k:'caso4', t:'Ca/SO₄', n:true, v:a=>a.r.caSo4, f:a=>fv(a.r.caSo4)}
  ];
  const draw = ()=>table($('geo-table'), 'geo', cols, A, {sort:{k:'name', d:1}, sel:a=>st.sel.includes(a.s.id + '|' + a.d), click:a=>{ const id = a.s.id + '|' + a.d, i = st.sel.indexOf(id); if(i >= 0) st.sel.splice(i, 1); else { st.sel.push(id); if(st.sel.length > 8) st.sel.shift(); } renderGeo(el); }});
  draw();
  $('geo-csv').onclick = ()=>csvOf('geochemistry_' + fileStem() + '.csv', [['site_id', a=>a.s.id], ['site_name', a=>a.s.name], ['date', a=>a.d], ['latitude', a=>a.s.lat], ['longitude', a=>a.s.lng], ['county', a=>a.s.county], ['aquifer', a=>a.s.aq], ['well_depth_ft', a=>a.s.depth],
    ...IONS.map(k=>[k + '_mg_L', a=>a.mg[k]]), ['ca_meq', a=>a.m.ca], ['mg_meq', a=>a.m.mg], ['na_meq', a=>a.m.na], ['k_meq', a=>a.m.k], ['hco3_meq', a=>a.m.hco3], ['co3_meq', a=>a.m.co3], ['cl_meq', a=>a.m.cl], ['so4_meq', a=>a.m.so4],
    ['cations_meq', a=>a.cat], ['anions_meq', a=>a.an], ['charge_balance_pct', a=>a.cbe], ['water_type', a=>a.fac], ['tds_measured', a=>a.tdsM], ['tds_calculated', a=>a.tdsC], ['na_cl', a=>a.r.naCl], ['ca_mg', a=>a.r.caMg], ['ca_so4', a=>a.r.caSo4], ['camg_hco3so4', a=>a.r.cm], ['na_na_plus_cl', a=>a.r.naNaCl],
    ['pct_ca', a=>a.pip.ca], ['pct_mg', a=>a.pip.mg], ['pct_nak', a=>a.pip.nak], ['pct_hco3_co3', a=>a.pip.alk], ['pct_cl', a=>a.pip.cl], ['pct_so4', a=>a.pip.so4]], A);
}
function drawStiffs(el, items){
  if(!items.length){ el.innerHTML = '<p class="hint">Nothing to draw.</p>'; return; }
  const mx = Math.max(...items.map(it=>Math.max(it.m.na + it.m.k, it.m.ca, it.m.mg, it.m.cl, it.m.hco3 + it.m.co3, it.m.so4))) || 1;
  el.innerHTML = items.map(()=>'<div class="an-stiff"></div>').join('');
  [...el.children].forEach((box, i)=>{
    const it = items[i], P = canvasIn(box, 118), {ctx, W} = P, cx = W/2, half = W/2 - 30, ys = [26, 50, 74], k = half/mx;
    const L_ = [it.m.na + it.m.k, it.m.ca, it.m.mg], R_ = [it.m.cl, it.m.hco3 + it.m.co3, it.m.so4];
    ctx.strokeStyle = css('--border'); ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(cx, 16); ctx.lineTo(cx, 84); for(const y of ys){ ctx.moveTo(cx - half, y); ctx.lineTo(cx + half, y); } ctx.stroke();
    ctx.beginPath(); ctx.moveTo(cx - L_[0]*k, ys[0]); ctx.lineTo(cx - L_[1]*k, ys[1]); ctx.lineTo(cx - L_[2]*k, ys[2]); ctx.lineTo(cx + R_[2]*k, ys[2]); ctx.lineTo(cx + R_[1]*k, ys[1]); ctx.lineTo(cx + R_[0]*k, ys[0]); ctx.closePath();
    ctx.globalAlpha = .55; ctx.fillStyle = it.col; ctx.fill(); ctx.globalAlpha = 1; ctx.strokeStyle = it.col; ctx.lineWidth = 1.4; ctx.stroke();
    ctx.font = '9.5px ' + css('--font-mono'); ctx.fillStyle = css('--muted'); ctx.textBaseline = 'middle';
    ctx.textAlign = 'right'; ['Na+K', 'Ca', 'Mg'].forEach((t, j)=>ctx.fillText(t, cx - half - 3, ys[j])); ctx.textAlign = 'left'; ['Cl', 'HCO₃', 'SO₄'].forEach((t, j)=>ctx.fillText(t, cx + half + 3, ys[j]));
    ctx.fillStyle = css('--ink-1'); ctx.font = '600 10.5px ' + css('--font-ui'); ctx.textAlign = 'center'; ctx.fillText(it.t.length > 34 ? it.t.slice(0, 33) + '…' : it.t, cx, 7);
    ctx.font = '9.5px ' + css('--font-ui'); ctx.fillStyle = css('--muted'); ctx.fillText(it.sub, cx, 96); ctx.fillText('meq/L, full width ' + fv(mx), cx, 109);
    P.cv.__hits.push({x:cx, y:50, html:`<b>${esc(it.t)}</b><br>Na+K ${fv(L_[0])} · Ca ${fv(L_[1])} · Mg ${fv(L_[2])}<br>Cl ${fv(R_[0])} · HCO₃+CO₃ ${fv(R_[1])} · SO₄ ${fv(R_[2])} meq/L`});
  });
}
function drawBiv(A, st, colorKey, colOf){
  const b = BIV[st.biv], el = $('geo-biv');
  const pts = A.map(a=>({a, x:b.x(a), y:b.y(a)})).filter(p=>p.x != null && p.y != null && isFinite(p.x) && isFinite(p.y));
  const log = b.log && pts.every(p=>p.x > 0 && p.y > 0), xlog = log || (b.xlogOnly && pts.every(p=>p.x > 0));
  if(!pts.length){ el.innerHTML = '<p class="hint">No analyses with these values' + (st.biv === 'tds' ? ' (needs measured TDS on the same date)' : '') + '.</p>'; return; }
  const xs = pts.map(p=>p.x), ys = pts.map(p=>p.y);
  let xr = [Math.min(...xs), Math.max(...xs)], yr = [Math.min(...ys), Math.max(...ys)];
  if(b.one){ const lo = Math.min(xr[0], yr[0]), hi = Math.max(xr[1], yr[1]); xr = [lo, hi]; yr = [lo, hi]; }
  const P = canvasIn(el, 280), Ax = axes(P, {xr:pad(xr[0], xr[1], xlog), yr:pad(yr[0], yr[1], log), xlog, ylog:log, xlab:b.xl, ylab:b.yl}), ctx = P.ctx;
  ctx.save(); ctx.setLineDash([5, 4]); ctx.strokeStyle = css('--muted'); ctx.lineWidth = 1.2; ctx.beginPath();
  if(b.one){ const lo = Math.max(xr[0], yr[0]) || xr[0], hi = Math.max(xr[1], yr[1]); ctx.moveTo(Ax.X(pad(xr[0], xr[1], xlog)[0]), Ax.Y(pad(xr[0], xr[1], xlog)[0])); ctx.lineTo(Ax.X(pad(xr[0], xr[1], xlog)[1]), Ax.Y(pad(xr[0], xr[1], xlog)[1])); }
  if(b.minus1){ const e = Math.max(Math.abs(xr[0]), Math.abs(xr[1])); ctx.moveTo(Ax.X(-e), Ax.Y(e)); ctx.lineTo(Ax.X(e), Ax.Y(-e)); }
  if(st.biv === 'cbe'){ for(const v of [-10, 10]){ ctx.moveTo(Ax.m.l, Ax.Y(v)); ctx.lineTo(Ax.m.l + Ax.pw, Ax.Y(v)); } }
  ctx.stroke(); ctx.restore();
  const r = pts.length > 3000 ? 2 : 3;
  for(const p of pts){ const px = Ax.X(p.x), py = Ax.Y(p.y); ctx.globalAlpha = pts.length > 3000 ? .6 : .85; dot(ctx, px, py, r, colOf(colorKey(p.a))); P.cv.__hits.push({x:px, y:py, html:`<b>${esc(p.a.s.name)}</b> ${esc(p.a.d)}<br>${esc(b.xl)}: ${fv(p.x)}<br>${esc(b.yl)}: ${fv(p.y)}`}); }
  ctx.globalAlpha = 1; Ax.done();
  const sp = S.spearman(pts.map(p=>({v:p.x, nd:false})), pts.map(p=>({v:p.y, nd:false})));
  const cap = document.createElement('p'); cap.className = 'hint'; cap.innerHTML = esc(b.note) + (sp ? ` Spearman ρ = ${sp.rho.toFixed(2)} (p = ${fp(sp.p)}, n = ${sp.n.toLocaleString()}).` : '') + (b.one ? ' Dashed: 1:1.' : b.minus1 ? ' Dashed: slope −1.' : st.biv === 'cbe' ? ' Dashed: ±10%.' : '');
  el.appendChild(cap);
}

/* ================= COMPARE ================= */
function renderCmp(el){
  const st = UI.cmp, recs = cur(), ps = paramsIn(recs), k = pickParam(st, ps);
  if(st.g == null){ st.g = 'depth'; st.per = 'site'; st.log = true; st.minN = 3; st.x = 'depth'; }
  const xOpts = [['depth', 'Well depth (site median)'], ['year', 'Sample year'], ['lat', 'Latitude (site median)'], ...ps.filter(p=>p.k !== k).map(p=>['p:' + p.k, p.label + ' (same site and date)'])];
  if(!xOpts.some(o=>o[0] === st.x)) st.x = 'depth';
  el.innerHTML = `
    <div class="an-ctl">${paramSel('cm-p', ps, k)} <label>by ${groupSel('cm-g', st.g)}</label>
      <select id="cm-per" class="selfield an-sel"><option value="site" ${st.per === 'site' ? 'selected' : ''}>One value per site (median)</option><option value="sample" ${st.per === 'sample' ? 'selected' : ''}>Every sample</option></select>
      <label><input type="checkbox" id="cm-log" ${st.log ? 'checked' : ''}> log scale</label>
      <label>groups with at least <input type="number" id="cm-n" class="an-num" value="${st.minN}" min="1"></label>
      <span class="an-grow"></span><button class="btn small" id="cm-csv">Table CSV</button></div>
    <div id="cm-kw" class="an-sum"></div><div id="cm-cap"></div>
    <div id="cm-box" class="an-chart"></div>
    <div id="cm-dunn"></div>
    <div id="cm-table"></div>
    <div class="an-ctl"><h5 style="margin:0">Relationship</h5> <select id="cm-x" class="selfield an-sel">${xOpts.map(o=>`<option value="${o[0]}" ${o[0] === st.x ? 'selected' : ''}>${esc(o[1])}</option>`).join('')}</select> <span class="an-muted">against ${esc(pname(k))}</span></div>
    <div id="cm-sc" class="an-chart"></div>
    <details class="an-notes"><summary>About the comparison</summary>
      <p>With "one value per site", each site counts once: its median, with non-detects at their limit. When the middle value (or one of the two middle values) is a non-detect, the site median is that non-detect, not an average of a limit and a detection. That keeps heavily sampled wells from dominating.</p>
      <p>The <b>Kruskal-Wallis test</b> asks whether at least one group tends to have higher values than the others. It works on ranks, so it isn't thrown off by outliers or skew. Non-detects are re-censored at the highest limit among the groups (Helsel 2012): everything below it is one tie. When that limit is high, much of the data becomes ties and the test loses power; the line above says how many values that affected. Non-detects whose limit is above every detected value (often a unit error, such as µg/L entered as mg/L) are left out of the test, and the line says how many. When over half the values end up tied, the page suggests a cap on non-detect limits: the highest limit that leaves more than half the values ranked, so only non-detects with higher limits are left out. Using it is your choice; it keeps more information, and it pushes results upward because the dropped values were low.</p>
      <p>When the groups differ, <b>Dunn's test</b> compares every pair on the same ranks, with Holm's adjustment for the number of pairs, and lists the pairs that differ (higher group first).</p>
      <p>Boxes show the 25th, 50th and 75th percentiles; whiskers reach the furthest value within 1.5 × the box height (in log units on a log scale), and points beyond are drawn singly. Values below the highest reporting limit (shaded) are uncertain. <b>Spearman's ρ</b> is a rank correlation, also with non-detects re-censored.</p>
    </details>`;
  const re = ()=>{ st.k = $('cm-p').value; st.g = $('cm-g').value; st.per = $('cm-per').value; st.log = $('cm-log').checked; st.minN = Math.max(1, +$('cm-n').value || 1); st.x = $('cm-x').value; renderCmp(el); };
  for(const id of ['cm-p', 'cm-g', 'cm-per', 'cm-log', 'cm-n', 'cm-x']) $(id).onchange = re;
  const G = GROUPS[st.g], rs = recs.filter(r=>r.k === k), std = stdOf(k);
  // values: per sample, or per site median
  let items;
  if(st.per === 'sample') items = rs.map(r=>({v:r.v, nd:r.nd, g:G.f(r, r.s), s:r.s}));
  else items = [...groupBy(rs, r=>r.s)].map(([s, ss])=>{ const last = ss.reduce((a, b)=>b.t > a.t ? b : a), m = siteMedian(ss); return {v:m.v, nd:m.nd, g:G.f(last, s), s, n:ss.length}; });
  const byG = groupBy(items, x=>x.g), keys = orderGroups(st.g, [...byG.keys()].filter(g=>byG.get(g).length >= st.minN), g=>byG.get(g).length);
  const shown = keys.slice(0, 30), skipped = [...byG.keys()].length - shown.length;
  const kw = S.kruskal(shown.map(g=>byG.get(g).map(x=>({v:x.v, nd:x.nd}))), UI.cap[k]);
  $('cm-kw').innerHTML = (kw ? `Kruskal-Wallis: H = ${kw.H.toFixed(2)}, df = ${kw.df}, <b>p = ${fp(kw.p)}</b> → ${kw.p < 0.05 ? '<b>the groups differ</b> (α = 0.05)' : 'no significant difference between groups'}` + (kw.L != null ? ` · non-detects re-censored at ${fv(kw.L)} ${esc(unitOf(k))} (${kw.nCen.toLocaleString()} of ${kw.N.toLocaleString()} values tied below it${kw.nCen > kw.N/2 ? ' — over half, so the test has little to work with' : ''})` : '') + (kw.nDrop ? ` · <span class="an-warn">${kw.nDrop} non-detect${kw.nDrop > 1 ? 's' : ''} left out (limit above ${UI.cap[k] != null ? 'the cap or ' : ''}every detected value)</span>` : '') : 'Need at least two groups to test.') +
    ` · ${shown.length} groups` + (skipped ? ` (${skipped} with fewer than ${st.minN} ${st.per === 'site' ? 'sites' : 'samples'}${keys.length > 30 ? ' or past the first 30' : ''} left out)` : '');
  const dn = shown.length >= 3 ? S.dunn(shown.map(g=>byG.get(g).map(x=>({v:x.v, nd:x.nd}))), UI.cap[k]) : [];
  { const sig = dn.filter(d=>d.padj < 0.05).sort((a, b)=>a.padj - b.padj), pair = d=>d.ra > d.rb ? [shown[d.a], shown[d.b]] : [shown[d.b], shown[d.a]];
    $('cm-dunn').innerHTML = dn.length ? `<div class="an-sum"><b>Which groups differ</b> (Dunn's test, Holm-adjusted, α = 0.05): ` + (sig.length ? sig.slice(0, 12).map(d=>{ const [hi, lo] = pair(d); return `${esc(hi)} &gt; ${esc(lo)} <span class="an-muted">(p = ${fp(d.padj)})</span>`; }).join(' · ') + (sig.length > 12 ? ` · and ${sig.length - 12} more in the CSV` : '') : 'no pair differs after adjustment' + (kw && kw.p < 0.05 ? ' (the overall test can detect a difference that no single pair shows)' : '')) + ` <button class="btn small" id="cm-dcsv">Pairs CSV</button></div>` : '';
    if($('cm-dcsv')) $('cm-dcsv').onclick = ()=>csvOf('pairwise_dunn_' + k + '_by_' + st.g + '_' + fileStem() + '.csv', [['group_a', d=>shown[d.a]], ['group_b', d=>shown[d.b]], ['mean_rank_a', d=>d.ra], ['mean_rank_b', d=>d.rb], ['z', d=>d.z], ['p', d=>d.p], ['p_holm', d=>d.padj], ['higher', d=>pair(d)[0]]], dn); }
  $('cm-cap').innerHTML = capNote(k, kw && kw.nCen*2 > kw.N, items); bindCap($('cm-cap'), k, ()=>renderCmp(el));
  // box plot
  const el2 = $('cm-box');
  if(!shown.length){ el2.innerHTML = '<p class="hint">No group has enough values.</p>'; }
  else {
    const P = canvasIn(el2, 300), boxes = shown.map(g=>{ const v = byG.get(g).map(x=>x.v); return st.log ? S.boxLog(v) : S.box(v); });
    const all = items.filter(x=>shown.includes(x.g)).map(x=>x.v).filter(v=>!st.log || v > 0);
    let lo = Math.min(...all), hi = Math.max(...all); if(std && std.v < hi*5 && std.v > lo/5){ lo = Math.min(lo, std.v); hi = Math.max(hi, std.v); }
    const useLog = st.log && lo > 0;
    const A = axes(P, {xr:[0, 1], yr:pad(useLog ? lo : Math.min(0, lo), hi, useLog), ylog:useLog, xcats:shown.map((g, i)=>g + ' (' + (boxes[i] ? boxes[i].n : 0) + ')'), ylab:pname(k) + ' (' + unitOf(k) + ')'}), ctx = P.ctx;
    if(kw && kw.L != null){ ctx.save(); ctx.globalAlpha = .1; ctx.fillStyle = css('--ink-2'); const yL = A.Y(kw.L); ctx.fillRect(A.m.l, yL, A.pw, A.m.t + A.ph - yL); ctx.restore(); }
    if(std) hline(ctx, A, std.v, css('--c-over') || '#c0392b', std.label + ' ' + fv(std.v));
    const bw = Math.min(42, A.pw/shown.length*0.55);
    shown.forEach((g, i)=>{
      const b = boxes[i]; if(!b) return; const x = A.X(i), col = PAL[i % PAL.length];
      ctx.strokeStyle = css('--ink-2'); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, A.Y(b.lo)); ctx.lineTo(x, A.Y(b.q1)); ctx.moveTo(x, A.Y(b.q3)); ctx.lineTo(x, A.Y(b.hi)); ctx.moveTo(x - bw/4, A.Y(b.lo)); ctx.lineTo(x + bw/4, A.Y(b.lo)); ctx.moveTo(x - bw/4, A.Y(b.hi)); ctx.lineTo(x + bw/4, A.Y(b.hi)); ctx.stroke();
      ctx.globalAlpha = .35; ctx.fillStyle = col; ctx.fillRect(x - bw/2, A.Y(b.q3), bw, A.Y(b.q1) - A.Y(b.q3)); ctx.globalAlpha = 1;
      ctx.strokeRect(x - bw/2, A.Y(b.q3), bw, A.Y(b.q1) - A.Y(b.q3)); ctx.lineWidth = 2.2; ctx.beginPath(); ctx.moveTo(x - bw/2, A.Y(b.med)); ctx.lineTo(x + bw/2, A.Y(b.med)); ctx.stroke();
      for(const o of b.out) dot(ctx, x, A.Y(o), 2.2, col);
      P.cv.__hits.push({x, y:A.Y(b.med), html:`<b>${esc(g)}</b><br>n = ${b.n.toLocaleString()} · median ${fv(b.med)}<br>25th ${fv(b.q1)} · 75th ${fv(b.q3)} · max ${fv(b.max)}`});
    });
    A.done();
  }
  // table
  const trows = shown.map(g=>{ const it = byG.get(g), km = S.kaplanMeier(it.map(x=>({v:x.v, nd:x.nd}))), v = S.sorted(it.map(x=>x.v)); return {g, n:it.length, sites:new Set(it.map(x=>x.s)).size, nd:it.filter(x=>x.nd).length, km, q1:S.quantile(v, .25), q3:S.quantile(v, .75), max:v[v.length - 1], over:std ? it.filter(x=>!x.nd && x.v > std.v).length : null}; });
  const cols = [{k:'g', t:G.t, v:G.order ? (r=>G.order.indexOf(r.g)) : null}, {k:'n', t:st.per === 'site' ? 'Sites' : 'Samples', n:true, f:r=>r.n.toLocaleString()}, ...(st.per === 'sample' ? [{k:'sites', t:'Sites', n:true}] : []), {k:'ndp', t:'% ND', n:true, v:r=>r.nd/r.n, f:r=>fpct(r.nd, r.n)},
    {k:'kmmed', t:'KM median', n:true, v:r=>r.km.allCensored ? -1 : r.km.q(.5).v, f:r=>kmq(r.km, .5)}, {k:'q1', t:'25th*', n:true, f:r=>fv(r.q1)}, {k:'q3', t:'75th*', n:true, f:r=>fv(r.q3)}, {k:'max', t:'Max*', n:true, f:r=>fv(r.max)},
    ...(std ? [{k:'over', t:'Over std', n:true, v:r=>r.over/r.n, f:r=>r.over.toLocaleString() + ' <span class="an-muted">' + fpct(r.over, r.n) + '</span>'}] : [])];
  table($('cm-table'), 'cmp', cols, trows, {sort:G.order || G.sortKey ? {k:'g', d:1} : {k:'n', d:-1}});
  const tn = document.createElement('p'); tn.className = 'hint'; tn.textContent = '* with non-detects at their limit.'; $('cm-table').appendChild(tn);
  $('cm-csv').onclick = ()=>csvOf('compare_' + k + '_by_' + st.g + '_' + fileStem() + '.csv', [[G.t, r=>r.g], ['parameter', ()=>pname(k)], ['unit', ()=>unitOf(k)], ['basis', ()=>st.per === 'site' ? 'site medians' : 'samples'], ['n', r=>r.n], ['sites', r=>r.sites], ['non_detects', r=>r.nd], ['km_median', r=>kmq(r.km, .5)], ['p25_nd_at_limit', r=>r.q1], ['p75_nd_at_limit', r=>r.q3], ['max', r=>r.max], ['over_standard', r=>r.over],
    ['kruskal_H', ()=>kw ? kw.H : ''], ['kruskal_df', ()=>kw ? kw.df : ''], ['kruskal_p', ()=>kw ? kw.p : ''], ['recensor_limit', ()=>kw ? kw.L : ''], ['non_detects_left_out', ()=>kw ? kw.nDrop : ''], ['nd_limit_cap', ()=>UI.cap[k] != null ? UI.cap[k] : '']], trows);
  drawRel(st, k, rs);
}
function drawRel(st, k, rs){
  const el = $('cm-sc'); let pts = [], xl = '', xlog = false;
  const siteMed = siteMedian;
  if(st.x === 'depth' || st.x === 'lat'){
    for(const [s, ss] of groupBy(rs, r=>r.s)){ const x = st.x === 'depth' ? s.depth : s.lat; if(x == null || !isFinite(x)) continue; const y = siteMed(ss); pts.push({x:{v:x, nd:false}, y, s, lab:s.name}); }
    xl = st.x === 'depth' ? 'Well depth (ft)' : 'Latitude'; xlog = false;
  } else if(st.x === 'year'){
    pts = rs.map(r=>({x:{v:r.t, nd:false}, y:{v:r.v, nd:r.nd}, s:r.s, lab:r.s.name + ' ' + r.d})); xl = 'Sample year';
  } else {
    const k2 = st.x.slice(2), byKeyDate = new Map();
    for(const r of cur()) if(r.k === k2){ const key = r.s.id + '|' + r.d; (byKeyDate.get(key) || byKeyDate.set(key, []).get(key)).push(r); }
    for(const [key, ys] of groupBy(rs, r=>r.s.id + '|' + r.d)){ const xs = byKeyDate.get(key); if(!xs) continue; const ser = a => { const det = a.filter(r=>!r.nd); return det.length ? {v:S.median(det.map(r=>r.v)), nd:false} : {v:Math.min(...a.map(r=>r.v)), nd:true}; }; pts.push({x:ser(xs), y:ser(ys), s:ys[0].s, lab:ys[0].s.name + ' ' + ys[0].d}); }
    xl = pname(k2) + ' (' + unitOf(k2) + ')'; xlog = st.log;
  }
  if(pts.length < 3){ el.innerHTML = '<p class="hint">Fewer than three pairs to plot.</p>'; return; }
  const ylog = st.log && pts.every(p=>p.y.v > 0); if(xlog && !pts.every(p=>p.x.v > 0)) xlog = false;
  const xs = pts.map(p=>p.x.v), ys = pts.map(p=>p.y.v);
  const P = canvasIn(el, 280), A = axes(P, {xr:pad(Math.min(...xs), Math.max(...xs), xlog), yr:pad(ylog ? Math.min(...ys) : Math.min(0, ...ys), Math.max(...ys), ylog), xlog, ylog, xlab:xl, ylab:pname(k) + ' (' + unitOf(k) + ')', xfmt:st.x === 'year' ? (v=>String(Math.round(v))) : null}), ctx = P.ctx;
  const std = stdOf(k); if(std) hline(ctx, A, std.v, css('--c-over') || '#c0392b', std.label + ' ' + fv(std.v));
  const r = pts.length > 3000 ? 2 : 3, acc = css('--accent');
  for(const p of pts){ const px = A.X(p.x.v), py = A.Y(p.y.v); ctx.globalAlpha = pts.length > 3000 ? .55 : .8; dot(ctx, px, py, r, p.y.nd || p.x.nd ? css('--muted') : acc, p.y.nd || p.x.nd); P.cv.__hits.push({x:px, y:py, html:`<b>${esc(p.lab)}</b><br>${esc(xl)}: ${p.x.nd ? '&lt;' : ''}${fv(p.x.v)}<br>${esc(pname(k))}: ${p.y.nd ? '&lt;' : ''}${fv(p.y.v)}`}); }
  ctx.globalAlpha = 1; A.done();
  const sp = S.spearman(pts.map(p=>p.x), pts.map(p=>p.y), UI.cap[k]);
  const cap = document.createElement('p'); cap.className = 'hint';
  cap.innerHTML = sp ? `Spearman ρ = <b>${sp.rho.toFixed(2)}</b>, p = ${fp(sp.p)}, n = ${sp.n.toLocaleString()}${sp.nDrop ? ' (' + sp.nDrop + ' with a non-detect limit above every detection left out)' : ''} ${st.x === 'year' ? 'samples' : st.x.startsWith('p:') ? 'paired samples' : 'sites'} → ${sp.p < 0.05 ? (sp.rho > 0 ? 'higher with higher ' : 'lower with higher ') + esc(xl.replace(/ \(.*$/, '').toLowerCase()) : 'no significant monotonic relationship'}. Open triangles: non-detects at their limit.` : '';
  el.appendChild(cap);
}

/* ---------------- hooks from app.js ---------------- */
function onTab(tab){
  const rb = C.$('rightbar'), narrow = window.innerWidth <= 900;
  if(tab === 'analysis'){
    if(!wideOn && !narrow){
      prevW = rb.style.width; wideOn = true;
      const saved = +C.ls.get('wq-right-wa'), room = Math.max(300, Math.min(900, window.innerWidth - (C.$('sidebar').offsetWidth || 300) - 420));
      rb.style.width = Math.max(rb.offsetWidth, Math.min(room, saved || 820)) + 'px'; C.map.invalidateSize();
    }
    render();
  } else if(wideOn){ wideOn = false; rb.style.width = prevW; C.map.invalidateSize(); }
}
function onUpdate(){
  if(!C) return;
  areaLabel();
  if(C.state.std !== lastStd){ lastStd = C.state.std; if(DS && $('tab-analysis').classList.contains('active')) render(); }
}
let rzT = null;
function onResize(){ clearTimeout(rzT); rzT = setTimeout(()=>{ if(DS && $('tab-analysis').classList.contains('active')) render(); }, 150); }
window.WQA = {init, onTab, onUpdate, onResize, _data:()=>DS, _cur:()=>cur(), _ui:UI};
})();

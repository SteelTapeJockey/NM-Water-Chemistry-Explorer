/* Statistics for the Analysis tab of the NM Groundwater Chemistry Explorer.
   Pure functions, no page access, so tools/check_analysis_stats.py can test them against scipy, lifelines and pymannkendall.

   Non-detects (left-censored values) follow Helsel, Statistics for Censored Environmental Data (2012):
   - Rank tests (Mann-Kendall, Kruskal-Wallis, Spearman) re-censor at the highest detection limit in the comparison:
     every value below that limit, detected or not, becomes one tie at the bottom. Nothing is invented below a limit,
     and a falling detection limit cannot make a false downward trend.
   - Distributions (median, percentiles) use Kaplan-Meier, flipped for left-censored data.
   - Non-detects whose limit is above every detected value are left out of rank tests (S.informative).
   - Sen's slope uses the re-censored values with the censored ones at the limit, and is not reported when more than
     half the values are censored. */
(function(root){
'use strict';
const S = {};

/* ---- distributions ---- */
// complementary error function through the regularized incomplete gamma function: erfc(x) = Q(1/2, x²) for x >= 0 (full double precision)
S.erfc = x => { const q = S.gammaQ(0.5, x*x); return x >= 0 ? q : 2 - q; };
S.normP2 = z => Math.min(1, S.erfc(Math.abs(z)/Math.SQRT2));   // two-sided p for a standard normal z
S.lgamma = x => {   // Lanczos, g=7
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if(x < 0.5) return Math.log(Math.PI/Math.sin(Math.PI*x)) - S.lgamma(1 - x);
  x -= 1; let a = c[0]; const t = x + 7.5;
  for(let i=1; i<9; i++) a += c[i]/(x + i);
  return 0.5*Math.log(2*Math.PI) + (x + 0.5)*Math.log(t) - t + Math.log(a);
};
// regularized upper incomplete gamma Q(a, x)
S.gammaQ = (a, x) => {
  if(x <= 0) return 1;
  const gl = S.lgamma(a);
  if(x < a + 1){   // series for P
    let ap = a, sum = 1/a, del = sum;
    for(let n=0; n<1000; n++){ ap += 1; del *= x/ap; sum += del; if(Math.abs(del) < Math.abs(sum)*1e-15) break; }
    return 1 - sum*Math.exp(-x + a*Math.log(x) - gl);
  }
  let b = x + 1 - a, c = 1/1e-300, d = 1/b, h = d;   // continued fraction for Q (Lentz)
  for(let i=1; i<1000; i++){
    const an = -i*(i - a); b += 2;
    d = an*d + b; if(Math.abs(d) < 1e-300) d = 1e-300;
    c = b + an/c; if(Math.abs(c) < 1e-300) c = 1e-300;
    d = 1/d; const del = d*c; h *= del; if(Math.abs(del - 1) < 1e-15) break;
  }
  return Math.exp(-x + a*Math.log(x) - gl)*h;
};
S.chi2P = (x, df) => S.gammaQ(df/2, x/2);   // upper tail
// regularized incomplete beta I_x(a, b)
function betacf(a, b, x){
  const qab = a + b, qap = a + 1, qam = a - 1; let c = 1, d = 1 - qab*x/qap; if(Math.abs(d) < 1e-300) d = 1e-300; d = 1/d; let h = d;
  for(let m=1; m<1000; m++){
    const m2 = 2*m; let aa = m*(b - m)*x/((qam + m2)*(a + m2));
    d = 1 + aa*d; if(Math.abs(d) < 1e-300) d = 1e-300; c = 1 + aa/c; if(Math.abs(c) < 1e-300) c = 1e-300; d = 1/d; h *= d*c;
    aa = -(a + m)*(qab + m)*x/((a + m2)*(qap + m2));
    d = 1 + aa*d; if(Math.abs(d) < 1e-300) d = 1e-300; c = 1 + aa/c; if(Math.abs(c) < 1e-300) c = 1e-300; d = 1/d;
    const del = d*c; h *= del; if(Math.abs(del - 1) < 1e-15) break;
  }
  return h;
}
S.betai = (a, b, x) => {
  if(x <= 0) return 0; if(x >= 1) return 1;
  const bt = Math.exp(S.lgamma(a + b) - S.lgamma(a) - S.lgamma(b) + a*Math.log(x) + b*Math.log(1 - x));
  return x < (a + 1)/(a + b + 2) ? bt*betacf(a, b, x)/a : 1 - bt*betacf(b, a, 1 - x)/b;
};
S.tP2 = (t, df) => S.betai(df/2, 0.5, df/(df + t*t));   // two-sided p for Student's t

/* ---- descriptive ---- */
S.sorted = v => Float64Array.from(v).sort();
S.quantile = (sortedV, p) => {   // linear interpolation (R type 7, numpy default)
  const n = sortedV.length; if(!n) return null; if(n === 1) return sortedV[0];
  const h = (n - 1)*p, lo = Math.floor(h), hi = Math.ceil(h);
  return sortedV[lo] + (h - lo)*(sortedV[hi] - sortedV[lo]);
};
S.median = v => S.quantile(S.sorted(v), 0.5);
// average ranks (1-based) with ties; returns {r, ties:[sizes]}
S.ranks = v => {
  const n = v.length, idx = Array.from({length:n}, (_, i)=>i).sort((a, b)=>v[a] - v[b]), r = new Array(n), ties = [];
  for(let i=0; i<n;){ let j = i; while(j + 1 < n && v[idx[j+1]] === v[idx[i]]) j++; const avg = (i + j)/2 + 1; for(let k=i; k<=j; k++) r[idx[k]] = avg; if(j > i) ties.push(j - i + 1); i = j + 1; }
  return {r, ties};
};

/* ---- censoring ---- */
// A non-detect whose limit is above every detected value carries no rank information, and re-censoring at it would tie
// everything (one "< 2.5 mg/L" uranium result, a unit error, would erase a county's data). Rank tests leave those out.
// cap (optional, chosen by the user): also leave out non-detects with a limit above it. Leaving non-detects out biases results upward,
// so the page only does it when asked.
S.informative = (items, cap) => {
  let mx = -Infinity; for(const it of items) if(!it.nd && it.v > mx) mx = it.v;
  let lim = mx === -Infinity ? Infinity : mx; if(cap != null && isFinite(cap)) lim = Math.min(lim, cap);
  if(lim === Infinity) return {items, dropped:0};
  const keep = items.filter(it=>!(it.nd && it.v > lim));
  return {items:keep, dropped:items.length - keep.length};
};
// a suggested cap: the highest non-detect limit that still leaves more than half the values ranked (not tied at the bottom),
// so only the high limits are left out. Returns {L, tied, drop, n}, or null when no cap below the current highest limit does that.
S.suggestCap = items => {
  const det = S.sorted(items.filter(it=>!it.nd).map(it=>it.v)), lim = S.sorted(items.filter(it=>it.nd).map(it=>it.v));
  if(!det.length || !lim.length) return null;
  const lt = (a, x) => { let lo = 0, hi = a.length; while(lo < hi){ const m = (lo + hi) >> 1; if(a[m] < x) lo = m + 1; else hi = m; } return lo; };
  const le = (a, x) => { let lo = 0, hi = a.length; while(lo < hi){ const m = (lo + hi) >> 1; if(a[m] <= x) lo = m + 1; else hi = m; } return lo; };
  const top = Math.min(lim[lim.length - 1], det[det.length - 1]); let best = null;
  for(const L of new Set(lim)){
    if(L >= top) continue;
    const keepNd = le(lim, L), tied = lt(det, L) + keepNd, n = det.length + keepNd;
    if(tied*2 <= n && (!best || L > best.L)) best = {L, tied, drop:lim.length - keepNd, n};
  }
  return best && best.drop > 0 ? best : null;
};
// items: [{v, nd}] (nd: v is a detection limit). Re-censor at the highest limit: returns {y, c, L, nRe}
// y: value for rank tests (censored = -Infinity, all tied); s: value for slopes (censored = L); c: censored flags
S.recensor = items => {
  let L = null; for(const it of items) if(it.nd && (L == null || it.v > L)) L = it.v;
  const y = [], s = [], c = []; let nRe = 0;
  for(const it of items){
    const cen = L != null && (it.nd || it.v < L);
    if(cen && !it.nd) nRe++;
    c.push(cen); y.push(cen ? -Infinity : it.v); s.push(cen ? L : it.v);
  }
  return {y, s, c, L, nRe, nCen:c.filter(Boolean).length};
};

/* ---- multiple comparisons ---- */
// Benjamini-Hochberg q-values (false discovery rate), same order as p
S.bh = p => {
  const m = p.length, ix = p.map((v, i)=>i).sort((a, b)=>p[a] - p[b]), q = new Array(m); let mn = 1;
  for(let k=m - 1; k>=0; k--){ const i = ix[k]; mn = Math.min(mn, p[i]*m/(k + 1)); q[i] = Math.min(1, mn); }
  return q;
};
// Holm step-down adjusted p-values, same order as p
S.holm = p => {
  const m = p.length, ix = p.map((v, i)=>i).sort((a, b)=>p[a] - p[b]), out = new Array(m); let mx = 0;
  for(let k=0; k<m; k++){ const i = ix[k]; mx = Math.max(mx, Math.min(1, (m - k)*p[i])); out[i] = mx; }
  return out;
};
// exact two-sided p for Mann-Kendall S with no ties (all orderings equally likely): distribution of inversion counts
const exactCache = new Map();
function invDist(n){
  if(exactCache.has(n)) return exactCache.get(n);
  let d = [1];
  for(let m=2; m<=n; m++){
    const K = m*(m - 1)/2, nd = new Array(K + 1).fill(0), pre = new Array(d.length + 1).fill(0);
    for(let i=0; i<d.length; i++) pre[i+1] = pre[i] + d[i];
    for(let k=0; k<=K; k++){ const lo = Math.max(0, k - (m - 1)), hi = Math.min(k, d.length - 1); nd[k] = hi >= lo ? (pre[hi+1] - pre[lo])/m : 0; }
    d = nd;
  }
  exactCache.set(n, d); return d;
}
S.mkExactP = (sStat, n) => {
  const d = invDist(n), n0 = n*(n - 1)/2, inv = (n0 - sStat)/2;   // S = n0 - 2*inversions
  let le = 0, ge = 0; for(let k=0; k<d.length; k++){ if(k <= inv + 1e-9) ge += d[k]; if(k >= inv - 1e-9) le += d[k]; }   // P(S >= s), P(S <= s)
  return Math.min(1, 2*Math.min(le, ge));
};
// Hamed and Rao (1998) variance correction for serial correlation, as in pymannkendall: detrend with the Sen slope over
// the sample sequence, rank, and inflate var(S) by the significant lag autocorrelations of the ranks
S.hamedRao = (x, alpha) => {
  const n = x.length; if(n < 3) return 1;
  const sl = []; for(let i=0; i<n - 1; i++) for(let j=i+1; j<n; j++) sl.push((x[j] - x[i])/(j - i));
  const b = S.median(sl), I = S.ranks(x.map((v, i)=>v - (i + 1)*b)).r;
  const mean = I.reduce((a, c)=>a + c, 0)/n, y = I.map(v=>v - mean);
  let c0 = 0; for(const v of y) c0 += v*v; c0 /= n;
  const zc = alpha === 0.01 ? 2.5758293 : alpha === 0.1 ? 1.6448536 : 1.959964, bound = zc/Math.sqrt(n);
  let sni = 0;
  for(let k=1; k<n; k++){ let ck = 0; for(let i=0; i<n - k; i++) ck += y[i]*y[i+k]; const r = c0 ? ck/n/c0 : 0; if(r > bound || r < -bound) sni += (n - k)*(n - k - 1)*(n - k - 2)*r; }
  return 1 + 2/(n*(n - 1)*(n - 2))*sni;
};
// Dunn's test after Kruskal-Wallis (tie-corrected), on the same re-censored ranks; Holm-adjusted. Returns [{a, b, z, p, padj}]
S.dunn = (groups, cap) => {
  let mx = -Infinity; for(const x of groups) for(const it of x) if(!it.nd && it.v > mx) mx = it.v;
  if(cap != null && isFinite(cap)) mx = mx === -Infinity ? cap : Math.min(mx, cap);
  const g = groups.map(x=>mx === -Infinity ? x : x.filter(it=>!(it.nd && it.v > mx)));
  const all = [].concat(...g), N = all.length; if(N < 3) return [];
  const rk = S.ranks(S.recensor(all).y); let o = 0; const mr = [];
  for(const x of g){ let sr = 0; for(let i=0; i<x.length; i++) sr += rk.r[o + i]; o += x.length; mr.push(x.length ? sr/x.length : null); }
  const tie = rk.ties.reduce((a, t)=>a + t*t*t - t, 0), A = N*(N + 1)/12 - tie/(12*(N - 1)), out = [];
  for(let i=0; i<g.length; i++) for(let j=i+1; j<g.length; j++){
    if(!g[i].length || !g[j].length) continue;
    const z = (mr[i] - mr[j])/Math.sqrt(A*(1/g[i].length + 1/g[j].length));
    out.push({a:i, b:j, z, p:S.normP2(z), ra:mr[i], rb:mr[j]});
  }
  const adj = S.holm(out.map(r=>r.p)); out.forEach((r, k)=>{ r.padj = adj[k]; });
  return out;
};

/* ---- Mann-Kendall and Sen ---- */
// y: values in time order (ties allowed, -Infinity = censored tie); returns S, variance (tie-corrected), n
function mkCore(y){
  const n = y.length; let s = 0;
  for(let i=0; i<n - 1; i++){ const yi = y[i]; for(let j=i+1; j<n; j++){ const d = y[j] - yi; if(d > 0) s++; else if(d < 0) s--; } }   // two censored values: -Inf - -Inf is NaN, a tie
  // tie groups (-Infinity values compare equal to each other)
  const cnt = new Map(); for(const v of y) cnt.set(v, (cnt.get(v) || 0) + 1);
  let tie = 0, tiePairs = 0; for(const t of cnt.values()) if(t > 1){ tie += t*(t - 1)*(2*t + 5); tiePairs += t*(t - 1)/2; }
  return {S:s, V:(n*(n - 1)*(2*n + 5) - tie)/18, n, tiePairs};
}
const zOf = (s, v) => v <= 0 ? 0 : s > 0 ? (s - 1)/Math.sqrt(v) : s < 0 ? (s + 1)/Math.sqrt(v) : 0;
// pts: [{t (decimal year), v, nd}], sorted by t, one value per time. Returns the Mann-Kendall test with Sen's slope.
// opt.serial: Hamed-Rao correction when ranks are serially correlated; opt.exact: exact p when there are no ties and no correction (n <= 60)
S.mannKendall = (pts0, alpha, cap, opt) => {
  alpha = alpha || 0.05; opt = opt || {};
  const inf = S.informative(pts0, cap), pts = inf.items;
  const rc = S.recensor(pts), n = pts.length, t = pts.map(p=>p.t);
  const k = mkCore(rc.y), n0 = n*(n - 1)/2;
  // the correction only ever widens the test: a factor below 1 (negative autocorrelation, which can even give a negative variance) is not used
  const nns = opt.serial && n >= 4 ? Math.max(1, S.hamedRao(rc.s, alpha)) : 1, V = k.V*nns;
  const z = zOf(k.S, V); let p = S.normP2(z), method = 'normal';
  if(nns !== 1) method = 'normal, serial correction';
  else if(opt.exact && k.tiePairs === 0 && n <= 60 && n >= 3){ p = S.mkExactP(k.S, n); method = 'exact'; }
  const tau = n0 > k.tiePairs ? k.S/Math.sqrt((n0 - k.tiePairs)*n0) : 0;
  const out = {n, S:k.S, varS:V, varS0:k.V, nns, z, p, method, tau, L:rc.L, nCen:rc.nCen, nRe:rc.nRe, nDrop:inf.dropped, slope:null, lo:null, hi:null, icpt:null};
  if(rc.nCen*2 <= n){
    const sl = [];
    for(let i=0; i<n - 1; i++) for(let j=i+1; j<n; j++){ const dt = t[j] - t[i]; if(dt > 0) sl.push((rc.s[j] - rc.s[i])/dt); }
    if(sl.length){
      const ss = S.sorted(sl), N = ss.length; out.slope = S.quantile(ss, 0.5);
      // confidence interval (Gilbert 1987): ranks (N - C)/2 and (N + C)/2 + 1, C = z(1-alpha/2) * sqrt(var S)
      const zc = alpha === 0.05 ? 1.959964 : alpha === 0.1 ? 1.644854 : alpha === 0.01 ? 2.575829 : 1.959964, C = zc*Math.sqrt(V);
      const m1 = Math.round((N - C)/2), m2 = Math.round((N + C)/2) + 1;
      if(m1 >= 1 && m2 <= N){ out.lo = ss[m1 - 1]; out.hi = ss[m2 - 1]; }
      out.icpt = S.median(rc.s) - out.slope*S.median(t);   // line through (median t, median y), Conover
    }
  }
  return out;
};
// seasonal Kendall corrected for correlation between seasons (Hirsch and Slack 1984): one value per year and quarter (the median of
// detected values, else the lowest limit), re-censored at the site's highest limit. Needs two quarters with values in 3+ years.
S.seasonalKendallHS = (pts0, cap) => {
  const pts = S.informative(pts0, cap).items; if(pts.length < 4) return null;
  const cell = new Map(), years = new Set();
  for(const p of pts){ const y = Math.floor(p.t), q = Math.min(3, Math.floor((p.t - y)*4)), key = y + '|' + q; years.add(y); (cell.get(key) || cell.set(key, []).get(key)).push(p); }
  const val = new Map(); for(const [key, a] of cell){ const det = a.filter(p=>!p.nd); val.set(key, det.length ? {v:S.median(det.map(p=>p.v)), nd:false} : {v:Math.min(...a.map(p=>p.v)), nd:true}); }
  let L = null; for(const x of val.values()) if(x.nd && (L == null || x.v > L)) L = x.v;
  const ys = [...years].sort((a, b)=>a - b), y0 = ys[0], nY = ys[ys.length - 1] - y0 + 1;
  const quarters = [0, 1, 2, 3].filter(q=>ys.filter(y=>val.has(y + '|' + q)).length >= 3);
  if(quarters.length < 2 || nY < 3) return null;
  const M = []; for(let i=0; i<nY; i++) M.push(quarters.map(q=>{ const x = val.get((y0 + i) + '|' + q); return !x ? null : (L != null && (x.nd || x.v < L)) ? -Infinity : x.v; }));
  const r = S.covKendall(M); if(!r) return null;
  return Object.assign(r, {seasons:quarters.length, slope:null, corrected:true});
};
// seasonal Kendall (Hirsch, Slack and Smith 1982): seasons are calendar quarters unless season() is given.
// Needs at least two seasons with two or more values; covariance between seasons is ignored (no serial-correlation correction).
S.seasonalKendall = (pts0, season, cap) => {
  const pts = S.informative(pts0, cap).items;
  season = season || (p => Math.min(3, Math.floor((p.t - Math.floor(p.t))*4)));
  const rc = S.recensor(pts), by = new Map();
  pts.forEach((p, i)=>{ const g = season(p); if(!by.has(g)) by.set(g, []); by.get(g).push(i); });
  let s = 0, v = 0, used = 0; const sl = [];
  for(const ix of by.values()){
    if(ix.length < 2) continue;
    used++; const k = mkCore(ix.map(i=>rc.y[i])); s += k.S; v += k.V;
    for(let a=0; a<ix.length - 1; a++) for(let b=a+1; b<ix.length; b++){ const dt = pts[ix[b]].t - pts[ix[a]].t; if(dt > 0) sl.push((rc.s[ix[b]] - rc.s[ix[a]])/dt); }
  }
  if(used < 2) return null;
  const z = zOf(s, v);
  return {S:s, varS:v, z, p:S.normP2(z), seasons:used, slope:rc.nCen*2 <= pts.length && sl.length ? S.median(sl) : null};
};

/* ---- Kendall tests across correlated blocks (seasons of one site, or sites of a region) ---- */
// M: rows = years in order, columns = blocks; cells are a number, -Infinity (censored: one tie below every detection), or null (missing).
// S = sum of the blocks' Mann-Kendall S. Covariance between blocks g and h (Hirsch and Slack 1984; Dietz and Killeen 1981):
//   (K_gh + 4 * sum_j R_jg R_jh - n(n+1)^2) / 3, K_gh = sum over year pairs of sgn(dx_g * dx_h), R_jg = (n + 1 + sum_i sgn(x_jg - x_ig)) / 2,
// with sgn = 0 where a value is missing. Each block's own variance is its tie-corrected var(S). Returns S, the variance with and
// without the covariances, and p from the larger of the two, so the correction never makes the test more confident.
S.covKendall = M => {
  const n = M.length, c = n ? M[0].length : 0;
  if(n < 3 || c < 1) return null;
  const P = n*(n - 1)/2, sg = [], R = [], Sb = [], Vb = [];
  const sgn = (a, b) => (a == null || b == null) ? 0 : a > b ? 1 : a < b ? -1 : 0;
  for(let g=0; g<c; g++){
    const v = new Int8Array(P); let k = 0, s = 0;
    for(let i=0; i<n - 1; i++) for(let j=i+1; j<n; j++){ const x = sgn(M[j][g], M[i][g]); v[k++] = x; s += x; }
    sg.push(v); Sb.push(s);
    const r = new Float64Array(n); for(let j=0; j<n; j++){ let t = 0; for(let i=0; i<n; i++) t += sgn(M[j][g], M[i][g]); r[j] = (n + 1 + t)/2; } R.push(r);
    const col = []; for(let j=0; j<n; j++) if(M[j][g] != null) col.push(M[j][g]);
    Vb.push(col.length >= 2 ? mkCore(col).V : 0);
  }
  let S0 = 0, Vind = 0; for(let g=0; g<c; g++){ S0 += Sb[g]; Vind += Vb[g]; }
  let cov = 0;
  for(let g=0; g<c; g++) for(let h=g+1; h<c; h++){
    const a = sg[g], b = sg[h]; let K = 0; for(let k=0; k<P; k++) K += a[k]*b[k];
    let rr = 0; const ra = R[g], rb = R[h]; for(let j=0; j<n; j++) rr += ra[j]*rb[j];
    cov += 2*(K + 4*rr - n*(n + 1)*(n + 1))/3;
  }
  const Vcor = Vind + cov, V = Math.max(Vind, Vcor), z = zOf(S0, V);
  return {S:S0, varInd:Vind, varCor:Vcor, varS:V, z, p:S.normP2(z), pInd:S.normP2(zOf(S0, Vind)), blocks:c, years:n, blockS:Sb};
};

// regional Kendall test (Helsel and Frans 2006): sites as blocks, one value per site and year (median of detected, else the lowest
// limit), each site re-censored at its own highest limit; covariance between sites as in covKendall. series: [[{t, v, nd}...] per site]
S.regionalKendall = (series, cap) => {
  const cols = series.map(pts=>{
    const by = new Map(); for(const p of S.informative(pts, cap).items){ const y = Math.floor(p.t); (by.get(y) || by.set(y, []).get(y)).push(p); }
    const val = new Map(); for(const [y, a] of by){ const det = a.filter(p=>!p.nd); val.set(y, det.length ? {v:S.median(det.map(p=>p.v)), nd:false} : {v:Math.min(...a.map(p=>p.v)), nd:true}); }
    let L = null; for(const x of val.values()) if(x.nd && (L == null || x.v > L)) L = x.v;
    const out = new Map(); for(const [y, x] of val) out.set(y, (L != null && (x.nd || x.v < L)) ? -Infinity : x.v); return out;
  }).filter(m=>m.size >= 2);
  if(cols.length < 2) return null;
  let lo = Infinity, hi = -Infinity; for(const m of cols) for(const y of m.keys()){ if(y < lo) lo = y; if(y > hi) hi = y; }
  const M = []; for(let y=lo; y<=hi; y++){ const row = cols.map(m=>m.has(y) ? m.get(y) : null); if(row.some(v=>v != null)) M.push(row); }
  return S.covKendall(M);
};

/* ---- Kaplan-Meier for left-censored data ---- */
// obs: [{v, nd}]. Returns {cdf:[{x, F}] ascending over detected values, R (probability below the lowest detect, location unknown),
// q(p) -> {v, lt}, mean range [lo, hi]}. Flipping: a non-detect "< L" is at or below every detected value >= L.
S.kaplanMeier = obs => {
  const det = obs.filter(o=>!o.nd).map(o=>o.v), cen = obs.filter(o=>o.nd).map(o=>o.v);
  if(!det.length) return {n:obs.length, nCen:cen.length, cdf:[], R:1, q:()=>null, mean:null, allCensored:true};
  const dv = [...new Set(det)].sort((a, b)=>b - a);   // descending
  const ds = S.sorted(det), cs = S.sorted(cen);
  const atMost = (sorted, x) => { let lo = 0, hi = sorted.length; while(lo < hi){ const m = (lo + hi) >> 1; if(sorted[m] <= x) lo = m + 1; else hi = m; } return lo; };
  const below = (sorted, x) => { let lo = 0, hi = sorted.length; while(lo < hi){ const m = (lo + hi) >> 1; if(sorted[m] < x) lo = m + 1; else hi = m; } return lo; };
  let F = 1; const pts = [];
  for(const d of dv){
    pts.push({x:d, F});
    const e = atMost(ds, d) - below(ds, d);   // detects equal to d
    const nr = atMost(ds, d) + atMost(cs, d);   // detects <= d, plus non-detects with limit <= d
    F *= 1 - e/nr;
  }
  const R = Math.max(0, F); pts.reverse();
  const q = p => { if(p <= R + 1e-12) return {v:pts[0].x, lt:true}; for(const k of pts) if(k.F >= p - 1e-12) return {v:k.x, lt:false}; return {v:pts[pts.length-1].x, lt:false}; };
  let m = 0; for(let i=0; i<pts.length; i++){ const below = i ? pts[i-1].F : R; m += pts[i].x*(pts[i].F - below); }
  return {n:obs.length, nCen:cen.length, cdf:pts, R, q, mean:[m, m + R*pts[0].x], allCensored:false};
};

/* ---- group and correlation tests ---- */
// groups: [[{v, nd}...], ...] -> Kruskal-Wallis H (tie-corrected), df, p, with re-censoring at the highest limit of all groups
S.kruskal = (groups, cap) => {
  let mx = -Infinity; for(const x of groups) for(const it of x) if(!it.nd && it.v > mx) mx = it.v;
  if(cap != null && isFinite(cap)) mx = mx === -Infinity ? cap : Math.min(mx, cap);
  let dropped = 0;
  const g = groups.map(x=>{ if(mx === -Infinity) return x; const k = x.filter(it=>!(it.nd && it.v > mx)); dropped += x.length - k.length; return k; }).filter(x=>x.length);
  if(g.length < 2) return null;
  const all = [].concat(...g), rc = S.recensor(all), rk = S.ranks(rc.y), N = all.length;
  let h = 0, o = 0;
  for(const x of g){ let sr = 0; for(let i=0; i<x.length; i++) sr += rk.r[o + i]; o += x.length; h += sr*sr/x.length; }
  h = 12/(N*(N + 1))*h - 3*(N + 1);
  const tc = 1 - rk.ties.reduce((a, t)=>a + t*t*t - t, 0)/(N*N*N - N);
  if(tc <= 0) return {H:0, df:g.length - 1, p:1, N, L:rc.L, nCen:rc.nCen, nDrop:dropped};
  h /= tc;
  return {H:h, df:g.length - 1, p:S.chi2P(h, g.length - 1), N, L:rc.L, nCen:rc.nCen, nDrop:dropped};
};
// Spearman rank correlation of paired values; x and y: [{v, nd}] each re-censored at its own highest limit
S.spearman = (x0, y0, capY) => {
  const mxOf = a => { let m = -Infinity; for(const it of a) if(!it.nd && it.v > m) m = it.v; return m; }, hx = mxOf(x0);
  let hy = mxOf(y0); if(capY != null && isFinite(capY)) hy = hy === -Infinity ? capY : Math.min(hy, capY);
  const x = [], y = []; for(let i=0; i<x0.length; i++){ if((x0[i].nd && hx > -Infinity && x0[i].v > hx) || (y0[i].nd && hy > -Infinity && y0[i].v > hy)) continue; x.push(x0[i]); y.push(y0[i]); }
  const n = x.length; if(n < 4) return null;
  const rx = S.ranks(S.recensor(x).y).r, ry = S.ranks(S.recensor(y).y).r;
  const mx = rx.reduce((a, b)=>a + b, 0)/n, my = ry.reduce((a, b)=>a + b, 0)/n;
  let sxy = 0, sxx = 0, syy = 0; for(let i=0; i<n; i++){ const a = rx[i] - mx, b = ry[i] - my; sxy += a*b; sxx += a*a; syy += b*b; }
  if(!sxx || !syy) return {rho:0, p:1, n};
  const rho = sxy/Math.sqrt(sxx*syy), t = rho*Math.sqrt((n - 2)/Math.max(1e-300, 1 - rho*rho));
  return {rho, p:Math.abs(rho) >= 1 ? 0 : S.tP2(t, n - 2), n, nDrop:x0.length - n};
};
// box-plot numbers (values with non-detects at their limit)
S.box = v => {
  const s = S.sorted(v), n = s.length; if(!n) return null;
  const q1 = S.quantile(s, .25), med = S.quantile(s, .5), q3 = S.quantile(s, .75), iqr = q3 - q1;
  const loF = q1 - 1.5*iqr, hiF = q3 + 1.5*iqr; let lo = med, hi = med; const out = [];
  for(const x of s){ if(x < loF || x > hiF) out.push(x); else { if(x < lo) lo = x; if(x > hi) hi = x; } }
  return {n, q1, med, q3, lo, hi, out, min:s[0], max:s[n-1]};
};
// on a log axis: same, on log10 values, returned in original units
S.boxLog = v => { const b = S.box(v.filter(x=>x > 0).map(Math.log10)); if(!b) return null; const e = x=>Math.pow(10, x); return {n:b.n, q1:e(b.q1), med:e(b.med), q3:e(b.q3), lo:e(b.lo), hi:e(b.hi), out:b.out.map(e), min:e(b.min), max:e(b.max)}; };

root.WQStats = S;
if(typeof module !== 'undefined' && module.exports) module.exports = S;
})(typeof window !== 'undefined' ? window : globalThis);

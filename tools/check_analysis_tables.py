"""Recomputes the Analysis tab's tables from its own Samples CSV with pandas, scipy, lifelines and pymannkendall, and compares.
1) python3 tools/get_analysis_csvs.py URL COUNTY DIR   (Playwright + Chrome: loads major ions, arsenic, uranium, nitrate and fluoride for the county
   and saves samples.csv, trends_arsenic.csv, trends_nitrate.csv, nd.csv, geo_all.csv, cmp_arsenic_depth.csv, cmp_chloride_aq.csv)
2) python3 tools/check_analysis_tables.py DIR   (EPA standards; the page must be on the EPA standard)"""
import sys, os, numpy as np, pandas as pd, scipy.stats as st, pymannkendall as pmk, datetime as dt
from lifelines import KaplanMeierFitter
D = sys.argv[1]; S = pd.read_csv(os.path.join(D, 'samples.csv'), dtype={'site_id': str, 'date': str})
S['nd'] = S.censored.fillna('') == '<'
def decyear(d):
    try: y, m, dd = int(d[:4]), int(d[5:7]), int(d[8:10])
    except Exception: return int(d[:4]) + 0.5
    t0 = dt.datetime(y, 1, 1); t1 = dt.datetime(y + 1, 1, 1); x = dt.datetime(y, m, dd) + dt.timedelta(hours=12)
    return y + (x - t0).total_seconds()/(t1 - t0).total_seconds()
S['t'] = S.date.map(decyear)
fails = []; checks = 0
def close(name, a, b, tol=1e-6):
    global checks; checks += 1
    if pd.isna(a) and pd.isna(b): return
    if pd.isna(a) or pd.isna(b) or abs(float(a) - float(b)) > tol*max(1, abs(float(b))): fails.append((name, a, b))
def series(g):
    out = []
    for d, x in g.groupby('date'):
        det = x[~x.nd]
        out.append((x.t.iloc[0], det.value.median() if len(det) else x.value.min(), len(det) == 0))
    return sorted(out)
# ---- trends
for par, fn in [('Arsenic', 'trends_arsenic.csv'), ('Nitrate', 'trends_nitrate.csv')]:
    T = pd.read_csv(os.path.join(D, fn), dtype={'site_id': str}); ref = {}
    for sid, g in S[S.parameter == par].groupby('site_id'):
        ser = series(g)
        if len(ser) < 8 or ser[-1][0] - ser[0][0] < 5: continue
        t = np.array([a for a, _, _ in ser]); v = np.array([b for _, b, _ in ser]); nd = np.array([c for _, _, c in ser])
        if (~nd).any(): keep = ~(nd & (v > v[~nd].max())); t, v, nd = t[keep], v[keep], nd[keep]
        if len(v) < 8: continue
        L = v[nd].max() if nd.any() else None
        cen = (nd | (v < L)) if L is not None else np.zeros(len(v), bool)
        y = np.where(cen, -1e12, v); m = pmk.original_test(y); sv = np.where(cen, L if L is not None else 0, v)
        # Hamed-Rao factor (pymannkendall, on the values with censored ones at the limit), applied to var(S) of the censored ranks
        nns = max(1.0, pmk.hamed_rao_modification_test(sv).var_s/pmk.original_test(sv).var_s) if len(v) >= 4 and len(np.unique(sv)) > 1 else 1.0   # widens only; all equal: no correction
        var = m.var_s*nns; z = (m.s - np.sign(m.s))/np.sqrt(var) if m.s else 0.0; pz = 2*st.norm.sf(abs(z))
        ties = len(np.unique(y)) < len(y)
        if abs(nns - 1) < 1e-12 and not ties and len(v) <= 60: pz = st.kendalltau(t, y, method='exact').pvalue
        slope = st.theilslopes(sv, t).slope if cen.sum()*2 <= len(v) else np.nan
        ref[sid] = (len(ser), m.s, var, pz, slope, cen.sum(), nns)
    close(par + ' sites tested', len(T), len(ref), 0)
    for _, r in T.iterrows():
        x = ref.get(r.site_id)
        if x is None: fails.append((par + ' site not in reference', r.site_id)); continue
        close(par + ' n ' + r.site_id, r.sample_dates, x[0], 0); close(par + ' S ' + r.site_id, r.mann_kendall_S, x[1], 0); close(par + ' var ' + r.site_id, r.var_S, x[2])
        close(par + ' p ' + r.site_id, r.p_value, x[3], 1e-6); close(par + ' slope ' + r.site_id, r.sen_slope_per_year, x[4], 1e-6); close(par + ' censored ' + r.site_id, r.censored_after_recensoring, x[5], 0); close(par + ' inflation ' + r.site_id, r.variance_inflation_hamed_rao, x[6], 1e-9)
    # regional Kendall with covariance between sites (independent numpy version)
    if len(T) >= 2:
        cols = []
        for sid in T.site_id:
            g = S[(S.parameter == par) & (S.site_id == sid)]; ser = series(g)
            tt = np.array([a for a, _, _ in ser]); vv = np.array([b for _, b, _ in ser]); nn = np.array([c for _, _, c in ser])
            if (~nn).any(): keep = ~(nn & (vv > vv[~nn].max())); tt, vv, nn = tt[keep], vv[keep], nn[keep]
            yr = np.floor(tt).astype(int); val = {}
            for y in np.unique(yr):
                m_ = yr == y; det = vv[m_ & ~nn]; val[y] = (np.median(det), False) if len(det) else (vv[m_].min(), True)
            Ls = [x for x, c in val.values() if c]; L = max(Ls) if Ls else None
            col = {y: (-1e12 if (L is not None and (c or x < L)) else x) for y, (x, c) in val.items()}
            if len(col) >= 2: cols.append(col)
        ys = sorted({y for c in cols for y in c}); M = np.array([[c.get(y, np.nan) for c in cols] for y in range(ys[0], ys[-1] + 1)]); M = M[~np.all(np.isnan(M), axis=1)]
        n_, c_ = M.shape; sg = lambda a, b: 0 if (np.isnan(a) or np.isnan(b)) else np.sign(a - b)
        S0 = sum(sg(M[j, g], M[i, g]) for g in range(c_) for i in range(n_) for j in range(i+1, n_))
        Rk = [[(n_ + 1 + sum(sg(M[j, g], M[i, g]) for i in range(n_)))/2 for j in range(n_)] for g in range(c_)]
        Vi = sum(pmk.original_test(M[:, g][~np.isnan(M[:, g])]).var_s for g in range(c_))
        cv = sum(2*(sum(sg(M[j, g], M[i, g])*sg(M[j, h], M[i, h]) for i in range(n_) for j in range(i+1, n_)) + 4*sum(Rk[g][j]*Rk[h][j] for j in range(n_)) - n_*(n_+1)**2)/3 for g in range(c_) for h in range(g+1, c_))
        V = max(Vi, Vi + cv); z = (S0 - np.sign(S0))/np.sqrt(V) if S0 else 0
        close(par + ' regional S', T.regional_S.iloc[0], S0, 0); close(par + ' regional var', T.regional_var_correlated.iloc[0], V, 1e-9); close(par + ' regional p', T.regional_p_correlated.iloc[0], 2*st.norm.sf(abs(z)), 1e-9)
    q = st.false_discovery_control(T.p_value.values, method='bh')
    for (_, r), qq in zip(T.iterrows(), q): close(par + ' q ' + r.site_id, r.q_value_bh, qq, 1e-9)
# ---- non-detects and standards (EPA)
STD = {'Arsenic': .010, 'Uranium': .030, 'Nitrate': 10, 'Fluoride': 4.0, 'Total dissolved solids': 500, 'Sulfate': 250, 'Chloride': 250}
N = pd.read_csv(os.path.join(D, 'nd.csv'))
def kmq_ref(g, p):
    det = g[~g.nd]
    if not len(det): return 'all <'
    k = KaplanMeierFitter().fit_left_censoring(g.value.values, (~g.nd).values); cd = k.cumulative_density_.iloc[:, 0]
    xs = sorted(det.value.unique()); Fl = {x: float(cd[cd.index <= x + 1e-12].iloc[-1]) for x in xs}
    lowest = xs[0]; below = cd[cd.index < lowest - 1e-12]; R = float(below.iloc[-1]) if len(below) else 0.0
    if p <= R + 1e-12: return '<' + fmt(lowest)
    for x in xs:
        if Fl[x] >= p - 1e-12: return fmt(x)
def fmt(v):
    if v == 0: return '0'
    if abs(v) >= 1000: return f'{round(v):,}'
    s = float(f'{v:.3g}'); r = repr(s)
    if r.endswith('.0'): r = r[:-2]
    return r if 'e' not in r else np.format_float_positional(s, trim='-')
for _, r in N.iterrows():
    g = S[S.parameter == r.parameter]
    close('nd samples ' + r.parameter, r.samples, len(g), 0); close('nd sites ' + r.parameter, r.sites, g.site_id.nunique(), 0); close('nd count ' + r.parameter, r.non_detects, g.nd.sum(), 0)
    close('mean0 ' + r.parameter, r.mean_nd_0, np.where(g.nd, 0, g.value).mean()); close('meanhalf ' + r.parameter, r.mean_nd_half_limit, np.where(g.nd, g.value/2, g.value).mean()); close('mean1 ' + r.parameter, r.mean_nd_limit, g.value.mean())
    for col, p in [('km_median', .5), ('km_p90', .9)]:
        a, b = str(r[col]), kmq_ref(g, p); checks += 1
        num = lambda x: (x.startswith('<'), float(x.lstrip('<').replace(',', ''))) if x != 'all <' else (True, None)
        if num(a) != num(b): fails.append((col + ' ' + r.parameter, a, b))
    if r.parameter in STD:
        s = STD[r.parameter]; close('over ' + r.parameter, r.samples_over, ((~g.nd) & (g.value > s)).sum(), 0); close('undetermined ' + r.parameter, r.undetermined, (g.nd & (g.value > s)).sum(), 0)
        close('sites ever over ' + r.parameter, r.sites_ever_over, g[(~g.nd) & (g.value > s)].site_id.nunique(), 0)
        lat = 0
        for sid, gg in g.groupby('site_id'):
            ser = series(gg); t, v, nd = ser[-1]
            if not nd and v > s: lat += 1
        close('sites latest over ' + r.parameter, r.sites_latest_over, lat, 0)
# ---- geochemistry: complete analyses and formulas
G = pd.read_csv(os.path.join(D, 'geo_all.csv'), dtype={'site_id': str, 'date': str})
ions = {'Calcium': 'calcium', 'Magnesium': 'magnesium', 'Sodium': 'sodium', 'Potassium': 'potassium', 'Bicarbonate': 'bicarbonate', 'Carbonate': 'carbonate', 'Chloride': 'chloride', 'Sulfate': 'sulfate'}
I = S[S.parameter.isin(ions)].copy(); I['x'] = np.where(I.nd, 0, I.value)
W = I.groupby(['site_id', 'date', 'parameter']).x.median().unstack()
req = ['Calcium', 'Magnesium', 'Sodium', 'Bicarbonate', 'Chloride', 'Sulfate']; W = W.dropna(subset=req)
eq = {'Calcium': 20.04, 'Magnesium': 12.15, 'Sodium': 22.99, 'Potassium': 39.10, 'Bicarbonate': 61.02, 'Carbonate': 30.00, 'Chloride': 35.45, 'Sulfate': 48.03}
m = {k: W.get(k, pd.Series(0, index=W.index)).fillna(0)/e for k, e in eq.items()}
cat = m['Calcium'] + m['Magnesium'] + m['Sodium'] + m['Potassium']; an = m['Bicarbonate'] + m['Carbonate'] + m['Chloride'] + m['Sulfate']
cbe = 100*(cat - an)/(cat + an); ok = (cat > 0) & (an > 0)
close('geo analyses', len(G), int(ok.sum()), 0)
Gi = G.set_index(['site_id', 'date'])
common = Gi.index.intersection(cbe[ok].index)
close('geo matched analyses', len(common), int(ok.sum()), 0)
d = (Gi.loc[common, 'charge_balance_pct'] - cbe[ok].loc[common]).abs().max(); close('geo max CBE difference', d, 0, 1e-6)
# water type
pc = lambda a, b: 100*a/b
wt = []
for ix in common:
    ca, mg, nak = pc(m['Calcium'][ix], cat[ix]), pc(m['Magnesium'][ix], cat[ix]), pc(m['Sodium'][ix] + m['Potassium'][ix], cat[ix])
    al, cl, so = pc(m['Bicarbonate'][ix] + m['Carbonate'][ix], an[ix]), pc(m['Chloride'][ix], an[ix]), pc(m['Sulfate'][ix], an[ix])
    dc = 'Ca' if ca > 50 else 'Mg' if mg > 50 else 'Na' if nak > 50 else 'Mixed'; da = 'HCO₃' if al > 50 else 'SO₄' if so > 50 else 'Cl' if cl > 50 else 'Mixed'
    wt.append('Mixed' if dc == 'Mixed' and da == 'Mixed' else dc + '–' + da)
close('geo water type mismatches', int((Gi.loc[common, 'water_type'].values != np.array(wt)).sum()), 0, 0)
# ---- compare: Kruskal-Wallis on site medians
def site_median(g):
    v = sorted(zip(g.value, g.nd), key=lambda a: (a[0], -a[1])); n = len(v); h = n//2
    if n % 2: return v[h]
    a, b = v[h-1], v[h]
    if a[1] or b[1]: c = a if a[1] else b; return (c[0], True)
    return ((a[0] + b[0])/2, False)
def depth_class(x):
    if pd.isna(x) or x <= 0: return 'Depth not reported'
    return 'Under 100 ft' if x < 100 else '100–300 ft' if x < 300 else '300–600 ft' if x < 600 else '600–1,000 ft' if x < 1000 else '1,000 ft or more'
for par, fn, grp in [('Arsenic', 'cmp_arsenic_depth.csv', lambda g: depth_class(g.well_depth_ft.iloc[0])), ('Chloride', 'cmp_chloride_aq.csv', lambda g: g.aquifer.fillna('').iloc[0] or 'Outside mapped aquifers')]:
    Cc = pd.read_csv(os.path.join(D, fn)); rows = []
    for sid, g in S[S.parameter == par].groupby('site_id'):
        g = g.sort_values('t'); v, nd = site_median(g); rows.append((grp(g.iloc[[-1]]), v, nd))
    R = pd.DataFrame(rows, columns=['g', 'v', 'nd']); counts = R.g.value_counts(); keep = counts[counts >= 3].index
    R = R[R.g.isin(keep)]
    if (~R.nd).any(): R = R[~(R.nd & (R.v > R[~R.nd].v.max()))]
    L = R[R.nd].v.max() if R.nd.any() else None
    R['y'] = np.where(R.nd | (R.v < L), -1e12, R.v) if L is not None else R.v
    h = st.kruskal(*[x.y.values for _, x in R.groupby('g')])
    close(par + ' KW H', Cc.kruskal_H.iloc[0], h.statistic, 1e-9); close(par + ' KW p', Cc.kruskal_p.iloc[0], h.pvalue, 1e-6)
    for _, r in Cc.iterrows(): close(par + ' n ' + str(r.iloc[0]), r.n, counts.get(r.iloc[0], -1), 0)
    pf = os.path.join(D, fn.replace('cmp_', 'pairs_'))
    if os.path.exists(pf):
        import scikit_posthocs as sph
        R2 = R.copy(); R2['g'] = R2.g.astype(str); adj = sph.posthoc_dunn(R2, val_col='y', group_col='g', p_adjust='holm')
        for _, d in pd.read_csv(pf).iterrows(): close(par + ' dunn ' + str(d.group_a) + '/' + str(d.group_b), d.p_holm, adj.loc[str(d.group_a), str(d.group_b)], 1e-9)
print(f'{checks} checks, {len(fails)} failed')
for f in fails[:40]: print(f)

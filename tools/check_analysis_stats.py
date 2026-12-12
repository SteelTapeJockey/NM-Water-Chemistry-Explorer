"""Checks js/analysis-stats.js against scipy, lifelines and pymannkendall on random data.
python3 tools/check_analysis_stats.py      (needs node, numpy, scipy, lifelines, pymannkendall)"""
import json, subprocess, sys, os, numpy as np, scipy.stats as st, pymannkendall as pmk
from lifelines import KaplanMeierFitter
HERE = os.path.dirname(os.path.abspath(__file__)); JS = os.path.join(HERE, '..', 'js', 'analysis-stats.js')
rng = np.random.default_rng(7); cases = []
def js(calls):
    src = "const S=require(%r);const C=%s;const out=C.map(c=>{const f=c[0],a=c[1];if(f==='km'){const k=S.kaplanMeier(a);return {cdf:k.cdf,R:k.R,med:k.q(.5),mean:k.mean};}if(f==='mk'){return Array.isArray(a[0]) ? S.mannKendall(a[0],a[1],a[2],a[3]) : S.mannKendall(a);}if(f==='sk'){return S.seasonalKendall(a);}return S[f](...a);});console.log(JSON.stringify(out));" % (JS, json.dumps(calls))
    return json.loads(subprocess.run(['node', '-e', src], capture_output=True, text=True, check=True).stdout)
fails = []
def close(name, a, b, tol=1e-6):
    ok = (a is None and b is None) or (a is not None and b is not None and abs(a - b) <= tol*max(1, abs(b)))
    if not ok: fails.append((name, a, b))
# 1. distributions
calls, ref = [], []
for z in [0.1, 1, 1.96, 3, 5, 8]: calls.append(['normP2', [z]]); ref.append(2*st.norm.sf(z))
for x, df in [(0.5, 1), (3.84, 1), (10, 3), (30, 10), (100, 40)]: calls.append(['chi2P', [x, df]]); ref.append(st.chi2.sf(x, df))
for t, df in [(0.5, 3), (2.0, 10), (4.5, 30), (8, 100)]: calls.append(['tP2', [t, df]]); ref.append(2*st.t.sf(t, df))
for (c, a), r in zip(calls, js(calls)): pass
for (c, r0), r in zip(zip(calls, ref), js(calls)): close('%s%s' % (c[0], c[1]), r, r0, 2e-6)
# 2. Mann-Kendall, uncensored, with ties, real times
calls, refs = [], []
for k in range(25):
    n = int(rng.integers(6, 60)); t = np.sort(rng.uniform(1990, 2025, n)); y = np.round(rng.lognormal(0, .5, n) + rng.normal(0.02, .03)*(t - 1990), 1)
    calls.append(['mk', [{'t': float(a), 'v': float(b), 'nd': False} for a, b in zip(t, y)]]); refs.append((t, y))
for (t, y), r in zip(refs, js(calls)):
    m = pmk.original_test(y)   # index-based test; S, var and p do not depend on spacing
    close('mk S', r['S'], m.s); close('mk var', r['varS'], m.var_s); close('mk p', r['p'], m.p, 1e-5)
    close('mk tau-b', r['tau'], st.kendalltau(t, y).statistic)
    ts = st.theilslopes(y, t); close('sen slope', r['slope'], ts.slope); close('sen intercept', r['icpt'], ts.intercept, 1e-6); close('sen lower 95%', r['lo'], ts.low_slope); close('sen upper 95%', r['hi'], ts.high_slope)
# 3. Mann-Kendall with non-detects: compare with the same test on re-censored data done in numpy
calls, refs = [], []
for k in range(15):
    n = int(rng.integers(8, 40)); t = np.sort(rng.uniform(1990, 2025, n)); y = np.round(rng.lognormal(0, .7, n), 2)
    dl = rng.choice([0.5, 1.0, 2.0], n); nd = y < dl; v = np.where(nd, dl, y)
    if k % 4 == 0: nd[0] = True; v[0] = 999.0   # a limit above every detection (unit error)
    calls.append(['mk', [{'t': float(a), 'v': float(b), 'nd': bool(c)} for a, b, c in zip(t, v, nd)]]); refs.append((t, v, nd))
for (t, v, nd), r in zip(refs, js(calls)):
    if (~nd).any():
        keep = ~(nd & (v > v[~nd].max())); close('dropped', r['nDrop'], int((~keep).sum()), 0); t, v, nd = t[keep], v[keep], nd[keep]
    L = v[nd].max() if nd.any() else None
    yy = v.copy() if L is None else np.where(nd | (v < L), -1e9, v)
    m = pmk.original_test(yy); close('cen mk S', r['S'], m.s); close('cen mk var', r['varS'], m.var_s); close('cen mk p', r['p'], m.p, 1e-5)
    cen = (yy == -1e9).sum()
    if cen*2 <= len(v): close('cen sen', r['slope'], st.theilslopes(np.where(yy == -1e9, L, v), t).slope)
    else: close('cen sen not reported', r['slope'], None)
# 4. seasonal Kendall vs an independent numpy version (quarters)
def sk_ref(t, y):
    q = np.minimum(3, np.floor((t - np.floor(t))*4)); S = V = 0; used = 0
    for g in range(4):
        yy = y[q == g]
        if len(yy) < 2: continue
        used += 1; m = pmk.original_test(yy); S += m.s; V += m.var_s
    if used < 2: return None
    z = (S - np.sign(S))/np.sqrt(V) if S else 0; return S, V, 2*st.norm.sf(abs(z))
calls, refs = [], []
for k in range(15):
    n = int(rng.integers(10, 50)); t = np.sort(rng.uniform(1995, 2025, n)); y = np.round(rng.normal(10, 2, n) + .05*(t - 1995), 1)
    calls.append(['sk', [{'t': float(a), 'v': float(b), 'nd': False} for a, b in zip(t, y)]]); refs.append(sk_ref(t, y))
for ref, r in zip(refs, js(calls)):
    if ref is None: close('sk none', r, None); continue
    close('sk S', r['S'], ref[0]); close('sk var', r['varS'], ref[1]); close('sk p', r['p'], ref[2], 1e-5)
# 5. Kaplan-Meier vs lifelines left-censoring fit
calls, refs = [], []
for k in range(12):
    n = int(rng.integers(10, 80)); y = np.round(rng.lognormal(0, 1, n), 2); dl = rng.choice([0.3, 0.6, 1.0, 1.5], n); nd = y < dl; v = np.where(nd, dl, y)
    if nd.all(): continue
    calls.append(['km', [{'v': float(a), 'nd': bool(b)} for a, b in zip(v, nd)]]); refs.append((v, nd))
for (v, nd), r in zip(refs, js(calls)):
    kmf = KaplanMeierFitter().fit_left_censoring(v, ~nd); cd = kmf.cumulative_density_
    for p in r['cdf']:
        Fl = float(cd[cd.index <= p['x'] + 1e-12].iloc[-1, 0]); close('km F(%g)' % p['x'], p['F'], Fl, 1e-9)
    lowest = min(p['x'] for p in r['cdf']); Fbelow = cd[cd.index < lowest - 1e-12]; close('km R', r['R'], float(Fbelow.iloc[-1, 0]) if len(Fbelow) else 0.0, 1e-9)
# 6. Kruskal-Wallis and Spearman vs scipy (uncensored with ties; censored as one tie at the bottom)
calls, refs = [], []
for k in range(15):
    g = [np.round(rng.lognormal(m, .6, int(rng.integers(4, 30))), 1) for m in rng.uniform(0, 1, int(rng.integers(2, 6)))]
    cen = k % 3 == 0
    G = [[{'v': float(x), 'nd': bool(cen and x < 1.2)} for x in a] for a in g]
    if cen: G[0].append({'v': 999.0, 'nd': True})
    calls.append(['kruskal', [G]])
    allv = [o for a in G for o in a]; mx = max([o['v'] for o in allv if not o['nd']], default=None)
    G2 = [[o for o in a if not (mx is not None and o['nd'] and o['v'] > mx)] for a in G]; G2 = [a for a in G2 if a]
    allv = [o for a in G2 for o in a]; L = max([o['v'] for o in allv if o['nd']], default=None)
    refs.append([np.array([-1e9 if (L is not None and (o['nd'] or o['v'] < L)) else o['v'] for o in a]) for a in G2])
for ref, r in zip(refs, js(calls)):
    h = st.kruskal(*ref); close('kw H', r['H'], h.statistic, 1e-9); close('kw p', r['p'], h.pvalue, 1e-6)
calls, refs = [], []
for k in range(15):
    n = int(rng.integers(6, 120)); x = np.round(rng.normal(0, 1, n), 1); y = np.round(x*rng.uniform(-1, 1) + rng.normal(0, 1, n), 1)
    calls.append(['spearman', [[{'v': float(a), 'nd': False} for a in x], [{'v': float(b), 'nd': False} for b in y]]]); refs.append(st.spearmanr(x, y))
for ref, r in zip(refs, js(calls)): close('sp rho', r['rho'], ref.statistic, 1e-9); close('sp p', r['p'], ref.pvalue, 1e-6)
# 7. quantiles
calls, refs = [], []
for k in range(10):
    v = rng.lognormal(0, 1, int(rng.integers(1, 50))); 
    for p in [.1, .25, .5, .75, .9]: calls.append(['quantile', [sorted(v.tolist()), p]]); refs.append(np.quantile(v, p))
for ref, r in zip(refs, js(calls)): close('quantile', r, ref, 1e-12)
# 8. user cap: Kruskal-Wallis and Mann-Kendall with a cap equal the uncapped test on data without the non-detects above the cap
calls, refs = [], []
for k in range(10):
    g = [np.round(rng.lognormal(m, .8, int(rng.integers(6, 30))), 2) for m in rng.uniform(0, 1, 3)]
    G = [[{'v': float(x if x >= .8 else rng.choice([.8, 1.5, 3.0])), 'nd': bool(x < .8)} for x in a] for a in g]
    cap = 1.5; calls.append(['kruskal', [G, cap]]); calls.append(['kruskal', [[[o for o in a if not (o['nd'] and o['v'] > cap)] for a in G]]])
res = js(calls)
for i in range(0, len(res), 2):
    if res[i] is None and res[i+1] is None: continue
    close('cap kw H', res[i]['H'], res[i+1]['H'], 1e-12); close('cap kw p', res[i]['p'], res[i+1]['p'], 1e-12)
calls = []
for k in range(10):
    n = 20; t_ = np.sort(rng.uniform(1990, 2025, n)); y = np.round(rng.lognormal(0, .7, n), 2); dl = rng.choice([.5, 1.0, 2.0], n); nd = y < dl; v = np.where(nd, dl, y)
    P = [{'t': float(a), 'v': float(b), 'nd': bool(c)} for a, b, c in zip(t_, v, nd)]
    calls.append(['mk', [P, .05, 1.0]]); calls.append(['mk', [[o for o in P if not (o['nd'] and o['v'] > 1.0)], .05]])
res = js(calls)
for i in range(0, len(res), 2): close('cap mk S', res[i]['S'], res[i+1]['S'], 0); close('cap mk p', res[i]['p'], res[i+1]['p'], 1e-12)
# 9. Hamed-Rao vs pymannkendall (sequence data, autocorrelated)
calls, refs, ys = [], [], []
for k in range(25):
    n = int(rng.integers(12, 70)); e = np.zeros(n); phi = rng.choice([.7, -.6])
    for i in range(1, n): e[i] = phi*e[i-1] + rng.normal()
    y = np.round(10 + .03*np.arange(n) + e, 2); t_ = 2000 + np.arange(n)*0.5
    calls.append(['mk', [[{'t': float(a), 'v': float(b), 'nd': False} for a, b in zip(t_, y)], .05, None, {'serial': True}]]); refs.append(pmk.hamed_rao_modification_test(y)); ys.append(y)
for (ref, y), r in zip(zip(refs, ys), js(calls)):
    v0 = pmk.original_test(y).var_s; f = max(1.0, ref.var_s/v0); var = v0*f; s_ = ref.s; z = (s_ - np.sign(s_))/np.sqrt(var) if s_ else 0
    close('hamed-rao var', r['varS'], var, 1e-9); close('hamed-rao p', r['p'], 2*st.norm.sf(abs(z)), 1e-9)
# 10. exact p vs scipy kendalltau(method='exact') with no ties
calls, refs = [], []
for k in range(15):
    n = int(rng.integers(4, 40)); t_ = np.sort(rng.uniform(1990, 2025, n)); y = rng.normal(0, 1, n) + rng.uniform(-.1, .1)*(t_ - 1990)
    calls.append(['mk', [[{'t': float(a), 'v': float(b), 'nd': False} for a, b in zip(t_, y)], .05, None, {'exact': True}]]); refs.append(st.kendalltau(t_, y, method='exact').pvalue)
for ref, r in zip(refs, js(calls)): close('exact p', r['p'], ref, 1e-9)
# 11. Benjamini-Hochberg vs scipy, Holm vs statsmodels
from statsmodels.stats.multitest import multipletests
calls, refs = [], []
for k in range(10):
    pv = rng.uniform(0, 1, int(rng.integers(2, 60)))**3
    calls.append(['bh', [pv.tolist()]]); refs.append(st.false_discovery_control(pv, method='bh'))
    calls.append(['holm', [pv.tolist()]]); refs.append(multipletests(pv, method='holm')[1])
for ref, r in zip(refs, js(calls)):
    for a, b in zip(r, ref): close('multiple comparisons', a, b, 1e-12)
# 12. Dunn vs scikit-posthocs (Holm)
import scikit_posthocs as sp, pandas as pd
calls, refs = [], []
for k in range(10):
    g = [np.round(rng.lognormal(m, .6, int(rng.integers(4, 25))), 1) for m in rng.uniform(0, 1, int(rng.integers(3, 6)))]
    calls.append(['dunn', [[[{'v': float(x), 'nd': False} for x in a] for a in g]]])
    df = pd.DataFrame({'v': np.concatenate(g), 'g': np.concatenate([[i]*len(a) for i, a in enumerate(g)])}); refs.append((sp.posthoc_dunn(df, val_col='v', group_col='g', p_adjust='holm'), sp.posthoc_dunn(df, val_col='v', group_col='g')))
for (adj, raw), r in zip(refs, js(calls)):
    for d in r: close('dunn p', d['p'], raw.loc[d['a'], d['b']], 1e-9); close('dunn holm', d['padj'], adj.loc[d['a'], d['b']], 1e-9)
# 13. covariance across blocks: complete matrices vs pymannkendall correlated_multivariate_test; gaps vs an independent numpy version
def cov_ref(M):
    n, c = M.shape; sgn = lambda a, b: 0 if (np.isnan(a) or np.isnan(b)) else np.sign(a - b)
    Sg = [sum(sgn(M[j, g], M[i, g]) for i in range(n) for j in range(i+1, n)) for g in range(c)]
    Rk = [[(n + 1 + sum(sgn(M[j, g], M[i, g]) for i in range(n)))/2 for j in range(n)] for g in range(c)]
    var_ind = 0
    for g in range(c):
        col = M[:, g][~np.isnan(M[:, g])]
        var_ind += pmk.original_test(col).var_s if len(col) >= 2 else 0
    cov = 0
    for g in range(c):
        for h in range(g+1, c):
            K = sum(sgn(M[j, g], M[i, g])*sgn(M[j, h], M[i, h]) for i in range(n) for j in range(i+1, n))
            cov += 2*(K + 4*sum(Rk[g][j]*Rk[h][j] for j in range(n)) - n*(n+1)**2)/3
    return sum(Sg), var_ind, var_ind + cov
calls, refs = [], []
for k in range(12):
    n, c = int(rng.integers(5, 25)), int(rng.integers(2, 6)); common = rng.normal(0, 1, n)
    M = np.round(common[:, None]*rng.uniform(0, 1.5) + rng.normal(0, 1, (n, c)) + .05*np.arange(n)[:, None], 6)
    gaps = k % 2 == 1
    if gaps: M[rng.uniform(0, 1, M.shape) < .25] = np.nan
    calls.append(['covKendall', [[[None if np.isnan(v) else float(v) for v in row] for row in M]]])
    refs.append((cov_ref(M), None if gaps else pmk.correlated_multivariate_test(M)))
for (ref, pm), r in zip(refs, js(calls)):
    close('cov S', r['S'], ref[0], 0); close('cov var independent', r['varInd'], ref[1], 1e-9); close('cov var correlated', r['varCor'], ref[2], 1e-9)
    if pm is not None: close('cov vs pymannkendall S', r['S'], pm.s, 0); close('cov vs pymannkendall var', r['varCor'], pm.var_s, 1e-9)
    V = max(ref[1], ref[2]); z = (ref[0] - np.sign(ref[0]))/np.sqrt(V) if ref[0] else 0; close('cov p', r['p'], 2*st.norm.sf(abs(z)), 1e-9)
print('FAILED %d' % len(fails) if fails else 'all checks passed')
for f in fails[:30]: print(f)
sys.exit(1 if fails else 0)

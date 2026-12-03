"""Build data/wq-corrected.json: the API's well chemistry with the Chemistry Explorer's corrections applied.

    python tools/build_corrected_wq.py            (about 2-4 minutes; needs internet)

The other apps (Hydrograph, Drought, WeaverAPI, Geology) read this file from this site instead of the API's tables
nm_mcl_exceedance, nm_<analyte>_summary, nm_water_type and nm_ion_balance, so every app shows the same values:

  - nitrate as N: the API serves NMBGMR nitrate as NO3 (x 4.427) labelled mg/L; divided back here;
  - non-detects as 0 for every source: NMBGMR wells with non-detects are rebuilt from their time series, as the explorer does
    (the API counts NMBGMR non-detects at their reporting limit);
  - exceedances from the corrected latest values (primary MCLs and secondary standards, as the API counts them);
  - water type and charge balance only from major ions sampled on the same date (Ca, Mg, Na, HCO3, Cl and SO4 must share
    the date of the latest calcium; K and CO3 are used only when measured that day).

Rows mirror the API collections they replace (same property names), so an app swaps the source without other changes.
Upload data/wq-corrected.json after running. Rules: nm_water_methods.py (shared with the other apps).
"""
import datetime as dt
import json
import os
import sys
import time
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import nm_water_methods as M  # noqa: E402

OUT = os.path.join(os.path.dirname(HERE), "data", "wq-corrected.json")
ANALYTES = ["arsenic", "uranium", "nitrate", "fluoride", "tds", "sulfate", "chloride",
            "calcium", "magnesium", "sodium", "potassium", "bicarbonate", "carbonate"]
MCL_ANALYTES = ["arsenic", "chloride", "fluoride", "nitrate", "sulfate", "tds", "uranium"]   # as in nm_mcl_exceedance
SUMMARY_OUT = ["arsenic", "nitrate", "fluoride", "uranium", "sulfate", "chloride"]            # nm_<a>_summary rows written
PAGE = 10000


def features(coll, **params):
    q = {"f": "json", "limit": PAGE, "skipGeometry": "true", **params}
    first = None
    for a in range(3):
        first = M.api_get_json(f"/collections/{coll}/items?" + urllib.parse.urlencode(dict(q, offset=0)))
        if first.get("features"):
            break
        time.sleep(2 * (a + 1))
    feats = list(first.get("features") or [])
    total = first.get("numberMatched") or len(feats)
    off = len(feats)
    while feats and off < total:
        page = M.api_get_json(f"/collections/{coll}/items?" + urllib.parse.urlencode(dict(q, offset=off)))
        got = page.get("features") or []
        if not got:
            break
        feats += got
        off += len(got)
    return [f.get("properties") or {} for f in feats]


def to_mg(v, units):
    if v is None or v == "":
        return None
    try:
        v = float(v)
    except (TypeError, ValueError):
        return None
    u = str(units or "").lower()
    if u.startswith(("ug/l", "µg/l", "μg/l")):
        v *= 0.001
    return v


def main():
    t0 = time.time()
    wells = {}     # "SRC:ID" -> {"source","id","name","a":{analyte:{...}}}
    for a in ANALYTES:
        rows = features(f"nm_{a}_summary", properties="source,id,name,nrecords,min,max,mean,latest_value,latest_units,latest_date,earliest_date")
        for p in rows:
            k = f"{p.get('source')}:{p.get('id')}"
            w = wells.setdefault(k, {"source": p.get("source"), "id": str(p.get("id")), "name": p.get("name") or str(p.get("id")), "a": {}})
            nf = 1 / M.NO3_PER_N if a == "nitrate" and p.get("source") == "NMBGMR" else 1.0
            mg = (lambda x, u=p.get("latest_units"): None if to_mg(x, u) is None else to_mg(x, u) * nf)
            w["a"][a] = {"n": p.get("nrecords"), "min": mg(p.get("min")), "max": mg(p.get("max")), "mean": mg(p.get("mean")),
                         "last": mg(p.get("latest_value")), "d1": p.get("earliest_date"), "d2": p.get("latest_date"), "nd": 0}
        print(f"  {a}: {len(rows):,} wells ({time.time() - t0:.0f} s)")
    rebuilt = {}
    for a in ANALYTES:
        try:
            rows = features(f"nm_{a}_timeseries", source="NMBGMR", properties="id,parameter_value,qualifier,date_measured,conversion_factor")
        except RuntimeError as e:
            print(f"  {a}: no NMBGMR time series ({e})")
            continue
        by = {}
        for p in rows:
            d, pv = p.get("date_measured"), p.get("parameter_value")
            try:
                v = float(pv)
            except (TypeError, ValueError):
                continue
            if not d:
                continue
            cf = p.get("conversion_factor")
            if a == "nitrate" and cf is not None and abs(float(cf) - M.NO3_PER_N) < 0.01:
                v /= float(cf)
            nd = str(p.get("qualifier") or "").strip() in ("<", "&lt;")
            by.setdefault(str(p.get("id")), []).append((d, 0.0 if nd else v, nd))
        n = 0
        for wid, L in by.items():
            w = wells.get("NMBGMR:" + wid)
            x = w and w["a"].get(a)
            if not x or not any(r[2] for r in L):
                continue
            d2 = max(r[0] for r in L)
            last = None
            for r in L:            # the API takes the last row on the latest date
                if r[0] == d2:
                    last = r[1]
            vals = [r[1] for r in L]
            x.update({"n": len(L), "min": min(vals), "max": max(vals), "mean": sum(vals) / len(vals), "last": last,
                      "d1": min(r[0] for r in L), "d2": d2, "nd": sum(r[2] for r in L)})
            n += 1
        rebuilt[a] = n
        print(f"  {a}: {len(rows):,} NMBGMR rows, {n} wells rebuilt for non-detects ({time.time() - t0:.0f} s)")

    def r4(v):
        return None if v is None else float(f"{v:.6g}")

    cols = {}
    # analyte summaries
    for a in SUMMARY_OUT:
        rows = [[w["source"], w["id"], r4(w["a"][a]["last"]), w["a"][a]["d2"], r4(w["a"][a]["max"]), w["a"][a]["n"], w["a"][a]["nd"]]
                for w in wells.values() if a in w["a"] and w["a"][a]["last"] is not None]
        cols[f"nm_{a}_summary"] = {"fields": ["source", "id", "latest_value", "latest_date", "max", "nrecords", "nondetects"], "rows": rows}
    # exceedances from the corrected latest values
    mfields = ["source", "id", "any_exceedance", "exceedance_count", "primary_exceedance_count", "exceeded_analytes"]
    for a in MCL_ANALYTES:
        mfields += [a, a + "_date", a + "_exceeds"]
    mrows = []
    for w in wells.values():
        if not any(a in w["a"] and w["a"][a]["last"] is not None for a in MCL_ANALYTES):
            continue
        row, over, prim = [], [], 0
        for a in MCL_ANALYTES:
            x = w["a"].get(a)
            v = x["last"] if x else None
            # compared after rounding to the stored precision, so 44.27 mg/L as NO3 (10.0 as N) is not "over 10"
            ex = None if v is None else r4(v) > M.STANDARDS[a]["v"]
            if ex:
                over.append(a)
                prim += M.STANDARDS[a]["type"] == "primary"
            row += [r4(v), x["d2"] if x else None, ex]
        mrows.append([w["source"], w["id"], bool(over), len(over), prim, ",".join(over)] + row)
    cols["nm_mcl_exceedance"] = {"fields": mfields, "rows": mrows}
    # water type and charge balance from same-date major ions
    trows, brows = [], []
    eq = {"ca": 20.04, "mg": 12.15, "na": 22.99, "k": 39.10, "hco3": 61.02, "co3": 30.00, "cl": 35.45, "so4": 48.03}
    for w in wells.values():
        A = w["a"]
        if not any(k in A for k in ("calcium", "magnesium", "sodium", "bicarbonate", "chloride", "sulfate")):
            continue
        d0 = A.get("calcium", {}).get("d2")

        def g(k):
            x = A.get(k)
            return x["last"] if x and x["last"] is not None and x["d2"] == d0 else None
        ca, mg_, na, k_, hco3, co3, cl, so4 = (g(k) for k in ("calcium", "magnesium", "sodium", "potassium", "bicarbonate", "carbonate", "chloride", "sulfate"))
        wt, cbe = "insufficient", None
        if d0 and None not in (ca, mg_, na, hco3, cl, so4):
            m = {"ca": ca / eq["ca"], "mg": mg_ / eq["mg"], "nak": na / eq["na"] + (k_ or 0) / eq["k"],
                 "alk": hco3 / eq["hco3"] + (co3 or 0) / eq["co3"], "cl": cl / eq["cl"], "so4": so4 / eq["so4"]}
            cat, an = m["ca"] + m["mg"] + m["nak"], m["alk"] + m["cl"] + m["so4"]
            if cat > 0 and an > 0:
                cbe = (cat - an) / (cat + an) * 100
                dc = "Ca" if m["ca"] / cat > 0.5 else "Mg" if m["mg"] / cat > 0.5 else "Na+K" if m["nak"] / cat > 0.5 else "mixed"
                da = "HCO3" if m["alk"] / an > 0.5 else "SO4" if m["so4"] / an > 0.5 else "Cl" if m["cl"] / an > 0.5 else "mixed"
                wt = f"{dc}-{da}"
        trows.append([w["source"], w["id"], wt, None if cbe is None else round(cbe, 1), d0 if cbe is not None else None])
        brows.append([w["source"], w["id"], M.charge_balance_class(cbe), None if cbe is None else round(cbe, 1)])
    cols["nm_water_type"] = {"fields": ["source", "id", "water_type", "charge_balance_pct", "ion_date"], "rows": trows}
    cols["nm_ion_balance"] = {"fields": ["source", "id", "balance_class", "charge_balance_pct"], "rows": brows}

    out = {"version": 1, "methods": M.VERSION, "built": dt.datetime.now().strftime("%Y-%m-%d %H:%M"),
           "source": "NM Unified Water Data API (" + M.API_BASES[0] + "), corrected by the NM Water Chemistry Explorer",
           "notes": ["Nitrate is as N; the API's NMBGMR nitrate (as NO3) is divided by 4.427.",
                     "Non-detects count as 0 for every source; NMBGMR wells with non-detects are rebuilt from their time series.",
                     "Exceedances compare the latest value with primary MCLs (arsenic 0.010, uranium 0.030, nitrate 10 as N, fluoride 4 mg/L) "
                     "and secondary standards (TDS 500, sulfate 250, chloride 250 mg/L); any_exceedance counts both, as the API does.",
                     "Water type and charge balance use major ions only when they share a sample date."],
           "rebuilt_for_nondetects": rebuilt, "collections": cols}
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as fh:
        json.dump(out, fh, separators=(",", ":"))
    print(f"Wrote {OUT}: {os.path.getsize(OUT) / 1e6:.1f} MB, {len(wells):,} wells, {time.time() - t0:.0f} s")


if __name__ == "__main__":
    main()

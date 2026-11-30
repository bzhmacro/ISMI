"""
export_trim_data.py
===================

Export everything the trimmed-mean and CPI-to-PCE pages need into
``web/data/trim.json``.

Like the other two models, the website recomputes **client-side**: the payload
ships the raw seasonally adjusted category panels and the versioned weight
panels, and ``web/trim_worker.js`` (running ``web/trim_engine.js``, a
parity-tested port of ``src/ism/trim_engine.py``) re-trims the cross-section
whenever a control moves.  That is what makes the trim fractions, the weight
vintage and the category set *live* rather than a set of pre-baked lines.

Output schema (v1)::

    { "meta":   { schema, generated_utc, default_scope, scopes, ui, sources },
      "scopes": { "<key>": { label, tab, source_note, weight_note, notes, sa,
                             ppy, dates, categories, panel {inflation, weights},
                             weights_source, official, headline, baseline,
                             validation } },
      "cpipce": { dates, table, groups, bridge, notes } }

    python scripts/export_trim_data.py                 # everything
    python scripts/export_trim_data.py cpi45 pce       # selected scopes
    python scripts/export_trim_data.py --no-cpipce     # skip the bridge page

The CPI scopes self-fetch from the BLS flat files (no key, no daily cap); PCE
reads the panels already committed in ``web/data/ism.json`` unless ``BEA_API_KEY``
is set.  A scope that fails to build is skipped with a warning rather than
aborting the export -- the site hides any scope that is absent.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
import traceback
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

try:
    from dotenv import load_dotenv
    load_dotenv(ROOT / ".env")
except Exception:
    pass

from ism.cpi_pce import (aggregate, bridge_nowcast,  # noqa: E402
                         gap_decomposition, load_concordance)
from ism.decomp_pipeline import core_exclusions  # noqa: E402
from ism.ppi import (fetch_ppi_levels, group_regressors,  # noqa: E402
                     load_bridge_series as load_ppi_series, ppi_inflation)
from ism.trim_engine import (MEDIAN_CPI, TRIM10_JP, TRIM15_AU,  # noqa: E402
                             TRIM16_CPI, TRIM20_CA, TRIM_PCE, TrimConfig,
                             compute_trim)
from ism.trim_pipeline import (boc55_panel,  # noqa: E402
                               build_cleveland_panel,
                               build_cpi70_panel, build_pce_panel,
                               cross_section_conditioning, panel_from_web_data)
from ism.trim_validate import compare_to_official, official_series  # noqa: E402

OUT = ROOT / "web" / "data" / "trim.json"
ISM_JSON = ROOT / "web" / "data" / "ism.json"

PANEL_DP = 6          # decimals kept for the shipped panels
SERIES_DP = 4

#: ca55 before ca: the first scope of a country is the one its flag opens on.
ALL_SCOPES = ("cpi45", "cpi70", "pce", "uk", "ca55", "ca", "de", "fr", "it", "es", "jp",
              "au", "nz", "no", "se")
DEFAULT_SCOPES = ALL_SCOPES

TABS = {"cpi45": "US CPI (Cleveland cut)", "cpi70": "US CPI (70 strata)",
        "pce": "US PCE", "uk": "UK CPI", "ca55": "Canada CPI (Bank's 55 components)",
        "ca": "Canada CPI (119 classes)", "de": "Germany HICP",
        "fr": "France HICP", "it": "Italy HICP", "es": "Spain HICP",
        "jp": "Japan CPI", "au": "Australia CPI",
        "nz": "New Zealand CPI", "no": "Norway HICP", "se": "Sweden HICP"}

#: Label of a scope among its country's variants on the flag bar, where it
#: differs from the generic one (country_bar.js reads ``variant``).
VARIANTS = {"ca55": "Bank's 55 components", "ca": "119 classes"}

MEASURES = {"median": MEDIAN_CPI, "trim16": TRIM16_CPI, "trim_pce": TRIM_PCE,
            "trim20": TRIM20_CA, "trim10": TRIM10_JP, "trim15": TRIM15_AU}

#: Which preset a scope should land on when the reader switches to it -- the
#: one its own central bank publishes, so the "Published" read-out has
#: something in it.  Falls back to the first preset with an overlay.
DEFAULT_PRESET = {"cpi45": "trim16", "cpi70": "trim16", "pce": "trim_pce",
                  "ca55": "trim20", "ca": "trim20", "jp": "trim10", "au": "trim15",
                  #: no published counterpart, so there is nothing to match --
                  #: land on the most widely used cut rather than inheriting
                  #: whichever one the previous scope happened to be showing.
                  "uk": "trim16", "de": "trim16", "fr": "trim16",
                  "nz": "trim16", "no": "trim16", "se": "trim16",
                  "it": "trim16", "es": "trim16"}

UI = {
    "lower": {"min": 0, "max": 0.5, "step": 0.01, "default": 0.08},
    "upper": {"min": 0, "max": 0.5, "step": 0.01, "default": 0.08},
    "presets": {
        "median": {"lower": 0.5, "upper": 0.5,
                   "label": "Median (Cleveland)"},
        "trim16": {"lower": 0.08, "upper": 0.08,
                   "label": "16% trim (Cleveland)"},
        "trim_pce": {"lower": 0.24, "upper": 0.31,
                     "label": "24/31 trim (Dallas)"},
        "trim20": {"lower": 0.20, "upper": 0.20,
                   "label": "CPI-trim (Bank of Canada)"},
        "trim10": {"lower": 0.10, "upper": 0.10,
                   "label": "10% trim (Bank of Japan)"},
        "trim15": {"lower": 0.15, "upper": 0.15,
                   "label": "15% trim (ABS / RBA)"},
    },
    "sa_methods": ["none", "rolling", "dummy"],
    "weight_vintages": ["versioned", "latest", "first"],
    "horizons": [1, 3, 6, 12],
}

SOURCES = {
    "cleveland": "https://www.clevelandfed.org/indicators-and-data/median-cpi",
    "dallas": "https://www.dallasfed.org/research/pce",
    "bls_flat": "https://download.bls.gov/pub/time.series/cu/",
    "bls_ri": "https://www.bls.gov/cpi/tables/relative-importance/home.htm",
    "statcan": "https://www150.statcan.gc.ca/t1/tbl1/en/tv.action?pid=1810025601",
    "boc": "https://www.bankofcanada.ca/rates/indicators/key-variables/"
           "key-inflation-indicators-and-the-target-range/",
    "boj": "https://www.boj.or.jp/en/research/research_data/cpi/index.htm",
    "abs": "https://www.abs.gov.au/statistics/economy/price-indexes-and-inflation/consumer-price-index-australia",
}


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------
def _round(v, dp):
    if v is None:
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return None if not np.isfinite(f) else round(f, dp)


def _series(s: pd.Series, index: pd.Index, dp: int = SERIES_DP) -> list:
    s = s.reindex(index)
    return [_round(v, dp) for v in s.to_numpy()]


def _panel(df: pd.DataFrame, index: pd.Index, keys: list[str], dp: int) -> list[list]:
    df = df.reindex(index=index, columns=keys)
    return [[_round(v, dp) for v in df[k].to_numpy()] for k in keys]


def _dates(index: pd.Index) -> list[str]:
    return [d.strftime("%Y-%m") for d in pd.DatetimeIndex(index)]


def load_ism_payload() -> dict:
    if not ISM_JSON.exists():
        raise SystemExit(f"{ISM_JSON} not found; run scripts/export_web_data.py first")
    return json.loads(ISM_JSON.read_text())


# ---------------------------------------------------------------------------
# scopes
# ---------------------------------------------------------------------------
def build_panel(scope: str, ism_payload: dict, force: bool = False):
    if scope == "cpi45":
        return build_cleveland_panel(force=force)
    if scope == "cpi70":
        return build_cpi70_panel(force=force)
    if scope == "pce":
        def _from_web():
            base = panel_from_web_data(ism_payload, "pce", sa="none")
            return build_pce_panel(inflation_panel=base.inflation,
                                   weights=base.weights, labels=base.labels)
        if not os.environ.get("BEA_API_KEY"):
            return _from_web()
        # With a key we refresh from BEA directly, but never at the cost of the
        # page: a failed or thin fetch falls back to the panel already committed
        # in web/data/ism.json.  An empty PCE scope does not just blank one tab
        # -- it silently breaks the CPI-to-PCE identity, which is much harder to
        # notice than a warning here.
        try:
            return build_pce_panel(force=force)
        except Exception as exc:                        # noqa: BLE001
            print(f"[export_trim] pce: live BEA build failed ({exc})")
            print("[export_trim] pce: falling back to the panel in "
                  "web/data/ism.json")
            return _from_web()
    if scope == "ca55":
        return boc55_panel(panel_from_web_data(ism_payload, "ca"))
    return panel_from_web_data(ism_payload, scope)


def headline_for(scope: str, ism_payload: dict, index: pd.Index):
    """The published 12-month rate to draw behind the trimmed mean."""
    backbone = {"cpi45": "cpi", "cpi70": "cpi", "ca55": "ca"}.get(scope, scope)
    block = (ism_payload.get("backbones") or {}).get(backbone)
    if not block:
        return None
    idx = pd.to_datetime([d + "-01" for d in block["dates"]])
    s = pd.Series(block["headline"]["series"], index=idx, dtype=float)
    out = {"label": block["headline"].get("label", "headline inflation (12m, %)"),
           "series": _series(s, index)}
    if block.get("flash"):                 # preliminary print (see ism.flash)
        out["flash"] = block["flash"]
    return out


def official_for(scope: str, official: dict, index: pd.Index):
    """The published limited-influence series that belong on this scope's chart."""
    out = {}
    if scope.startswith("cpi"):
        cle = official.get("cleveland")
        if cle is not None:
            out["median"] = {
                "label": "Cleveland Fed median CPI",
                "rate": _series(cle["median_saar"], index),
                "yoy": _series(cle["median_yoy"], index),
            }
            out["trim16"] = {
                "label": "Cleveland Fed 16% trimmed-mean CPI",
                "rate": _series(cle["trim16_saar"], index),
                "yoy": _series(cle["trim16_yoy"], index),
            }
    if scope == "pce":
        dal = official.get("dallas")
        if dal is not None:
            out["trim_pce"] = {
                "label": "Dallas Fed trimmed mean PCE",
                "rate": _series(dal["m1"], index),
                "yoy": _series(dal["m12"], index),
            }
    if scope in ("ca", "ca55"):
        sc = official.get("statcan")
        if sc is not None:
            out["median"] = {
                "label": "Bank of Canada CPI-median",
                "rate": _series(sc["median_saar"], index),
                "yoy": _series(sc["median_yoy"], index),
            }
            out["trim20"] = {
                "label": "Bank of Canada CPI-trim",
                "rate": _series(sc["trim_saar"], index),
                "yoy": _series(sc["trim_yoy"], index),
            }
    if scope == "jp":
        bj = official.get("boj")
        if bj is not None:
            # The Bank publishes year-over-year rates only, and builds them from
            # the twelve-month cross-section rather than the monthly one, so
            # there is deliberately no 1-month line to draw.
            out["median"] = {
                "label": "Bank of Japan weighted median",
                "rate": None, "yoy": _series(bj["median_yoy"], index),
            }
            out["trim10"] = {
                "label": "Bank of Japan 10% trimmed mean",
                "rate": None, "yoy": _series(bj["trim10_yoy"], index),
            }
    if scope == "au":
        ab = official.get("abs")
        if ab is not None:
            out["median"] = {
                "label": "ABS weighted median (RBA)",
                "rate": _series(ab["median_saar"], index),
                "yoy": _series(ab["median_yoy"], index),
            }
            out["trim15"] = {
                "label": "ABS trimmed mean (RBA)",
                "rate": _series(ab["trim_saar"], index),
                "yoy": _series(ab["trim_yoy"], index),
            }
    return out


def export_scope(scope: str, panel, official: dict, ism_payload: dict) -> dict:
    index = panel.inflation.index
    keys = list(panel.inflation.columns)
    groups = {}
    if scope == "cpi45":
        from ism.trim_pipeline import load_cleveland_components
        comp = load_cleveland_components()
        groups = dict(zip(comp["key"], comp["group"]))

    block = {
        "label": panel.label,
        "tab": TABS.get(scope, scope),
        **({"variant": VARIANTS[scope]} if scope in VARIANTS else {}),
        "source_note": panel.source_note,
        "weight_note": panel.weight_note,
        "notes": list(panel.notes),
        "sa": panel.sa,
        "ppy": panel.periods_per_year,
        "n_categories": len(keys),
        "dates": _dates(index),
        "categories": [{"key": k, "label": panel.labels.get(k, k),
                        "group": groups.get(k, "")} for k in keys],
        "panel": {
            "inflation": _panel(panel.inflation, index, keys, PANEL_DP),
            "weights": _panel(panel.weights, index, keys, 8),
        },
    }
    if panel.weights_source is not None:
        block["weights_source"] = list(panel.weights_source.reindex(index)
                                       .fillna("").astype(str))

    cond = cross_section_conditioning(panel, lower=UI["lower"]["default"],
                                      upper=UI["upper"]["default"])
    if cond:
        block["conditioning"] = {
            k: (_round(v, 2) if isinstance(v, float) else v)
            for k, v in cond.items() if k not in ("tail_components", "biggest")}
        block["conditioning"]["tail_components"] = {
            k: _round(v, 1) for k, v in cond["tail_components"].items()}
        block["conditioning"]["biggest"] = dict(
            cond["biggest"], weight=_round(cond["biggest"]["weight"], 2))

    block["default_preset"] = DEFAULT_PRESET.get(scope)

    head = headline_for(scope, ism_payload, index)
    if head:
        block["headline"] = head
    block["official"] = official_for(scope, official, index)

    # One precomputed combo per measure, for an instant first paint before the
    # worker has booted.
    baseline = {}
    for name, base in MEASURES.items():
        cfg = TrimConfig(lower=base.lower, upper=base.upper, sa=panel.sa,
                         sa_window=10 * panel.periods_per_year,
                         periods_per_year=panel.periods_per_year)
        res = compute_trim(panel.inflation, panel.weights, cfg)
        baseline[name] = {"lower": base.lower, "upper": base.upper,
                          "rate": _series(res.rate, index),
                          "yoy": _series(res.yoy, index),
                          "n": [int(v) for v in res.n_categories.reindex(index)
                                .fillna(0).to_numpy()]}
    block["baseline"] = baseline

    rep = compare_to_official(panel, MEASURES, official)
    block["validation"] = ([] if rep.empty else
                           [{k: (_round(v, 4) if isinstance(v, float) else v)
                             for k, v in row.items()}
                            for row in rep.to_dict("records")])
    return block


# ---------------------------------------------------------------------------
# the CPI -> PCE page
# ---------------------------------------------------------------------------
def export_cpipce(panels: dict, ism_payload: dict, force: bool = False) -> dict | None:
    """The CPI-to-PCE page: the gap identity, the PPI inputs, and the forecast.

    The forecast is the point of the page.  CPI and PPI for a month are
    published about two weeks before the PCE, so the bridge is run over the
    CPI's own index and the months with no published PCE come out as estimates.
    Both headline and core are exported, because core is what the Fed targets.
    """
    cpi = panels.get("cpi70") or panels.get("cpi45")
    pce = panels.get("pce")
    if cpi is None or pce is None:
        print("[export_trim] cpipce: needs a CPI scope and PCE; skipped")
        return None
    # A panel that built but came back empty is worse than one that did not
    # build: the identity below still "closes" to some large number and the
    # page ships nulls.  Refuse it explicitly.
    if pce.inflation.shape[1] == 0 or cpi.inflation.shape[1] == 0:
        print(f"[export_trim] cpipce: the CPI scope has "
              f"{cpi.inflation.shape[1]} categories and PCE has "
              f"{pce.inflation.shape[1]}; skipped rather than exporting an "
              "empty bridge")
        return None

    block = ism_payload["backbones"]["pce"]
    pce_pub = pd.Series(block["headline"]["series"],
                        index=pd.to_datetime([d + "-01" for d in block["dates"]]),
                        dtype=float)

    conc = load_concordance()
    gap = gap_decomposition(cpi.inflation, cpi.weights, pce.inflation,
                            pce.weights, conc=conc, pce_published=pce_pub)
    err = gap.check()
    print(f"[export_trim] cpipce: identity closes to {err:.2e}")
    if err > 1e-6:
        print("[export_trim] WARNING the decomposition identity does not close")

    # -- the producer-price inputs ------------------------------------------
    ppi_levels = ppi_infl = None
    ppi_groups: dict = {}
    ppi_meta = load_ppi_series()
    try:
        ppi_levels = fetch_ppi_levels(ppi_meta, force=force)
        # "rolling" month effects use no future data and, measured against the
        # full-sample alternative, also forecast slightly better.
        ppi_infl = ppi_inflation(ppi_levels, sa="rolling")
        ppi_groups = group_regressors(ppi_infl, ppi_meta)
        print(f"[export_trim] cpipce: {ppi_infl.shape[1]} PPI inputs covering "
              f"{len(ppi_groups)} groups, through {ppi_infl.dropna(how='all').index[-1]:%Y-%m}")
    except Exception as exc:
        print(f"[export_trim] cpipce: PPI unavailable ({exc}); the bridge falls "
              "back to CPI only")

    # -- the bridge, headline and core --------------------------------------
    bridges = {}
    for scope_name, excl in (("headline", None), ("core", core_exclusions())):
        bridges[scope_name] = bridge_nowcast(
            cpi.inflation, cpi.weights, pce.inflation, pce.weights, conc=conc,
            ppi=ppi_infl, ppi_groups=ppi_groups, exclude=excl, scope=scope_name)
        b = bridges[scope_name]
        if len(b.forecast):
            f = b.forecast.iloc[-1]
            print(f"[export_trim] cpipce: {scope_name} forecast "
                  f"{b.forecast.index[-1]:%Y-%m}  m/m {f['mom']:+.3f}%  "
                  f"y/y {f['yoy']:.2f}%  +/-{f['se']:.3f}pp  "
                  f"(recent RMSE {b.se:.4f}, full sample {b.rmse:.4f})")
        else:
            act = b.monthly["actual"].dropna()
            if len(act):
                m = act.index[-1]
                est = b.monthly["implied"].get(m)
                miss = ("" if est is None or pd.isna(est)
                        else f"  estimate was {est:+.3f}%, miss "
                             f"{est - act.iloc[-1]:+.3f}pp")
                print(f"[export_trim] cpipce: {scope_name} has no pending month "
                      f"(PCE is as current as CPI); showing {m:%Y-%m} "
                      f"actual {act.iloc[-1]:+.3f}%{miss}")
            else:
                print(f"[export_trim] cpipce: {scope_name} has no pending month "
                      "and no published month either")

    # The index spans the CPI, so it now reaches past the last published PCE.
    index = bridges["headline"].monthly.index
    table = gap.table.reindex(index)
    cols = ["cpi", "pce", "gap"] + list(gap.COMPONENTS) + ["ccpi_proxy"]

    # monthly aggregates, so the page can show m/m beside y/y everywhere
    cpi_mom = aggregate(gap.group_cpi, gap.weights_cpi).reindex(index)
    pce_mom = aggregate(gap.group_pce, gap.weights_pce).reindex(index)

    lab_cpi = (conc[conc.gauge == "cpi"].groupby("group")["label"]
               .apply(lambda s: "; ".join(s.head(4))).to_dict())
    lab_pce = (conc[conc.gauge == "pce"].groupby("group")["label"]
               .apply(lambda s: "; ".join(s.head(4))).to_dict())

    last_w_cpi = gap.weights_cpi.reindex(index).ffill().iloc[-1]
    last_w_pce = gap.weights_pce.reindex(index).ffill().iloc[-1]
    # the UNIVARIATE CPI slope: "how much of a 1pp CPI move turns up in PCE".
    # Not the model's CPI coefficient, which once PPI is in the regression is a
    # partial slope holding producer prices fixed -- a different number, and for
    # a group with no CPI side not a CPI slope at all.
    slopes = bridges["headline"].cpi_slope.reindex(index).ffill()
    last_slope = slopes.iloc[-1] if len(slopes) else pd.Series(dtype=float)
    ppi_by_group = {g: [ppi_meta.loc[ppi_meta.label == c, "label"].iat[0]
                        for c in cols_] for g, cols_ in ppi_groups.items()}

    groups = []
    for g in sorted(set(gap.group_cpi.columns) | set(gap.group_pce.columns)):
        c_mom = gap.group_cpi[g].reindex(index) if g in gap.group_cpi else None
        p_mom = gap.group_pce[g].reindex(index) if g in gap.group_pce else None
        groups.append({
            "group": g,
            "role": "common" if g in gap.common else "scope",
            "cpi_members": lab_cpi.get(g, ""),
            "pce_members": lab_pce.get(g, ""),
            "w_cpi": _round(100 * last_w_cpi.get(g, np.nan), 3),
            "w_pce": _round(100 * last_w_pce.get(g, np.nan), 3),
            "slope": _round(last_slope.get(g, np.nan), 3),
            "ppi": ppi_by_group.get(g, []),
            "cpi_mom": _series(c_mom, index) if c_mom is not None else None,
            "pce_mom": _series(p_mom, index) if p_mom is not None else None,
            "cpi_yoy": _series(c_mom.rolling(12, min_periods=12).sum(), index)
                       if c_mom is not None else None,
            "pce_yoy": _series(p_mom.rolling(12, min_periods=12).sum(), index)
                       if p_mom is not None else None,
        })

    def _bridge_block(b):
        out = {
            "rmse": _round(b.rmse, 4),
            "se": _round(b.se, 4),
            "se_window": b.se_window,
            "monthly": {"implied": _series(b.monthly["implied"], index),
                        "actual": _series(b.monthly["actual"], index)},
            "yoy": {"implied": _series(b.yoy["implied"], index),
                    "actual": _series(b.yoy["actual"], index)},
            "contributions": ([] if b.contributions.empty else
                              [{"group": r["group"], "role": r["role"],
                                "inputs": r["inputs"],
                                "implied_rate": _round(r["implied_rate"], 4),
                                "weight": _round(r["weight"], 5),
                                "contribution": _round(r["contribution"], 5)}
                               for r in b.contributions.to_dict("records")]),
            "contributions_month": b.contributions.attrs.get("month"),
            "contributions_is_forecast": bool(b.contributions.attrs.get("is_forecast")),
        }
        # The last published month, with what the bridge itself said about it
        # BEFORE it was published.  Every month of ``implied`` is fitted on a
        # window that excludes the month it predicts, so this pair is a real
        # out-of-sample estimate against the print that followed -- and it is
        # what the page shows in the fortnight after a PCE release, when there
        # is no pending month left to nowcast.
        act = b.monthly["actual"].dropna()
        last = act.index[-1] if len(act) else None
        out["last_published"] = {
            "month": last.strftime("%Y-%m") if last is not None else None,
            "mom": _round(act.iloc[-1], 4) if len(act) else None,
            "yoy": _round(b.yoy["actual"].dropna().iloc[-1], 4)
                   if b.yoy["actual"].notna().any() else None,
            "implied_mom": (_round(b.monthly["implied"].get(last), 4)
                            if last is not None else None),
            # `yoy["own"]`, not `yoy["implied"]`: for a published month the
            # latter IS the published rate (the splice only fills gaps), which
            # would score the model against itself and always show a zero miss.
            "implied_yoy": (_round(b.yoy["own"].get(last), 4)
                            if last is not None else None),
        }
        if len(b.forecast):
            f = b.forecast.iloc[-1]
            out["forecast"] = {
                "month": b.forecast.index[-1].strftime("%Y-%m"),
                "mom": _round(f["mom"], 4), "yoy": _round(f["yoy"], 4),
                "se": _round(f["se"], 4), "basis": f["basis"],
                "n_months": int(len(b.forecast)),
            }
        else:
            out["forecast"] = None
        return out

    ppi_block = None
    if ppi_infl is not None and not ppi_infl.empty:
        notes = dict(zip(ppi_meta["label"], ppi_meta["note"].fillna("")))
        gmap = {}
        for row in ppi_meta.itertuples():
            gmap[row.label] = row.group
        ppi_block = {
            "sa": "rolling",
            "series": [{
                "label": c, "group": gmap.get(c, ""), "note": notes.get(c, ""),
                "mom": _series(ppi_infl[c], index),
                "yoy": _series(ppi_infl[c].rolling(12, min_periods=12).sum(), index),
            } for c in ppi_infl.columns],
            "last_month": ppi_infl.dropna(how="all").index[-1].strftime("%Y-%m"),
        }

    cpi_agg = cpi_mom.dropna()
    return {
        "dates": _dates(index),
        "table": {c: _series(table[c], index, 5) for c in cols},
        "components": list(gap.COMPONENTS),
        "mom": {"cpi": _series(cpi_mom, index), "pce": _series(pce_mom, index)},
        "groups": groups,
        "bridge": {"window": bridges["headline"].window,
                   "inputs": bridges["headline"].inputs,
                   "scopes": {k: _bridge_block(v) for k, v in bridges.items()},
                   "default_scope": "core"},
        "ppi": ppi_block,
        "cpi_latest": {
            "month": cpi_agg.index[-1].strftime("%Y-%m") if len(cpi_agg) else None,
            "mom": _round(cpi_agg.iloc[-1], 4) if len(cpi_agg) else None,
            "yoy": _round(table["cpi"].dropna().iloc[-1], 4)
                   if table["cpi"].notna().any() else None,
        },
        "notes": list(gap.notes),
        "cpi_scope": cpi.key,
    }


# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------
def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("scopes", nargs="*", default=list(DEFAULT_SCOPES),
                    help=f"scopes to export (default: {' '.join(DEFAULT_SCOPES)}; "
                         f"available: {' '.join(ALL_SCOPES)})")
    ap.add_argument("--no-cpipce", action="store_true",
                    help="skip the CPI-to-PCE page")
    ap.add_argument("--force", action="store_true", help="bypass download caches")
    ap.add_argument("--out", type=Path, default=OUT)
    args = ap.parse_args()

    ism_payload = load_ism_payload()
    official = official_series(force=args.force)

    panels, scopes = {}, {}
    for scope in args.scopes:
        try:
            panel = build_panel(scope, ism_payload, force=args.force)
            panels[scope] = panel
            scopes[scope] = export_scope(scope, panel, official, ism_payload)
            v = scopes[scope]["validation"]
            best = ", ".join(f"{r['measure']}/{r['horizon']} corr {r['corr']:.3f}"
                             for r in v) or "no published counterpart"
            print(f"[export_trim] {scope}: {panel.n_categories} categories, "
                  f"{scopes[scope]['dates'][0]}..{scopes[scope]['dates'][-1]} "
                  f"({best})")
        except Exception as exc:
            print(f"[export_trim] {scope}: SKIPPED ({exc})")
            traceback.print_exc(limit=2)

    if not scopes:
        raise SystemExit("[export_trim] no scope built; nothing written")

    payload = {
        "meta": {
            "schema": 1,
            "generated_utc": dt.datetime.now(dt.timezone.utc).isoformat(),
            "default_scope": "cpi45" if "cpi45" in scopes else list(scopes)[0],
            "scopes": list(scopes),
            "ui": UI,
            "sources": SOURCES,
        },
        "scopes": scopes,
    }

    if not args.no_cpipce:
        cpipce = export_cpipce(panels, ism_payload, force=args.force)
        if cpipce:
            payload["cpipce"] = cpipce

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(payload, separators=(",", ":")))
    mb = args.out.stat().st_size / 1e6
    print(f"[export_trim] wrote {args.out} ({mb:.1f} MB, "
          f"{len(scopes)} scopes{', + cpipce' if 'cpipce' in payload else ''})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

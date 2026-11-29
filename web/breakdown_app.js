/* breakdown_app.js — Inflation Breakdown: what the headline is made of, and
   how much of it the benchmark saw coming.
   ===========================================================================

   Three questions, three charts:

     1. What are the major components?   Stacked contributions by BLS major
                                          group, through time.
     2. Who are the major contributors?   Ranked categories for the selected
                                          month.
     3. What is a surprise?               The part of each contribution that
                                          deviates from the category's own
                                          rolling AR(p) forecast.

   GROUPS COME FROM THE KEY, NOT FROM A MAPPING I INVENTED
   -------------------------------------------------------
   Four of the seven gauges encode their official taxonomy in the category code
   that ism.json already ships, so the grouping is a fact about the data rather
   than a judgement call:

     cpi    BLS item strata — the major expenditure group is the THIRD
            character: SEF* food & beverages, SEH* housing, SEA* apparel,
            SET* transportation, SEM* medical care, SER* recreation,
            SEE* education & communication, SEG* other goods & services.
     uk     ONS MM23 COICOP classes, dotted: "04.1" -> division 04.
     HICP   Eurostat ECOICOP v2 (COICOP 2018) leaves: "CP0116" -> division 01
            (ea, fr, de, it, es, no, se).

   pce, jp and ca do NOT encode a parent in the key — they are flat codes
   (DNEAR, 0021, P40) — so the exporter ships the parent as `category.group`:
   BEA's 16 major product types for PCE (NIPA Table 2.4.5, from the BEA
   SeriesRegister parent chain, pinned in config/pce_categories.csv), Japan's
   major group (大分類) from the e-Stat cat01 tree (jp_pipeline.jp_major_group)
   and Canada's StatCan major component (config/ca_cpi_categories.csv).

   HONESTY ABOUT THE TOTAL
   -----------------------
   The stacked bars sum to the sum of category contributions, which is NOT the
   published headline: 12-month inflation compounds while summed monthly
   contributions are linear, and the panel's renormalised weights are not the
   official relative importances. The readout reports both and the gap between
   them instead of quietly presenting one as the other. */
"use strict";

(() => {
  const $ = (id) => document.getElementById(id);

  // Taxonomy (BLS / COICOP 1999 / COICOP 2018, per-gauge specs), spending
  // themes and their colours live in category_colours.js, shared with the
  // other pages so a category is the same colour everywhere.
  const CC = window.CategoryColours;
  const { GAUGES, colouredTicks } = CC;

  // HICP special aggregates: an alternative grouping for the HICP gauges. The
  // exporter tags each category with `agg` (ism.eurostat.special_aggregate);
  // it is also the only grouping a flash print can be split by.
  const AGG = { FOOD: "Food, alcohol & tobacco", NRG: "Energy",
                IGD_NNRG: "Non-energy industrial goods", SERV: "Services" };
  const AGG_COLOURS = ["#7FB069", "#F2B134", "#9FA8FF", "#2AA695"];  // food / energy / goods / services

  const PLOT_BG = "#161D2C", GRID = "#2A3448", INK = "#EDE6D6", MUTED = "#B9B2A0";
  const SURPRISE_POS = "#CE5533", SURPRISE_NEG = "#2AA695";
  const UNCLASSIFIED = "Unclassified";

  const D = {
    gauge: "cpi", p: 1, W: 120, horizon: 12, annual: true, sel: null, nTail: 120,
    grouping: "coicop",
    ready: false, detailFrom: 0, res: null,
  };
  let DATA = null, B = null, WORKER = null, REQ = 0, DATES = [];
  let GROUP_LIST = [], GROUP_OF = [];

  function gaugeSpec(key) { return GAUGES.find((g) => g.key === key); }

  /* Periods per year of the active gauge: 12 for the monthly CPIs, 4 for the
     quarterly ones (Australia, New Zealand). Every horizon, window and label on
     this page is expressed in periods, so it scales with this. */
  const ppy = () => (B && B.ppy) || 12;
  const unit = () => (ppy() === 4 ? "quarter" : "month");
  const horizonLabel = () => (D.annual ? "YoY" : (ppy() === 4 ? "QoQ" : "MoM"));

  /* Grouping control: only offered where every category carries `agg`. */
  function syncGrouping() {
    const ctl = $("b-grouping-ctl");
    const ok = hasAgg(B);
    if (ctl) ctl.hidden = !ok;
    if (!ok) D.grouping = "coicop";
    seg("b-grouping", [["coicop", "COICOP divisions"], ["agg", "Food / energy / goods / services"]],
      () => D.grouping, (v) => { if (v !== D.grouping) { D.grouping = v; selectGauge(D.gauge); } });
  }

  /* A preliminary print newer than the last final month, or null. */
  function pendingFlash() {
    const f = B && B.flash;
    if (!f || !f.date || !DATES.length || f.date <= DATES[DATES.length - 1]) return null;
    return f;
  }

  const logp = (r) => (r == null || !Number.isFinite(r) ? null : 100 * Math.log1p(r / 100));

  /* Provisional bar for the flash month.
     Each aggregate's contribution = its weight in the last final month x its
     flash change (log, like the final bars). Where the flash gives no split --
     or no change at this horizon -- the headline is drawn as one unsplit bar. */
  function provisional() {
    const f = pendingFlash();
    if (!f) return null;
    const key = D.annual ? "yoy" : "mom";
    const head = logp((f.headline || {})[key]);
    // COICOP divisions: the flash has no division split, so the month gets the
    // headline as one unsplit bar rather than an empty slot.
    if (D.grouping !== "agg") return head == null ? null : { date: f.date, vals: null, head, split: false, f };
    const last = DATES.length - 1;
    const wg = GROUP_LIST.map(() => 0);
    B.categories.forEach((c, i) => {
      const w = B.panel.weights[i][last];
      if (Number.isFinite(w) && GROUP_OF[i] >= 0) wg[GROUP_OF[i]] += w;
    });
    const tot = wg.reduce((a, b) => a + b, 0) || 1;
    const comps = f.components || {};
    // Arithmetic contributions first (weight x published change), then one
    // rescale of the total onto the chart's log scale. Logging each component
    // separately would understate the big movers: Italy's energy at +31.4%
    // would count as +27.3%, and the segments would undershoot the flash.
    const arith = GROUP_LIST.map((g, gi) => {
      const r = (comps[g[0]] || {})[key];
      return r == null || !Number.isFinite(r) ? null : (wg[gi] / tot) * r;
    });
    if (arith.every((v) => v != null)) {
      const sum = arith.reduce((a, v) => a + v, 0);
      const k = Math.abs(sum) > 1e-12 ? logp(sum) / sum : 1;
      return { date: f.date, vals: arith.map((v) => v * k), head, split: true, f };
    }
    return head == null ? null : { date: f.date, vals: null, head, split: false, f };
  }

  function flashNote() {
    const host = $("b-flash-note");
    if (!host) return;
    const f = pendingFlash();
    if (!f) { host.hidden = true; host.textContent = ""; return; }
    host.hidden = false;
    const pr = D.grouping === "agg" ? provisional() : null;
    const sum = pr && pr.split ? pr.vals.reduce((a, v) => a + v, 0) : null;
    const hv = (f.headline || {})[D.annual ? "yoy" : "mom"];
    host.textContent = `Preliminary ${f.date} (${f.source}). ` +
      (D.grouping === "agg"
        ? `The hatched bar is provisional: ${f.components_basis}; weights are the last final month's. ` +
          (sum != null && hv != null
            ? `Its segments sum to ${(100 * Math.expm1(sum / 100)).toFixed(2)}% against a ${hv.toFixed(1)}% HICP flash` +
              (/\bCPI\b/.test(f.components_basis || "")
                ? " — the components come from the national CPI, which can differ from the HICP. "
                : " (the components are the HICP's own aggregates; the gap is rounding and weights). ")
            : "")
        : `The grey hatched bar is the provisional headline, not split by COICOP division. ` +
          (hasAgg(B) ? `Switch "Group by" to food / energy / goods / services to see its split. ` : "")) +
      "It is replaced by the full category detail when the final HICP is published.";
  }

  /* Re-scale the frequency-dependent controls to the active gauge. */
  function syncFrequency() {
    const P = ppy();
    const bw = B && B.breakdown && B.breakdown.window;   // short gauges ship their own
    D.horizon = D.annual ? P : 1;
    D.W = bw ? bw.default : 10 * P;
    // Full history: the chart opens on the last two years (chart_window.js)
    // and the reader zooms out from there.
    D.nTail = (B && B.dates ? B.dates.length : 30 * P);
    seg("b-horizon",
      [[true, "YoY"], [false, P === 4 ? "QoQ" : "MoM"]],
      () => D.annual, (v) => { D.annual = v; D.horizon = v ? ppy() : 1; D.sel = null; compute(); });
    const w = $("b-W");
    if (w) {
      w.min = bw ? bw.min : 5 * P; w.max = bw ? bw.max : 20 * P;
      w.step = bw ? bw.step : (P === 4 ? 2 : 6); w.value = D.W;
      const lab = $("b-W-label"); if (lab) lab.textContent = D.W;
      const u = $("b-W-unit"); if (u) u.textContent = `${unit()}s`;
    }
    const span = $("b-span");
    if (span) {
      span.min = 2 * P; span.max = Math.max(30 * P, 2 * P); span.step = P; span.value = D.nTail;
      const lab = $("b-span-label"); if (lab) lab.textContent = `${Math.round(D.nTail / P)}y`;
    }
  }

  /* Build the group list and the per-category group index for a backbone.
     Returns null when the gauge cannot be grouped from available data. */
  const hasAgg = (b) => !!(b && (b.categories || []).length &&
                              b.categories.every((c) => c.agg));

  function buildGroups(spec, backbone) {
    const cats = backbone.categories || [];
    if (D.grouping === "agg" && hasAgg(backbone)) {
      const order = Object.keys(AGG);
      const list = order.map((k, i) => [k, AGG[k], AGG_COLOURS[i]]);
      return { list, of: cats.map((c) => order.indexOf(c.agg)) };
    }
    return CC.groupsFor(spec, cats);
  }

  /* ------------------------------------------------------------------ */
  /* boot                                                                */
  /* ------------------------------------------------------------------ */

  async function init() {
    const host = $("b-chart");
    if (!host) return;
    status("loading data…");

    try {
      // Shared with app.js via a promise on window so the 8 MB payload is
      // fetched once even though both views want it.
      window.__ismJsonPromise = window.__ismJsonPromise ||
        fetch("data/ism.json", { cache: "no-cache" }).then((r) => {
          if (!r.ok) throw new Error(`ism.json ${r.status}`);
          return r.json();
        });
      DATA = await window.__ismJsonPromise;
      if (window.ChartWindow) ChartWindow.span("b-chart", DATA.backbones, { ownStart: true });
    } catch (err) {
      status(`could not load data/ism.json (${err})`);
      return;
    }

    // Prefer the configured default, but fall back to the first gauge that is
    // both present and groupable, so the view never opens on a dead end.
    const present = (k) => DATA.backbones && DATA.backbones[k];
    const groupable = (k) => {
      const s = gaugeSpec(k);
      return present(k) && s && buildGroups(s, DATA.backbones[k]) != null;
    };
    if (!groupable(D.gauge)) {
      const alt = GAUGES.map((g) => g.key).find(groupable);
      if (alt) D.gauge = alt;
    }

    buildControls();
    selectGauge(D.gauge);
  }

  /* Switch backbone: rebuild the taxonomy, re-init the worker with the new
     panel, recompute. */
  function selectGauge(key) {
    D.gauge = key;
    D.sel = null;
    D.res = null;
    D.ready = false;

    const spec = gaugeSpec(key);
    B = DATA.backbones && DATA.backbones[key];
    if (!B || !B.panel) {
      ungrouped(`The ${spec ? spec.label : key} backbone is not in ism.json.`);
      return;
    }
    DATES = B.dates;
    syncFrequency();
    syncGrouping();
    const gn = $("b-gauge-note");
    if (gn) { gn.textContent = (B.pages && B.note) ? B.note : ""; gn.hidden = !gn.textContent; }
    flashNote();

    const g = buildGroups(spec, B);
    if (!g) {
      ungrouped(
        `No breakdown for ${spec.label} yet`,
        `Its categories are flat codes (e.g. ${String((B.categories[0] || {}).key || "?")})<br>` +
        `with no parent group in the data file, so there is nothing to stack them by.<br>` +
        `It is left ungrouped rather than grouped by guesswork;<br>the other models ` +
        `on this site do cover it.`);
      return;
    }
    GROUP_LIST = g.list;
    GROUP_OF = g.of;
    startWorker();
  }

  /* Gauge present but not groupable: say so plainly — inside the main chart,
     where there is room, rather than in the one-line status — and blank the
     charts rather than leaving the previous gauge's bars on screen. */
  function ungrouped(title, detail) {
    status("");
    const blank = (text, size) => ({
      paper_bgcolor: PLOT_BG, plot_bgcolor: PLOT_BG, margin: { t: 10, l: 10, r: 10, b: 10 },
      font: { color: MUTED, size: 11 }, xaxis: { visible: false }, yaxis: { visible: false },
      annotations: [{ text, showarrow: false, xref: "paper", yref: "paper", x: 0.5, y: 0.5,
                      align: "center", font: { color: MUTED, size } }],
    });
    const main = `<b>${title}</b>` + (detail ? `<br><br>${detail}` : "");
    [["b-chart", main, 13], ["b-groups", title, 11], ["b-surprises", title, 11]].forEach(([id, t, sz]) => {
      if ($(id) && window.Plotly) Plotly.react(id, [], blank(t, sz), { displayModeBar: false });
    });
    const r = $("b-readout");
    if (r) r.innerHTML = "";
  }

  function status(msg) {
    const el = $("b-status");
    if (el) el.textContent = msg || "";
  }

  function startWorker() {
    // One worker per gauge switch: the panel is sent at init, so a new backbone
    // means a fresh worker rather than a second init on the old one.
    if (WORKER) { WORKER.terminate(); WORKER = null; }
    try {
      WORKER = new Worker("breakdown_worker.js");
    } catch (err) {
      status(`could not start the worker (${err}). The breakdown needs one — ` +
             `serve the site over http rather than opening the file directly.`);
      return;
    }
    WORKER.onmessage = (e) => {
      const m = e.data;
      if (m.type === "ready") { D.ready = true; compute(); return; }
      if (m.type === "error") { status(m.message); return; }
      if (m.type === "result") {
        D.res = m;
        D.detailFrom = m.detailFrom;
        if (D.sel == null) D.sel = lastValidIndex(m.total);
        status("");
        render();
      }
    };
    WORKER.onerror = (err) => status(`worker error: ${err.message || err}`);
    WORKER.postMessage({
      type: "init",
      inflation: B.panel.inflation,
      weights: B.panel.weights,
      groupOf: GROUP_OF,
      ngroup: GROUP_LIST.length,
    });
  }

  const lastValidIndex = (arr) => {
    for (let i = arr.length - 1; i >= 0; i--) if (arr[i] != null) return i;
    return arr.length - 1;
  };

  function compute() {
    if (!D.ready) return;
    status("computing…");
    WORKER.postMessage({
      type: "compute", id: ++REQ,
      p: D.p, W: D.W, horizon: D.horizon, detailMonths: 5 * ppy(),
      contribNeedsResidual: !(B && B.breakdown && B.breakdown.contrib_without_residual),
    });
  }

  /* ------------------------------------------------------------------ */
  /* controls                                                            */
  /* ------------------------------------------------------------------ */

  function seg(hostId, options, get, set) {
    const host = $(hostId);
    if (!host) return;
    host.innerHTML = "";
    options.forEach(([val, label]) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.dataset.key = String(val);
      b.setAttribute("aria-pressed", String(get() === val));
      b.onclick = () => {
        set(val);
        [...host.children].forEach((c, i) =>
          c.setAttribute("aria-pressed", String(options[i][0] === val)));
      };
      host.appendChild(b);
    });
  }

  function buildControls() {
    const avail = GAUGES.filter((g) => DATA.backbones && DATA.backbones[g.key]);
    seg("b-gauge", avail.map((g) => [g.key, g.label]),
      () => D.gauge, (v) => selectGauge(v));
    // Gauges with data but no category hierarchy yet stay clickable but are
    // marked partial (dashed) in the country bar, which copies this class.
    [...$("b-gauge").children].forEach((b) => {
      const k = b.dataset.key, spec = gaugeSpec(k);
      if (spec && DATA.backbones[k] && buildGroups(spec, DATA.backbones[k]) == null) {
        b.classList.add("caution");
        b.title = "No category breakdown for this gauge yet";
      }
    });

    seg("b-ar", [[1, "AR(1)"], [2, "AR(2)"], [3, "AR(3)"]],
      () => D.p, (v) => { D.p = v; compute(); });

    const w = $("b-W");
    if (w) {
      w.value = D.W;
      const lab = $("b-W-label");
      if (lab) lab.textContent = D.W;
      w.oninput = () => {
        D.W = +w.value;
        if (lab) lab.textContent = D.W;
      };
      w.onchange = compute;
    }

    const span = $("b-span");
    if (span) {
      span.value = D.nTail;
      const lab = $("b-span-label");
      if (lab) lab.textContent = `${Math.round(D.nTail / ppy())}y`;
      span.oninput = () => {
        D.nTail = +span.value;
        if (lab) lab.textContent = `${Math.round(D.nTail / ppy())}y`;
        render();
      };
    }
  }

  /* ------------------------------------------------------------------ */
  /* render                                                              */
  /* ------------------------------------------------------------------ */

  function render() {
    if (!D.res) return;
    renderReadout();
    renderStack();
    flashNote();
    renderGroups();
    renderSurprises();
    if (window.ChartExport) window.ChartExport.scan();
  }

  const pct = (v, dp = 2) => (v == null || !Number.isFinite(v) ? "—" : `${v.toFixed(dp)}%`);
  const pp = (v, dp = 2) => (v == null || !Number.isFinite(v) ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(dp)}pp`);

  function renderReadout() {
    const { total, totalSurprise } = D.res;
    const t = D.sel;
    const sum = total[t];
    const sup = totalSurprise[t];
    const published = B.headline && B.headline.series ? B.headline.series[t] : null;
    const label = horizonLabel();

    const rows = [
      [pct(sum), `Σ contributions (${label})`],
      [published == null ? "—" : pct(published), D.annual ? "Published headline" : "Published headline (YoY)"],
      // The published headline is a YoY rate: a gap is only meaningful on YoY.
      [!D.annual || published == null || sum == null ? "—" : pp(sum - published), "Gap vs published"],
      [pp(sup), "Of which surprise"],
      [DATES[t] || "—", ppy() === 4 ? "Quarter (start month)" : "Month"],
    ];
    const f = pendingFlash();
    if (f) {
      const v = (f.headline || {})[D.annual ? "yoy" : "mom"];
      rows.push([v == null ? "—" : pct(v, 1), `Preliminary ${f.date} (flash, published rate)`]);
    }
    const host = $("b-readout");
    if (host) {
      host.innerHTML = rows
        .map(([v, s], i) => `<div class="stat${i === 0 ? " big" : ""}" title="${s}: ${v}"><b>${v}</b><span>${s}</span></div>`)
        .join("");
    }
  }

  /* 1. Stacked group contributions through time. */
  function renderStack() {
    const { groupContrib } = D.res;
    const n = DATES.length;
    // Start at the first month with any contribution: the AR benchmark needs
    // a full rolling window first, so e.g. France (data from 1996) has none
    // before ~2007. "All" then opens on the data, not on empty years.
    let first = 0;
    while (first < n && !groupContrib.some((gc) => gc[first] != null && Math.abs(gc[first]) > 1e-9)) first++;
    const from = Math.max(first < n ? first : 0, n - D.nTail);
    const x = DATES.slice(from).map((d) => d + "-01");

    const traces = GROUP_LIST.map((g, gi) => {
      const y = groupContrib[gi].slice(from);
      if (y.every((v) => v == null || Math.abs(v) < 1e-9)) return null;
      return {
        x, y, name: g[1], type: "bar",
        // Same legendgroup as the provisional segment below, so hiding a
        // group in the legend hides its flash slice too.
        legendgroup: g[1],
        marker: { color: g[2], line: { width: 0 } },
        hovertemplate: `%{x|%b %Y}<br>${g[1]}: %{y:.2f}pp<extra></extra>`,
      };
    }).filter(Boolean);

    const prov = provisional();
    if (prov) {
      const px = [prov.date + "-01"];
      if (prov.split) {
        GROUP_LIST.forEach((g, gi) => {
          traces.push({
            x: px, y: [prov.vals[gi]], name: `${g[1]} (preliminary)`, type: "bar",
            showlegend: false, legendgroup: g[1],
            marker: { color: g[2], line: { width: 0 },
                      pattern: { shape: "/", fgcolor: PLOT_BG, size: 5, solidity: 0.4, fillmode: "overlay" } },
            hovertemplate: `%{x|%b %Y} · PRELIMINARY<br>${g[1]}: %{y:.2f}pp<extra></extra>`,
          });
        });
      } else {
        traces.push({
          x: px, y: [prov.head], name: "Preliminary headline (not split)", type: "bar",
          marker: { color: MUTED, line: { width: 0 },
                    pattern: { shape: "/", fgcolor: PLOT_BG, size: 5, solidity: 0.4, fillmode: "overlay" } },
          hovertemplate: "%{x|%b %Y} · PRELIMINARY<br>headline %{y:.2f} (log scale)<extra></extra>",
        });
      }
    }

    const layout = {
      paper_bgcolor: PLOT_BG, plot_bgcolor: PLOT_BG,
      font: { color: INK, size: 12 },
      barmode: "relative",
      margin: { l: 52, r: 14, t: 10, b: 40 },
      xaxis: { gridcolor: GRID, zerolinecolor: GRID },
      yaxis: {
        gridcolor: GRID, zerolinecolor: GRID,
        title: { text: `contribution, pp (${horizonLabel()})`, font: { size: 11 } },
      },
      legend: { orientation: "h", y: -0.16, font: { size: 10 } },
      showlegend: true,
    };
    if (prov) {
      // Pinned to the top of the plot rather than the bar's height, which
      // changes when groups are hidden in the legend.
      layout.annotations = [{ x: prov.date + "-01", y: 1, yref: "paper", yanchor: "top", yshift: -8,
        text: "flash", showarrow: false, font: { size: 10, color: MUTED } }];
    }
    Plotly.react("b-chart", traces, layout, { responsive: true, displayModeBar: false });

    const gd = $("b-chart");
    if (gd && !gd.dataset.clickBound) {
      gd.dataset.clickBound = "1";
      gd.on("plotly_click", (ev) => {
        const iso = ev.points && ev.points[0] && ev.points[0].x;
        if (!iso) return;
        const key = String(iso).slice(0, 7);
        const idx = DATES.indexOf(key);
        if (idx >= 0) { D.sel = idx; render(); }
      });
    }
  }

  /* 2. Selected month by group, expected vs surprise. */
  function renderGroups() {
    const { groupContrib, groupSurprise } = D.res;
    const t = D.sel;

    const rows = GROUP_LIST.map((g, gi) => {
      const c = groupContrib[gi][t];
      const s = groupSurprise[gi][t];
      return { label: g[1], colour: g[2], contrib: c, surprise: s,
               expected: c == null || s == null ? null : c - s };
    }).filter((r) => r.contrib != null && Math.abs(r.contrib) > 1e-9);

    rows.sort((a, b2) => Math.abs(b2.contrib) - Math.abs(a.contrib));
    const labels = rows.map((r) => r.label);
    const ticks = colouredTicks(labels, rows.map((r) => r.colour));

    const layout = {
      paper_bgcolor: PLOT_BG, plot_bgcolor: PLOT_BG,
      font: { color: INK, size: 11 },
      barmode: "relative",
      margin: { l: 150, r: 14, t: 10, b: 34 },
      xaxis: { gridcolor: GRID, zerolinecolor: GRID,
               title: { text: "pp", font: { size: 10 } } },
      yaxis: { gridcolor: GRID, automargin: true, ...ticks },
      legend: { orientation: "h", y: -0.2, font: { size: 10 } },
    };

    Plotly.react("b-groups", [
      { x: rows.map((r) => r.expected), y: labels, name: "expected by AR benchmark",
        type: "bar", orientation: "h", marker: { color: "#3A4558" },
        hovertemplate: "%{y}<br>expected %{x:.2f}pp<extra></extra>" },
      { x: rows.map((r) => r.surprise), y: labels, name: "surprise",
        type: "bar", orientation: "h",
        marker: { color: rows.map((r) => (r.surprise >= 0 ? SURPRISE_POS : SURPRISE_NEG)) },
        hovertemplate: "%{y}<br>surprise %{x:.2f}pp<extra></extra>" },
    ], layout, { responsive: true, displayModeBar: false });
  }

  /* 3. Biggest category-level surprises in the selected month. */
  function renderSurprises() {
    const { catSurprise, catContrib } = D.res;
    const t = D.sel - D.detailFrom;
    const host = "b-surprises";

    if (t < 0 || t >= (catSurprise[0] || []).length) {
      Plotly.react(host, [], {
        paper_bgcolor: PLOT_BG, plot_bgcolor: PLOT_BG, margin: { t: 10 },
        font: { color: MUTED, size: 11 },
        annotations: [{ text: "select a month inside the detail window", showarrow: false,
                        xref: "paper", yref: "paper", x: 0.5, y: 0.5 }],
        xaxis: { visible: false }, yaxis: { visible: false },
      }, { responsive: true, displayModeBar: false });
      return;
    }

    const rows = B.categories.map((c, i) => ({
      label: c.label, s: catSurprise[i][t], c: catContrib[i][t],
      colour: (GROUP_LIST[GROUP_OF[i]] || [])[2] || INK,
      group: (GROUP_LIST[GROUP_OF[i]] || [])[1] || "",
    })).filter((r) => r.s != null && Number.isFinite(r.s));

    rows.sort((a, b2) => Math.abs(b2.s) - Math.abs(a.s));
    const top = rows.slice(0, 12).reverse();

    const layout = {
      paper_bgcolor: PLOT_BG, plot_bgcolor: PLOT_BG,
      font: { color: INK, size: 11 },
      margin: { l: 190, r: 14, t: 10, b: 34 },
      xaxis: { gridcolor: GRID, zerolinecolor: GRID,
               title: { text: "surprise, pp", font: { size: 10 } } },
      yaxis: { gridcolor: GRID, automargin: true },
      showlegend: false,
    };
    const ylab = top.map((r) => (r.label.length > 34 ? r.label.slice(0, 33) + "…" : r.label));
    Object.assign(layout.yaxis, colouredTicks(ylab, top.map((r) => r.colour)));
    Plotly.react(host, [{
      x: top.map((r) => r.s),
      y: ylab,
      customdata: top.map((r) => [r.label, r.group]),
      type: "bar", orientation: "h",
      marker: { color: top.map((r) => (r.s >= 0 ? SURPRISE_POS : SURPRISE_NEG)) },
      hovertemplate: "%{customdata[0]}<br>%{customdata[1]}<br>surprise %{x:.2f}pp<extra></extra>",
    }], layout, { responsive: true, displayModeBar: false });

    const d = $("b-sel-date");
    if (d) d.textContent = DATES[D.sel] ? `· ${DATES[D.sel]}` : "";
  }

  /* ------------------------------------------------------------------ */

  if (typeof ModelBar !== "undefined") {
    ModelBar.register({
      key: "breakdown",
      label: "Breakdown",
      viewId: "breakdown-view",
      sub: "What the headline print is made of: contributions by major group, " +
           "split into the part a rolling AR benchmark expected and the part it did not.",
      init,
      refresh: () => { if (D.res) render(); },
    });
  }
})();

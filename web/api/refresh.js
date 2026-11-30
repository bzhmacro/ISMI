/* api/refresh.js — dispatch the data-refresh GitHub Action from the website.
 *
 * The site is static: the browser cannot run the Python exporters, so the
 * "Refresh" button asks this function to fire `.github/workflows/refresh-data.yml`
 * via workflow_dispatch. The Action rebuilds web/data/*.json, commits, and
 * Vercel redeploys — so the page updates a few minutes later on its own.
 *
 * GET  /api/refresh  -> status: what is due, whether a run is in flight, admin
 * POST /api/refresh  -> dispatch (admins only, see below)
 *
 * WHO CAN PRESS IT
 * ----------------
 * The whole site sits behind the members-only sign-in (middleware.js), and
 * dispatching is for ADMINS only: POST asks the account hub
 * (account.bzhmacro.com/api/gate?level=admin) with the caller's own sign-in
 * cookie, and anything but a 200 is a refusal -- including the hub being
 * unreachable, so it fails closed. GET reports `admin` so the page shows the
 * buttons only to them; the server check is what actually enforces it.
 *
 * An admin is trusted, so there is no shared token, no cooldown and no
 * release-calendar condition on a forced run. One check stays: no dispatch
 * while a run is queued or in progress. Two runs would race to commit the
 * same 27 MB of JSON and one would lose -- that is about correctness, not
 * abuse.
 *
 * ENVIRONMENT (set these in Vercel → Project → Settings → Environment Variables)
 *   GITHUB_TOKEN   required. Fine-grained PAT scoped to THIS repo only, with
 *                  Actions: Read and write. Nothing else. Server-side only —
 *                  it must never be exposed to the browser, so do not prefix it
 *                  with NEXT_PUBLIC_ or VITE_.
 *   GITHUB_REPO    optional, default "bzhmacro/ISMI"
 *   GITHUB_REF     optional, default "main"
 *   ACCOUNT_HUB    optional, default "https://account.bzhmacro.com"
 *
 * POST {}                      -> refresh the gauges the calendar says are behind
 * POST { force:true }          -> rebuild every CI gauge now
 * POST { force:true, gauges }  -> rebuild just those ("ca uk")
 */

const WORKFLOW = "refresh-data.yml";
const DEFAULT_REPO = "bzhmacro/ISMI";
const DEFAULT_REF = "main";
const DEFAULT_HUB = "https://account.bzhmacro.com";

const gh = (token) => ({
  Accept: "application/vnd.github+json",
  Authorization: `Bearer ${token}`,
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "ismi-refresh-button",
});

/* Newest reference period whose data should be fetchable by `now`, and whether
   the gauge's committed vintage is behind it. Mirrors
   ism.release_calendar.Status.due exactly — keep the two in step. */
function evaluateGauge(g, now) {
  let expected = null;
  let expectedRelease = null;
  for (const r of g.releases) {
    if (new Date(r.availableUtc) <= now && (!expected || r.ref > expected)) {
      expected = r.ref;
      expectedRelease = r;
    }
  }
  const committed = g.committed || null;
  const due = Boolean(expected && g.ci && (!committed || committed < expected));
  return { name: g.name, label: g.label, ci: g.ci, committed, expected, due,
           release: expectedRelease };
}

/* Read the calendar bundled with this deployment. It used to be fetched over
   HTTP from the site itself, but since the members-only gate (middleware.js)
   that request carries no sign-in and gets the HTML sign-in page back —
   "Unexpected token '<'". Every data commit redeploys, so the bundled copy is
   always the one the page is serving. The HTTP path remains as a fallback,
   forwarding the caller's cookie so it passes the gate. */
async function readCalendar(req) {
  try {
    return require("../data/release_calendar.json");
  } catch { /* not bundled — fall through */ }
  const proto = (req.headers["x-forwarded-proto"] || "https").split(",")[0];
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  const res = await fetch(`${proto}://${host}/data/release_calendar.json`, {
    headers: { "Cache-Control": "no-cache", Cookie: req.headers.cookie || "" },
  });
  if (!res.ok) throw new Error(`release_calendar.json ${res.status}`);
  const text = await res.text();
  try { return JSON.parse(text); }
  catch { throw new Error("release_calendar.json came back as a page, not JSON (sign-in gate?)"); }
}

/* Is the caller an admin? Asked of the account hub with the caller's own
   cookie -- the same call middleware.js makes, at level=admin. page=0, so it
   is not recorded as a page view, and an admin-level refusal is not recorded
   as an access request. Anything but a 200 (refusal, timeout, hub down) is
   "no". */
async function isAdmin(req) {
  const hub = process.env.ACCOUNT_HUB || DEFAULT_HUB;
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0];
  const q = new URLSearchParams({ site: host, path: "/api/refresh", page: "0", level: "admin" });
  try {
    const res = await fetch(`${hub}/api/gate?${q}`, {
      headers: { cookie: req.headers.cookie || "" },
      signal: AbortSignal.timeout(4000),
      cache: "no-store",
    });
    return res.status === 200;
  } catch {
    return false;
  }
}

/* Run state straight from the GitHub runs API: is one queued or running? */
async function runState(repo, token) {
  const url = `https://api.github.com/repos/${repo}/actions/workflows/${WORKFLOW}/runs?per_page=5`;
  const res = await fetch(url, { headers: gh(token) });
  if (!res.ok) {
    return { known: false, reason: `runs API ${res.status}` };
  }
  const { workflow_runs: runs = [] } = await res.json();
  const active = runs.find((r) => r.status === "queued" || r.status === "in_progress");
  if (active) {
    return { known: true, active: true, run: { id: active.id, url: active.html_url,
             status: active.status, startedAt: active.run_started_at } };
  }
  const last = runs[0];
  return { known: true, active: false,
           run: last ? { id: last.id, url: last.html_url, status: last.conclusion,
                         finishedAt: last.updated_at } : null };
}

/* CommonJS on purpose. Vercel's zero-config Node runtime treats api/*.js as
 * CommonJS unless the project carries a package.json with "type": "module",
 * and adding one to a zero-build static site risks tripping framework
 * detection. `fetch` is global on Node 18+, which Vercel uses, so this needs
 * no dependencies and no package.json at all. */
module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "method not allowed" });
  }

  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO || DEFAULT_REPO;
  const ref = process.env.GITHUB_REF || DEFAULT_REF;

  let calendar;
  try {
    calendar = await readCalendar(req);
  } catch (e) {
    return res.status(503).json({ error: "calendar unavailable", detail: String(e) });
  }

  const now = new Date();
  const gauges = calendar.gauges.map((g) => evaluateGauge(g, now));
  const due = gauges.filter((g) => g.due).map((g) => g.name);
  const localBehind = gauges.filter((g) => !g.ci && g.expected &&
                                   (!g.committed || g.committed < g.expected))
                            .map((g) => g.name);

  // Without a token the button still reports freshness accurately; it just
  // cannot dispatch. That is the right degraded mode for a fork or a preview
  // deployment, and it keeps the panel useful before the PAT is configured.
  const configured = Boolean(token);
  const [state, admin] = await Promise.all([
    configured ? runState(repo, token) : { known: false, reason: "GITHUB_TOKEN not set" },
    isAdmin(req),
  ]);

  const status = {
    generatedUtc: calendar.generated_utc,
    calendarVerified: calendar.calendar_verified || null,
    now: now.toISOString(),
    gauges,
    due,
    localBehind,          // e.g. Canada: behind, but refreshed by hand
    notes: calendar.notes || [],
    configured,
    admin,                // the page shows the refresh controls only if true
    run: state.run || null,
    active: Boolean(state.active),
  };

  if (req.method === "GET") return res.status(200).json(status);

  /* ---------------------------- POST: dispatch --------------------------- */
  if (!admin) {
    return res.status(403).json({ ...status, error: "admins only",
      detail: "Refreshing the data is for admin accounts." });
  }
  if (!configured) {
    return res.status(501).json({ ...status, error: "refresh not configured",
      detail: "Set GITHUB_TOKEN in the Vercel project environment." });
  }

  // Vercel parses JSON bodies, but be tolerant of a raw string body.
  let body = req.body || {};
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  const forced = Boolean(body.force);

  // A forced run may name its own gauges; otherwise force everything the
  // calendar knows about that CI can fetch, since "force" usually means the
  // calendar is the thing that is wrong.
  const requested = forced && body.gauges
    ? String(body.gauges).split(/\s+/).filter(Boolean)
    : null;
  const known = new Set(calendar.gauges.filter((g) => g.ci).map((g) => g.name));
  const bad = requested ? requested.filter((g) => !known.has(g)) : [];
  if (bad.length) {
    return res.status(400).json({ ...status, error: "unknown gauge",
      detail: `Not in the calendar, or not CI-refreshable: ${bad.join(", ")}.` });
  }
  const target = requested || (forced ? [...known] : due);

  if (!forced && !due.length) {
    return res.status(409).json({ ...status, error: "nothing due",
      detail: "Every CI gauge already holds the newest published vintage." });
  }
  // In-flight is checked even when forced: concurrent runs would race on the
  // same commit.
  if (state.active) {
    return res.status(409).json({ ...status, error: "already running",
      detail: "A refresh is in progress." });
  }
  // If the runs API did not answer we cannot tell whether a refresh is
  // already in flight, and two runs would race on the same commit.
  if (!state.known) {
    return res.status(503).json({ ...status, error: "cannot verify run state",
      detail: `Could not check for a run in progress (${state.reason}). Try again shortly.` });
  }

  const dispatch = await fetch(
    `https://api.github.com/repos/${repo}/actions/workflows/${WORKFLOW}/dispatches`,
    {
      method: "POST",
      headers: { ...gh(token), "Content-Type": "application/json" },
      // Normally the gauges the calendar says are behind; when forced, the
      // explicit list. The workflow revalidates the names against the calendar
      // before fetching, so a bad value here cannot rebuild anything
      // unexpected.
      body: JSON.stringify({ ref, inputs: { gauges: target.join(" ") } }),
    },
  );

  if (!dispatch.ok) {
    const detail = await dispatch.text();
    // Never echo the token or the raw Authorization header back to the client.
    return res.status(502).json({ ...status, error: "dispatch failed",
      detail: detail.slice(0, 400) });
  }

  return res.status(202).json({ ...status, dispatched: target, forced,
    detail: `${forced ? "Forcing" : "Refreshing"} ${target.join(", ")}. ` +
            `The site updates automatically when the run finishes.` });
};

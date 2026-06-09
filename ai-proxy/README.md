# LOCK'D AI — Cloudflare Worker proxy

This is the small server-side service that lets **LOCK'D AI** run on a live
Anthropic model instead of the built-in on-device demo engine. It keeps your
API key off the page (the only safe place for it) and returns results in the
exact shape the app already renders.

```
Browser (LOCK'D app)  ──POST { task, payload }──▶  this Worker  ──▶  Anthropic API
        ▲                                                │
        └──────────────── strict JSON ◀──────────────────┘
```

If the Worker is ever unreachable or errors, the app automatically falls back
to its on-device engine — so the product never breaks.

---

## One-time setup (~5 minutes)

You need: a Cloudflare account (free) and an Anthropic API key.

1. **Install Wrangler** (Cloudflare's CLI) and sign in:
   ```bash
   npm install -g wrangler
   wrangler login
   ```

2. **Get an Anthropic API key** at <https://console.anthropic.com> → *API Keys*.
   Copy it (starts with `sk-ant-...`).

3. **Store the key as a secret** (this is the only place it lives — never in the
   app, never committed to git):
   ```bash
   cd ai-proxy
   wrangler secret put ANTHROPIC_API_KEY
   # paste your sk-ant-... key when prompted
   ```

4. **Deploy:**
   ```bash
   wrangler deploy
   ```
   Wrangler prints a URL like:
   ```
   https://lockd-ai.<your-subdomain>.workers.dev
   ```

5. **Point the app at it.** Open `docs/alumni-network-shell.html`, find this line
   near the top of the `<script>`:
   ```js
   window.LOCKD_AI_ENDPOINT = window.LOCKD_AI_ENDPOINT || null;
   ```
   and set it to your Worker URL:
   ```js
   window.LOCKD_AI_ENDPOINT = "https://lockd-ai.<your-subdomain>.workers.dev";
   ```

That's it. Reload the app, go to **Coach → AI**, and the engine badge flips
from *On-device engine* to **Live model**. Scout-from-Film and the Season Plan
now call Claude.

---

## Test it without the app

```bash
curl -s -X POST https://lockd-ai.<your-subdomain>.workers.dev \
  -H 'Content-Type: application/json' \
  -d '{"task":"scout_from_film","payload":{"opp":"Summer Creek","fronts":["4-3 Over","3-4 Odd"],"covers":["Cover 3 buzz","Cover 1 man"],"snaps":[{"side":"OFF","type":"Run"},{"side":"DEF","front":"3-4 Odd","cov":"Cover 1 man","blitz":true}]}}'
```

You should get a JSON scouting report back.

---

## Tasks this Worker handles

| task              | sent by the app from           | returns                                  |
|-------------------|--------------------------------|------------------------------------------|
| `scout_from_film` | Film room / scouting modal     | a scouting report object                 |
| `season_plan`     | Schedule → Generate Season     | an array of per-game-week plans          |
| `practice_script` | AI → Practice Script → Generate| a single periodized practice script      |

All three are live: the whole LOCK'D AI suite (scouting, season plan, and the
practice-script builder) runs through this Worker when an endpoint is set.

Prompts and the exact JSON contracts live in `worker.js` (the `TASKS` map).
Keep them in sync with the on-device engine in the app
(`localAnalyzeFilm` / `localSeasonPlan`) so live and demo output render the same.

---

## Production hardening (built in — just configure)

Before exposing the endpoint publicly, turn these on so it can't be abused (it
spends your Anthropic credits):

1. **Lock CORS to your site.** In `wrangler.toml` set:
   ```toml
   ALLOW_ORIGIN = "https://app.lockd.football"   # or a comma-separated list
   ```
   Requests from other origins get a non-matching CORS header and are blocked by
   the browser. Redeploy after changing.

2. **Add the app-key gate** (light but useful — lets you rotate access):
   ```bash
   wrangler secret put LOCKD_APP_KEY     # pick any long random string
   ```
   Then in the app set `window.LOCKD_AI_KEY` to the same value. The app sends it
   as the `x-lockd-key` header; the Worker 401s without it. *(A key in client
   code is discoverable — this raises the bar but the real protection is the
   origin lock + rate limit below.)*

3. **Per-tenant rate limiting.** Uncomment the `[[ratelimit]]` block in
   `wrangler.toml` (e.g. 60 req / 60s), then redeploy. The Worker keys the limit
   on `school_id` + caller IP, so one school (or one abuser) can't drain the
   pool. The app already sends `school_id` (from `CONFIG.schoolId`) on every
   call. With no binding configured, rate limiting is simply skipped.

## Other notes

- **Model:** set in `wrangler.toml` (`LOCKD_AI_MODEL`). Default `claude-sonnet-4-5`.
- **Multi-tenant scale:** `school_id` arrives on every request — use it for the
  rate-limit key (already wired), and later for per-tenant model choice, budgets,
  or logging.
- **Graceful by design:** any error here (401, 429, upstream, parse) makes the
  app fall back to its on-device engine — the product never hard-fails.
- **Streaming (later):** this returns one JSON blob. To stream tokens into the UI
  as the script builds, switch to the Anthropic streaming endpoint and update the
  app's gateway to read a stream instead of `await r.json()`.

/* ============================================================================
 * LOCK'D AI — Cloudflare Worker proxy
 *
 * One thin, server-side seam between the LOCK'D app and the Anthropic API.
 * The browser POSTs { task, payload }; this Worker builds the right prompt,
 * calls Claude with your API key (kept secret here, never in the page), and
 * returns strict JSON in the exact shape the app already renders.
 *
 * The app's gateway (LOCKD_AI.run) calls this; if it ever errors, the app
 * silently falls back to its on-device demo engine, so nothing breaks.
 *
 * SETUP — see ai-proxy/README.md. In short:
 *   npm i -g wrangler
 *   wrangler secret put ANTHROPIC_API_KEY      # paste your key when prompted
 *   wrangler deploy
 * Then paste the printed URL into window.LOCKD_AI_ENDPOINT in the app.
 * ==========================================================================*/

const MODEL_DEFAULT = "claude-sonnet-4-5";

/* Per-task prompt + the JSON contract the app expects back. Keep these shapes
 * in sync with the on-device engine in the app (localAnalyzeFilm / localSeasonPlan). */
const TASKS = {
  // ---- Break down an opponent's charted film into a scouting report ----
  scout_from_film: {
    system:
`You are an expert football defensive analyst building a scouting report from charted film.
Return ONLY a JSON object — no prose, no markdown — with exactly these keys:
{
  "front":     string,   // the opponent's most common defensive front; choose from the provided "fronts" list
  "cov":       string,   // their most common coverage shell; choose from the provided "covers" list
  "runPass":   number,   // % of OFFENSIVE snaps that are runs (0-100, integer)
  "blitz":     number,   // % of their PASS-defense snaps that bring pressure (0-100, integer)
  "keyPlayer": string,   // one player to account for, like "#42 MLB"
  "topForm":   string,   // their most-used offensive formation
  "findings":  [ { "tag": string, "detail": string } ],  // 3-5 concise tendencies, each citing what the film shows
  "confidence": number,  // your confidence 0-100 given the sample size
  "n":          number   // number of charted snaps you analyzed
}
Base every value on the charted snaps in the payload. Be specific and coach-usable.`,
    user: (p) =>
`Opponent: ${p.opp}
Allowed fronts: ${JSON.stringify(p.fronts)}
Allowed coverages: ${JSON.stringify(p.covers)}
Charted snaps (${(p.snaps || []).length}): ${JSON.stringify(p.snaps)}

Produce the scouting report JSON.`,
  },

  // ---- Scout an opponent from REAL charted breakdown rows ----
  scout_from_breakdown: {
    system:
`You are a football analyst building a scouting report from REAL charted play-by-play breakdown rows.
Return ONLY a JSON object — no prose — with exactly these keys:
{
  "front": string, "cov": string,
  "runPass": number,   // % of OFFENSIVE snaps that are runs (0-100)
  "blitz": number,     // % of snaps showing movement/pressure (0-100)
  "keyPlayer": string, "topForm": string,
  "findings": [ { "tag": string, "detail": string } ],  // 4-6 tendencies, EACH with real counts (e.g. "62% run (13/21)")
  "confidence": number, "n": number
}
Compute every number from the rows. Call out down/distance tendencies, formation
tendencies, and pressure rate if the columns are present. Never invent counts that
the rows don't support.`,
    user: (p) =>
`Opponent: ${p.opp}
Charted breakdown rows (${(p.rows||[]).length}): ${JSON.stringify(p.rows)}

Produce the scouting report JSON, grounded entirely in these rows.`,
  },

  // ---- Post-game recap from the live game log ----
  game_recap: {
    system:
`You are a high school football beat writer. Write a short, punchy post-game recap.
Return ONLY JSON: { "headline": string, "summary": string, "stars": [{"n":string,"num":string,"pos":string,"line":string}], "scoring": [string] }.
headline ~8 words; summary 2-3 sentences; keep "stars" to the 3 provided players with believable stat lines; "scoring" is a short list of the scoring plays provided. Mustangs are the home team.`,
    user: (p)=>`Write the recap. Final: Mustangs ${p.us}, ${p.opp} ${p.them}. Stars: ${JSON.stringify(p.stars)}. Scoring plays: ${JSON.stringify(p.scoring)}.`,
  },
  // ---- Draft a college-outreach email for a recruit ----
  recruit_email: {
    system:
`You are a high school head coach writing a concise, credible recruiting email to a college recruiting coordinator.
Return ONLY JSON: { "subject": string, "body": string }. The body is warm but brief (under ~140 words), leads with the player's position/class/measurables and verified metrics, includes the recruit-card link if provided, and offers a call. Sign as the coach.`,
    user: (p)=>`Draft an outreach email for ${p.name} from coach ${p.coach}. Use any provided player data: ${JSON.stringify(p)}.`,
  },
  // ---- Athlete body scan (estimate from a photo + measurables) ----
  body_scan: {
    system:
`You are a strength & conditioning analyst estimating an athlete's development from a photo and measurables.
Return ONLY JSON: { "groups": {"Shoulders":0-100,"Chest":0-100,"Back":0-100,"Arms":0-100,"Core":0-100,"Glutes":0-100,"Quads":0-100,"Hamstrings":0-100,"Calves":0-100}, "bodyFat": number, "lean": number, "frame": string, "focus": [string], "confidence": number, "note": string }.
"focus" = the 2-3 lowest groups. ALWAYS include a note that this is an estimate for training guidance, not a clinical measurement. Never present it as medical truth.`,
    user: (p)=>`Athlete measurables: ${JSON.stringify(p)}. Estimate the body scan JSON.`,
  },
  // ---- AI workout plan for position + size + body composition ----
  workout_plan: {
    system:
`You are a football S&C coach. Return ONLY JSON: { "pos": string, "focus": [string], "split": [ {"d":"Mon","f":"focus","ex":[["exercise","sets","reps"]]} ], "note": string }.
Build a 4-5 day week tailored to the athlete's position, height/weight and body-scan focus groups. Football-specific: power, speed/COD, posterior chain, prehab.`,
    user: (p)=>`Athlete: ${JSON.stringify(p)}. Produce the weekly workout JSON.`,
  },
  // ---- Recovery insight from wearable data ----
  recovery_insight: {
    system:
`You are a load-management coach. Return ONLY JSON: { "insight": string, "band": "green"|"yellow"|"red" }. One actionable sentence based on recovery %, sleep, HRV and strain.`,
    user: (p)=>`Wearable readout: ${JSON.stringify(p.d)}. Give the recovery insight JSON.`,
  },
  // ---- Film breakdown: speed / velocity / form from an uploaded clip ----
  film_breakdown: {
    system:
`You are a sports-science analyst breaking down an athlete's film for speed and movement.
Return ONLY JSON: { "top": number, "avg": number, "accel": number, "dist": number, "pct": number }.
top/avg = mph, accel = seconds to 10 mph, dist = yards, pct = speed percentile (0-100).
This is an ESTIMATE from film unless field-calibrated tracking data is provided.`,
    user: (p)=>`Clip: ${p.name||'sample'} (hasVideo: ${!!p.hasVideo}). Estimate the breakdown JSON.`,
  },
  // ---- Rep accuracy from an uploaded clip (motion estimate) ----
  rep_grade: {
    system:
`You are a football skills coach grading how well an athlete ran an assigned play from their uploaded film.
Return ONLY JSON: { "score": 0-100, "dims": [["Footwork",0-100],["Depth/Spacing",0-100],["Timing",0-100],["Assignment",0-100],["Finish",0-100]], "note": string }.
The note praises the best dimension and gives one concrete fix for the weakest. This is a beta motion ESTIMATE from a single clip.`,
    user: (p)=>`Play: ${p.playName}. Athlete: ${p.athlete}. Produce the rep-grade JSON.`,
  },

  // ---- Plan every upcoming game week across the season ----
  season_plan: {
    system:
`You are a head football coach's analytics staff building a season-long practice plan.
Return ONLY a JSON array — no prose, no markdown. One object per UPCOMING game (skip games that already have a result), each with exactly:
{
  "gi":        number,        // the game index from the input, unchanged
  "opp":       string,        // opponent short name
  "week":      number,        // gi + 1
  "emphasis":  [ string ],    // 2-4 focuses chosen from the provided "emphases" list
  "len":       number,        // practice length in minutes (60, 90 or 120)
  "pads":      string,        // "Full", "Shells" or "Helmets"
  "note":      string         // one sentence of reasoning, prefixed "AI: "
}
Reason like a coach: lean into the opponent's scouting tendencies (heavy run -> Run Fits; pass-heavy -> Coverage; high blitz -> 3rd Down pickup); tighten tackling after a loss; lighten short weeks; use bye weeks for full install; sharpen situational/2-minute late in the year for the playoff push.`,
    user: (p) =>
`Emphases to choose from: ${JSON.stringify(p.emphases)}
Schedule (with results so you can see what's already played): ${JSON.stringify(p.games)}
Opponent scouting by short name: ${JSON.stringify(p.scouts)}

Produce the season plan JSON array for the upcoming games only.`,
  },

  // ---- Generate a periodized practice script + a rep-by-rep MIX call sheet ----
  practice_script: {
    system:
`You are a football coordinator writing a practice script in the staff's own scheme language.
Return ONLY a JSON object with exactly:
{
  "opp": string, "len": number, "pads": string,
  "emph": [ string ],
  "aiNotes": [ string ],   // short reasons you added focuses (HTML <b> allowed)
  "periods": [ { "n": string, "min": number, "groups": [string], "drills": [string] } ],
  "total": number,         // must equal len
  "reps": [ { "n": number, "hash": "R"|"L", "form": string, "play": string, "front": string, "cov": string, "read": string, "sit": string } ]
}
Rules:
- Periods must sum to len; weave the opponent scouting into the team/install period.
- "reps" is a MIX-period call sheet (~10 at 60min, ~14 at 90, ~18 at 120). Alternate hash.
- Use ONLY the provided vocab: form from vocab.forms; play from vocab.runs or vocab.passes
  (you may append a motion from vocab.motions to pass plays); front from vocab.baseFronts,
  or vocab.pressFronts when the opponent blitzes a lot; cov from vocab.coverages.
- "read": "READ APEX DEFENDER" on most zone runs, "PRE-SNAP READ" on some RPO/quick passes, else "".
- "sit": "RED ZONE"/"3RD & MED"/"2-MIN" only when the matching emphasis is selected, else "".`,
    user: (p) =>
`Opponent: ${p.opp}
Length: ${p.length} min, pads: ${p.pads}, target reps: ${p.reps}
Coach-selected emphasis: ${JSON.stringify([...(p.emphasis || [])])}
Opponent scouting: ${JSON.stringify(p.scout || {})}
Scheme vocab (use these exact terms): ${JSON.stringify(p.vocab || {})}

Produce the practice-script JSON with periods AND the reps call sheet.`,
  },
};

// Resolve which origin to echo. ALLOW_ORIGIN may be "*" or a comma-separated
// allowlist; a request from outside the list gets a non-matching ACAO so the
// browser blocks it.
function resolveOrigin(allow, reqOrigin) {
  if (!allow || allow === "*") return "*";
  const list = allow.split(",").map((s) => s.trim()).filter(Boolean);
  return list.includes(reqOrigin) ? reqOrigin : (list[0] || "null");
}
function cors(resp, origin) {
  const h = new Headers(resp.headers);
  h.set("Access-Control-Allow-Origin", origin || "*");
  h.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  h.set("Access-Control-Allow-Headers", "Content-Type, x-lockd-key");
  if (origin !== "*") h.set("Vary", "Origin");
  return new Response(resp.body, { status: resp.status, headers: h });
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}
// Pull the first JSON value (object or array) out of the model's text.
function extractJSON(text) {
  if (!text) return null;
  const s = text.indexOf("["), o = text.indexOf("{");
  let start = -1;
  if (s === -1) start = o; else if (o === -1) start = s; else start = Math.min(s, o);
  if (start === -1) return null;
  const open = text[start], close = open === "[" ? "]" : "}";
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === open) depth++;
    else if (text[i] === close) { depth--; if (depth === 0) { try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; } } }
  }
  return null;
}

export default {
  async fetch(req, env) {
    const origin = resolveOrigin(env.ALLOW_ORIGIN, req.headers.get("Origin") || "");
    if (req.method === "OPTIONS") return cors(new Response(null, { status: 204 }), origin);
    if (req.method !== "POST") return cors(json({ error: "POST only" }, 405), origin);
    if (!env.ANTHROPIC_API_KEY) return cors(json({ error: "ANTHROPIC_API_KEY not set (wrangler secret put ANTHROPIC_API_KEY)" }, 500), origin);

    // optional app-key gate — enforced only when LOCKD_APP_KEY secret is set
    if (env.LOCKD_APP_KEY && req.headers.get("x-lockd-key") !== env.LOCKD_APP_KEY) {
      return cors(json({ error: "unauthorized" }, 401), origin);
    }

    let body;
    try { body = await req.json(); } catch { return cors(json({ error: "invalid JSON body" }, 400), origin); }
    const { task, payload, school_id } = body || {};
    const spec = TASKS[task];
    if (!spec) return cors(json({ error: `unknown task: ${task}` }, 400), origin);

    // per-tenant rate limit — active only when the [[ratelimit]] binding is configured
    if (env.RL && typeof env.RL.limit === "function") {
      const ip = req.headers.get("CF-Connecting-IP") || "anon";
      const key = `${school_id || "public"}:${ip}`;
      try { const { success } = await env.RL.limit({ key }); if (!success) return cors(json({ error: "rate_limited" }, 429), origin); } catch { /* fail open */ }
    }

    const upstream = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: env.LOCKD_AI_MODEL || MODEL_DEFAULT,
        max_tokens: 2000,
        system: spec.system,
        messages: [{ role: "user", content: spec.user(payload || {}) }],
      }),
    });

    if (!upstream.ok) {
      const detail = await upstream.text().catch(() => "");
      return cors(json({ error: "anthropic upstream error", status: upstream.status, detail }, 502), origin);
    }

    const data = await upstream.json();
    const text = (data.content || []).map((b) => b.text || "").join("");
    const out = extractJSON(text);
    if (out == null) return cors(json({ error: "could not parse model JSON", raw: text.slice(0, 500) }, 502), origin);

    // tag provenance (objects only; arrays like season_plan pass through)
    if (!Array.isArray(out) && typeof out === "object") out.engine = "Live model";
    return cors(json(out), origin);
  },
};

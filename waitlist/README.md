# LOCK'D Sports — waitlist backend

A tiny Cloudflare Worker that captures landing-page signups into KV. Same
pattern as `ai-proxy/`: locked CORS, graceful, your keys stay server-side.

## Deploy (~3 min)

```bash
cd waitlist
wrangler kv namespace create WAITLIST     # prints an id
#   paste the id into wrangler.toml under [[kv_namespaces]] (uncomment the block)
wrangler secret put ADMIN_KEY             # pick a long random string (to read the list)
wrangler deploy                           # prints https://lockd-waitlist.<you>.workers.dev
```

## Point the landing page at it

In `docs/index.html`, set:

```js
window.LOCKD_WAITLIST_ENDPOINT = "https://lockd-waitlist.<you>.workers.dev";
```

Until that's set (or if the Worker errors), the form still shows a success
message but nothing is stored — the page never breaks.

## Read your signups

```bash
curl -H "x-admin-key: <your ADMIN_KEY>" https://lockd-waitlist.<you>.workers.dev
# -> { "count": 42, "emails": ["coach@school.edu", ...] }
```

## Notes
- Dedupes by email. Stores `{ email, school, ref, ts }`.
- CORS is locked to `lockdsports.com` + `www` in `wrangler.toml` — add your
  `*.pages.dev` preview origin there while testing.
- KV free tier is plenty for a waitlist. For exports/CRM later, swap the GET for
  a CSV dump or forward signups to email/Sheets.

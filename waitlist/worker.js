/* LOCK'D Sports — waitlist Worker
 * POST {email, school?, ref?}  -> stores the signup in KV (deduped)
 * GET  (x-admin-key header)    -> returns count + emails (admin only)
 * CORS is locked to ALLOW_ORIGIN. If the WAITLIST KV binding is absent it still
 * returns ok (no store) so the form never hard-fails.
 */
export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const cors = corsHeaders(origin, env);
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });

    if (req.method === 'POST') {
      let body = {};
      try { body = await req.json(); } catch (_) {}
      const email = String(body.email || '').trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: 'invalid email' }, 400, cors);
      if (env.WAITLIST) {
        const key = 'wl:' + email;
        const exists = await env.WAITLIST.get(key);
        if (!exists) {
          await env.WAITLIST.put(key, JSON.stringify({
            email,
            school: String(body.school || '').slice(0, 120),
            ref: String(body.ref || '').slice(0, 200),
            ts: Date.now(),
          }));
        }
      }
      return json({ ok: true }, 200, cors);
    }

    if (req.method === 'GET') {
      const key = req.headers.get('x-admin-key');
      if (!env.ADMIN_KEY || key !== env.ADMIN_KEY) return json({ error: 'unauthorized' }, 401, cors);
      if (!env.WAITLIST) return json({ count: 0, emails: [] }, 200, cors);
      const list = await env.WAITLIST.list({ prefix: 'wl:' });
      return json({ count: list.keys.length, emails: list.keys.map(k => k.name.slice(3)) }, 200, cors);
    }

    return json({ error: 'method not allowed' }, 405, cors);
  },
};

function corsHeaders(origin, env) {
  const allow = (env.ALLOW_ORIGIN || '*').split(',').map(s => s.trim());
  const ok = allow.includes('*') || allow.includes(origin);
  return {
    'Access-Control-Allow-Origin': ok ? (origin || '*') : allow[0] || '',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-admin-key',
    'Vary': 'Origin',
  };
}
function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors } });
}

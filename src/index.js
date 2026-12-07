const KEYS = ["meals", "plan", "budget", "spend", "people", "times"];

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}

async function init(db) {
  await db
    .prepare("CREATE TABLE IF NOT EXISTS store (k TEXT PRIMARY KEY, v TEXT NOT NULL, t INTEGER NOT NULL)")
    .run();
}

async function readAll(db) {
  const { results } = await db.prepare("SELECT k, v, t FROM store").all();
  const state = {}, ts = {};
  for (const row of results || []) {
    try { state[row.k] = JSON.parse(row.v); } catch (e) { continue; }
    ts[row.k] = row.t;
  }
  return { state, ts };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    if (!env.DB) return json({ error: "no-db" }, 500);

    const code = env.HOME_CODE || "";
    if (code && request.headers.get("x-home-code") !== code) {
      return json({ error: "bad-code" }, 401);
    }

    await init(env.DB);

    if (url.pathname === "/api/state" && request.method === "GET") {
      const cur = await readAll(env.DB);
      return json({ state: cur.state, ts: cur.ts, locked: !!code });
    }

    if (url.pathname === "/api/state" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: "bad-json" }, 400); }

      const incoming = (body && body.state) || {};
      const base = (body && body.base) || {};
      const cur = await readAll(env.DB);
      const now = Date.now();
      const writes = [];

      for (const k of KEYS) {
        if (!(k in incoming)) continue;
        const nv = JSON.stringify(incoming[k]);
        const ov = k in cur.state ? JSON.stringify(cur.state[k]) : null;
        if (nv === ov) continue;
        if (ov !== null && Number(base[k] || 0) < Number(cur.ts[k] || 0)) continue;
        writes.push(
          env.DB.prepare(
            "INSERT INTO store (k,v,t) VALUES (?1,?2,?3) ON CONFLICT(k) DO UPDATE SET v=?2, t=?3"
          ).bind(k, nv, now)
        );
      }

      if (writes.length) await env.DB.batch(writes);
      const out = await readAll(env.DB);
      return json({ state: out.state, ts: out.ts, saved: writes.length });
    }

    return json({ error: "not-found" }, 404);
  }
};

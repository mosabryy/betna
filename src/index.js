// بيتنا — السيرفر: بيانات مشتركة + تنبيهات تلقائية على تليجرام

const KEYS = ["meals", "plan", "budget", "spend", "people", "times"];
const TZ = "Africa/Cairo";
const DAYS = ["الأحد", "الاتنين", "التلات", "الأربع", "الخميس", "الجمعة", "السبت"];
const MONTHS = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو",
                "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];

/* ---------- أدوات ---------- */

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

async function writeKey(db, k, value) {
  await db
    .prepare("INSERT INTO store (k,v,t) VALUES (?1,?2,?3) ON CONFLICT(k) DO UPDATE SET v=?2, t=?3")
    .bind(k, JSON.stringify(value), Date.now())
    .run();
}

// الوقت المحلي في القاهرة — بيتعامل مع التوقيت الصيفي لوحده
function cairoNow() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TZ,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false
  }).formatToParts(new Date());
  const p = {};
  for (const x of parts) p[x.type] = x.value;
  const hour = Number(p.hour) % 24;
  return {
    date: p.year + "-" + p.month + "-" + p.day,
    minutes: hour * 60 + Number(p.minute)
  };
}

function niceDate(iso) {
  const a = iso.split("-");
  const d = new Date(Date.UTC(+a[0], +a[1] - 1, +a[2]));
  return DAYS[d.getUTCDay()] + " " + (+a[2]) + " " + MONTHS[+a[1] - 1];
}

function fmt(n) {
  return (Math.round(Number(n) * 100) / 100).toLocaleString("en-US");
}

function publicState(state) {
  const out = {};
  for (const k of KEYS) if (k in state) out[k] = state[k];
  return out;
}

function toMinutes(hhmm) {
  const a = String(hhmm).split(":");
  const h = Number(a[0]), m = Number(a[1]);
  if (!isFinite(h) || !isFinite(m)) return null;
  return h * 60 + m;
}

/* ---------- نص الرسالة ---------- */

function buildMessage(state, todayStr, appUrl) {
  const plan = state.plan || {};
  const dates = Object.keys(plan).filter(k => k >= todayStr).sort();

  if (!dates.length) {
    return "🍽️ لسه مفيش أكل محدد.\n\nافتحوا الأبليكيشن وحددوا أكل بكرة.";
  }

  const date = dates[0];
  const p = plan[date] || {};
  const need = Array.isArray(p.need) ? p.need : [];
  const missing = need.filter(n => !n.have);
  const when = date === todayStr ? "النهاردة" : "بكرة";
  const lines = [];

  lines.push("🍽️ أكل " + when + " (" + niceDate(date) + "): " + (p.name || "—"));

  if (missing.length) {
    lines.push("");
    lines.push("🛒 الناقص من البيت:");
    for (const n of missing) lines.push("• " + n.n + (n.q ? " — " + n.q : ""));
  } else {
    lines.push("");
    lines.push("✅ كل حاجة موجودة، مش ناقص حاجة.");
  }

  if (p.note) { lines.push(""); lines.push("📝 " + p.note); }

  // المصروف
  const month = todayStr.slice(0, 7);
  const b = (state.budget || {})[month] || {};
  const total = Number(b.total || 0) + Number(b.carry || 0);
  if (total > 0) {
    const spent = (state.spend || [])
      .filter(s => s.month === month)
      .reduce((a, s) => a + Number(s.amount || 0), 0);
    lines.push("");
    lines.push("💰 فاضل من مصروف الشهر: " + fmt(total - spent) + " ج");
  }

  if (p.by) { lines.push(""); lines.push("— حددها " + p.by); }

  return lines.join("\n");
}

async function sendTelegram(env, chat, text) {
  const token = env.TELEGRAM_TOKEN;
  if (!token || !chat) return { ok: false, error: "تليجرام مش متظبط" };
  const r = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: chat,
      text,
      disable_web_page_preview: true
    })
  });
  let body = null;
  try { body = await r.json(); } catch (e) { body = null; }
  return { ok: r.ok && body && body.ok === true, status: r.status, body };
}

/* ---------- التنبيه المجدول ---------- */

async function runNotifications(env, appUrl, force) {
  await init(env.DB);
  const cur = await readAll(env.DB);
  const now = cairoNow();

  const times = Array.isArray(cur.state.times) ? cur.state.times : [];
  const sent = (cur.state.sent && typeof cur.state.sent === "object") ? cur.state.sent : {};
  const doneToday = Array.isArray(sent[now.date]) ? sent[now.date] : [];

  let due = [];
  if (force) {
    due = ["manual"];
  } else {
    for (const t of times) {
      const m = toMinutes(t);
      if (m === null) continue;
      const diff = now.minutes - m;
      if (diff >= 0 && diff < 12 && doneToday.indexOf(t) < 0) due.push(t);
    }
  }

  if (!due.length) return { sent: 0, at: now };

  const text = buildMessage(cur.state, now.date, appUrl);

  // رقم الجروب: المحفوظ (لو الجروب اتحوّل قبل كده) وإلا اللي في الإعدادات
  let chatId = cur.state.chat || env.TELEGRAM_CHAT;
  let res = await sendTelegram(env, chatId, text);

  // تليجرام بيرد بالرقم الجديد لما الجروب يتحوّل لسوبرجروب — نحفظه ونعيد الإرسال
  const moved = res && res.body && res.body.parameters && res.body.parameters.migrate_to_chat_id;
  if (!res.ok && moved) {
    chatId = String(moved);
    await writeKey(env.DB, "chat", chatId);
    res = await sendTelegram(env, chatId, text);
  }

  if (res.ok && !force) {
    const next = {};
    next[now.date] = doneToday.concat(due);
    // سيب النهاردة وإمبارح بس
    for (const d of Object.keys(sent)) {
      if (d >= now.date) continue;
      const diffDays = (new Date(now.date) - new Date(d)) / 86400000;
      if (diffDays <= 1) next[d] = sent[d];
    }
    await writeKey(env.DB, "sent", next);
  }

  return { sent: res.ok ? due.length : 0, result: res, at: now };
}

/* ---------- نقطة الدخول ---------- */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    if (!env.DB) return json({ error: "no-db" }, 500);

    const appUrl = url.origin;

    // تجربة الإرسال يدوي: /api/notify-now?key=...
    if (url.pathname === "/api/notify-now") {
      const key = env.HOME_CODE || env.TELEGRAM_CHAT || "";
      if (!key || url.searchParams.get("key") !== String(key)) {
        return json({ error: "bad-key" }, 401);
      }
      const out = await runNotifications(env, appUrl, true);
      return json(out);
    }

    const code = env.HOME_CODE || "";
    if (code && request.headers.get("x-home-code") !== code) {
      return json({ error: "bad-code" }, 401);
    }

    await init(env.DB);

    if (url.pathname === "/api/send-now" && request.method === "POST") {
      const out = await runNotifications(env, appUrl, true);
      return json({ ok: !!(out.result && out.result.ok), result: out.result });
    }

    if (url.pathname === "/api/state" && request.method === "GET") {
      const cur = await readAll(env.DB);
      return json({ state: publicState(cur.state), ts: cur.ts, locked: !!code });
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
      return json({ state: publicState(out.state), ts: out.ts, saved: writes.length });
    }

    return json({ error: "not-found" }, 404);
  },

  async scheduled(event, env, ctx) {
    const appUrl = env.APP_URL || "https://betna.mosabry.workers.dev";
    ctx.waitUntil(runNotifications(env, appUrl, false));
  }
};

// EXTRAQT monitoring: kleine proxy tussen het dashboard en InfluxDB.
// - houdt de InfluxDB-token geheim (Worker-secret INFLUX_TOKEN)
// - controleert het wachtwoord (DASHBOARD_PASSWORD) en geeft een sessie van 30 dagen
// - laat enkel Flux-leesvragen op de ene bucket door
// Secrets: INFLUX_URL, INFLUX_ORG, INFLUX_BUCKET, INFLUX_TOKEN, DASHBOARD_PASSWORD
// Optioneel: INSTALLATIONS (JSON met namen per UUID). Namen die in het dashboard worden ingevuld, staan in KV (binding META).
// Variabele: ALLOWED_ORIGINS (komma-gescheiden)

const SESSION_DAYS = 30;
const CACHE_SECONDS = 60;
const enc = new TextEncoder();

function b64url(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmac(env, msg) {
  // sleutel hangt af van wachtwoord + token: wachtwoord wijzigen = alle sessies ongeldig
  const key = await crypto.subtle.importKey("raw", enc.encode(env.DASHBOARD_PASSWORD + "|" + env.INFLUX_TOKEN),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function newSession(env) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400;
  return `${exp}.${await hmac(env, "s" + exp)}`;
}

async function validSession(env, tok) {
  const [exp, sig] = (tok || "").split(".");
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  return safeEqual(sig, await hmac(env, "s" + exp));
}

// Flux-vragen beperken tot lezen uit de eigen bucket.
const BLOCKED = [/\bto\s*\(/, /\bwideTo\s*\(/, /\bhttp\./, /\bsql\./, /\bexperimental\b/, /\bcsv\.from\b/, /\bsecrets\b/,
  /\binfluxdb\.(api|cardinality)/, /\bbuckets\s*\(/, /\bhost\s*:/, /\btoken\s*:/, /\borg(ID)?\s*:/];
const ALLOWED_IMPORTS = new Set(["influxdata/influxdb/schema", "date", "math", "strings", "join", "array", "interpolate", "timezone"]);

function checkFlux(q) {
  if (q.length > 20000) return "Vraag te lang";
  for (const re of BLOCKED) if (re.test(q)) return "Niet toegelaten in vraag: " + re.source;
  for (const m of q.matchAll(/import\s+"([^"]+)"/g)) if (!ALLOWED_IMPORTS.has(m[1])) return "Import niet toegelaten: " + m[1];
  for (const m of q.matchAll(/bucket\s*:\s*("([^"]*)"|[^,)\s]+)/g)) if (m[2] !== "BUCKET") return 'Gebruik bucket: "BUCKET"';
  return null;
}

function cors(env, req) {
  const origin = req.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const ok = allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return ok ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "POST, GET, PUT, OPTIONS", "Access-Control-Max-Age": "86400", Vary: "Origin" } : { Vary: "Origin" };
}

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...headers } });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const h = cors(env, req);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });

    if (url.pathname === "/health") return json({ ok: true }, 200, h);

    if (url.pathname === "/login" && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      const pw = String(body.password || "");
      if (!env.DASHBOARD_PASSWORD || !safeEqual(pw, env.DASHBOARD_PASSWORD)) {
        await new Promise((r) => setTimeout(r, 800)); // vertraagt raden
        return json({ error: "Verkeerd wachtwoord" }, 401, h);
      }
      return json({ session: await newSession(env), days: SESSION_DAYS }, 200, h);
    }

    if (url.pathname === "/installations" || url.pathname.startsWith("/installations/")) {
      const auth = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      if (!(await validSession(env, auth))) return json({ error: "Niet aangemeld" }, 401, h);
      let base = {};
      try { base = JSON.parse(env.INSTALLATIONS || "{}"); } catch { base = {}; }
      const kv = env.META ? (await env.META.get("installations", "json")) || {} : {};
      if (req.method === "GET") {
        const out = { ...base };
        for (const [k, v] of Object.entries(kv)) out[k] = { ...(out[k] || {}), ...v };
        return json(out, 200, h);
      }
      if (req.method === "PUT" && env.META) {
        const id = decodeURIComponent(url.pathname.slice("/installations/".length));
        if (!id || id.length > 100) return json({ error: "Ongeldige id" }, 400, h);
        const b = await req.json().catch(() => null);
        if (!b || typeof b !== "object") return json({ error: "Ongeldige inhoud" }, 400, h);
        const clean = {};
        for (const k of ["name", "location", "note", "coords", "nominal", "backup"]) if (typeof b[k] === "string") clean[k] = b[k].slice(0, 200);
        if (typeof b.hidden === "boolean") clean.hidden = b.hidden;
        kv[id] = clean;
        await env.META.put("installations", JSON.stringify(kv));
        return json({ ok: true, [id]: clean }, 200, h);
      }
      return json({ error: "Niet toegelaten" }, 405, h);
    }

    if (url.pathname === "/query" && req.method === "POST") {
      const auth = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      if (!(await validSession(env, auth))) return json({ error: "Niet aangemeld" }, 401, h);
      const flux = await req.text();
      const bad = checkFlux(flux);
      if (bad) return json({ error: bad }, 400, h);
      const real = flux.replace(/bucket\s*:\s*"BUCKET"/g, `bucket: ${JSON.stringify(env.INFLUX_BUCKET)}`);

      // korte cache: zelfde vraag binnen 60 s komt niet opnieuw bij InfluxDB
      const digest = b64url(await crypto.subtle.digest("SHA-256", enc.encode(real)));
      const cacheKey = new Request(`https://cache.invalid/q/${digest}`);
      const cache = caches.default;
      let res = await cache.match(cacheKey);
      if (!res) {
        const up = await fetch(`${env.INFLUX_URL.replace(/\/$/, "")}/api/v2/query?org=${encodeURIComponent(env.INFLUX_ORG)}`, {
          method: "POST", body: real,
          headers: { Authorization: `Token ${env.INFLUX_TOKEN}`, "Content-Type": "application/vnd.flux", Accept: "application/csv" },
        });
        const text = await up.text();
        if (!up.ok) return json({ error: `InfluxDB ${up.status}`, detail: text.slice(0, 500) }, 502, h);
        res = new Response(text, { headers: { "Content-Type": "text/csv; charset=utf-8", "Cache-Control": `max-age=${CACHE_SECONDS}` } });
        ctx.waitUntil(cache.put(cacheKey, res.clone()));
      }
      return new Response(res.body, { status: 200, headers: { "Content-Type": "text/csv; charset=utf-8", ...h } });
    }

    return json({ error: "Niet gevonden" }, 404, h);
  },
};

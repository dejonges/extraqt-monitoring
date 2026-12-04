/* EXTRAQT Monitoring – closed-loop installaties
 * Alle data komt live uit InfluxDB via de proxy (window.EXTRAQT_PROXY).
 * Elke installatie = één measurement (UUID); sensoren zitten in de tag SensorID, waarde in veld "Value".
 */
"use strict";

const VERSION = "v0.9.1 (2026-12-04)";
const PROXY = (window.EXTRAQT_PROXY || "").replace(/\/$/, "");
const SKEY = "extraqt.session";

// ---------- instellingen voor meldingen (eigen analyses) ----------
const RULES = {
  offlineMin: 15,      // geen data langer dan dit = offline
  brineMinC: -3,       // brine naar de bron (TIP) kouder dan dit = waarschuwing
  copMin: 2.5,         // SPF over 24 u lager dan dit (bij voldoende draaiuren) = waarschuwing
  srcDtMax: 5,         // ΔT bronzijde (TRP − TIP) groter dan dit tijdens werking = debietprobleem?
  srcDtMin: 0.3,       // ΔT bronzijde kleiner dan dit tijdens werking = sensor/flow verdacht
  runKw: 0.5,          // warmtepomp telt als "in werking" boven dit thermisch vermogen
};

// ---------- profielen: welke SensorID betekent wat ----------
// Elke sleutel heeft kandidaten; de eerste die bij de installatie bestaat, wordt gebruikt.
const PROFILES = {
  ecoforest: {
    label: "Ecoforest",
    match: (s) => s.has("CondPwr") && s.has("ElecConsumptPwr"),
    map: {
      heat: ["CondPwr"], elec: ["ElecConsumptPwr"], evap: ["EvapPwr"], cop: ["COP"],
      srcIn: ["TRP"], srcOut: ["TIP"], sup: ["TIC"], ret: ["TRC"], out: ["T_exterior_medida"],
      superheat: ["Superheat"], evapT: ["EvapTemp", "Evaporation_Temperature"], condT: ["CondTemp", "Condensation_Temperature"],
      srcP: ["PCP", "Brine_circuit_press"], prodP: ["PCC", "Prod_circuit_press"], rpm: ["Compressor_RPM", "Speed"],
      starts: ["Starts_counter"], dhw: ["DHW_temp"], setp: ["TSet_Calef_1", "Tset_In"],
    },
    alarmRe: "^(Al_|Alarma_|Alarm_Staus_|Apagado_Seguridad)",
  },
  bms: {
    label: "Enkel bronmeting",
    match: (s) => s.has("201TT01_Intredetemperatuur_Aquathermie_wisselaar") || s.has("801EQ04_Actueel_vermogen_warmtepomp"),
    // Stijn 04/12: hier wordt enkel de bron gemeten, niet gekoppeld aan een warmtepomp → geen warmte/SPF
    map: {
      evap: ["301WP01_Berekend_vermogen_verdamperzijde_warmtepomp"],
      srcOut: ["201TT01_Intredetemperatuur_Aquathermie_wisselaar"],  // naar de meerwisselaar (koudste punt)
      srcIn: ["201TT02_Uittredetemperatuur_Aquathermie_wisselaar"],  // terug uit het meer
      out: ["100TT01_Buitentemperatuur_meting"], srcFlow: ["201FT01_Flowmeter_Aquathermie_wisselaar"],
    },
    alarmRe: null,
  },
};

const LABELS = {
  heat: "Warmte (condensor)", elec: "Elektrisch WP", evap: "Bron (verdamper)", cop: "COP (toestel)",
  srcIn: "Terug uit bron", srcOut: "Naar bron (koudste)", lakeIn: "Meerwisselaar in", lakeOut: "Meerwisselaar uit",
  sup: "Aanvoer afgifte", ret: "Retour afgifte", out: "Buiten", superheat: "Oververhitting",
  evapT: "Verdampingstemp.", condT: "Condensatietemp.", srcP: "Druk bronkring", prodP: "Druk afgiftekring",
  rpm: "Compressor", starts: "Starts (teller)", dhw: "Sanitair warm water", srcFlow: "Debiet meerwisselaar",
  pumpCond: "Pomp condensorzijde", pumpEvap: "Pomp verdamperzijde",
};

const SYSTEM_MEAS = /^(cpu|disk|diskio|kernel|mem|net|processes|swap|system|telegraf.*)$/;
const UUIDISH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

// ---------- hulpfuncties ----------
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const fmt = (v, d = 1) => (v == null || !isFinite(v) ? "–" : Number(v).toLocaleString("nl-BE", { minimumFractionDigits: d, maximumFractionDigits: d }));
const fmtTime = (t) => (t ? new Date(t).toLocaleString("nl-BE", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "–");
function ago(t) {
  if (!t) return "nooit";
  const m = (Date.now() - new Date(t)) / 60000;
  if (m < 2) return "zonet";
  if (m < 90) return `${Math.round(m)} min geleden`;
  if (m < 48 * 60) return `${Math.round(m / 60)} u geleden`;
  return `${Math.round(m / 1440)} dagen geleden`;
}
const fluxStr = (s) => JSON.stringify(String(s));
const orEq = (col, vals) => vals.map((v) => `r.${col} == ${fluxStr(v)}`).join(" or ");

// ---------- API ----------
function session() { try { return localStorage.getItem(SKEY) || ""; } catch { return ""; } }
function setSession(s) { try { s ? localStorage.setItem(SKEY, s) : localStorage.removeItem(SKEY); } catch {} }

class AuthError extends Error {}

async function api(path, opts = {}) {
  if (!PROXY) throw new Error("Proxy-adres ontbreekt (config.js)");
  const r = await fetch(PROXY + path, { ...opts, headers: { Authorization: "Bearer " + session(), ...(opts.headers || {}) } });
  if (r.status === 401) { setSession(""); showLogin(); throw new AuthError("Niet aangemeld"); }
  if (!r.ok) {
    let msg = r.status + "";
    try { const j = await r.json(); msg = j.error + (j.detail ? ": " + j.detail : ""); } catch {}
    throw new Error(msg);
  }
  return r;
}

// Flux-vraag → rijen (objecten). Annotated CSV met blokken per tabel.
function parseCsvLine(line) {
  const out = []; let cur = ""; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}
function parseFluxCsv(text) {
  const rows = []; let head = null;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) { head = null; continue; }
    if (raw.startsWith("#")) continue;
    const cells = parseCsvLine(raw);
    if (!head) { head = cells; continue; }
    if (cells.join() === head.join()) continue;
    const o = {};
    head.forEach((h, i) => { if (h && h !== "result" && h !== "table") o[h] = cells[i]; });
    rows.push(o);
  }
  return rows;
}
async function flux(q) {
  const r = await api("/query", { method: "POST", body: q, headers: { "Content-Type": "text/plain" } });
  return parseFluxCsv(await r.text());
}

// eenvoudige wachtrij: max N gelijktijdige vragen
function limiter(n) {
  let active = 0; const queue = [];
  const next = () => { if (active >= n || !queue.length) return; active++; const { fn, res, rej } = queue.shift(); fn().then(res, rej).finally(() => { active--; next(); }); };
  return (fn) => new Promise((res, rej) => { queue.push({ fn, res, rej }); next(); });
}
const limit = limiter(6);

// ---------- data per installatie ----------
const state = { config: {}, list: null, inst: {} };

const BASE = (m, range) => `from(bucket: "BUCKET") |> range(${range}) |> filter(fn: (r) => r._measurement == ${fluxStr(m)} and r._field == "Value")`;

async function loadLatest(m) {
  const rows = await flux(`${BASE(m, "start: -30d")} |> last() |> keep(columns: ["_time", "_value", "SensorID"])`);
  const latest = {}; let lastTime = null;
  for (const r of rows) {
    if (!r.SensorID) continue;
    latest[r.SensorID] = { v: parseFloat(r._value), t: r._time };
    if (!lastTime || r._time > lastTime) lastTime = r._time;
  }
  const sensors = new Set(Object.keys(latest));
  let type = null;
  for (const [k, p] of Object.entries(PROFILES)) if (p.match(sensors)) { type = k; break; }
  const map = {};
  if (type) for (const [k, cands] of Object.entries(PROFILES[type].map)) { const hit = cands.find((c) => sensors.has(c)); if (hit) map[k] = hit; }
  return { m, latest, lastTime, sensors, type, map };
}

// uurgemiddelden van warmte en elektriciteit (kW → kWh per uur)
async function loadHourly(inst, range) {
  const ids = [inst.map.heat, inst.map.elec].filter(Boolean);
  if (!ids.length) return [];
  const rows = await flux(`${BASE(inst.m, range)} |> filter(fn: (r) => ${orEq("SensorID", ids)}) |> aggregateWindow(every: 1h, fn: mean, createEmpty: false) |> keep(columns: ["_time", "_value", "SensorID"])`);
  const byT = new Map();
  for (const r of rows) {
    const o = byT.get(r._time) || { t: r._time, heat: null, elec: null };
    const v = parseFloat(r._value);
    if (r.SensorID === inst.map.heat) o.heat = v; else if (r.SensorID === inst.map.elec) o.elec = v;
    byT.set(r._time, o);
  }
  return [...byT.values()].sort((a, b) => (a.t < b.t ? -1 : 1));
}

async function loadAlarmMax(inst, range) {
  const re = inst.type && PROFILES[inst.type].alarmRe;
  if (!re) return [];
  const rows = await flux(`${BASE(inst.m, range)} |> filter(fn: (r) => r.SensorID =~ /${re}/) |> max() |> filter(fn: (r) => r._value > 0) |> keep(columns: ["_time", "_value", "SensorID"])`);
  return rows.map((r) => ({ id: r.SensorID, t: r._time, v: parseFloat(r._value) }));
}

function energy(hours, sinceMs) {
  let heat = 0, elec = 0, run = 0, n = 0;
  for (const h of hours) {
    if (new Date(h.t).getTime() <= sinceMs) continue;
    n++;
    if (h.heat != null) heat += h.heat;
    if (h.elec != null) elec += h.elec;
    if ((h.heat ?? 0) > RULES.runKw) run++;
  }
  return { heat, elec, spf: elec > 0.5 ? heat / elec : null, run, n };
}

function activeAlarms(inst) {
  const re = inst.type && PROFILES[inst.type].alarmRe;
  if (!re) return [];
  const rx = new RegExp(re);
  return Object.entries(inst.latest).filter(([k, o]) => rx.test(k) && o.v > 0).map(([k]) => k);
}

// eigen analyses → lijst meldingen {level, text}
function evaluate(inst) {
  const out = [];
  const L = inst.latest; const M = inst.map;
  const val = (k) => (M[k] && L[M[k]] ? L[M[k]].v : null);
  const minAgo = inst.lastTime ? (Date.now() - new Date(inst.lastTime)) / 60000 : Infinity;
  if (minAgo > RULES.offlineMin) out.push({ level: "critical", text: `Geen data sinds ${inst.lastTime ? fmtTime(inst.lastTime) : "30+ dagen"}` });
  const act = activeAlarms(inst);
  if (act.length) out.push({ level: "critical", text: `Actief alarm: ${act.join(", ")}` });
  if (inst.alarms7d && inst.alarms7d.length) {
    const past = inst.alarms7d.filter((a) => !act.includes(a.id)).map((a) => a.id);
    if (past.length) out.push({ level: "warning", text: `Alarm in laatste 7 dagen: ${past.join(", ")}` });
  }
  const running = (val("heat") ?? 0) > RULES.runKw;
  const tOut = val("srcOut"), tIn = val("srcIn");
  if (minAgo <= RULES.offlineMin) {
    if (tOut != null && tOut < RULES.brineMinC) out.push({ level: "warning", text: `Brine naar bron ${fmt(tOut)} °C (< ${RULES.brineMinC} °C)` });
    if (running && tOut != null && tIn != null) {
      const dt = tIn - tOut;
      if (dt > RULES.srcDtMax) out.push({ level: "warning", text: `ΔT bronzijde ${fmt(dt)} K: laag debiet?` });
      if (dt < RULES.srcDtMin) out.push({ level: "warning", text: `ΔT bronzijde ${fmt(dt)} K: sensor of debiet nakijken` });
    }
  }
  if (inst.e24 && inst.e24.run >= 3 && inst.e24.spf != null && inst.e24.spf < RULES.copMin)
    out.push({ level: "warning", text: `SPF 24 u ${fmt(inst.e24.spf, 2)} (< ${RULES.copMin})` });
  return out;
}

function statusOf(inst) {
  if (inst.error) return { cls: "offline", text: "Fout" };
  if (!inst.lastTime) return { cls: "offline", text: "Geen data" };
  const issues = inst.issues || [];
  if (issues.some((i) => i.text.startsWith("Geen data"))) return { cls: "offline", text: "Offline" };
  if (issues.some((i) => i.level === "critical")) return { cls: "critical", text: "Alarm" };
  if (issues.some((i) => i.level === "warning")) return { cls: "warning", text: "Let op" };
  return { cls: "ok", text: "OK" };
}

const nameOf = (m) => (state.config[m] && state.config[m].name) || m.slice(0, 8);

// ---------- login ----------
function showLogin() {
  $("#login").hidden = false;
  setTimeout(() => $("#pw").focus(), 50);
}
$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#loginErr").hidden = true;
  try {
    const r = await fetch(PROXY + "/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: $("#pw").value }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.status);
    setSession(j.session);
    $("#pw").value = "";
    $("#login").hidden = true;
    start();
  } catch (err) {
    $("#loginErr").textContent = err.message;
    $("#loginErr").hidden = false;
  }
});
$("#logout").addEventListener("click", () => { setSession(""); location.hash = "#/"; showLogin(); });
$("#refresh").addEventListener("click", () => { state.list = null; state.inst = {}; route(); });
$("#ver").textContent = VERSION;

// ---------- overzicht ----------
async function loadList() {
  if (state.list) return state.list;
  const rows = await flux(`import "influxdata/influxdb/schema"\nschema.measurements(bucket: "BUCKET", start: -3650d)`);
  const all = rows.map((r) => r._value).filter(Boolean);
  state.list = all.filter((m) => !SYSTEM_MEAS.test(m) && (UUIDISH.test(m) || state.config[m]));
  return state.list;
}

const SORT = { key: "status", dir: 1 };
const STATUS_ORDER = { critical: 0, warning: 1, offline: 2, ok: 3 };

async function renderOverview() {
  const app = $("#app");
  app.innerHTML = `
    <div class="head"><div><h2>Installaties</h2><div class="muted">Warmtepompen op een gesloten bron · live uit InfluxDB</div></div>
      <div class="muted" id="ovProgress">Laden…</div></div>
    <div class="tiles" id="ovTiles"></div>
    <div class="card" style="margin-bottom:16px"><h3>Meldingen</h3><ul class="issues" id="ovIssues"><li class="muted">Bezig met analyseren…</li></ul></div>
    <div class="card tablewrap"><table id="ovTable"><thead><tr>
      <th data-k="status" class="l">Status</th><th data-k="name" class="l">Installatie</th><th data-k="last" class="l">Laatste data</th>
      <th data-k="heatNow">Warmte nu<br>kW</th><th data-k="copNow">COP nu</th><th data-k="src">Bron in/uit<br>°C</th>
      <th data-k="h24">Warmte 24 u<br>kWh</th><th data-k="spf24">SPF 24 u</th><th data-k="h7">Warmte 7 d<br>kWh</th><th data-k="spf7">SPF 7 d</th><th data-k="run7">Draaiuren 7 d</th>
    </tr></thead><tbody></tbody></table>
    <p class="note">SPF = geleverde warmte ÷ elektrisch verbruik warmtepomp (uurgemiddelden). Draaiuren = uren met warmte &gt; ${RULES.runKw} kW.</p></div>
    <details class="card" style="margin-top:16px" id="ovOther"><summary>Andere meetreeksen en installaties zonder data</summary><div id="ovOtherBody" class="tablewrap"></div></details>`;

  app.querySelectorAll("th[data-k]").forEach((th) => th.addEventListener("click", () => {
    SORT.dir = SORT.key === th.dataset.k ? -SORT.dir : 1; SORT.key = th.dataset.k; drawTable();
  }));

  const list = await loadList();
  let done = 0;
  const prog = () => { const p = $("#ovProgress"); if (p) p.textContent = done < list.length ? `${done}/${list.length} reeksen geladen…` : `Bijgewerkt ${fmtTime(new Date())}`; };
  prog();
  await Promise.all(list.map((m) => limit(async () => {
    try {
      if (!state.inst[m]) state.inst[m] = await loadLatest(m);
      const inst = state.inst[m];
      if (inst.type && inst.lastTime && !inst.hours) {
        const [hours, alarms] = await Promise.all([loadHourly(inst, "start: -7d"), loadAlarmMax(inst, "start: -7d")]);
        inst.hours = hours; inst.alarms7d = alarms;
        inst.e24 = energy(hours, Date.now() - 86400e3);
        inst.e7 = energy(hours, Date.now() - 7 * 86400e3);
      }
      inst.issues = evaluate(inst);
    } catch (err) {
      if (err instanceof AuthError) throw err;
      state.inst[m] = { m, error: err.message, latest: {}, sensors: new Set(), map: {}, issues: [{ level: "critical", text: "Fout bij laden: " + err.message }] };
    }
    done++; prog(); drawTable();
  })));
  drawTable();
}

function rowData(inst) {
  const L = inst.latest, M = inst.map;
  const v = (k) => (M[k] && L[M[k]] ? L[M[k]].v : null);
  const heatNow = v("heat"), elecNow = v("elec");
  const copNow = v("cop") ?? (heatNow != null && elecNow > 0.3 ? heatNow / elecNow : null);
  const st = statusOf(inst);
  return {
    inst, st, status: STATUS_ORDER[st.cls], name: nameOf(inst.m).toLowerCase(), last: inst.lastTime || "",
    heatNow, copNow, src: v("srcIn"), srcOut: v("srcOut"),
    h24: inst.e24?.heat, spf24: inst.e24?.spf, h7: inst.e7?.heat, spf7: inst.e7?.spf, run7: inst.e7?.run,
  };
}

function drawTable() {
  const tb = $("#ovTable tbody"); if (!tb) return;
  const all = Object.values(state.inst);
  const hp = all.filter((i) => i.type && !(state.config[i.m] || {}).hidden);
  const rows = hp.map(rowData).sort((a, b) => {
    const x = a[SORT.key], y = b[SORT.key];
    if (x == null && y == null) return 0; if (x == null) return 1; if (y == null) return -1;
    return (x < y ? -1 : x > y ? 1 : 0) * SORT.dir;
  });
  tb.innerHTML = rows.map((r) => `<tr data-m="${esc(r.inst.m)}">
    <td class="l"><span class="badge ${r.st.cls}">${r.st.text}</span></td>
    <td class="l"><div class="name">${esc(nameOf(r.inst.m))}</div><div class="uuid">${state.config[r.inst.m]?.location ? esc(state.config[r.inst.m].location) + " · " : ""}${esc(PROFILES[r.inst.type].label)} · ${esc(r.inst.m.slice(0, 8))}</div></td>
    <td class="l">${ago(r.inst.lastTime)}</td>
    <td>${fmt(r.heatNow)}</td><td>${fmt(r.copNow)}</td><td>${fmt(r.src)} / ${fmt(r.srcOut)}</td>
    <td>${fmt(r.h24, 0)}</td><td>${fmt(r.spf24, 2)}</td><td>${fmt(r.h7, 0)}</td><td>${fmt(r.spf7, 2)}</td><td>${fmt(r.run7, 0)}</td></tr>`).join("")
    || `<tr><td colspan="11" class="l muted">Nog geen installaties geladen…</td></tr>`;
  tb.querySelectorAll("tr[data-m]").forEach((tr) => tr.addEventListener("click", () => { location.hash = "#/i/" + encodeURIComponent(tr.dataset.m); }));

  // tegels
  const sts = rows.map((r) => r.st.cls);
  const cnt = (c) => sts.filter((s) => s === c).length;
  const sum = (k) => rows.reduce((a, r) => a + (r.inst.e24 ? r.inst.e24[k] : 0), 0);
  const h = sum("heat"), e = sum("elec");
  $("#ovTiles").innerHTML = [
    tile("Installaties", rows.length, "", `${cnt("ok")} OK`),
    tile("Alarm", cnt("critical"), "", "actief alarm"),
    tile("Let op", cnt("warning"), "", "afwijking in analyse"),
    tile("Offline", cnt("offline"), "", `geen data > ${RULES.offlineMin} min`),
    tile("Warmte 24 u", fmt(h, 0), "kWh", "alle installaties"),
    tile("SPF 24 u", fmt(e > 0 ? h / e : null, 2), "", "gewogen over alle installaties"),
  ].join("");

  // meldingen
  const iss = [];
  for (const r of rows) for (const i of r.inst.issues || []) iss.push({ ...i, m: r.inst.m });
  iss.sort((a, b) => (a.level === b.level ? 0 : a.level === "critical" ? -1 : 1));
  const ul = $("#ovIssues");
  if (ul) ul.innerHTML = iss.length ? iss.map((i) => `<li><span class="badge ${i.level}">${i.level === "critical" ? "Alarm" : "Let op"}</span>
      <a href="#/i/${encodeURIComponent(i.m)}">${esc(nameOf(i.m))}</a><span>${esc(i.text)}</span></li>`).join("")
    : `<li class="muted">Geen meldingen.</li>`;

  // andere reeksen
  const others = all.filter((i) => !i.type || (state.config[i.m] || {}).hidden);
  const body = $("#ovOtherBody");
  if (body) body.innerHTML = `<table><thead><tr><th class="l">Reeks</th><th class="l">Sensoren</th><th class="l">Laatste data</th></tr></thead><tbody>${
    others.sort((a, b) => ((b.lastTime || "") > (a.lastTime || "") ? 1 : -1)).map((i) => `<tr data-m="${esc(i.m)}"><td class="l">${esc(nameOf(i.m))} <span class="uuid">${esc(i.m)}</span></td>
      <td class="l">${i.sensors ? i.sensors.size : 0}</td><td class="l">${ago(i.lastTime)}</td></tr>`).join("")}</tbody></table>`;
  body?.querySelectorAll("tr[data-m]").forEach((tr) => tr.addEventListener("click", () => { location.hash = "#/i/" + encodeURIComponent(tr.dataset.m); }));
}

function tile(l, v, unit, d) {
  return `<div class="tile"><div class="l">${esc(l)}</div><div class="v">${v}${unit ? `<small>${esc(unit)}</small>` : ""}</div><div class="d">${esc(d)}</div></div>`;
}

// ---------- detail ----------
const PERIODS = [
  { k: "24h", label: "24 u", range: "start: -24h", every: "5m", ms: 86400e3 },
  { k: "7d", label: "7 d", range: "start: -7d", every: "15m", ms: 7 * 86400e3 },
  { k: "30d", label: "30 d", range: "start: -30d", every: "1h", ms: 30 * 86400e3 },
  { k: "90d", label: "90 d", range: "start: -90d", every: "3h", ms: 90 * 86400e3 },
  { k: "1y", label: "1 jaar", range: "start: -365d", every: "1d", ms: 365 * 86400e3 },
];
let detailPeriod = PERIODS[1];
let customRange = null;

function periodSpec() {
  if (!customRange) return detailPeriod;
  const { from, to } = customRange;
  const ms = to - from;
  const every = ms <= 2 * 86400e3 ? "5m" : ms <= 10 * 86400e3 ? "15m" : ms <= 45 * 86400e3 ? "1h" : ms <= 120 * 86400e3 ? "3h" : "1d";
  return { k: "custom", label: "eigen", range: `start: ${new Date(from).toISOString()}, stop: ${new Date(to).toISOString()}`, every, ms };
}

async function renderDetail(m) {
  const app = $("#app");
  app.innerHTML = `<div class="spin">Laden…</div>`;
  if (!state.inst[m] || !state.inst[m].latest) state.inst[m] = await loadLatest(m);
  const inst = state.inst[m];
  if (!inst.issues) inst.issues = evaluate(inst);
  const P = periodSpec();
  const st = statusOf(inst);
  const typeLabel = inst.type ? PROFILES[inst.type].label : "Onbekend type";
  const cfg = state.config[m] || {};

  app.innerHTML = `
    <div class="head">
      <div><a href="#/">← Alle installaties</a>
        <h2 style="margin-top:6px">${esc(nameOf(m))} <span class="badge ${st.cls}">${st.text}</span></h2>
        <div class="muted">${esc(typeLabel)}${cfg.location ? " · " + esc(cfg.location) : ""} · ${esc(m)} · laatste data ${ago(inst.lastTime)}
          · <a href="#" id="editMeta">Naam wijzigen</a></div>
        ${cfg.note ? `<div class="note">${esc(cfg.note)}</div>` : ""}
        <form id="metaForm" class="card row" style="margin-top:8px" hidden>
          <input id="mName" placeholder="Naam" value="${esc(cfg.name || "")}">
          <input id="mLoc" placeholder="Locatie (gemeente)" value="${esc(cfg.location || "")}">
          <input id="mCoords" placeholder="Coördinaten lat, lon (optioneel)" value="${esc(cfg.coords || "")}">
          <input id="mNom" placeholder="Nominaal WP-vermogen kW" value="${esc(cfg.nominal || "")}" style="width:190px">
          <input id="mBackup" placeholder="Bijverwarming (bv. gasketel 40 kW)" value="${esc(cfg.backup || "")}" style="min-width:220px">
          <input id="mNote" placeholder="Opmerking" value="${esc(cfg.note || "")}" style="min-width:220px">
          <label class="muted"><input type="checkbox" id="mHidden" ${cfg.hidden ? "checked" : ""}> verbergen in lijst</label>
          <button class="primary" type="submit">Bewaren</button><span id="mMsg" class="muted"></span>
        </form></div>
      <div class="row">
        <div class="seg" id="periods">${PERIODS.map((p) => `<button data-k="${p.k}" class="${!customRange && p.k === detailPeriod.k ? "on" : ""}">${p.label}</button>`).join("")}</div>
        <input type="date" id="from"> <span class="muted">tot</span> <input type="date" id="to"> <button id="applyRange">Toon</button>
      </div>
    </div>
    <div class="tiles" id="dTiles"><div class="spin">Berekenen…</div></div>
    <div class="card" style="margin-bottom:16px"><h3>Meldingen</h3><ul class="issues" id="dIssues"></ul></div>
    ${inst.type ? `<div class="card" style="margin-bottom:16px"><div class="row" style="justify-content:space-between"><h3>Processchema (actueel)</h3><span class="note" id="schemaTime"></span></div><div id="schema" class="schema"></div></div>` : ""}
    <div class="grid2">
      <div class="card"><h3>Vermogen (kW)</h3><div class="chart" id="cPower"></div></div>
      <div class="card"><h3>COP (warmte ÷ elektrisch)</h3><div class="chart" id="cCop"></div></div>
      <div class="card"><h3>Brontemperaturen (°C)</h3><div class="chart" id="cSrc"></div></div>
      <div class="card"><h3>Afgifte en buiten (°C)</h3><div class="chart" id="cSup"></div></div>
      <div class="card"><h3>Energie per dag (kWh)</h3><div class="chart" id="cDay"></div></div>
      <div class="card"><h3>SPF per dag</h3><div class="chart" id="cSpf"></div></div>
    </div>
    <h2 style="margin:8px 0 12px">Analyses</h2>
    <div class="card" style="margin-bottom:16px"><div class="row" style="justify-content:space-between"><h3 style="margin:0">Warmtevraag per maand: werkelijk tegenover verwacht</h3>
      <label class="row" style="gap:6px;cursor:pointer"><input type="checkbox" id="aClimate" checked style="padding:0"> Automatische klimaatcorrectie</label></div>
      <div class="chart tall" id="aDemand"></div><div class="tiles" id="aDemandTiles" style="margin:8px 0 0"></div><div class="note" id="aDemandNote"></div></div>
    <div class="grid2" id="anaGrid">
      <div class="card"><h3>Stooklijn: aanvoer tegenover buitentemperatuur</h3><div class="chart" id="aCurve"></div><div class="note" id="aCurveNote"></div></div>
      <div class="card"><h3>Vermogen tegenover buitentemperatuur (per dag)</h3><p id="aSigHead" style="margin:0 0 6px"></p><div class="chart tall" id="aSig"></div><div class="note" id="aSigNote"></div></div>
      <div class="card"><h3>Starts per dag tegenover buitentemperatuur</h3><p id="aSbtHead" style="margin:0 0 6px"></p><div class="chart" id="aSbt"></div><div class="note">Bij aan/uit-werking is het aantal starts het hoogst rond 50 % looptijd: daaronder geeft kouder weer méér starts, daarboven minder. Veel starts bij zacht weer wijzen op een te groot vermogen of een te krappe hysteresis.</div></div>
      <div class="card"><h3>Draaitijd en pauze per cyclus tegenover buitentemperatuur</h3><p id="aCycHead" style="margin:0 0 6px"></p><div class="chart" id="aCyc"></div><div class="note">Per dag de mediaan van de draaitijd (compressor aan, warmte &gt; ${RULES.runKw} kW) en van de pauze tot de volgende start. Korte, vaste draaitijden met kortere pauzes bij kou wijzen op pendelen.</div></div>
      <div class="card"><h3>Compressorstarts per dag</h3><div class="chart" id="aStarts"></div><div class="note">Geteld als overgang van uit naar aan (warmte &gt; ${RULES.runKw} kW), op minuutdata.</div></div>
      <div class="card"><h3>Draaiuren per dag</h3><div class="chart" id="aRun"></div></div>
            <div class="card"><h3>ΔT bron en afgifte tijdens werking (K)</h3><div class="chart" id="aDt"></div><div class="note" id="aDtNote"></div></div>
    </div>
    <div class="card" style="margin-bottom:16px"><h3>Alarmen in deze periode</h3><div id="dAlarms" class="tablewrap muted">Laden…</div></div>
    <div class="card" style="margin-bottom:16px"><h3>Sensor bekijken</h3>
      <div class="row"><select id="sensSel" multiple size="1" style="min-width:260px"></select><button id="sensGo">Toon</button>
      <span class="note">Cmd/Ctrl-klik om tot 4 sensoren te kiezen.</span></div>
      <div class="chart tall" id="cSens"><div class="spin">Kies een of meer sensoren.</div></div></div>
    <details class="card"><summary>Alle huidige waarden (${inst.sensors.size} sensoren)</summary>
      <input id="valFilter" placeholder="Filter…" style="margin:8px 0"><div class="tablewrap" id="dVals"></div></details>`;

  $("#editMeta").addEventListener("click", (e) => { e.preventDefault(); $("#metaForm").hidden = !$("#metaForm").hidden; });
  $("#metaForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = { name: $("#mName").value.trim(), location: $("#mLoc").value.trim(), coords: $("#mCoords").value.trim(), nominal: $("#mNom").value.trim(), backup: $("#mBackup").value.trim(), note: $("#mNote").value.trim(), hidden: $("#mHidden").checked };
    try {
      await api("/installations/" + encodeURIComponent(m), { method: "PUT", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
      state.config[m] = { ...(state.config[m] || {}), ...body };
      renderDetail(m);
    } catch (err) { $("#mMsg").textContent = "Bewaren mislukt: " + err.message; }
  });

  $("#periods").querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
    customRange = null; detailPeriod = PERIODS.find((p) => p.k === b.dataset.k); renderDetail(m);
  }));
  if (customRange) { $("#from").valueAsNumber = customRange.from; $("#to").valueAsNumber = customRange.to - 86400e3; }
  $("#applyRange").addEventListener("click", () => {
    const f = $("#from").valueAsNumber, t = $("#to").valueAsNumber;
    if (!isFinite(f) || !isFinite(t) || t < f) return;
    customRange = { from: f, to: t + 86400e3 }; renderDetail(m);
  });

  // huidige waarden
  const drawVals = () => {
    const q = ($("#valFilter").value || "").toLowerCase();
    const rows = Object.entries(inst.latest).filter(([k]) => k.toLowerCase().includes(q)).sort();
    $("#dVals").innerHTML = `<table><thead><tr><th class="l">Sensor</th><th>Waarde</th><th class="l">Tijd</th></tr></thead><tbody>${
      rows.map(([k, o]) => `<tr><td class="l">${esc(k)}</td><td>${fmt(o.v, 2)}</td><td class="l">${fmtTime(o.t)}</td></tr>`).join("")}</tbody></table>`;
  };
  $("#valFilter").addEventListener("input", drawVals); drawVals();

  // sensorlijst
  const sel = $("#sensSel");
  sel.innerHTML = [...inst.sensors].sort().map((s) => `<option>${esc(s)}</option>`).join("");
  sel.size = 6;
  $("#sensGo").addEventListener("click", () => {
    const ids = [...sel.selectedOptions].map((o) => o.value).slice(0, 4);
    if (ids.length) plotSensors(inst, ids, P, "cSens");
  });

  if (!inst.type) {
    $("#dTiles").innerHTML = `<div class="muted">Geen warmtepompprofiel herkend voor deze reeks; gebruik "Sensor bekijken".</div>`;
    $("#dIssues").innerHTML = (inst.issues || []).map((i) => `<li><span class="badge ${i.level}">${i.level === "critical" ? "Alarm" : "Let op"}</span>${esc(i.text)}</li>`).join("") || `<li class="muted">Geen meldingen.</li>`;
    $("#dAlarms").textContent = "–";
    document.querySelectorAll(".grid2").forEach((g) => (g.hidden = true));
    return;
  }

  drawSchema(inst);

  // reeksen ophalen
  const M = inst.map;
  const keys = ["heat", "elec", "evap", "srcIn", "srcOut", "lakeIn", "lakeOut", "sup", "ret", "out"].filter((k) => M[k]);
  const ids = keys.map((k) => M[k]);
  const [series, alarms, hours] = await Promise.all([
    flux(`${BASE(m, P.range)} |> filter(fn: (r) => ${orEq("SensorID", ids)}) |> aggregateWindow(every: ${P.every}, fn: mean, createEmpty: true) |> keep(columns: ["_time", "_value", "SensorID"])`),
    PROFILES[inst.type].alarmRe
      ? flux(`${BASE(m, P.range)} |> filter(fn: (r) => r.SensorID =~ /${PROFILES[inst.type].alarmRe}/) |> aggregateWindow(every: ${P.every}, fn: max, createEmpty: false) |> filter(fn: (r) => r._value > 0) |> keep(columns: ["_time", "_value", "SensorID"])`)
      : Promise.resolve([]),
    loadHourly(inst, P.range),
  ]);
  const S = {};
  for (const r of series) {
    const k = keys.find((kk) => M[kk] === r.SensorID); if (!k) continue;
    (S[k] = S[k] || { x: [], y: [] });
    S[k].x.push(r._time); S[k].y.push(r._value === "" ? null : parseFloat(r._value));
  }

  // KPI's over de periode
  const e = energy(hours, 0);
  const minOf = (k) => (S[k] ? Math.min(...S[k].y.filter((v) => v != null)) : null);
  const avgOf = (k) => { if (!S[k]) return null; const a = S[k].y.filter((v) => v != null); return a.length ? a.reduce((x, y) => x + y, 0) / a.length : null; };
  let starts = null;
  if (S.heat && P.ms <= 8 * 86400e3) { starts = 0; let prev = null; for (const v of S.heat.y) { if (v == null) continue; const on = v > RULES.runKw; if (on && prev === false) starts++; prev = on; } }
  const cover = hours.length / Math.max(1, Math.round(P.ms / 3600e3));
  $("#dTiles").innerHTML = [
    tile("Warmte", fmt(e.heat, 0), "kWh", "geleverd door WP"),
    tile("Elektriciteit WP", fmt(e.elec, 0), "kWh", "compressor + regeling"),
    tile("SPF", fmt(e.spf, 2), "", "warmte ÷ elektriciteit"),
    tile("Draaiuren", fmt(e.run, 0), "u", `van ${hours.length} u met data`),
    tile("Bron gemiddeld", `${fmt(avgOf("srcIn"))} / ${fmt(avgOf("srcOut"))}`, "°C", "in / uit"),
    tile("Brine min. naar bron", fmt(minOf("srcOut")), "°C", `waarschuwing < ${RULES.brineMinC} °C`),
    starts != null ? tile("Starts (geschat)", starts, "", `≈ ${fmt(starts / (P.ms / 86400e3), 1)} per dag`) : "",
    tile("Datadekking", fmt(Math.min(100, cover * 100), 0), "%", "uren met meting"),
    S.out ? `<div class="tile" id="tWeather"><div class="l">Buitenvoeler − weerdienst</div><div class="v">…</div><div class="d">gemiddeld verschil</div></div>` : "",
  ].join("");

  $("#dIssues").innerHTML = (inst.issues || []).map((i) => `<li><span class="badge ${i.level}">${i.level === "critical" ? "Alarm" : "Let op"}</span>${esc(i.text)}</li>`).join("") || `<li class="muted">Geen meldingen op dit moment.</li>`;

  // alarmen samenvatten per sensor
  const A = {};
  for (const r of alarms) { const a = (A[r.SensorID] = A[r.SensorID] || { n: 0, first: r._time, last: r._time, max: 0 }); a.n++; if (r._time < a.first) a.first = r._time; if (r._time > a.last) a.last = r._time; a.max = Math.max(a.max, parseFloat(r._value)); }
  const ak = Object.keys(A).sort();
  $("#dAlarms").innerHTML = PROFILES[inst.type].alarmRe
    ? (ak.length ? `<table><thead><tr><th class="l">Alarm</th><th>Intervallen actief (${P.every})</th><th class="l">Eerste</th><th class="l">Laatste</th><th>Max</th></tr></thead><tbody>${
        ak.map((k) => `<tr><td class="l">${esc(k)}</td><td>${A[k].n}</td><td class="l">${fmtTime(A[k].first)}</td><td class="l">${fmtTime(A[k].last)}</td><td>${fmt(A[k].max, 1)}</td></tr>`).join("")}</tbody></table>`
      : "Geen alarmen in deze periode.")
    : "Dit type stuurt geen alarmbits door.";

  // grafieken
  const line = (k, color, dash) => S[k] && { x: S[k].x, y: S[k].y, name: LABELS[k], type: "scatter", mode: "lines", line: { color: css(color), width: 2, dash }, connectgaps: false, hovertemplate: "%{y:.1f}" };
  plot("cPower", [line("heat", "--s1"), line("elec", "--s2"), line("evap", "--s3")], "kW");
  plot("cSrc", [line("srcIn", "--s1"), line("srcOut", "--s7"), line("lakeIn", "--s3"), line("lakeOut", "--s4")], "°C",
    { shapes: [{ type: "line", xref: "paper", x0: 0, x1: 1, y0: RULES.brineMinC, y1: RULES.brineMinC, line: { color: css("--critical"), width: 1, dash: "dot" } }] });
  plot("cSup", [line("sup", "--s2"), line("ret", "--s5"), line("out", "--s6")], "°C");
  addWeather(cfg, P, S, line).catch((err) => setWeatherNote("Weerdienst niet beschikbaar: " + err.message));
  renderAnalyses(inst, P, S).catch((err) => { if (!(err instanceof AuthError)) $("#aCurveNote").textContent = "Fout bij analyses: " + err.message; });
  if (S.heat && S.elec) {
    const y = S.heat.y.map((h, i) => { const el = S.elec.y[i]; return h != null && el != null && el > 0.3 && h > RULES.runKw ? h / el : null; });
    plot("cCop", [{ x: S.heat.x, y, name: "COP", type: "scatter", mode: "lines", line: { color: css("--s1"), width: 2 }, connectgaps: false, hovertemplate: "%{y:.2f}" }], "",
      { showlegend: false, yaxis: { rangemode: "tozero" } });
  }
  // per dag (Brusselse dag)
  const D = new Map();
  for (const h of hours) {
    const d = new Date(new Date(h.t).getTime() - 1).toLocaleDateString("sv-SE", { timeZone: "Europe/Brussels" });
    const o = D.get(d) || { heat: 0, elec: 0 }; o.heat += h.heat ?? 0; o.elec += h.elec ?? 0; D.set(d, o);
  }
  const days = [...D.keys()].sort();
  plot("cDay", [
    { x: days, y: days.map((d) => D.get(d).heat), name: "Warmte", type: "bar", marker: { color: css("--s1") }, hovertemplate: "%{y:.0f} kWh" },
    { x: days, y: days.map((d) => D.get(d).elec), name: "Elektriciteit", type: "bar", marker: { color: css("--s2") }, hovertemplate: "%{y:.0f} kWh" },
  ], "kWh", { barmode: "group", bargap: 0.25, bargroupgap: 0.08 });
  plot("cSpf", [{ x: days, y: days.map((d) => (D.get(d).elec > 1 ? D.get(d).heat / D.get(d).elec : null)), name: "SPF", type: "scatter", mode: "lines+markers",
    line: { color: css("--s1"), width: 2 }, marker: { size: 8 }, hovertemplate: "%{y:.2f}" }], "", { showlegend: false, yaxis: { rangemode: "tozero" } });
}

// ---------- ontwerpvermogen en starts tegenover buitentemperatuur ----------
function renderDesignLoad(inst, D) {
  const cfg = state.config[inst.m] || {};
  const nominal = parseFloat(String(cfg.nominal || "").replace(",", "."));
  const all = [...D.values()].filter((o) => o.heat != null && o.out != null).sort((a, b) => (a.d < b.d ? -1 : 1));
  // volle dagen: geen dag aan de rand van een meetonderbreking
  const has = new Set(all.map((o) => o.d));
  const nb = (d, n) => { const t = new Date(d + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
  // volle dagen waarop de warmtepomp ook effectief warmte leverde (dagen met WP uit of storing tellen niet mee)
  const full = all.filter((o) => has.has(nb(o.d, -1)) && has.has(nb(o.d, 1)) && o.heat / 24 >= RULES.runKw);
  const heating = full.filter((o) => o.out < 15);
  const offDays = all.length - full.length;
  const kw = (o) => o.heat / 24;
  const fit = linfit(heating.map((o) => o.out), heating.map(kw));
  const p8 = fit ? fit.a - 8 * fit.b : null;
  const x0 = fit && fit.b < 0 ? Math.min(20, -fit.a / fit.b) : 20;
  const traces = [
    { x: full.map((o) => o.out), y: full.map((o) => o.runKw ?? null), text: full.map((o) => o.d), name: "Gemiddeld vermogen tijdens draaien", type: "scatter", mode: "markers", marker: { color: css("--s2"), size: 8, symbol: "diamond", opacity: 0.8 }, hovertemplate: "%{text}<br>%{x:.1f} °C → %{y:.1f} kW tijdens draaien<extra></extra>" },
    { x: full.map((o) => o.out), y: full.map(kw), text: full.map((o) => o.d), name: "Dag (gemiddeld vermogen)", type: "scatter", mode: "markers", marker: { color: css("--s6"), size: 9, line: { color: css("--surface"), width: 1 } }, hovertemplate: "%{text}<br>%{x:.1f} °C → %{y:.1f} kW gemiddeld<extra></extra>" },
    fit && fit.b < 0 && { x: [-10, x0], y: [fit.a - 10 * fit.b, fit.a + x0 * fit.b], name: "Rechte door de punten", type: "scatter", mode: "lines", line: { color: css("--ink-2"), width: 2, dash: "dash" }, hoverinfo: "skip" },
    p8 != null && fit.b < 0 && { x: [-8], y: [p8], name: "Ontwerp −8 °C", type: "scatter", mode: "markers+text", text: [`${fmt(p8)} kW`], textposition: "top right", textfont: { color: css("--ink") }, marker: { size: 11, color: css("--surface"), line: { color: css("--ink"), width: 2 } }, showlegend: false, hovertemplate: "−8 °C → %{y:.1f} kW<extra></extra>" },
    isFinite(nominal) && { x: [-10, 20], y: [nominal, nominal], name: `Nominaal WP ${fmt(nominal, 0)} kW`, type: "scatter", mode: "lines", line: { color: css("--s8"), width: 1.5, dash: "dot" }, hoverinfo: "skip" },
  ];
  plot("aSig", traces, "kW", {
    hovermode: "closest", xaxis: { type: "linear", range: [-10, 20], dtick: 2, ticksuffix: " °C", title: { text: "gemiddelde buitentemperatuur van de dag" } }, yaxis: { rangemode: "tozero" },
    shapes: [{ type: "line", x0: -8, x1: -8, yref: "paper", y0: 0, y1: 1, line: { color: css("--ink-2"), width: 1, dash: "dot" } }],
    annotations: [{ x: -8, yref: "paper", y: 1, text: "−8 °C", showarrow: false, xanchor: "left", yanchor: "top", font: { size: 11, color: css("--ink-2") } }],
  });
  const head = $("#aSigHead"); const note = $("#aSigNote");
  if (!fit || fit.b >= 0 || heating.length < 5) {
    head.innerHTML = `Nog te weinig volle stookdagen (${heating.length}) om het ontwerpvermogen te bepalen.`;
    note.textContent = "";
    return;
  }
  // draait de WP op koude dagen vrijwel continu? dan haalt hij mogelijk de vraag niet
  const cold = full.filter((o) => o.out < 3 && o.runKw);
  const duty = cold.length ? cold.reduce((a, o) => a + kw(o) / o.runKw, 0) / cold.length : null;
  const sat = duty != null && duty > 0.9;
  head.innerHTML = `Per graad kouder vraagt het gebouw <b>${fmt(-fit.b, 2)} kW</b> extra. Doorgetrokken naar −8 °C is dat <b>${fmt(p8)} kW</b> gemiddeld`
    + (isFinite(nominal) ? `, tegenover <b>${fmt(nominal, 0)} kW</b> nominaal vermogen van de warmtepomp (${fmt((p8 / nominal) * 100, 0)} %)` : "")
    + `. Gebaseerd op <b>${heating.length}</b> volle dagen onder 15 °C (R² ${fmt(fit.r2, 2)}${fit.r2 < 0.5 ? ", zwak verband: interpreteer met voorzichtigheid" : ""}).`;
  note.textContent = "Elke groene stip is een volle dag: geleverde warmte van de warmtepomp gedeeld door 24 uur; de oranje ruiten tonen het gemiddelde vermogen in de uren dat hij draaide. "
    + "De rechte is berekend op dagen onder 15 °C en doorgetrokken tot −10 °C. "
    + (sat ? `Op dagen onder 3 °C draait de warmtepomp gemiddeld ${fmt(duty * 100, 0)} % van de tijd: hij zit aan zijn limiet, dus de werkelijke vraag kan hoger liggen (bijverwarming?). ` : "")
    + (cfg.backup ? `Bijverwarming: ${cfg.backup}. Die warmte wordt hier niet gemeten, dus op koude dagen ligt de echte vraag hoger. ` : "Bij een bijkomende warmtebron (bv. gasketel) telt enkel de warmtepomp mee; vul die in via Naam wijzigen. ")
    + (isFinite(nominal) ? "" : "Vul het nominaal vermogen in via Naam wijzigen om te vergelijken. ")
    + (offDays ? `${offDays} dagen weggelaten (WP uit, storing of onvolledige meting).` : "");
}

function renderStartsVsOut(sr, D) {
  if (!sr) { plot("aSbt", [], ""); return; }
  const pts = sr.starts.map((o) => ({ d: o.d, st: o.v, out: D.get(o.d)?.out })).filter((o) => o.out != null);
  const fit = linfit(pts.map((o) => o.out), pts.map((o) => o.st));
  const xs = pts.map((o) => o.out);
  const xr = xs.length ? [Math.min(...xs), Math.max(...xs)] : [0, 1];
  plot("aSbt", [
    { x: xs, y: pts.map((o) => o.st), text: pts.map((o) => o.d), name: "Dag", type: "scatter", mode: "markers", marker: { color: css("--s1"), size: 9, opacity: 0.75 }, hovertemplate: "%{text}<br>%{x:.1f} °C → %{y:.0f} starts<extra></extra>" },
    fit && { x: xr, y: xr.map((x) => fit.a + fit.b * x), name: "Trend", type: "scatter", mode: "lines", line: { color: css("--ink-2"), width: 2, dash: "dash" }, hoverinfo: "skip" },
  ], "starts/dag", { hovermode: "closest", showlegend: false, xaxis: { type: "linear", ticksuffix: " °C", title: { text: "gemiddelde buitentemperatuur van de dag" } }, yaxis: { rangemode: "tozero" } });
  const tot = pts.reduce((a, o) => a + o.st, 0);
  $("#aSbtHead").innerHTML = pts.length < 5 ? `Te weinig dagen (${pts.length}); kies 30 d of langer.`
    : `Gemiddeld <b>${fmt(tot / pts.length, 1)}</b> starts per dag over ${pts.length} dagen`
      + (fit ? `; ${fit.b >= 0 ? "+" : "−"}${fmt(Math.abs(fit.b), 1)} starts per graad warmer (R² ${fmt(fit.r2, 2)}).` : ".");
}

// ---------- draai- en pauzetijden per cyclus ----------
// Overgangen aan/uit worden op de server bepaald (enkel de wissels komen door), max. 92 dagen.
async function loadCycles(inst, P) {
  const id = inst.map.heat; if (!id) return null;
  const long = P.k === "custom" ? customRange.to - customRange.from > 92 * 86400e3 : P.ms > 92 * 86400e3;
  const range = long ? "start: -92d" : P.range;
  const rows = await flux(`${BASE(inst.m, range)} |> filter(fn: (r) => r.SensorID == ${fluxStr(id)}) |> map(fn: (r) => ({r with _value: if r._value > ${RULES.runKw} then 1.0 else 0.0})) |> difference() |> filter(fn: (r) => r._value != 0.0) |> keep(columns: ["_time", "_value"])`);
  const ev = rows.map((r) => ({ t: Date.parse(r._time), up: +r._value > 0 })).sort((a, b) => a.t - b.t);
  const cyc = [];
  for (let i = 0; i + 1 < ev.length; i++) {
    const a = ev[i], b = ev[i + 1]; if (a.up === b.up) continue;
    const min = (b.t - a.t) / 60000;
    if (min > 24 * 60) continue; // stilstand van meer dan een dag (zomer, onderbreking) telt niet als pauze
    cyc.push({ kind: a.up ? "run" : "off", min, d: brusselsDay(new Date(a.t + 1).toISOString()) });
  }
  return { cyc, long };
}
const median = (a) => { if (!a.length) return null; const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function renderCycles(C, D) {
  if (!C || !C.cyc.length) { plot("aCyc", [], ""); $("#aCycHead").textContent = C ? "Geen cycli gevonden in deze periode." : ""; return; }
  const byDay = new Map();
  for (const c of C.cyc) { const o = byDay.get(c.d) || byDay.set(c.d, { run: [], off: [] }).get(c.d); o[c.kind].push(c.min); }
  const pts = [...byDay.entries()].map(([d, o]) => ({ d, out: D.get(d)?.out, run: median(o.run), off: median(o.off), n: o.run.length }))
    .filter((p) => p.out != null && (p.run != null || p.off != null));
  const series = (k, name, color) => {
    const q = pts.filter((p) => p[k] != null), xs = q.map((p) => p.out), fit = linfit(xs, q.map((p) => p[k]));
    const xr = xs.length ? [Math.min(...xs), Math.max(...xs)] : [0, 1];
    return [
      { x: xs, y: q.map((p) => p[k]), text: q.map((p) => `${p.d} · ${p.n} starts`), name, type: "scatter", mode: "markers", marker: { color: css(color), size: 8, opacity: 0.75 }, hovertemplate: `%{text}<br>%{x:.1f} °C → mediaan %{y:.0f} min<extra>${name}</extra>` },
      fit && { x: xr, y: xr.map((x) => fit.a + fit.b * x), name: name + " trend", type: "scatter", mode: "lines", line: { color: css(color), width: 2, dash: "dash" }, hoverinfo: "skip", showlegend: false },
    ];
  };
  plot("aCyc", [...series("run", "Draaitijd per cyclus", "--s3"), ...series("off", "Pauze tussen cycli", "--s2")].filter(Boolean), "minuten",
    { hovermode: "closest", xaxis: { type: "linear", ticksuffix: " °C", title: { text: "gemiddelde buitentemperatuur van de dag" } }, yaxis: { rangemode: "tozero" }, legend: { orientation: "h", y: 1.12, x: 0, font: { size: 11 } } });
  const runs = C.cyc.filter((c) => c.kind === "run").map((c) => c.min), offs = C.cyc.filter((c) => c.kind === "off").map((c) => c.min);
  const tR = runs.reduce((a, b) => a + b, 0), tO = offs.reduce((a, b) => a + b, 0);
  $("#aCycHead").innerHTML = `Mediaan draaitijd <b>${fmt(median(runs), 0)} min</b>, mediaan pauze <b>${fmt(median(offs), 0)} min</b> over ${runs.length} cycli`
    + (tR + tO > 0 ? ` · looptijd ${fmt((tR / (tR + tO)) * 100, 0)} % van de tijd` : "") + (C.long ? " (laatste 92 dagen)." : ".");
}

// ---------- processchema ----------
function drawSchema(inst) {
  const el = $("#schema"); if (!el) return;
  const L = inst.latest, M = inst.map;
  const v = (k) => (M[k] && L[M[k]] && isFinite(L[M[k]].v) ? L[M[k]].v : null);
  const raw = (id) => (L[id] && isFinite(L[id].v) ? L[id].v : null);
  const T = (k) => (v(k) == null ? "–" : `${fmt(v(k))} °C`);
  const heat = v("heat"), elec = v("elec"), evap = v("evap");
  const running = (heat ?? evap ?? 0) > RULES.runKw;
  const cop = v("cop") ?? (heat != null && elec > 0.3 ? heat / elec : null);
  const dtSrc = v("srcIn") != null && v("srcOut") != null ? v("srcIn") - v("srcOut") : null;
  const dtSup = v("sup") != null && v("ret") != null ? v("sup") - v("ret") : null;
  const act = activeAlarms(inst);
  const srcOnly = inst.type === "bms";
  const brineLow = v("srcOut") != null && v("srcOut") < RULES.brineMinC;
  const flow = running ? "flow" : "";
  const txt = (x, y, t, cls = "", anchor = "middle") => `<text x="${x}" y="${y}" class="${cls}" text-anchor="${anchor}">${esc(t)}</text>`;
  const val = (x, y, label, value, cls = "") => `<g class="sv ${cls}">${txt(x, y, label, "lbl")}${txt(x, y + 20, value, "num")}</g>`;
  const pipe = (d, cls) => `<path d="${d}" class="pipe ${cls}"/><path d="${d}" class="pipe-flow ${cls} ${flow}"/>`;
  const hpLines = srcOnly
    ? [txt(450, 132, "Warmtepomp", "ttl"), txt(450, 156, "niet gekoppeld", "lbl")]
    : [txt(450, 112, running ? "Warmtepomp · in werking" : "Warmtepomp · stand-by", "ttl"),
       txt(450, 138, `Elektrisch ${elec == null ? "–" : fmt(elec) + " kW"}`, "lbl"),
       txt(450, 160, `COP ${cop == null ? "–" : fmt(cop, 1)}`, "big"),
       txt(450, 184, [v("rpm") != null ? (M.rpm === "Compressor_RPM" ? `compressor ${fmt(v("rpm"), 0)} rpm` : `compressortrap ${fmt(v("rpm"), 0)}`) : "", v("superheat") != null ? `oververhitting ${fmt(v("superheat"))} K` : ""].filter(Boolean).join(" · "), "lbl")];
  const svg = `<svg viewBox="0 0 900 300" role="img" aria-label="Processchema met actuele waarden">
    <!-- meer -->
    <rect x="10" y="60" width="150" height="180" rx="14" class="lake"/>
    <path d="M25 205 q15 -10 30 0 t30 0 t30 0 t30 0" class="wave"/><path d="M25 222 q15 -10 30 0 t30 0 t30 0 t30 0" class="wave"/>
    ${txt(85, 92, "Meer", "ttl")}
    ${txt(85, 112, "gesloten bron", "lbl")}
    ${v("lakeIn") != null && inst.type !== "bms" ? txt(85, 150, `wisselaar ${T("lakeIn")}`, "lbl") : ""}
    ${v("srcFlow") != null ? val(85, 140, "Debiet", `${fmt(v("srcFlow"))}`) : ""}
    <!-- bronkring -->
    ${pipe("M160 100 H330", "warm-src")}
    ${pipe("M330 200 H160", "cold-src")}
    ${val(245, 70, "Terug uit bron", T("srcIn"))}
    ${val(245, 228, "Naar bron", T("srcOut"), brineLow ? "bad" : "")}
    ${txt(245, 156, dtSrc == null ? "" : `ΔT ${fmt(dtSrc)} K`, "lbl")}
    ${evap != null ? txt(245, 138, `Bron ${fmt(evap)} kW`, "num") : ""}
    ${v("srcP") != null ? txt(245, 175, `druk ${fmt(v("srcP"))} bar`, "lbl") : ""}
    <!-- warmtepomp -->
    <rect x="330" y="70" width="240" height="160" rx="14" class="hp ${running ? "on" : ""} ${act.length ? "alarm" : ""}"/>
    ${hpLines.join("")}
    ${act.length ? txt(450, 214, `Alarm: ${act.slice(0, 2).join(", ")}${act.length > 2 ? "…" : ""}`, "alm") : ""}
    <!-- afgifte -->
    ${pipe("M570 100 H740", "hot")}
    ${pipe("M740 200 H570", "ret")}
    ${val(655, 70, "Aanvoer", T("sup"))}
    ${val(655, 228, "Retour", T("ret"))}
    ${heat != null ? txt(655, 138, `Warmte ${fmt(heat)} kW`, "num") : ""}
    ${txt(655, 156, dtSup == null ? "" : `ΔT ${fmt(dtSup)} K`, "lbl")}
    ${v("prodP") != null ? txt(655, 175, `druk ${fmt(v("prodP"))} bar`, "lbl") : ""}
    <!-- gebouw -->
    <path d="M740 120 L815 62 L890 120 V240 H740 Z" class="house"/>
    ${txt(815, 140, "Gebouw", "ttl")}
    ${v("setp") != null ? txt(815, 162, `setpoint ${T("setp")}`, "lbl") : ""}
    ${v("dhw") != null && v("dhw") > -50 ? txt(815, 184, `warm water ${T("dhw")}`, "lbl") : ""}
    ${txt(815, 278, `buiten ${T("out")}`, "lbl")}
  </svg>`;
  el.innerHTML = svg;
  const t = $("#schemaTime"); if (t) t.textContent = `waarden van ${fmtTime(inst.lastTime)} (${ago(inst.lastTime)})`;
}

// ---------- analyses ----------
function linfit(xs, ys) {
  const n = xs.length; if (n < 3) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; syy += (ys[i] - my) ** 2; }
  if (!sxx) return null;
  const b = sxy / sxx, a = my - b * mx;
  return { a, b, r2: syy ? (sxy * sxy) / (sxx * syy) : 0 };
}

const TZ_IMPORT = 'import "timezone"\n';
const LOC = 'location: timezone.location(name: "Europe/Brussels")';
const brusselsDay = (iso) => new Date(Date.parse(iso) - 1).toLocaleDateString("sv-SE", { timeZone: "Europe/Brussels" });

// daggemiddelden over de hele historiek (warmte, elektriciteit, buiten), eenmaal per installatie
async function loadDailyHistory(inst) {
  if (inst.daily) return inst.daily;
  const ids = ["heat", "elec", "out"].map((k) => inst.map[k]).filter(Boolean);
  const q = (loc) => `${loc ? TZ_IMPORT : ""}${BASE(inst.m, "start: -6y")} |> filter(fn: (r) => ${orEq("SensorID", ids)}) |> aggregateWindow(every: 1d, fn: mean, createEmpty: false${loc ? ", " + LOC : ""}) |> keep(columns: ["_time", "_value", "SensorID"])`;
  const qRun = (loc) => `${loc ? TZ_IMPORT : ""}${BASE(inst.m, "start: -6y")} |> filter(fn: (r) => r.SensorID == ${fluxStr(inst.map.heat)}) |> filter(fn: (r) => r._value > ${RULES.runKw}) |> aggregateWindow(every: 1d, fn: mean, createEmpty: false${loc ? ", " + LOC : ""}) |> keep(columns: ["_time", "_value"])`;
  let rows, runRows = [];
  try { [rows, runRows] = await Promise.all([flux(q(true)), inst.map.heat ? flux(qRun(true)) : []]); }
  catch (e) { if (e instanceof AuthError) throw e; [rows, runRows] = await Promise.all([flux(q(false)), inst.map.heat ? flux(qRun(false)) : []]); }
  const D = new Map();
  for (const r of runRows) { const d = brusselsDay(r._time); const o = D.get(d) || { d }; o.runKw = parseFloat(r._value); D.set(d, o); }
  for (const r of rows) {
    const d = brusselsDay(r._time);
    const o = D.get(d) || { d };
    const v = parseFloat(r._value);
    if (r.SensorID === inst.map.heat) o.heat = v * 24; else if (r.SensorID === inst.map.elec) o.elec = v * 24; else if (r.SensorID === inst.map.out) o.out = v;
    D.set(d, o);
  }
  inst.daily = D;
  return D;
}

// starts en draaiuren per dag uit minuutdata (op de server berekend)
async function loadStartsRun(inst, P) {
  const id = inst.map.heat; if (!id) return null;
  const on = `${BASE(inst.m, P.range)} |> filter(fn: (r) => r.SensorID == ${fluxStr(id)}) |> map(fn: (r) => ({r with _value: if r._value > ${RULES.runKw} then 1.0 else 0.0}))`;
  const mk = (loc) => [
    `${loc ? TZ_IMPORT : ""}${on} |> difference(nonNegative: true) |> aggregateWindow(every: 1d, fn: sum, createEmpty: false${loc ? ", " + LOC : ""}) |> keep(columns: ["_time", "_value"])`,
    `${loc ? TZ_IMPORT : ""}${on} |> aggregateWindow(every: 1d, fn: mean, createEmpty: false${loc ? ", " + LOC : ""}) |> keep(columns: ["_time", "_value"])`,
  ];
  let res;
  try { res = await Promise.all(mk(true).map(flux)); } catch (e) { if (e instanceof AuthError) throw e; res = await Promise.all(mk(false).map(flux)); }
  const [st, rn] = res;
  return {
    starts: st.map((r) => ({ d: brusselsDay(r._time), v: parseFloat(r._value) || 0 })),
    run: rn.map((r) => ({ d: brusselsDay(r._time), v: (parseFloat(r._value) || 0) * 24 })),
  };
}

async function renderAnalyses(inst, P, S) {
  const M = inst.map;
  const period = P.k === "custom" ? customRange : { from: Date.now() - P.ms, to: Date.now() };
  const dayFrom = new Date(period.from).toLocaleDateString("sv-SE", { timeZone: "Europe/Brussels" });
  const dayTo = new Date(period.to).toLocaleDateString("sv-SE", { timeZone: "Europe/Brussels" });

  // 6. ΔT bron en afgifte (uit de reeksen die al geladen zijn)
  if (S.heat) {
    const runIdx = S.heat.y.map((h) => h != null && h > RULES.runKw);
    const dtTrace = (a, b, name, color) => {
      if (!S[a] || !S[b]) return null;
      const y = S[a].y.map((v, i) => (runIdx[i] && v != null && S[b].y[i] != null ? v - S[b].y[i] : null));
      return { x: S[a].x, y, name, type: "scatter", mode: "lines", line: { color: css(color), width: 2 }, connectgaps: false, hovertemplate: "%{y:.1f} K" };
    };
    const tSrc = dtTrace("srcIn", "srcOut", "ΔT bron (terug − naar bron)", "--s3");
    const tSup = dtTrace("sup", "ret", "ΔT afgifte (aanvoer − retour)", "--s2");
    plot("aDt", [tSrc, tSup], "K");
    const avg = (t) => { if (!t) return null; const a = t.y.filter((v) => v != null); return a.length ? a.reduce((x, y) => x + y, 0) / a.length : null; };
    $("#aDtNote").textContent = `Gemiddeld tijdens werking: bron ${fmt(avg(tSrc))} K, afgifte ${fmt(avg(tSup))} K.`;
  } else plot("aDt", [], "");

  // 1. stooklijn: uurgemiddelden tijdens werking
  const keys = ["heat", "out", "sup", "setp"].filter((k) => M[k]);
  if (M.heat && M.out && M.sup) {
    const every = P.ms > 120 * 86400e3 ? "3h" : "1h";
    const rows = await flux(`${BASE(inst.m, P.range)} |> filter(fn: (r) => ${orEq("SensorID", keys.map((k) => M[k]))}) |> aggregateWindow(every: ${every}, fn: mean, createEmpty: false) |> keep(columns: ["_time", "_value", "SensorID"])`);
    const H = new Map();
    for (const r of rows) { const k = keys.find((kk) => M[kk] === r.SensorID); const o = H.get(r._time) || {}; o[k] = parseFloat(r._value); H.set(r._time, o); }
    const pts = [...H.values()].filter((o) => o.heat > RULES.runKw && o.out != null && o.sup != null);
    const fit = linfit(pts.map((o) => o.out), pts.map((o) => o.sup));
    const xs = pts.map((o) => o.out);
    const xr = xs.length ? [Math.min(...xs), Math.max(...xs)] : [0, 1];
    const traces = [
      { x: xs, y: pts.map((o) => o.sup), name: `Aanvoer gemeten (${every})`, type: "scatter", mode: "markers", marker: { color: css("--s2"), size: 6, opacity: 0.55 }, hovertemplate: "buiten %{x:.1f} °C → %{y:.1f} °C" },
      M.setp && { x: pts.filter((o) => o.setp != null).map((o) => o.out), y: pts.filter((o) => o.setp != null).map((o) => o.setp), name: "Setpoint regeling", type: "scatter", mode: "markers", marker: { color: css("--s7"), size: 6, opacity: 0.55 }, hovertemplate: "buiten %{x:.1f} °C → %{y:.1f} °C" },
      fit && { x: xr, y: xr.map((x) => fit.a + fit.b * x), name: "Trend gemeten", type: "scatter", mode: "lines", line: { color: css("--ink-2"), width: 2, dash: "dash" }, hoverinfo: "skip" },
    ];
    plot("aCurve", traces, "Aanvoer °C", { hovermode: "closest", xaxis: { type: "linear", title: { text: "Buiten °C" } } });
    $("#aCurveNote").textContent = fit
      ? `Trend: aanvoer ≈ ${fmt(fit.a)} ${fit.b < 0 ? "−" : "+"} ${fmt(Math.abs(fit.b), 2)} × buiten (°C) · bij −8 °C ${fmt(fit.a - 8 * fit.b)} °C, bij 15 °C ${fmt(fit.a + 15 * fit.b)} °C · R² ${fmt(fit.r2, 2)} · ${pts.length} punten tijdens werking`
      : "Te weinig punten tijdens werking.";
  } else plot("aCurve", [], "");

  // 2 + 3. starts en draaiuren per dag
  const sr = await loadStartsRun(inst, P);
  if (sr) {
    plot("aStarts", [{ x: sr.starts.map((o) => o.d), y: sr.starts.map((o) => o.v), name: "Starts", type: "bar", marker: { color: css("--s1") }, hovertemplate: "%{y:.0f} starts" }], "starts/dag", { showlegend: false, bargap: 0.25 });
    plot("aRun", [{ x: sr.run.map((o) => o.d), y: sr.run.map((o) => o.v), name: "Draaiuren", type: "bar", marker: { color: css("--s3") }, hovertemplate: "%{y:.1f} u" }], "uur/dag", { showlegend: false, bargap: 0.25, yaxis: { range: [0, 24] } });
  } else { plot("aStarts", [], ""); plot("aRun", [], ""); }

  // 4 + 5. warmtevraag (daghistoriek)
  if (!M.heat) { plot("aSig", [], ""); plot("aSbt", [], ""); plot("aCyc", [], ""); plot("aDemand", [], ""); return; }
  const D = await loadDailyHistory(inst);
  const days = [...D.values()].filter((o) => o.d >= dayFrom && o.d <= dayTo && o.heat != null);
  renderDesignLoad(inst, D);
  renderStartsVsOut(sr, D);
  try { renderCycles(await loadCycles(inst, P), D); } catch (e) { if (e instanceof AuthError) throw e; plot("aCyc", [], ""); $("#aCycHead").textContent = "Cycli konden niet geladen worden."; }
  renderDemandCompare(D, dayTo, P.ms > 365 * 86400e3 || (P.k === "custom" && customRange.to - customRange.from > 365 * 86400e3) ? dayFrom : null);
}

// ---------- warmtevraag per maand: werkelijk tegenover verwacht ----------
// Verwacht = dezelfde kalenderdagen in het vorige jaar met data (bij voorkeur het jaar ervoor),
// optioneel gecorrigeerd voor het weer met graaddagen (basis 16,5 °C) op de gemeten buitentemperatuur.
const HDD_BASE = 16.5;
function renderDemandCompare(D, dayTo, dayFrom) {
  const box = $("#aClimate"); if (!box) return;
  let climate = true; try { climate = localStorage.getItem("xq.climate") !== "0"; } catch {}
  box.checked = climate;
  box.onchange = () => { try { localStorage.setItem("xq.climate", box.checked ? "1" : "0"); } catch {} renderDemandCompare(D, dayTo, dayFrom); };
  const addM = (m, n) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7) - 1 + n, 1)).toISOString().slice(0, 7);
  const endM = dayTo.slice(0, 7);
  let startM = addM(endM, -11);
  if (dayFrom && dayFrom.slice(0, 7) < startM) startM = dayFrom.slice(0, 7);
  const months = []; for (let m = startM; m <= endM; m = addM(m, 1)) months.push(m);
  const shift = (d, n) => String(+d.slice(0, 4) - n) + d.slice(4);
  const hdd = (t) => Math.max(0, HDD_BASE - t);
  const dim = (m) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).getUTCDate();
  const R = months.map((m) => {
    const list = [];
    for (let i = 1; i <= dim(m); i++) { const d = `${m}-${String(i).padStart(2, "0")}`; if (d > dayTo) break; const o = D.get(d); if (o && o.heat != null) list.push(o); }
    const r = { m, n: list.length, days: dim(m), act: list.length ? list.reduce((a, o) => a + o.heat, 0) : null, exp: null, ref: null, f: null };
    if (!list.length) return r;
    for (let n = 1; n <= 6 && r.exp == null; n++) {
      const pairs = list.map((o) => [o, D.get(shift(o.d, n))]).filter(([, p]) => p && p.heat != null);
      if (pairs.length < 0.8 * list.length) continue;
      const scale = list.length / pairs.length;
      let exp = pairs.reduce((a, [, p]) => a + p.heat, 0) * scale;
      // graaddagen enkel op dagen waar beide jaren een buitentemperatuur hebben
      const tp = pairs.filter(([o, p]) => o.out != null && p.out != null);
      if (tp.length >= 0.8 * pairs.length) {
        const hc = tp.reduce((a, [o]) => a + hdd(o.out), 0), hp = tp.reduce((a, [, p]) => a + hdd(p.out), 0);
        // zinvol vanaf gemiddeld 2 graaddagen per dag; begrensd om rare zomermaanden te vermijden
        if (hp >= 2 * tp.length) r.f = Math.min(2, Math.max(0.5, hc / hp));
      }
      if (climate && r.f != null) exp *= r.f;
      r.exp = exp; r.ref = +m.slice(0, 4) - n;
    }
    return r;
  });
  const lbl = (m) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7) - 1, 15)).toLocaleDateString("nl-BE", { month: "short", year: "2-digit", timeZone: "UTC" });
  const idx = R.map((r, i) => i);
  const pct = R.map((r) => (r.act != null && r.exp > 0 ? (r.act / r.exp - 1) * 100 : null));
  const blue = css("--s1");
  const info = R.map((r) => [
    r.n < r.days ? `${r.n} van ${r.days} dagen met data` : "volledige maand",
    r.ref ? `verwacht o.b.v. ${r.ref}` + (climate ? (r.f != null ? `, klimaatfactor ${fmt(r.f, 2)}` : ", zonder klimaatcorrectie (te warm of geen buitentemp.)") : "") : "geen vergelijkbaar jaar",
  ].join("<br>"));
  plot("aDemand", [
    { x: idx.map((i) => i + 0.13), y: R.map((r) => r.exp), width: 0.5, name: climate ? "Verwacht (klimaatgecorrigeerd)" : "Verwacht", type: "bar",
      marker: { color: blue + "40", line: { color: blue + "88", width: 1 } }, customdata: info, hovertemplate: "%{y:,.0f} kWh<br>%{customdata}<extra>Verwacht</extra>" },
    { x: idx.map((i) => i - 0.07), y: R.map((r) => r.act), width: 0.5, name: "Werkelijk", type: "bar",
      marker: { color: R.map((r) => (r.n < 0.8 * r.days ? blue + "99" : blue)) },
      text: pct.map((p) => (p == null ? "" : `${p >= 0 ? "+" : "−"}${Math.abs(p).toFixed(0)} %`)), textposition: "outside", textfont: { size: 11, color: pct.map((p) => (p == null ? css("--ink-2") : p > 5 ? css("--critical") : p < -5 ? css("--good-ink") : css("--ink-2"))) }, cliponaxis: false,
      customdata: info, hovertemplate: "%{y:,.0f} kWh<br>%{customdata}<extra>Werkelijk</extra>" },
  ], "kWh", { barmode: "overlay", hovermode: "closest", bargap: 0,
    xaxis: { type: "linear", tickvals: idx, ticktext: R.map((r) => lbl(r.m)), range: [-0.6, R.length - 0.4], showgrid: false },
    yaxis: { rangemode: "tozero" }, margin: { l: 56, r: 12, t: 28, b: 36 }, legend: { orientation: "h", y: 1.14, x: 0, font: { size: 11 } } });
  // tegels: enkel maanden waar beide bestaan
  const both = R.filter((r) => r.act != null && r.exp != null);
  const totA = both.reduce((a, r) => a + r.act, 0), totE = both.reduce((a, r) => a + r.exp, 0);
  const allA = R.reduce((a, r) => a + (r.act || 0), 0);
  const d = totE > 0 ? (totA / totE - 1) * 100 : null;
  const col = d == null ? "" : d > 5 ? "color:var(--critical)" : d < -5 ? "color:var(--good-ink)" : "";
  $("#aDemandTiles").innerHTML = `
    <div class="tile"><div class="l">Warmtevraag ${lbl(R[0].m)} – ${lbl(R[R.length - 1].m)}</div><div class="v">${fmt(allA, 0)}<small>kWh</small></div><div class="d">${R.filter((r) => r.act != null).length} maanden met data</div></div>
    <div class="tile"><div class="l">Verwacht (zelfde dagen)</div><div class="v">${both.length ? fmt(totE, 0) : "–"}<small>kWh</small></div><div class="d">werkelijk ${fmt(totA, 0)} kWh in ${both.length} maanden</div></div>
    <div class="tile"><div class="l">Verschil t.o.v. verwacht</div><div class="v" style="${col}">${d == null ? "–" : `${d >= 0 ? "+" : "−"}${fmt(Math.abs(d), 0)} %`}</div><div class="d">${d == null ? "geen vergelijking" : d > 0 ? "meer verbruikt dan verwacht" : "minder verbruikt dan verwacht"}</div></div>`;
  const first = [...D.keys()].sort()[0];
  $("#aDemandNote").textContent = `Verwacht = warmte op dezelfde kalenderdagen in het jaar ervoor (of het eerstvolgende oudere jaar met minstens 80 % data). `
    + (climate ? `Met klimaatcorrectie wordt dat geschaald met de verhouding van de graaddagen (basis ${fmt(HDD_BASE, 1)} °C, gemeten buitenvoeler), enkel in maanden met gemiddeld ≥ 2 graaddagen per dag en begrensd tussen ×0,5 en ×2. ` : "Zonder klimaatcorrectie: rechtstreekse vergelijking. ")
    + `Rood = meer dan 5 % boven verwacht, groen = meer dan 5 % eronder. Lichtere balk = onvolledige maand. Historiek vanaf ${first || "–"}.`;
}

// ---------- buitentemperatuur van een weerdienst (Open-Meteo, gratis, zonder sleutel) ----------
const geoCache = {};
async function coordsOf(cfg) {
  const c = (cfg.coords || "").match(/(-?\d+(?:\.\d+)?)\s*[,; ]\s*(-?\d+(?:\.\d+)?)/);
  if (c) return { lat: +c[1], lon: +c[2], src: "coördinaten" };
  const loc = (cfg.location || "").trim();
  if (!loc) return null;
  if (!(loc in geoCache)) {
    const r = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(loc)}&count=1&language=nl&format=json`);
    const j = await r.json();
    const g = j.results && j.results[0];
    geoCache[loc] = g ? { lat: g.latitude, lon: g.longitude, src: `${g.name}${g.admin1 ? ", " + g.admin1 : ""}` } : null;
  }
  return geoCache[loc];
}

async function loadWeather(lat, lon, P) {
  const now = Date.now();
  const from = P.k === "custom" ? customRange.from : now - P.ms;
  const to = P.k === "custom" ? customRange.to : now;
  const day = (t) => new Date(t).toISOString().slice(0, 10);
  const urls = [];
  const recentFrom = Math.max(from, now - 90 * 86400e3);
  if (to > recentFrom) {
    const past = Math.min(92, Math.ceil((now - recentFrom) / 86400e3) + 1);
    urls.push(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=temperature_2m&past_days=${past}&forecast_days=1&timezone=UTC`);
  }
  if (from < now - 90 * 86400e3) {
    urls.push(`https://archive-api.open-meteo.com/v1/archive?latitude=${lat}&longitude=${lon}&hourly=temperature_2m&start_date=${day(from)}&end_date=${day(Math.min(to, now - 86400e3))}&timezone=UTC`);
  }
  const pts = new Map();
  for (const u of urls) {
    const j = await (await fetch(u)).json();
    if (j.error) throw new Error(j.reason || "fout");
    j.hourly.time.forEach((t, i) => { const ms = Date.parse(t + "Z"); const v = j.hourly.temperature_2m[i]; if (v != null && ms >= from && ms <= Math.min(to, now)) pts.set(ms, v); });
  }
  const xs = [...pts.keys()].sort((a, b) => a - b);
  return { x: xs.map((t) => new Date(t).toISOString()), y: xs.map((t) => pts.get(t)), byHour: pts };
}

function setWeatherNote(text) {
  const t = $("#tWeather"); if (t) { t.querySelector(".v").textContent = "–"; t.querySelector(".d").textContent = text; }
}

async function addWeather(cfg, P, S, line) {
  if (!S.out) return;
  const c = await coordsOf(cfg);
  if (!c) { setWeatherNote("vul een locatie in via Naam wijzigen"); return; }
  const w = await loadWeather(c.lat, c.lon, P);
  plot("cSup", [line("sup", "--s2"), line("ret", "--s5"), line("out", "--s6"),
    { x: w.x, y: w.y, name: "Buiten (weerdienst)", type: "scatter", mode: "lines", line: { color: css("--s6"), width: 2, dash: "dot" }, hovertemplate: "%{y:.1f}" }], "°C");
  // gemiddeld verschil voeler − weerdienst per uur
  const hourly = new Map();
  S.out.x.forEach((t, i) => { const v = S.out.y[i]; if (v == null) return; const h = Math.floor(Date.parse(t) / 3600e3) * 3600e3; const o = hourly.get(h) || [0, 0]; o[0] += v; o[1]++; hourly.set(h, o); });
  let sum = 0, n = 0;
  for (const [h, [tot, cnt]] of hourly) { const wv = w.byHour.get(h); if (wv != null) { sum += tot / cnt - wv; n++; } }
  const t = $("#tWeather");
  if (t) {
    t.querySelector(".v").innerHTML = n ? `${sum / n >= 0 ? "+" : ""}${fmt(sum / n)}<small>K</small>` : "–";
    t.querySelector(".d").textContent = n ? `${n} u vergeleken · ${c.src}` : "geen overlappende uren";
  }
}

async function plotSensors(inst, ids, P, el) {
  $("#" + el).innerHTML = `<div class="spin">Laden…</div>`;
  const rows = await flux(`${BASE(inst.m, P.range)} |> filter(fn: (r) => ${orEq("SensorID", ids)}) |> aggregateWindow(every: ${P.every}, fn: mean, createEmpty: true) |> keep(columns: ["_time", "_value", "SensorID"])`);
  const colors = ["--s1", "--s2", "--s3", "--s4"];
  const traces = ids.map((id, i) => {
    const rr = rows.filter((r) => r.SensorID === id);
    return { x: rr.map((r) => r._time), y: rr.map((r) => (r._value === "" ? null : parseFloat(r._value))), name: id, type: "scatter", mode: "lines", line: { color: css(colors[i]), width: 2 }, connectgaps: false };
  });
  $("#" + el).innerHTML = "";
  plot(el, traces, "");
}

function plot(el, traces, unit, extra = {}) {
  const node = document.getElementById(el); if (!node) return;
  traces = traces.filter(Boolean);
  if (!traces.length) { node.innerHTML = `<div class="spin">Geen sensoren voor deze grafiek.</div>`; return; }
  const ink2 = css("--ink-2"), grid = css("--grid"), axis = css("--axis");
  const layout = {
    margin: { l: 48, r: 12, t: 8, b: 36 }, paper_bgcolor: "rgba(0,0,0,0)", plot_bgcolor: "rgba(0,0,0,0)",
    font: { family: "system-ui, -apple-system, Segoe UI, sans-serif", size: 12, color: ink2 },
    hovermode: "x unified", showlegend: traces.length > 1, barcornerradius: 4, separators: ",.", legend: { orientation: "h", y: 1.12, x: 0 },
    xaxis: { gridcolor: grid, linecolor: axis, zeroline: false, type: traces[0].type === "bar" ? "date" : "date" },
    yaxis: { gridcolor: grid, linecolor: axis, zeroline: false, title: { text: unit, standoff: 6 }, ...(extra.yaxis || {}) },
    ...extra,
  };
  layout.yaxis = { gridcolor: grid, linecolor: axis, zeroline: false, title: { text: unit, standoff: 6 }, ...(extra.yaxis || {}) };
  layout.xaxis = { gridcolor: grid, linecolor: axis, zeroline: false, type: "date", ...(extra.xaxis || {}) };
  if (typeof Plotly === "undefined") { node.textContent = "Grafiekbibliotheek niet geladen."; return; }
  Plotly.react(node, traces, layout, { displaylogo: false, responsive: true, modeBarButtonsToRemove: ["lasso2d", "select2d"] });
}

// ---------- routing ----------
async function route() {
  const h = location.hash || "#/";
  try {
    if (h.startsWith("#/i/")) await renderDetail(decodeURIComponent(h.slice(4)));
    else await renderOverview();
  } catch (err) {
    if (err instanceof AuthError) return;
    $("#app").innerHTML = `<div class="card err">Fout: ${esc(err.message)}</div>`;
  }
}
window.addEventListener("hashchange", route);

async function start() {
  if (!session()) { showLogin(); return; }
  try { state.config = await (await api("/installations")).json(); } catch (err) { if (err instanceof AuthError) return; state.config = {}; }
  route();
}
start();

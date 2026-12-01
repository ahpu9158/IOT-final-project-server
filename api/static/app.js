// Smart Desk Box web app: live data, history, focus sessions.
const $ = (id) => document.getElementById(id);
const PRESENT_CM = 150;
const css = getComputedStyle(document.documentElement);
const tok = (n) => css.getPropertyValue(n).trim();

async function api(path, opts = {}) {
  let r;
  try {
    r = await fetch(path, {
      headers: { "Content-Type": "application/json" },
      ...opts,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    return { ok: false, status: 0, data: null }; // server unreachable; next refresh retries
  }
  let data = null;
  try { data = await r.json(); } catch { /* empty body */ }
  return { ok: r.ok, status: r.status, data };
}

// Server clock minus browser clock (seconds). Docker on Windows often drifts by minutes,
// so all "now" comparisons use the server's time.
let skew = 0;
const serverNow = () => Date.now() / 1000 + skew;
const fmtTime = (epoch) =>
  new Date(epoch * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const ago = (epoch) => {
  const s = Math.max(0, Math.round(serverNow() - epoch));
  return s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : fmtTime(epoch);
};

// ---------------- Live ----------------
// Grouped cards. Each card's render(latest) -> {v, unit, sub, tone} or null (no fresh data).
// tone: "" normal · "good" (green) · "warn" (amber) · "bad" (red). Thresholds match monitor.py on the Pi.
const GAS_BASE = 1500;
// KY-018 calibration, measured on the real box (Dec 1): normal lit room ~211-215 raw.
// LIGHT_DARK must match DARK_BELOW in pi/monitor.py. % is scaled to this measured range, not 0-4095
// (normal room ~95%, brighter than that shows 100%).
const LIGHT_DARK = 100, LIGHT_ZERO = 5, LIGHT_FULL = 225;
const GROUPS = [
  { id: "env", title: "Environment", hint: "ESP32 sensors", icon: "i-leaf" },
  { id: "you", title: "You", hint: "distance sensor · camera", icon: "i-person" },
  { id: "box", title: "Phone box", hint: "lid sensor · servo · MPU-6050", icon: "i-box" },
];
const CARDS = [
  { g: "env", k: "temp", label: "Temperature", icon: "i-temp", render: renderTemp },
  { g: "env", k: "hum", label: "Humidity", icon: "i-drop", render: renderHum },
  { g: "env", k: "gas", label: "Air quality", icon: "i-air", render: renderAir },
  { g: "env", k: "light", label: "Light", icon: "i-sun", render: renderLightLevel },
  { g: "you", k: "dist", label: "At desk", icon: "i-person", render: renderDesk },
  { g: "you", k: "eye_state", label: "Alertness", icon: "i-eye", render: renderAlertness },
  { g: "box", k: "lid_closed", label: "Phone lid", icon: "i-phone", render: (l) => yesNo(l.lid_closed, "Closed", "Open", "phone inside", "lid not shut") },
  { g: "box", k: "locked", label: "Lock", icon: "i-lock", render: (l) => yesNo(l.locked, "Locked", "Unlocked", "servo engaged", "servo released") },
  { g: "box", k: "tilt", label: "Position", icon: "i-tilt", render: renderPosition },
  { g: "box", k: "shake", label: "Movement", icon: "i-shake", render: renderMovement },
];
const icon = (id) => `<svg class="ic" aria-hidden="true"><use href="#${id}"/></svg>`;
$("cards").innerHTML = GROUPS.map((g) => {
  const mine = CARDS.filter((c) => c.g === g.id);
  const cards = mine.map((c) =>
    `<div class="card" id="c_${c.k}"><div class="k">${icon(c.icon)}${c.label}</div>` +
    `<div class="v">—</div><div class="sub">no data</div></div>`).join("");
  return `<section class="card-group" aria-label="${g.title}">` +
    `<h3 class="group-title"><span class="gicon">${icon(g.icon)}</span>${g.title}<span class="hint">${g.hint}</span></h3>` +
    `<div class="cards n${mine.length}">${cards}</div></section>`;
}).join("");

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`); // led_why comes from the Pi
const PI_STALE_S = 15; // no motion/eyes data for this long = that program on the Pi stopped
const fresh = (l, group) => l[group + "_ts"] && serverNow() - l[group + "_ts"] < PI_STALE_S;

function yesNo(v, yes, no, ySub, nSub) {
  if (v == null) return null;
  return v ? { v: yes, sub: ySub, tone: "good" } : { v: no, sub: nSub, tone: "" };
}
function renderTemp(l) {
  const t = l.temp; if (t == null) return null;
  const [sub, tone] = t > 35 ? ["too hot", "bad"] : t < 15 ? ["too cold", "bad"] : t > 30 ? ["warm", "warn"]
    : t < 18 ? ["cool", "warn"] : ["comfortable", ""];
  return { v: t.toFixed(1), unit: "°C", sub, tone };
}
function renderHum(l) {
  const h = l.hum; if (h == null) return null;
  const [sub, tone] = h > 85 ? ["too humid", "bad"] : h > 70 ? ["humid", "warn"] : ["comfortable", ""];
  return { v: h.toFixed(0), unit: "%", sub, tone };
}
function renderAir(l) {
  const g = l.gas; if (g == null) return null;   // MQ135 raw value: relative, not ppm
  const [v, tone] = g > GAS_BASE + 800 ? ["Poor", "bad"] : g > GAS_BASE + 300 ? ["Fair", "warn"] : ["Good", ""];
  return { v, sub: `${g.toFixed(0)} raw`, tone };
}
function renderLightLevel(l) {
  const x = l.light; if (x == null) return null;
  const dark = x < LIGHT_DARK;
  const pct = Math.round(Math.min(1, Math.max(0, (x - LIGHT_ZERO) / (LIGHT_FULL - LIGHT_ZERO))) * 100);
  return { v: pct, unit: "%", sub: `${dark ? "too dark" : "bright enough"} · ${x.toFixed(0)} raw`, tone: dark ? "warn" : "" };
}
function renderDesk(l) {
  const d = l.dist; if (d == null) return null;
  const here = d > 0 && d < PRESENT_CM;
  return { v: here ? "Here" : "Away", sub: `${d.toFixed(0)} cm from sensor`, tone: here ? "good" : "" };
}
function renderPosition(l) {
  if (!fresh(l, "motion")) return null;
  if (l.mpu_ok === false) return { v: "Error", sub: "MPU-6050 not responding", tone: "bad" };
  if (l.tilt == null) return null;
  return { v: l.tilted ? "Tilted" : "Level", unit: "", sub: `${l.tilt.toFixed(0)}° from normal`, tone: l.tilted ? "warn" : "" };
}
function renderMovement(l) {
  if (!fresh(l, "motion") || l.mpu_ok === false || l.shake == null) return null;
  return { v: l.moving ? "Moving" : "Still", sub: `${l.shake.toFixed(2)} g shake`, tone: l.moving ? "warn" : "" };
}
function renderAlertness(l) {
  if (!fresh(l, "eyes") || !l.eye_state) return null;
  const perclos = l.perclos != null ? `eyes closed ${Math.round(l.perclos * 100)}% of the time` : "";
  if (l.drowsy) return { v: "Drowsy", sub: perclos, tone: "bad" };
  if (l.eye_state === "no_face") return { v: "No face", sub: "nobody in front of camera", tone: "" };
  return { v: "Awake", sub: perclos, tone: "good" };
}

// The big status line at the top mirrors the RGB light on the box (motion_monitor.py).
const LIGHTS = {
  green: ["All good", "Every sensor reports normal"],
  red: ["Environment NOT OK", "Too hot, too cold, too humid or poor air"],
  purple: ["Sensor problem", ""],
  yellow: ["Box is tilted", "Put the box back flat"],
};
function renderHero(l) {
  const on = fresh(l, "motion") && LIGHTS[l.led];
  const name = on ? l.led : "off";
  $("heroOrb").className = "orb " + name;
  $("hero").className = "hero " + name;
  if (!on) {
    $("heroTitle").textContent = "No signal from the box light";
    $("heroSub").textContent = "motion_monitor.py on the Pi is not sending";
    return;
  }
  const [title, fallback] = LIGHTS[name];
  $("heroTitle").textContent = title;
  // for a sensor problem the Pi lists which sensors; the other colours already say it in the title
  $("heroSub").textContent = name === "purple" && l.led_why ? `Check: ${l.led_why}` : fallback;
}

function chartOpts(extra = {}) {
  return {
    responsive: true, maintainAspectRatio: false, animation: false,
    interaction: { mode: "index", intersect: false },
    scales: {
      x: { type: "linear", ticks: { color: tok("--muted"), maxTicksLimit: 7, callback: (v) => new Date(v).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) }, grid: { color: tok("--line") } },
      y: { ticks: { color: tok("--muted") }, grid: { color: tok("--line") } },
    },
    plugins: { legend: { display: false }, tooltip: { callbacks: { title: (it) => new Date(it[0].parsed.x).toLocaleString() } } },
    elements: { point: { radius: 0, hitRadius: 6 }, line: { tension: 0.25, borderWidth: 2 } },
    ...extra,
  };
}
const live = new Chart($("liveChart"), {
  type: "line",
  data: { datasets: [
    { label: "Temp °C", data: [], borderColor: tok("--accent"), yAxisID: "y" },
    { label: "Humidity %", data: [], borderColor: tok("--accent-2"), yAxisID: "y1" },
  ] },
  options: chartOpts({
    scales: {
      ...chartOpts().scales,
      y1: { position: "right", ticks: { color: tok("--muted") }, grid: { display: false } },
    },
  }),
});
const WINDOW_MS = 15 * 60 * 1000;
function pushLive(t, temp, hum) {
  const [a, b] = live.data.datasets;
  if (temp != null) a.data.push({ x: t, y: temp });
  if (hum != null) b.data.push({ x: t, y: hum });
  const cut = serverNow() * 1000 - WINDOW_MS;
  for (const d of [a, b]) while (d.data.length && d.data[0].x < cut) d.data.shift();
  live.options.scales.x.min = cut; live.options.scales.x.max = serverNow() * 1000;
  live.update("none");
}
async function seedLive() {
  const [t, h] = await Promise.all([api("/api/history?field=temp&range=1h"), api("/api/history?field=hum&range=1h")]);
  const cut = serverNow() * 1000 - WINDOW_MS;
  const pts = (r) => (r.data || []).map((p) => ({ x: Date.parse(p.t), y: p.v })).filter((p) => p.x >= cut);
  live.data.datasets[0].data = pts(t); live.data.datasets[1].data = pts(h);
  live.update("none");
}

let lastTs = 0;
let latest = {};
async function refreshLatest() {
  const r = await api("/api/latest");
  if (!r.ok) return;
  latest = r.data;
  if (latest.now) skew = latest.now - Date.now() / 1000;
  for (const c of CARDS) {
    const el = $("c_" + c.k), r = c.render(latest);
    // null (not missing) = the sensor sent -1 on its last reading: the server cleared the old value
    const failed = !r && c.k in latest && latest[c.k] === null;
    el.querySelector(".v").innerHTML = r ? esc(r.v) + (r.unit ? `<small>${r.unit}</small>` : "") : "—";
    el.querySelector(".sub").textContent = r ? r.sub || "" : failed ? "sensor not responding" : "no data";
    el.classList.toggle("nodata", !r);
    const tone = r ? r.tone : failed ? "warn" : "";
    for (const t of ["good", "warn", "bad"]) el.classList.toggle("t-" + t, tone === t);
  }
  renderHero(latest);
  const gw = $("gw");
  gw.className = "gw " + (latest.pi_online ? "on" : "off");
  $("gwText").textContent = latest.pi_online ? "Box online" : "Box offline";
  const pill = $("statePill");
  const st = (latest.state || "—").toUpperCase();
  pill.textContent = st;
  pill.className = "pill " + ({ OK: "ok", WARNING: "warn", "NOT OK": "bad" }[st] || "");
  if (latest.ts) $("lastSeen").textContent = "updated " + ago(latest.ts);
  if (latest.ts && latest.ts !== lastTs) {
    lastTs = latest.ts;
    pushLive(latest.ts * 1000, latest.temp, latest.hum);
  }
}

// ---------------- Live desk camera ----------------
// The Pi (eye_monitor.py) posts small JPEGs with the AI's eye boxes. While the preview is open we
// read /api/camera/stream (MJPEG: each frame is pushed the moment it arrives, no polling) with
// fetch and show every frame ourselves, so we know when frames stop and can reconnect.
// /api/camera/status gives the fps once a second. An open stream is what tells the Pi to send
// fast, so the stream is closed whenever the preview is hidden or the tab is in the background.
const cam = { on: false, abort: null, timer: null, lastFrame: 0, openedAt: 0, url: null };
function camShowMsg(text) {
  $("camMsg").hidden = !text;
  $("camMsg").textContent = text || "";
}
function camShow(bytes) {
  const url = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }));
  $("camImg").src = url;
  if (cam.url) URL.revokeObjectURL(cam.url);
  cam.url = url;
  cam.lastFrame = Date.now();
}
const indexOf = (buf, len, pat, from = 0) => {            // byte search in buf[0:len)
  outer: for (let i = from; i <= len - pat.length; i++) {
    for (let j = 0; j < pat.length; j++) if (buf[i + j] !== pat[j]) continue outer;
    return i;
  }
  return -1;
};
const HDR_END = new TextEncoder().encode("\r\n\r\n");
async function camRead(signal) {
  const r = await fetch("/api/camera/stream", { signal, cache: "no-store" });
  if (!r.ok || !r.body) throw new Error("stream " + r.status);
  const reader = r.body.getReader();
  let buf = new Uint8Array(256 * 1024), len = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;                                       // server closed it: caller reconnects
    if (len + value.length > buf.length) {                  // grow
      const b = new Uint8Array(Math.max(buf.length * 2, len + value.length)); b.set(buf.subarray(0, len)); buf = b;
    }
    buf.set(value, len); len += value.length;
    for (;;) {                                              // take out every complete part
      const h = indexOf(buf, len, HDR_END);
      if (h < 0) break;
      const head = new TextDecoder().decode(buf.subarray(0, h));
      const m = /Content-Length:\s*(\d+)/i.exec(head);
      if (!m) { len = 0; break; }                           // lost sync: drop the buffer
      const start = h + 4, end = start + Number(m[1]);
      if (len < end + 2) break;                             // wait for the rest of this frame
      camShow(buf.slice(start, end));
      buf.copyWithin(0, end + 2, len); len -= end + 2;      // skip the frame and its trailing CRLF
    }
  }
}
function camStream(play) {
  if (play === !!cam.abort) return;
  if (!play) { cam.abort.abort(); cam.abort = null; return; }
  const ctl = new AbortController();
  cam.abort = ctl;
  cam.openedAt = Date.now();
  camRead(ctl.signal).catch(() => {}).finally(() => {      // ended or failed: reconnect while still wanted
    if (cam.abort !== ctl) return;
    cam.abort = null;
    setTimeout(() => { if (cam.on && !document.hidden) camStream(true); }, 1000);
  });
}
async function camStatus() {
  cam.timer = null;
  if (!cam.on) return;
  camStream(!document.hidden);
  const r = await api("/api/camera/status");
  const st = r.ok ? r.data : null;
  const online = !!(st && st.online);
  $("camLive").hidden = !online;
  $("camFps").hidden = !online;
  // watchdog: the server has fresh frames but none reached us for 3 s -> reopen the stream
  if (online && st.fps > 0 && cam.abort && Date.now() - Math.max(cam.lastFrame, cam.openedAt) > 3000) {
    camStream(false);
    camStream(true);
  }
  if (online) {
    $("camFps").textContent = `${st.fps.toFixed(1)} fps` + (st.ai_fps ? ` · AI ${st.ai_fps.toFixed(1)} fps` : "");
    $("camFps").title = "Video: frames shown per second · AI: frames the eye detector checks per second on the Pi";
    camShowMsg("");
  } else {
    camShowMsg(r.status === 0 ? "Server not reachable" : "Camera offline: is eye_monitor.py running on the Pi?");
  }
  if (cam.on) cam.timer = setTimeout(camStatus, 1000);
}
function camSet(on) {
  cam.on = on;
  $("camView").hidden = !on;
  $("camToggle").textContent = on ? "Hide camera" : "Show camera";
  $("camToggle").setAttribute("aria-pressed", String(on));
  try { localStorage.setItem("camOn", on ? "1" : "0"); } catch { /* storage blocked: fine */ }
  clearTimeout(cam.timer); cam.timer = null;
  if (on) {
    camShowMsg("Connecting…");
    camStatus();
  } else {
    camStream(false);
    $("camLive").hidden = $("camFps").hidden = true;
    $("camImg").removeAttribute("src");
    if (cam.url) { URL.revokeObjectURL(cam.url); cam.url = null; }
  }
}
$("camToggle").addEventListener("click", () => camSet(!cam.on));
document.addEventListener("visibilitychange", () => { if (cam.on) camStream(!document.hidden); });
try { if (localStorage.getItem("camOn") === "1") camSet(true); } catch { /* ignore */ }

// ---------------- History ----------------
const hist = new Chart($("histChart"), {
  type: "line",
  data: { datasets: [{ data: [], borderColor: tok("--accent"), backgroundColor: tok("--accent-soft"), fill: true }] },
  options: chartOpts(),
});
async function loadHistory() {
  const field = $("histField").value;
  const range = document.querySelector('input[name="range"]:checked').value;
  const r = await api(`/api/history?field=${field}&range=${range}`);
  const pts = (r.data || []).map((p) => ({ x: Date.parse(p.t), y: p.v }));
  hist.data.datasets[0].data = pts;
  const long = range === "7d" || range === "30d";
  hist.options.scales.x.ticks.callback = (v) =>
    new Date(v).toLocaleString([], long ? { month: "short", day: "numeric" } : { hour: "2-digit", minute: "2-digit" });
  hist.update();
  $("histEmpty").hidden = pts.length > 0;
  if (pts.length) {
    const ys = pts.map((p) => p.y);
    const avg = ys.reduce((a, b) => a + b, 0) / ys.length;
    const f = (v) => (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1));
    $("histStats").innerHTML = `Min<b>${f(Math.min(...ys))}</b> Avg<b>${f(avg)}</b> Max<b>${f(Math.max(...ys))}</b> Points<b>${pts.length}</b>`;
  } else $("histStats").innerHTML = "";
}
$("histField").addEventListener("change", loadHistory);
document.querySelectorAll('input[name="range"]').forEach((el) => el.addEventListener("change", loadHistory));

// ---------------- Session log ----------------
const EVENT_LABEL = { start: "started", finished: "finished", early: "ended early", wrong_safeword: "wrong safeword", emergency: "emergency", start_failed: "lock failed" };
async function loadLog() {
  const r = await api("/api/session/log");
  if (!r.ok) return;
  logRows = r.data;
  $("logBody").innerHTML = r.data.length
    ? r.data.map((e, i) => {
        const view = ENDINGS.has(e.event) && e.actual_min > 0;
        return `<tr class="${view ? "viewable" : ""}" data-i="${i}"><td>${fmtTime(e.ts)}</td><td>${modeTag(e.mode)}</td>
        <td><span class="ev ${e.event}">${EVENT_LABEL[e.event] || e.event}</span></td>
        <td>${e.planned_min ?? "—"} min</td><td>${e.actual_min != null ? Math.max(0, e.actual_min) + " min" : "—"}</td>
        <td>${e.recap ? badgeChip(e.recap) : ""}${view ? `<button class="view" type="button" data-i="${i}">View</button>` : ""}</td></tr>`;
      }).join("")
    : `<tr><td colspan="6" class="muted">No sessions yet. Start one above.</td></tr>`;
}
const ENDINGS = new Set(["finished", "early", "emergency"]);
let logRows = [];
$("logBody").addEventListener("click", (e) => {
  const tr = e.target.closest("tr.viewable");
  if (tr) openSession(logRows[+tr.dataset.i]);
});

// ---------------- Session details ----------------
const SD_FIELDS = ["temp", "hum", "gas", "light", "dist"];
const SD_UNITS = { temp: "°C", hum: "%", gas: "raw", light: "raw", dist: "cm" };
let sdData = {};
const sdChart = new Chart($("sdChart"), {
  type: "line",
  data: { datasets: [{ data: [], borderColor: tok("--accent-2"), backgroundColor: tok("--accent-soft"), fill: true }] },
  options: chartOpts(),
});
// ---------------- AI recap ----------------
const DONE_TEXT = { finished: "Session complete — you made it!", early: "Session ended early. That's okay!", emergency: "Unlocked with emergency. Hope everything's fine!" };
const BADGE_ICONS = new Set(["flame", "leaf", "clock", "check", "eye", "sun", "drop", "air", "stack", "lofi"]);
const badgeIcon = (name) => `<svg class="ic"><use href="#i-${BADGE_ICONS.has(name) ? name : "spark"}"/></svg>`;
function badgeChip(r) {
  return `<span class="badge-chip" title="AI badge · score ${r.score ?? "—"}">${badgeIcon(r.badge_icon)}${esc(r.badge)}</span>`;
}
let aiEnabled = false, recapFor = null;
api("/api/ai/status").then((r) => { aiEnabled = !!r.data?.enabled; });
const rlang = () => document.querySelector('input[name="rlang"]:checked').value;
const RECAP_ERR = {
  no_api_key: "AI recaps are off. Add GEMINI_API_KEY to the server's .env and restart it.",
  rate_limited: "Gemini is busy (rate limit). Try again in a minute.",
  model_busy: "Gemini is overloaded right now. Try again in a minute.",
  ai_timeout: "Gemini took too long to answer. Try again.",
  ai_unreachable: "The server couldn't reach Google AI. Check its internet connection.",
  bad_api_key: "Gemini rejected the API key. Check GEMINI_API_KEY in .env.",
  model_unavailable: "That Gemini model isn't available for this key. Set GEMINI_MODEL in .env (e.g. gemini-flash-latest).",
};
const BREWING = ["Brewing your recap…", "Reading the sensor tea leaves…", "Counting your yawns…", "Asking the box how it felt…"];

function recapIdle() {
  $("recapBtn").textContent = "Write my recap";
  $("recapBtn").disabled = false;
  $("recapBody").innerHTML = aiEnabled
    ? `<p class="muted small">Your study buddy reads this session's numbers and writes a short recap, a badge and a haiku.</p>`
    : `<p class="muted small">${RECAP_ERR.no_api_key}</p>`;
}
function renderRecap(r) {
  const ring = 2 * Math.PI * 22, off = ring * (1 - (r.score || 0) / 100);
  const list = (items) => `<ul>${(items || []).map((x) => `<li>${esc(x)}</li>`).join("")}</ul>`;
  $("recapBody").innerHTML = `
    <div class="recap-top">
      <div class="score" aria-label="Focus score ${r.score}">
        <svg viewBox="0 0 52 52"><circle cx="26" cy="26" r="22" class="s-bg"/><circle cx="26" cy="26" r="22" class="s-fg" style="stroke-dasharray:${ring};stroke-dashoffset:${off}"/></svg>
        <b>${r.score}</b>
      </div>
      <div class="recap-title"><h4>${esc(r.title)}</h4><span class="sticker">${badgeIcon(r.badge_icon)}${esc(r.badge)}</span></div>
    </div>
    <p class="recap-summary">${esc(r.summary)}</p>
    <div class="recap-cols">
      <div><div class="recap-sub">What the box noticed</div>${list(r.highlights)}</div>
      <div><div class="recap-sub">Next time</div>${list(r.tips)}</div>
    </div>
    <blockquote class="haiku">${esc(r.haiku).replace(/\n/g, "<br>")}</blockquote>
    <div class="recap-foot muted small">
      <span>Written by ${esc(r.model || "Gemini")} from session numbers only${r.cached ? " · saved" : ""}</span>
      <button type="button" class="link" id="recapCopy"><svg class="ic"><use href="#i-copy"/></svg>Copy recap</button>
    </div>`;
  $("recapBtn").textContent = "Rewrite";
  $("recapBtn").disabled = false;
  $("recapCopy").addEventListener("click", async () => {
    const text = `${r.title} — ${r.badge} (${r.score}/100)\n\n${r.summary}\n\n${(r.highlights || []).map((x) => "• " + x).join("\n")}\n\n${r.haiku}`;
    try { await navigator.clipboard.writeText(text); $("recapCopy").lastChild.textContent = "Copied!"; }
    catch { $("recapCopy").lastChild.textContent = "Couldn't copy"; }
  });
}
async function loadRecap(e) {
  recapFor = e;
  recapIdle();
  const r = await api(`/api/session/${e.id}/recap?lang=${rlang()}`);
  if (recapFor === e && r.ok) renderRecap(r.data);
  return r.ok;
}
async function makeRecap(refresh) {
  const e = recapFor;
  if (!e) return;
  $("recapBtn").disabled = true;
  let n = 0;
  const msg = () => `<div class="brewing"><span class="cup" aria-hidden="true"></span><span>${BREWING[n++ % BREWING.length]}</span></div>`;
  $("recapBody").innerHTML = msg();
  const t = setInterval(() => { if ($("recapBody").querySelector(".brewing")) $("recapBody").innerHTML = msg(); }, 1800);
  const r = await api(`/api/session/${e.id}/recap`, { method: "POST", body: { lang: rlang(), refresh } });
  clearInterval(t);
  if (recapFor !== e) return;
  if (r.ok) { renderRecap(r.data); loadLog(); return; }
  $("recapBtn").disabled = false;
  $("recapBody").innerHTML = `<p class="err">${RECAP_ERR[r.data?.reason] || "The AI couldn't write a recap right now. Try again."}</p>`;
}
$("recapBtn").addEventListener("click", () => makeRecap($("recapBtn").textContent === "Rewrite"));
document.querySelectorAll('input[name="rlang"]').forEach((el) => el.addEventListener("change", () => recapFor && loadRecap(recapFor)));

// Right after a session ends: open its details and have the AI write the recap.
async function showEndedSession() {
  await loadLog();
  const e = logRows.find((x) => ENDINGS.has(x.event));
  if (!e || !(e.actual_min > 0) || Date.now() / 1000 + skew - e.ts > 120) return; // only a session that just ended
  closeModal($("emModal"));
  openSession(e, { justEnded: true });
}

async function openSession(e, { justEnded = false } = {}) {
  $("sdDone").hidden = !justEnded;
  if (justEnded) $("sdDoneText").textContent = DONE_TEXT[e.event] || "Session complete";
  loadRecap(e).then((had) => { if (justEnded && !had && aiEnabled && recapFor === e) makeRecap(false); });
  const end = e.ts, start = end - e.actual_min * 60;
  $("sdTitle").textContent = e.mode === "locked" ? "Phone-locked session" : "Timer session";
  $("sdSub").textContent = `${fmtTime(start)} – ${new Date(end * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · ${e.actual_min} of ${e.planned_min} min · ${EVENT_LABEL[e.event]}`;
  $("sdStats").innerHTML = "";
  openModal($("sdModal"));
  const res = await Promise.all(
    [...SD_FIELDS, "level"].map((f) => api(`/api/history?field=${f}&start=${start}&end=${end}`)));
  sdData = {};
  [...SD_FIELDS, "level"].forEach((f, i) => (sdData[f] = (res[i].data || []).map((p) => ({ x: Date.parse(p.t), y: p.v }))));
  const avg = (f) => { const d = sdData[f]; return d.length ? d.reduce((a, p) => a + p.y, 0) / d.length : null; };
  const atDesk = sdData.dist.length ? (100 * sdData.dist.filter((p) => p.y > 0 && p.y < PRESENT_CM).length) / sdData.dist.length : null;
  const warn = sdData.level.length ? (100 * sdData.level.filter((p) => p.y >= 0.5).length) / sdData.level.length : null;
  const stat = (k, v, unit, d = 1) => `<div class="sd-stat"><div class="k">${k}</div><div class="v">${v == null ? "—" : v.toFixed(d) + unit}</div></div>`;
  $("sdStats").innerHTML =
    stat("At desk", atDesk, "%", 0) + stat("Avg temp", avg("temp"), "°C") + stat("Avg humidity", avg("hum"), "%", 0) +
    stat("Avg air (raw)", avg("gas"), "", 0) + stat("Not OK / warning", warn, "%", 0);
  drawSd();
}
function drawSd() {
  const f = document.querySelector('input[name="sdf"]:checked').value;
  const pts = sdData[f] || [];
  sdChart.data.datasets[0].data = pts;
  sdChart.options.scales.y.title = { display: true, text: SD_UNITS[f], color: tok("--muted") };
  sdChart.update();
  $("sdEmpty").hidden = pts.length > 0;
}
document.querySelectorAll('input[name="sdf"]').forEach((el) => el.addEventListener("change", drawSd));
$("sdClose").addEventListener("click", () => closeModal($("sdModal")));
$("sdModal").addEventListener("click", (e) => { if (e.target === $("sdModal")) closeModal($("sdModal")); });

// ---------------- Show / hide safeword ----------------
document.querySelectorAll(".eye").forEach((b) => b.addEventListener("click", () => {
  const input = $(b.dataset.for);
  const show = input.type === "password";
  input.type = show ? "text" : "password";
  b.textContent = show ? "Hide" : "Show";
  b.setAttribute("aria-pressed", String(show));
  b.setAttribute("aria-label", show ? "Hide safeword" : "Show safeword");
  input.focus();
}));

// ---------------- Focus session ----------------
const mode = () => document.querySelector('input[name="mode"]:checked').value;
function minutes() {
  const v = document.querySelector('input[name="dur"]:checked').value;
  return v === "custom" ? parseInt($("customMin").value, 10) : parseInt(v, 10);
}
document.querySelectorAll('input[name="dur"]').forEach((el) =>
  el.addEventListener("change", () => ($("customMin").hidden = el.value !== "custom" || !el.checked)));
document.querySelectorAll('input[name="mode"]').forEach((el) =>
  el.addEventListener("change", () => { $("safewordField").hidden = mode() === "timer"; $("lidLine").hidden = mode() === "timer"; $("startErr").textContent = ""; }));

let sess = { phase: "idle" };
let prevPhase = null;
function setLid(el, textEl, s) {
  if (!s.pi_online) { el.className = "lidline offline"; textEl.textContent = "Box offline"; return "offline"; }
  if (s.lid_closed === true) { el.className = "lidline closed"; textEl.textContent = "Lid closed · ready"; return "closed"; }
  if (s.lid_closed === false) { el.className = "lidline open"; textEl.textContent = "Lid open · checking every second"; return "open"; }
  el.className = "lidline"; textEl.textContent = "Lid status unknown"; return "unknown";
}
function renderSession() {
  const s = sess;
  const idle = s.phase === "idle";
  $("startForm").hidden = !idle;
  $("running").hidden = idle;
  setLid($("lidLine"), $("lidText"), s);
  if (!idle) {
    const locked = s.mode === "locked";
    $("lockedControls").hidden = !locked;
    $("timerControls").hidden = locked;
    $("runMode").textContent = locked ? "phone locked" : "timer only";
    const total = (s.planned_min || 1) * 60;
    const rem = s.remaining_s ?? total;
    $("countdown").textContent = s.phase === "locking" ? "--:--" : `${String(Math.floor(rem / 60)).padStart(2, "0")}:${String(rem % 60).padStart(2, "0")}`;
    $("ringFg").style.strokeDashoffset = String(326.7 * (1 - rem / total));
    $("runNote").textContent = s.phase === "locking"
      ? "Locking… waiting for the box to confirm"
      : locked ? `Phone locked until ${new Date(s.until * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "Stay focused. Your desk is being monitored.";
  }
  if (prevPhase && prevPhase !== "idle" && idle) {
    loadWeek();
    $("startErr").textContent = "";
    showEndedSession();
  }
  prevPhase = s.phase;
  if (!$("lidModal").hidden) updateModal();
}
async function refreshSession() {
  const r = await api("/api/session");
  if (r.ok) { sess = r.data; renderSession(); }
}

const REASONS = {
  safeword_too_short: "Safeword needs at least 3 characters.",
  session_running: "A session is already running.",
  bad_minutes: "Duration must be 1–600 minutes.",
};
async function tryStart() {
  const body = { mode: mode(), minutes: minutes() };
  if (body.mode === "locked") body.safeword = $("safeword").value;
  const r = await api("/api/session/start", { method: "POST", body });
  if (r.ok) {
    closeModal($("lidModal"));
    $("safeword").value = ""; hideWord("safeword");
    await refreshSession(); loadLog();
    return;
  }
  const reason = r.data?.reason;
  if (reason === "lid_open" || reason === "box_offline") { openLidModal(); return; }
  closeModal($("lidModal"));
  $("startErr").textContent = REASONS[reason] || "Couldn't start the session.";
}
$("startForm").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!Number.isFinite(minutes()) || minutes() < 1) { $("startErr").textContent = REASONS.bad_minutes; return; }
  if (mode() === "locked" && $("safeword").value.length < 3) { $("startErr").textContent = REASONS.safeword_too_short; return; }
  $("startErr").textContent = "";
  tryStart();
});
$("unlockForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const r = await api("/api/session/unlock", { method: "POST", body: { safeword: $("unlockWord").value } });
  $("unlockErr").textContent = r.ok ? "" : r.status === 401 ? "Wrong safeword." : "Couldn't unlock.";
  $("unlockWord").value = ""; hideWord("unlockWord");
  refreshSession(); loadLog();
});
$("stopBtn").addEventListener("click", async () => { await api("/api/session/stop", { method: "POST" }); refreshSession(); loadLog(); });
$("emergencyBtn").addEventListener("click", () => openModal($("emModal")));
$("emCancel").addEventListener("click", () => closeModal($("emModal")));
$("emGo").addEventListener("click", async () => {
  await api("/api/session/emergency", { method: "POST" });
  closeModal($("emModal")); refreshSession(); loadLog();
});

// ---------------- Modals ----------------
let lastFocus = null;
function openModal(m) { lastFocus = document.activeElement; m.hidden = false; m.querySelector("button")?.focus(); }
function closeModal(m) { if (m.hidden) return; m.hidden = true; lastFocus?.focus?.(); }
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { closeModal($("lidModal")); closeModal($("emModal")); closeModal($("sdModal")); }
});
$("mCancel").addEventListener("click", () => closeModal($("lidModal")));
$("mStart").addEventListener("click", tryStart);

let box3d = null;
function openLidModal() {
  openModal($("lidModal"));
  updateModal();
  if (!box3d) box3d = initBox3D($("box3d")).catch((e) => {
    console.error(e);
    $("box3d").querySelector(".fallback").textContent = "3D model could not load";
  });
}
function updateModal() {
  const st = setLid($("mStatus"), $("mStatusText"), sess);
  const offline = st === "offline";
  $("mTitle").textContent = offline ? "The box is offline" : "Close the phone lid first";
  $("mText").textContent = offline
    ? "The server hasn't heard from the box in the last few seconds. Check that it's powered and on Wi-Fi."
    : "Slide the phone lid all the way to the left until it stops. The session starts only when the box sees the lid fully closed.";
  $("mStart").disabled = st !== "closed";
  $("mStart").hidden = offline;
  $("box3d").classList.toggle("closed", st === "closed");
  lidClosed3d = st === "closed";
}

// ---------------- 3D model (team's own STL meshes) ----------------
let lidClosed3d = false;
async function initBox3D(host) {
  const THREE = await import("three");
  const { STLLoader } = await import("three/addons/loaders/STLLoader.js");
  const { OrbitControls } = await import("three/addons/controls/OrbitControls.js");
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(30, 1, 1, 4000);
  cam.up.set(0, 0, 1); cam.position.set(330, -420, 380);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x667788, 1.2));
  const dl = new THREE.DirectionalLight(0xffffff, 1.6); dl.position.set(150, -250, 400); scene.add(dl);
  const ctl = new OrbitControls(cam, renderer.domElement);
  ctl.target.set(0, 0, 40); ctl.enablePan = false; ctl.enableZoom = false;
  ctl.autoRotate = !reduce; ctl.autoRotateSpeed = 0.9;
  const loader = new STLLoader();
  const load = async (f, color, extra = {}) => {
    const g = await loader.loadAsync("models/" + f);
    g.computeVertexNormals();
    const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color, roughness: 0.65, metalness: 0.05, ...extra }));
    scene.add(m); return m;
  };
  const accent = new THREE.Color(tok("--accent"));
  const [, , plid] = await Promise.all([
    load("body.stl", new THREE.Color("#cfd5d2")),
    load("lid.stl", new THREE.Color("#e9ebe8")),
    load("plid.stl", accent, { emissive: accent, emissiveIntensity: 0.15 }),
  ]);
  host.querySelector(".fallback")?.remove();
  host.appendChild(renderer.domElement);
  const size = () => { const w = host.clientWidth, h = host.clientHeight; if (!w || !h) return; renderer.setSize(w, h); cam.aspect = w / h; cam.updateProjectionMatrix(); };
  new ResizeObserver(size).observe(host); size();
  const OPEN = 95; let x = OPEN; const t0 = performance.now();
  renderer.setAnimationLoop((now) => {
    if ($("lidModal").hidden) return;
    const t = (now - t0) / 1000;
    // open: lid nudges toward closed to show the motion; closed: glides shut
    const target = lidClosed3d ? 0 : reduce ? OPEN : OPEN - 55 * (0.5 - 0.5 * Math.cos(t * 2.2));
    x += (target - x) * (lidClosed3d ? 0.12 : 0.25);
    plid.position.x = x;
    plid.material.emissiveIntensity = lidClosed3d ? 0.05 : 0.12 + 0.12 * Math.sin(t * 4);
    ctl.update(); renderer.render(scene, cam);
  });
}

// ---------------- Icons ----------------
function modeTag(m) {
  return m === "locked"
    ? '<span class="mtag"><svg class="ic"><use href="#i-phone"/></svg>Phone locked</span>'
    : '<span class="mtag"><svg class="ic"><use href="#i-timer"/></svg>Timer</span>';
}

// ---------------- This week ----------------
const weekChart = new Chart($("weekChart"), {
  type: "bar",
  data: { labels: [], datasets: [{ data: [], backgroundColor: tok("--accent-2"), borderRadius: 8, borderSkipped: false, maxBarThickness: 34 }] },
  options: {
    responsive: true, maintainAspectRatio: false, animation: { duration: 500 },
    scales: {
      x: { ticks: { color: tok("--muted"), font: { weight: "bold" } }, grid: { display: false } },
      y: { beginAtZero: true, ticks: { color: tok("--muted"), maxTicksLimit: 4 }, grid: { color: tok("--line") }, title: { display: true, text: "min", color: tok("--muted") } },
    },
    plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => `${c.parsed.y} min focused` } } },
  },
});
async function loadWeek() {
  const r = await api(`/api/stats/week?tz_offset_min=${-new Date().getTimezoneOffset()}`);
  if (!r.ok) return;
  const w = r.data;
  const day = (d) => new Date(d.date * 1000);
  weekChart.data.labels = w.days.map((d, i) => (i === 6 ? "Today" : day(d).toLocaleDateString([], { weekday: "short" })));
  weekChart.data.datasets[0].data = w.days.map((d) => d.minutes);
  weekChart.data.datasets[0].backgroundColor = w.days.map((_, i) => (i === 6 ? tok("--accent") : tok("--accent-2")));
  weekChart.update();
  $("weekRange").textContent = `${day(w.days[0]).toLocaleDateString([], { month: "short", day: "numeric" })} – today`;
  const h = Math.floor(w.total_min / 60), m = Math.round(w.total_min % 60);
  const tile = (icon, k, v) => `<div class="ws"><svg class="ic"><use href="#i-${icon}"/></svg><div><div class="v">${v}</div><div class="k">${k}</div></div></div>`;
  $("weekStats").innerHTML =
    tile("clock", "focused", h ? `${h}h ${m}m` : `${m}m`) +
    tile("stack", "sessions", w.sessions) +
    tile("flame", "day streak", w.streak_days) +
    tile("check", "finished on time", w.completion_rate == null ? "—" : Math.round(w.completion_rate * 100) + "%");
}

// ---------------- Focus sounds ----------------
import("./player.js").then(({ initPlayer }) => initPlayer()).catch((e) => console.error("player", e));

// ---------------- Loops ----------------
await Promise.all([refreshLatest(), refreshSession(), seedLive(), loadHistory(), loadLog(), loadWeek()]);
setInterval(refreshLatest, 2000);
setInterval(refreshSession, 1000);
setInterval(loadHistory, 60000);
setInterval(loadLog, 15000);
setInterval(loadWeek, 60000);

function hideWord(id) {
  const input = $(id), b = document.querySelector(`.eye[data-for="${id}"]`);
  input.type = "password";
  b.textContent = "Show"; b.setAttribute("aria-pressed", "false"); b.setAttribute("aria-label", "Show safeword");
}

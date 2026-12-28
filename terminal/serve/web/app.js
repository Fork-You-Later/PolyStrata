// serve/web/app.js - the PolyStrata web page: Monitor, Requests, Images, Experts, About. No framework, no network beyond this server.
// The Monitor tab rebuilds PR #22's dashboard idea (code-martin) on the server's own /metrics.
"use strict";

const $ = (id) => document.getElementById(id);
const SPRITE = "web/sprite.svg";
const icon = (name, cls = "st-icon") => `<svg class="${cls}" aria-hidden="true"><use href="${SPRITE}#i-${name}"/></svg>`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
const fmt = (n, d = 0) => (n == null || Number.isNaN(n) ? "–" : Number(n).toLocaleString(undefined, {maximumFractionDigits: d, minimumFractionDigits: d}));
const kfmt = (n) => (n == null ? "–" : n >= 1000 ? `${fmt(n / 1000, n >= 10000 ? 0 : 1)}k` : fmt(n));
// a context size: 32768 -> "32K" (powers of two), else like kfmt
const ctxfmt = (n) => (n && n % 1024 === 0 ? `${fmt(n / 1024)}K` : kfmt(n));
const gb = (b, d = 1) => (b == null ? "–" : fmt(b / 1073741824, d));   // memory: binary GB, as Windows shows it
const timeStr = (t) => new Date(t).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"});

const store = {
  get(k, d) { try { const v = localStorage.getItem("strata." + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem("strata." + k, JSON.stringify(v)); return true; } catch (e) { return false; } },
};

// ------------------------------------------------------------------ toasts
function toast(kind, title, text = "", ms = 3500, action = null) {
  const names = {info: "info", success: "check", warn: "warning", error: "error"};
  const el = document.createElement("div");
  el.className = `st-toast st-toast--${kind}`;
  el.innerHTML = `${icon(names[kind] || "info")}<div><div class="st-toast__title"></div><div class="t-text"></div></div>`;
  el.querySelector(".st-toast__title").textContent = title;
  el.querySelector(".t-text").textContent = text;
  if (action) {
    const b = document.createElement("button");
    b.className = "st-btn st-btn--secondary";
    b.style.height = "32px";
    b.style.marginLeft = "auto";
    b.textContent = action.label;
    b.onclick = () => { action.run(); el.remove(); };
    el.appendChild(b);
  }
  $("toasts").appendChild(el);
  setTimeout(() => el.remove(), ms);
}

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {                                   // http on another host: no async clipboard
    const ta = document.createElement("textarea");
    ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove();
  }
  if (btn) {
    const use = btn.querySelector("use");
    use.setAttribute("href", `${SPRITE}#i-check`);
    setTimeout(() => use.setAttribute("href", `${SPRITE}#i-copy`), 1500);
  }
  toast("success", tr("toast.copied", "Copied to clipboard"), "", 1800);
}

// ------------------------------------------------------------------ theme and tabs
// the system's theme until the user picks one (only a click is saved)
function setTheme(t, save) {
  document.documentElement.dataset.theme = t;
  if (save) try { localStorage.setItem("strata.theme", t); } catch (e) { /* ignore */ }
  $("theme-icon").setAttribute("href", `${SPRITE}#i-${t === "dark" ? "sun" : "moon"}`);
  $("dark-toggle").setAttribute("aria-checked", String(t === "dark"));
}
const flipTheme = () => setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark", true);
$("theme-btn").onclick = flipTheme;
$("dark-toggle").onclick = flipTheme;

$("cvec-btn").onclick = async () => {
  const on = !(health.cvec && health.cvec.enabled);
  try {
    const r = await fetch("api/cvec", {method: "POST", headers: headers(true), body: JSON.stringify({on})});
    const b = await r.json().catch(() => ({}));
    if (r.ok) {
      health.cvec = b;
      $("cvec-btn").textContent = on ? "cvec: on" : "cvec: off";
      $("cvec-btn").title = on ? "Control vector on — click to turn off for all requests"
                               : "Control vector off — click to turn on";
      toast("success", on ? "Control vector on" : "Control vector off", "Applies to all requests until changed.");
    } else {
      toast("error", "Control vector toggle failed", (b.error && b.error.message) || `HTTP ${r.status}`);
    }
  } catch (e) {
    toast("error", "Control vector toggle failed", "The server did not answer.");
  }
};

setTheme(document.documentElement.dataset.theme || "light", false);
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", (e) => {
  let saved = null;
  try { saved = localStorage.getItem("strata.theme"); } catch (err) { /* ignore */ }
  if (!saved) setTheme(e.matches ? "dark" : "light", false);
});

let tab = "monitor";
const bootHash = location.hash;                       // the tab asked for in the address, kept for a tab that shows later (Experts)
function showTab(name) {
  const wantTtrace = name === "ttrace";
  tab = wantTtrace ? "monitor" : (["images", "monitor", "experts", "requests", "about"].includes(name) ? name : "monitor");
  if (tab === "experts" && $("tab-btn-experts").hidden) tab = "monitor";       // only when the model saves its expert profile (#5723)
  const activeNav = wantTtrace ? "ttrace" : tab;
  for (const b of document.querySelectorAll(".st-tab")) b.setAttribute("aria-selected", String(b.dataset.tab === activeNav));
  for (const v of ["images", "monitor", "experts", "requests", "about"]) $(`view-${v}`).hidden = v !== tab;
  if (tab === "experts") StrataExperts.start($("view-experts")); else StrataExperts.stop();
  if (tab === "images") $("img-prompt").focus();
  const targetHash = wantTtrace ? "#ttrace" : (tab === "monitor" ? "" : `#${tab}`);
  if (location.hash !== targetHash) history.replaceState(null, "", targetHash || location.pathname);
  if (tab === "monitor") {
    loadMcp();
    scheduleOps(true);
    if (wantTtrace) {
      setTtraceOpen(true, {scroll: true});
    } else if (ttraceOpen) {
      scheduleTtrace(true);
    }
    if (logOpen) scheduleLog(true);
  } else {
    stopTtraceTimer();
    stopOpsTimer();
    stopLogTimer();
  }
  if (tab === "about") loadConfig();
  if (tab === "requests") showRequests();
  if (lastMetrics) render(lastMetrics);
}
// #142: the Requests tab opens the API monitor (/api-monitor) in a browser tab of its own, since this page's policy allows no
// frames (PAGE_CSP), or says how to turn it on. Nothing shows until /health has answered.
function showRequests() {
  $("requests-on").hidden = health.api_monitor !== true;
  $("requests-off").hidden = health.api_monitor !== false;
}
for (const b of document.querySelectorAll(".st-tab")) b.onclick = () => showTab(b.dataset.tab);
window.addEventListener("hashchange", () => showTab(location.hash.slice(1)));

// ------------------------------------------------------------------ server access
let apiKey = store.get("apikey", "");
function headers(json = false) {
  const h = {};
  if (apiKey) h.Authorization = "Bearer " + apiKey;
  if (json) h["Content-Type"] = "application/json";
  return h;
}
$("api-key").value = apiKey;
function saveApiKey(notify = false) {
  apiKey = $("api-key").value.trim();                // usable even when browser storage is blocked or full
  const saved = store.set("apikey", apiKey);
  if (notify) {
    if (saved) toast("success", "API key saved", "Kept in this browser only.");
    else toast("warn", "API key used for this page only", "Browser storage is unavailable. Enter it again after reloading.");
  }
}
$("api-key").oninput = () => saveApiKey();
$("api-key").onchange = () => saveApiKey(true);

let health = {model: "strata", images: false, max_context: 0};
async function loadHealth() {
  try {
    health = await (await fetch("health")).json();
    const cvBtn = $("cvec-btn");
    if (cvBtn) {
      const cv = health.cvec || {};
      cvBtn.hidden = !cv.loaded;                       // no vector loaded: no switch at all
      cvBtn.textContent = cv.enabled ? "cvec: on" : "cvec: off";
      cvBtn.title = cv.enabled ? "Control vector on — click to turn off for all requests"
                               : "Control vector off — click to turn on";
    }

    $("tab-btn-images").hidden = !health.image_generation;
    if (location.hash === "#images" && health.image_generation) showTab("images");
    if (tab === "requests") showRequests();
    StrataExperts.init({headers, timeStr});
    StrataExperts.probe().then((on) => {
      $("tab-btn-experts").hidden = !on;
      if (on && bootHash === "#experts" && tab === "monitor") showTab("experts");
      if (!on && tab === "experts") showTab("monitor");                // the model list switched to a model without a profile
      fitHeader();
    });
  } catch (e) {
    setTimeout(loadHealth, 2000);
  }
}

// ------------------------------------------------------------------ the model list (GET api/models, POST api/models/load)
// The installed models, shown once there is more than one to choose from. Choosing one stops the model in memory and loads
// that one.
async function loadModels() {
  const sel = $("model-select");
  let models = [];
  try {
    const r = await fetch("api/models", {headers: headers()});
    if (r.ok) models = (await r.json()).models || [];
  } catch (e) { return; }
  const unavailable = tr("model.unavailable", "unavailable");
  sel.innerHTML = models.map((m) =>
    `<option value="${esc(m.id)}"${m.current ? " selected" : ""}${m.status === "unavailable" ? ` disabled title="${esc(m.problem || "")}"` : ""}>` +
    `${esc(m.display_name && m.display_name !== m.id ? `${m.display_name} (${m.id})` : m.id)}` +
    `${m.status === "unavailable" ? ` - ${esc(unavailable)}` : ""}</option>`).join("");
  sel.hidden = models.length < 2;
  sel.dataset.current = (models.find((m) => m.current) || {}).id || "";
  fitHeader();
}
$("model-select").onchange = async () => {
  const sel = $("model-select"), name = sel.value;
  sel.disabled = true;
  toast("info", tr("model.switching", "Switching to {name}", {name}),
        tr("model.switchingText", "The model in memory is stopped first, then this one is loaded."), 8000);
  let message = "";
  try {
    const r = await fetch("api/models/load", {method: "POST", headers: headers(true), body: JSON.stringify({model: name})});
    if (!r.ok) message = ((await r.json().catch(() => ({}))).error || {}).message || tr("toast.httpAnswer", "The server answered HTTP {code}.", {code: r.status});
  } catch (e) { message = tr("model.noAnswer", "The server did not answer."); }
  sel.disabled = false;
  await loadHealth();
  await loadModels();
  if (message) { toast("error", tr("model.notSwitched", "The model was not switched"), message, 10000); return; }
  toast("success", tr("model.switched", "{name} is loaded", {name}), "");
};

// ------------------------------------------------------------------ Monitor
const METRICS = [
  {key: "model", label: "Model", icon: "info", unit: ""},
  {key: "speed", label: "Speed", icon: "gauge", unit: "t/s", series: "tok_s"},
  // #5484: what the load is (NVML, amdgpu and the Mac report time busy, not compute in use)
  {key: "gpu", label: "GPU load", icon: "gpu", unit: "%", series: "gpu_util", max: 100,
   hint: "Share of the time the GPU had work to do. It does not say how much of its compute is in use."},
  {key: "vram", label: "VRAM", icon: "layers", unit: "GB", series: "gpu_mem_used"},
  {key: "temp", label: "GPU temp", icon: "thermometer", unit: "°C", series: "gpu_temp", tone: "warn"},
  {key: "power", label: "Power", icon: "bolt", unit: "W", series: "gpu_power"},
  {key: "pcie", label: "PCIe", icon: "link", unit: "", series: "gpu_pcie_rx_mb", tone: "info"},
  {key: "cpu", label: "CPU", icon: "cpu", unit: "%", series: "cpu", max: 100},
  {key: "disk", label: "Disk read", icon: "disk", unit: "MB/s", series: "disk_read_mb", tone: "info"},
];
$("metrics").innerHTML = METRICS.map((m) => `
  <div class="st-card metric-card${m.key === "model" ? " model-card" : ""}"><div class="st-metric">
    <span class="st-metric__label" id="ml-${m.key}"${m.hint ? ` title="${esc(m.hint)}"` : ""}>${icon(m.icon, "st-icon st-icon--sm")}${esc(m.label)}</span>
    ${m.key === "speed" ? `<div class="speed-values">
      <div><span class="st-metric__value" id="mv-speed">-</span><span class="st-metric__sub" id="ms-speed">Decode</span><span class="st-metric__sub speed-range" id="sr-speed"></span></div>
      <div class="speed-prefill"><span class="st-metric__value" id="mv-prefill">-</span><span class="st-metric__sub" id="ms-prefill">Prefill</span><span class="st-metric__sub speed-range" id="sr-prefill"></span></div>
    </div>` : m.key === "model" ? `<span class="st-metric__value model-card__name" id="mv-model">–</span>
    <span class="st-metric__sub" id="ms-model"></span>` : m.key === "power" ? `<span class="st-metric__value" id="mv-power">–</span>
    <span class="st-metric__sub power-sub" id="mp-power"><span id="ms-power"></span><span class="speed-range" id="sr-power"></span></span>` : `<span class="st-metric__value" id="mv-${m.key}">–</span>
    <span class="st-metric__sub" id="ms-${m.key}"></span>${m.key === "temp" ? `<span class="st-metric__sub speed-range" id="sr-${m.key}"></span>` : ""}`}
    ${m.key === "model" ? `<div class="model-card__facts" id="model-facts"></div>` : `<svg class="st-metric__spark" id="sp-${m.key}" viewBox="0 0 100 32" preserveAspectRatio="none"${m.tone ? ` data-tone="${m.tone}"` : ""}>
      <path class="area" fill="currentColor" opacity=".12"/><path class="line" fill="none" stroke="currentColor"
      stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
      ${m.key === "speed" ? `<g id="sp-prefill" class="speed-prefill"><path class="area" fill="currentColor" opacity=".12"/>
      <path class="line" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"
      stroke-linecap="round" vector-effect="non-scaling-stroke"/></g>` : ""}</svg>`}</div></div>`).join("");

function spark(id, values, max) {
  const svg = $(id);
  const v = (values || []).map((x) => (x == null ? 0 : x));
  if (v.length < 2) { svg.querySelector(".line").setAttribute("d", ""); svg.querySelector(".area").setAttribute("d", ""); return; }
  const top = Math.max(max || 0, ...v, 1);
  const pts = v.map((x, i) => [(i / (v.length - 1)) * 100, 30 - (x / top) * 26]);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(2)},${p[1].toFixed(2)}`).join("");
  svg.querySelector(".line").setAttribute("d", line);
  svg.querySelector(".area").setAttribute("d", `${line}L100,32L0,32Z`);
}
function setMetric(key, value, unit, sub, why) {
  $(`mv-${key}`).innerHTML = value == null ? "–" : `${esc(value)}${unit ? `<small>${esc(unit)}</small>` : ""}`;
  $(`ms-${key}`).textContent = sub || "";
  // why a card has no reading (the server's gpu_note), on its line and as its tooltip (#5457)
  $(`ms-${key}`).title = why || "";
}

let lastMetrics = null, metricsFailures = 0, keyWarned = false, mcpTick = 0;
let metricsEpoch = 0;
// After Load or Unload returns, a poll that started earlier can still say the opposite. Hold the POST's state until a later
// poll agrees, or until the first poll that started after the POST arrives. (PR #3550 by sakuumomo)
let metricsHold = null;
let reqShowAll = false;   // the Monitor's request table: the last 12, or every one the server keeps (issue #35)
function metricsAgree(live, state) {
  const s = (live && live.state) || "";
  if (state === "unloaded") return s === "unloaded";
  return s !== "" && s !== "unloaded";
}
async function poll() {
  const epoch = ++metricsEpoch;
  try {
    const r = await fetch(reqShowAll ? "metrics?requests=all" : "metrics", {headers: headers()});
    if (r.status === 401) {
      setPill("error", tr("pill.keyNeeded", "API key needed"));
      if (!keyWarned) { keyWarned = true; toast("warn", tr("pill.keyNeeded", "API key needed"), tr("toast.keyAbout", "This server needs a key: add it under About > Settings."), 6000); }
    } else if (r.ok) {
      const m = await r.json();
      if (metricsHold && epoch <= metricsHold.after && !metricsAgree(m.live, metricsHold.state)) {
        setTimeout(poll, 1000);
        return;
      }
      if (metricsHold && (metricsAgree(m.live, metricsHold.state) || epoch > metricsHold.after)) metricsHold = null;
      lastMetrics = m;
      metricsFailures = 0;
      render(lastMetrics);
    } else {
      throw new Error(`HTTP ${r.status}`);
    }
  } catch (e) {
    if (++metricsFailures === 3) setPill("error", tr("pill.unreachable", "Server not reachable"));
  }
  if (tab === "monitor" && ++mcpTick % 10 === 0) loadMcp();       // server states change rarely: every 10 s
  setTimeout(poll, 1000);
}

function setPill(state, text) {
  $("pill").dataset.state = state === "error" ? "queued" : state;
  $("pill-text").textContent = text;
  // a poll re-sets the sentence every second; refit only when its text changed
  if (text !== lastPillText) { lastPillText = text; fitHeader(); }
}
let lastPillText = null;
// The pill's sentence is the first thing the header row can spare when it runs out of room.
function fitHeader() {
  const header = document.querySelector(".st-header");
  if (!header) return;
  header.classList.remove("st-header--clip");
  if (header.scrollWidth > header.clientWidth) header.classList.add("st-header--clip");
}
window.addEventListener("resize", fitHeader);
window.addEventListener("resize", () => {
  if (typeof lastMetrics !== "undefined" && lastMetrics && typeof renderContextSlots === "function") {
    renderContextSlots(lastMetrics.live || {}, lastMetrics.engine || {});
  }
});

// ------------------------------------------------------------------ Load / Unload (POST /load, /unload: the header button)
// Metrics stay "unloaded" until the engine is READY, so an image job on this page has to paint Loading itself.
// modelOp covers the button's own POST, which returns before the next poll can agree.
let modelOp = null;
let imageBusy = false;
const pageBusy = () => imageBusy;
// "generating an image" is the job a refresh can see. imageBusy is this page's POST before that phase is published. A text
// request already on the metrics wins.
function imageLive(live) {
  if (live && live.phase === "generating an image") return true;
  const state = live && live.state;
  if (state === "reading" || state === "generating") return false;
  return imageBusy;
}
function paintLive() { if (lastMetrics) render(lastMetrics); }
function turnBlocksUnload(live) {
  const state = (live && live.state) || "";
  return pageBusy() || state === "reading" || state === "generating" || (live && live.queued > 0);
}
function setModelButton(text, title, disabled) {
  const btn = $("unload-btn");
  btn.textContent = text; btn.title = title; btn.disabled = disabled;
  fitHeader();
}
function modelButton(live) {
  if (modelOp === "load") return setModelButton(tr("model.loading", "Loading…"), tr("model.loadingTitle", "The model is loading"), true);
  if (modelOp === "unload") return setModelButton(tr("model.unloading", "Unloading…"), tr("model.unloadingTitle", "The model is unloading"), true);
  const state = (live && live.state) || "";
  const metricsBusy = state === "reading" || state === "generating" || (live && live.queued > 0);
  const imageNow = imageLive(live);
  const unload = tr("model.unload", "Unload");
  if (state === "unloaded") {
    if (imageNow) return setModelButton(tr("model.loading", "Loading…"), tr("model.imageLoading", "An image is already loading the model"), true);
    return setModelButton(tr("model.load", "Load"), tr("model.loadTitle", "Load the model now. A message also loads it."), false);
  }
  if (imageNow) return setModelButton(unload, tr("model.imageBusy", "An image is generating. It finishes on its own."), true);
  if (!state) return setModelButton("…", tr("model.waiting", "Waiting for the server"), true);
  if (metricsBusy || pageBusy()) return setModelButton(unload, tr("model.stopFirst", "Stop the reply, then unload"), true);
  return setModelButton(unload, tr("model.unloadTitle", "Unload the model and free the GPU"), false);
}
$("unload-btn").onclick = async () => {
  if (modelOp) return;
  const live = (lastMetrics && lastMetrics.live) || {};
  const loading = live.state === "unloaded";
  const busyCopy = (sample, stillLoading) => stillLoading
    ? (imageLive(sample) ? tr("model.imageLoadingDot", "An image is already loading the model.") : tr("model.replyLoadingDot", "A reply is already loading the model."))
    : (imageLive(sample) ? tr("model.imageBusy", "An image is generating. It finishes on its own.") : tr("model.stopFirstDot", "Stop the reply, then unload."));
  if (loading ? pageBusy() : turnBlocksUnload(live)) {
    toast("warn", tr("model.busy", "Model is busy"), busyCopy(live, loading));
    return;
  }
  if (!loading && !confirm(tr("model.confirmUnload", "Unload the model and free the GPU? Load, or the next message, brings it back."))) return;
  // confirm() blocks the poll. Yield so a sample that arrived during the dialog is applied. A confirmed Unload stays an unload.
  if (!loading) {
    modelOp = "unload";
    modelButton(live);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  const now = (lastMetrics && lastMetrics.live) || {};
  const loadingNow = loading;
  if (loadingNow ? pageBusy() : turnBlocksUnload(now)) {
    modelOp = null;
    if (lastMetrics) render(lastMetrics); else modelButton(now);
    toast("warn", tr("model.busy", "Model is busy"), busyCopy(now, loadingNow));
    return;
  }
  modelOp = loadingNow ? "load" : "unload";
  modelButton(now);
  if (loadingNow) toast("info", tr("model.loadingToast", "Loading the model"), tr("model.fewMinutes", "This can take a few minutes."));
  const remember = (state) => {
    if (!lastMetrics) lastMetrics = {};
    lastMetrics.live = Object.assign({}, lastMetrics.live, {state, queued: 0});
    metricsHold = {state, after: metricsEpoch};
  };
  try {
    const r = await fetch(loadingNow ? "load" : "unload", {method: "POST", headers: headers(true), body: "{}"});
    let body = {};
    try { body = await r.json(); } catch (e) { /* the connection dropped */ }
    const status = body.status || "";
    const msg = (body.error && body.error.message) ||
                (r.status === 401 ? tr("toast.keyAbout2", "API key needed: add it under About > Settings.") : tr("toast.httpAnswer", "The server answered HTTP {code}.", {code: r.status}));
    const failTitle = loadingNow ? tr("model.loadFailed", "Load failed") : tr("model.unloadFailed", "Unload failed");
    if (loadingNow) {
      if (r.ok && status === "loaded") {
        remember("idle");
        toast("success", tr("model.loaded", "Model loaded"), tr("model.gpuInUse", "The GPU is in use."));
      } else {
        toast("error", failTitle, msg);
      }
    } else if (status === "unloaded" || status === "not loaded") {
      remember("unloaded");
      toast(status === "unloaded" ? "success" : "info",
            status === "unloaded" ? tr("model.unloaded", "Model unloaded") : tr("model.alreadyUnloaded", "Already unloaded"),
            tr("model.gpuFree", "The GPU is free. Load, or the next message, brings it back."));
    } else if (r.status === 409 || status === "busy") {
      let sample = (lastMetrics && lastMetrics.live) || {};
      try {
        const mr = await fetch("metrics", {headers: headers()});
        if (mr.ok) {
          const m = await mr.json();
          if (m && m.live) { sample = m.live; lastMetrics = m; }
        }
      } catch (e) { /* the 409 body has no phase */ }
      toast("warn", tr("model.busy", "Model is busy"), imageLive(sample)
        ? tr("model.imageBusy", "An image is generating. It finishes on its own.") : tr("model.stopFirstDot", "Stop the reply, then unload."));
    } else if (status === "unsupported") {
      toast("error", tr("model.unsupported", "Unload is not available"), "");
    } else {
      toast("error", failTitle, msg);
    }
  } catch (e) {
    toast("error", loadingNow ? tr("model.loadFailed", "Load failed") : tr("model.unloadFailed", "Unload failed"), tr("model.noAnswer", "The server did not answer."));
  } finally {
    modelOp = null;
    if (lastMetrics) render(lastMetrics); else modelButton({});
  }
};

function render(m) {
  const live = m.live || {}, hw = m.hardware || {}, st = m.hardware_static || {}, eng = m.engine || {}, h = m.history || {};
  const last = (m.requests || [])[0];
  // the header pill. modelOp and a local load win over "N queued": with parallel requests, queued stays up through
  // ensure_loaded(), and metrics stay "unloaded" until the engine is READY. An image POST in that window is still a load.
  const localLoad = live.state === "unloaded" && imageBusy;
  if (modelOp === "load") {
    setPill("idle", tr("model.loading", "Loading…"));
  } else if (modelOp === "unload") {
    setPill("idle", tr("model.unloading", "Unloading…"));
  } else if (localLoad) {
    setPill("idle", tr("model.loading", "Loading…"));
  } else if (imageLive(live)) {
    setPill("reading", tr("pill.image", "Generating image…"));
  } else if (live.state === "reading") {
    const pct = live.prompt_total ? Math.round((100 * live.prompt_read) / live.prompt_total) : null;
    setPill("reading", pct != null ? tr("pill.readingPct", "Reading prompt · {pct}%", {pct}) : tr("pill.reading", "Reading prompt"));
  } else if (live.state === "generating") {
    setPill("generating", tr("pill.generating", "Generating · {rate} tok/s", {rate: fmt(live.tok_s, 1)}));
  } else if (live.state === "unloaded") {
    setPill("idle", tr("pill.unloaded", "Unloaded"));
  } else {
    setPill("idle", tr("pill.idle", "Idle"));
  }
  modelButton(live);
  if (!modelOp && !localLoad && live.queued > 0) setPill("queued", tr("pill.queued", "{n} queued", {n: live.queued}));
  if (tab === "monitor") renderMonitor(live, hw, st, eng, h, last, m.requests || [], m.totals, m.requests_kept, m.bottleneck);
  if (tab === "monitor") renderConvCache(m.conversation_cache);
  if (tab === "monitor") renderMemoryBreakdown(m.memory_breakdown, m.engine);
  if (tab === "monitor") renderItl(m.itl);
  if (tab === "about") {
    renderAbout(eng, hw, st);
    if (typeof renderProfile === "function" && m.memory_breakdown) renderProfile(m.memory_breakdown.profile);
  }
}

// #596: the conversation cache - the prompt's state the engine keeps between requests (always), and the whole
// conversations it parks in RAM when "--conversation-cache-mib N" is in the run config's args (opt-in)
function since(t) {
  if (!t) return "";
  const s = Math.max(0, Date.now() / 1000 - t);
  return s < 60 ? "just now" : s < 3600 ? `${fmt(s / 60)} min ago` : `${fmt(s / 3600, 1)} h ago`;
}
function renderConvCache(c) {
  $("cc-card").hidden = !c;
  if (!c) return;                                  // an older server
  const pct = (a, b) => (b ? `${Math.min(100, (100 * a) / b)}%` : "0%");
  $("cc-bars").hidden = !c.enabled;
  if (c.enabled) {
    $("cc-slots-text").textContent = `${fmt(c.parked)} / ${fmt(c.slots)}`;
    $("cc-slots-bar").style.width = pct(c.parked, c.slots);
    const budget = c.budget_mib * 1048576;
    $("cc-mem-text").textContent = `${gb(c.bytes)} / ${gb(budget)} GB`;
    $("cc-mem-bar").style.width = pct(c.bytes, budget);
  }
  $("cc-sum").textContent = c.requests ? `${fmt(c.requests_reused)} of ${fmt(c.requests)} requests reused part of their prompt` : "";
  const share = c.prompt_tokens ? ` (${fmt((100 * c.reused_tokens) / c.prompt_tokens)}% of all prompt tokens)` : "";
  const event = c.last_event ? `${c.last_event === "parked" ? "Parked" : "Restored"} ${fmt(c.last_tokens)} tokens, ${since(c.last_at)}` : null;
  facts($("cc-facts"), [
    ["Last request", c.last_prompt != null ? `${fmt(c.last_reused || 0)} of ${fmt(c.last_prompt)} prompt tokens reused` : null],
    ["Reused since start", c.requests ? `${fmt(c.reused_tokens)} tokens${share}` : null],
    ["Parked / restored", c.enabled ? `${fmt(c.parks)} / ${fmt(c.restores)}${c.evictions ? ` · ${fmt(c.evictions)} evicted` : ""}` : null],
    ["Last switch", c.enabled ? event : null],
  ]);
  const kvPill = $("ctx-kv-pill");
  if (kvPill) {
    const mb = lastMetrics && lastMetrics.memory_breakdown;
    const kvQ = mb && mb.vram && mb.vram.kv_quant;
    kvPill.hidden = !kvQ;
    kvPill.textContent = kvQ ? `KV: ${kvQ}` : "";
  }
  const ccNoteEl = $("cc-note");
  if (ccNoteEl) {
    ccNoteEl.textContent = "";
    ccNoteEl.hidden = true;
  }
}

function renderTotals(t) {
  if (!t || !t.requests) return "";
  const since = new Date(t.since * 1000).toLocaleString([], {weekday: "short", hour: "2-digit", minute: "2-digit"});
  const read = t.prompt_tokens - t.reused;
  const pSpeed = t.prompt_ms > 0 && read > 0 ? ` at ${fmt(read / (t.prompt_ms / 1000))} tok/s` : "";
  const oSpeed = t.decode_ms > 0 && t.output_tokens > 0 ? ` at ${fmt(t.output_tokens / (t.decode_ms / 1000), 1)} tok/s` : "";
  return `Since ${since}: ${fmt(t.requests)} requests · ${fmt(read)} prompt tokens read${pSpeed} (${fmt(t.reused)} reused) · ` +
         `${fmt(t.output_tokens)} written${oSpeed}`;
}
function renderReqAvg(t) {
  if (!t || !(t.requests > 0) || !(t.decode_ms > 0) || !(t.output_tokens > 0)) return null;
  const decode = t.output_tokens / (t.decode_ms / 1000);
  if (!Number.isFinite(decode) || decode <= 0) return null;
  const read = Math.max(0, (t.prompt_tokens || 0) - (t.reused || 0));
  const prefill = t.prompt_ms > 0 && read > 0 ? read / (t.prompt_ms / 1000) : null;
  return {
    text: `Avg ${fmt(decode, 1)} tok/s`,
    title: `Token-weighted average decode speed across ${fmt(t.requests)} requests (${fmt(t.output_tokens)} tokens in ${fmt(t.decode_ms / 1000, 1)} s)` +
           (prefill != null && Number.isFinite(prefill) ? ` · Prefill avg ${fmt(prefill)} tok/s` : ""),
  };
}
/* The machine's PCIe link for the PCIe card: with several cards the one with the slowest link (gpu_pcie_bottleneck, which the server names
   from ONE card: its generation, width and the generation it can reach), else the top-level fields (one card, or a server from before it).
   gen is the generation the link can reach (NVML reports a lower one while a card is idle), cur the one it runs at now. */
function pcieLink(hw) {
  const b = hw && hw.gpu_pcie_bottleneck;
  if (b && (b.gen || b.gen_max) && b.width) return { gen: b.gen_max || b.gen, cur: b.gen || null, width: b.width, card: b.card };
  if (!hw) return { gen: null, cur: null, width: null, card: null };
  return { gen: hw.gpu_pcie_gen_max || hw.gpu_pcie_gen || null, cur: hw.gpu_pcie_gen || null, width: hw.gpu_pcie_width || null, card: null };
}

// The Speed card's min and max (#4968, from PR #4968 by noahark): the slowest and the fastest of the newest SPEED_KEPT requests, the same
// window the server keeps (GET /metrics?requests=all, newest last in its deque of 500). The page adds every polled request to its own
// map and drops the oldest past SPEED_KEPT, so an extreme the server has let go of is gone here too. A new totals window (a server
// restart) starts the map afresh from one full pull.
const SPEED_KEPT = 500;
let speedWin = new Map(), speedWinSince = null;
function keepNewest(map, cap) {
  if (map.size <= cap) return map;
  const rows = [...map.values()].sort((a, b) => (a.time || 0) - (b.time || 0));
  return new Map(rows.slice(-cap).map((r) => [r.id, r]));
}
const prefillOf = (r) => (r.prompt_ms > 0 && r.prompt_tokens != null && r.prompt_tokens - (r.reused || 0) > 0
                          ? (r.prompt_tokens - (r.reused || 0)) / (r.prompt_ms / 1000) : null);
function speedRange(rows) {
  const out = {};
  for (const [key, get] of [["decode", (r) => r.decode_tok_s], ["prefill", prefillOf]]) {
    const v = rows.map(get).filter((x) => x != null && x > 0);
    out[key] = v.length ? {min: Math.min(...v), max: Math.max(...v), n: v.length} : null;
  }
  return out;
}
async function pullSpeedWindow() {
  try {
    const r = await fetch("metrics?requests=all", {headers: headers()});
    if (r.ok) for (const q of ((await r.json()).requests || [])) if (q.id != null) speedWin.set(q.id, q);
    speedWin = keepNewest(speedWin, SPEED_KEPT);
    fillSpeedRange();
  } catch { /* the window stays as it is; the next polls add to it */ }
}
function fillSpeedRange() {
  const range = speedRange([...speedWin.values()]);
  for (const [id, key, d] of [["sr-speed", "decode", 1], ["sr-prefill", "prefill", 0]]) {
    const r = range[key], el = $(id);
    el.textContent = r ? `min ${fmt(r.min, d)} · max ${fmt(r.max, d)}` : "";
    el.title = r ? `The slowest and the fastest of the last ${fmt(r.n)} requests. The server keeps up to 500.` : "";
  }
}
// Power and temperature averages (#4968): a sample is taken at each poll while the server is working (queued, reading or generating;
// idle time is left out) and weighs the seconds since the poll before it, at most HW_GAP_S, so a page that polled less often (a
// background tab, another tab of this page) neither drops that time nor lets one sample stand for minutes. A new totals window or
// another model starts the averages afresh. They cover what this page has watched, and their tooltip says how long that was.
const HW_GAP_S = 2;
let hwWin = [], hwKey = null, hwLast = null;
function hwAverages(samples) {
  let secs = 0, pw = 0, ps = 0;
  const cols = samples.reduce((n, s) => Math.max(n, s.t.length), 0), tw = Array(cols).fill(0), ts = Array(cols).fill(0);
  for (const s of samples) {
    secs += s.w;
    if (s.p != null) { pw += s.w; ps += s.w * s.p; }
    s.t.forEach((x, c) => { if (x != null) { tw[c] += s.w; ts[c] += s.w * x; } });
  }
  return {seconds: secs, power: pw ? ps / pw : null, temps: tw.map((w, c) => (w ? ts[c] / w : null))};
}
function hwSample(win, last, now, hw, working) {
  const w = last == null ? 1 : Math.min(Math.max(now - last, 0), HW_GAP_S);
  if (!working || !w) return win;
  const g = [...(hw.gpus || [])].sort((a, b) => (a.index || 0) - (b.index || 0));
  if (!g.length && hw.gpu_power == null) return win;
  win.push({w, t: g.map((x) => x.temp), p: hw.gpu_power, names: g.map((x) => x.name)});
  return win.length > 21600 ? win.slice(-18000) : win;
}
const spanText = (s) => (s < 90 ? `${fmt(s)} s` : s < 5400 ? `${fmt(s / 60)} min` : `${fmt(s / 3600, 1)} h`);
function sampleHw(hw, working, key) {
  const now = Date.now() / 1000;
  if (hwKey !== key) { hwWin = []; hwKey = key; hwLast = null; }
  hwWin = hwSample(hwWin, hwLast, now, hw, working);
  hwLast = now;
  const avg = hwAverages(hwWin), span = spanText(avg.seconds);
  const pe = $("sr-power");
  if (pe) {
    pe.textContent = avg.power != null ? `avg ${fmt(avg.power)} W` : "";
    pe.title = avg.power != null ? `Average power while the server was working, over the ${span} this page has watched. Idle time is left out.` : "";
  }
  const te = $("sr-temp");
  if (te) {
    const any = avg.temps.some((x) => x != null);
    te.textContent = any ? `avg ${avg.temps.map((x) => (x == null ? "–" : fmt(x))).join(" / ")}` : "";
    const names = hwWin.length ? hwWin[hwWin.length - 1].names : [];
    const detail = avg.temps.map((x, i) => (x == null || !names[i] ? null : `${names[i]}: ${fmt(x)} °C`)).filter(Boolean).join(" · ");
    te.title = any ? `${detail ? detail + "\n" : ""}Average temperature of each card while the server was working, over the ${span} this page has watched. Idle time is left out.` : "";
  }
}

// The Context fill gauge (#4636, from PR #4636 by thisisspartan): the window split into what the engine already had cached, what is
// being read, the answer so far and what is free. While a request runs it reads the live row (reused is the RESUME prefix; prompt_read
// counts the reused part too); idle, the last request's prompt and answer show as cached, but only while that request's engine
// process is the one running now (after a restart the cache is gone). A request larger than the window scales the parts down and turns
// the percent red; 85 % and above is amber. `on` is the Model-state key: reading and generating light their row, a queued request says so.
function contextParts(live, eng, last, on) {
  const ctx = eng.max_context || 0;
  let cached = 0, read = 0, answer = 0;
  if (live.state === "reading" || live.state === "generating") {
    const p = live.prompt_tokens || 0;
    cached = Math.min(live.reused || 0, p);
    read = live.state === "generating" ? p - cached
         : Math.min(Math.max(0, (live.prompt_read || 0) - cached), p - cached);
    answer = live.state === "generating" ? Math.max(0, live.generated || 0) : 0;
  } else if (live.state === "idle" && last && !(eng.gen != null && last.gen != null && last.gen !== eng.gen)) {
    cached = (last.prompt_tokens || 0) + (last.output_tokens || 0);
  }
  const used = cached + read + answer, scale = ctx > 0 && used > ctx ? ctx / used : 1;
  const pct = ctx ? Math.round(Math.min(1, used / ctx) * 100) : null;
  return {ctx, cached, read, answer, used, free: Math.max(0, ctx - used), scale, pct,
          tone: ctx > 0 && used > ctx ? "danger" : pct != null && pct >= 85 ? "warn" : "",
          now: on === "reading" ? "read" : on === "generating" ? "answer" : null, queued: on === "queued"};
}
function slotContextParts(s, ctx) {
  const p = s.prompt_tokens || 0;
  const isReading = s.state === "reading";
  const isActive = isReading || s.state === "decoding" || s.state === "generating" || s.state === "paused";
  let cached = 0, read = 0, answer = 0;
  if (isActive) {
    cached = Math.min(Math.max(0, s.reused || 0), p);
    read = isReading
      ? Math.min(Math.max(0, (s.prompt_read || 0) - cached), Math.max(0, p - cached))
      : Math.max(0, p - cached);
    answer = isReading ? 0 : Math.max(0, s.generated || 0);
  } else {
    cached = Math.max(0, s.held_tokens || 0);
  }
  const used = cached + read + answer;
  const scale = ctx > 0 && used > ctx ? ctx / used : 1;
  const pct = ctx ? Math.round(Math.min(1, used / ctx) * 100) : null;
  return {ctx, cached, read, answer, used, free: Math.max(0, ctx - used), scale, pct, isActive,
          tone: ctx > 0 && used > ctx ? "danger" : pct != null && pct >= 85 ? "warn" : ""};
}
function getCtxViewMode() {
  try {
    const v = localStorage.getItem("strata.ctxView");
    return v === "bar" ? "bar" : "arc";
  } catch { return "arc"; }
}
function renderContextSlots(live, eng) {
  const wrap = $("ctx-slots");
  const card = $("ctx-card");
  const singleGauge = $("ctx-gauge");
  const singleBar = $("ctx-single-bar");
  const sel = $("ctx-view-mode");
  if (sel && !sel.dataset.bound) {
    sel.dataset.bound = "1";
    sel.value = getCtxViewMode();
    sel.onchange = () => {
      try { localStorage.setItem("strata.ctxView", sel.value === "bar" ? "bar" : "arc"); } catch {}
      if (typeof lastMetrics !== "undefined" && lastMetrics) {
        const l = lastMetrics.live || {}, e = lastMetrics.engine || {};
        const reqs = lastMetrics.requests || [];
        const last = reqs.length ? reqs[0] : null;
        const on = !modelOp && l.queued > 0 ? "queued" : l.state;
        renderContext(l, e, last, on);
      }
    };
  }
  const mode = (sel && sel.value) || getCtxViewMode();
  if (!wrap) return;
  const safe = (s) => (typeof esc === "function" ? esc(s) : String(s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c])));
  const slots = Array.isArray(live && live.slots) ? live.slots.slice(0, 4) : [];
  const active = slots.filter((s) => s && s.state && s.state !== "idle");
  const isMulti = slots.length >= 2;
  if (card && card.classList) card.classList.toggle("is-multi", isMulti);
  if (!isMulti) {
    wrap.hidden = true;
    wrap.innerHTML = "";
    if (singleGauge) singleGauge.hidden = mode === "bar";
    if (singleBar) singleBar.hidden = mode !== "bar";
    return;
  }
  if (singleGauge) singleGauge.hidden = true;
  if (singleBar) singleBar.hidden = true;
  const ctx = (eng && eng.max_context) || 0;
  const waiting = (live && live.waiting) || 0;
  const shown = slots.slice(0, 4);
  const availW = wrap.clientWidth || (card && card.clientWidth ? card.clientWidth - 40 : 0);
  const autoBar = availW > 0 && shown.length * 92 > availW;
  const useBar = mode === "bar" || autoBar;
  const headText = `${active.length} / ${shown.length} active${waiting > 0 ? ` · ${waiting} waiting` : ""}${autoBar && mode === "arc" ? " · bars (narrow)" : ""}`;
  const stateLabel = (st) => st === "reading" ? "Reading" : st === "paused" ? "Paused" : (st === "decoding" || st === "generating") ? "Generating" : "Idle";
  const stateText = (s, p) => {
    const st = s.state || "idle";
    if (st === "reading") return `Reading ${kfmt(p.read)}`;
    if (st === "decoding" || st === "generating") return `Generating ${kfmt(p.answer)}`;
    if (st === "paused") return `Paused ${kfmt(p.used)}`;
    return p.cached ? `${kfmt(p.cached)} held` : "Idle";
  };
  const segW = (v, p) => ctx > 0 && v > 0 ? `${(v * p.scale / ctx * 100).toFixed(2)}%` : "0%";
  const ARC = 235.6;
  const items = shown.map((s) => {
    const p = slotContextParts(s, ctx);
    const label = s.replica != null ? `R${s.replica}·S${s.slot}` : `Slot ${s.slot}`;
    const st = s.state || "idle";
    const pctStr = p.pct == null ? "–" : `${p.pct}%`;
    const stTxt = stateText(s, p);
    const speed = s.tok_s != null ? ` · ${fmt(s.tok_s)} tok/s` : "";
    const elapsed = s.elapsed_s != null ? ` · ${s.elapsed_s.toFixed(1)}s` : "";
    const tip = p.isActive
      ? `${label} (${stateLabel(st)}): cached ${kfmt(p.cached)}, reading ${kfmt(p.read)}, answer ${kfmt(p.answer)}, free ${kfmt(p.free)}${speed}${elapsed}`
      : `${label} (Idle): ${p.cached ? `${kfmt(p.cached)} held prefix tokens` : "no held prefix"}`;
    const toneAttr = p.tone ? ` data-tone="${p.tone}"` : "";
    if (!useBar) {
      let at = 0;
      const segs = ["cached", "read", "answer"].map((k) => {
        const len = ctx ? ARC * p[k] * p.scale / ctx : 0;
        const off = -at;
        at += len;
        return `<circle class="st-gauge__fill ctx-seg ctx-seg--${k}" data-hl="${k}" cx="60" cy="60" r="50" fill="none" stroke-width="11" stroke-dasharray="${len.toFixed(1)} 314.2" stroke-dashoffset="${off.toFixed(1)}" transform="rotate(135 60 60)" style="opacity:${len >= 1 ? 1 : 0}"/>`;
      }).join("");
      return `<div class="ctx-mini-slot" data-tip="${safe(tip)}">` +
        `<div class="ctx-mini-gauge"><svg class="st-gauge" viewBox="0 0 120 120" aria-hidden="true">` +
        `<circle class="st-gauge__track" cx="60" cy="60" r="50" fill="none" stroke-width="11" stroke-linecap="round" stroke-dasharray="235.6 314.2" transform="rotate(135 60 60)"/>` +
        `${segs}</svg>` +
        `<div class="ctx-mini-gauge__label"><span class="ctx-mini-gauge__pct"${toneAttr}>${p.isActive ? safe(pctStr) : "–"}</span><span class="ctx-mini-gauge__sub">${safe(label)}</span></div></div>` +
        `<div class="ctx-mini-slot__meta"><span class="ctx-slot__state ctx-slot__state--${safe(st)}">${safe(stTxt)}</span></div></div>`;
    }
    const valStr = p.isActive ? (ctx ? pctStr : kfmt(p.used)) : (p.cached ? `${kfmt(p.cached)} held` : "empty");
    return `<div class="ctx-slot">` +
      `<div class="ctx-slot__meta"><span class="ctx-slot__name"><span>${safe(label)}</span><span class="ctx-slot__state ctx-slot__state--${safe(st)}">${safe(stTxt)}</span></span>` +
      `<span class="ctx-slot__val"${toneAttr}>${safe(valStr)}</span></div>` +
      `<div class="ctx-slot__bar" data-tip="${safe(tip)}">` +
      `<span class="ctx-slot__seg ctx-slot__seg--cached" data-hl="cached" style="width:${segW(p.cached, p)}"></span>` +
      `<span class="ctx-slot__seg ctx-slot__seg--read" data-hl="read" style="width:${segW(p.read, p)}"></span>` +
      `<span class="ctx-slot__seg ctx-slot__seg--answer" data-hl="answer" style="width:${segW(p.answer, p)}"></span>` +
      `</div></div>`;
  }).join("");
  const body = useBar
    ? items
    : `<div class="ctx-slots-grid" style="grid-template-columns:repeat(${shown.length}, minmax(0, 1fr))">${items}</div>`;
  wrap.innerHTML = `<div class="ctx-slots__head"><span class="ctx-slots__title">Active slots</span><span class="muted small">${safe(headText)}</span></div>${body}`;
  wrap.hidden = false;
  // Light up any phase currently active across any slot in the shared legend.
  const anyRead = active.some((s) => s.state === "reading");
  const anyAnswer = active.some((s) => s.state === "decoding" || s.state === "generating");
  const rRow = $("ctx-row-read"), aRow = $("ctx-row-answer");
  if (rRow && rRow.classList) rRow.classList.toggle("is-now", anyRead);
  if (aRow && aRow.classList) aRow.classList.toggle("is-now", anyAnswer);
}
function renderContext(live, eng, last, on) {
  const c = contextParts(live, eng, last, on), ARC = 235.6;
  let at = 0;
  for (const k of ["cached", "read", "answer"]) {
    const len = c.ctx ? ARC * c[k] * c.scale / c.ctx : 0, el = $(`ctx-seg-${k}`);
    el.setAttribute("stroke-dasharray", `${len.toFixed(1)} 314.2`);
    el.setAttribute("stroke-dashoffset", `${(-at).toFixed(1)}`);
    el.style.opacity = len >= 1 ? "1" : "0";
    at += len;
  }
  $("ctx-pct").textContent = c.pct == null ? "–" : `${c.pct}%`;
  $("ctx-pct").dataset.tone = c.tone;
  $("ctx-sub").textContent = c.ctx ? `${kfmt(c.used)} / ${ctxfmt(c.ctx)}` : "–";
  for (const k of ["cached", "read", "answer", "free"]) {
    $(`ctx-leg-${k}`).textContent = c.ctx || k !== "free" ? kfmt(c[k]) : "–";
    $(`ctx-row-${k}`).classList.toggle("is-now", c.now === k);
  }
  const singleBar = $("ctx-single-bar");
  if (singleBar) {
    const safe = (s) => (typeof esc === "function" ? esc(s) : String(s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c])));
    const segW = (v) => c.ctx > 0 && v > 0 ? `${(v * c.scale / c.ctx * 100).toFixed(2)}%` : "0%";
    const pctStr = c.pct == null ? "–" : `${c.pct}%`;
    const tip = `Cached ${kfmt(c.cached)}, reading ${kfmt(c.read)}, answer ${kfmt(c.answer)}, free ${kfmt(c.free)}`;
    singleBar.innerHTML = `<div class="mem-bar-head"><strong${c.tone ? ` data-tone="${c.tone}"` : ""}>${safe(pctStr)}</strong><span>${safe(c.ctx ? `${kfmt(c.used)} / ${ctxfmt(c.ctx)}` : "–")}</span></div>` +
      `<div class="ctx-slot__bar ctx-slot__bar--lg" data-tip="${safe(tip)}">` +
      `<span class="ctx-slot__seg ctx-slot__seg--cached" data-hl="cached" style="width:${segW(c.cached)}"></span>` +
      `<span class="ctx-slot__seg ctx-slot__seg--read" data-hl="read" style="width:${segW(c.read)}"></span>` +
      `<span class="ctx-slot__seg ctx-slot__seg--answer" data-hl="answer" style="width:${segW(c.answer)}"></span></div>`;
  }
  $("ctx-note").hidden = !c.queued;
  if (typeof renderContextSlots === "function") renderContextSlots(live, eng);
}
function renderMonitor(live, hw, st, eng, h, last, requests, totals, kept, bottleneck) {
  // model state
  const imageNow = imageLive(live);
  const starting = modelOp === "load" || imageNow;
  const on = !modelOp && live.queued > 0 ? "queued" : live.state;
  for (const b of document.querySelectorAll("#state-badges .st-badge")) {
    const lit = (b.dataset.s === on || b.dataset.s === live.state) && !(starting && b.dataset.s === "unloaded");
    b.classList.toggle("on", lit);
  }
  const prog = $("state-progress");
  let label = "Waiting for a request", detail = "", pct = 0;
  if (modelOp === "load") {
    label = "Loading";
    delete prog.dataset.tone;
    detail = "The model is loading.";
  } else if (imageNow && (live.state === "unloaded" || live.state === "reading" || live.state === "generating" || live.state === "idle")) {
    label = live.state === "unloaded" ? "Loading" : "Generating image";
    delete prog.dataset.tone;
    detail = live.state === "unloaded" ? "The model is loading." : "An image is generating. It finishes on its own.";
  } else if (modelOp === "unload") {
    label = "Unloading";
    delete prog.dataset.tone;
    detail = "Freeing the GPU.";
  } else if (live.state === "reading") {
    label = "Reading prompt";
    prog.dataset.tone = "info";
    if (live.prompt_total) {
      pct = (100 * live.prompt_read) / live.prompt_total;
      detail = `${fmt(live.prompt_read)} / ${fmt(live.prompt_total)} tokens · ${fmt(pct)}%`;
    } else {
      detail = `${fmt(live.prompt_tokens)} tokens`;
    }
  } else if (live.state === "generating") {
    label = live.phase ? live.phase[0].toUpperCase() + live.phase.slice(1) : "Generating";
    delete prog.dataset.tone;
    pct = live.max_tokens ? Math.min(100, (100 * live.generated) / live.max_tokens) : 0;
    detail = `${fmt(live.generated)} tokens · ${fmt(live.tok_s, 1)} tok/s`;
  } else if (live.state === "unloaded") {
    label = "Unloaded";
    delete prog.dataset.tone;
    detail = "Load brings it back. A message does too.";
  } else if (last) {
    delete prog.dataset.tone;
    detail = `last: ${fmt(last.output_tokens)} tokens${last.decode_tok_s ? ` at ${fmt(last.decode_tok_s, 1)} tok/s` : ""}`;
  }
  $("state-label").textContent = label;
  $("state-detail").textContent = detail;
  $("state-bar").style.width = `${pct}%`;

  // the eight cards
  // Idle: not the last request's speed (one request is noisy) but the run's average from the server's totals
  // (token-weighted, the same figure the engine's DONE lines and Prometheus report). Live stays live.
  const avgDecode = totals && totals.decode_ms > 0 && totals.output_tokens > 0 ? totals.output_tokens / (totals.decode_ms / 1000) : null;
  const readTokens = totals ? totals.prompt_tokens - (totals.reused || 0) : 0;
  const avgPrefill = totals && totals.prompt_ms > 0 && readTokens > 0 ? readTokens / (totals.prompt_ms / 1000) : null;
  const speed = live.state === "generating" ? live.tok_s : avgDecode != null ? avgDecode : last ? last.decode_tok_s : null;
  setMetric("speed", speed == null ? null : fmt(speed, 1), "t/s",
            live.state === "generating" ? "Decode now" : avgDecode != null ? "Decode · run average" : last ? "Decode last request" : "Decode");
  const prefill = live.state !== "idle" ? live.prefill_tok_s_mean
                : avgPrefill != null ? avgPrefill : last && last.prompt_ms > 0 ? Math.max(0, last.prompt_tokens - (last.reused || 0)) / (last.prompt_ms / 1000) : null;
  setMetric("prefill", prefill == null ? null : fmt(prefill), "t/s",
            live.state === "reading" ? "Prefill now" : live.state === "generating" ? "Prefill this request" : avgPrefill != null ? "Prefill · run average" : last ? "Prefill last request" : "Prefill");
  spark("sp-speed", h.tok_s);
  spark("sp-prefill", h.prefill_tok_s_mean);
  if (speedWinSince !== (totals && totals.since)) { speedWin = new Map(); speedWinSince = totals && totals.since; pullSpeedWindow(); }
  for (const r of requests) if (r.id != null) speedWin.set(r.id, r);
  speedWin = keepNewest(speedWin, SPEED_KEPT);
  fillSpeedRange();
  // a model split across several cards (issue #112): the cards show their total / mean / hottest, and each card's own
  const per = (f) => (hw.gpus || []).map((g) => `GPU ${g.index} ${f(g)}`).join(" · ");
  const multi = (hw.gpus || []).length > 1;
  const gpuParts = [];
  if (multi) {
    gpuParts.push(per((g) => (g.util == null ? "–" : `${fmt(g.util)}%`)));
  } else {
    gpuParts.push(st.gpu_name || (st.gpu_note ? "not available" : ""));
    if (hw.gpu_sm_clock_mhz != null) gpuParts.push(`${fmt(hw.gpu_sm_clock_mhz)} MHz`);
  }
  const throttle = decodeThrottleReasons(hw.gpu_throttle_reasons);
  const gpuTipParts = [];
  if (hw.gpu_mem_util != null) gpuTipParts.push(`Memory controller: ${fmt(hw.gpu_mem_util)}%`);
  if (hw.gpu_mem_clock_mhz != null) gpuTipParts.push(`Memory clock: ${fmt(hw.gpu_mem_clock_mhz)} MHz`);
  if (throttle.length) gpuTipParts.push(`NVML throttle reasons active: ${throttle.join(", ")}`);
  setMetric("gpu", hw.gpu_util == null ? null : fmt(hw.gpu_util), "%",
            gpuParts.filter(Boolean).join(" · "),
            gpuTipParts.join(" · "));
  spark("sp-gpu", h.gpu_util, 100);
  const hasVramAlloc = !multi && (hw.gpu_mem_alloc != null || (eng.vram_used_mib || 0) > 0);
  let vramSub, vramTip = "";
  if (multi) {
    vramSub = per((g) => (g.mem_used == null ? "–" : `${gb(g.mem_used)} GB`));
  } else if (hasVramAlloc) {
    const parts = [];
    if ((eng.vram_used_mib || 0) > 0) parts.push(`Engine ${gb(eng.vram_used_mib * 1048576)} GB`);
    if (hw.gpu_mem_alloc != null) parts.push(`Alloc ${gb(hw.gpu_mem_alloc)} GB`);
    if (eng.expert_slots) parts.push(`${fmt(eng.expert_slots)} experts`);
    vramSub = parts.join(" · ");
    vramTip = hw.gpu_mem_alloc != null
      ? "Main figure is resident GPU memory (In use). Engine and Alloc show Metal allocated buffers; when Alloc is much higher than In use, macOS may have compressed or paged out GPU buffers under memory pressure."
      : "Main figure is GPU memory in use. Engine shows buffers allocated by the inference engine.";
  } else {
    vramSub = eng.expert_slots ? `${fmt(eng.expert_slots)} experts cached` : (st.gpu_note ? "not available on Windows AMD yet" : "");
  }
  const vramLabel = $("ml-vram"), vramValue = $("mv-vram");
  if (vramLabel) vramLabel.title = vramTip;
  if (vramValue) {
    setMetric("vram", hw.gpu_mem_used == null ? null : gb(hw.gpu_mem_used), hw.gpu_mem_total ? `/ ${gb(hw.gpu_mem_total, 0)} GB` : "GB",
              vramSub, vramTip);
    vramValue.title = vramTip;
  }
  spark("sp-vram", h.gpu_mem_used, hw.gpu_mem_total);
  // #5457: a card the server cannot read (a Mac has no temperature or power without root and no PCIe link; a Windows AMD card)
  // says so, with the server's own reason, whether or not the GPU has a name
  const unread = (v) => v == null && !multi && !!st.gpu_note;
  setMetric("temp", hw.gpu_temp == null ? null : fmt(hw.gpu_temp), "°C",
            multi ? per((g) => (g.temp == null ? "–" : `${fmt(g.temp)}°`)) : unread(hw.gpu_temp) ? "not available" : "",
            unread(hw.gpu_temp) ? st.gpu_note : "");
  spark("sp-temp", h.gpu_temp, 90);
  setMetric("power", hw.gpu_power == null ? null : fmt(hw.gpu_power), "W",
            multi ? per((g) => (g.power == null ? "–" : `${fmt(g.power)} W` +
                                             (g.power_limit ? ` of ${fmt(g.power_limit)} W limit` : "")))
                  : hw.gpu_power_limit ? `of ${fmt(hw.gpu_power_limit)} W limit` : unread(hw.gpu_power) ? "not available" : "",
            unread(hw.gpu_power) ? st.gpu_note : "");
  spark("sp-power", h.gpu_power, hw.gpu_power_limit);
  // each card trains its own link: with several cards the big number is the weakest card's and the line under it
  // names every card, because one card's "Gen5 x8" said nothing about a second card trained down to x4
  // (the per-card words follow the big number's rule: the link the card trained, not the lower one it idles at)
  // a card that runs narrower than it could - capped to x8 in a x16 slot, or trained down by the board - says both,
  // because the narrow number alone reads as a link someone chose
  const link = (g) => { const v = g.pcie_gen_max || g.pcie_gen;
                        return v ? `Gen${v}${g.pcie_width ? ` x${g.pcie_width}` +
                               (g.pcie_width_max > g.pcie_width ? ` of x${g.pcie_width_max}` : "") : ""}` : "–"; };
  // the big number with several cards: the one card whose link carries the least (gpu_pcie_bottleneck); the top-level fields are card 0's
  const slow = multi && hw.gpu_pcie_bottleneck ? hw.gpu_pcie_bottleneck : null;
  const one = slow ? { gen: slow.gen, gen_max: slow.gen_max, width: slow.width, width_max: slow.width_max }
                   : { gen: hw.gpu_pcie_gen, gen_max: hw.gpu_pcie_gen_max, width: hw.gpu_pcie_width, width_max: hw.gpu_pcie_width_max };
  const gen = one.gen_max || one.gen;
  const width = one.width ? `x${one.width}` + (one.width_max > one.width ? ` of x${one.width_max}` : "") : "";
  const rx = hw.gpu_pcie_rx_mb == null ? ""
           : `${fmt(hw.gpu_pcie_rx_mb, hw.gpu_pcie_rx_mb < 10 ? 1 : 0)} MB/s`;
  const tx = hw.gpu_pcie_tx_mb == null ? ""
           : `${fmt(hw.gpu_pcie_tx_mb, hw.gpu_pcie_tx_mb < 10 ? 1 : 0)} MB/s`;
  const pcieFlow = rx && tx ? `RX ${rx} · TX ${tx}` : rx ? `to GPU ${rx}` : tx ? `TX ${tx}` : "";
  setMetric("pcie", gen ? `Gen${gen}` : null, width,
            multi ? `${per(link)}${rx ? ` · ${rx} total` : ""}`
                  : pcieFlow === "" ? (unread(gen || null) ? "not available" : "") : pcieFlow +
                  (hw.gpu_pcie_gen && gen && hw.gpu_pcie_gen < gen ? ` · idle Gen${hw.gpu_pcie_gen}` : ""),
            unread(gen || null) ? st.gpu_note : "");
  spark("sp-pcie", h.gpu_pcie_rx_mb);
  setMetric("cpu", hw.cpu == null ? null : fmt(hw.cpu), "%", st.threads ? `${st.cores ? `${st.cores} cores · ` : ""}${st.threads} threads` : "");
  spark("sp-cpu", h.cpu, 100);
  if (hw.disk_read_mb == null) {
    setMetric("disk", null, "", st.psutil ? "" : "needs psutil (setup installs it)");
  } else {
    const big = hw.disk_read_mb >= 1000;
    setMetric("disk", big ? fmt(hw.disk_read_mb / 1024, 2) : fmt(hw.disk_read_mb, hw.disk_read_mb < 10 ? 1 : 0), big ? "GB/s" : "MB/s",
              hw.disk_write_mb == null ? "" : `write ${fmt(hw.disk_write_mb, 1)} MB/s`);
  }
  spark("sp-disk", h.disk_read_mb);
  // power and temperature averages (#4968); after the cards block above so that block stays self-contained
  sampleHw(hw, !!live.state && live.state !== "idle" && live.state !== "unloaded", `${totals && totals.since}|${eng.model || ""}`);

  // the model card (#4968, from PR #4968 by noahark): which model this is (the name appears nowhere else on this tab) and the averages of
  // the server's own totals since it started. Tooltips are plain title= text, like the rest of this tab.
  $("ml-model").title = "Which model this server runs. Apps ask for it by this exact name.";
  $("mv-model").textContent = eng.model || "–";
  $("mv-model").title = eng.model || "";
  $("ms-model").textContent = [eng.max_context ? `${ctxfmt(eng.max_context)} context` : null,
                               eng.version ? `engine v${eng.version}` : null].filter(Boolean).join(" · ");
  $("ms-model").title = "The context window this model runs with, and the engine's version.";
  const avg = [];
  if (totals && totals.requests) {
    const read = totals.prompt_tokens - totals.reused;
    avg.push(["Decode avg", totals.decode_ms > 0 && totals.output_tokens ? `${fmt(totals.output_tokens / (totals.decode_ms / 1000), 1)} t/s` : "–",
              "Average answer speed since the server started: answer tokens divided by the time spent writing them. Waiting in the queue and reading the prompt are not counted."]);
    avg.push(["Prefill avg", totals.prompt_ms > 0 && read > 0 ? `${fmt(read / (totals.prompt_ms / 1000))} t/s` : "–",
              "Average prompt speed since the server started, counting only the tokens that were really read. What came from the cache is left out."]);
    avg.push(["Per request", `${fmt(totals.prompt_tokens / totals.requests)} in · ${fmt(totals.output_tokens / totals.requests, 1)} out`,
              "The average prompt and answer length of one request."]);
    avg.push(["Prompt reused", totals.prompt_tokens ? `${fmt((100 * totals.reused) / totals.prompt_tokens)}%` : "–",
              "How much of each prompt came from the engine's cache instead of being read again. High means follow-ups are fast."]);
    const t0 = new Date(totals.since * 1000).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"});
    avg.push(["Since", `${t0} · ${fmt(totals.requests)} requests`,
              "When this server began counting, and how many requests it has served. Loading or unloading the model does not reset it."]);
  }
  $("model-facts").innerHTML = avg.length
    ? avg.map(([k, v, tip]) => `<span class="mf-k" title="${esc(tip)}">${esc(k)}</span><span class="mf-v">${esc(v)}</span>`).join("")
    : `<span class="mf-k mf-k--wide">Averages start with the first request.</span>`;

  // context fill (#4636): the running request in its parts, else the last one
  renderContext(live, eng, last, on);
  const cacheBytes = (eng.expert_cache_mib || 0) * 1048576;
  if ($("slots-text")) $("slots-text").textContent = eng.expert_slots ? `${fmt(eng.expert_slots)} · ${gb(cacheBytes)} GB` : "–";
  if ($("slots-bar")) $("slots-bar").style.width = hw.gpu_mem_total ? `${Math.min(100, (100 * cacheBytes) / hw.gpu_mem_total)}%` : "0%";
  if ($("ram-text")) $("ram-text").textContent = hw.ram_total ? `${gb(hw.ram_used)} / ${gb(hw.ram_total, 0)} GB` : "–";
  const ramPct = hw.ram_total ? (100 * hw.ram_used) / hw.ram_total : 0;
  if ($("ram-bar")) $("ram-bar").style.width = `${ramPct}%`;
  if ($("ram-progress")) { if (ramPct > 92) $("ram-progress").dataset.tone = "danger"; else delete $("ram-progress").dataset.tone; }
  if ($("temp-text")) $("temp-text").textContent = hw.gpu_temp == null ? "–" : `${fmt(hw.gpu_temp)} °C`;
  if ($("temp-bar")) $("temp-bar").style.width = hw.gpu_temp == null ? "0%" : `${Math.min(100, hw.gpu_temp)}%`;
  renderSwap(hw);
  renderBottleneck(bottleneck);

  // recent requests
  const body = $("req-body");
  // #5484: the VRAM hit rate column only when a request has one (a Mac and a model wholly in VRAM have no expert cache to hit)
  const anyHit = requests.some((r) => r.hit_rate != null);
  $("req-hit").hidden = !anyHit;
  if (!requests.length) {
    body.innerHTML = `<tr><td colspan="${anyHit ? 9 : 8}" class="muted">No requests yet</td></tr>`;
  } else {
    const badge = {stop: ["", "Done"], length: ["", "Max tokens"], cancel: ["st-badge--queued", "Stopped"],
                   disconnect: ["st-badge--queued", "Closed"], error: ["st-badge--error", "Error"],
                   timeout: ["st-badge--queued", "Timeout"]};
    body.innerHTML = requests.slice(0, reqShowAll ? requests.length : 12).map((r) => {
      const [cls, text] = badge[r.finish] || ["", r.finish || "–"];
      const t = new Date(r.time * 1000).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit", second: "2-digit"});
      const proj = r.projection == null ? "" : ` <span class="st-badge${r.projection ? " st-badge--reading" : ""}" title="experimental speed projection ${r.projection ? "on" : "off"}">${r.projection ? "ESP" : "stock"}</span>`;
      // #588: the VRAM share; the PCIe share (--pcie-frac) beside it when there is one
      const hit = r.hit_rate == null ? "–" : `${(r.hit_rate * 100).toFixed(1)}%` +
        (r.pcie_share ? ` <span class="muted" title="routed experts the GPU read over PCIe (--pcie-frac) or another GPU computed">+${(r.pcie_share * 100).toFixed(1)}% PCIe</span>` : "");
      // Reused tokens are not prefetched again. Match the Monitor's existing Prefill metric.
      const fresh = r.prompt_tokens == null ? null : Math.max(0, r.prompt_tokens - (r.reused || 0));
      const prefillRate = fresh > 0 && r.prompt_ms > 0 ? fresh / (r.prompt_ms / 1000) : null;
      return `<tr><td>${esc(t)}</td><td><span class="st-badge ${cls}">${esc(text)}</span>${proj}</td><td class="num">${fmt(r.prompt_tokens)}</td>
        <td class="num">${fmt(r.reused)}</td><td class="num">${fmt(r.output_tokens)}</td><td class="num">${fmt(prefillRate)}</td><td class="num">${fmt(r.decode_tok_s, 1)}</td>
        ${anyHit ? `<td class="num">${hit}</td>` : ""}<td class="num">${fmt(r.duration_s, 1)} s</td></tr>`;
    }).join("");
  }
  const all = $("req-all");
  kept = kept == null ? requests.length : kept;
  all.hidden = kept <= 12;
  all.textContent = reqShowAll ? "Show fewer" : `Show all (${kept})`;
  $("req-wrap").classList.toggle("all", reqShowAll);
  $("req-totals").textContent = renderTotals(totals);
  const avgEl = $("req-avg");
  if (avgEl) {
    const avg = renderReqAvg(totals);
    avgEl.hidden = !avg;
    avgEl.textContent = avg ? avg.text : "";
    avgEl.title = avg ? avg.title : "";
  }
}

function decodeThrottleReasons(mask) {
  if (typeof mask !== "number" || !Number.isFinite(mask) || mask <= 0) return [];
  const flags = [
    [0x0004, "SW power cap"],
    [0x0008, "HW slowdown"],
    [0x0010, "sync boost"],
    [0x0020, "SW thermal"],
    [0x0040, "HW thermal"],
    [0x0080, "HW power brake"],
  ];
  return flags.filter(([bit]) => (mask & bit) !== 0).map(([, name]) => name);
}

let bottleneckDetailsOpen = false;
function renderBottleneck(b) {
  const banner = $("bottleneck-banner"), text = $("bottleneck-text");
  const more = $("bottleneck-more"), details = $("bottleneck-details");
  if (!banner || !text) return;
  const hide = !b || (b.code === "idle" && b.severity === "ok") || !b.summary;
  banner.hidden = hide;
  if (hide) {
    banner.dataset.severity = "ok";
    text.textContent = "";
    if (more) more.hidden = true;
    if (details) { details.hidden = true; details.innerHTML = ""; }
    return;
  }
  banner.dataset.severity = b.severity === "critical" || b.severity === "warn" ? b.severity : "ok";
  text.textContent = b.summary;
  const d = b.details && typeof b.details === "object" ? b.details : null;
  if (more && details) {
    const entries = d ? [
      ["RAM", d.ram_pct != null ? `${fmt(d.ram_pct, 1)}%` : null],
      ["Swap", d.swap_gib != null ? `${fmt(d.swap_gib, 2)} GB` : null],
      ["Pressure", d.memory_pressure || null],
      ["Disk read", d.disk_read_mb != null ? `${fmt(d.disk_read_mb, 1)} MB/s` : null],
      ["GPU load", d.gpu_util != null ? `${fmt(d.gpu_util, 1)}%` : null],
      ["Decode", d.tok_s != null ? `${fmt(d.tok_s, 1)} t/s` : null],
      ["Prefill", d.prefill_tok_s != null ? `${fmt(d.prefill_tok_s, 1)} t/s` : null],
      ["Queued", d.queued != null ? fmt(d.queued) : null],
    ].filter((r) => r[1] != null) : [];
    const open = typeof bottleneckDetailsOpen !== "undefined" && bottleneckDetailsOpen;
    const safe = (s) => (typeof esc === "function" ? esc(s) : String(s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c])));
    more.hidden = !entries.length;
    if (typeof more.setAttribute === "function") more.setAttribute("aria-expanded", String(open));
    details.hidden = !open || !entries.length;
    details.innerHTML = entries.map(([k, v]) => `<div><dt>${safe(k)}</dt><dd>${safe(v)}</dd></div>`).join("");
  }
}

function renderStackedBar(title, rightLabel, total, parts) {
  if (!(total > 0)) return "";
  const valid = parts.filter((p) => p.val > 0);
  if (!valid.length) return "";
  const safe = (s) => (typeof esc === "function" ? esc(s) : String(s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c])));
  const segs = valid.map((p) => {
    const pct = Math.min(100, (100 * p.val) / total);
    return `<span class="mem-seg mem-seg--${safe(p.cls)}" style="width:${pct.toFixed(2)}%" title="${safe(p.label)}: ${safe(p.text)} (${fmt(pct, 1)}%)"></span>`;
  }).join("");
  const leg = valid.map((p) => {
    const pct = (100 * p.val) / total;
    return `<span class="mem-legend__item"><span class="mem-dot mem-dot--${safe(p.cls)}"></span>` +
      `<span>${safe(p.label)} ${safe(p.text)} (${fmt(pct, 0)}%)</span></span>`;
  }).join("");
  return `<div class="mem-bar-box"><div class="mem-bar-head"><span>${safe(title)}</span>` +
    `<span class="muted">${safe(rightLabel)}</span></div>` +
    `<div class="mem-stack">${segs}</div><div class="mem-legend">${leg}</div></div>`;
}

let lastItl = null, profileOpen = false;

function fmtBytes(b) {
  if (b == null || !Number.isFinite(b)) return "–";
  if (b >= 1073741824) return `${fmt(b / 1073741824, b >= 10737418240 ? 1 : 2)} GB`;
  if (b >= 1048576) return `${fmt(b / 1048576, b >= 10485760 ? 0 : 1)} MB`;
  if (b >= 1024) return `${fmt(b / 1024, 0)} KB`;
  return `${fmt(b, 0)} B`;
}

let memViewMode = (() => { try { return localStorage.getItem("strata.memView") || "ring"; } catch (e) { return "ring"; } })();
if (typeof document !== "undefined" && document.getElementById) {
  const sel = document.getElementById("mem-view-mode");
  if (sel) {
    sel.value = memViewMode;
    sel.addEventListener("change", () => {
      memViewMode = sel.value || "ring";
      try { localStorage.setItem("strata.memView", memViewMode); } catch (e) {}
      if (typeof lastMetrics !== "undefined" && lastMetrics && typeof renderMemoryBreakdown === "function") {
        renderMemoryBreakdown(lastMetrics.memory_breakdown, lastMetrics.engine);
      }
    });
  }
}

function renderGaugeTier(bigText, subText, total, parts, note, thresholds) {
  const safe = (s) => (typeof esc === "function" ? esc(s) : String(s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c])));
  const valid = total > 0 ? parts.filter((p) => p.val > 0) : [];
  const thList = Array.isArray(thresholds) ? thresholds.filter((t) => t && t.label) : [];
  const limitRows = thList.map((t) =>
    `<div class="tier-limit tier-limit--${safe(t.tone || "ok")}" data-tip="${safe(t.tip || t.label)}">` +
    `<span class="tier-limit__dot"></span><span><strong>${safe(t.label)}</strong>${t.detail ? ` · ${safe(t.detail)}` : ""}</span></div>`
  ).join("");
  const rows = valid.map((p) => {
    const key = p.cls;
    const pct = (100 * p.val) / total;
    const tipAttr = p.tip ? ` data-tip="${safe(p.tip)}"` : "";
    const clsAttr = p.sep ? ` class="tier-list__sep"` : "";
    return `<li${clsAttr} data-hl="${safe(key)}"${tipAttr}><span class="mem-dot mem-dot--${safe(p.cls)}"></span><span class="tier-list__name">${safe(p.label)}</span>` +
      `<span class="tier-list__val">${safe(p.text)}</span><span class="tier-list__pct">${pct < 1 && pct > 0 ? "<1" : fmt(pct, 0)}%</span></li>`;
  }).join("");
  const mode = typeof memViewMode === "string" ? memViewMode : "ring";
  let visual = "";
  if (mode === "bar") {
    const segs = valid.map((p) => {
      const pct = Math.min(100, (100 * p.val) / total);
      return `<span class="mem-seg mem-seg--${safe(p.cls)}" data-hl="${safe(p.cls)}" style="width:${pct.toFixed(2)}%" data-tip="${safe(p.label)}: ${safe(p.text)} (${fmt(pct, 1)}%)${p.tip ? " — " + safe(p.tip) : ""}"></span>`;
    }).join("");
    const ticks = thList.filter((t) => typeof t.posPct === "number" && t.posPct >= 0 && t.posPct <= 100).map((t) =>
      `<span class="mem-thresh mem-thresh--${safe(t.tone || "ok")}" style="left:${t.posPct.toFixed(2)}%" data-tip="${safe(t.tip || t.label)}"></span>`
    ).join("");
    visual = `<div class="mem-bar-head"><strong>${safe(bigText)}</strong><span>${safe(subText)}</span></div>` +
      `<div class="mem-stack-wrap"><div class="mem-stack">${segs}</div>${ticks}</div>`;
  } else if (mode === "grid") {
    const N = 250;
    const raw = valid.map((p) => (p.val / total) * N);
    const counts = raw.map((x) => Math.floor(x));
    let rem = N - counts.reduce((a, b) => a + b, 0);
    const order = raw.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0]);
    for (let k = 0; k < order.length && rem > 0; k++, rem--) counts[order[k][1]]++;
    const cells = [];
    valid.forEach((p, i) => {
      const pct = (100 * p.val) / total;
      const tip = `${safe(p.label)}: ${safe(p.text)} (${fmt(pct, 1)}%)${p.tip ? " — " + safe(p.tip) : ""}`;
      for (let c = 0; c < counts[i]; c++) {
        cells.push(`<span class="mem-waffle__cell mem-seg--${safe(p.cls)}" data-hl="${safe(p.cls)}" data-tip="${tip}"></span>`);
      }
    });
    visual = `<div class="mem-bar-head"><strong>${safe(bigText)}</strong><span>${safe(subText)}</span></div>` +
      `<div class="mem-waffle" role="img" aria-label="${safe(bigText)} ${safe(subText)}">${cells.join("")}</div>`;
  } else {
    const C = 314.159, ARC = 235.619;
    let off = 0;
    const arcs = valid.map((p) => {
      const frac = Math.min(1, p.val / total);
      const len = frac * ARC;
      const pct = frac * 100;
      const dashOff = (-off).toFixed(2);
      off += len;
      return `<circle class="gauge-seg gauge-seg--${safe(p.cls)}" data-hl="${safe(p.cls)}" cx="60" cy="60" r="50" ` +
        `stroke-dasharray="${len.toFixed(2)} ${C.toFixed(2)}" stroke-dashoffset="${dashOff}" transform="rotate(135 60 60)" ` +
        `data-tip="${safe(p.label)}: ${safe(p.text)} (${fmt(pct, 1)}%)${p.tip ? " — " + safe(p.tip) : ""}"/>`;
    }).join("");
    const ticks = thList.filter((t) => typeof t.posPct === "number" && t.posPct >= 0 && t.posPct <= 100).map((t) => {
      const ang = ((135 + 2.7 * t.posPct) * Math.PI) / 180;
      const x1 = (60 + 43 * Math.cos(ang)).toFixed(1), y1 = (60 + 43 * Math.sin(ang)).toFixed(1);
      const x2 = (60 + 57 * Math.cos(ang)).toFixed(1), y2 = (60 + 57 * Math.sin(ang)).toFixed(1);
      const col = t.tone === "danger" ? "var(--st-danger)" : t.tone === "warn" ? "var(--st-warn)" : "var(--st-accent)";
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${col}" stroke-width="2.2" stroke-linecap="round" data-tip="${safe(t.tip || t.label)}"/>`;
    }).join("");
    visual = `<div class="ctx-gauge"><svg class="st-gauge" viewBox="0 0 120 120" aria-hidden="true">` +
      `<circle class="st-gauge__track" cx="60" cy="60" r="50" fill="none" stroke-width="10" stroke-linecap="round" ` +
      `stroke-dasharray="${ARC.toFixed(2)} ${C.toFixed(2)}" transform="rotate(135 60 60)"/>${arcs}${ticks}</svg>` +
      `<div class="ctx-gauge__label"><span class="ctx-gauge__pct">${safe(bigText)}</span><span class="muted">${safe(subText)}</span></div></div>`;
  }
  return visual + `<ul class="tier-list">${rows}</ul>` +
    (limitRows ? `<div class="tier-limits">${limitRows}</div>` : "") +
    (note ? `<div class="tier-list__note">${safe(note)}</div>` : "");
}

function renderDiskTier(total, parts, note) {
  const safe = (s) => (typeof esc === "function" ? esc(s) : String(s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c])));
  const valid = total > 0 ? parts.filter((p) => p.val > 0) : [];
  const segs = valid.map((p) => {
    const pct = Math.min(100, (100 * p.val) / total);
    return `<span class="mem-seg mem-seg--${safe(p.cls)}" data-hl="${safe(p.cls)}" style="width:${pct.toFixed(2)}%" data-tip="${safe(p.label)}: ${safe(p.text)} (${fmt(pct, 1)}%)${p.tip ? " — " + safe(p.tip) : ""}"></span>`;
  }).join("");
  const rows = valid.map((p) => {
    const pct = (100 * p.val) / total;
    const tipAttr = p.tip ? ` data-tip="${safe(p.tip)}"` : "";
    const clsAttr = p.sep ? ` class="tier-list__sep"` : "";
    return `<li${clsAttr} data-hl="${safe(p.cls)}"${tipAttr}><span class="mem-dot mem-dot--${safe(p.cls)}"></span><span class="tier-list__name">${safe(p.label)}</span>` +
      `<span class="tier-list__val">${safe(p.text)}</span><span class="tier-list__pct">${pct < 1 && pct > 0 ? "<1" : fmt(pct, 0)}%</span></li>`;
  }).join("");
  const bigStr = typeof fmtBytes === "function" ? fmtBytes(total) : `${gb(total)} GB`;
  return `<div class="disk-grid"><div class="mem-bar-head"><strong>${safe(bigStr)}</strong><span>static model files</span></div>` +
    `<div class="mem-stack-wrap"><div class="mem-stack">${segs}</div></div>` +
    `<ul class="tier-list">${rows}</ul>${note ? `<div class="tier-list__note">${safe(note)}</div>` : ""}</div>`;
}

let activeHlKey = null;
function applyActiveHighlight() {
  if (typeof document === "undefined" || !document.querySelectorAll) return;
  const scopes = document.querySelectorAll(".hl-scope");
  if (!activeHlKey) {
    scopes.forEach((s) => {
      s.classList.remove("is-hl-active");
      s.querySelectorAll(".is-hl").forEach((n) => n.classList.remove("is-hl"));
    });
    return;
  }
  // Highlight matching semantic component keys across ALL scopes (e.g., Experts/KV/Stage/Vision across VRAM + RAM + Dynamic).
  scopes.forEach((s) => {
    const matches = s.querySelectorAll(`[data-hl="${activeHlKey}"]`);
    if (matches.length > 0) {
      s.classList.add("is-hl-active");
      s.querySelectorAll("[data-hl]").forEach((n) => n.classList.toggle("is-hl", n.getAttribute("data-hl") === activeHlKey));
    } else {
      s.classList.remove("is-hl-active");
      s.querySelectorAll(".is-hl").forEach((n) => n.classList.remove("is-hl"));
    }
  });
}

(function bindHighlightScopes() {
  if (typeof document === "undefined" || !document.addEventListener) return;
  const activate = (el) => {
    const target = el && el.closest ? el.closest(".hl-scope [data-hl]") : null;
    if (!target) {
      if (el && el.closest && el.closest(".mem-waffle")) return;
      if (activeHlKey) { activeHlKey = null; applyActiveHighlight(); }
      return;
    }
    const key = target.getAttribute("data-hl");
    if (!key || key === activeHlKey) return;
    activeHlKey = key;
    applyActiveHighlight();
  };
  document.addEventListener("pointerover", (e) => activate(e.target));
  document.addEventListener("focusin", (e) => activate(e.target));
  document.addEventListener("pointerleave", (e) => {
    if (!activeHlKey) return;
    const to = e.relatedTarget;
    if (to && to.closest && (to.closest(".hl-scope [data-hl]") || to.closest(".mem-waffle"))) return;
    activeHlKey = null;
    applyActiveHighlight();
  }, true);
  document.addEventListener("focusout", () => {
    activeHlKey = null;
    applyActiveHighlight();
  });
})();

function renderTierCol(label, bigHtml, total, parts, note, thresholds) {
  const safe = (s) => (typeof esc === "function" ? esc(s) : String(s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c])));
  const valid = total > 0 ? parts.filter((p) => p.val > 0) : [];
  const segs = valid.map((p) => {
    const pct = Math.min(100, (100 * p.val) / total);
    return `<span class="mem-seg mem-seg--${safe(p.cls)}" style="width:${pct.toFixed(2)}%" data-tip="${safe(p.label)}: ${safe(p.text)} (${fmt(pct, 1)}%)${p.tip ? " — " + safe(p.tip) : ""}"></span>`;
  }).join("");
  const thList = Array.isArray(thresholds) ? thresholds.filter((t) => t && t.label) : [];
  const ticks = thList.filter((t) => typeof t.posPct === "number" && t.posPct >= 0 && t.posPct <= 100).map((t) =>
    `<span class="mem-thresh mem-thresh--${safe(t.tone || "ok")}" style="left:${t.posPct.toFixed(2)}%" data-tip="${safe(t.tip || t.label)}"></span>`
  ).join("");
  const limitRows = thList.map((t) =>
    `<div class="tier-limit tier-limit--${safe(t.tone || "ok")}" data-tip="${safe(t.tip || t.label)}">` +
    `<span class="tier-limit__dot"></span><span><strong>${safe(t.label)}</strong>${t.detail ? ` · ${safe(t.detail)}` : ""}</span></div>`
  ).join("");
  const rows = valid.map((p) => {
    const pct = (100 * p.val) / total;
    const tipAttr = p.tip ? ` data-tip="${safe(p.tip)}"` : "";
    const clsAttr = p.sep ? ` class="tier-list__sep"` : "";
    return `<li${clsAttr}${tipAttr}><span class="mem-dot mem-dot--${safe(p.cls)}"></span><span class="tier-list__name">${safe(p.label)}</span>` +
      `<span class="tier-list__val">${safe(p.text)}</span><span class="tier-list__pct">${pct < 1 && pct > 0 ? "<1" : fmt(pct, 0)}%</span></li>`;
  }).join("");
  return `<div class="tier-col"><div class="tier-col__head"><span class="tier-col__label">${safe(label)}</span></div>` +
    `<div class="tier-col__big">${bigHtml}</div>` +
    `<div class="mem-stack-wrap"><div class="mem-stack">${segs}</div>${ticks}</div>` +
    `<ul class="tier-list">${rows}</ul>` +
    (limitRows ? `<div class="tier-limits">${limitRows}</div>` : "") +
    (note ? `<div class="tier-list__note">${safe(note)}</div>` : "") + `</div>`;
}

function renderProfile(p) {
  const card = $("profile-card");
  const flagsCard = $("flags-card");
  if (card) card.hidden = !p;
  if (flagsCard) flagsCard.hidden = !p;
  if (!p) return;
  const safe = (s) => (typeof esc === "function" ? esc(s) : String(s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c])));
  const meta = $("profile-meta");
  if (meta) meta.textContent = p.display_name || "";
  const fp = $("facts-profile");
  if (fp) {
    const profRows = [
      ["PLE mode", p.ple_mode || null],
      ["KV block cache", p.kv_block_cache || null],
      ["VRAM reserve", p.vram_reserve_mib != null ? `${fmt(p.vram_reserve_mib)} MiB` : null],
      ["Parallel batch", p.batch != null ? fmt(p.batch) : null],
      ["MTP mode", p.batch_mtp || (p.draft_head_q4 ? "q4 head" : null)],
      ["CPU threads", p.threads != null ? fmt(p.threads) : null],
      ["Shared prefix budget", p.shared_prefix_mib != null ? `${fmt(p.shared_prefix_mib)} MiB` : null],
      ["Conv cache RAM / Disk", `${p.conv_cache_mib != null ? `${fmt(p.conv_cache_mib)} MiB` : "off"} / ${p.conv_cache_disk_mib != null ? `${fmt(p.conv_cache_disk_mib)} MiB` : "off"}`],
      ["Conv min-free floor", p.conv_cache_min_free_mib != null ? `${fmt(p.conv_cache_min_free_mib)} MiB` : null],
      ["Conv cache dir", p.conv_cache_dir || null, Boolean(p.conv_cache_dir)],
    ];
    const sig = JSON.stringify(profRows);
    if (fp.dataset.sig !== sig) {
      fp.dataset.sig = sig;
      facts(fp, profRows);
    }
  }
  const wrap = $("profile-table-wrap");
  if (!wrap) return;
  const flags = Array.isArray(p.env_flags) ? p.env_flags : [];
  if ($("flags-sum")) $("flags-sum").textContent = `${fmt(flags.length)} set`;
  const fSig = JSON.stringify(flags);
  if (wrap.dataset.sig !== fSig) {
    wrap.dataset.sig = fSig;
    wrap.innerHTML = flags.length
      ? `<table class="st-table"><thead><tr><th>Env flag</th><th class="num">Value</th></tr></thead><tbody>` +
        flags.map((f) => `<tr><td><code>${safe(f.name)}</code></td><td class="num small">${safe(f.value)}</td></tr>`).join("") +
        `</tbody></table>`
      : `<p class="muted small">No custom STRATA_* environment flags set.</p>`;
  }
}

function renderItl(itl) {
  lastItl = itl || null;
  const meta = $("itl-meta");
  if (!itl || !itl.count) {
    if (meta) meta.textContent = "Inter-token latency: waiting for streaming tokens…";
    if ($("sp-itl")) spark("sp-itl", []);
    return;
  }
  if ($("sp-itl")) spark("sp-itl", itl.recent_ms || []);
  if (meta) meta.textContent = `Inter-token latency · last ${fmt(itl.count)} tokens · min ${fmt(itl.min_ms, 1)} ms · max ${fmt(itl.max_ms, 1)} ms (draft bursts <1 ms with MTP)`;
  renderWhiskerChart();
}

function renderWhiskerChart() {
  const kpiEl = $("ops-kpis"), el = $("ops-whisker");
  const safe = (s) => (typeof esc === "function" ? esc(s) : String(s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c])));
  const ttft = parsePromHistogram(lastPromText, "vllm:time_to_first_token_seconds");
  const e2e = parsePromHistogram(lastPromText, "vllm:e2e_request_latency_seconds");
  const itlProm = parsePromHistogram(lastPromText, "vllm:inter_token_latency_seconds");
  const fmtSec = (s) => (s >= 1 ? {val: s, unit: "s", d: s >= 10 ? 1 : 2} : {val: s * 1000, unit: "ms", d: 0});
  const items = [];
  if (ttft) {
    const f = fmtSec(ttft.p95);
    const useS = ttft.p95 >= 1;
    items.push({
      label: "TTFT",
      tip: "Time to first token: includes queue wait, prompt prefill, and first decode step.",
      p50: useS ? ttft.p50 : ttft.p50 * 1000,
      p95: useS ? ttft.p95 : ttft.p95 * 1000,
      p99: null,
      max: useS ? ttft.p95 : ttft.p95 * 1000,
      unit: useS ? "s" : "ms",
      d: useS ? (ttft.p50 >= 10 ? 1 : 2) : 0,
      sub: `p95 ${fmt(f.val, f.d)} ${f.unit}`,
    });
  }
  if (lastItl && lastItl.count > 0) {
    items.push({
      label: "ITL (true)",
      tip: "Gap between consecutive streamed tokens. With MTP speculative decoding, accepted draft tokens arrive in bursts <1 ms apart while p95/p99 reflect verify-step gaps.",
      p50: lastItl.p50_ms,
      p95: lastItl.p95_ms,
      p99: lastItl.p99_ms,
      max: lastItl.max_ms || lastItl.p99_ms,
      unit: "ms",
      d: 1,
      sub: `p95 ${fmt(lastItl.p95_ms, 1)} · p99 ${fmt(lastItl.p99_ms, 1)} ms`,
    });
  } else if (itlProm) {
    items.push({
      label: "ITL (avg)",
      tip: "Per-request mean inter-token gap from Prometheus histogram buckets.",
      p50: itlProm.p50 * 1000,
      p95: itlProm.p95 * 1000,
      p99: null,
      max: itlProm.p95 * 1000,
      unit: "ms",
      d: 1,
      sub: `p95 ${fmt(itlProm.p95 * 1000, 1)} ms`,
    });
  }
  if (e2e) {
    items.push({
      label: "E2E",
      tip: "Total request wall-clock time from arrival to final token.",
      p50: e2e.p50,
      p95: e2e.p95,
      p99: null,
      max: e2e.p95,
      unit: "s",
      d: e2e.p95 >= 10 ? 1 : 2,
      sub: `p95 ${fmt(e2e.p95, e2e.p95 >= 10 ? 1 : 2)} s`,
    });
  }
  if (kpiEl) {
    kpiEl.innerHTML = ["TTFT", "ITL", "E2E"].map((name) => {
      const it = items.find((x) => x.label.startsWith(name));
      return `<div class="ops-kpi"${it && it.tip ? ` data-tip="${safe(it.tip)}"` : ""}><span class="ops-kpi__lbl">${safe(name)} p50</span>` +
        `<span class="ops-kpi__val">${it ? `${fmt(it.p50, it.d)}<small>${safe(it.unit)}</small>` : "–"}</span>` +
        `<span class="ops-kpi__sub">${it ? safe(it.sub) : "no data yet"}</span></div>`;
    }).join("");
  }
  if (!el) return;
  if (!items.length) { el.innerHTML = ""; return; }
  el.innerHTML = `<div class="whisker-list">` + items.map((it) => {
    const scale = Math.max(it.max || it.p99 || it.p95 || it.p50 || 1, 0.001) * 1.08;
    const pct = (v) => Math.max(0, Math.min(100, (v / scale) * 100));
    const p50 = pct(it.p50), p95 = pct(it.p95), w = Math.max(1.5, p95 - p50);
    const p99 = it.p99 != null ? pct(it.p99) : null;
    return `<div class="whisker-row"><span class="whisker-label"${it.tip ? ` data-tip="${safe(it.tip)}"` : ""}>${safe(it.label)}</span>` +
      `<div class="whisker-track" data-tip="${safe(it.label)}: p50 ${fmt(it.p50, it.d)} ${safe(it.unit)} · p95 ${fmt(it.p95, it.d)} ${safe(it.unit)}${it.p99 != null ? ` · p99 ${fmt(it.p99, it.d)} ${safe(it.unit)}` : ""}">` +
      `<div class="whisker-rail"></div>` +
      `<div class="whisker-bar" style="left:${p50.toFixed(2)}%;width:${w.toFixed(2)}%"></div>` +
      (p99 != null ? `<div class="whisker-tick" style="left:${p99.toFixed(2)}%"></div>` : "") +
      `<div class="whisker-dot" style="left:${p50.toFixed(2)}%"></div></div>` +
      `<span class="whisker-meta">${fmt(it.p50, it.d)} – ${fmt(it.p95, it.d)} ${safe(it.unit)}</span></div>`;
  }).join("") + `</div>`;
}

function renderMemoryBreakdown(mb, engineInfo) {
  const card = $("mem-card");
  if (!card) return;
  card.hidden = !mb;
  if (!mb) return;
  const v = mb.vram || {}, r = mb.ram || {}, d = mb.disk || {}, ex = mb.experts || {};
  const exactBadge = $("mem-exact-badge");
  if (exactBadge) exactBadge.hidden = !v.exact_engine_breakdown;
  const fmtB = typeof fmtBytes === "function" ? fmtBytes : (b) => `${gb(b)} GB`;
  const sum = $("mem-sum");
  if (sum) {
    const convU = Math.max(0, d.conv_cache_used_bytes || 0);
    const totalAll = (d.total_bytes || 0) + convU;
    sum.textContent = totalAll > 0
      ? (convU > 0 ? `${gb(totalAll)} GB on disk (${gb(d.total_bytes || 0)} GB files + ${fmtB(convU)} cache)` : `${gb(d.total_bytes || 0)} GB files on disk`)
      : "";
  }

  const vramCard = $("vram-card"), vramEl = $("mem-vram-gauge");
  const ramCard = $("ram-card"), ramEl = $("mem-ram-gauge");
  const diskCard = $("disk-card"), diskEl = $("mem-disk"), diskSum = $("disk-sum");
  const tiersEl = $("mem-tiers");
  const legacyCols = [];

  // 1. GPU VRAM — ring gauge with hover-linked legend rows
  if (v.gpu_total_bytes > 0 && (vramEl || tiersEl)) {
    const expB = Math.max(0, v.expert_cache_bytes || 0);
    const vParts = [];
    let vNote = "";
    if (v.exact_engine_breakdown) {
      const kvB = Math.max(0, v.kv_mapped_bytes || 0);
      const vpB = Math.max(0, v.vpool_bytes || 0);
      const stB = Math.max(0, v.stage_bytes || 0);
      const prB = Math.max(0, v.prompt_buf_bytes || 0);
      const wkB = Math.max(0, v.work_buf_bytes || 0);
      const crB = Math.max(0, v.carry_bytes || 0);
      const agB = Math.max(0, v.cuda_agg_bytes || 0);
      const dmB = Math.max(0, v.dmtp_bytes || 0);
      const scB = Math.max(0, v.screen_bytes || 0);
      const dwB = Math.max(0, v.dense_weights_bytes || 0);
      const mtpB = Math.max(0, v.mtp_dense_bytes || 0);
      const subB = Math.max(0, v.subsys_vram_bytes || 0);
      const hasSplit = v.other_apps_vram_bytes != null && v.cuda_overhead_bytes != null;
      const cudaB = hasSplit ? Math.max(0, v.cuda_overhead_bytes || 0) : 0;
      const appsB = hasSplit ? Math.max(0, v.other_apps_vram_bytes || 0) : 0;
      const resB = hasSplit ? 0 : Math.max(0, v.residual_vram_bytes || 0);
      const usedSum = expB + kvB + vpB + stB + prB + wkB + crB + agB + dmB + scB + dwB + mtpB + subB + cudaB + appsB + resB;
      const freeB = Math.max(0, v.gpu_total_bytes - usedSum);
      const vNotes = [];
      if (v.vision_device === "gpu" && v.vision_mmproj_disk_bytes > 0) {
        vNotes.push(v.vision_alive
          ? `Vision (mmproj): active on GPU (${fmtB(v.vision_mmproj_disk_bytes)} file${v.vision_elastic_mib ? `, ${fmt(v.vision_elastic_mib)} MiB reserve` : ""}).`
          : `Vision (mmproj): ${fmtB(v.vision_mmproj_disk_bytes)} standby → GPU VRAM${v.vision_elastic_mib ? ` (${fmt(v.vision_elastic_mib)} MiB elastic reserve on image)` : ""}.`);
      }
      vNote = vNotes.join(" ");
      if (hasSplit) {
        vParts.push(
          {label: "Other apps", val: appsB, text: fmtB(appsB), cls: "apps", tip: "Dedicated VRAM held by other GPU processes (Windows Desktop/DWM, browsers, editors, etc.)."},
          {label: "CUDA / graphs / cuBLAS", val: cudaB, text: fmtB(cudaB), cls: "other-vram", tip: "PolyStrata's own CUDA context, cuBLAS workspaces, and captured CUDA graphs (per-PID VRAM minus tracked engine allocations)."},
        );
      } else {
        vParts.push(
          {label: v.dev_alloc_bytes != null ? "CUDA / graphs / other" : "Weights & other", val: resB, text: fmtB(resB), cls: "other-vram", tip: v.dev_alloc_bytes != null ? "CUDA context, cuBLAS workspaces, CUDA graphs, and any non-engine GPU apps (desktop/browser)." : "Dense layers, embeddings, CUDA context, graphs, and non-engine GPU usage."},
        );
      }
      vParts.push(
        {label: mtpB > 0 ? "Dense weights" : "Dense & MTP weights", val: dwB, text: fmtB(dwB), cls: "dense", tip: "Engine-allocated dense layers, embeddings, lm_head, norms, and runtime tensors (excluding MTP layers)."},
        {label: "MTP draft weights", val: mtpB, text: fmtB(mtpB), cls: "mtp", tip: "Multi-Token Prediction (MTP) dense layer + Q4_0/curated draft head weights in VRAM. (Its routed MoE experts live in the Expert cache / Pinned expert mirror.)"},
        {label: "DMTP draft", val: dmB, text: fmtB(dmB), cls: "draft", tip: "Pre-allocated VRAM for speculative DMTP draft layers."},
        {label: "Draft screen", val: scB, text: fmtB(scB), cls: "draft", tip: "Pre-allocated VRAM for draft-head screening."},
        {label: "Subsystem VRAM", val: subB, text: fmtB(subB), cls: "vpool", tip: "Extra subsystem allocations tracked by the engine (e.g., dedicated backend pools)."},
        {label: "VPool (dynamic)", val: vpB, text: fmtB(vpB), cls: "vpool", tip: "Virtual memory pool slack held for fast KV growth and expert resizing."},
        {label: "Stage ring buffer", val: stB, text: fmtB(stB), cls: "stage", tip: "Staging buffer for streaming CPU experts onto the GPU during decode/prefill."},
        {label: "Prompt scratch", val: prB, text: fmtB(prB), cls: "prompt", tip: "Temporary VRAM activations buffer used during prompt prefill."},
        {label: "Work buffer", val: wkB, text: fmtB(wkB), cls: "buffers", tip: "General compute workspace for attention and MLP kernels."},
        {label: "Carry buffer", val: crB, text: fmtB(crB), cls: "buffers", tip: "Carry-over row buffer lent from the expert cache during multi-pass reads."},
        {label: "CUDA agg buffer", val: agB, text: fmtB(agB), cls: "buffers", tip: "Temporary aggregation/deferred-save VMM buffer."},
        {label: `KV cache${v.kv_quant ? ` (${v.kv_quant})` : ""}`, val: kvB, text: fmtB(kvB), cls: "kv", tip: "Mapped attention key/value cache VRAM across active slots (grows as context fills)."},
        {label: "Expert cache", val: expB, text: fmtB(expB), cls: "experts", tip: "MoE routed experts currently resident in VRAM for fast GPU execution."},
        {label: "Free", val: freeB, text: fmtB(freeB), cls: "free", tip: "Unallocated VRAM headroom.", sep: true},
      );
    } else {
      const otherB = Math.max(0, v.other_vram_bytes != null ? v.other_vram_bytes : Math.max(0, (v.gpu_used_bytes || 0) - expB));
      const freeB = Math.max(0, v.gpu_total_bytes - expB - otherB);
      vParts.push(
        {label: "Expert cache", val: expB, text: fmtB(expB), cls: "experts", tip: "MoE routed experts currently resident in VRAM."},
        {label: `Model / KV${v.kv_quant ? ` (${v.kv_quant})` : ""}`, val: otherB, text: fmtB(otherB), cls: "other-vram", tip: "Dense weights, KV cache, scratch buffers, and non-engine GPU usage (restart with rebuilt strata-poly.exe for exact split)."},
        {label: "Free", val: freeB, text: fmtB(freeB), cls: "free", tip: "Unallocated VRAM headroom.", sep: true},
      );
      vNote = "Aggregate view — restart with rebuilt strata-poly.exe for exact KV / buffer split.";
    }
    const prof = mb.profile || {};
    const vThresh = [];
    if (prof.vram_reserve_mib > 0) {
      const resB = prof.vram_reserve_mib * 1048576;
      const vFree = Math.max(0, v.gpu_total_bytes - (v.gpu_used_bytes || 0));
      const headB = vFree - resB;
      const tone = headB < 0 ? "danger" : headB < 256 * 1048576 ? "warn" : "ok";
      const detail = headB >= 0 ? `+${fmtB(headB)} headroom` : `${fmtB(-headB)} below reserve`;
      vThresh.push({
        posPct: Math.max(0, Math.min(100, 100 - (100 * resB) / v.gpu_total_bytes)),
        label: `Reserve ${fmtB(resB)}`,
        detail,
        tone,
        tip: `--vram-reserve-mib ${fmt(prof.vram_reserve_mib)}: VRAM kept free so WDDM/desktop doesn't spill GPU memory to RAM. Current free: ${fmtB(vFree)}.`,
      });
    }
    if (vramEl) {
      if (vramCard) vramCard.hidden = false;
      const pctUsed = v.gpu_total_bytes > 0 ? Math.round((100 * (v.gpu_used_bytes || 0)) / v.gpu_total_bytes) : 0;
      vramEl.innerHTML = renderGaugeTier(`${pctUsed}%`, `${gb(v.gpu_used_bytes || 0)} / ${gb(v.gpu_total_bytes, 0)} GB`, v.gpu_total_bytes, vParts, vNote, vThresh);
    }
    if (tiersEl) legacyCols.push(renderTierCol("GPU VRAM", `${gb(v.gpu_used_bytes || 0)}<small>/ ${gb(v.gpu_total_bytes, 0)} GB</small>`, v.gpu_total_bytes, vParts, vNote, vThresh));
  } else if (vramCard) {
    vramCard.hidden = true;
  }

  // 2. System RAM — ring gauge with hover-linked legend rows
  if (r.system_total_bytes > 0 && (ramEl || tiersEl)) {
    const engB = Math.max(0, r.engine_rss_bytes || 0);
    const visB = Math.max(0, r.vision_rss_bytes || 0);
    const ccB = Math.max(0, r.conversation_cache_bytes || 0);
    const sysB = Math.max(0, (r.system_used_bytes || 0) - engB - visB - ccB);
    const freeB = Math.max(0, r.system_total_bytes - (engB + visB + ccB + sysB));
    const rNotes = [];
    if (r.ple_mode === "mmap" && r.ram_ple_mapped_bytes > 0) {
      rNotes.push(`PLE file (mmap): ${fmtB(r.ram_ple_mapped_bytes)} virtual file — touched pages sit in Engine RSS, untouched pages in OS standby.`);
    } else if (r.ple_mode === "direct") {
      rNotes.push("PLE table: direct NVMe reads (--ple-direct, minimal RAM).");
    }
    if (r.vision_alive) {
      rNotes.push(`Vision encoder active on ${(r.vision_device || "cpu").toUpperCase()}.`);
    } else if (r.vision_device === "cpu" && r.vision_mmproj_disk_bytes > 0) {
      rNotes.push(`Vision (mmproj): ${fmtB(r.vision_mmproj_disk_bytes)} standby → RAM (CPU, loads on first image).`);
    } else if (r.vision_device !== "gpu") {
      rNotes.push("Vision encoder idle (0 MB until an image arrives).");
    }
    const rNote = rNotes.join(" ");
    const rParts = [];
    rParts.push(
      {label: "OS & other apps", val: sysB, text: fmtB(sysB), cls: "sys", tip: "Windows/OS, browsers, and other running processes (active resident RAM; untouched mmapped PLE pages stay in OS Standby)."},
    );
    if (r.exact_engine_ram && engB > 0) {
      const reB = Math.max(0, r.ram_experts_bytes || 0);
      const rpB = Math.max(0, r.ram_pinned_bytes || 0);
      const rlB = Math.max(0, r.ram_cold_lut_bytes || 0);
      const rrB = Math.max(0, r.ram_row_ring_bytes || 0);
      const rhkB = Math.max(0, r.ram_host_kv_bytes || 0);
      const hostLabel = (r.ple_mode === "direct" || r.ple_mode === "mmap") ? `Buffers & PLE (${r.ple_mode})` : "Engine buffers & host copies";
      if (r.ram_mirror_covers_experts && rpB > 0) {
        const known = rpB + rlB + rrB + rhkB;
        const otherEng = Math.max(0, engB - known);
        const mirrorTip = reB > 0
          ? `Page-locked host RAM holding the offloaded experts (${fmtB(reB)}) plus spare swap slots for fast DMA transfers to VRAM.`
          : "Page-locked host mirror used for fast DMA transfers to VRAM.";
        rParts.push(
          {label: hostLabel, val: otherEng, text: fmtB(otherEng), cls: "buffers", tip: "Remaining Engine RSS: runtime buffers, dense host copies, and resident mmapped PLE pages."},
          {label: "Pinned row ring", val: rrB, text: fmtB(rrB), cls: "stage", tip: "Pinned staging ring for asynchronous row/expert transfers."},
          {label: "Cold LUT table", val: rlB, text: fmtB(rlB), cls: "vpool", tip: "Host lookup table weights for cold experts (--cold-lut)."},
          {label: "Host KV cache", val: Math.min(engB, rhkB), text: fmtB(rhkB), cls: "kv", tip: "CPU-side chunked KV block cache (--kv-block-cache) mirroring overflow context rows."},
          {label: "Pinned expert mirror", val: Math.min(engB, rpB), text: fmtB(rpB), cls: "experts", tip: mirrorTip},
        );
      } else {
        const effExperts = Math.min(engB, reB);
        const known = effExperts + rlB + rrB + rhkB;
        const otherEng = Math.max(0, engB - known);
        rParts.push(
          {label: hostLabel, val: otherEng, text: fmtB(otherEng), cls: "buffers", tip: "Remaining Engine RSS: runtime buffers, dense host copies, and resident mmapped PLE pages."},
          {label: "Pinned row ring", val: rrB, text: fmtB(rrB), cls: "stage", tip: "Pinned staging ring for asynchronous row/expert transfers."},
          {label: "Cold LUT table", val: rlB, text: fmtB(rlB), cls: "vpool", tip: "Host lookup table weights for cold experts (--cold-lut)."},
          {label: "Host KV cache", val: Math.min(engB, rhkB), text: fmtB(rhkB), cls: "kv", tip: "CPU-side chunked KV block cache (--kv-block-cache) mirroring overflow context rows."},
          {label: "Offloaded experts", val: effExperts, text: fmtB(reB), cls: "experts", tip: "MoE routed experts outside VRAM served by CPU threads from host RAM / mmap."},
        );
      }
    } else {
      const engLbl = r.ple_mode ? `Engine RSS (PLE ${r.ple_mode})` : "Engine RSS";
      rParts.push({label: engLbl, val: engB, text: fmtB(engB), cls: "experts", tip: "Resident host memory of strata-poly (offloaded experts, KV block cache, pinned buffers)."});
    }
    rParts.push(
      {label: "Vision encoder", val: visB, text: fmtB(visB), cls: "vision", tip: "Resident RAM used by the separate strata-vision (mmproj) process."},
      {label: "Conv cache (RAM)", val: ccB, text: fmtB(ccB), cls: "conv", tip: "RAM held by parked conversation states (--conversation-cache-mib)."},
    );
    if (r.standby_bytes != null && r.standby_bytes > 0 && freeB > 0) {
      const standbyShown = Math.min(freeB, Math.max(0, r.standby_bytes));
      const zeroShown = Math.max(0, freeB - standbyShown);
      const modNote = r.modified_bytes ? ` · ${fmtB(r.modified_bytes)} modified` : "";
      rParts.push(
        {label: "OS Standby (file cache)", val: standbyShown, text: fmtB(r.standby_bytes), cls: "standby", tip: `Reclaimable file cache holding warm GGUF/PLE/OS pages (counts as available RAM${modNote}).`, sep: true},
        {label: "Free (zeroed)", val: zeroShown, text: fmtB(r.free_zero_bytes != null ? r.free_zero_bytes : zeroShown), cls: "free", tip: "Truly empty, zeroed physical RAM ready for immediate allocation."},
      );
    } else {
      rParts.push({label: "Free", val: freeB, text: fmtB(freeB), cls: "free", tip: "Unallocated physical RAM.", sep: true});
    }
    const prof = mb.profile || {};
    const rThresh = [];
    if (prof.conv_cache_min_free_mib > 0) {
      const floorB = prof.conv_cache_min_free_mib * 1048576;
      const availB = freeB;
      const headB = availB - floorB;
      const tone = headB < 0 ? "danger" : headB < 1073741824 ? "warn" : "ok";
      const detail = headB >= 0 ? `${fmtB(availB)} avail` : `${fmtB(-headB)} below floor`;
      const keepNote = prof.ram_keep_gib ? ` Note: STRATA_RAM_KEEP_GIB=${prof.ram_keep_gib} is used by upstream strata (not strata-poly); strata-poly enforces --conversation-cache-min-free-mib.` : "";
      rThresh.push({
        posPct: Math.max(0, Math.min(100, 100 - (100 * floorB) / r.system_total_bytes)),
        label: `Min-free floor ${fmtB(floorB)}`,
        detail,
        tone,
        tip: `--conversation-cache-min-free-mib ${fmt(prof.conv_cache_min_free_mib)}: when Available RAM (OS Standby + Free zeroed) drops below this floor, parked RAM conversations evict to NVMe disk.${keepNote}`,
      });
    }
    if (ramEl) {
      if (ramCard) ramCard.hidden = false;
      const pctUsed = r.system_total_bytes > 0 ? Math.round((100 * (r.system_used_bytes || 0)) / r.system_total_bytes) : 0;
      ramEl.innerHTML = renderGaugeTier(`${pctUsed}%`, `${gb(r.system_used_bytes || 0)} / ${gb(r.system_total_bytes, 0)} GB`, r.system_total_bytes, rParts, rNote, rThresh);
    }
    if (tiersEl) legacyCols.push(renderTierCol("System RAM", `${gb(r.system_used_bytes || 0)}<small>/ ${gb(r.system_total_bytes, 0)} GB</small>`, r.system_total_bytes, rParts, rNote, rThresh));
  } else if (ramCard) {
    ramCard.hidden = true;
  }

  // 3. NVMe Disk — static model files ONLY (ring gauge matching Context fill / VRAM / RAM)
  const diskItems = Array.isArray(d.items) ? d.items : [];
  const convUsed = Math.max(0, d.conv_cache_used_bytes || 0);
  const diskQuota = Math.max(0, d.conv_cache_quota_bytes || 0);
  const staticTotal = d.total_bytes || 0;
  if (staticTotal > 0 && (diskEl || tiersEl)) {
    const clsMap = {model: "model", ple: "ple", mmproj: "vision", draft: "draft", draft_vocab: "buffers", ngram: "ngram", expert_profile: "sys", shared_prefix: "conv"};
    const tipMap = {
      model: "Primary GGUF weights file on disk.",
      ple: "External PLE / Engram lookup table (mmapped or read via --ple-direct).",
      mmproj: "Multimodal vision projector weights for image inputs.",
      draft: "Speculative draft / MTP model file.",
      draft_vocab: "Compact draft vocabulary table used by the draft head.",
      expert_profile: "Saved expert frequency ranking profile.",
      shared_prefix: "Persisted shared prefix cache directory.",
    };
    const dParts = diskItems.filter((it) => it.bytes > 0).map((it) => ({
      label: it.label || it.key,
      val: it.bytes,
      text: fmtB(it.bytes),
      cls: clsMap[it.key] || "sys",
      tip: `${tipMap[it.key] || ""}${it.name ? ` (${it.name})` : ""}`.trim(),
    }));
    if (diskEl) {
      if (diskCard) diskCard.hidden = false;
      if (diskSum) diskSum.textContent = `${fmt(dParts.length)} file${dParts.length === 1 ? "" : "s"} · ${gb(staticTotal)} GB`;
      diskEl.innerHTML = renderDiskTier(staticTotal, dParts, "", []);
    }
    if (tiersEl) legacyCols.push(renderTierCol("NVMe Disk", `${fmtB(staticTotal).replace(/ (GB|MB|KB|B)$/, "<small>$1</small>")}`, staticTotal, dParts, "", []));
  } else if (diskCard) {
    diskCard.hidden = true;
  }
  if (tiersEl) tiersEl.innerHTML = legacyCols.join("");

  // 4. Merged Conversation Cache (RAM + NVMe) horizontal stacked bar inside Context fill
  const ccGaugeEl = $("cc-combined-gauge");
  const dynCard = $("dyn-card");
  if (dynCard && (v.gpu_total_bytes > 0 || r.system_total_bytes > 0)) dynCard.hidden = false;
  if (ccGaugeEl) {
    const ccData = (typeof lastMetrics !== "undefined" && lastMetrics && lastMetrics.conversation_cache) || {};
    const ramBudget = Math.max(0, r.conversation_cache_budget_bytes || (ccData.budget_mib ? ccData.budget_mib * 1048576 : 0));
    const ramUsed = Math.max(0, r.conversation_cache_bytes || ccData.bytes || 0);
    const totalBudget = ramBudget + diskQuota;
    if (totalBudget > 0) {
      const totalUsed = ramUsed + convUsed;
      const pct = Math.round((100 * totalUsed) / totalBudget);
      const freeCC = Math.max(0, totalBudget - totalUsed);
      const slotsTxt = ccData.slots ? ` · ${fmt(ccData.parked || 0)}/${fmt(ccData.slots)} slots` : "";
      const filesTxt = d.conv_cache_files ? ` · ${fmt(d.conv_cache_files)} file${d.conv_cache_files === 1 ? "" : "s"}` : "";
      const ccParts = [
        {label: `RAM${slotsTxt}`, val: ramUsed, text: `${fmtB(ramUsed)} / ${fmtB(ramBudget)}`, cls: "conv", tip: "Live parked conversations held in host RAM (--conversation-cache-mib / --conversation-cache-slots, default 4 slots)."},
        {label: `NVMe${filesTxt}`, val: convUsed, text: `${fmtB(convUsed)} / ${fmtB(diskQuota)}`, cls: "ple", tip: "Persisted POLYCNV1 conversation files on SSD (--conversation-cache-disk-mib; byte-quota bounded, no fixed slot cap)."},
        {label: "Free", val: freeCC, text: fmtB(freeCC), cls: "free", tip: "Remaining combined RAM + NVMe conversation cache budget.", sep: true},
      ];
      const safe = (s) => (typeof esc === "function" ? esc(s) : String(s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c])));
      const segs = ccParts.filter((p) => p.val > 0).map((p) => {
        const sp = Math.min(100, (100 * p.val) / totalBudget);
        return `<span class="mem-seg mem-seg--${safe(p.cls)}" data-hl="${safe(p.cls)}" style="width:${sp.toFixed(2)}%" data-tip="${safe(p.label)}: ${safe(p.text)}"></span>`;
      }).join("");
      const rows = ccParts.map((p) => {
        const rp = (100 * p.val) / totalBudget;
        return `<li${p.sep ? ` class="tier-list__sep"` : ""} data-hl="${safe(p.cls)}" data-tip="${safe(p.tip)}"><span class="mem-dot mem-dot--${safe(p.cls)}"></span>` +
          `<span class="tier-list__name">${safe(p.label)}</span><span class="tier-list__val">${safe(p.text)}</span>` +
          `<span class="tier-list__pct">${rp < 1 && rp > 0 ? "<1" : fmt(rp, 0)}%</span></li>`;
      }).join("");
      ccGaugeEl.innerHTML = `<div class="mem-bar-head"><strong>${pct}%</strong><span>${safe(fmtB(totalUsed))} / ${safe(fmtB(totalBudget))}</span></div>` +
        `<div class="mem-stack-wrap"><div class="mem-stack">${segs}</div></div><ul class="tier-list">${rows}</ul>`;
    } else {
      ccGaugeEl.innerHTML = `<p class="muted small">Conversation cache budget not configured.</p>`;
    }
  }

  const expEl = $("mem-experts");
  if (expEl) {
    if (ex.total > 0 && ex.vram != null) {
      const pct = Math.min(100, (100 * ex.vram) / ex.total);
      const off = Math.max(0, ex.offloaded != null ? ex.offloaded : (ex.total - ex.vram));
      expEl.hidden = false;
      expEl.innerHTML = `<div class="expert-strip__head" title="Share of MoE routed experts cached in VRAM vs. computed on CPU from host RAM."><span class="expert-strip__title">Expert Residency</span>` +
        `<span class="muted">${fmt(ex.vram)} in VRAM · ${fmt(off)} on CPU${ex.cpu_threads ? ` (${fmt(ex.cpu_threads)} threads)` : ""}</span>` +
        `<span class="expert-strip__pct">${fmt(pct, 1)}% GPU</span></div>` +
        `<div class="mem-stack"><span class="mem-seg mem-seg--experts" style="width:${pct.toFixed(2)}%"></span>` +
        `<span class="mem-seg mem-seg--engine-ram" style="width:${(100 - pct).toFixed(2)}%"></span></div>`;
    } else {
      expEl.hidden = true;
      expEl.innerHTML = "";
    }
  }

  if (typeof renderPlacementMatrix === "function") renderPlacementMatrix(mb, engineInfo);
  if (typeof renderProfile === "function") renderProfile(mb.profile);
  if (typeof applyActiveHighlight === "function") applyActiveHighlight();
}

function renderPlacementMatrix(mb, engineInfo) {
  const el = $("mem-matrix");
  if (!el) return;
  const io = mb.io || {}, vio = mb.vision_io || {}, r = mb.ram || {}, ve = mb.vram_cache_events || {};
  const eng = engineInfo && typeof engineInfo === "object" ? engineInfo : {};
  const cc = (typeof lastMetrics !== "undefined" && lastMetrics && lastMetrics.conversation_cache) || {};
  const safe = (s) => (typeof esc === "function" ? esc(s) : String(s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c])));
  const fmtB = typeof fmtBytes === "function" ? fmtBytes : (b) => `${gb(b)} GB`;

  const stats = [];
  if (io.startup_read_bytes != null) {
    const sw = io.startup_write_bytes > 0 ? ` · ${fmtB(io.startup_write_bytes)} written` : "";
    stats.push(["Startup load read", `${fmtB(io.startup_read_bytes)}${sw}`, "Bytes read/written by strata-poly.exe during initial model/PLE/vocab loading."]);
  }
  if (io.runtime_read_bytes != null) {
    const rate = io.read_bytes_per_s != null ? ` · ${fmtB(io.read_bytes_per_s)}/s` : "";
    const peak = io.peak_read_bytes_per_s > 0 ? ` · peak ${fmtB(io.peak_read_bytes_per_s)}/s` : "";
    const iops = io.read_iops > 0 ? ` · ${fmt(io.read_iops, io.read_iops < 10 ? 1 : 0)} IOPS` : "";
    const avg = io.avg_read_kb > 0 ? ` · avg ${fmt(io.avg_read_kb, io.avg_read_kb < 10 ? 1 : 0)} KB` : "";
    stats.push(["Runtime reads (post-load)", `${fmtB(io.runtime_read_bytes)}${rate}${peak}${iops}${avg}`, "Engine file reads after startup (conv-cache restores, cold PLE/expert reads)."]);
  }
  if (io.runtime_write_bytes != null || io.write_bytes_total > 0) {
    const wTot = io.runtime_write_bytes != null ? io.runtime_write_bytes : io.write_bytes_total;
    const rate = io.write_bytes_per_s != null ? ` · ${fmtB(io.write_bytes_per_s)}/s` : "";
    const peak = io.peak_write_bytes_per_s > 0 ? ` · peak ${fmtB(io.peak_write_bytes_per_s)}/s` : "";
    const iops = io.write_iops > 0 ? ` · ${fmt(io.write_iops, io.write_iops < 10 ? 1 : 0)} IOPS` : "";
    stats.push(["Runtime writes", `${fmtB(wTot)}${rate}${peak}${iops}`, "Bytes written by strata-poly.exe after startup (logs, conv-cache saves, expert profile)."]);
  }
  if (vio.read_bytes_total > 0) {
    stats.push(["Vision (mmproj) read", fmtB(vio.read_bytes_total), "Bytes read by the separate strata-vision process."]);
  }
  const pt = eng.ple_table;
  if (pt && pt.rows_asked > 0) {
    const hitPct = ((100 * (pt.row_cache_hits || 0)) / pt.rows_asked).toFixed(1);
    const wms = pt.collect_wait_ms ? ` · ${fmt(pt.collect_wait_ms, 1)} ms wait` : "";
    stats.push(["PLE direct reads", `${fmtB(pt.ssd_read_bytes || 0)} · ${fmt(pt.ssd_reads || 0)} ops · ${hitPct}% hit${wms}`, "Live --ple-direct NVMe reads and row-cache hit rate."]);
  }
  if (ve.resizes > 0) {
    const last = ve.last_resize ? ` · last ${fmt(ve.last_resize.before)}→${fmt(ve.last_resize.after)}` : "";
    stats.push(["VRAM cache resizes", `${fmt(ve.resizes)} resize · ${fmt(ve.experts_evicted || 0)} evicted${last}`, "Engine expert-cache resizes logged by strata-poly (e.g., elastic vision or --vram-reserve-mib)."]);
  }
  if (cc.enabled && cc.evictions != null) {
    const pr = cc.parks != null ? ` (${fmt(cc.parks)} park / ${fmt(cc.restores || 0)} restore)` : "";
    stats.push(["Conv cache RAM evictions", `${fmt(cc.evictions)}${pr}`, "Parked RAM conversations evicted due to slot cap, RAM budget, or --conversation-cache-min-free-mib."]);
  }
  const hk = eng.host_kv_block_cache;
  if (hk && hk.calls > 0) {
    stats.push(["Host KV misses / bypass", `${fmt(hk.missed || 0)} miss · ${fmt(hk.bypassed || 0)} bypass (${fmt(hk.calls)} calls)`, "CPU-side chunked KV block cache lookup misses and bypassed tokens."]);
  }
  if (r.standby_bytes > 0) {
    const mod = r.modified_bytes > 0 ? ` · ${fmtB(r.modified_bytes)} modified` : "";
    stats.push(["OS Standby / Modified", `${fmtB(r.standby_bytes)}${mod}`, "Reclaimable warm file cache vs. dirty modified pages in Windows RAM."]);
  }

  if (!stats.length) {
    el.hidden = true;
    el.innerHTML = "";
    return;
  }
  el.hidden = false;
  const rows = stats.map(([k, v, tip]) =>
    `<div class="io-stat" data-tip="${safe(tip)}"><span class="io-stat__k">${safe(k)}</span><span class="io-stat__v">${safe(v)}</span></div>`
  ).join("");
  el.innerHTML = `<div class="io-stat-grid">${rows}</div>`;
}

function renderSwap(hw) {
  const row = $("swap-row"), prog = $("swap-progress"), text = $("swap-text"), bar = $("swap-bar");
  if (!row || !prog || !text || !bar) return;
  const total = hw && hw.swap_total;
  const show = typeof total === "number" && total > 0;
  row.hidden = !show;
  prog.hidden = !show;
  if (!show) {
    text.textContent = "–";
    bar.style.width = "0%";
    prog.dataset.tone = "";
    return;
  }
  const hasUsed = typeof hw.swap_used === "number" && hw.swap_used >= 0;
  const used = hasUsed ? hw.swap_used : 0;
  const pressure = hw.memory_pressure;
  const pressureTag = pressure === "critical" ? " · critical pressure" : pressure === "warn" ? " · warn pressure" : "";
  text.textContent = `${hasUsed ? gb(used) : "–"} / ${gb(total)} GB${pressureTag}`;
  bar.style.width = `${Math.min(100, Math.max(0, (100 * used) / total))}%`;
  const usedGib = used / 1073741824;
  prog.dataset.tone = pressure === "critical" || usedGib >= 4 ? "danger"
                    : pressure === "warn" || usedGib >= 2 ? "warn" : "";
}

function facts(el, rows) {
  el.innerHTML = rows.filter((r) => r[1] != null && r[1] !== "").map(([k, v, copy]) =>
    `<dt>${esc(k)}</dt><dd>${copy ? `<code>${esc(v)}</code><button class="st-btn st-btn--icon" data-copy="${esc(v)}" aria-label="Copy">${icon("copy")}</button>` : esc(v)}</dd>`).join("");
}
// INFO cvec=project:4-44[:singleL] | add:A-B | 0
function projectionText(c) {
  if (!c || c === "0" || c === 0) return null;
  const [mode, range, single] = String(c).split(":");
  const [a, b] = (range || "").split("-");
  return `${mode === "project" ? "Projection" : "Additive"} control vector on layers ${a}–${b}` +
         `${single ? ` (layer ${single.replace("single", "")}'s direction)` : ""}. Its package ` +
         "describes the vector as a refusal-direction projection; measure the speed yourself";
}
function renderAbout(eng, hw, st) {
  const kv = {int8: "8-bit", q4_0: "4-bit (Hadamard-rotated)", fp16: "16-bit"}[eng.kv] || eng.kv;
  facts($("facts-engine"), [
    ["Model", eng.model],
    ["Engine", eng.version ? `v${eng.version}` : "built from source"],
    ["Context", eng.max_context ? `${fmt(eng.max_context)} tokens` : null],
    ["KV cache", kv ? `${kv}${eng.kv_resident ? `, streamed: ${fmt(eng.kv_resident)} positions per layer in VRAM, the rest in RAM` : ", all in VRAM"}` : null],
    // #5080: the MTP line only when the MTP is the drafter (eng.drafting, strata_control/drafting.py engine_info; an engine too old to say had only the MTP)
    ["Speculation", eng.spec && (eng.drafting == null || eng.drafting === "mtp") ? `MTP drafts up to ${Math.max(0, (eng.mtp_max || eng.spec) - 1)} tokens${eng.lookup ? ", prompt lookup on" : ""}` : null],
    ["Images", eng.images ? "on" : "off"],
    ["Experimental speed projection", projectionText(eng.cvec)],
  ]);
  facts($("facts-hw"), [
    // #5457: the server's reason for the readings it lacks is shown beside a named GPU too (a Mac always has a name)
    ["GPU", st.gpu_name ? `${st.gpu_name}${hw.gpu_mem_total ? `, ${gb(hw.gpu_mem_total, 0)} GB` : ""}${st.gpu_note ? ` · ${st.gpu_note}` : ""}` : (st.gpu_note || "not readable (NVML)")],
    ["CPU", st.cpu_name ? `${st.cpu_name}${st.threads ? `, ${st.threads} threads` : ""}` : null],
    ["RAM", hw.ram_total ? `${gb(hw.ram_total, 0)} GB` : null],
    // the PC's real network IP (no port - that is in the base URLs above); the server sends nothing when it has none
    ["Server", st.server_ip || null],
  ]);
  const base = location.origin;
  facts($("facts-api"), [
    ["OpenAI base URL", `${base}/v1`, true],
    ["Anthropic base URL", base, true],
    ["Model name", eng.model, true],
  ]);
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-copy]");
  if (b) copyText(b.dataset.copy, b);
});
$("req-all").addEventListener("click", () => { reqShowAll = !reqShowAll; if (lastMetrics) render(lastMetrics); });
if ($("bottleneck-more")) {
  $("bottleneck-more").addEventListener("click", () => {
    bottleneckDetailsOpen = !bottleneckDetailsOpen;
    if (lastMetrics) renderBottleneck(lastMetrics.bottleneck);
  });
}

// ------------------------------------------------------------------ TTRACE Bottlenecks (GET /v1/trace, #ttrace)
const TTRACE_STALL_MS = 1500;
const TTRACE_POLL_MS = 3000;
let ttraceOpen = false, ttraceAuto = true, ttraceSubTab = "prefill";
let ttraceTimer = null, ttraceInflight = false, lastTtrace = null, ttraceErr = null;

function summarizeTtrace(snapshot) {
  const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  const optNum = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  const events = Array.isArray(snapshot && snapshot.events) ? snapshot.events.filter((e) => e && typeof e === "object") : [];
  const binaryTrace = Boolean(snapshot && snapshot.engine && snapshot.engine.binary_trace);
  const prefill = {total_ms: 0, route_wait_ms: 0, stage_wait_ms: 0, cpu_ms: 0, other_ms: 0, count: 0};
  const decode = {total_ms: 0, route_wait_ms: 0, stage_wait_ms: 0, cpu_ms: 0, other_ms: 0, count: 0};
  let stallCount = 0, maxDecodeWinMs = null;
  let decodeGpuExp = 0, decodeCpuExp = 0, decodeWinTokens = 0, decodeWinMs = 0;
  let decodeDraftsOff = 0, decodeDraftsAcc = 0, reqDraftsOff = 0, reqDraftsAcc = 0;
  let warmPrefillTok = 0, warmPrefillMs = 0, allPrefillTok = 0, allPrefillMs = 0;
  let reqDecodeTok = 0, reqDecodeMs = 0, reqWarmTok = 0, reqWarmMs = 0;
  const prefillRows = [], decodeRows = [], requestRows = [];
  for (const ev of events) {
    const kind = ev.kind;
    const dur = num(ev.dur_ms);
    if (kind === "prefill_chunk") {
      const rw = num(ev.route_wait_ms), sw = num(ev.stage_wait_ms), cm = num(ev.cpu_ms);
      const other = Math.max(0, dur - rw - sw - cm);
      prefill.count += 1;
      prefill.total_ms += dur;
      prefill.route_wait_ms += rw;
      prefill.stage_wait_ms += sw;
      prefill.cpu_ms += cm;
      prefill.other_ms += other;
      const ctok = num(ev.chunk_tokens), reused = num(ev.reused);
      if (ctok > 0 && dur > 0) {
        allPrefillTok += ctok;
        allPrefillMs += dur;
        if (reused > 0) {
          warmPrefillTok += ctok;
          warmPrefillMs += dur;
        }
      }
      const bc = num(ev.batch_cached), bs = num(ev.batch_staged);
      prefillRows.push({
        ts_ms: num(ev.ts_ms),
        dur_ms: dur,
        chunk_tokens: ctok,
        reused,
        route_wait_ms: rw,
        stage_wait_ms: sw,
        cpu_ms: cm,
        htod_mb: num(ev.htod_bytes) / 1048576,
        batch_cached_pct: bc + bs > 0 ? (100 * bc) / (bc + bs) : null,
      });
    } else if (kind === "decode_window") {
      const rw = num(ev.route_wait_ms), sw = num(ev.stage_wait_ms), cm = num(ev.cpu_ms);
      const other = Math.max(0, dur - rw - sw - cm);
      const gExp = num(ev.gpu_experts), cExp = num(ev.cpu_experts), swp = num(ev.swapped_experts);
      const tok = num(ev.tokens);
      const dOff = num(ev.drafts_offered), dAcc = num(ev.drafts_accepted);
      const wideCap = optNum(ev.wide_cap), wideBackoffs = optNum(ev.wide_backoffs);
      decode.count += 1;
      decode.total_ms += dur;
      decode.route_wait_ms += rw;
      decode.stage_wait_ms += sw;
      decode.cpu_ms += cm;
      decode.other_ms += other;
      decodeGpuExp += gExp;
      decodeCpuExp += cExp;
      if (dOff > 0) {
        decodeDraftsOff += dOff;
        decodeDraftsAcc += dAcc;
      }
      if (dur > 0) {
        if (maxDecodeWinMs == null || dur > maxDecodeWinMs) maxDecodeWinMs = dur;
        if (dur >= TTRACE_STALL_MS) stallCount += 1;
        if (tok > 0) {
          decodeWinTokens += tok;
          decodeWinMs += dur;
        }
      }
      decodeRows.push({
        ts_ms: num(ev.ts_ms),
        dur_ms: dur,
        tokens: tok,
        route_wait_ms: rw,
        stage_wait_ms: sw,
        cpu_ms: cm,
        gpu_experts: gExp,
        cpu_experts: cExp,
        swapped_experts: swp,
        htod_mb: num(ev.htod_bytes) / 1048576,
        active_slots: num(ev.active_slots),
        batch: ev.batch === true,
        drafts_offered: dOff,
        drafts_accepted: dAcc,
        wide_cap: wideCap,
        wide_backoffs: wideBackoffs,
        is_stall: dur >= TTRACE_STALL_MS,
      });
    } else if (kind === "request_done") {
      const ptok = num(ev.prompt_tokens), reused = num(ev.reused);
      const pread = num(ev.prompt_read), pms = num(ev.prompt_ms);
      const gen = num(ev.generated), dms = num(ev.decode_ms);
      const dOff = num(ev.drafts_offered), dAcc = num(ev.drafts_accepted);
      if (gen > 0 && dms > 0) {
        reqDecodeTok += gen;
        reqDecodeMs += dms;
      }
      if (reused > 0 && pread > 0 && pms > 0) {
        reqWarmTok += pread;
        reqWarmMs += pms;
      }
      if (dOff > 0) {
        reqDraftsOff += dOff;
        reqDraftsAcc += dAcc;
      }
      requestRows.push({
        ts_ms: num(ev.ts_ms),
        prompt_tokens: ptok,
        reused,
        reused_pct: ptok > 0 ? Math.min(100, (100 * reused) / ptok) : 0,
        prompt_ms: pms,
        generated: gen,
        decode_ms: dms,
        decode_tps: gen > 0 && dms > 0 ? gen / (dms / 1000) : null,
        drafts_offered: dOff,
        drafts_accepted: dAcc,
        batch: ev.batch === true,
        slot: optNum(ev.slot),
        finish: typeof ev.finish === "string" ? ev.finish : "",
        source: typeof ev.source === "string" ? ev.source : "",
      });
    }
  }
  prefillRows.sort((a, b) => b.dur_ms - a.dur_ms || b.ts_ms - a.ts_ms);
  decodeRows.sort((a, b) => b.dur_ms - a.dur_ms || b.ts_ms - a.ts_ms);
  requestRows.sort((a, b) => b.ts_ms - a.ts_ms);
  const hasLiveTtrace = binaryTrace || prefill.count > 0 || decode.count > 0;
  const fallbackOnly = !hasLiveTtrace && requestRows.length > 0 && requestRows.every((r) => r.source === "history_fallback");
  const decodeGpuHitPct = decodeGpuExp + decodeCpuExp > 0 ? (100 * decodeGpuExp) / (decodeGpuExp + decodeCpuExp) : null;
  const draftsOffered = decodeDraftsOff > 0 ? decodeDraftsOff : reqDraftsOff;
  const draftsAccepted = decodeDraftsOff > 0 ? decodeDraftsAcc : reqDraftsAcc;
  const draftAcceptPct = draftsOffered > 0 ? Math.min(100, (100 * draftsAccepted) / draftsOffered) : null;
  let avgWarmPrefillTps = null, warmPrefillLabel = "reused > 0";
  if (warmPrefillMs > 0) {
    avgWarmPrefillTps = warmPrefillTok / (warmPrefillMs / 1000);
  } else if (reqWarmMs > 0) {
    avgWarmPrefillTps = reqWarmTok / (reqWarmMs / 1000);
  } else if (allPrefillMs > 0) {
    avgWarmPrefillTps = allPrefillTok / (allPrefillMs / 1000);
    warmPrefillLabel = "all prefill";
  }
  const avgDecodeTps = reqDecodeMs > 0 ? reqDecodeTok / (reqDecodeMs / 1000)
    : (decodeWinMs > 0 ? decodeWinTokens / (decodeWinMs / 1000) : null);
  return {
    binary_trace: binaryTrace,
    has_live_ttrace: hasLiveTtrace,
    fallback_only: fallbackOnly,
    total_events: events.length,
    total_requests: requestRows.length,
    stall_count: stallCount,
    max_decode_win_ms: maxDecodeWinMs,
    decode_gpu_hit_pct: decodeGpuHitPct,
    decode_gpu_experts: decodeGpuExp,
    decode_cpu_experts: decodeCpuExp,
    drafts_offered: draftsOffered,
    drafts_accepted: draftsAccepted,
    draft_accept_pct: draftAcceptPct,
    avg_warm_prefill_tps: avgWarmPrefillTps,
    warm_prefill_label: warmPrefillLabel,
    avg_decode_tps: avgDecodeTps,
    prefill,
    decode,
    slowest_prefill: prefillRows.slice(0, 12),
    slowest_decode: decodeRows.slice(0, 12),
    recent_requests: requestRows.slice(0, 15),
  };
}

function stopTtraceTimer() {
  clearTimeout(ttraceTimer);
  ttraceTimer = null;
}

function scheduleTtrace(immediate = false) {
  stopTtraceTimer();
  if (!ttraceOpen || tab !== "monitor") return;
  if (immediate) {
    loadTtrace();
    return;
  }
  if (ttraceAuto) ttraceTimer = setTimeout(loadTtrace, TTRACE_POLL_MS);
}

function setTtraceOpen(open, opts = {}) {
  const card = $("ttrace"), body = $("ttrace-body"), toggle = $("ttrace-toggle"), actions = $("ttrace-actions");
  if (!card || !body || !toggle) return;
  ttraceOpen = Boolean(open);
  card.dataset.open = String(ttraceOpen);
  toggle.setAttribute("aria-expanded", String(ttraceOpen));
  body.hidden = !ttraceOpen;
  if (actions) actions.hidden = !ttraceOpen;
  if (ttraceOpen) {
    if (opts.scroll) requestAnimationFrame(() => card.scrollIntoView({behavior: "smooth", block: "start"}));
    loadTtrace();
  } else {
    stopTtraceTimer();
    const meta = $("ttrace-meta");
    if (meta && !lastTtrace) meta.textContent = "Click to inspect prefill & decode stalls";
  }
}

async function loadTtrace() {
  if (!ttraceOpen || tab !== "monitor") return;
  if (ttraceInflight) return;
  ttraceInflight = true;
  stopTtraceTimer();
  try {
    const r = await fetch("v1/trace", {headers: headers()});
    if (r.status === 401) {
      ttraceErr = {kind: "auth", message: "API key required to read /v1/trace — enter your key under About \u2192 Settings."};
      lastTtrace = null;
    } else if (!r.ok) {
      ttraceErr = {kind: "http", message: `Failed to load /v1/trace (HTTP ${r.status}).`};
    } else {
      lastTtrace = await r.json();
      ttraceErr = null;
    }
  } catch (e) {
    ttraceErr = {kind: "net", message: "Could not reach /v1/trace."};
  } finally {
    ttraceInflight = false;
    renderTtrace();
    if (ttraceOpen && tab === "monitor" && ttraceAuto && !(ttraceErr && ttraceErr.kind === "auth")) {
      ttraceTimer = setTimeout(loadTtrace, TTRACE_POLL_MS);
    }
  }
}

function renderTtraceBar(title, totalMs, parts) {
  const sum = parts.reduce((acc, p) => acc + p.ms, 0);
  const denom = sum > 0 ? sum : 0;
  const segs = denom > 0
    ? parts.map((p) => {
        const pct = (100 * p.ms) / denom;
        return `<span class="ttrace-seg ttrace-seg--${esc(p.cls)}" style="width:${pct.toFixed(2)}%" title="${esc(p.label)}: ${fmt(pct, 1)}% (${fmt(p.ms / 1000, 2)} s)"></span>`;
      }).join("")
    : "";
  const leg = parts.map((p) => {
    const pct = denom > 0 ? (100 * p.ms) / denom : 0;
    return `<span class="ttrace-legend__item"><span class="ttrace-dot ttrace-dot--${esc(p.cls)}"></span>` +
      `<span>${esc(p.label)} ${fmt(pct, 1)}% (${fmt(p.ms / 1000, 2)} s)</span></span>`;
  }).join("");
  return `<div class="ttrace-bar-box"><div class="ttrace-bar-head"><span>${esc(title)}</span>` +
    `<span class="muted">${fmt(totalMs / 1000, 2)} s</span></div>` +
    `<div class="ttrace-stack">${segs}</div><div class="ttrace-legend">${leg}</div></div>`;
}

function renderTtraceTable(summary) {
  const wrap = $("ttrace-table-wrap");
  if (!wrap) return;
  if (ttraceSubTab === "prefill") {
    const rows = summary.slowest_prefill;
    wrap.innerHTML = `<table class="st-table"><thead><tr><th>Time</th><th class="num">dur_ms</th><th class="num">chunk_tokens</th>` +
      `<th class="num">route_wait</th><th class="num">stage_wait</th><th class="num">cpu</th><th class="num">htod MB</th><th class="num">batch_cached %</th></tr></thead><tbody>` +
      (rows.length ? rows.map((r) => `<tr><td>${r.ts_ms ? esc(timeStr(r.ts_ms)) : "–"}</td>` +
        `<td class="num">${fmt(r.dur_ms, 1)} ms</td><td class="num">${fmt(r.chunk_tokens)}</td>` +
        `<td class="num">${fmt(r.route_wait_ms, 1)} ms</td><td class="num">${fmt(r.stage_wait_ms, 1)} ms</td>` +
        `<td class="num">${fmt(r.cpu_ms, 1)} ms</td><td class="num">${fmt(r.htod_mb, 1)}</td>` +
        `<td class="num">${r.batch_cached_pct == null ? "–" : `${fmt(r.batch_cached_pct, 1)}%`}</td></tr>`).join("")
        : `<tr><td colspan="8" class="muted">No prefill_chunk events captured yet</td></tr>`) +
      `</tbody></table>`;
  } else if (ttraceSubTab === "decode") {
    const rows = summary.slowest_decode;
    const showStage = rows.some((r) => r.stage_wait_ms > 0) || summary.decode.stage_wait_ms > 0;
    const showWide = rows.some((r) => r.wide_cap != null || r.wide_backoffs != null);
    const cols = 10 + (showStage ? 1 : 0) + (showWide ? 1 : 0);
    const slotCell = (r) => {
      if (r.batch) {
        return `${r.active_slots > 0 ? `${fmt(r.active_slots)} ` : ""}<span class="st-badge st-badge--queued">batch</span>`;
      }
      return r.active_slots > 0 ? fmt(r.active_slots) : "–";
    };
    wrap.innerHTML = `<table class="st-table"><thead><tr><th>Time</th><th class="num">dur_ms</th><th class="num">tokens</th>` +
      `<th class="num">slots</th><th class="num">route_wait</th>` +
      (showStage ? `<th class="num">stage_wait</th>` : "") +
      `<th class="num">cpu</th><th class="num">gpu / cpu experts</th><th class="num">swapped</th><th class="num">drafts</th>` +
      (showWide ? `<th class="num">wide_cap / bk</th>` : "") +
      `<th class="num">htod MB</th></tr></thead><tbody>` +
      (rows.length ? rows.map((r) => `<tr><td>${r.ts_ms ? esc(timeStr(r.ts_ms)) : "–"}</td>` +
        `<td class="num">${fmt(r.dur_ms, 1)} ms${r.is_stall ? `<span class="st-badge st-badge--error ttrace-stall-badge">STALL</span>` : ""}</td>` +
        `<td class="num">${fmt(r.tokens)}</td><td class="num">${slotCell(r)}</td>` +
        `<td class="num">${fmt(r.route_wait_ms, 1)} ms</td>` +
        (showStage ? `<td class="num">${fmt(r.stage_wait_ms, 1)} ms</td>` : "") +
        `<td class="num">${fmt(r.cpu_ms, 1)} ms</td>` +
        `<td class="num">${fmt(r.gpu_experts)} / ${fmt(r.cpu_experts)}</td><td class="num">${fmt(r.swapped_experts)}</td>` +
        `<td class="num">${r.drafts_offered > 0 ? `${fmt(r.drafts_accepted)}/${fmt(r.drafts_offered)}` : "–"}</td>` +
        (showWide ? `<td class="num">${r.wide_cap == null ? "–" : fmt(r.wide_cap)}${r.wide_backoffs != null ? ` / ${fmt(r.wide_backoffs)}` : ""}</td>` : "") +
        `<td class="num">${fmt(r.htod_mb, 1)}</td></tr>`).join("")
        : `<tr><td colspan="${cols}" class="muted">No decode_window events captured yet</td></tr>`) +
      `</tbody></table>`;
  } else {
    const rows = summary.recent_requests;
    const showReqDrafts = rows.some((r) => r.drafts_offered > 0);
    const reqCols = 8 + (showReqDrafts ? 1 : 0);
    wrap.innerHTML = `<table class="st-table"><thead><tr><th>Time</th><th class="num">prompt_tokens</th><th class="num">reused %</th>` +
      `<th class="num">prompt_ms</th><th class="num">generated</th><th class="num">decode_ms</th><th class="num">decode tok/s</th>` +
      (showReqDrafts ? `<th class="num">drafts</th>` : "") +
      `<th>Finish</th></tr></thead><tbody>` +
      (rows.length ? rows.map((r) => `<tr><td>${r.ts_ms ? esc(timeStr(r.ts_ms)) : "–"}</td>` +
        `<td class="num">${fmt(r.prompt_tokens)}</td><td class="num">${fmt(r.reused_pct, 1)}%</td>` +
        `<td class="num">${fmt(r.prompt_ms, 0)} ms</td><td class="num">${fmt(r.generated)}</td>` +
        `<td class="num">${fmt(r.decode_ms, 0)} ms</td><td class="num">${r.decode_tps == null ? "–" : fmt(r.decode_tps, 1)}</td>` +
        (showReqDrafts ? `<td class="num">${r.drafts_offered > 0 ? `${fmt(r.drafts_accepted)}/${fmt(r.drafts_offered)}` : "–"}</td>` : "") +
        `<td>${esc(r.finish || "–")}${r.batch ? ` <span class="st-badge st-badge--queued">batch${r.slot != null ? ` #${fmt(r.slot)}` : ""}</span>` : ""}</td></tr>`).join("")
        : `<tr><td colspan="${reqCols}" class="muted">No request_done events captured yet</td></tr>`) +
      `</tbody></table>`;
  }
}

function renderTtrace() {
  const modeEl = $("ttrace-mode"), metaEl = $("ttrace-meta"), noticeEl = $("ttrace-notice");
  const kpisEl = $("ttrace-kpis"), barsEl = $("ttrace-bars"), tabsEl = $("ttrace-tabs"), wrapEl = $("ttrace-table-wrap");
  if (!noticeEl || !kpisEl || !barsEl || !tabsEl || !wrapEl) return;

  if (ttraceErr) {
    if (modeEl) modeEl.hidden = true;
    if (metaEl) metaEl.textContent = ttraceErr.kind === "auth" ? "API key needed" : "Unavailable";
    noticeEl.hidden = false;
    noticeEl.dataset.tone = ttraceErr.kind === "auth" ? "warn" : "danger";
    noticeEl.innerHTML = `<span>${esc(ttraceErr.message)}</span>` +
      (ttraceErr.kind === "auth" ? `<button class="st-btn st-btn--secondary" id="ttrace-open-settings" type="button">Open Settings</button>` : "");
    const btn = $("ttrace-open-settings");
    if (btn) btn.onclick = () => { showTab("about"); $("api-key").focus(); };
    kpisEl.hidden = barsEl.hidden = tabsEl.hidden = wrapEl.hidden = true;
    return;
  }
  if (!lastTtrace) return;

  const s = summarizeTtrace(lastTtrace);
  if (modeEl) {
    modeEl.hidden = false;
    modeEl.className = `st-badge ttrace-mode ${s.binary_trace ? "st-badge--generating" : "st-badge--queued"}`;
    modeEl.textContent = s.binary_trace ? "binary_trace: on" : (s.fallback_only ? "history fallback" : "binary_trace: off");
  }
  if (metaEl) {
    const updated = lastTtrace.server_time_ms ? timeStr(lastTtrace.server_time_ms) : "";
    metaEl.textContent = `${fmt(s.total_events)} events · ${fmt(s.total_requests)} requests${updated ? ` · updated ${updated}` : ""}`;
  }

  if (!s.has_live_ttrace) {
    noticeEl.hidden = false;
    noticeEl.dataset.tone = "warn";
    noticeEl.innerHTML = `<span>Start with <code>--trace-events</code> or <code>STRATA_TRACE_EVENTS=1</code> to capture TTRACE events` +
      `${s.fallback_only ? " (showing completed request history fallback below)." : "."}</span>`;
    if (s.total_events === 0) {
      kpisEl.hidden = barsEl.hidden = tabsEl.hidden = wrapEl.hidden = true;
      return;
    }
    if (ttraceSubTab !== "requests" && s.prefill.count === 0 && s.decode.count === 0) ttraceSubTab = "requests";
  } else {
    noticeEl.hidden = true;
  }

  const stallTone = s.stall_count > 0 ? "danger" : "ok";
  const maxWinTone = s.max_decode_win_ms != null && s.max_decode_win_ms >= TTRACE_STALL_MS ? "danger"
    : (s.max_decode_win_ms != null && s.max_decode_win_ms >= 800 ? "warn" : "");
  const kpiHtml = [
    {lbl: "Total requests", val: fmt(s.total_requests), sub: `${fmt(s.prefill.count)} prefill · ${fmt(s.decode.count)} decode`, tone: ""},
    {lbl: "Stalls \u2265 1.5s", val: fmt(s.stall_count), sub: s.stall_count > 0 ? "decode windows stalled" : "zero decode stalls", tone: stallTone},
    {lbl: "Max decode window", val: s.max_decode_win_ms == null ? "–" : `${fmt(s.max_decode_win_ms, 0)} ms`, sub: s.decode.count ? `${fmt(s.decode.count)} windows` : "no decode windows", tone: maxWinTone},
    {lbl: "Decode GPU hit", val: s.decode_gpu_hit_pct == null ? "–" : `${fmt(s.decode_gpu_hit_pct, 1)}%`, sub: s.decode_gpu_hit_pct == null ? "no expert counts" : `${kfmt(s.decode_gpu_experts)} / ${kfmt(s.decode_gpu_experts + s.decode_cpu_experts)}`, tone: ""},
    {lbl: "Draft accept", val: s.draft_accept_pct == null ? "–" : `${fmt(s.draft_accept_pct, 1)}%`, sub: s.drafts_offered > 0 ? `${kfmt(s.drafts_accepted)} / ${kfmt(s.drafts_offered)}` : "no draft counts", tone: ""},
    {lbl: "Avg warm prefill", val: s.avg_warm_prefill_tps == null ? "–" : `${fmt(s.avg_warm_prefill_tps, 1)} tok/s`, sub: s.warm_prefill_label, tone: ""},
    {lbl: "Avg decode", val: s.avg_decode_tps == null ? "–" : `${fmt(s.avg_decode_tps, 1)} tok/s`, sub: s.binary_trace ? "binary TTRACE" : "history fallback", tone: ""},
  ].map((k) => `<div class="ttrace-kpi"${k.tone ? ` data-tone="${k.tone}"` : ""}>` +
    `<span class="ttrace-kpi__lbl">${esc(k.lbl)}</span><span class="ttrace-kpi__val">${esc(k.val)}</span>` +
    `<span class="ttrace-kpi__sub">${esc(k.sub)}</span></div>`).join("");
  kpisEl.innerHTML = kpiHtml;
  kpisEl.hidden = false;

  if (s.prefill.count > 0 || s.decode.count > 0) {
    barsEl.innerHTML =
      renderTtraceBar("Prefill time budget", s.prefill.total_ms, [
        {label: "route_wait", ms: s.prefill.route_wait_ms, cls: "route"},
        {label: "stage_wait", ms: s.prefill.stage_wait_ms, cls: "stage"},
        {label: "cpu", ms: s.prefill.cpu_ms, cls: "cpu"},
        {label: "other", ms: s.prefill.other_ms, cls: "other"},
      ]) +
      renderTtraceBar("Decode time budget", s.decode.total_ms, [
        {label: "route_wait", ms: s.decode.route_wait_ms, cls: "route"},
        {label: "stage_wait", ms: s.decode.stage_wait_ms, cls: "stage"},
        {label: "cpu", ms: s.decode.cpu_ms, cls: "cpu"},
        {label: "other", ms: s.decode.other_ms, cls: "other"},
      ]);
    barsEl.hidden = false;
  } else {
    barsEl.hidden = true;
  }

  for (const b of tabsEl.querySelectorAll(".ttrace-subtab")) {
    const on = b.dataset.ttTab === ttraceSubTab;
    b.classList.toggle("is-active", on);
    b.setAttribute("aria-selected", String(on));
  }
  tabsEl.hidden = false;
  wrapEl.hidden = false;
  renderTtraceTable(s);
}

if ($("ttrace-toggle")) {
  $("ttrace-toggle").addEventListener("click", () => {
    const next = !ttraceOpen;
    setTtraceOpen(next);
    if (!next && location.hash === "#ttrace") {
      history.replaceState(null, "", location.pathname);
      for (const b of document.querySelectorAll(".st-tab")) b.setAttribute("aria-selected", String(b.dataset.tab === "monitor"));
    }
  });
}
if ($("ttrace-refresh")) $("ttrace-refresh").addEventListener("click", () => loadTtrace());
if ($("ttrace-auto")) {
  $("ttrace-auto").addEventListener("change", (e) => {
    ttraceAuto = Boolean(e.target.checked);
    if (ttraceAuto) scheduleTtrace(false); else stopTtraceTimer();
  });
}
if ($("ttrace-tabs")) {
  $("ttrace-tabs").addEventListener("click", (e) => {
    const b = e.target.closest(".ttrace-subtab");
    if (!b || !b.dataset.ttTab) return;
    ttraceSubTab = b.dataset.ttTab;
    if (lastTtrace) renderTtrace();
  });
}
if ($("api-key")) {
  $("api-key").addEventListener("change", () => {
    if (ttraceOpen && tab === "monitor") loadTtrace();
    if (tab === "monitor") loadOps();
    if (logOpen && tab === "monitor") loadLog();
  });
}

// ------------------------------------------------------------------ Latency, Queue & Topology (GET /v1/telemetry, GET /metrics?format=prometheus)
const OPS_POLL_MS = 3000;
let opsTimer = null, opsInflight = false, lastTelemetry = null, lastPromText = null;

function stopOpsTimer() {
  clearTimeout(opsTimer);
  opsTimer = null;
}
function scheduleOps(immediate = false) {
  stopOpsTimer();
  if (tab !== "monitor") return;
  if (immediate) { loadOps(); return; }
  opsTimer = setTimeout(loadOps, OPS_POLL_MS);
}

function parsePromHistogram(text, metricName) {
  if (!text) return null;
  const buckets = [];
  let sum = 0, count = 0;
  const prefix = metricName + "_";
  for (const line of text.split("\n")) {
    if (!line || line[0] === "#" || !line.startsWith(prefix)) continue;
    const sp = line.lastIndexOf(" ");
    if (sp < 0) continue;
    const val = Number(line.slice(sp + 1));
    if (!Number.isFinite(val)) continue;
    if (line.startsWith(metricName + "_sum{")) sum = val;
    else if (line.startsWith(metricName + "_count{")) count = val;
    else if (line.startsWith(metricName + "_bucket{")) {
      const m = line.match(/le="([^"]+)"/);
      if (m) buckets.push({le: m[1] === "+Inf" ? Infinity : Number(m[1]), c: val});
    }
  }
  if (!count || !buckets.length) return null;
  buckets.sort((a, b) => a.le - b.le);
  const quantile = (q) => {
    const target = count * q;
    let prevC = 0, prevLe = 0;
    for (const b of buckets) {
      if (b.c >= target) {
        if (!Number.isFinite(b.le)) return prevLe;
        const span = Math.max(1, b.c - prevC);
        return prevLe + ((target - prevC) / span) * (b.le - prevLe);
      }
      prevC = b.c;
      if (Number.isFinite(b.le)) prevLe = b.le;
    }
    return prevLe;
  };
  return {count, mean: sum / count, p50: quantile(0.5), p95: quantile(0.95)};
}

function parsePromScalar(text, metricName) {
  if (!text) return null;
  for (const line of text.split("\n")) {
    if (!line || line[0] === "#" || !line.startsWith(metricName + "{")) continue;
    const sp = line.lastIndexOf(" ");
    if (sp < 0) continue;
    const val = Number(line.slice(sp + 1));
    if (Number.isFinite(val)) return val;
  }
  return null;
}

function fmtDurMs(s) {
  if (s == null || !Number.isFinite(s)) return "–";
  return s < 1 ? `${fmt(s * 1000, 0)} ms` : `${fmt(s, 2)} s`;
}

function renderOps() {
  const card = $("ops-card");
  if (!card) return;
  const show = Boolean(lastTelemetry || lastPromText);
  card.hidden = !show;
  if (!show) return;

  const safe = (s) => (typeof esc === "function" ? esc(s) : String(s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c])));
  const inst = (lastTelemetry && lastTelemetry.instance) || {};
  const w = (lastTelemetry && lastTelemetry.work) || {};
  const topo = (lastTelemetry && lastTelemetry.topology) || {};
  const draftsOff = parsePromScalar(lastPromText, "vllm:spec_decode_num_draft_tokens_total");
  const draftsAcc = parsePromScalar(lastPromText, "vllm:spec_decode_num_accepted_tokens_total");
  const stages = Array.isArray(topo.stages) ? topo.stages : [];
  const devStr = Array.isArray(topo.selected_devices) && topo.selected_devices.length
    ? topo.selected_devices.map((i) => `GPU ${i}`).join(", ") : null;
  const stageStr = stages.length
    ? stages.map((s) => `GPU ${s.device_index ?? s.engine_ordinal}: L${s.start ?? "?"}-${s.end ?? "?"}`).join(" · ")
    : null;
  const kvEl = $("ops-kv");
  if (kvEl) {
    const rows = [
      ["State", inst.state || null, "Engine readiness state (ready, or draining during shutdown/reload)."],
      ["Parallel slots", w.slots_effective != null ? `${fmt(w.slots_effective)} active (${fmt(w.slots_requested ?? w.slots_effective)} configured)` : null, "How many requests can run side-by-side right now (active) vs. configured in the profile."],
      ["Active / queued", w.active != null ? `${fmt(w.active)} running · ${fmt(w.queued || 0)} waiting` : null, "Requests currently executing vs. waiting in the queue."],
      ["Oldest wait", w.oldest_queue_s > 0 ? `${fmt(w.oldest_queue_s, 1)} s` : null, "How long the oldest waiting request has been in the queue."],
      ["Timeouts / dropped", `${fmt(w.queue_timeouts || 0)} / ${fmt(w.client_disconnect_cancels || 0)}`, "Requests aborted due to queue timeout or client disconnect."],
      ["MTP draft accept", draftsOff > 0 ? `${fmt((100 * (draftsAcc || 0)) / draftsOff, 1)}% (${fmt(draftsAcc || 0)} / ${fmt(draftsOff)})` : null, "Share of MTP speculative draft tokens accepted by the main model."],
      ["Topology", topo.mode || null, "Single-GPU, multi-GPU layer split, or replica serving mode."],
      ["Devices", devStr, "GPU indices assigned to this server instance."],
      ["Stages", stageStr, "Layer ranges placed on each GPU when layer-split is active."],
    ].filter((r) => r[1] != null);
    kvEl.innerHTML = rows.map(([k, v, tip]) => `<div data-tip="${safe(tip)}"><dt>${safe(k)}</dt><dd>${safe(v)}</dd></div>`).join("");
  }

  const sum = $("ops-sum");
  if (sum) sum.textContent = inst.id ? `instance ${String(inst.id).slice(0, 8)}` : "";
  if (typeof renderWhiskerChart === "function") renderWhiskerChart();
}

async function loadOps() {
  if (tab !== "monitor" || opsInflight) return;
  opsInflight = true;
  stopOpsTimer();
  try {
    const [tr, pr] = await Promise.allSettled([
      fetch("v1/telemetry", {headers: headers()}),
      fetch("metrics?format=prometheus", {headers: headers()}),
    ]);
    if (tr.status === "fulfilled" && tr.value.ok) lastTelemetry = await tr.value.json();
    if (pr.status === "fulfilled" && pr.value.ok) lastPromText = await pr.value.text();
    renderOps();
  } catch (e) { /* keep last snapshot */ } finally {
    opsInflight = false;
    if (tab === "monitor") opsTimer = setTimeout(loadOps, OPS_POLL_MS);
  }
}

// ------------------------------------------------------------------ Engine log tail (GET /api/logs)
const LOG_POLL_MS = 3000;
let logOpen = false, logAuto = true, logTimer = null, logInflight = false, lastLog = null, logErr = null;

function stopLogTimer() {
  clearTimeout(logTimer);
  logTimer = null;
}
function scheduleLog(immediate = false) {
  stopLogTimer();
  if (!logOpen || tab !== "monitor") return;
  if (immediate) { loadLog(); return; }
  if (logAuto) logTimer = setTimeout(loadLog, LOG_POLL_MS);
}
function setLogOpen(open) {
  const card = $("log-card"), body = $("log-body"), toggle = $("log-toggle"), actions = $("log-actions");
  if (!card || !body || !toggle) return;
  logOpen = Boolean(open);
  card.dataset.open = String(logOpen);
  toggle.setAttribute("aria-expanded", String(logOpen));
  body.hidden = !logOpen;
  if (actions) actions.hidden = !logOpen;
  if (logOpen) loadLog();
  else stopLogTimer();
}
function renderLog() {
  const meta = $("log-meta"), notice = $("log-notice"), pre = $("log-pre");
  if (!meta || !notice || !pre) return;
  if (logErr) {
    meta.textContent = "Unavailable";
    notice.hidden = false;
    notice.dataset.tone = "warn";
    notice.textContent = logErr;
    pre.hidden = true;
    return;
  }
  if (!lastLog) return;
  if (!lastLog.available) {
    meta.textContent = "No log file";
    notice.hidden = false;
    notice.dataset.tone = "warn";
    notice.textContent = lastLog.error || "The engine is not writing to a log file.";
    pre.hidden = true;
    return;
  }
  notice.hidden = true;
  pre.hidden = false;
  const lines = Array.isArray(lastLog.lines) ? lastLog.lines : [];
  meta.textContent = `${lastLog.path || "engine.log"} · ${lines.length} lines${lastLog.truncated ? " (tail)" : ""}`;
  const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
  pre.textContent = lines.join("\n");
  if (atBottom) pre.scrollTop = pre.scrollHeight;
}
async function loadLog() {
  if (!logOpen || tab !== "monitor" || logInflight) return;
  logInflight = true;
  stopLogTimer();
  try {
    const r = await fetch("api/logs?lines=120", {headers: headers()});
    if (r.status === 404) {
      logErr = "Restart the server to enable /api/logs tailing.";
      lastLog = null;
    } else if (r.status === 401) {
      logErr = "API key required to read /api/logs — enter your key under About \u2192 Settings.";
      lastLog = null;
    } else if (!r.ok) {
      logErr = `Failed to load /api/logs (HTTP ${r.status}).`;
    } else {
      lastLog = await r.json();
      logErr = null;
    }
  } catch (e) {
    logErr = "Could not reach /api/logs.";
  } finally {
    logInflight = false;
    renderLog();
    if (logOpen && tab === "monitor" && logAuto && !logErr) {
      logTimer = setTimeout(loadLog, LOG_POLL_MS);
    }
  }
}
if ($("log-toggle")) $("log-toggle").addEventListener("click", () => setLogOpen(!logOpen));
if ($("profile-toggle")) {
  $("profile-toggle").addEventListener("click", () => {
    profileOpen = !profileOpen;
    const card = $("profile-card"), body = $("profile-body"), toggle = $("profile-toggle");
    if (card) card.dataset.open = String(profileOpen);
    if (body) body.hidden = !profileOpen;
    if (toggle) toggle.setAttribute("aria-expanded", String(profileOpen));
  });
}
if ($("log-refresh")) $("log-refresh").addEventListener("click", () => loadLog());
if ($("log-copy")) $("log-copy").addEventListener("click", () => { if ($("log-pre")) copyText($("log-pre").textContent, null); });
if ($("log-auto")) {
  $("log-auto").addEventListener("change", (e) => {
    logAuto = Boolean(e.target.checked);
    if (logAuto) scheduleLog(false); else stopLogTimer();
  });
}

// ------------------------------------------------------------------ MCP servers (GET /mcp)
// Tools from the MCP servers in the run config, offered to the model on requests that ask for them ("strata_mcp": true);
// the Monitor lists the servers and what they offer.
let mcpInfo = {servers: [], tools: 0}, mcpRetry = null;
async function loadMcp() {
  try {
    const r = await fetch("mcp", {headers: headers()});
    if (!r.ok) return;
    mcpInfo = await r.json();
  } catch (e) { return; /* an older server: no MCP */ }
  renderMcp();
  clearTimeout(mcpRetry);                          // right after the start, servers may still be starting (npx downloads)
  if ((mcpInfo.servers || []).some((s) => s.status === "starting")) mcpRetry = setTimeout(loadMcp, 3000);
}
const MCP_STATE = {ready: ["st-badge--generating", "Connected"], starting: ["st-badge--reading", "Starting"],
                   failed: ["st-badge--error", "Failed"], stopped: ["st-badge--queued", "Stopped"], idle: ["", "Waiting"]};
function renderMcp() {
  const servers = mcpInfo.servers || [];
  $("mcp-card").hidden = !servers.length;
  const ready = servers.filter((s) => s.status === "ready" || s.status === "stopped");
  $("mcp-sum").textContent = servers.length ? `${fmt(mcpInfo.tools)} tools · ${ready.length} of ${servers.length} servers connected` : "";
  $("mcp-list").innerHTML = servers.map((s) => {
    const [cls, text] = MCP_STATE[s.status] || ["", s.status];
    const info = s.info && s.info.name ? ` · ${s.info.name}${s.info.version ? ` ${s.info.version}` : ""}` : "";
    return `<div class="mcp-server"><div class="mcp-server__head"><span class="st-badge ${cls}">${esc(text)}</span>` +
      `<strong>${esc(s.name)}</strong><span class="muted small">${esc(s.transport)} · ${fmt(s.tools.length)} tools${esc(info)}</span></div>` +
      (s.error ? `<div class="msg-error">${esc(s.error)}</div>` : "") +
      (s.tools.length ? `<div class="mcp-server__tools">${s.tools.map((t) => `<span class="chip" title="${esc(t.description || "")}">${esc(t.tool)}</span>`).join("")}</div>` : "") +
      `</div>`;
  }).join("");
}

// ------------------------------------------------------------------ Model settings (GET / POST /config, #564)
// A few documented keys of the run config (strata-<model>.json), for every client, from the next start on.  The
// server lists them, checks every value and keeps every other key of the file as it is.
let cfgKeys = [];
async function loadConfig() {
  let r;
  try { r = await fetch("config", {headers: headers()}); } catch (e) { return; }
  if (!r.ok) { $("cfg-card").hidden = true; return; }       // no run config, an older server, or no key yet
  const c = await r.json();
  cfgKeys = c.keys || [];
  $("cfg-file").textContent = c.file || "";
  $("cfg-form").innerHTML = cfgKeys.map((k, i) => {
    const id = `cfg-${i}`, v = k.value;
    let input;
    if (k.kind === "bool" || k.kind === "enum") {
      const opts = k.kind === "bool" ? [["true", "on"], ["false", "off"]] : k.choices.map((x) => [x, x]);
      const cur = v == null ? "" : String(v);
      input = `<select class="st-input" id="${id}"><option value=""${cur === "" ? " selected" : ""}>default</option>` +
        opts.map(([val, text]) => `<option value="${esc(val)}"${cur === val ? " selected" : ""}>${esc(text)}</option>`).join("") + `</select>`;
    } else {
      const text = v == null ? "" : Array.isArray(v) ? v.join(", ") : String(v);
      input = `<input class="st-input" id="${id}" ${k.kind === "number" ? 'type="number" step="any" min="0"' : 'type="text"'} ` +
        `value="${esc(text)}" placeholder="default" autocomplete="off">`;
    }
    return `<label for="${id}" title="${esc(k.help)}">${esc(k.help)}<code>${esc(k.key)}</code></label>${input}`;
  }).join("");
  $("cfg-card").hidden = false;
}
function configValue(k, el) {
  const s = el.value.trim();
  if (s === "") return null;
  if (k.kind === "bool") return s === "true";
  if (k.kind === "number") return Number(s);
  return s;                                         // enum, or names (the server splits them at commas)
}
$("cfg-save").addEventListener("click", async () => {
  const set = {};
  cfgKeys.forEach((k, i) => {
    const v = configValue(k, $(`cfg-${i}`));
    const old = Array.isArray(k.value) ? k.value.join(", ") : k.value;
    if (JSON.stringify(v) !== JSON.stringify(old ?? null)) set[k.key] = v;
  });
  if (!Object.keys(set).length) { $("cfg-msg").textContent = "Nothing changed."; return; }
  try {
    const r = await fetch("config", {method: "POST", headers: headers(true), body: JSON.stringify({set})});
    const b = await r.json();
    if (!r.ok) throw new Error((b.error || {}).message || `HTTP ${r.status}`);
    $("cfg-msg").textContent = b.changed.length
      ? `Saved (${b.changed.join(", ")}); the earlier file is ${b.file}.bak. Start the model again to use it.` : "Nothing changed.";
    loadConfig();
  } catch (e) {
    $("cfg-msg").textContent = "";
    toast("error", "Not saved", String(e.message || e), 6000);
  }
});

// ------------------------------------------------------------------ language (serve/web/i18n.js)
// The user's own choice, kept in this browser: English until they pick another. /?lang=de shows one for this visit only.
const urlLang = new URLSearchParams(location.search).get("lang");
$("lang").innerHTML = StrataI18n.LANGUAGES.map(([code, name]) => `<option value="${esc(code)}">${esc(name)}</option>`).join("");
function showLanguage() {
  $("lang").value = StrataI18n.lang;
  if (lastMetrics) render(lastMetrics);
  loadModels();                                         // "unavailable" in the model list
}
$("lang").onchange = async () => {
  store.set("lang", $("lang").value);
  await StrataI18n.setLanguage($("lang").value);
  showLanguage();
};

// ------------------------------------------------------------------ floating viewport-clamped tooltip
(function initFloatingTip() {
  if (typeof document === "undefined" || !document.body) return;
  const tip = document.createElement("div");
  tip.id = "st-tip";
  tip.className = "st-tip";
  tip.setAttribute("role", "tooltip");
  tip.dataset.open = "false";
  document.body.appendChild(tip);
  let active = null, hideTimer = null;
  const clearHide = () => { if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; } };
  const place = (target) => {
    const text = target && target.getAttribute("data-tip");
    if (!text) { hide(); return; }
    clearHide();
    tip.textContent = text;
    tip.dataset.open = "true";
    const r = target.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return;
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    const pad = 8;
    const visible = (el) => {
      if (!el) return false;
      const b = el.getBoundingClientRect();
      return b.width > 0 || b.height > 0;
    };
    const ccCard = target.closest && target.closest("#cc-card");
    const hlKey = target.getAttribute("data-hl");
    const hlScope = target.closest && target.closest(".hl-scope");
    let anchorEl = target;
    if (target.closest && (target.closest(".mem-seg") || target.closest(".ctx-slot__bar") || target.closest(".ctx-mini-slot"))) {
      // Hovering a specific horizontal bar segment or slot gauge/bar: anchor right above it.
      anchorEl = target.closest(".ctx-mini-slot") || target;
    } else if (target.closest && target.closest(".mem-waffle__cell")) {
      anchorEl = target.closest(".mem-waffle") || target;
    } else if (ccCard) {
      const ccBar = ccCard.querySelector(".mem-stack");
      anchorEl = visible(ccBar) ? ccBar : target;
    } else if (hlScope && hlKey && target.closest && target.closest(".tier-list, .ctx-legend")) {
      // Hovering a legend list row: anchor over its matching visible bar segment, else visible gauge/grid.
      const seg = Array.from(hlScope.querySelectorAll(`.mem-seg[data-hl="${hlKey}"]`)).find(visible);
      if (seg) {
        anchorEl = seg;
      } else {
        const g = Array.from(hlScope.querySelectorAll(".mem-waffle, .ctx-gauge, .mem-stack, .ctx-slots-grid")).find(visible);
        anchorEl = g || target;
      }
    } else if (target.closest && target.closest(".gauge-card, .ctx-card, .disk-card")) {
      const card = target.closest(".gauge-card, .ctx-card, .disk-card");
      const g = Array.from(card.querySelectorAll(".mem-waffle, .ctx-gauge, .mem-stack")).find(visible);
      anchorEl = g || target;
    }
    if (!visible(anchorEl)) anchorEl = target;
    const ar = anchorEl.getBoundingClientRect();
    let left = ar.left + ar.width / 2 - tw / 2;
    left = Math.max(pad, Math.min(window.innerWidth - tw - pad, left));
    let top = ar.top - th - 6;
    if (top < pad) top = Math.min(window.innerHeight - th - pad, ar.bottom + 8);
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  };
  const hide = () => { clearHide(); active = null; tip.dataset.open = "false"; };
  const scheduleHide = () => {
    clearHide();
    hideTimer = setTimeout(() => {
      if (active && document.contains(active) && active.matches && active.matches(":hover")) return;
      hide();
    }, 150);
  };
  document.addEventListener("pointerover", (e) => {
    const t = e.target.closest && e.target.closest("[data-tip]");
    if (!t) { scheduleHide(); return; }
    clearHide();
    if (t === active && tip.dataset.open === "true") return;
    active = t;
    place(t);
  });
  document.addEventListener("pointerout", (e) => {
    const to = e.relatedTarget;
    if (to && to.closest && to.closest("[data-tip]")) return;
    scheduleHide();
  });
  document.addEventListener("focusin", (e) => {
    const t = e.target.closest && e.target.closest("[data-tip]");
    if (t) { active = t; place(t); }
  });
  document.addEventListener("focusout", hide);
  window.addEventListener("scroll", hide, {passive: true});
  window.addEventListener("resize", hide);
})();

// ------------------------------------------------------------------ start
async function start() {
  await StrataI18n.setLanguage(urlLang || store.get("lang", "en"));
  $("lang").value = StrataI18n.lang;
  loadHealth().then(loadMcp);
  loadModels();
  showTab(location.hash.slice(1) || "monitor");
  poll();
  requestAnimationFrame(fitHeader);
}
start();

// ------------------------------------------------------------------ images (POST /v1/images/generations)
$("img-form").onsubmit = async (ev) => {
  ev.preventDefault();
  const prompt = $("img-prompt").value.trim();
  if (!prompt) return;
  const body = {prompt, size: $("img-size").value, response_format: "b64_json"};
  if ($("img-seed").value !== "") body.seed = Number($("img-seed").value);
  imageBusy = true;
  $("img-go").disabled = true;
  paintLive();
  const t0 = performance.now();
  $("img-hint").textContent = "Generating\u2026 (a minute or more on a small GPU)";
  try {
    const r = await fetch("v1/images/generations", {method: "POST", headers: headers(true), body: JSON.stringify(body)});
    const j = await r.json();
    if (!r.ok) throw new Error((j.error && j.error.message) || r.statusText);
    for (const d of j.data) {
      const fig = document.createElement("figure");
      const img = document.createElement("img");
      img.src = "data:image/png;base64," + d.b64_json;
      img.alt = prompt;
      const cap = document.createElement("figcaption");
      cap.textContent = `${j.size}, seed ${d.seed}, ${((performance.now() - t0) / 1000).toFixed(0)} s: ${prompt}`;
      fig.append(img, cap);
      $("img-results").prepend(fig);
    }
    $("img-hint").textContent = "Done. Right-click an image to save it.";
  } catch (e) {
    $("img-hint").textContent = "";
    toast("error", "No image", String(e.message || e), 8000);
  } finally {
    imageBusy = false;
    $("img-go").disabled = false;
    paintLive();
  }
};

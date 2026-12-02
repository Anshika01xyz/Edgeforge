// EdgeForge frontend: plain JavaScript, no external dependencies.
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const CAUSES = {
  no_detection: "No detection",
  track_lost: "Track lost",
  stale_estimate: "Stale estimate",
  controller_fallback: "Fallback without braking",
  braking_too_late: "Braking too late",
  no_brake: "No braking",
  crash: "Crashed",
  timeout: "Timed out",
  exception: "Unhandled exception",
  invalid_result: "Invalid result",
};
const VERSION_COLORS = { v1: "#f87171", v2: "#fbbf24", v3: "#34d399" };

const state = {
  meta: null,
  runId: null,
  run: null,
  clusters: [],
  failures: [],
  replay: { scenario: null, trace: [], result: null, frame: 0, playing: false, timer: null },
};

async function api(path, options = {}) {
  const res = await fetch(path, { headers: { "Content-Type": "application/json" }, ...options });
  let data = {};
  try { data = await res.json(); } catch (_) { /* empty body */ }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
const post = (path, body) => api(path, { method: "POST", body: JSON.stringify(body) });
const fmtPct = (x) => (x == null ? "—" : `${(x * 100).toFixed(1)}%`);
const stat = (label, value) => `<div class="stat"><div class="v">${esc(value)}</div><div class="l">${esc(label)}</div></div>`;
const causeName = (c) => CAUSES[c] || c || "—";

let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 3500);
}

function showTab(name) {
  $$("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  $$(".tab").forEach((s) => s.classList.toggle("active", s.id === name));
  if (name === "riskmap") renderRiskMap();
  if (name === "regression") loadSuite();
  if (name === "projects") loadProjects();
}

// ------------------------------------------------------------ startup
async function init() {
  state.meta = await api("/api/meta");

  const opts = state.meta.numeric.map((k) => `<option value="${k}">${esc(state.meta.params[k].label)}</option>`).join("");
  $("#riskX").innerHTML = opts;
  $("#riskY").innerHTML = opts;
  $("#riskX").value = "visibility";
  $("#riskY").value = "network_delay_ms";

  $$("#tabs button").forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));
  $("#projForm").onsubmit = uploadProject;
  $("#campForm").onsubmit = runCampaign;
  $("#runSelect").onchange = (e) => selectRun(Number(e.target.value));
  $("#riskX").onchange = renderRiskMap;
  $("#riskY").onchange = renderRiskMap;
  $("#riskBins").onchange = renderRiskMap;
  $("#replaySelect").onchange = (e) => {
    const f = state.failures[Number(e.target.value)];
    state.replay.scenario = f ? f.minimal : null;
    loadReplay();
  };
  $("#replayTarget").onchange = loadReplay;
  $("#playBtn").onclick = togglePlay;
  $("#scrub").oninput = (e) => {
    state.replay.frame = Number(e.target.value);
    drawReplay();
  };
  $("#addRunFailures").onclick = addRunFailures;
  $("#checkBtn").onclick = runCheck;
  $("#cmpBtn").onclick = runCompare;

  refreshTargetSelects();
  drawReplay();
  await loadProjects();
  await loadRuns();
  await loadPerformance();
}

function targetOptions(selected) {
  return state.meta.targets
    .map((t) => `<option value="${esc(t.key)}" ${t.key === selected ? "selected" : ""}>${esc(t.label)}</option>`)
    .join("");
}

function refreshTargetSelects() {
  const projects = state.meta.targets.filter((t) => t.kind === "project");
  const defaultCamp = projects.length ? projects[projects.length - 1].key : "builtin:v1.1";
  const keep = (sel, fallback) => {
    const el = $(sel);
    const current = el.value;
    const valid = state.meta.targets.some((t) => t.key === current);
    el.innerHTML = targetOptions(valid ? current : fallback);
  };
  keep("#campTarget", defaultCamp);
  keep("#replayTarget", defaultCamp);
  keep("#checkTarget", projects.length ? projects[projects.length - 1].key : "builtin:v1.2");
  keep("#cmpA", projects.length > 1 ? projects[0].key : "builtin:v1.0");
  keep("#cmpB", projects.length > 1 ? projects[projects.length - 1].key : "builtin:v1.2");
}

async function refreshMeta() {
  state.meta = await api("/api/meta");
  refreshTargetSelects();
}

// ------------------------------------------------------------ projects
async function loadProjects() {
  await refreshMeta();
  const projects = await api("/api/projects");
  const el = $("#projectList");
  if (!projects.length) {
    el.innerHTML = '<p class="muted">No projects uploaded yet.</p>';
    return;
  }
  el.innerHTML = `
    <table>
      <thead><tr><th>Project</th><th>Version</th><th>Uploaded</th><th></th></tr></thead>
      <tbody>${projects.map((p) => `
        <tr>
          <td>${esc(p.name)}</td>
          <td>${esc(p.label)}</td>
          <td>${new Date(p.created_at * 1000).toLocaleString()}</td>
          <td>
            <button class="ghost" data-use="project:${p.id}">Test in campaign</button>
            <button class="ghost danger" data-del="${p.id}">Delete</button>
          </td>
        </tr>`).join("")}
      </tbody>
    </table>`;
  el.querySelectorAll("[data-use]").forEach((b) => {
    b.onclick = () => {
      $("#campTarget").value = b.dataset.use;
      showTab("dashboard");
    };
  });
  el.querySelectorAll("[data-del]").forEach((b) => {
    b.onclick = async () => {
      if (!confirm("Remove this project from EdgeForge? Uploaded copies are deleted. A linked folder is left untouched.")) return;
      await api(`/api/projects/${b.dataset.del}`, { method: "DELETE" });
      toast("Project deleted");
      await loadProjects();
    };
  });
}

async function uploadProject(e) {
  e.preventDefault();
  const file = $("#projFile").files[0];
  if (!file) return toast("Choose a zip file first");
  const fd = new FormData();
  fd.append("file", file);
  fd.append("name", $("#projName").value);
  fd.append("label", $("#projLabel").value);
  $("#uploadBtn").disabled = true;
  $("#projStatus").textContent = "Uploading and running a first check… this can take a few seconds.";
  try {
    const res = await fetch("/api/projects", { method: "POST", body: fd });
    let data = {};
    try { data = await res.json(); } catch (_) { /* server sent a non-JSON page */ }
    if (!res.ok) throw new Error(data.error || `The server returned HTTP ${res.status}. Check the terminal running EdgeForge for details.`);
    const c = data.check;
    $("#projStatus").textContent = c.failed
      ? `Uploaded. The first check ran, and the nominal scenario reported a failure (${causeName(c.cause)}). That is useful information: run a campaign to see more.`
      : "Uploaded and the first check passed. You can now test it in a campaign.";
    if (data.warning) $("#projStatus").textContent += " WARNING: " + data.warning;
    toast(`Uploaded ${data.name} (${data.label})`);
    $("#projForm").reset();
    await loadProjects();
  } catch (err) {
    $("#projStatus").textContent = "Error: " + err.message;
  } finally {
    $("#uploadBtn").disabled = false;
  }
}

// ------------------------------------------------------------ campaigns & runs
async function runCampaign(e) {
  e.preventDefault();
  const btn = $("#runBtn");
  btn.disabled = true;
  $("#campStatus").textContent = "Running campaign… this takes longer for big projects. Keep this tab open.";
  try {
    const run = await post("/api/campaigns", {
      name: $("#campName").value,
      target: $("#campTarget").value,
      strategy: $("#campStrategy").value,
      budget: Number($("#campBudget").value),
      seed: Number($("#campSeed").value),
    });
    $("#campStatus").textContent = `Done: ${run.evaluated} scenarios, ${run.failures} failures.`;
    await loadRuns(run.id);
    await loadPerformance();
    toast(`Campaign #${run.id} complete`);
  } catch (err) {
    $("#campStatus").textContent = "Error: " + err.message;
  } finally {
    btn.disabled = false;
  }
}

async function loadRuns(selectId) {
  const runs = await api("/api/runs");
  const sel = $("#runSelect");
  if (!runs.length) {
    sel.innerHTML = '<option value="">No runs yet</option>';
    state.runId = null;
    renderEmpty();
    return;
  }
  sel.innerHTML = runs
    .map((r) => `<option value="${r.id}">#${r.id} · ${esc(r.name)} · ${esc(r.version)} · ${fmtPct(r.pass_rate)} pass</option>`)
    .join("");
  await selectRun(selectId || runs[0].id);
}

async function selectRun(id) {
  state.runId = id;
  $("#runSelect").value = id;
  const [run, clusters, failures, insights] = await Promise.all([
    api(`/api/runs/${id}`),
    api(`/api/runs/${id}/clusters`),
    api(`/api/runs/${id}/failures`),
    api(`/api/runs/${id}/insights`),
  ]);
  state.run = run;
  state.clusters = clusters;
  state.failures = failures;
  renderSummary();
  renderInsights(insights);
  renderClusters();
  renderFailureTable();
  fillReplaySelect();
  renderRiskMap();
}

function renderEmpty() {
  $("#summary").innerHTML = '<p class="muted">Run a campaign to get started.</p>';
  $("#insights").innerHTML = "";
  $("#clusters").innerHTML = '<p class="muted">No runs yet.</p>';
  $("#failureTable").innerHTML = "";
  $("#heatGrid").innerHTML = "";
  $("#heatTitle").textContent = "";
}

function renderSummary() {
  const r = state.run;
  $("#summary").innerHTML = [
    stat("Scenarios tested", r.evaluated),
    stat("Failures", r.failures),
    stat("Pass rate", fmtPct(r.pass_rate)),
    stat("Failure clusters", state.clusters.length),
    stat("Version tested", r.version),
    stat("Strategy", r.strategy),
    stat("Duration", `${(r.duration_ms / 1000).toFixed(1)} s`),
  ].join("");
}

function renderInsights(ins) {
  const el = $("#insights");
  if (!ins.items.length) {
    el.innerHTML = `<p class="muted">No strong failure conditions in this run. Baseline failure rate: ${fmtPct(ins.baseline)}.</p>`;
    return;
  }
  el.innerHTML = `
    <p class="muted">Baseline failure rate ${fmtPct(ins.baseline)}. These ranges fail noticeably more often:</p>
    <table>
      <thead><tr><th>Condition</th><th>Range</th><th>Failure rate</th><th>Lift</th><th>Scenarios</th></tr></thead>
      <tbody>${ins.items.map((i) => `
        <tr>
          <td>${esc(i.label)}</td><td>${esc(i.bin)}</td>
          <td>${fmtPct(i.rate)}</td><td>${i.lift ?? "—"}×</td><td>${i.count}</td>
        </tr>`).join("")}
      </tbody>
    </table>`;
}

async function loadPerformance() {
  const data = await api("/api/performance");
  drawPerformance(data.runs);
}

// ------------------------------------------------------------ failures & clusters
function renderClusters() {
  const el = $("#clusters");
  if (!state.clusters.length) {
    el.innerHTML = '<div class="card"><p class="muted">No failures in this run.</p></div>';
    return;
  }
  el.innerHTML = state.clusters.map((c, i) => `
    <div class="card cluster">
      <div class="row between">
        <span class="badge">${esc(causeName(c.cause))}</span>
        <strong>${c.count} failures · ${(c.share * 100).toFixed(0)}% of failures</strong>
      </div>
      <div class="tags">${c.conditions.map((x) => `<span class="tag">${esc(x)}</span>`).join("") || '<span class="tag">default conditions</span>'}</div>
      <p>${esc(c.explanation)}</p>
      ${c.note ? `<p class="note">Project message: ${esc(c.note)}</p>` : ""}
      <div class="row">
        <button class="ghost" data-replay-cluster="${i}">Replay representative</button>
        <button class="ghost" data-suite-cluster="${i}">Add to regression suite</button>
      </div>
    </div>`).join("");

  el.querySelectorAll("[data-replay-cluster]").forEach((b) => {
    b.onclick = () => openReplay(state.clusters[Number(b.dataset.replayCluster)].representative, state.run.target);
  });
  el.querySelectorAll("[data-suite-cluster]").forEach((b) => {
    b.onclick = async () => {
      const c = state.clusters[Number(b.dataset.suiteCluster)];
      const r = await post("/api/suite", {
        scenario: c.representative, target: state.run.target, cause: c.cause, note: "from cluster",
      });
      toast(r.added ? "Added to regression suite" : "Already in the regression suite");
    };
  });
}

function renderFailureTable() {
  const el = $("#failureTable");
  if (!state.failures.length) {
    el.innerHTML = '<p class="muted">No failing scenarios in this run.</p>';
    return;
  }
  const shown = state.failures.slice(0, 200);
  el.innerHTML = `
    <table>
      <thead><tr><th>#</th><th>Cause</th><th>Conditions</th><th>Latency</th><th>Dropped frames</th><th></th></tr></thead>
      <tbody>${shown.map((f, i) => `
        <tr>
          <td>${i + 1}</td>
          <td>${esc(causeName(f.cause))}</td>
          <td>${f.conditions.map(esc).join(", ") || "default"}</td>
          <td>${f.latency_ms ?? "—"}${f.latency_ms == null ? "" : " ms"}</td>
          <td>${f.dropped}</td>
          <td><button class="ghost" data-fail="${i}">Replay</button></td>
        </tr>`).join("")}
      </tbody>
    </table>
    ${state.failures.length > 200 ? `<p class="muted">Showing the first 200 of ${state.failures.length}.</p>` : ""}`;
  el.querySelectorAll("[data-fail]").forEach((b) => {
    b.onclick = () => openReplay(state.failures[Number(b.dataset.fail)].minimal, state.run.target);
  });
}

// ------------------------------------------------------------ risk map
function heatColor(rate) {
  return `hsl(${Math.round(120 * (1 - rate))} 70% 50%)`;
}

async function renderRiskMap() {
  if (!state.runId) return;
  const x = $("#riskX").value;
  const y = $("#riskY").value;
  const bins = $("#riskBins").value;
  const data = await api(`/api/runs/${state.runId}/riskmap?x=${x}&y=${y}&bins=${bins}`);
  const n = data.cells.length;
  const fmtEdge = (v) => Math.round(v * 100) / 100;
  let html = "";
  for (let r = n - 1; r >= 0; r--) {
    html += `<div class="axis">${fmtEdge(data.y.edges[r])}–${fmtEdge(data.y.edges[r + 1])}</div>`;
    for (let c = 0; c < n; c++) {
      const rate = data.cells[r][c];
      const cnt = data.counts[r][c];
      const title = `${data.x.label} ${fmtEdge(data.x.edges[c])}–${fmtEdge(data.x.edges[c + 1])}; ` +
        `${data.y.label} ${fmtEdge(data.y.edges[r])}–${fmtEdge(data.y.edges[r + 1])}. ` +
        (rate == null ? "No scenarios" : `Failure rate ${fmtPct(rate)} (${cnt} scenarios)`);
      html += `<div class="cell" title="${esc(title)}" style="background:${rate == null ? "#262c3a" : heatColor(rate)}">${rate == null ? "" : Math.round(rate * 100)}</div>`;
    }
  }
  html += "<div></div>";
  html += data.x.edges.slice(0, n).map((e, i) => `<div class="axis" style="text-align:center">${fmtEdge(e)}–${fmtEdge(data.x.edges[i + 1])}</div>`).join("");
  $("#heatGrid").style.gridTemplateColumns = `110px repeat(${n}, 1fr)`;
  $("#heatGrid").innerHTML = html;
  $("#heatTitle").textContent = `Failure rate by ${data.x.label} (x) and ${data.y.label} (y)`;
}

// ------------------------------------------------------------ replay
function fillReplaySelect() {
  const sel = $("#replaySelect");
  if (!state.failures.length) {
    sel.innerHTML = '<option value="">No failures in this run</option>';
    state.replay.scenario = null;
    drawReplay();
    return;
  }
  sel.innerHTML = state.failures
    .slice(0, 300)
    .map((f, i) => `<option value="${i}">#${i + 1} · ${esc(causeName(f.cause))} · ${esc(f.conditions.join(", ") || "default")}</option>`)
    .join("");
  sel.value = "0";
  state.replay.scenario = state.failures[0].minimal;
  $("#replayTarget").value = state.run.target;
  loadReplay();
}

function openReplay(scenario, target) {
  showTab("replay");
  if (target && state.meta.targets.some((t) => t.key === target)) $("#replayTarget").value = target;
  state.replay.scenario = scenario;
  loadReplay();
}

async function loadReplay() {
  const r = state.replay;
  if (!r.scenario) {
    drawReplay();
    return;
  }
  const res = await post("/api/replay", { scenario: r.scenario, target: $("#replayTarget").value });
  r.trace = res.trace || [];
  r.result = res;
  r.frame = 0;
  $("#scrub").max = Math.max(0, r.trace.length - 1);
  $("#scrub").value = 0;
  $("#playBtn").disabled = r.trace.length === 0;
  if (r.playing) togglePlay();
  renderReplayInfo();
  drawReplay();
}

function renderReplayInfo() {
  const { result, scenario } = state.replay;
  const rows = Object.entries(scenario).map(([k, v]) => {
    const p = state.meta.params[k];
    const shown = typeof v === "boolean" ? (v ? "yes" : "no") : v;
    return `<tr><td>${esc(p ? p.label : k)}</td><td>${esc(shown)}</td></tr>`;
  }).join("");
  const details = result.details ? `<h4>Details from the project</h4><pre>${esc(JSON.stringify(result.details, null, 2))}</pre>` : "";
  $("#replayInfo").innerHTML = `
    <p><strong>${esc(result.version)}</strong> · outcome: <span class="${result.failed ? "bad" : "ok"}">${result.failed ? "FAILED" : "passed"}</span>
      ${result.cause ? ` · cause: ${esc(causeName(result.cause))}` : ""}</p>
    ${result.note ? `<p class="note">Message: ${esc(result.note)}</p>` : ""}
    ${result.latency_ms != null ? `<p class="muted">Perception latency ${result.latency_ms} ms · first detection ${result.detect_time ?? "never"} s ·
      braking starts ${result.brake_time ?? "never"} s · dropped frames ${result.dropped_frames}</p>` : ""}
    ${details}
    <h4>Conditions</h4>
    <table><tbody>${rows}</tbody></table>`;
}

function drawReplay() {
  const canvas = $("#road");
  const ctx = canvas.getContext("2d");
  const W = canvas.width;
  const H = canvas.height;
  ctx.fillStyle = "#1b202b";
  ctx.fillRect(0, 0, W, H);
  const r = state.replay;
  ctx.fillStyle = "#8b93a7";
  ctx.font = "15px system-ui";
  if (!r.scenario) {
    ctx.fillText("No scenario selected", 24, H / 2);
    return;
  }
  if (!r.trace.length) {
    ctx.fillText("This project did not return a timeline. The outcome and details are shown below.", 24, H / 2);
    return;
  }
  const sc = r.scenario;
  const xMin = -5;
  const xMax = sc.ped_distance + 10;
  const px = (x) => 40 + ((x - xMin) / (xMax - xMin)) * (W - 80);
  const py = (y) => 30 + ((y + 8) / 16) * (H - 60);

  ctx.fillStyle = "#2a3140";
  ctx.fillRect(0, py(2), W, py(-2) - py(2));
  ctx.strokeStyle = "#3d4658";
  ctx.setLineDash([12, 10]);
  ctx.beginPath(); ctx.moveTo(0, py(0)); ctx.lineTo(W, py(0)); ctx.stroke();
  ctx.setLineDash([]);

  ctx.strokeStyle = "#4b5468";
  ctx.setLineDash([4, 4]);
  ctx.beginPath(); ctx.moveTo(px(sc.ped_distance), py(-8)); ctx.lineTo(px(sc.ped_distance), py(8)); ctx.stroke();
  ctx.setLineDash([]);

  const f = r.trace[Math.min(r.frame, r.trace.length - 1)];
  const ex = Math.min(W - 30, px(f.ego_x));
  ctx.fillStyle = f.braking ? "#ef4444" : "#38bdf8";
  ctx.fillRect(ex - 22, py(0) - 9, 44, 18);
  ctx.fillStyle = "#e5e9f2";
  ctx.font = "11px system-ui";
  ctx.fillText("ego", ex - 10, py(0) + 28);

  ctx.beginPath();
  ctx.arc(px(sc.ped_distance), py(f.ped_y), 7, 0, 2 * Math.PI);
  ctx.fillStyle = "#f59e0b";
  ctx.fill();

  ctx.fillStyle = "#e5e9f2";
  ctx.font = "14px system-ui";
  ctx.fillText(
    `t = ${f.t.toFixed(2)} s   speed ${f.ego_v.toFixed(1)} m/s   ${f.braking ? "BRAKING" : "cruising"}   track ${f.track ? "OK" : "lost / none"}`,
    16, 20,
  );
  if (r.result && r.result.failed && r.frame >= r.trace.length - 1) {
    ctx.fillStyle = "#f87171";
    ctx.font = "bold 22px system-ui";
    ctx.fillText("COLLISION", W / 2 - 60, H - 12);
  }
}

function togglePlay() {
  const r = state.replay;
  if (!r.trace.length) return;
  r.playing = !r.playing;
  $("#playBtn").textContent = r.playing ? "Pause" : "Play";
  clearInterval(r.timer);
  if (r.playing) {
    if (r.frame >= r.trace.length - 1) r.frame = 0;
    r.timer = setInterval(() => {
      if (r.frame >= r.trace.length - 1) {
        togglePlay();
        return;
      }
      r.frame += 1;
      $("#scrub").value = r.frame;
      drawReplay();
    }, 60);
  }
}

// ------------------------------------------------------------ performance chart
function drawPerformance(runs) {
  const canvas = $("#perfChart");
  const ctx = canvas.getContext("2d");
  const W = canvas.width;
  const H = canvas.height;
  ctx.fillStyle = "#1b202b";
  ctx.fillRect(0, 0, W, H);
  const pts = runs.filter((r) => r.pass_rate != null);
  if (!pts.length) {
    ctx.fillStyle = "#8b93a7";
    ctx.font = "15px system-ui";
    ctx.fillText("Run campaigns to see performance over time", 24, H / 2);
    return;
  }
  const pad = 40;
  ctx.font = "12px system-ui";
  ctx.strokeStyle = "#2d3646";
  ctx.fillStyle = "#8b93a7";
  for (let i = 0; i <= 4; i++) {
    const y = pad + ((H - 2 * pad) * i) / 4;
    ctx.beginPath(); ctx.moveTo(pad, y); ctx.lineTo(W - pad, y); ctx.stroke();
    ctx.fillText(`${100 - 25 * i}%`, 4, y + 4);
  }
  const xs = (i) => (pts.length === 1 ? W / 2 : pad + ((W - 2 * pad) * i) / (pts.length - 1));
  const ys = (v) => pad + (H - 2 * pad) * (1 - v);

  ctx.strokeStyle = "#38bdf8";
  ctx.lineWidth = 2;
  ctx.beginPath();
  pts.forEach((p, i) => (i ? ctx.lineTo(xs(i), ys(p.pass_rate)) : ctx.moveTo(xs(i), ys(p.pass_rate))));
  ctx.stroke();
  ctx.lineWidth = 1;
  pts.forEach((p, i) => {
    ctx.beginPath();
    ctx.arc(xs(i), ys(p.pass_rate), 6, 0, 2 * Math.PI);
    ctx.fillStyle = "#38bdf8";
    ctx.fill();
    ctx.fillStyle = "#8b93a7";
    ctx.fillText(`#${p.id}`, xs(i) - 8, H - 12);
  });
  ctx.fillStyle = "#8b93a7";
  ctx.fillText("Each point is one campaign, labelled by run number", pad, pad - 14);
}

// ------------------------------------------------------------ regression suite
async function loadSuite() {
  const items = await api("/api/suite");
  $("#suiteCount").textContent = `(${items.length} scenarios)`;
  const el = $("#suiteTable");
  if (!items.length) {
    el.innerHTML = '<p class="muted">The suite is empty. Add failures from a campaign, or use "Add to regression suite" on a cluster.</p>';
    return;
  }
  el.innerHTML = `
    <table>
      <thead><tr><th>ID</th><th>Cause</th><th>Found in</th><th>Conditions</th><th></th></tr></thead>
      <tbody>${items.slice(0, 300).map((it) => `
        <tr>
          <td>${esc(it.scenario_id)}</td>
          <td>${esc(causeName(it.cause))}</td>
          <td>${esc(it.source_version)}</td>
          <td>${it.conditions.map(esc).join(", ") || "default"}</td>
          <td>
            <button class="ghost" data-open="${it.id}">Replay</button>
            <button class="ghost danger" data-del="${it.id}">Remove</button>
          </td>
        </tr>`).join("")}
      </tbody>
    </table>
    ${items.length > 300 ? `<p class="muted">Showing 300 of ${items.length}. Download the pytest file for all of them.</p>` : ""}`;
  el.querySelectorAll("[data-del]").forEach((b) => {
    b.onclick = async () => {
      await api(`/api/suite/${b.dataset.del}`, { method: "DELETE" });
      loadSuite();
    };
  });
  el.querySelectorAll("[data-open]").forEach((b) => {
    b.onclick = () => {
      const it = items.find((i) => String(i.id) === b.dataset.open);
      if (it) openReplay(it.scenario, null);
    };
  });
}

async function addRunFailures() {
  if (!state.runId) return toast("No active run");
  const r = await post("/api/suite", { run_id: state.runId });
  toast(`Added ${r.added} new scenarios to the regression suite`);
  loadSuite();
}

async function runCheck() {
  const target = $("#checkTarget").value;
  const r = await post("/api/suite/check", { target });
  if (!r.total) {
    $("#checkResult").innerHTML = '<p class="muted">The suite is empty.</p>';
    return;
  }
  const failing = r.details.filter((d) => d.failed);
  $("#checkResult").innerHTML = `
    <div class="stats" style="margin-top:12px">
      ${stat(`${r.version} pass rate`, fmtPct(r.pass_rate))}
      ${stat("Passing", r.total - r.failed)}
      ${stat("Failing", r.failed)}
    </div>
    ${failing.length
      ? `<h4 class="bad">Still failing (${failing.length})</h4><ul>${failing.slice(0, 50).map((d) =>
          `<li>${esc(d.scenario_id)}: ${esc(causeName(d.cause))}</li>`).join("")}</ul>`
      : '<p class="ok">Every scenario in the suite passes on this version.</p>'}`;
}

async function runCompare() {
  const r = await post("/api/compare", { a: $("#cmpA").value, b: $("#cmpB").value });
  if (!r.total) {
    $("#cmpResult").innerHTML = '<p class="muted">The suite is empty.</p>';
    return;
  }
  const section = (title, arr, cls) => arr.length
    ? `<h4 class="${cls}">${esc(title)} (${arr.length})</h4><ul>${arr.slice(0, 50).map((e) =>
        `<li>${esc(e.scenario_id)}: ${esc(causeName(e.cause_a) || "pass")} → ${esc(causeName(e.cause_b) || "pass")}</li>`).join("")}</ul>`
    : "";
  $("#cmpResult").innerHTML = `
    <div class="stats" style="margin-top:12px">
      ${stat(`${r.label_a} pass rate`, fmtPct(r.pass_rate_a))}
      ${stat(`${r.label_b} pass rate`, fmtPct(r.pass_rate_b))}
      ${stat("Fixed", r.summary.fixed)}
      ${stat("Regressed", r.summary.regressed)}
    </div>
    ${section(`Fixed in ${r.label_b}`, r.categories.fixed, "ok")}
    ${section(`Regressed in ${r.label_b}`, r.categories.regressed, "bad")}
    ${section("Still failing in both", r.categories.still_failing, "muted")}`;
}

// init() is started by features.js

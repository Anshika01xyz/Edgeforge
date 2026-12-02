// EdgeForge feature layer. Loaded after app.js: it extends and replaces some of its functions.
(() => {
  const cv = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const tip = $("#tip");
  const showTip = (e, html) => {
    tip.innerHTML = html; tip.style.display = "block";
    tip.style.left = Math.min(e.clientX + 14, innerWidth - 230) + "px"; tip.style.top = e.clientY + 14 + "px";
  };
  const hideTip = () => (tip.style.display = "none");
  const PALETTE = ["#c8372d", "#a96a0c", "#7c5cc4", "#0e7c86", "#2f6fd1", "#8a8f98"];
  const causeIdx = {};
  const causeColor = (c) => PALETTE[(causeIdx[c] ??= Object.keys(causeIdx).length) % PALETTE.length];
  const rnd = (v) => Math.round(v * 100) / 100;
  state.runs = []; state.suite = []; state.perfPts = [];
  state.fail = { cause: null, q: "", key: "idx", dir: 1 };

  // ---------------------------------------------------------- theme and routing
  function applyTheme(t) {
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem("ef-theme", t); } catch (_) { /* private mode */ }
    drawReplay();
    if (state.perf) drawPerformance(state.perf);
  }
  const _showTab = window.showTab;
  window.showTab = (name) => { _showTab(name); history.replaceState(null, "", "#" + name); };

  const _upload = window.uploadProject;
  window.uploadProject = async function (e) {
    e.preventDefault();
    const before = (await api("/api/projects")).length;
    await _upload(e);
    const ps = await api("/api/projects");
    if (ps.length > before) $("#campTarget").value = "project:" + Math.max(...ps.map((p) => p.id));
  };

  // ---------------------------------------------------------- runs
  window.loadRuns = async function (selectId) {
    const runs = await api("/api/runs");
    state.runs = runs;
    const sel = $("#runSelect");
    if (!runs.length) {
      sel.innerHTML = '<option value="">No runs yet</option>';
      Object.assign(state, { runId: null, run: null, failures: [], clusters: [] });
      $("#cnt-failures").textContent = "";
      $("#causeBar").innerHTML = "";
      renderEmpty(); renderFailureTable(); fillReplaySelect();
      return;
    }
    sel.innerHTML = runs.map((r) => `<option value="${r.id}">#${r.id} · ${esc(r.name)} · ${esc(r.version)} · ${fmtPct(r.pass_rate)} pass</option>`).join("");
    let saved = null;
    try { saved = localStorage.getItem("ef-run"); } catch (_) { /* ignore */ }
    await selectRun(selectId || (runs.some((r) => String(r.id) === saved) ? Number(saved) : runs[0].id));
  };
  const _selectRun = window.selectRun;
  window.selectRun = async (id) => {
    await _selectRun(id);
    $("#cnt-failures").textContent = state.failures.length || "";
    $("#exportCsv").href = `/api/runs/${id}/export?format=csv`;
    $("#exportJson").href = `/api/runs/${id}/export?format=json`;
    try { localStorage.setItem("ef-run", id); } catch (_) { /* ignore */ }
  };
  window.runCampaign = async function (e) {
    e.preventDefault();
    const btn = $("#runBtn"), st = $("#campStatus"), t0 = Date.now();
    btn.disabled = true;
    const tick = () => (st.textContent = `Running campaign… ${Math.round((Date.now() - t0) / 1000)} s elapsed. Keep this tab open.`);
    tick();
    const iv = setInterval(tick, 1000);
    try {
      const run = await post("/api/campaigns", {
        name: $("#campName").value, target: $("#campTarget").value, strategy: $("#campStrategy").value,
        budget: Number($("#campBudget").value), seed: Number($("#campSeed").value),
      });
      st.textContent = `Done: ${run.evaluated} scenarios, ${run.failures} failures.` + (run.warning ? " WARNING: " + run.warning : "");
      await loadRuns(run.id);
      await loadPerformance();
      toast(`Campaign #${run.id} complete`);
    } catch (err) { st.textContent = "Error: " + err.message; } finally { clearInterval(iv); btn.disabled = false; }
  };

  window.renderSummary = function () {
    const r = state.run;
    const prev = state.runs.find((x) => x.target === r.target && x.id < r.id);
    let delta = "";
    if (prev && prev.pass_rate != null && r.pass_rate != null) {
      const d = (r.pass_rate - prev.pass_rate) * 100;
      if (Math.abs(d) >= 0.05) delta = `<span class="delta ${d > 0 ? "up" : "down"}">${d > 0 ? "+" : ""}${d.toFixed(1)} pts vs #${prev.id}</span>`;
    }
    $("#summary").innerHTML = [
      stat("Scenarios tested", r.evaluated), stat("Failures", r.failures),
      `<div class="stat"><div class="v">${fmtPct(r.pass_rate)}${delta}</div><div class="l">Pass rate</div></div>`,
      stat("Failure clusters", state.clusters.length), stat("Version tested", r.version),
      stat("Strategy", r.strategy), stat("Duration", `${(r.duration_ms / 1000).toFixed(1)} s`),
    ].join("");
    const by = {};
    state.clusters.forEach((c) => (by[c.cause] = (by[c.cause] || 0) + c.count));
    const total = Object.values(by).reduce((a, b) => a + b, 0);
    $("#causeBar").innerHTML = (r.warning ? `<div class="outcome broke"><b>Check your adapter.</b> ${esc(r.warning)}</div>` : "") + (total ? `
      <div class="causebar" role="img" aria-label="Failures by cause">${Object.entries(by).map(([c, n]) =>
        `<i style="width:${(n / total) * 100}%;background:${causeColor(c)}" title="${esc(causeName(c))}: ${n}"></i>`).join("")}</div>
      <div class="causekey">${Object.entries(by).sort((a, b) => b[1] - a[1]).map(([c, n]) =>
        `<span><b style="background:${causeColor(c)}"></b>${esc(causeName(c))} (${n})</span>`).join("")}</div>` : "");
  };

  // ---------------------------------------------------------- failures table
  window.renderFailureTable = function () {
    const el = $("#failureTable"), F = state.fail;
    const all = state.failures.map((f, i) => ({ f, i }));
    const counts = {};
    all.forEach(({ f }) => (counts[f.cause] = (counts[f.cause] || 0) + 1));
    if (F.cause && !counts[F.cause]) F.cause = null;
    $("#causeChips").innerHTML = `<button type="button" class="chip ${F.cause ? "" : "on"}" data-cause="">All (${all.length})</button>` +
      Object.entries(counts).map(([c, n]) => `<button type="button" class="chip ${F.cause === c ? "on" : ""}" data-cause="${esc(c)}">${esc(causeName(c))} (${n})</button>`).join("");
    $$("#causeChips .chip").forEach((b) => (b.onclick = () => { F.cause = b.dataset.cause || null; renderFailureTable(); }));
    const q = F.q.trim().toLowerCase();
    let rows = all.filter(({ f }) => (!F.cause || f.cause === F.cause) &&
      (!q || (f.conditions.join(" ") + " " + (f.note || "") + " " + causeName(f.cause)).toLowerCase().includes(q)));
    const val = { idx: (x) => x.i, cause: (x) => causeName(x.f.cause), latency: (x) => x.f.latency_ms ?? Infinity, dropped: (x) => x.f.dropped ?? 0 }[F.key];
    rows.sort((a, b) => (val(a) > val(b) ? 1 : val(a) < val(b) ? -1 : 0) * F.dir);
    if (!all.length) { el.innerHTML = '<p class="muted">No failing scenarios in this run.</p>'; return; }
    if (!rows.length) { el.innerHTML = '<p class="muted">No failures match this filter.</p>'; return; }
    const th = (k, t) => `<th class="sort" data-k="${k}">${t}${F.key === k ? (F.dir > 0 ? " ▲" : " ▼") : ""}</th>`;
    el.innerHTML = `<table><thead><tr>${th("idx", "#")}${th("cause", "Cause")}<th>Conditions</th>${th("latency", "Latency")}${th("dropped", "Dropped frames")}<th></th></tr></thead>
      <tbody>${rows.slice(0, 200).map(({ f, i }) => `<tr><td>${i + 1}</td><td>${esc(causeName(f.cause))}</td>
        <td>${f.conditions.map(esc).join(", ") || "default"}</td><td>${f.latency_ms == null ? "—" : f.latency_ms + " ms"}</td>
        <td>${f.dropped}</td><td><button class="ghost small" data-fail="${i}">Replay</button></td></tr>`).join("")}</tbody></table>
      <p class="muted" style="margin-top:8px">Showing ${Math.min(rows.length, 200)} of ${rows.length} matching failures.</p>`;
    el.querySelectorAll("th.sort").forEach((h) => (h.onclick = () => { F.dir = F.key === h.dataset.k ? -F.dir : 1; F.key = h.dataset.k; renderFailureTable(); }));
    el.querySelectorAll("[data-fail]").forEach((b) => (b.onclick = () => openReplay(state.failures[Number(b.dataset.fail)].minimal, state.run.target)));
  };

  // ---------------------------------------------------------- performance chart
  window.loadPerformance = async function () { drawPerformance((await api("/api/performance")).runs); };
  window.drawPerformance = function (runs) {
    state.perf = runs;
    const canvas = $("#perfChart"), ctx = canvas.getContext("2d"), W = canvas.width, H = canvas.height, pad = 42;
    ctx.fillStyle = cv("--canvas"); ctx.fillRect(0, 0, W, H);
    const pts = runs.filter((r) => r.pass_rate != null);
    state.perfPts = [];
    ctx.font = "12px system-ui"; ctx.fillStyle = cv("--muted");
    if (!pts.length) { ctx.font = "15px system-ui"; ctx.fillText("Run campaigns to see performance over time", 24, H / 2); return; }
    ctx.strokeStyle = cv("--line");
    for (let i = 0; i <= 4; i++) {
      const y = pad + ((H - 2 * pad) * i) / 4;
      ctx.beginPath(); ctx.moveTo(pad, y); ctx.lineTo(W - pad, y); ctx.stroke();
      ctx.fillText(`${100 - 25 * i}%`, 6, y + 4);
    }
    const xs = (i) => (pts.length === 1 ? W / 2 : pad + ((W - 2 * pad) * i) / (pts.length - 1));
    const ys = (v) => pad + (H - 2 * pad) * (1 - v);
    ctx.strokeStyle = cv("--accent"); ctx.lineWidth = 2; ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(xs(i), ys(p.pass_rate)) : ctx.moveTo(xs(i), ys(p.pass_rate))));
    ctx.stroke(); ctx.lineWidth = 1;
    pts.forEach((p, i) => {
      const cur = p.id === state.runId;
      ctx.beginPath(); ctx.arc(xs(i), ys(p.pass_rate), cur ? 8 : 6, 0, 2 * Math.PI);
      ctx.fillStyle = cur ? cv("--text") : cv("--accent"); ctx.fill();
      ctx.fillStyle = cv("--muted"); ctx.fillText(`#${p.id}`, xs(i) - 8, H - 14);
      state.perfPts.push({ x: xs(i), y: ys(p.pass_rate), p });
    });
  };
  function perfHit(e) {
    const c = $("#perfChart"), rc = c.getBoundingClientRect(), k = c.width / rc.width;
    const mx = (e.clientX - rc.left) * k, my = (e.clientY - rc.top) * k;
    return state.perfPts.find((q) => Math.hypot(q.x - mx, q.y - my) < 14 * k);
  }

  // ---------------------------------------------------------- risk map
  window.renderRiskMap = async function () {
    if (!state.runId) return;
    const x = $("#riskX").value, y = $("#riskY").value, bins = $("#riskBins").value, showN = $("#riskShowN").checked;
    const d = await api(`/api/runs/${state.runId}/riskmap?x=${x}&y=${y}&bins=${bins}`);
    const n = d.cells.length;
    let html = "";
    for (let r = n - 1; r >= 0; r--) {
      html += `<div class="axis">${rnd(d.y.edges[r])}–${rnd(d.y.edges[r + 1])}</div>`;
      for (let c = 0; c < n; c++) {
        const rate = d.cells[r][c], cnt = d.counts[r][c];
        const title = `${d.x.label} ${rnd(d.x.edges[c])}–${rnd(d.x.edges[c + 1])}; ${d.y.label} ${rnd(d.y.edges[r])}–${rnd(d.y.edges[r + 1])}. ` +
          (rate == null ? "No scenarios" : `Failure rate ${fmtPct(rate)} (${cnt} scenarios)`);
        html += `<div class="cell ${rate != null && cnt < 3 ? "thin" : ""}" title="${esc(title)}" style="background:${rate == null ? cv("--panel2") : heatColor(rate)}">${rate == null ? "" : showN ? cnt : Math.round(rate * 100)}</div>`;
      }
    }
    html += "<div></div>" + d.x.edges.slice(0, n).map((e, i) => `<div class="axis" style="text-align:center">${rnd(e)}–${rnd(d.x.edges[i + 1])}</div>`).join("");
    $("#heatGrid").style.gridTemplateColumns = `110px repeat(${n}, 1fr)`;
    $("#heatGrid").innerHTML = html;
    $("#heatTitle").textContent = `${showN ? "Scenario count" : "Failure rate (%)"} by ${d.x.label} (x) and ${d.y.label} (y)`;
  };

  // ---------------------------------------------------------- replay and what-if
  let wiTimer;
  window.loadReplay = async function (opts) {
    const r = state.replay;
    if (!r.scenario) { drawReplay(); return; }
    const res = await post("/api/replay", { scenario: r.scenario, target: $("#replayTarget").value });
    r.trace = res.trace || []; r.result = res; r.frame = 0;
    $("#scrub").max = Math.max(0, r.trace.length - 1); $("#scrub").value = 0;
    $("#playBtn").disabled = !r.trace.length;
    if (r.playing) togglePlay();
    if (!(opts && opts.keepControls)) { r.base = { failed: res.failed, cause: res.cause }; buildWhatIf(); }
    renderReplayInfo(); drawReplay();
  };
  const _info = window.renderReplayInfo;
  window.renderReplayInfo = function () {
    _info();
    const r = state.replay;
    if (!r.base || !r.result) return;
    let cls = "", msg = "";
    if (r.base.failed && !r.result.failed) { cls = "fixed"; msg = "With your changes this scenario now passes."; }
    else if (!r.base.failed && r.result.failed) { cls = "broke"; msg = `With your changes this scenario now fails (${causeName(r.result.cause)}).`; }
    else if (r.base.failed && r.result.failed && r.base.cause !== r.result.cause) { cls = "broke"; msg = `Still fails, but the cause changed to ${causeName(r.result.cause)}.`; }
    if (msg) $("#replayInfo").insertAdjacentHTML("afterbegin", `<div class="outcome ${cls}">${esc(msg)}</div>`);
  };
  function buildWhatIf() {
    const r = state.replay, el = $("#whatif");
    if (!r.scenario || !state.meta) { el.innerHTML = '<p class="muted">Select a scenario first.</p>'; return; }
    el.innerHTML = Object.entries(state.meta.params).map(([k, p]) => {
      const v = r.scenario[k] ?? p.nominal;
      if (p.kind === "float") return `<label>${esc(p.label)} <output>${rnd(v)}</output><input type="range" data-k="${k}" min="${p.min}" max="${p.max}" step="${(p.max - p.min) / 200}" value="${v}"></label>`;
      if (p.kind === "bool") return `<label>${esc(p.label)}<select data-k="${k}"><option value="false" ${v ? "" : "selected"}>no</option><option value="true" ${v ? "selected" : ""}>yes</option></select></label>`;
      return `<label>${esc(p.label)}<select data-k="${k}">${p.choices.map((c) => `<option ${c === v ? "selected" : ""}>${esc(c)}</option>`).join("")}</select></label>`;
    }).join("");
    el.querySelectorAll("[data-k]").forEach((inp) => (inp.oninput = () => {
      const k = inp.dataset.k, p = state.meta.params[k];
      const v = p.kind === "float" ? Number(inp.value) : p.kind === "bool" ? inp.value === "true" : inp.value;
      state.replay.scenario = { ...state.replay.scenario, [k]: v };
      if (p.kind === "float") inp.parentElement.querySelector("output").textContent = rnd(v);
      clearTimeout(wiTimer);
      wiTimer = setTimeout(() => loadReplay({ keepControls: true }), 250);
    }));
  }
  window.togglePlay = function () {
    const r = state.replay;
    if (!r.trace.length) return;
    r.playing = !r.playing;
    $("#playBtn").textContent = r.playing ? "Pause" : "Play";
    clearInterval(r.timer);
    if (r.playing) {
      if (r.frame >= r.trace.length - 1) r.frame = 0;
      r.timer = setInterval(() => {
        if (r.frame >= r.trace.length - 1) { togglePlay(); return; }
        r.frame += 1; $("#scrub").value = r.frame; drawReplay();
      }, Number($("#speedSel").value));
    }
  };
  function step(d) {
    const r = state.replay;
    if (!r.trace.length) return;
    if (r.playing) togglePlay();
    r.frame = Math.max(0, Math.min(r.trace.length - 1, r.frame + d));
    $("#scrub").value = r.frame; drawReplay();
  }
  window.drawReplay = function () {
    const canvas = $("#road"), ctx = canvas.getContext("2d"), W = canvas.width, H = canvas.height, r = state.replay;
    ctx.fillStyle = cv("--canvas"); ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = cv("--muted"); ctx.font = "15px system-ui";
    if (!r.scenario) { ctx.fillText("No scenario selected", 24, H / 2); return; }
    if (!r.trace.length) { ctx.fillText("This project did not return a timeline. The outcome and details are shown below.", 24, H / 2); return; }
    const sc = r.scenario, dist = sc.ped_distance ?? 70, xMin = -5, xMax = dist + 10;
    const px = (x) => 40 + ((x - xMin) / (xMax - xMin)) * (W - 80), py = (y) => 30 + ((y + 8) / 16) * (H - 60);
    ctx.fillStyle = cv("--panel2"); ctx.fillRect(0, py(2), W, py(-2) - py(2));
    ctx.strokeStyle = cv("--line"); ctx.setLineDash([12, 10]);
    ctx.beginPath(); ctx.moveTo(0, py(0)); ctx.lineTo(W, py(0)); ctx.stroke();
    ctx.setLineDash([4, 4]); ctx.beginPath(); ctx.moveTo(px(dist), py(-8)); ctx.lineTo(px(dist), py(8)); ctx.stroke(); ctx.setLineDash([]);
    const f = r.trace[Math.min(r.frame, r.trace.length - 1)], ex = Math.min(W - 30, px(f.ego_x));
    ctx.fillStyle = f.braking ? cv("--bad") : cv("--accent"); ctx.fillRect(ex - 22, py(0) - 9, 44, 18);
    ctx.fillStyle = cv("--text"); ctx.font = "11px system-ui"; ctx.fillText("ego", ex - 10, py(0) + 28);
    ctx.beginPath(); ctx.arc(px(dist), py(f.ped_y), 7, 0, 2 * Math.PI); ctx.fillStyle = cv("--warn"); ctx.fill();
    ctx.fillStyle = cv("--text"); ctx.font = "14px system-ui";
    ctx.fillText(`t = ${f.t.toFixed(2)} s   speed ${f.ego_v.toFixed(1)} m/s   ${f.braking ? "BRAKING" : "cruising"}   track ${f.track ? "OK" : "lost / none"}`, 16, 20);
    if (r.result && r.result.failed && r.frame >= r.trace.length - 1) {
      ctx.fillStyle = cv("--bad"); ctx.font = "bold 22px system-ui"; ctx.fillText("COLLISION", W / 2 - 60, H - 12);
    }
  };

  // ---------------------------------------------------------- regression
  function renderSuite() {
    const items = state.suite, q = $("#suiteSearch").value.trim().toLowerCase();
    $("#suiteCount").textContent = `(${items.length} scenarios)`;
    $("#cnt-regression").textContent = items.length || "";
    const el = $("#suiteTable");
    if (!items.length) { el.innerHTML = '<p class="muted">The suite is empty. Add failures from a campaign, a cluster, or the Replay tab.</p>'; return; }
    const rows = items.filter((it) => !q || [it.scenario_id, causeName(it.cause), it.source_version, it.conditions.join(" ")].join(" ").toLowerCase().includes(q));
    el.innerHTML = rows.length ? `<table><thead><tr><th>ID</th><th>Cause</th><th>Found in</th><th>Conditions</th><th></th></tr></thead>
      <tbody>${rows.slice(0, 300).map((it) => `<tr><td>${esc(it.scenario_id)}</td><td>${esc(causeName(it.cause))}</td><td>${esc(it.source_version)}</td>
        <td>${it.conditions.map(esc).join(", ") || "default"}</td>
        <td><button class="ghost small" data-open="${it.id}">Replay</button> <button class="ghost danger small" data-del="${it.id}">Remove</button></td></tr>`).join("")}</tbody></table>
      ${rows.length > 300 ? `<p class="muted">Showing 300 of ${rows.length}. Download the pytest file for all of them.</p>` : ""}` : '<p class="muted">Nothing matches that filter.</p>';
    el.querySelectorAll("[data-del]").forEach((b) => (b.onclick = async () => { await api(`/api/suite/${b.dataset.del}`, { method: "DELETE" }); loadSuite(); }));
    el.querySelectorAll("[data-open]").forEach((b) => (b.onclick = () => { const it = items.find((i) => String(i.id) === b.dataset.open); if (it) openReplay(it.scenario, null); }));
  }
  window.loadSuite = async function () { state.suite = await api("/api/suite"); renderSuite(); };
  async function checkAll() {
    const el = $("#checkResult"), btn = $("#checkAllBtn"), rows = [];
    btn.disabled = true; el.innerHTML = '<p class="muted">Checking every version…</p>';
    try {
      for (const t of state.meta.targets) {
        const r = await post("/api/suite/check", { target: t.key });
        if (!r.total) { el.innerHTML = '<p class="muted">The suite is empty.</p>'; return; }
        rows.push({ label: t.label, r });
      }
      rows.sort((a, b) => b.r.pass_rate - a.r.pass_rate);
      el.innerHTML = `<table style="margin-top:12px"><thead><tr><th>Version</th><th>Pass rate</th><th>Failing</th></tr></thead><tbody>${rows.map(({ label, r }, i) =>
        `<tr><td>${esc(label)}${i === 0 ? ' <span class="ok">best</span>' : ""}</td><td>${fmtPct(r.pass_rate)}</td><td>${r.failed} of ${r.total}</td></tr>`).join("")}</tbody></table>`;
    } catch (err) { el.innerHTML = `<p class="bad">${esc(err.message)}</p>`; } finally { btn.disabled = false; }
  }

  // ---------------------------------------------------------- wiring
  function wire() {
    $("#themeBtn").onclick = () => applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
    $("#delRun").onclick = async () => {
      if (!state.runId) return toast("No active run");
      if (!confirm(`Delete run #${state.runId} and its results?`)) return;
      await api(`/api/runs/${state.runId}`, { method: "DELETE" });
      toast("Run deleted"); await loadRuns(); await loadPerformance();
    };
    $$("#budgetChips .chip").forEach((b) => (b.onclick = () => { $("#campBudget").value = b.dataset.b; syncChips(); }));
    const syncChips = () => $$("#budgetChips .chip").forEach((b) => b.classList.toggle("on", b.dataset.b === $("#campBudget").value));
    $("#campBudget").oninput = syncChips;
    $("#failSearch").oninput = (e) => { state.fail.q = e.target.value; renderFailureTable(); };
    $("#riskShowN").onchange = renderRiskMap;
    $("#stepBack").onclick = () => step(-1); $("#stepFwd").onclick = () => step(1);
    $("#speedSel").onchange = () => { if (state.replay.playing) { togglePlay(); togglePlay(); } };
    document.addEventListener("keydown", (e) => {
      if (!$("#replay").classList.contains("active") || /INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return;
      if (e.code === "Space") { e.preventDefault(); togglePlay(); }
      else if (e.key === "ArrowLeft") step(-1); else if (e.key === "ArrowRight") step(1);
    });
    $("#copyScen").onclick = () => {
      if (!state.replay.scenario) return toast("Nothing to copy yet");
      navigator.clipboard.writeText(JSON.stringify(state.replay.scenario, null, 2)).then(() => toast("Scenario copied"), () => toast("Copy failed in this browser"));
    };
    $("#addSuiteBtn").onclick = async () => {
      const r = state.replay;
      if (!r.scenario) return toast("Pick a scenario first");
      const res = await post("/api/suite", { scenario: r.scenario, target: $("#replayTarget").value, cause: r.result && r.result.cause, note: "from replay" });
      toast(res.added ? "Added to regression suite" : "Already in the regression suite");
      loadSuite();
    };
    $("#resetNominal").onclick = () => {
      if (!state.meta) return;
      state.replay.scenario = Object.fromEntries(Object.entries(state.meta.params).map(([k, p]) => [k, p.nominal]));
      loadReplay();
    };
    $("#suiteSearch").oninput = renderSuite;
    $("#checkAllBtn").onclick = checkAll;
    const cv2 = $("#perfChart");
    cv2.onmousemove = (e) => {
      const h = perfHit(e);
      cv2.style.cursor = h ? "pointer" : "default";
      if (!h) return hideTip();
      const run = state.runs.find((r) => r.id === h.p.id);
      showTip(e, `<b>#${h.p.id}</b> ${run ? esc(run.name) + " · " + esc(run.version) : ""}<br>${fmtPct(h.p.pass_rate)} pass`);
    };
    cv2.onmouseleave = hideTip;
    cv2.onclick = (e) => { const h = perfHit(e); if (h) selectRun(h.p.id); };

    const dz = $("#dropZone"), fi = $("#projFile");
    const picked = () => {
      const f = fi.files[0];
      $("#dropName").textContent = f ? f.name : "";
      if (f && !$("#projName").value) $("#projName").value = f.name.replace(/\.zip$/i, "");
    };
    dz.onclick = () => fi.click();
    dz.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fi.click(); } };
    fi.onchange = picked;
    dz.ondragover = (e) => { e.preventDefault(); dz.classList.add("over"); };
    dz.ondragleave = () => dz.classList.remove("over");
    dz.ondrop = (e) => { e.preventDefault(); dz.classList.remove("over"); if (e.dataTransfer.files.length) { fi.files = e.dataTransfer.files; picked(); } };
    $("#projForm").addEventListener("reset", () => ($("#dropName").textContent = ""));
    $("#linkBtn").onclick = async () => {
      const path = $("#linkPath").value.trim();
      if (!path) return toast("Enter the folder path first");
      const fd = new FormData();
      fd.append("path", path); fd.append("name", $("#projName").value); fd.append("label", $("#projLabel").value);
      const btn = $("#linkBtn"), st = $("#projStatus");
      btn.disabled = true; st.textContent = "Linking and running a first check…";
      try {
        const res = await fetch("/api/projects", { method: "POST", body: fd });
        let data = {};
        try { data = await res.json(); } catch (_) { /* non-JSON reply */ }
        if (!res.ok) throw new Error(data.error || `The server returned HTTP ${res.status}. Check the terminal for details.`);
        st.textContent = data.check.failed ? `Linked. The first check reported a failure (${causeName(data.check.cause)}).` : "Linked and the first check passed. Next, run a campaign.";
        if (data.warning) st.textContent += " WARNING: " + data.warning;
        toast(`Linked ${data.name} (${data.label})`);
        await loadProjects();
        $("#campTarget").value = "project:" + data.id;
      } catch (err) { st.textContent = "Error: " + err.message; } finally { btn.disabled = false; }
    };
    $("#sampleBtn").onclick = async () => {
      const res = await fetch("/api/sample");
      if (!res.ok) return toast("sample_project.zip was not found next to run.py");
      const dt = new DataTransfer();
      dt.items.add(new File([await res.blob()], "sample_project.zip", { type: "application/zip" }));
      fi.files = dt.files;
      if (!$("#projName").value) $("#projName").value = "Sample braking controller";
      $("#projForm").requestSubmit();
    };
  }

  const baseInit = window.init;
  window.init = async function () {
    wire();
    await baseInit();
    const h = location.hash.slice(1);
    if ($$("#tabs button").some((b) => b.dataset.tab === h)) showTab(h);
    try { state.suite = await api("/api/suite"); $("#cnt-regression").textContent = state.suite.length || ""; } catch (_) { /* optional */ }
  };
  window.startApp = () => window.init().catch((err) => toast("Startup error: " + err.message));
})();

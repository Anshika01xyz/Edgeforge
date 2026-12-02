// EdgeForge UI layer. Loaded last: it wraps the render functions from app.js and features.js
// and adds the command palette, failure selection, Python export, the pass-rate ring and print.
(() => {
  // Muted cause colours, drawn from road and signal tones (no blues).
  const CAUSE_COLOR = {
    no_detection: "#b1412f", track_lost: "#6a4c9c", stale_estimate: "#9d6510",
    controller_fallback: "#5f6b73", braking_too_late: "#c0632c", no_brake: "#8e2d2d",
    crash: "#7a2e4a", timeout: "#6f7f3a", exception: "#2a7f86", invalid_result: "#8c867b",
  };
  const colorOf = (c) => CAUSE_COLOR[c] || "#8c867b";
  const healthColor = (rate) => (rate >= 0.9 ? "var(--ok)" : rate >= 0.7 ? "var(--warn)" : "var(--bad)");

  state.sel = new Set();

  // ------------------------------------------------ pass-rate ring and cause bar
  const _renderSummary = window.renderSummary;
  window.renderSummary = function () {
    _renderSummary();
    const r = state.run;
    if (!r) return;
    const has = r.pass_rate != null;
    const pct = has ? (r.pass_rate * 100).toFixed(1) : 0;
    $("#ring").innerHTML = `<div class="ring" style="--p:${has ? pct : 0};--c:${has ? healthColor(r.pass_rate) : "var(--muted)"}">
      <div class="ring-in"><b>${has ? pct + "%" : "—"}</b><span>pass rate</span></div></div>`;

    const by = {};
    state.clusters.forEach((c) => (by[c.cause] = (by[c.cause] || 0) + c.count));
    const entries = Object.entries(by).sort((a, b) => b[1] - a[1]);
    const total = entries.reduce((a, [, n]) => a + n, 0);
    $("#causeBar").innerHTML = (r.warning ? `<div class="outcome broke"><b>Check your adapter.</b> ${esc(r.warning)}</div>` : "") +
      (total ? `<div class="causebar" role="img" aria-label="Failures by cause">${entries.map(([c, n]) =>
        `<i style="width:${(n / total) * 100}%;background:${colorOf(c)}" title="${esc(causeName(c))}: ${n}"></i>`).join("")}</div>
        <div class="causekey">${entries.map(([c, n]) =>
          `<span><b style="background:${colorOf(c)}"></b>${esc(causeName(c))} (${n})</span>`).join("")}</div>` : "");
  };
  const _renderEmpty = window.renderEmpty;
  window.renderEmpty = function () {
    _renderEmpty();
    $("#ring").innerHTML = "";
    $("#causeBar").innerHTML = "";
  };

  // ------------------------------------------------ clusters: colour edge and share bar
  const _renderClusters = window.renderClusters;
  window.renderClusters = function () {
    _renderClusters();
    document.querySelectorAll("#clusters .cluster").forEach((card, i) => {
      const c = state.clusters[i];
      if (!c) return;
      card.style.borderLeft = `4px solid ${colorOf(c.cause)}`;
      card.insertAdjacentHTML("beforeend",
        `<div class="share" title="${Math.round(c.share * 100)}% of failures"><i style="width:${c.share * 100}%;background:${colorOf(c.cause)}"></i></div>`);
    });
  };

  // ------------------------------------------------ failures: selection and bulk add
  function updateSelBar() {
    const n = state.sel.size;
    $("#selBar").hidden = n === 0;
    $("#selCount").textContent = `${n} selected`;
  }

  window.renderFailureTable = function () {
    const el = $("#failureTable"), F = state.fail;
    const all = state.failures.map((f, i) => ({ f, i }));
    const counts = {};
    all.forEach(({ f }) => (counts[f.cause] = (counts[f.cause] || 0) + 1));
    if (F.cause && !counts[F.cause]) F.cause = null;
    $("#causeChips").innerHTML = `<button type="button" class="chip ${F.cause ? "" : "on"}" data-cause="">All (${all.length})</button>` +
      Object.entries(counts).map(([c, n]) =>
        `<button type="button" class="chip ${F.cause === c ? "on" : ""}" data-cause="${esc(c)}">${esc(causeName(c))} (${n})</button>`).join("");
    $$("#causeChips .chip").forEach((b) => (b.onclick = () => { F.cause = b.dataset.cause || null; renderFailureTable(); }));

    const q = F.q.trim().toLowerCase();
    const rows = all.filter(({ f }) => (!F.cause || f.cause === F.cause) &&
      (!q || (f.conditions.join(" ") + " " + (f.note || "") + " " + causeName(f.cause)).toLowerCase().includes(q)));
    const val = { idx: (x) => x.i, cause: (x) => causeName(x.f.cause), latency: (x) => x.f.latency_ms ?? Infinity, dropped: (x) => x.f.dropped ?? 0 }[F.key];
    rows.sort((a, b) => (val(a) > val(b) ? 1 : val(a) < val(b) ? -1 : 0) * F.dir);

    if (!all.length) { el.innerHTML = '<p class="muted">No failing scenarios in this run.</p>'; return; }
    if (!rows.length) { el.innerHTML = '<p class="muted">No failures match this filter.</p>'; return; }

    const shown = rows.slice(0, 200);
    const allPicked = shown.every(({ i }) => state.sel.has(i));
    const th = (k, t) => `<th class="sort" data-k="${k}">${t}${F.key === k ? (F.dir > 0 ? " ▲" : " ▼") : ""}</th>`;
    el.innerHTML = `<table>
      <thead><tr><th class="ck"><input type="checkbox" id="selAll" aria-label="Select all shown" ${allPicked ? "checked" : ""}></th>${th("idx", "#")}${th("cause", "Cause")}<th>Conditions</th>${th("latency", "Latency")}${th("dropped", "Dropped frames")}<th></th></tr></thead>
      <tbody>${shown.map(({ f, i }) => `<tr class="${state.sel.has(i) ? "picked" : ""}" data-row="${i}">
        <td class="ck"><input type="checkbox" data-sel="${i}" aria-label="Select failure ${i + 1}" ${state.sel.has(i) ? "checked" : ""}></td>
        <td><span class="dot" style="background:${colorOf(f.cause)}"></span>${i + 1}</td>
        <td>${esc(causeName(f.cause))}</td>
        <td>${f.conditions.map(esc).join(", ") || "default"}</td>
        <td>${f.latency_ms == null ? "—" : f.latency_ms + " ms"}</td>
        <td>${f.dropped}</td>
        <td><button class="ghost small" data-fail="${i}" type="button">Replay</button></td></tr>`).join("")}</tbody></table>
      <p class="muted" style="margin-top:10px">Showing ${shown.length} of ${rows.length} matching failures.</p>`;

    el.querySelectorAll("th.sort").forEach((h) => (h.onclick = () => { F.dir = F.key === h.dataset.k ? -F.dir : 1; F.key = h.dataset.k; renderFailureTable(); }));
    el.querySelectorAll("[data-fail]").forEach((b) => (b.onclick = () => openReplay(state.failures[Number(b.dataset.fail)].minimal, state.run.target)));
    el.querySelector("#selAll").onchange = (e) => {
      shown.forEach(({ i }) => (e.target.checked ? state.sel.add(i) : state.sel.delete(i)));
      renderFailureTable(); updateSelBar();
    };
    el.querySelectorAll("[data-sel]").forEach((box) => (box.onchange = () => {
      const i = Number(box.dataset.sel);
      box.checked ? state.sel.add(i) : state.sel.delete(i);
      box.closest("tr").classList.toggle("picked", box.checked);
      el.querySelector("#selAll").checked = shown.every(({ i: j }) => state.sel.has(j));
      updateSelBar();
    }));
    updateSelBar();
  };

  async function addSelectedToSuite() {
    const idx = [...state.sel].sort((a, b) => a - b);
    if (!idx.length || !state.run) return;
    const btn = $("#selAddBtn");
    btn.disabled = true;
    let added = 0;
    try {
      for (const i of idx) {
        const f = state.failures[i];
        const r = await post("/api/suite", { scenario: f.minimal, target: state.run.target, cause: f.cause, note: "from failures" });
        if (r.added) added++;
      }
      toast(`Added ${added} of ${idx.length} to the regression suite`);
      state.sel.clear();
      renderFailureTable();
      loadSuite();
    } catch (err) {
      toast("Error: " + err.message);
    } finally {
      btn.disabled = false;
    }
  }

  const _selectRun = window.selectRun;
  window.selectRun = async function (id) {
    state.sel.clear();
    await _selectRun(id);
    updateSelBar();
  };

  // ------------------------------------------------ replay: copy as Python
  function toPython(sc) {
    const val = (v) => typeof v === "boolean" ? (v ? "True" : "False") : typeof v === "number" ? String(v) : JSON.stringify(String(v));
    const lines = Object.entries(sc).map(([k, v]) => `    ${JSON.stringify(k)}: ${val(v)},`);
    return `scenario = {\n${lines.join("\n")}\n}\n\nresult = run(scenario)  # run() is in your edgeforge_test.py\nprint(result)\n`;
  }

  // ------------------------------------------------ command palette
  const TABS = [["projects", "Projects"], ["dashboard", "Campaigns"], ["failures", "Failures"],
    ["riskmap", "Risk map"], ["replay", "Replay"], ["regression", "Regression"]];
  const pal = $("#palette"), palIn = $("#palInput"), palList = $("#palList");
  let palItems = [], palSel = 0;

  function commands() {
    const needsRun = (fn) => () => (state.runId ? fn() : toast("Run a campaign first"));
    return [
      ...TABS.map(([t, name]) => ({ label: `Go to ${name}`, group: "Tab", run: () => showTab(t) })),
      { label: "Run a campaign", group: "Action", run: () => { showTab("dashboard"); $("#runBtn").click(); } },
      { label: "Add failures from the active run to the suite", group: "Action", run: needsRun(() => { showTab("regression"); $("#addRunFailures").click(); }) },
      { label: "Check all versions against the suite", group: "Action", run: () => { showTab("regression"); $("#checkAllBtn").click(); } },
      { label: "Export the active run as CSV", group: "Action", run: needsRun(() => $("#exportCsv").click()) },
      { label: "Export the active run as JSON", group: "Action", run: needsRun(() => $("#exportJson").click()) },
      { label: "Print this page", group: "Action", run: () => window.print() },
      { label: "Switch theme", group: "Action", run: () => $("#themeBtn").click() },
    ];
  }

  function paintPalette() {
    const items = palList.querySelectorAll(".pal-item");
    items.forEach((b, i) => b.classList.toggle("sel", i === palSel));
    items[palSel]?.scrollIntoView({ block: "nearest" });
  }
  function filterPalette() {
    const q = palIn.value.trim().toLowerCase();
    palItems = commands().filter((c) => !q || c.label.toLowerCase().includes(q));
    palSel = 0;
    palList.innerHTML = palItems.length
      ? palItems.map((c, i) => `<li><button type="button" class="pal-item" data-i="${i}"><span>${esc(c.label)}</span><span class="pal-group">${esc(c.group)}</span></button></li>`).join("")
      : '<li class="muted pal-empty">No commands match</li>';
    paintPalette();
  }
  function openPalette() {
    pal.hidden = false;
    palIn.value = "";
    filterPalette();
    palIn.focus();
  }
  function closePalette() { pal.hidden = true; }
  function runPaletteItem(i) {
    const c = palItems[i];
    closePalette();
    if (c) c.run();
  }

  // ------------------------------------------------ wiring
  $("#palBtn").onclick = openPalette;
  $("#printBtn").onclick = () => window.print();
  $("#selAddBtn").onclick = addSelectedToSuite;
  $("#selClear").onclick = () => { state.sel.clear(); renderFailureTable(); updateSelBar(); };
  $("#copyPy").onclick = () => {
    if (!state.replay.scenario) return toast("Pick a scenario first");
    navigator.clipboard.writeText(toPython(state.replay.scenario))
      .then(() => toast("Scenario copied as Python"), () => toast("Copy failed in this browser"));
  };
  pal.onclick = (e) => { if (e.target === pal) closePalette(); };
  palIn.oninput = filterPalette;
  palList.onclick = (e) => {
    const b = e.target.closest(".pal-item");
    if (b) runPaletteItem(Number(b.dataset.i));
  };
  palIn.onkeydown = (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!palItems.length) return;
      palSel = (palSel + (e.key === "ArrowDown" ? 1 : -1) + palItems.length) % palItems.length;
      paintPalette();
    } else if (e.key === "Enter") {
      e.preventDefault();
      runPaletteItem(palSel);
    } else if (e.key === "Escape") {
      closePalette();
    }
  };
  document.addEventListener("keydown", (e) => {
    const typing = /INPUT|SELECT|TEXTAREA/.test(e.target.tagName);
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      pal.hidden ? openPalette() : closePalette();
    } else if (e.key === "/" && !typing && pal.hidden) {
      e.preventDefault();
      openPalette();
    } else if (e.key === "Escape" && !pal.hidden) {
      closePalette();
    }
  });

  // Start the app now that every override is in place.
  window.startApp();
})();

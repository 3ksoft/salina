import { PHYSICS_PROFILES } from "../../engine/src/physics/Physics";
import type { DeviceCapabilities, QuirkProbeResult } from "./probes";
import {
  type BenchCaseResult,
  type BenchProfileKey,
  type BenchReport,
  copyText,
  deviceLabel,
  downloadJson,
  formatMarkdown,
  gpuShortName,
  shareReport,
} from "./report";
import { BenchRunner, profileConfigFor } from "./runner";
import { buildCaseList, SCENARIOS, type ScenarioId, SIZE_TIERS, type SizeTier } from "./scenes";

const PROFILES: readonly { key: BenchProfileKey; label: string }[] = [
  { key: "desktop", label: "desktop" },
  { key: "balanced", label: "balanced" },
  { key: "mobile", label: "mobile" },
  { key: "mobileLite", label: "mobileLite" },
  { key: "legacy", label: "legacy 4/3/16" },
];

type SizeChoice = "ALL" | SizeTier;
const SIZE_CHOICES: readonly { key: SizeChoice; label: string }[] = [
  { key: "ALL", label: "All (S+M+L)" },
  { key: "S", label: "S (Quick)" },
  { key: "M", label: "M (Standard)" },
  { key: "L", label: "L (Stress)" },
];

const SUBMIT_URL = (import.meta.env.VITE_SUBMIT_URL as string | undefined) || "/api/bench-report";

const qs = new URLSearchParams(location.search);
const isTouch = matchMedia("(pointer: coarse)").matches;
const qsProfile = qs.get("profile") as BenchProfileKey | null;
let selectedProfile: BenchProfileKey =
  qsProfile && (qsProfile === "legacy" || qsProfile in PHYSICS_PROFILES)
    ? qsProfile
    : isTouch
      ? "mobile"
      : "desktop";

const qsSize = qs.get("size")?.toUpperCase() as SizeChoice | undefined;
let selectedSize: SizeChoice =
  qsSize === "ALL" || qsSize === "S" || qsSize === "M" || qsSize === "L" ? qsSize : "ALL";

const selectedScenarios = new Set<ScenarioId>(["cloth", "break", "mpm", "mixed"]);
const expandedRows = new Set<string>();
let running = false;
let lastReport: BenchReport | null = null;
let liveResults: BenchCaseResult[] = [];
let uploadAvailable = Boolean(import.meta.env.VITE_SUBMIT_URL);

const elGpuBar = document.getElementById("gpu-bar")!;
const elError = document.getElementById("error-box")!;
const elDeviceMeta = document.getElementById("device-meta")!;
const elQuirkGrid = document.getElementById("quirk-grid")!;
const elCapsDetails = document.getElementById("caps-details") as HTMLDetailsElement;
const elCapsLimits = document.getElementById("caps-limits")!;
const elCapsFeatures = document.getElementById("caps-features")!;
const elProfilePills = document.getElementById("profile-pills")!;
const elSizePills = document.getElementById("size-pills")!;
const elScenePills = document.getElementById("scene-pills")!;
const elProfileDesc = document.getElementById("profile-desc")!;
const elBtnRun = document.getElementById("btn-run") as HTMLButtonElement;
const elBtnStop = document.getElementById("btn-stop") as HTMLButtonElement;
const elCanvasWrap = document.getElementById("canvas-wrap")!;
const elCanvas = document.getElementById("canvas") as HTMLCanvasElement;
const elHudScene = document.getElementById("hud-scene")!;
const elHudCounts = document.getElementById("hud-counts")!;
const elProgLabel = document.getElementById("progress-label")!;
const elProgPct = document.getElementById("progress-pct")!;
const elProgFill = document.getElementById("progress-fill")!;
const elVerdict = document.getElementById("verdict")!;
const elResultsWrap = document.getElementById("results-wrap")!;
const elShareBar = document.getElementById("share-bar")!;
const elBtnShare = document.getElementById("btn-share") as HTMLButtonElement;
const elBtnCopyMd = document.getElementById("btn-copy-md") as HTMLButtonElement;
const elBtnCopyJson = document.getElementById("btn-copy-json") as HTMLButtonElement;
const elBtnDlJson = document.getElementById("btn-dl-json") as HTMLButtonElement;
const elBtnUpload = document.getElementById("btn-upload") as HTMLButtonElement;
const elDiagDetails = document.getElementById("diag-details") as HTMLDetailsElement;
const elDiagSummary = document.getElementById("diag-summary")!;
const elDiagLog = document.getElementById("diag-log")!;
const elToast = document.getElementById("toast")!;

let toastTimer: number | undefined;
function showToast(msg: string) {
  elToast.textContent = msg;
  elToast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => elToast.classList.remove("show"), 2400);
}

function showError(msg: string) {
  elError.style.display = "block";
  elError.textContent = msg;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function formatLimitVal(key: string, v: number): string {
  if (/Size$/.test(key) && v >= 1048576) return `${(v / 1048576).toFixed(0)} MiB`;
  if (/Size$/.test(key) && v >= 1024) return `${(v / 1024).toFixed(0)} KiB`;
  return String(v);
}

function renderCapabilitiesAndQuirks(cap: DeviceCapabilities, quirks: readonly QuirkProbeResult[]) {
  const adapter = cap.coreAdapter ?? cap.compatibilityAdapter;
  const modeLabel = cap.coreAdapter ? "Core WebGPU" : cap.compatibilityAdapter ? "Compatibility Only" : "No WebGPU";
  elDeviceMeta.innerHTML = `
    <span class="badge"><strong>${escapeHtml(deviceLabel(cap))}</strong></span>
    <span class="badge">${escapeHtml(modeLabel)}</span>
    ${cap.preferredCanvasFormat ? `<span class="badge">canvas <strong>${escapeHtml(cap.preferredCanvasFormat)}</strong></span>` : ""}
    ${adapter ? `<span class="badge"><strong>${adapter.features.length}</strong> features</span>` : ""}
  `;

  elQuirkGrid.innerHTML = quirks
    .map((q) => {
      const cls =
        q.status === "pass"
          ? "q-pass"
          : q.status === "quirk"
            ? "q-quirk"
            : q.status === "unsupported"
              ? "q-unsupported"
              : "q-fail";
      const tag = q.status === "pass" ? "OK" : q.status === "quirk" ? "QUIRK" : q.status === "unsupported" ? "INFO" : "FAIL";
      return `<div class="quirk-item" title="${escapeHtml(q.error ?? q.summary)}">
        <div class="quirk-top">
          <span>${escapeHtml(q.label)}</span>
          <span class="q-pill ${cls}">${tag}</span>
        </div>
        <div class="quirk-sum">${escapeHtml(q.summary)}</div>
      </div>`;
    })
    .join("");

  if (adapter) {
    elCapsDetails.style.display = "block";
    const devLim = cap.deviceDefaultLimits ?? {};
    const limitEntries = Object.entries(adapter.limits);
    elCapsLimits.innerHTML = [
      `<div class="caps-kv"><span>WebGL renderer</span><span>${escapeHtml(cap.webgl.renderer ?? "—")}</span></div>`,
      `<div class="caps-kv"><span>Screen / DPR</span><span>${escapeHtml(cap.screen)} @${cap.dpr}x</span></div>`,
      `<div class="caps-kv"><span>Cores / RAM</span><span>${cap.hardwareConcurrency} / ${cap.deviceMemoryGb ? `${cap.deviceMemoryGb} GB` : "?"}</span></div>`,
      ...limitEntries.map(([k, v]) => {
        const dv = devLim[k];
        const diff = dv !== undefined && dv !== v ? ` (dev ${formatLimitVal(k, dv)})` : "";
        return `<div class="caps-kv"><span>${escapeHtml(k)}</span><span>${formatLimitVal(k, v)}${escapeHtml(diff)}</span></div>`;
      }),
    ].join("");
    elCapsFeatures.innerHTML =
      adapter.features.length > 0
        ? adapter.features.map((f) => `<span class="feat-tag">${escapeHtml(f)}</span>`).join("")
        : `<span class="feat-tag">no optional features</span>`;
  }
}

function updateProfileDesc() {
  const p = profileConfigFor(selectedProfile);
  elProfileDesc.innerHTML = `<strong>${selectedProfile}</strong> · sub ${p.substeps} · col ${p.collisionIterations} · iter ${p.constraintIterations} · mpm ${p.mpmMode}${p.mpmEveryN && p.mpmEveryN > 1 ? ` /${p.mpmEveryN}` : ""} · cap ${p.mpmMaxParticles}`;
}

function renderControls() {
  elProfilePills.innerHTML = "";
  for (const item of PROFILES) {
    const b = document.createElement("button");
    b.className = `pill${selectedProfile === item.key ? " active" : ""}`;
    b.textContent = item.label;
    b.disabled = running;
    b.onclick = () => {
      selectedProfile = item.key;
      renderControls();
    };
    elProfilePills.appendChild(b);
  }

  elSizePills.innerHTML = "";
  for (const item of SIZE_CHOICES) {
    const b = document.createElement("button");
    b.className = `pill${selectedSize === item.key ? " active" : ""}`;
    b.textContent = item.label;
    b.disabled = running;
    b.onclick = () => {
      selectedSize = item.key;
      renderControls();
    };
    elSizePills.appendChild(b);
  }

  elScenePills.innerHTML = "";
  for (const sc of SCENARIOS) {
    const b = document.createElement("button");
    b.className = `pill${selectedScenarios.has(sc.id) ? " active" : ""}`;
    b.textContent = sc.label;
    b.title = sc.description;
    b.disabled = running;
    b.onclick = () => {
      if (selectedScenarios.has(sc.id)) {
        if (selectedScenarios.size > 1) selectedScenarios.delete(sc.id);
      } else {
        selectedScenarios.add(sc.id);
      }
      renderControls();
    };
    elScenePills.appendChild(b);
  }

  updateProfileDesc();
  elBtnRun.disabled = running || !runnerReady;
  elBtnStop.style.display = running ? "inline-flex" : "none";
}

function fpsClass(fps: number): string {
  if (fps >= 55) return "fps-good";
  if (fps >= 28) return "fps-warn";
  return "fps-bad";
}

function renderShareBar(report: BenchReport | null) {
  elShareBar.style.display = report ? "flex" : "none";
  elBtnUpload.style.display = report && uploadAvailable ? "inline-flex" : "none";
  if (!report) {
    elDiagDetails.style.display = "none";
    return;
  }
  const d = report.diagnostics;
  const errCount =
    (d.deviceLost ? 1 : 0) +
    d.shaderErrors.length +
    d.uncapturedGpuErrors.length +
    d.jsErrors.length +
    report.summary.casesCorrupt +
    report.summary.casesErrored;
  elDiagDetails.style.display = "block";
  elDiagSummary.textContent =
    errCount > 0
      ? `⚠️ Log diagnostyczny — wykryto ${errCount} błędów / ostrzeżeń`
      : `Log diagnostyczny (${d.events.length} zdarzeń, 0 błędów)`;
  const lines: string[] = [];
  if (d.deviceLost) lines.push(`DEVICE LOST (${d.deviceLost.reason}): ${d.deviceLost.message}`);
  for (const se of d.shaderErrors) lines.push(`WGSL [${se.shader}:${se.line}:${se.column}] ${se.message}`);
  for (const ge of d.uncapturedGpuErrors) lines.push(`GPU ERROR: ${ge}`);
  for (const je of d.jsErrors) lines.push(`JS ERROR: ${je}`);
  if (lines.length > 0) lines.push("---");
  lines.push(...d.events);
  elDiagLog.textContent = lines.join("\n");
}

function renderVerdict(report: BenchReport | null) {
  renderShareBar(report);
  if (!report || report.summary.casesRun === 0) {
    elVerdict.style.display = "none";
    return;
  }
  elVerdict.style.display = "grid";
  const s = report.summary;
  elVerdict.innerHTML = `
    <div class="metric">
      <div class="k">GeoMean FPS</div>
      <div class="v">${s.geoMeanFps.toFixed(1)}</div>
      <div class="s">avg ${s.avgEstFps.toFixed(1)} FPS</div>
    </div>
    <div class="metric">
      <div class="k">Rekomendacja</div>
      <div class="v">${escapeHtml(report.recommendedProfile ?? "—")}</div>
      <div class="s">profil: ${escapeHtml(report.profileKey ?? "—")}</div>
    </div>
    <div class="metric">
      <div class="k">Najcięższa</div>
      <div class="v">${s.worstStepMs.toFixed(1)} ms</div>
      <div class="s">${escapeHtml(s.worstCaseId ?? "—")}</div>
    </div>
    <div class="metric">
      <div class="k">Poprawność / Błędy</div>
      <div class="v" style="color:${s.totalGpuErrors === 0 && s.casesCorrupt === 0 && s.casesErrored === 0 && !s.deviceLost ? "var(--good)" : "var(--bad)"}">${s.casesCorrupt + s.casesErrored} / ${s.totalGpuErrors}</div>
      <div class="s">${s.deviceLost ? "DEVICE LOST!" : `quirki: ${s.quirksDetected.length} · ${s.casesRun} scen`}</div>
    </div>
  `;
}

function renderResultsTable(rows: readonly BenchCaseResult[]) {
  if (rows.length === 0) {
    elResultsWrap.innerHTML = `<div class="muted-empty">Trwa uruchamianie pierwszej sceny…</div>`;
    return;
  }
  const body = rows
    .map((r) => {
      const open = expandedRows.has(r.id);
      const top = r.topPasses[0];
      const topText = top ? `${top.label} ${top.msPerStep.toFixed(1)}ms` : "—";
      const mainRow =
        r.status === "error"
          ? `<tr class="row-item" data-id="${escapeHtml(r.id)}">
              <td><strong>${escapeHtml(r.title)}</strong></td>
              <td colspan="5" style="color:var(--bad)">ERROR: ${escapeHtml(r.error ?? "failed")}</td>
            </tr>`
          : `<tr class="row-item" data-id="${escapeHtml(r.id)}">
              <td><strong>${escapeHtml(r.title)}</strong>${r.status === "corrupt" ? ` <span class="q-pill q-fail" title="${escapeHtml(r.sanity?.issues.join("; ") ?? "GPU error")}">CORRUPT</span>` : ""} <span style="color:var(--muted)">${open ? "▾" : "▸"}</span></td>
              <td class="num">${r.counts.particles}/${r.counts.constraints}/${r.counts.mpm}</td>
              <td class="num">${r.stepWallMs.toFixed(1)} ms</td>
              <td class="num col-gpu">${r.gpuMs !== null ? `${r.gpuMs.toFixed(1)} ms` : "—"}</td>
              <td class="num"><span class="fps-pill ${r.status === "corrupt" ? "fps-bad" : fpsClass(r.estFps)}">${r.estFps.toFixed(1)}</span></td>
              <td class="col-top" style="color:var(--muted)" title="${escapeHtml(topText)}">${escapeHtml(topText)}</td>
            </tr>`;

      if (!open || r.status === "error") return mainRow;

      const passHtml =
        r.topPasses.length > 0
          ? `<div class="pass-list">
              ${r.topPasses
                .slice(0, 8)
                .map(
                  (p) => `<div class="pass-row">
                    <span>${escapeHtml(p.label)} <span style="color:var(--muted)">×${p.callsPerStep}</span></span>
                    <div class="pass-bar-bg"><div class="pass-bar-fg" style="width:${Math.min(100, p.share * 100).toFixed(1)}%"></div></div>
                    <span class="num">${p.msPerStep.toFixed(2)} ms</span>
                    <span class="num" style="color:var(--muted)">${Math.round(p.share * 100)}%</span>
                  </div>`,
                )
                .join("")}
            </div>`
          : `<span style="color:var(--muted)">Brak danych timestamp-query na tym GPU.</span>`;

      const sanityLine = r.sanity
        ? r.sanity.ok
          ? `<span style="color:var(--good)">sanity OK</span> (Δ=${r.sanity.centroidShift} wu${r.sanity.brokenConstraints > 0 ? `, zerwane więzy: ${r.sanity.brokenConstraints}` : ""})`
          : `<span style="color:var(--bad)">sanity FAIL: ${escapeHtml(r.sanity.issues.join("; "))}</span>`
        : "";

      const detailRow = `<tr class="pass-detail">
        <td colspan="6">
          <div style="margin-bottom:6px;color:var(--muted)">
            GPU: <strong>${r.gpuMs !== null ? `${r.gpuMs.toFixed(2)} ms` : "—"}</strong> · p50: <strong>${r.stepP50Ms.toFixed(2)} ms</strong> · p95: <strong>${r.stepP95Ms.toFixed(2)} ms</strong> · render: <strong>${r.renderMs.toFixed(2)} ms</strong> · kroki: ${r.stepsMeasured} · ścianki: ${r.counts.faces}${sanityLine ? ` · ${sanityLine}` : ""}${r.gpuErrors.length ? ` · <span style="color:var(--bad)">GPU errors: ${r.gpuErrors.length}</span>` : ""}
          </div>
          ${passHtml}
        </td>
      </tr>`;

      return mainRow + detailRow;
    })
    .join("");

  elResultsWrap.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Scena</th>
          <th class="num">P/C/MPM</th>
          <th class="num">Krok</th>
          <th class="num col-gpu">GPU</th>
          <th class="num">FPS</th>
          <th class="col-top">Top pass</th>
        </tr>
      </thead>
      <tbody>${body}</tbody>
    </table>
  `;

  elResultsWrap.querySelectorAll<HTMLTableRowElement>("tr.row-item").forEach((tr) => {
    tr.onclick = () => {
      const id = tr.dataset.id!;
      if (expandedRows.has(id)) expandedRows.delete(id);
      else expandedRows.add(id);
      renderResultsTable(liveResults);
    };
  });
}

const runner = new BenchRunner(elCanvas);
let runnerReady = false;

function fitCanvas() {
  const dpr = Math.min(isTouch ? 1.5 : 2, window.devicePixelRatio || 1);
  runner.resize(elCanvasWrap.clientWidth * dpr, elCanvasWrap.clientHeight * dpr);
}

async function runBenchmark() {
  if (!runnerReady || running) return;
  const sizes: readonly SizeTier[] = selectedSize === "ALL" ? SIZE_TIERS : [selectedSize];
  const scenarios = SCENARIOS.map((s) => s.id).filter((id) => selectedScenarios.has(id));
  const cases = buildCaseList(scenarios, sizes);
  if (cases.length === 0) return;

  running = true;
  liveResults = [];
  expandedRows.clear();
  renderControls();
  renderVerdict(null);
  renderResultsTable(liveResults);
  elProgFill.style.width = "0%";
  elProgPct.textContent = "0%";

  try {
    const report = await runner.runSuite(cases, selectedProfile, {
      onCaseStart(spec, idx, total) {
        elHudScene.textContent = `${spec.title} (${idx + 1}/${total})`;
        elProgLabel.textContent = `${spec.title} — ładowanie (${spec.hint})…`;
      },
      onCaseProgress(spec, phase, counts, pct) {
        elHudScene.textContent = `${spec.title} · ${phase}`;
        elHudCounts.textContent = `P ${counts.particles} · C ${counts.constraints} · MPM ${counts.mpm}`;
        elProgLabel.textContent = `${spec.title} — ${phase}`;
        elProgPct.textContent = `${Math.round(pct)}%`;
        elProgFill.style.width = `${pct.toFixed(1)}%`;
      },
      onCaseDone(res) {
        liveResults.push(res);
        renderResultsTable(liveResults);
      },
      onDeviceLost(info) {
        showError(`GPU device lost (${info.reason}): ${info.message}\nCzęściowy raport + log błędów są gotowe do udostępnienia poniżej.`);
      },
    });
    lastReport = report;
    (window as any).__salinaBenchReport = report;
    renderVerdict(report);
    elProgLabel.textContent = `Gotowe — ${report.summary.casesRun} scen · rekomendacja: ${report.recommendedProfile ?? "—"}`;
    elProgPct.textContent = "100%";
    elProgFill.style.width = "100%";
    elHudScene.textContent = `Zakończono · GeoMean ${report.summary.geoMeanFps.toFixed(1)} FPS`;
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    running = false;
    renderControls();
  }
}

elBtnRun.onclick = () => void runBenchmark();
elBtnStop.onclick = () => {
  runner.abort();
  elProgLabel.textContent = "Przerywanie po bieżącym kroku…";
};

elBtnShare.onclick = async () => {
  if (!lastReport) return;
  const outcome = await shareReport(lastReport);
  if (outcome === "shared") showToast("Udostępniono raport!");
  else if (outcome === "copied") showToast("Skopiowano raport Markdown do schowka");
};

elBtnCopyMd.onclick = async () => {
  if (!lastReport) return;
  await copyText(formatMarkdown(lastReport));
  showToast("Skopiowano raport Markdown");
};

elBtnCopyJson.onclick = async () => {
  if (!lastReport) return;
  await copyText(JSON.stringify(lastReport, null, 2));
  showToast("Skopiowano pełny JSON urządzenia i benchmarku");
};

elBtnDlJson.onclick = () => {
  if (!lastReport) return;
  downloadJson(lastReport);
  showToast("Pobrano plik JSON");
};

elBtnUpload.onclick = async () => {
  if (!lastReport) return;
  elBtnUpload.disabled = true;
  try {
    const res = await fetch(SUBMIT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(lastReport, null, 2),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json().catch(() => ({}))) as { file?: string };
    showToast(`Wysłano raport: ${data.file ?? "OK"}`);
  } catch (err) {
    showToast(`Błąd wysyłki: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    elBtnUpload.disabled = false;
  }
};

async function boot() {
  window.addEventListener("error", (e) => {
    runner.recordJsError(`${e.message} @ ${e.filename}:${e.lineno}`);
  });
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    runner.recordJsError(`unhandledrejection: ${r instanceof Error ? r.message : String(r)}`);
  });

  renderControls();
  fitCanvas();
  new ResizeObserver(fitCanvas).observe(elCanvasWrap);

  if (!uploadAvailable) {
    fetch(SUBMIT_URL, { method: "HEAD" })
      .then((r) => {
        uploadAvailable = r.ok || r.status === 204;
        if (lastReport) renderShareBar(lastReport);
      })
      .catch(() => {
        uploadAvailable = false;
      });
  }

  const bootRes = await runner.init((stage) => {
    elProgLabel.textContent = stage;
  });
  renderCapabilitiesAndQuirks(bootRes.capabilities, bootRes.quirks);

  // Od razu udostępniamy raport urządzenia + quirków (nawet jeśli Salina nie uruchomiła się na tym GPU!).
  lastReport = runner.buildDeviceOnlyReport();
  (window as any).__salinaBenchReport = lastReport;
  renderShareBar(lastReport);

  const gpuName = gpuShortName(bootRes.capabilities);
  elGpuBar.innerHTML = `
    <span class="badge"><strong>${escapeHtml(gpuName)}</strong></span>
    ${bootRes.salinaInitMs !== null ? `<span class="badge">init <strong>${bootRes.salinaInitMs.toFixed(0)} ms</strong></span>` : ""}
    <span class="badge">timestamps <strong>${bootRes.capabilities.hasTimestampQuery ? "ON" : "OFF"}</strong></span>
  `;

  if (bootRes.salinaReady) {
    runnerReady = true;
    elProgLabel.textContent = "Sondy GPU zakończone — wybierz profil i kliknij Uruchom";
    renderControls();
    if (qs.get("autorun") === "1") void runBenchmark();
  } else {
    elProgLabel.textContent = "Salina nie wystartowała — możesz nadal wysłać raport urządzenia i quirków!";
    showError(
      `Salina nie mogła się uruchomić na tym GPU (${bootRes.salinaError ?? "nieznany błąd"}).\nRaport możliwości GPU i sond quirków jest gotowy poniżej — kliknij Share / Copy JSON, żeby dodać to urządzenie do bazy.`,
    );
  }
}

void boot();

// Panel błędów + raport "Copy details" do zgłoszeń od testerów.
// Zbiera: adapter/limity GPU, UA, knoby URL, postęp kompilacji (który endpoint), stan
// engine, oraz ring-buffer zdarzeń (uncaptured GPU errors, pageerror, unhandledrejection,
// device lost). Panel pokazujemy przy błędach fatalnych (boot fail / device lost);
// pozostałe zdarzenia tylko dopisują się do raportu.
import type { AppEngine } from "../../sandbox/src/core/AppEngine";

const t0 = performance.now();
const events: string[] = [];
let lastProgress = "brak (przed kompilacją)";
let engineRef: AppEngine | null = null;

export function record(kind: string, msg: string) {
  events.push(`[+${((performance.now() - t0) / 1000).toFixed(1)}s] ${kind}: ${msg}`);
  if (events.length > 60) events.shift();
}

export function recordProgress(done: number, total: number, endpoint: string) {
  lastProgress = `${done}/${total} ${endpoint}`;
}

/** Podpina zbieranie zdarzeń. Wołać raz na starcie (window) i raz po init (device). */
export function attachWindowHandlers() {
  window.addEventListener("error", (e) => record("js-error", `${e.message} @ ${e.filename}:${e.lineno}`));
  window.addEventListener("unhandledrejection", (e) =>
    record("unhandled-rejection", String(e.reason instanceof Error ? e.reason.message : e.reason)),
  );
}

export function attachEngine(engine: AppEngine, onFatal: (title: string, detail: string) => void) {
  engineRef = engine;
  engine.device.addEventListener("uncapturederror", (ev) => {
    const err = (ev as GPUUncapturedErrorEvent).error;
    record("gpu-uncaptured", err.message);
  });
  void engine.device.lost.then((info) => {
    record("device-lost", `${info.reason}: ${info.message}`);
    onFatal("GPU device lost", `${info.reason}: ${info.message}`);
  });
}

async function gpuInfo(): Promise<string> {
  const lines: string[] = [];
  try {
    const dev = engineRef?.device as (GPUDevice & { adapterInfo?: GPUAdapterInfo }) | undefined;
    let info: GPUAdapterInfo | undefined = dev?.adapterInfo;
    let limits: GPUSupportedLimits | undefined = dev?.limits;
    if (!info) {
      // Boot padł przed device — pytamy o adapter tylko dla raportu.
      const adapter = await navigator.gpu?.requestAdapter();
      info = adapter?.info;
      limits = adapter?.limits;
    }
    if (info) {
      lines.push(
        `adapter: ${info.vendor ?? "?"} | ${info.architecture ?? "?"} | ${info.device ?? "?"} | ${info.description ?? ""}`.trim(),
      );
    }
    if (limits) {
      const keys: (keyof GPUSupportedLimits)[] = [
        "maxStorageBuffersPerShaderStage",
        "maxComputeInvocationsPerWorkgroup",
        "maxComputeWorkgroupStorageSize",
        "maxBufferSize",
        "maxStorageBufferBindingSize",
      ];
      lines.push(`limits: ${keys.map((k) => `${String(k)}=${String(limits![k])}`).join(", ")}`);
    }
  } catch (e) {
    lines.push(`gpuInfo failed: ${String(e)}`);
  }
  if (lines.length === 0) lines.push("adapter: niedostępny (brak WebGPU?)");
  return lines.join("\n");
}

export async function buildReport(title: string, detail: string): Promise<string> {
  const p = engineRef?.physics;
  const state = p
    ? `ready=${p.ready} frame=${p.frameCount} xpbd=${p.particleCount} mpm=${p.mpmParticleCount} constraints=${p.constraintCount}`
    : "brak";
  return [
    `=== Salina Toy error report ===`,
    `time: ${new Date().toISOString()}  (t+${((performance.now() - t0) / 1000).toFixed(1)}s)`,
    `url: ${location.href}`,
    `ua: ${navigator.userAgent}`,
    await gpuInfo(),
    `compile progress: ${lastProgress}`,
    `engine: ${state}`,
    ``,
    `ERROR: ${title}`,
    detail,
    ``,
    `--- zdarzenia (ostatnie ${events.length}) ---`,
    ...events,
  ].join("\n");
}

/** Pokazuje panel błędu z przyciskiem Copy details (clipboard + fallback zaznaczenia). */
export function showErrorPanel(errorEl: HTMLElement, title: string, detail: string) {
  errorEl.innerHTML = "";
  errorEl.style.display = "block";

  const h = document.createElement("div");
  h.style.cssText = "font-weight:600;margin-bottom:6px";
  h.textContent = title;
  const pre = document.createElement("pre");
  pre.style.cssText =
    "white-space:pre-wrap;word-break:break-word;font-size:12px;max-height:40vh;overflow-y:auto;margin:0 0 10px";
  pre.textContent = detail;

  const row = document.createElement("div");
  row.style.cssText = "display:flex;gap:8px;flex-wrap:wrap";
  const sendBtn = document.createElement("button");
  sendBtn.textContent = "Wyślij raport";
  sendBtn.style.cssText =
    "padding:8px 14px;border-radius:8px;border:1px solid #ffb3c0;background:#ffb3c0;color:#1a1a1a;font-size:13px;cursor:pointer;font-weight:600";
  sendBtn.addEventListener("click", () => {
    sendBtn.disabled = true;
    sendBtn.textContent = "Wysyłanie…";
    void buildReport(title, detail)
      .then((report) =>
        fetch("/api/error-report", { method: "POST", headers: { "Content-Type": "text/plain" }, body: report }),
      )
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        sendBtn.textContent = "Wysłano ✓";
      })
      .catch(() => {
        sendBtn.disabled = false;
        sendBtn.textContent = "Nie wysłano — spróbuj ponownie";
      });
  });
  row.appendChild(sendBtn);
  const copyBtn = document.createElement("button");
  copyBtn.textContent = "Copy details";
  copyBtn.style.cssText =
    "padding:8px 14px;border-radius:8px;border:1px solid #ffb3c0;background:transparent;color:#ffb3c0;font-size:13px;cursor:pointer";
  copyBtn.addEventListener("click", () => {
    void buildReport(title, detail).then(async (report) => {
      try {
        await navigator.clipboard.writeText(report);
        copyBtn.textContent = "Copied ✓";
      } catch {
        // Fallback: pokaż raport w <pre> i zaznacz — ręczne kopiowanie.
        pre.textContent = report;
        const range = document.createRange();
        range.selectNodeContents(pre);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        copyBtn.textContent = "Zaznaczone — skopiuj ręcznie";
      }
    });
  });
  const reloadBtn = document.createElement("button");
  reloadBtn.textContent = "Reload";
  reloadBtn.style.cssText = copyBtn.style.cssText;
  reloadBtn.addEventListener("click", () => location.reload());
  row.appendChild(copyBtn);
  row.appendChild(reloadBtn);

  errorEl.appendChild(h);
  errorEl.appendChild(pre);
  errorEl.appendChild(row);
}

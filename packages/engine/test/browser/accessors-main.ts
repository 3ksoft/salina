import { ACCESSOR_CASES, runAccessorCheck } from "../../src/testing/accessorsCheck";

const status = document.querySelector<HTMLDivElement>("#status")!;
const output = document.querySelector<HTMLPreElement>("#output")!;

function log(message: string) {
  output.textContent += `${message}\n`;
  console.log(message);
}

async function main() {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) throw new Error("WebGPU niedostępne");
  const device = await adapter.requestDevice();
  let failures = 0;
  for (const c of ACCESSOR_CASES) {
    const r = await runAccessorCheck(device, c);
    failures += r.failed.length;
    log(`${r.failed.length ? "✗" : "✓"} ${r.type}: ${r.getters} getterów, ${r.setters} setterów`);
    for (const label of r.failed) log(`    ✗ ${label}`);
    if (r.skipped.length) log(`    (bez porównania wprost: ${r.skipped.join(", ")})`);
  }
  status.textContent = failures ? `FAILED (${failures})` : "OK";
  status.className = failures ? "error" : "ok";
}

main().catch((error) => {
  status.textContent = "FAILED";
  status.className = "error";
  log(`✗ ${error instanceof Error ? error.message : String(error)}`);
  console.error(error);
});

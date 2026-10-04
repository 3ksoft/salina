// Środowisko procesu, który ma dostać adapter WebGPU z Dawna (npm `webgpu`) bez przeglądarki.
//
// Dawn ładuje libvulkan przez dlopen, a ten patrzy tylko na LD_LIBRARY_PATH z chwili startu
// procesu — dlatego nie da się tego naprawić w samym procesie testów, tylko w env dziecka.
// Na NixOS libvulkan.so.1 nie leży w żadnym profilu (/run/opengl-driver/lib ma same ICD), więc
// bez `nix develop` requestAdapter() zwracał null. Kolejność:
//   1. LD_LIBRARY_PATH już ma libvulkan (nix develop / direnv) — bierzemy jak jest,
//   2. inaczej `nix build nixpkgs#vulkan-loader` (systemowy flake, bez pobierania; ~2 s
//      za pierwszym razem, potem ścieżka z cache w node_modules/.cache).
// Uwaga: w /nix/store leżą też 32-bitowe buildy loadera — "wrong ELF class: ELFCLASS32".
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const OPENGL_DRIVER_LIB = "/run/opengl-driver/lib";
const NVIDIA_ICD = "/run/opengl-driver/share/vulkan/icd.d/nvidia_icd.json";
const CACHE_FILE = path.resolve(import.meta.dir, "../node_modules/.cache/salina-gpu/vulkan-loader");

const hasLoader = (dir: string) => existsSync(path.join(dir, "libvulkan.so.1"));

function nixVulkanLoaderLib(): string | undefined {
  try {
    const cached = readFileSync(CACHE_FILE, "utf8").trim();
    if (hasLoader(cached)) return cached;
  } catch {}
  const built = Bun.spawnSync(["nix", "build", "--no-link", "--print-out-paths", "nixpkgs#vulkan-loader"], {
    stderr: "pipe",
  });
  const lib = path.join(built.stdout.toString().trim(), "lib");
  if (built.exitCode !== 0 || !hasLoader(lib)) return undefined;
  mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  writeFileSync(CACHE_FILE, lib);
  return lib;
}

export function gpuEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  const dirs = (env.LD_LIBRARY_PATH ?? "").split(":").filter(Boolean);
  if (!dirs.some(hasLoader)) {
    const lib = nixVulkanLoaderLib();
    if (!lib) {
      console.warn("[gpu] nie znalazłem libvulkan.so.1 — odpal przez `nix develop` albo ustaw LD_LIBRARY_PATH");
    } else {
      dirs.push(lib);
    }
  }
  // ICD NVIDII wskazuje sterownik po samej nazwie pliku, więc jego katalog też musi być na ścieżce.
  if (existsSync(OPENGL_DRIVER_LIB) && !dirs.includes(OPENGL_DRIVER_LIB)) dirs.unshift(OPENGL_DRIVER_LIB);
  env.LD_LIBRARY_PATH = dirs.join(":");
  // Jak flake.nix: bez tego loader widzi też lvp (llvmpipe) i resztę ICD mesy.
  if (!env.VK_ICD_FILENAMES && !env.VK_DRIVER_FILES && existsSync(NVIDIA_ICD)) {
    env.VK_ICD_FILENAMES = NVIDIA_ICD;
    env.VK_DRIVER_FILES = NVIDIA_ICD;
  }
  return env;
}

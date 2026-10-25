// Renderer w trybie offscreen (setOffscreen): obraz w teksturze `output` zamiast na kanwie — gra
// składa go sama, np. kilka widoków na jednej kanwie.
import { assert, assertApprox, type UnitTest, test } from "../../../engine/src/testing/harness";
import { Renderer } from "../../../renderer/src/core/Renderer";

/** Kanwa-atrapa (Node nie ma DOM). getCurrentTexture rzuca: renderer offscreen nie może jej dotknąć. */
function fakeCanvas(width: number, height: number): HTMLCanvasElement {
  const context = {
    configure() {},
    getCurrentTexture(): GPUTexture {
      throw new Error("renderer offscreen sięgnął po teksturę kanwy");
    },
  };
  return { width, height, getContext: () => context } as unknown as HTMLCanvasElement;
}

/** Odczyt tekstury bgra8unorm: piksel (x, y) jako [r, g, b, a] 0..255. */
async function readPixels(device: GPUDevice, tex: GPUTexture): Promise<(x: number, y: number) => number[]> {
  const bytesPerRow = Math.ceil((tex.width * 4) / 256) * 256;
  const buf = device.createBuffer({ size: bytesPerRow * tex.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow }, [tex.width, tex.height]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const data = new Uint8Array(buf.getMappedRange().slice(0));
  buf.unmap();
  buf.destroy();
  return (x, y) => {
    const o = y * bytesPerRow + x * 4;
    return [data[o + 2]!, data[o + 1]!, data[o]!, data[o + 3]!];
  };
}

export const RENDERER_TESTS: UnitTest[] = [
  test("12.1 renderer offscreen: obraz w teksturze output, rozmiar i kamera z tekstury, kanwa nietknięta", async (p, device) => {
    const r = new Renderer(device, fakeCanvas(7, 5));
    await r.init(p);
    r.setOffscreen({ width: 64, height: 32 });
    assert(r.width === 64 && r.height === 32, `rozmiar ${r.width}×${r.height}, oczekiwano 64×32`);
    // Pół wysokości kadru 4 wu (zoom = 50 / halfH), proporcje tekstury 2:1 → x od −8 do 8.
    r.updateCamera(new Float32Array([0, 0]), 50 / 4);
    r.setRenderables([{ id: 1, kind: "sdf", shape: "circle", position: [4, 0], size: [1, 1], color: [1, 0, 0, 1] }]);
    r.render();
    const out = r.output;
    assert(out !== null && out.width === 64 && out.height === 32, "brak tekstury output 64×32");
    const px = await readPixels(device, out!);
    // Świat (4, 0) → piksel (48, 16); (−4, 0) → (16, 16), tam samo tło.
    const c = px(48, 16);
    assert(c[0]! > 240 && c[1]! < 16 && c[2]! < 16 && c[3]! > 240, `środek koła (48, 16) = ${c}, oczekiwano czerwieni`);
    const bg = px(16, 16);
    assert(bg[0]! < 64, `tło (16, 16) = ${bg}, oczekiwano koloru czyszczenia`);
    const w = r.canvasToWorld(48, 16);
    assertApprox(w[0], 4, 1e-4, "canvasToWorld x z rozmiaru tekstury");
    assertApprox(w[1], 0, 1e-4, "canvasToWorld y z rozmiaru tekstury");
    r.setOffscreen(null);
    assert(r.output === null && r.width === 7 && r.height === 5, "setOffscreen(null) nie wrócił do kanwy");
  }),
];

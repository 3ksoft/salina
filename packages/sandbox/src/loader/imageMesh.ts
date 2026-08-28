// Wektoryzacja obrazka → poligony fizyki (port BrowserMeshExtractor z projektu pajonk).
// Pipeline: dataURL → canvas ImageData → maska binarna (alfa + chroma-key cyan) →
// d3-contour (marching squares, poziom 0) → simplify-js (RDP) → największy outer + jego dziury.
// Współrzędne wynikowe są w PIKSELACH obrazka (y w dół) — loader mapuje je na world przez
// transform elementu image (x/y/width/height/angle) i toWorld.

import { contours } from "d3-contour";
import simplify from "simplify-js";

export type ImagePolygons = {
  /** Największy kontur zewnętrzny (px obrazka). */
  outer: { x: number; y: number }[];
  /** Dziury należące do tego konturu (px obrazka). */
  holes: { x: number; y: number }[][];
  /** Naturalne wymiary obrazka w px. */
  width: number;
  height: number;
};

const CONFIG = {
  // Piksele "tła" wycinane jak przezroczystość — klasyczny chroma-key (cyjan, jak w pajonk).
  CHROMA_KEY: { r: 0, g: 255, b: 255 },
  COLOR_TOLERANCE: 80,
  // Próg alfa poniżej którego piksel jest pusty.
  ALPHA_THRESHOLD: 50,
  // Tolerancja RDP w px obrazka (większa = mniej punktów obwodu).
  SIMPLIFY_TOLERANCE: 2.5,
  // Ignoruj skrawki o polu poniżej tylu px².
  MIN_AREA_PX: 64,
};

const shoelace = (pts: { x: number; y: number }[]): number => {
  let area = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    area += (pts[j]!.x + pts[i]!.x) * (pts[j]!.y - pts[i]!.y);
  }
  return area / 2;
};

const colorDistance = (r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number =>
  Math.sqrt((r1 - r2) ** 2 + (g1 - g2) ** 2 + (b1 - b2) ** 2);

// -1 kompensuje wirtualną ramkę przezroczystości dodaną wokół grida (patrz niżej).
const processRing = (points: number[][]): { x: number; y: number }[] =>
  simplify(points.map((p) => ({ x: p[0]! - 1, y: p[1]! - 1 })), CONFIG.SIMPLIFY_TOLERANCE, true);

async function loadImageData(dataURL: string): Promise<ImageData | null> {
  const img = new Image();
  img.src = dataURL;
  try {
    // decode() GWARANTUJE zdekodowaną bitmapę przed drawImage. Samo `onload` potrafi odpalić
    // się przed faktycznym dekodem (zajęty main thread przy starcie appki: WebGPU init +
    // React mount) → drawImage malował PUSTKĘ i maska wychodziła cała przezroczysta.
    await img.decode();
  } catch (err) {
    console.warn("imageMesh: decode obrazka nie powiódł się", err);
    return null;
  }
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  // willReadFrequently: wymusza software'owy raster/readback. Bez tego chromium z rasterem
  // Vulkan (Linux, --enable-features=Vulkan) potrafi zwracać SAME ZERA z getImageData po
  // drawImage dekodowanego <img> — maska wychodziła pusta i wektoryzacja "nie znajdowała konturu".
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    console.warn("imageMesh: brak kontekstu 2D do rasteryzacji obrazka");
    return null;
  }
  ctx.drawImage(img, 0, 0);
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

export function extractPolygonsFromImageData(imgData: ImageData): ImagePolygons | null {
  const { width, height } = imgData;
  const data = imgData.data;
  // Wirtualna ramka -1 (1px) wokół obrazka: W PEŁNI nieprzezroczysty PNG nie ma żadnego
  // przejścia przez próg → marching squares nie znajdowało konturu ("wektoryzacja nie
  // znalazła konturu"). Z ramką kontur zewnętrzny istnieje zawsze (= obrys obrazka).
  // Współrzędne wyników przesuwamy o -1 z powrotem do px obrazka.
  const gw = width + 2;
  const gh = height + 2;
  const gridValues = new Float32Array(gw * gh).fill(-1);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const rgbIdx = (y * width + x) * 4;
      const r = data[rgbIdx]!;
      const g = data[rgbIdx + 1]!;
      const b = data[rgbIdx + 2]!;
      const a = data[rgbIdx + 3]!;
      const empty =
        a < CONFIG.ALPHA_THRESHOLD ||
        colorDistance(r, g, b, CONFIG.CHROMA_KEY.r, CONFIG.CHROMA_KEY.g, CONFIG.CHROMA_KEY.b) < CONFIG.COLOR_TOLERANCE;
      gridValues[(y + 1) * gw + (x + 1)] = empty ? -1 : 1;
    }
  }

  // d3-contour przyjmuje ArrayLike<number>; typy deklarują number[] — stąd rzutowanie.
  const contourData = contours().size([gw, gh]).contour(gridValues as unknown as number[], 0);

  // d3-contour (MultiPolygon): każdy polygon = [outer, ...holes]. Bierzemy największy outer
  // z jego dziurami (jak pajonk); mniejsze wyspy sygnalizujemy warnem w loaderze.
  let best: { outer: { x: number; y: number }[]; holes: { x: number; y: number }[][]; area: number } | null = null;
  let outersCount = 0;
  for (const polygon of contourData.coordinates) {
    if (polygon.length === 0) continue;
    const outer = processRing(polygon[0]!);
    const area = Math.abs(shoelace(outer));
    if (area <= CONFIG.MIN_AREA_PX) continue;
    outersCount++;
    if (best && area <= best.area) continue;
    const holes: { x: number; y: number }[][] = [];
    for (let i = 1; i < polygon.length; i++) {
      const hole = processRing(polygon[i]!);
      if (Math.abs(shoelace(hole)) > CONFIG.MIN_AREA_PX) holes.push(hole);
    }
    best = { outer, holes, area };
  }
  if (!best) return null;
  if (outersCount > 1) {
    console.warn(`imageMesh: obrazek ma ${outersCount} wysp — biorę największą (reszta pominięta).`);
  }
  return { outer: best.outer, holes: best.holes, width, height };
}

export async function extractImagePolygons(dataURL: string): Promise<ImagePolygons | null> {
  const imgData = await loadImageData(dataURL);
  if (!imgData) return null;
  return extractPolygonsFromImageData(imgData);
}

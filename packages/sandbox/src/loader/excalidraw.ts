import type { World } from "miniplex";
import { createGridMeshFromPolygons } from "../../../engine/src/core/Mesh";
import { orientPolygon } from "../../../engine/src/core/Polygon";
import { extractImagePolygons, type ImagePolygons } from "./imageMesh";
import {
  type Constraint,
  DEFAULT_FLUID_MATERIALS,
  DEFAULT_GAS_MATERIALS,
  DEFAULT_SOLID_MATERIALS,
  type FluidType,
  type GasType,
  type MeshObject,
  type MpmParticle,
  type MpmType,
  type Particle,
  type SdfShape,
  serializeSdfShape,
  serializeSolidType,
  type SolidType,
} from "../../../engine/src/util";
import type { Physics } from "../../../engine/src/physics/Physics";
import type { Entity, ScheduleComp } from "../types";
import {
  AREA_CONSTRAINT_BASE_COMPLIANCE,
  BENDING_BASE_COMPLIANCE,
  MESH_BENDING_BASE_COMPLIANCE,
  CONSTRAINT_BASE_COMPLIANCE,
  MESH_CONSTRAINT_DEFAULT_BREAK,
  particleMassFromMaterial,
} from "./xpbdMaterialPhysics";
import {
  propBool,
  propNumber,
  propString,
  readSalinaData,
  type SalinaCustomData,
} from "./salinaCustomData";

// === Loader-lokalne odpowiedniki usuniętego imperatywnego API silnika ===
// Silnik świadomie odchudzono do bulk-API (spawnMeshObject / spawnMpm) + simulation.*.
// Loader mapuje fluidy i gazy na spawnMpm(MpmParticle[]).
// (Nie odtwarzamy 1:1 starego zachowania — patrz decyzja "engine = źródło prawdy".)

const MPM_MATERIALS = { ...DEFAULT_FLUID_MATERIALS, ...DEFAULT_GAS_MATERIALS };

const mpmParticleMass = (type: FluidType | GasType, spacing: number): number =>
  MPM_MATERIALS[type].density * spacing * spacing;

const jitterOffset = (spacing: number, jitterPercent: number): number =>
  (Math.random() - 0.5) * spacing * (jitterPercent / 100);

const spawnFluidBox = (
  physics: Physics,
  opts: {
    x: number;
    y: number;
    width: number;
    height: number;
    type: FluidType | GasType;
    spacing: number;
    particleSize?: number;
    jitter: number;
    temp?: number;
  },
): void => {
  const startX = opts.x - opts.width / 2;
  const endX = opts.x + opts.width / 2;
  const startY = opts.y - opts.height / 2;
  const endY = opts.y + opts.height / 2;
  const parts: MpmParticle[] = [];
  for (let px = startX + opts.spacing / 2; px < endX; px += opts.spacing) {
    for (let py = startY + opts.spacing / 2; py < endY; py += opts.spacing) {
      const jx = jitterOffset(opts.spacing, opts.jitter);
      const jy = jitterOffset(opts.spacing, opts.jitter);
      parts.push({
        kind: "mpm_particle",
        pos: [px + jx, py + jy],
        vel: [0, 0],
        C0: [0, 0],
        C1: [0, 0],
        F0: [1, 0],
        F1: [0, 1],
        mass: mpmParticleMass(opts.type, opts.spacing),
        radius: opts.particleSize ?? opts.spacing,
        temp: opts.temp ?? 20,
        J: 1,
        // Ujemna temperatura zadana jako warunek początkowy oznacza lód w równowadze.
        // Woda chłodzona już podczas symulacji przechodzi przez plateau latentHeat.
        solidFraction: opts.type === "water" && (opts.temp ?? 20) < 0 ? 1 : 0,
        material: opts.type,
      });
    }
  }
  if (parts.length) physics.spawnMpm(parts);
};

const spawnFluidCircle = (
  physics: Physics,
  opts: {
    x: number;
    y: number;
    radius: number;
    type: FluidType | GasType;
    spacing: number;
    particleSize?: number;
    jitter: number;
    temp?: number;
  },
): void => {
  const r2 = opts.radius * opts.radius;
  const parts: MpmParticle[] = [];
  for (let px = opts.x - opts.radius; px <= opts.x + opts.radius; px += opts.spacing) {
    for (let py = opts.y - opts.radius; py <= opts.y + opts.radius; py += opts.spacing) {
      const dx = px - opts.x;
      const dy = py - opts.y;
      if (dx * dx + dy * dy <= r2) {
        const jx = jitterOffset(opts.spacing, opts.jitter);
        const jy = jitterOffset(opts.spacing, opts.jitter);
        parts.push({
          kind: "mpm_particle",
          pos: [px + jx, py + jy],
          vel: [0, 0],
          C0: [0, 0],
          C1: [0, 0],
          F0: [1, 0],
          F1: [0, 1],
          mass: mpmParticleMass(opts.type, opts.spacing),
          radius: opts.particleSize ?? opts.spacing,
          temp: opts.temp ?? 20,
          J: 1,
          solidFraction: opts.type === "water" && (opts.temp ?? 20) < 0 ? 1 : 0,
          material: opts.type,
        });
      }
    }
  }
  if (parts.length) physics.spawnMpm(parts);
};

// Pojedyncze źródło prawdy dla appearance ID — kanoniczna kolejność trzymana w
// schema-generated `serializeSolidType` (gpu.ts). Bez duplikatu listy.
const _matProbe = new DataView(new ArrayBuffer(1));
const xpbdMaterialAppearance = (mat: SolidType): number => {
  serializeSolidType(mat, _matProbe, 0);
  return _matProbe.getUint8(0);
};

// Parametry constraintów per-materiał (compliance/break skalowane sztywnością/kruchością,
// masa z density) — patrz xpbdMaterialPhysics.ts. Distance + area razem trzymają mesh:
// distance utrzymuje długości krawędzi, area trzyma signed area trójkąta (anti-shear +
// anti-inwersja). Bez area miękkie materiały (guma, styrofoam) ścinają się w kolce.
// Area constraint NIE pęka — zerwany = trójkąt zdegenerowany, mesh by się zapadał.

interface ExcEl {
  id: string;
  type: "rectangle" | "ellipse" | "line" | "diamond" | "text" | "arrow" | "image";
  x: number;
  y: number;
  width: number;
  height: number;
  angle?: number; // radiany, rotacja wokół (x + w/2, y + h/2) w screen-space (Y w dół)
  backgroundColor?: string;
  strokeColor?: string;
  strokeStyle?: "solid" | "dashed" | "dotted";
  roughness?: 0 | 1 | 2;
  points?: number[][];
  link?: string | null;
  isDeleted?: boolean;
  // Excalidraw zaokrąglone narożniki: null (kanciasty) lub { type: 1|2|3 } (proportional).
  // Sam radius nie jest w danych — render liczy go z width/height + typu.
  roundness?: { type: number } | null;
  // Text label dla shape/arrow przez bound text element (po ID). Sam text-element
  // ma `text` i `containerId` wskazujący na rodzica.
  text?: string;
  containerId?: string | null;
  boundElements?: { type: string; id: string }[] | null;
  // Excalidraw przy drop library item tworzy wspólny `groupId` dla wszystkich
  // elementów presetu — używane do pairowania arrow↔shape gdy label powtórzony.
  groupIds?: string[];
  customData?: unknown;
  // Element type "image": referencja do scene.files (dataURL PNG/WebP).
  fileId?: string | null;
}

interface ExcScene {
  elements: ExcEl[];
  /** Pliki excalidraw (obrazki) po fileId — źródło dataURL dla wektoryzacji image→mesh. */
  files?: Record<string, { dataURL: string; mimeType?: string }>;
}

export interface LoadOptions {
  /** Excalidraw pixels per 1 world unit. Default: 10 px = 1 unit. */
  scale?: number;
  /** Spawn density for closed-line polygon triangulation (lower = denser). */
  polygonDensity?: number;
  /** Default radius for XPBD particles spawned from polygons/chains. */
  xpbdRadius?: number;
  /** Wypełniane przez loader: objectId → kolor hex elementu (background, fallback stroke).
   * SandboxView przekazuje do Renderer.setObjectColors (cząstki XPBD 1:1 z excalidraw). */
  objectColors?: Map<number, string>;
  /** Start licznika objectId (default 1). Dla spawnów runtime (kolejne wywołania loadera na
   * żywej symulacji, np. toy) trzeba podać wartość za ostatnim użytym id — inaczej nowe meshe
   * dostaną te same objectId/collisionGroupId co istniejące i przestaną z nimi kolidować.
   * Loader zwraca licznik po załadowaniu — przekaż go do następnego wywołania. */
  objectIdStart?: number;
}

interface ChainEndpointAttachment {
  chainIdx: number;
  chainCollisionGroupId: number;
  pos: [number, number];
  radius: number;
}

const isClosed = (pts: [number, number][]): boolean =>
  pts.length > 2 &&
  Math.abs(pts[0]![0] - pts.at(-1)![0]) < 1e-3 &&
  Math.abs(pts[0]![1] - pts.at(-1)![1]) < 1e-3;

// Rotacja punktu wokół (cx, cy) w screen-space (Y rośnie w dół).
const rotateScreen = (
  px: number,
  py: number,
  cx: number,
  cy: number,
  angle: number,
): [number, number] => {
  if (!angle) return [px, py];
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const dx = px - cx;
  const dy = py - cy;
  return [dx * c - dy * s + cx, dx * s + dy * c + cy];
};

// Środek bboxa elementu w screen-space. Dla rectangle/ellipse/diamond `e.x,e.y` to
// górno-lewy róg → środek = (e.x + w/2, e.y + h/2). Dla line/arrow `e.x,e.y` to pozycja
// PIERWSZEGO PUNKTU, a width/height to rozmiar bboxa — gdy punkty mają ujemne offsety
// (linia rysowana "w lewo"), prawdziwy środek bboxa NIE jest (e.x + w/2, e.y + h/2),
// tylko musi być policzony z min/max punktów. Excalidraw rotuje wokół środka bboxa,
// więc bez tego rotacja linii/arrowów leci w złe miejsce.
const elementBboxCenter = (e: ExcEl): [number, number] => {
  if ((e.type === "line" || e.type === "arrow") && e.points && e.points.length > 0) {
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity;
    for (const pt of e.points) {
      const px = pt[0] ?? 0,
        py = pt[1] ?? 0;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    return [e.x + (minX + maxX) / 2, e.y + (minY + maxY) / 2];
  }
  return [e.x + e.width / 2, e.y + e.height / 2];
};

const bboxIntersects = (e: ExcEl, ga: ExcEl): boolean => {
  const ex2 = e.x + e.width;
  const ey2 = e.y + e.height;
  const gx2 = ga.x + ga.width;
  const gy2 = ga.y + ga.height;
  return !(ex2 < ga.x || e.x > gx2 || ey2 < ga.y || e.y > gy2);
};

function findNearestParticle(
  physics: Physics,
  pos: readonly [number, number],
  maxDistance: number,
  opts: {
    limit?: number;
    excludeCollisionGroupId?: number;
    excludeIndices?: Set<number>;
  } = {},
): { index: number; distance: number } | null {
  let bestIndex = -1;
  let bestDistance = maxDistance;
  const limit = opts.limit ?? physics.particleCount;
  for (let i = 0; i < Math.min(limit, physics.particles.length); i++) {
    if (opts.excludeIndices?.has(i)) continue;
    const p = physics.particles[i];
    if (!p) continue;
    if (opts.excludeCollisionGroupId !== undefined && p.collisionGroupId === opts.excludeCollisionGroupId) continue;
    const d = Math.hypot(p.pos[0] - pos[0], p.pos[1] - pos[1]);
    if (d <= bestDistance) {
      bestDistance = d;
      bestIndex = i;
    }
  }
  return bestIndex >= 0 ? { index: bestIndex, distance: bestDistance } : null;
}

function attachChainEndpoints(
  physics: Physics,
  endpoints: ChainEndpointAttachment[],
): void {
  if (endpoints.length === 0) return;

  const constraints: Constraint[] = [];
  const seenAttach = new Set<string>();
  const endpointIndices = new Set(endpoints.map((e) => e.chainIdx));

  for (const endpoint of endpoints) {
    const nearest = findNearestParticle(physics, endpoint.pos, Math.max(endpoint.radius * 8, 1.5), {
      excludeCollisionGroupId: endpoint.chainCollisionGroupId,
      excludeIndices: endpointIndices,
    });
    if (!nearest) continue;
    const a = Math.min(endpoint.chainIdx, nearest.index);
    const b = Math.max(endpoint.chainIdx, nearest.index);
    const key = `${a}_${b}`;
    if (seenAttach.has(key)) continue;
    seenAttach.add(key);

    physics.setParticleRopeEndpointAttached(endpoint.chainIdx, true);

    constraints.push({
      kind: "distance_constraint",
      idxA: endpoint.chainIdx,
      idxB: nearest.index,
      isBoundary: false,
      collidesWithMpm: true,
      isRope: false,
      restValue: nearest.distance,
      compliance: CONSTRAINT_BASE_COMPLIANCE,
      breakThreshold: 0,
      damage: 0,
      color: 0,
      broken: false,
      originalRest: nearest.distance,
      lambda: 0,
    });
  }

  physics.addConstraints(constraints);
}

// Lokalne wierzchołki prostokąta przekonwertowane do world space z uwzględnieniem rotacji.
// `rotation` w world-space (Y-up). Wynik: 4 punkty CW dookoła centrum.
function rectanglePolygon(
  cx: number,
  cy: number,
  w: number,
  h: number,
  rotation: number,
): { x: number; y: number }[] {
  const hw = w / 2,
    hh = h / 2;
  const corners: [number, number][] = [
    [-hw, -hh],
    [hw, -hh],
    [hw, hh],
    [-hw, hh],
  ];
  const c = Math.cos(rotation),
    s = Math.sin(rotation);
  return corners.map(([x, y]) => ({
    x: cx + x * c - y * s,
    y: cy + x * s + y * c,
  }));
}

// Romb wpisany w bbox (4 wierzchołki: top, right, bottom, left). Z rotacją wokół środka.
function diamondPolygon(
  cx: number,
  cy: number,
  w: number,
  h: number,
  rotation: number,
): { x: number; y: number }[] {
  const hw = w / 2,
    hh = h / 2;
  // World-space (Y-up): top = (0, hh), right = (hw, 0), bottom = (0, -hh), left = (-hw, 0).
  const corners: [number, number][] = [
    [0, hh],
    [hw, 0],
    [0, -hh],
    [-hw, 0],
  ];
  const c = Math.cos(rotation),
    s = Math.sin(rotation);
  return corners.map(([x, y]) => ({
    x: cx + x * c - y * s,
    y: cy + x * s + y * c,
  }));
}

// Obwód elipsy (przybliżenie Ramanujana) — do doboru liczby segmentów N-gonu wg spacingu.
function ellipsePerimeter(rx: number, ry: number): number {
  return Math.PI * (3 * (rx + ry) - Math.sqrt((3 * rx + ry) * (rx + 3 * ry)));
}

// Próbkowanie elipsy jako N-gonu. `segments` dobieraj z obwodu i particle spacingu
// (ellipsePerimeter/spacing) — sztywne 24 dawało liczbę cząstek obwodu NIEZALEŻNĄ od density.
function ellipsePolygon(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  rotation: number,
  segments = 24,
): { x: number; y: number }[] {
  const c = Math.cos(rotation),
    s = Math.sin(rotation);
  const pts: { x: number; y: number }[] = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * 2 * Math.PI;
    const lx = rx * Math.cos(a),
      ly = ry * Math.sin(a);
    pts.push({ x: cx + lx * c - ly * s, y: cy + lx * s + ly * c });
  }
  return pts;
}

// Wspólna ścieżka spawnu solidnego meshu z dowolnego poligonu (world-space).
// Triangulacja + cząstki XPBD + constrainty + render-side trójkąty. Używana przez
// elementy z `customData.salina.kind === "solid"` i geometrią shape/closed-line.

// Resample obwodu wielokąta na punkty co ~spacing (jak subdivideRing w Mesh.ts): każda krawędź
// dzielona na ceil(len/spacing) odcinków; pierwszy punkt krawędzi włączony (róg), ostatni nie
// (= róg następnej krawędzi) → uporządkowana pętla bez duplikatów rogów.
function resamplePerimeter(
  poly: { x: number; y: number }[],
  spacing: number,
): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % poly.length]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const segs = Math.max(1, Math.ceil(len / Math.max(spacing, 1e-3)));
    for (let s = 0; s < segs; s++) {
      const t = s / segs;
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    }
  }
  return out;
}

// Resample otwartej łamanej (rope/łańcuch) co ~spacing, zachowując OBA końce oraz każdy narysowany
// róg. Każda krawędź dzielona na round(len/spacing) odcinków (start włączony), a na końcu doklejamy
// ostatni wierzchołek — dzięki temu endpointy (mocowanie do brył) trafiają dokładnie na cząstki.
function resamplePolyline(
  pts: [number, number][],
  spacing: number,
): [number, number][] {
  if (pts.length < 2) return pts.slice();
  const step = Math.max(spacing, 1e-3);
  const out: [number, number][] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const segs = Math.max(1, Math.round(len / step));
    for (let s = 0; s < segs; s++) {
      const t = s / segs;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  out.push(pts[pts.length - 1]!);
  return out;
}

// Tryb "outline": 1 warstwa cząstek po obwodzie, zamknięta pętla distance (i→i+1, ostatni→pierwszy).
// isBoundary=true → pętla jest powierzchnią kolizyjną (może zamknąć gaz jak skóra balonika). Sama
// z siebie floppy (brak area/ciśnienia) — zapada się pod grawitacją; z gazem w środku rozdmuchuje się.
function spawnOutlineLoop(
  polygon: { x: number; y: number }[],
  opts: Parameters<typeof spawnSolidMesh>[1],
  physics: Physics,
  elementId: string,
): void {
  const loop = resamplePerimeter(polygon, opts.polyDensity);
  if (loop.length < 3) {
    console.warn(`Excalidraw loader: outline za mały (id=${elementId})`);
    return;
  }
  const matProps = DEFAULT_SOLID_MATERIALS[opts.material];
  const mass = particleMassFromMaterial(opts.material, opts.radius);
  const particles: Particle[] = loop.map((pt) => ({
    kind: "particle",
    pos: [pt.x, pt.y],
    prevPos: [pt.x, pt.y],
    mass,
    friction: matProps.friction,
    topoIndex: [0, 0],
    flags: 0,
    radius: opts.radius,
    isStatic: opts.isStatic,
    material: opts.material,
    objectId: opts.objectId,
    collisionGroupId: opts.objectId,
    wetness: 0,
    salinity: 0,
    damage: 0,
    temp: opts.temp ?? 20,
  }));
  const constraints: Constraint[] = [];
  // "Stiffness ×" działa też na outline (sznurek/balonik) — dzieli compliance pętli.
  const invStiffness = 1 / Math.max(opts.stiffness ?? 1, 1e-3);
  // Pętla outline = krawędzie strukturalne (structural OFF → luźne cząstki bez sznurka).
  if (opts.structuralConstraints !== false) {
    const n = loop.length;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const a = loop[i]!;
      const b = loop[j]!;
      const rest = Math.hypot(a.x - b.x, a.y - b.y);
      constraints.push({
        kind: "distance_constraint",
        idxA: i,
        idxB: j,
        isBoundary: true,
        collidesWithMpm: opts.collidesWithMpm !== false,
        isRope: false,
        restValue: rest,
        compliance: CONSTRAINT_BASE_COMPLIANCE * invStiffness,
        breakThreshold: opts.breakThreshold,
        damage: 0,
        color: 0,
        broken: false,
        originalRest: rest,
        lambda: 0,
      });
    }
  }
  // Bending: w każdym węźle kąt (prev, i, next) wraca do wartości spawnu → pętla trzyma kształt
  // (obręcz/drut) zamiast zapadać się jak sznurek. atan2(cross, dot) — konwencja jak solver bending.
  if (opts.bendingConstraints) {
    const n = loop.length;
    for (let i = 0; i < n; i++) {
      const ia = (i - 1 + n) % n;
      const ic = (i + 1) % n;
      const A = loop[ia]!;
      const B = loop[i]!;
      const C = loop[ic]!;
      const ax = A.x - B.x;
      const ay = A.y - B.y;
      const cx = C.x - B.x;
      const cy = C.y - B.y;
      const angle = Math.atan2(ax * cy - ay * cx, ax * cx + ay * cy);
      constraints.push({
        kind: "bending_constraint",
        idxA: ia,
        idxB: i,
        idxC: ic,
        restValue: angle,
        originalRest: angle,
        breakThreshold: opts.breakThreshold,
        compliance: BENDING_BASE_COMPLIANCE * invStiffness,
        damage: 0,
        color: 0,
        broken: false,
        lambda: 0,
      });
    }
  }
  physics.spawnMeshObject({ particles, constraints, faces: [] } as MeshObject);
  console.debug(`Excalidraw loader: outline id=${elementId} ${opts.material} — pętla ${particles.length} cząstek`);
}

// Wspólne opcje kształtu meshu z propsów (fill + per-obiekt toggle typów więzów).
// Spread do spawnSolidMesh w każdej ścieżce (rect/ellipse/diamond/closed-line).
// "shell" usunięty 2026-07-18 (skopany); stare sceny z fill=shell dostają pełny grid.
function meshShapeOpts(props: Record<string, unknown>): {
  fill: "solid" | "outline";
  stiffness: number;
  structuralConstraints: boolean;
  shearConstraints: boolean;
  areaConstraints: boolean;
  bendingConstraints: boolean;
  collidesWithMpm: boolean;
} {
  const rawFill = propString(props, "fill", "solid");
  // Kompatybilność: stare sceny mają jeden `distanceConstraints` — działa jako fallback obu grup.
  const legacyDistance = propBool(props, "distanceConstraints", true);
  return {
    fill: rawFill === "outline" ? "outline" : "solid",
    stiffness: propNumber(props, "stiffness", 1),
    structuralConstraints: propBool(props, "structuralConstraints", legacyDistance),
    shearConstraints: propBool(props, "shearConstraints", legacyDistance),
    areaConstraints: propBool(props, "areaConstraints", true),
    bendingConstraints: propBool(props, "bendingConstraints", false),
    collidesWithMpm: propBool(props, "collidesWithMpm", true),
  };
}

function spawnSolidMesh(
  polygon: { x: number; y: number }[],
  opts: {
    material: SolidType;
    radius: number;
    polyDensity: number;
    objectId: number;
    isStatic: boolean;
    breakThreshold: number;
    temp?: number;
    // Wypełnienie: "solid" pełny grid; "outline" pojedyncza zamknięta pętla-sznurek wzdłuż
    // obwodu (skóra balonika). "shell" usunięty 2026-07-18.
    fill?: "solid" | "outline";
    // Dziury w meshu (world-space, np. z wektoryzacji obrazka) — ignorowane przy fill=outline.
    holes?: { x: number; y: number }[][];
    // Mnożnik sztywności per obiekt: dzieli compliance bazowe wszystkich więzów tego mesha.
    stiffness?: number;
    // Per-obiekt wł/wył typów więzów (model tkaninowy):
    //   structural — krótkie krawędzie siatki + CAŁY obwód (kolizje isBoundary);
    //   shear — diagonale triangulacji + cross-brace (OFF → quady ścinają się jak tkanina);
    //   area — anty-ścinanie przez pola; bending — kąty po obwodzie (solid) / pętli (outline).
    structuralConstraints?: boolean;
    shearConstraints?: boolean;
    areaConstraints?: boolean;
    bendingConstraints?: boolean;
    collidesWithMpm?: boolean;
  },
  physics: Physics,
  elementId: string,
): void {
  // createGridMeshFromPolygons klasyfikuje poligon po znaku polygonArea: >0 = outer, <0 = dziura.
  // Flip horizontal/vertical w excalidraw odwraca kolejność wierzchołków → ujemne pole → poligon
  // trafia do dziur, brak outera, pusty mesh. Orientujemy TĄ SAMĄ funkcją (polygonArea) na dodatnie
  // pole, żeby pojedynczy poligon zawsze był traktowany jako outer, niezależnie od nawinięcia.
  const oriented = orientPolygon(polygon);

  // "outline" to zupełnie inna ścieżka: nie grid, tylko 1 warstwa cząstek po obwodzie w zamkniętej
  // pętli distance (sznurek). Floppy sam z siebie; z gazem w środku ciśnienie rozdmucha go w balon.
  if (opts.fill === "outline") {
    spawnOutlineLoop(oriented, opts, physics, elementId);
    return;
  }

  // Dziury: createGridMeshFromPolygons klasyfikuje po znaku pola (>0 outer, <0 dziura) —
  // wymuszamy ujemną orientację niezależnie od nawinięcia źródła (import/flip/wektoryzacja).
  const holePolys = (opts.holes ?? []).map((h) => {
    const o = orientPolygon(h);
    return o.slice().reverse();
  });
  const mesh = createGridMeshFromPolygons([oriented, ...holePolys], opts.polyDensity);
  if (mesh.points.length === 0) {
    console.warn(`Excalidraw loader: triangulacja zwróciła 0 punktów (id=${elementId})`);
    return;
  }
  const matProps = DEFAULT_SOLID_MATERIALS[opts.material];
  // Lumped vertex mass: każdy trójkąt rozdziela density * area równo na trzy wierzchołki.
  // Dzięki temu całkowita masa = density * pole mesha i nie zależy od polyDensity ani radius.
  const vertexMasses = new Array<number>(mesh.points.length).fill(0);
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const ia = mesh.indices[i]!;
    const ib = mesh.indices[i + 1]!;
    const ic = mesh.indices[i + 2]!;
    const a = mesh.points[ia]!;
    const b = mesh.points[ib]!;
    const c = mesh.points[ic]!;
    const area = Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) * 0.5;
    const share = matProps.density * area / 3;
    vertexMasses[ia] += share;
    vertexMasses[ib] += share;
    vertexMasses[ic] += share;
  }

  // Budujemy jeden MeshObject z lokalnymi indeksami (== indeks mesh.points), a silnik
  // (spawnMeshObject) remapuje je na globalne + nadaje objectId/collisionGroupId i kolory constraintów.
  const particles: Particle[] = mesh.points.map((pt, index) => ({
    kind: "particle",
    pos: [pt.x, pt.y],
    prevPos: [pt.x, pt.y],
    mass: Math.max(vertexMasses[index]!, 1e-8),
    friction: matProps.friction,
    topoIndex: [0, 0],
    flags: 0,
    radius: opts.radius,
    isStatic: opts.isStatic,
    material: opts.material,
    objectId: opts.objectId,
    collisionGroupId: opts.objectId,
    wetness: 0,
    salinity: 0,
    damage: 0,
    temp: opts.temp ?? 20,
  }));

  // "Stiffness ×" z panelu: dzieli compliance bazowe (większy = sztywniej). Clamp od dołu,
  // żeby dzielenie nie eksplodowało; 0 nie jest dozwolone (α=0 przez materiał, nie tu).
  const invStiffness = 1 / Math.max(opts.stiffness ?? 1, 1e-3);
  const constraints: Constraint[] = [];
  const seen = new Set<string>();
  const edgeUseCount = new Map<string, number>();
  // Dla cross-brace: wewnętrzna krawędź → wierzchołki naprzeciw niej w obu trójkątach.
  const edgeOpposite = new Map<string, number[]>();
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const triangle = [mesh.indices[i], mesh.indices[i + 1], mesh.indices[i + 2]];
    if (triangle.some((idx) => idx === undefined)) continue;
    for (let edge = 0; edge < 3; edge++) {
      const a = triangle[edge]!;
      const b = triangle[(edge + 1) % 3]!;
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      edgeUseCount.set(key, (edgeUseCount.get(key) ?? 0) + 1);
      (edgeOpposite.get(key) ?? edgeOpposite.set(key, []).get(key)!).push(triangle[(edge + 2) % 3]!);
    }
  }
  // Klasyfikacja krawędzi structural vs shear: obwód (edgeUseCount==1) ZAWSZE structural;
  // wewnętrzne dłuższe niż ~1.25× spacingu to diagonale triangulacji (grid step = polyDensity,
  // diagonala ≈ 1.41×). Cross-brace'y są shear z definicji (wchodzą przez addShear).
  const shearLenSq = (1.25 * opts.polyDensity) ** 2;
  const structuralOn = opts.structuralConstraints !== false;
  const shearOn = opts.shearConstraints !== false;
  const addEdge = (am: number, bm: number, forceShear = false) => {
    const key = am < bm ? `${am}_${bm}` : `${bm}_${am}`;
    if (seen.has(key)) return;
    seen.add(key);
    const pa = mesh.points[am]!;
    const pb = mesh.points[bm]!;
    const dx = pa.x - pb.x;
    const dy = pa.y - pb.y;
    const isShear = forceShear
      || (edgeUseCount.get(key) !== 1 && dx * dx + dy * dy > shearLenSq);
    if (isShear ? !shearOn : !structuralOn) return;
    constraints.push({
      kind: "distance_constraint",
      idxA: am,
      idxB: bm,
      // Krawędź należąca do jednego trójkąta jest obwodem. Krawędź wspólna dla dwóch
      // trójkątów pozostaje więzem mechanicznym, ale nie może kolidować z MPM.
      isBoundary: edgeUseCount.get(key) === 1,
      collidesWithMpm: opts.collidesWithMpm !== false,
      isRope: false,
      restValue: Math.hypot(pa.x - pb.x, pa.y - pb.y),
      // Baza × Stiffness; GPU domnaża complianceScale/breakScale materiału.
      compliance: CONSTRAINT_BASE_COMPLIANCE * invStiffness,
      breakThreshold: opts.breakThreshold,
      damage: 0,
      color: 0,
      broken: false,
      originalRest: Math.hypot(pa.x - pb.x, pa.y - pb.y),
      lambda: 0,
    });
  };

  const areaOn = opts.areaConstraints !== false;

  // Bending po OBWODZIE mesh'a (jak w outline): checkbox bendingConstraints. Krawędzie brzegowe
  // (edgeUseCount==1) sklejamy w uporządkowane pętle i w każdym węźle pętli wieszamy bending
  // constraint (kąt prev–curr–next wraca do spawnu). Usztywnia zginanie samej powierzchni —
  // uzupełnia cross-brace tam, gdzie diagonale nie wystarczają (długie cienkie belki).
  if (opts.bendingConstraints) {
    const nbr = new Map<number, number[]>();
    for (const [key, count] of edgeUseCount) {
      if (count !== 1) continue;
      const [a, b] = key.split("_").map(Number) as [number, number];
      (nbr.get(a) ?? nbr.set(a, []).get(a)!).push(b);
      (nbr.get(b) ?? nbr.set(b, []).get(b)!).push(a);
    }
    const visited = new Set<number>();
    for (const [start, ns] of nbr) {
      if (visited.has(start) || ns.length !== 2) continue;
      // Idziemy po pętli aż wrócimy do startu; nie-manifold (węzeł o ≠2 sąsiadach) → odrzucamy.
      const loop: number[] = [start];
      visited.add(start);
      let prev = start;
      let curr = ns[0]!;
      let closed = false;
      while (true) {
        if (curr === start) { closed = true; break; }
        if (visited.has(curr)) break;
        loop.push(curr);
        visited.add(curr);
        const nn = nbr.get(curr);
        if (!nn || nn.length !== 2) break;
        const next = nn[0] === prev ? nn[1]! : nn[0]!;
        prev = curr;
        curr = next;
      }
      if (!closed || loop.length < 3) continue;
      for (let k = 0; k < loop.length; k++) {
        const ia = loop[(k - 1 + loop.length) % loop.length]!;
        const ib = loop[k]!;
        const ic = loop[(k + 1) % loop.length]!;
        const A = mesh.points[ia]!;
        const B = mesh.points[ib]!;
        const C = mesh.points[ic]!;
        const ax = A.x - B.x;
        const ay = A.y - B.y;
        const cx = C.x - B.x;
        const cy = C.y - B.y;
        // atan2(cross, dot) — ta sama konwencja co solver bending i spawnOutlineLoop.
        const angle = Math.atan2(ax * cy - ay * cx, ax * cx + ay * cy);
        constraints.push({
          kind: "bending_constraint",
          idxA: ia,
          idxB: ib,
          idxC: ic,
          restValue: angle,
          originalRest: angle,
          breakThreshold: opts.breakThreshold,
          compliance: MESH_BENDING_BASE_COMPLIANCE * invStiffness,
          damage: 0,
          color: 0,
          broken: false,
          lambda: 0,
        });
      }
    }
  }

  // Cross-brace (bend springs): dla każdej WEWNĘTRZNEJ krawędzi (wspólnej dla 2 trójkątów)
  // distance constraint między przeciwległymi wierzchołkami. Bez tego cienki pasek trójkątów
  // (belka, deska, most) zgina się ZA DARMO: przeguby na wspólnych krawędziach obracają się
  // nie zmieniając ani długości krawędzi, ani pól — compliance steruje rozciąganiem, nie
  // zginaniem. Brace zamienia zgięcie w rozciąganie diagonali → belka trzyma linię,
  // a sztywność zgięciowa dalej skaluje się complianceScale materiału. isBoundary=false
  // (nie jest powierzchnią kolizyjną — klucz spoza edgeUseCount), breakThreshold jak
  // krawędzie (pęka razem z meshem). Koszt: ~+50% distance constraints. Grupa: shear.
  if (shearOn) {
    for (const [key, opposite] of edgeOpposite) {
      if (edgeUseCount.get(key) === 2 && opposite.length === 2 && opposite[0] !== opposite[1]) {
        addEdge(opposite[0]!, opposite[1]!, true);
      }
    }
  }

  for (let i = 0; i < mesh.indices.length; i += 3) {
    const i0 = mesh.indices[i];
    const i1 = mesh.indices[i + 1];
    const i2 = mesh.indices[i + 2];
    if (i0 === undefined || i1 === undefined || i2 === undefined) continue;
    if (structuralOn || shearOn) {
      addEdge(i0, i1);
      addEdge(i1, i2);
      addEdge(i2, i0);
    }

    if (!areaOn) continue;
    const p0 = mesh.points[i0]!;
    const p1 = mesh.points[i1]!;
    const p2 = mesh.points[i2]!;
    // Signed area (shoelace) — shader też używa signed, więc znak musi się zgadzać
    // inaczej constraint ciągnie do złej strony i wywraca trójkąt.
    const restArea = 0.5 * ((p1.x - p0.x) * (p2.y - p0.y) - (p1.y - p0.y) * (p2.x - p0.x));
    constraints.push({
      kind: "area_constraint",
      idxA: i0,
      idxB: i1,
      idxC: i2,
      restValue: restArea,
      compliance: AREA_CONSTRAINT_BASE_COMPLIANCE * invStiffness,
      // Area łamie się na WŁASNE odkształcenie pola (względne, w solveConstraints). Bez tego
      // ocalałe area trzymały rozciągnięte trójkąty jako sztywne "długie linie" po pęknięciu
      // krawędzi. breakScale materiału auto-gejtuje: szkło pęka łatwo, guma tylko przy ogromnym
      // rozciągnięciu. Dawniej 0 (nigdy) → zombie-trójkąty.
      breakThreshold: opts.breakThreshold,
      damage: 0,
      color: 0,
      broken: false,
      originalRest: restArea,
      lambda: 0,
    });
  }

  const faces = [] as MeshObject["faces"];
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const idxA = mesh.indices[i];
    const idxB = mesh.indices[i + 1];
    const idxC = mesh.indices[i + 2];
    if (idxA === undefined || idxB === undefined || idxC === undefined) continue;
    faces.push({ idxA, idxB, idxC, objectId: opts.objectId, alive: true });
  }
  physics.spawnMeshObject({ particles, constraints, faces } as MeshObject);
  console.debug(
    `Excalidraw loader: mesh id=${elementId} ${opts.material} — ` +
      `points=${particles.length}, constraints=${constraints.length}`,
  );
}

// Kategoria "shape" dla matching paired-zone (rect/ellipse/diamond + closed-line polygon).
const isShapeElement = (e: ExcEl): boolean => {
  if (e.type === "rectangle" || e.type === "ellipse" || e.type === "diamond") return true;
  if (e.type === "line" && e.points && e.points.length > 2) {
    const f = e.points[0]!;
    const l = e.points.at(-1)!;
    return Math.abs(f[0] - l[0]) < 1e-3 && Math.abs(f[1] - l[1]) < 1e-3;
  }
  return false;
};

// Klasyfikacja elementu dla phasing-u loadera. Semantyka fizyki pochodzi wyłącznie
// z `customData.salina`; wygląd Excalidraw pozostaje tylko authoring/visual.
type ElementCategory = "mesh" | "chain" | "fluid" | "gas" | "zone" | "skip";
function classify(e: ExcEl): ElementCategory {
  if (e.isDeleted) return "skip";
  if (e.type === "text") return "skip"; // text-label obsługiwany przez `boundElements` shape/arrow
  const data = readSalinaData(e);
  if (!data) return "skip";
  if (data.kind === "gamearea") return "skip";
  if (data.kind === "hole") return "skip"; // konsumowany w pre-passie (boolean cut solidów)
  if (data.kind === "fluid" || data.kind === "gas") return data.kind;
  if (
    data.kind === "heater" ||
    data.kind === "absorber" ||
    data.kind === "force" ||
    data.kind === "fan" ||
    data.kind === "emitter"
  )
    return "zone";
  if (data.kind !== "solid") return "skip";
  if (e.type === "rectangle" || e.type === "ellipse" || e.type === "diamond") return "mesh";
  if (e.type === "line") {
    if (!e.points || e.points.length < 2) return "skip";
    const f = e.points[0]!;
    const l = e.points[e.points.length - 1]!;
    const closed =
      e.points.length > 2 && Math.abs(f[0] - l[0]) < 1e-3 && Math.abs(f[1] - l[1]) < 1e-3;
    return closed ? "mesh" : "chain";
  }
  // Obrazek z kind=solid → wektoryzacja do mesh'a (pre-pass w loadExcalidrawScene).
  if (e.type === "image") return "mesh";
  return "skip";
}

export async function loadExcalidrawScene(
  scene: ExcScene,
  world: World<Entity>,
  physics: Physics,
  opts: LoadOptions = {},
): Promise<number> {
  const scale = opts.scale ?? 10;
  const polygonDensity = opts.polygonDensity ?? 1.5;
  const xpbdRadius = opts.xpbdRadius ?? 0.3;

  const gamearea = scene.elements.find(
    (e) => readSalinaData(e)?.kind === "gamearea" && e.type === "rectangle",
  );
  if (!gamearea) throw new Error("Excalidraw scene: brakuje rectangle z customData.salina.kind='gamearea'.");

  const cx = gamearea.x + gamearea.width / 2;
  const cy = gamearea.y + gamearea.height / 2;
  const toWorld = (x: number, y: number): [number, number] => [(x - cx) / scale, -(y - cy) / scale];

  const halfW = gamearea.width / 2 / scale;
  const halfH = gamearea.height / 2 / scale;
  // Synchronizujemy worldBounds (kontakt XPBD/MPM) z gamearea, żeby cząstki nie wypadały
  // poza rysowaną ramkę. Asymetria jest szczególnie widoczna na szerokim canvasie.
  physics.params.worldBounds = [-halfW, -halfH, halfW, halfH];
  physics.markSimulationDirty();

  // Granica świata = worldBounds z kontaktem "rock" w shaderach (mpmG2p/integrate).

  // Pre-pass: kształty kind=hole → poligony world-space. Konsumowane przy spawnie KAŻDEGO
  // solid mesha (boolean subtract w triangulacji — dziury poza meshem są ignorowane przez
  // point-in-polygon, więc nie filtrujemy per obiekt). Nie tworzą encji fizyki.
  const holeWorldPolygon = (e: ExcEl): { x: number; y: number }[] | null => {
    const rotation = -(e.angle ?? 0);
    const [wx, wy] = toWorld(e.x + e.width / 2, e.y + e.height / 2);
    const w = e.width / scale;
    const h = e.height / scale;
    switch (e.type) {
      case "rectangle":
        return rectanglePolygon(wx, wy, w, h, rotation);
      case "diamond":
        return diamondPolygon(wx, wy, w, h, rotation);
      case "ellipse": {
        const rx = w / 2;
        const ry = h / 2;
        const segments = Math.max(8, Math.min(128, Math.ceil(ellipsePerimeter(rx, ry) / 0.8)));
        return ellipsePolygon(wx, wy, rx, ry, rotation, segments);
      }
      case "line": {
        if (!e.points || e.points.length < 4) return null;
        const f = e.points[0]!;
        const l = e.points[e.points.length - 1]!;
        if (Math.abs(f[0]! - l[0]!) > 1e-3 || Math.abs(f[1]! - l[1]!) > 1e-3) return null;
        const [elCx, elCy] = elementBboxCenter(e);
        const angle = e.angle ?? 0;
        return e.points.slice(0, -1).map(([dx, dy]) => {
          const [rx2, ry2] = rotateScreen(e.x + (dx ?? 0), e.y + (dy ?? 0), elCx, elCy, angle);
          const [px, py] = toWorld(rx2, ry2);
          return { x: px, y: py };
        });
      }
      default:
        return null;
    }
  };
  const sceneHoles: { x: number; y: number }[][] = [];
  for (const e of scene.elements) {
    if (e.isDeleted) continue;
    const d = readSalinaData(e);
    if (d?.kind !== "hole" || !propBool(d.props, "enabled", true)) continue;
    const poly = holeWorldPolygon(e);
    if (poly) sceneHoles.push(poly);
    else console.warn(`Excalidraw: hole (id=${e.id}) musi być rect/ellipse/diamond/zamkniętą linią.`);
  }

  // Pre-pass (async): wektoryzacja obrazków kind=solid → poligony w px obrazka.
  // Jedyny asynchroniczny krok loadera (decode PNG przez <img>+canvas) — reszta faz jest sync.
  const imagePolys = new Map<string, ImagePolygons>();
  for (const e of scene.elements) {
    if (e.isDeleted || e.type !== "image") continue;
    if (readSalinaData(e)?.kind !== "solid") continue;
    const file = e.fileId ? scene.files?.[e.fileId] : undefined;
    if (!file?.dataURL) {
      console.warn(`Excalidraw: image (id=${e.id}) bez pliku w scene.files — pomijam.`);
      continue;
    }
    const polys = await extractImagePolygons(file.dataURL);
    if (!polys) {
      console.warn(
        `Excalidraw: image (id=${e.id}) — wektoryzacja nie znalazła konturu (dataURL len=${file.dataURL.length}, prefix=${file.dataURL.slice(0, 24)}).`,
      );
      continue;
    }
    imagePolys.set(e.id, polys);
  }

  // 4 fazy ładowania (bo kolejne potrzebują wyniku poprzednich) — patrz NOTES.
  let nextObjectId = opts.objectIdStart ?? 1;
  const pendingChainAttachments: ChainEndpointAttachment[] = [];

  const runPhase = (categories: ElementCategory[]) => {
    for (const e of scene.elements) {
      // Arrowy pomijają bbox-test — często wystają poza gamearea (np. label "G"
      // obok shape'a force-field). Logicznie należą do strefy/emittera,
      // nie do geometrii świata, więc nie filtrujemy ich po bounds.
      if (e.type !== "arrow" && !bboxIntersects(e, gamearea)) continue;
      const cat = classify(e);
      if (!categories.includes(cat)) continue;
      // Kolor obiektu 1:1 z excalidraw: fill elementu, przy transparentnym — stroke.
      if (opts.objectColors && (cat === "mesh" || cat === "chain")) {
        const bg = e.backgroundColor;
        const color = bg && bg !== "transparent" ? bg : e.strokeColor;
        if (color && color !== "transparent") opts.objectColors.set(nextObjectId, color);
      }
      dispatch(
        e,
        toWorld,
        scale,
        polygonDensity,
        xpbdRadius,
        world,
        physics,
        nextObjectId++,
        pendingChainAttachments,
        imagePolys,
        sceneHoles,
      );
    }
  };

  runPhase(["mesh"]);
  runPhase(["chain"]);
  attachChainEndpoints(physics, pendingChainAttachments);
  runPhase(["fluid", "gas", "zone"]);

  // Diagnostyka kapacytetu — jak coś jest blisko limitu albo go przekroczyło,
  // pierwsze symptomy to "rozklejone" meshe (constraints/particles z silent -1).
  console.info(
    `Excalidraw loader: scene loaded — ` +
      `particles=${physics.particleCount}, ` +
      `constraints=${physics.constraintCount}, ` +
      `zones=${physics.zoneCount}, ` +
      `mesh-tris=${physics.meshTriangleCount}`,
  );
  return nextObjectId;
}

function dispatch(
  e: ExcEl,
  toWorld: (x: number, y: number) => [number, number],
  scale: number,
  polyDensity: number,
  xpbdRadius: number,
  world: World<Entity>,
  physics: Physics,
  objectId: number,
  pendingChainAttachments: ChainEndpointAttachment[],
  imagePolys: Map<string, ImagePolygons>,
  sceneHoles: { x: number; y: number }[][],
) {
  const data = readSalinaData(e);
  if (!data) return;

  if (
    data.kind === "absorber" ||
    data.kind === "heater" ||
    data.kind === "force" ||
    data.kind === "fan" ||
    data.kind === "emitter"
  ) {
    return handleZone(e, data, toWorld, scale, world);
  }

  switch (e.type) {
    case "rectangle":
      return handleRectangle(e, toWorld, scale, polyDensity, xpbdRadius, physics, objectId, world, sceneHoles);
    case "ellipse":
      return handleEllipse(e, toWorld, scale, polyDensity, xpbdRadius, physics, objectId, world, sceneHoles);
    case "line":
      return handleLine(e, toWorld, scale, polyDensity, xpbdRadius, physics, objectId, pendingChainAttachments, sceneHoles);
    case "diamond":
      return handleDiamond(e, toWorld, scale, polyDensity, xpbdRadius, physics, objectId, world, sceneHoles);
    case "image":
      return handleImage(e, toWorld, polyDensity, xpbdRadius, physics, objectId, imagePolys, sceneHoles);
    case "text":
    case "arrow":
      return;
    default:
      console.warn(`Excalidraw loader: nieznany typ kształtu '${(e as ExcEl).type}' (id=${e.id})`);
  }
}

// Obrazek kind=solid: kontury z wektoryzacji (pre-pass, px obrazka) mapowane przez transform
// elementu (skalowanie do e.width/height + rotacja wokół środka bboxa) na world i spawnowane
// jako zwykły solid mesh — z dziurami. Właściwości (materiał/spacing/break/więzy) z panelu
// działają identycznie jak dla narysowanych kształtów.
function handleImage(
  e: ExcEl,
  toWorld: (x: number, y: number) => [number, number],
  polyDensity: number,
  xpbdRadius: number,
  physics: Physics,
  objectId: number,
  imagePolys: Map<string, ImagePolygons>,
  sceneHoles: { x: number; y: number }[][],
): void {
  const data = readSalinaData(e);
  if (data?.kind !== "solid") return; // inne kindy na obrazku nieobsługiwane
  const polys = imagePolys.get(e.id);
  if (!polys) return; // pre-pass już zwarnował

  const props = data.props;
  const [elCx, elCy] = elementBboxCenter(e);
  const angle = e.angle ?? 0;
  const sx = e.width / Math.max(polys.width, 1);
  const sy = e.height / Math.max(polys.height, 1);
  const mapPt = (pt: { x: number; y: number }): { x: number; y: number } => {
    const [rx, ry] = rotateScreen(e.x + pt.x * sx, e.y + pt.y * sy, elCx, elCy, angle);
    const [wx, wy] = toWorld(rx, ry);
    return { x: wx, y: wy };
  };

  spawnSolidMesh(
    polys.outer.map(mapPt),
    {
      material: propString(props, "material", "rock") as SolidType,
      radius: propNumber(props, "radius", xpbdRadius),
      polyDensity: propNumber(props, "polyDensity", polyDensity),
      breakThreshold: propNumber(props, "breakThreshold", MESH_CONSTRAINT_DEFAULT_BREAK) / 100,
      objectId,
      isStatic: propBool(props, "isStatic", false),
      temp: propNumber(props, "temp", 20),
      holes: [...polys.holes.map((h) => h.map(mapPt)), ...sceneHoles],
      ...meshShapeOpts(props),
    },
    physics,
    e.id,
  );
}

function handleRectangle(
  e: ExcEl,
  toWorld: (x: number, y: number) => [number, number],
  scale: number,
  polyDensity: number,
  xpbdRadius: number,
  physics: Physics,
  objectId: number,
  world: World<Entity>,
  sceneHoles: { x: number; y: number }[][],
): void {
  const [wx, wy] = toWorld(e.x + e.width / 2, e.y + e.height / 2);
  const w = e.width / scale;
  const h = e.height / scale;
  const rotation = -(e.angle ?? 0);
  const data = readSalinaData(e);
  if (!data) return;
  const props = data.props;

  if (data.kind === "fluid" || data.kind === "gas") {
    const mat = propString(props, "material", data.kind === "fluid" ? "water" : "nitrogen") as FluidType | GasType;
    if (rotation) {
      console.warn(
        `Excalidraw loader: rotacja rectangle MPM (id=${e.id}) ignorowana — spawnFluidBox jest axis-aligned.`,
      );
    }
    spawnFluidBox(physics, {
      x: wx,
      y: wy,
      width: w,
      height: h,
      type: mat,
      spacing: propNumber(props, "spacing", data.kind === "gas" ? 0.7 : 0.5),
      particleSize: propNumber(props, "particleSize", 0)
        || propNumber(props, "spacing", data.kind === "gas" ? 0.7 : 0.5),
      jitter: propNumber(props, "jitter", 25),
      temp: propNumber(props, "temp", 20),
    });
    return;
  }

  if (data.kind !== "solid") return;
  const mat = propString(props, "material", "rock") as SolidType;
  const polygon = rectanglePolygon(wx, wy, w, h, rotation);
  spawnSolidMesh(
    polygon,
    {
      material: mat,
      radius: propNumber(props, "radius", xpbdRadius),
      polyDensity: propNumber(props, "polyDensity", polyDensity),
      // GUI operuje w skali ×100 (wpisujesz 1–6 zamiast 0.01–0.06) — dzielimy do strain.
      breakThreshold: propNumber(props, "breakThreshold", MESH_CONSTRAINT_DEFAULT_BREAK) / 100,
      objectId,
      isStatic: propBool(props, "isStatic", false),
      temp: propNumber(props, "temp", 20),
      holes: sceneHoles,
      ...meshShapeOpts(props),
    },
    physics,
    e.id,
  );
}

function handleEllipse(
  e: ExcEl,
  toWorld: (x: number, y: number) => [number, number],
  scale: number,
  polyDensity: number,
  xpbdRadius: number,
  physics: Physics,
  objectId: number,
  world: World<Entity>,
  sceneHoles: { x: number; y: number }[][],
): void {
  const [wx, wy] = toWorld(e.x + e.width / 2, e.y + e.height / 2);
  const rx = e.width / 2 / scale;
  const ry = e.height / 2 / scale;
  const rotation = -(e.angle ?? 0);
  const data = readSalinaData(e);
  if (!data) return;
  const props = data.props;

  if (data.kind === "fluid" || data.kind === "gas") {
    const mat = propString(props, "material", data.kind === "fluid" ? "water" : "nitrogen") as FluidType | GasType;
    spawnFluidCircle(physics, {
      x: wx,
      y: wy,
      radius: Math.min(rx, ry),
      type: mat,
      spacing: propNumber(props, "spacing", data.kind === "gas" ? 0.7 : 0.5),
      particleSize: propNumber(props, "particleSize", 0)
        || propNumber(props, "spacing", data.kind === "gas" ? 0.7 : 0.5),
      jitter: propNumber(props, "jitter", 25),
      temp: propNumber(props, "temp", 20),
    });
    return;
  }

  if (data.kind !== "solid") return;
  const mat = propString(props, "material", "rock") as SolidType;
  // Segmenty N-gonu z obwodu / particle spacing — liczba cząstek obwodu skaluje się
  // z polyDensity tak samo jak wnętrze (sztywne 24 dawało rozjazd obwód vs grid).
  const effPolyDensity = propNumber(props, "polyDensity", polyDensity);
  const segments = Math.max(8, Math.min(256, Math.ceil(ellipsePerimeter(rx, ry) / Math.max(effPolyDensity, 1e-3))));
  const polygon = ellipsePolygon(wx, wy, rx, ry, rotation, segments);
  spawnSolidMesh(
    polygon,
    {
      material: mat,
      radius: propNumber(props, "radius", xpbdRadius),
      polyDensity: effPolyDensity,
      // GUI operuje w skali ×100 (wpisujesz 1–6 zamiast 0.01–0.06) — dzielimy do strain.
      breakThreshold: propNumber(props, "breakThreshold", MESH_CONSTRAINT_DEFAULT_BREAK) / 100,
      objectId,
      isStatic: propBool(props, "isStatic", false),
      temp: propNumber(props, "temp", 20),
      holes: sceneHoles,
      ...meshShapeOpts(props),
    },
    physics,
    e.id,
  );
}

function handleDiamond(
  e: ExcEl,
  toWorld: (x: number, y: number) => [number, number],
  scale: number,
  polyDensity: number,
  xpbdRadius: number,
  physics: Physics,
  objectId: number,
  world: World<Entity>,
  sceneHoles: { x: number; y: number }[][],
): void {
  const [wx, wy] = toWorld(e.x + e.width / 2, e.y + e.height / 2);
  const w = e.width / scale;
  const h = e.height / scale;
  const rotation = -(e.angle ?? 0);
  const data = readSalinaData(e);
  if (!data) return;
  const props = data.props;

  if (data.kind === "fluid" || data.kind === "gas") {
    const mat = propString(props, "material", data.kind === "fluid" ? "water" : "nitrogen") as FluidType | GasType;
    if (rotation) {
      console.warn(
        `Excalidraw loader: rotacja diamond MPM (id=${e.id}) ignorowana — spawnFluidBox axis-aligned.`,
      );
    }
    // Aproksymacja: prostokąt o połowicznych wymiarach (rzeczywista powierzchnia rhombusa = 0.5 * w * h).
    spawnFluidBox(physics, {
      x: wx,
      y: wy,
      width: w * 0.7071,
      height: h * 0.7071,
      type: mat,
      spacing: propNumber(props, "spacing", data.kind === "gas" ? 0.7 : 0.5),
      particleSize: propNumber(props, "particleSize", 0)
        || propNumber(props, "spacing", data.kind === "gas" ? 0.7 : 0.5),
      jitter: propNumber(props, "jitter", 25),
      temp: propNumber(props, "temp", 20),
    });
    return;
  }

  if (data.kind !== "solid") return;
  const mat = propString(props, "material", "rock") as SolidType;
  const polygon = diamondPolygon(wx, wy, w, h, rotation);
  spawnSolidMesh(
    polygon,
    {
      material: mat,
      radius: propNumber(props, "radius", xpbdRadius),
      polyDensity: propNumber(props, "polyDensity", polyDensity),
      // GUI operuje w skali ×100 (wpisujesz 1–6 zamiast 0.01–0.06) — dzielimy do strain.
      breakThreshold: propNumber(props, "breakThreshold", MESH_CONSTRAINT_DEFAULT_BREAK) / 100,
      objectId,
      isStatic: propBool(props, "isStatic", false),
      temp: propNumber(props, "temp", 20),
      holes: sceneHoles,
      ...meshShapeOpts(props),
    },
    physics,
    e.id,
  );
}

// Pozycja+wymiary strefy ze SHAPE (rect/ellipse/diamond/closed-line). Bbox center
// w world coords + half-extent. `shape` wnioskowany z typu elementu:
//   rectangle/diamond/closed-line → "rect"
//   ellipse                       → "circle"
// Jeden mechanizm kształtu dla wszystkich stref (heater/absorber/force): kształt SDF
// bierze się z TYPU narysowanego elementu, nie z dropdowna. rectangle→box (rounded_box gdy element
// ma zaokrąglone rogi), ellipse→circle (gdy ~kwadrat) lub ellipse, diamond→rhombus. `size` to
// półwymiary [x, y, (corner), 0] w world; circle używa size.x. rotation z e.angle (screen Y-down → −).
function elementSdf(
  e: ExcEl,
  toWorld: (x: number, y: number) => [number, number],
  scale: number,
): {
  shape: SdfShape;
  size: [number, number, number, number];
  pos: [number, number];
  rotation: number;
} {
  const [cx, cy] = elementBboxCenter(e);
  const pos = toWorld(cx, cy);
  const hw = e.width / 2 / scale;
  const hh = e.height / 2 / scale;
  const rotation = -(e.angle ?? 0);

  if (e.type === "ellipse") {
    const square = Math.abs(hw - hh) <= 0.05 * Math.max(hw, hh);
    return square
      ? { shape: "circle", size: [Math.min(hw, hh), 0, 0, 0], pos, rotation }
      : { shape: "ellipse", size: [hw, hh, 0, 0], pos, rotation };
  }
  if (e.type === "diamond") {
    return { shape: "rhombus", size: [hw, hh, 0, 0], pos, rotation };
  }
  // rectangle (i domyślnie): zaokrąglone rogi excalidraw → rounded_box (corner ~18% krótszego boku).
  if (e.roundness) {
    const r = Math.min(Math.min(hw, hh) * 0.36, hw, hh);
    return { shape: "rounded_box", size: [hw, hh, r, 0], pos, rotation };
  }
  return { shape: "box", size: [hw, hh, 0, 0], pos, rotation };
}

// Schedule z propsów (jednorazowe progi klatek; -1 = off). Zawsze zwraca komponent — próg -1 nigdy
// nie odpali (frameCount>=0), więc dołączenie do wszystkich stref/emitterów jest nieszkodliwe.
const schedFromProps = (p: Record<string, unknown>): ScheduleComp => ({
  enableOnFrame: propNumber(p, "enableOnFrame", -1),
  disableOnFrame: propNumber(p, "disableOnFrame", -1),
});

function handleZone(
  e: ExcEl,
  data: SalinaCustomData,
  toWorld: (x: number, y: number) => [number, number],
  scale: number,
  world: World<Entity>,
): void {
  const p = data.props;

  if (data.kind === "absorber") {
    if (e.type === "arrow") {
      console.warn(`Excalidraw: absorber (id=${e.id}) musi być shape, nie strzałką.`);
      return;
    }
    const sdf = elementSdf(e, toWorld, scale);
    world.add({
      transform: { pos: { x: sdf.pos[0], y: sdf.pos[1] } },
      absorber: {
        enabled: propBool(p, "enabled", true),
        shape: sdf.shape,
        size: sdf.size,
        rotation: sdf.rotation,
      },
      schedule: schedFromProps(p),
    });
  } else if (data.kind === "heater") {
    if (e.type === "arrow") {
      console.warn(`Excalidraw: heater (id=${e.id}) musi być shape, nie strzałką.`);
      return;
    }
    const sdf = elementSdf(e, toWorld, scale);
    world.add({
      transform: { pos: { x: sdf.pos[0], y: sdf.pos[1] } },
      heater: {
        enabled: propBool(p, "enabled", true),
        shape: sdf.shape,
        size: sdf.size,
        rotation: sdf.rotation,
        targetTemp: propNumber(p, "targetTemp", 100),
        power: propNumber(p, "power", 5),
        affectMpm: propBool(p, "affectMpm", true),
        affectXpbd: propBool(p, "affectXpbd", true),
      },
      schedule: schedFromProps(p),
    });
  } else if (data.kind === "force" || data.kind === "fan") {
    if (!propBool(p, "enabled", true)) return;
    // Fan = osobny kind (strzałka); legacy: kind=force z field=cone też traktujemy jak fana.
    const field = data.kind === "fan"
      ? "cone"
      : (propString(p, "field", "force") as "cone" | "force" | "gravity" | "vortex");

    // Fan = STRZAŁKA jak emitter: start = apex wentylatora, wektor (world) = kierunek
    // + siła nadmuchu, prop `range` = zasięg. Kodujemy jako Force z SDF circle(range) wokół
    // apexu — GPU (applyForceField) bramkuje zasięg SDF-em i dmucha stożkowo od f.pos.
    let sdf: ReturnType<typeof elementSdf>;
    let force: { x: number; y: number };
    if (field === "cone") {
      if (e.type !== "arrow" || !e.points || e.points.length < 2) {
        console.warn(`Excalidraw: fan (id=${e.id}) musi być strzałką.`);
        return;
      }
      const [elCx, elCy] = elementBboxCenter(e);
      const angle = e.angle ?? 0;
      const toW = (dx: number, dy: number): [number, number] => {
        const [rx, ry] = rotateScreen(e.x + dx, e.y + dy, elCx, elCy, angle);
        return toWorld(rx, ry);
      };
      const s = e.points[0]!;
      const en = e.points.at(-1)!;
      const [sx, sy] = toW(s[0] ?? 0, s[1] ?? 0);
      const [ex, ey] = toW(en[0] ?? 0, en[1] ?? 0);
      const range = propNumber(p, "range", 20);
      sdf = { pos: [sx, sy], shape: "circle", size: [range, range, 0, 0], rotation: 0 };
      force = { x: ex - sx, y: ey - sy };
    } else {
      // force/gravity/vortex = shape: obszar z geometrii elementu, wektor z accelerationX/Y.
      if (!isShapeElement(e)) {
        console.warn(`Excalidraw: force (id=${e.id}) musi być shape (rect/ellipse/diamond).`);
        return;
      }
      sdf = elementSdf(e, toWorld, scale);
      force = {
        x: propNumber(p, "accelerationX", 0),
        y: propNumber(p, "accelerationY", -9.81),
      };
    }

    world.add({
      transform: { pos: { x: sdf.pos[0], y: sdf.pos[1] }, rotation: 0 },
      force: {
        enabled: true,
        shape: sdf.shape,
        size: sdf.size,
        rotation: sdf.rotation,
        field,
        force: { x: force.x, y: force.y },
        affectMpm: propBool(p, "affectMpm", true),
        affectXpbd: propBool(p, "affectXpbd", true),
        // Domyślnie wg field (wstecznie zgodne: gravity→wyporność), ale toggle w GUI nadpisuje.
        buoyancy: propBool(p, "buoyancy", field === "gravity"),
      },
      schedule: schedFromProps(p),
    });
  } else if (data.kind === "emitter") {
    // Emitter = strzałka: pozycja = start, wektor strzałki (world) → velocity. Reszta z customData.
    if (e.type !== "arrow" || !e.points || e.points.length < 2) {
      console.warn(`Excalidraw: emitter (id=${e.id}) musi być strzałką.`);
      return;
    }
    const [elCx, elCy] = elementBboxCenter(e);
    const angle = e.angle ?? 0;
    const toW = (dx: number, dy: number): [number, number] => {
      const [rx, ry] = rotateScreen(e.x + dx, e.y + dy, elCx, elCy, angle);
      return toWorld(rx, ry);
    };
    const s = e.points[0]!;
    const en = e.points.at(-1)!;
    const [sx, sy] = toW(s[0] ?? 0, s[1] ?? 0);
    const [ex, ey] = toW(en[0] ?? 0, en[1] ?? 0);
    world.add({
      transform: { pos: { x: sx, y: sy } },
      emitter: {
        enabled: propBool(p, "enabled", true),
        material: propString(p, "material", "water") as MpmType,
        rate: propNumber(p, "rate", 30),
        radius: propNumber(p, "radius", 1),
        particleRadius: propNumber(p, "particleRadius", 0.15),
        velocity: { x: ex - sx, y: ey - sy },
        temp: propNumber(p, "temp", 20),
      },
      schedule: schedFromProps(p),
    });
  }
}

function handleLine(
  e: ExcEl,
  toWorld: (x: number, y: number) => [number, number],
  _scale: number,
  polyDensity: number,
  xpbdRadius: number,
  physics: Physics,
  objectId: number,
  pendingChainAttachments: ChainEndpointAttachment[],
  sceneHoles: { x: number; y: number }[][],
): void {
  if (!e.points || e.points.length < 2) return;
  const [elCx, elCy] = elementBboxCenter(e);
  const angle = e.angle ?? 0;
  const pts: [number, number][] = e.points.map(([dx, dy]) => {
    const [rx, ry] = rotateScreen(e.x + (dx ?? 0), e.y + (dy ?? 0), elCx, elCy, angle);
    return toWorld(rx, ry);
  });

  const data = readSalinaData(e);
  if (!data) return;
  const p = data.props;
  const radius = propNumber(p, "radius", xpbdRadius);
  const temp = propNumber(p, "temp", 20);
  const isStatic = propBool(p, "isStatic", false);
  const closed = isClosed(pts);

  if (closed && (data.kind === "fluid" || data.kind === "gas")) {
    const mat = propString(p, "material", data.kind === "fluid" ? "water" : "nitrogen") as FluidType | GasType;
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity;
    for (const [x, y] of pts) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    spawnFluidBox(physics, {
      x: (minX + maxX) / 2,
      y: (minY + maxY) / 2,
      width: maxX - minX,
      height: maxY - minY,
      type: mat,
      spacing: propNumber(p, "spacing", data.kind === "gas" ? 0.7 : 0.5),
      particleSize: propNumber(p, "particleSize", 0)
        || propNumber(p, "spacing", data.kind === "gas" ? 0.7 : 0.5),
      jitter: propNumber(p, "jitter", 25),
      temp,
    });
    return;
  }

  if (data.kind !== "solid") return;
  // Pozostałe ścieżki: XPBD mesh (closed) / chain (open).
  const material = propString(p, "material", "rock") as SolidType;

  if (closed) {
    const polygon = pts.slice(0, -1).map(([x, y]) => ({ x, y }));
    spawnSolidMesh(
      polygon,
      {
        material,
        radius,
        polyDensity: propNumber(p, "polyDensity", polyDensity),
        breakThreshold: propNumber(p, "breakThreshold", MESH_CONSTRAINT_DEFAULT_BREAK) / 100,
        objectId,
        isStatic,
        temp,
        holes: sceneHoles,
        ...meshShapeOpts(p),
      },
      physics,
      e.id,
    );
  } else {
    // Otwarty łańcuch: własne cząstki wzdłuż linii + distance constraints między nimi.
    // Endpointy rejestrujemy do deferred attach pass, bo kolejność elementów Excalidrawa
    // nie powinna decydować, czy linka złapie pudełko.
    //
    // Resamplujemy łamaną wg mesh density (polyDensity) — jak ścieżki zamknięte/outline — żeby
    // prosta linia (2 wierzchołki) nie dawała 2 odległych cząstek, tylko właściwie zagęszczony
    // sznurek. Particle size (radius) to dolne ograniczenie odstępu: cząstki nie zagęszczają się
    // gęściej niż ~2·radius, żeby nie nakładały się na siebie i nie rozsadzały solvera kolizji.
    const meshDensity = propNumber(p, "polyDensity", polyDensity);
    const spacing = Math.max(meshDensity, radius * 2);
    const nodes = resamplePolyline(pts, spacing);
    const existingParticleCount = physics.particleCount;
    const matProps = DEFAULT_SOLID_MATERIALS[material];
    const mass = particleMassFromMaterial(material, radius);
    const particles: Particle[] = nodes.map(([x, y], i) => ({
      kind: "particle",
      pos: [x, y],
      prevPos: [x, y],
      mass,
      friction: matProps.friction,
      // Sekwencyjny indeks węzła liny → self-collision wyklucza sąsiednie węzły (solveMeshCollisions).
      // y jest ustawiane na 1 dopiero przez deferred attach pass, jeśli endpoint faktycznie
      // zostanie zamocowany do bryły.
      topoIndex: [i, 0],
      flags: 0,
      radius,
      isStatic,
      material,
      objectId,
      collisionGroupId: objectId,
      wetness: 0,
      salinity: 0,
      damage: 0,
      temp: temp ?? 20,
    }));
    // "Stiffness ×" na łańcuchu: dzieli compliance segmentów i bendingu (drut vs sznurek).
    const chainInvStiffness = 1 / Math.max(propNumber(p, "stiffness", 1), 1e-3);
    const constraints: Constraint[] = [];
    for (let i = 0; i < particles.length - 1; i++) {
      const a = nodes[i]!;
      const b = nodes[i + 1]!;
      // Baza; GPU domnaża complianceScale materiału. XPBD niestabilny przy compliance 0.
      constraints.push({
        kind: "distance_constraint",
        // Segment liny uczestniczy w kolizjach punkt–segment. Shader pomija własne końce oraz
        // najbliższych sąsiadów topologicznych, ale pozwala zderzać się odległym fragmentom liny.
        idxA: i,
        idxB: i + 1,
        isBoundary: true,
        collidesWithMpm: propBool(p, "collidesWithMpm", true),
        isRope: true,
        restValue: Math.hypot(a[0] - b[0], a[1] - b[1]),
        compliance: CONSTRAINT_BASE_COMPLIANCE * chainInvStiffness,
        breakThreshold: 0,
        damage: 0,
        color: 0,
        broken: false,
        originalRest: 0,
        lambda: 0,
      });
    }
    // Bending na łańcuchu (checkbox jak w solid): kąt w każdym wewnętrznym węźle wraca do
    // spawnu → lina staje się drutem/prętem (trzyma kształt narysowanej łamanej). Ta sama
    // sztywna baza co obwód mesh'a; complianceScale materiału skaluje (stalowy drut vs guma).
    // breakThreshold 0 jak segmenty liny (niezniszczalny).
    if (propBool(p, "bendingConstraints", false)) {
      for (let i = 1; i < nodes.length - 1; i++) {
        const A = nodes[i - 1]!;
        const B = nodes[i]!;
        const C = nodes[i + 1]!;
        const ax = A[0] - B[0];
        const ay = A[1] - B[1];
        const cx = C[0] - B[0];
        const cy = C[1] - B[1];
        // atan2(cross, dot) — konwencja jak solver bending / spawnOutlineLoop.
        const angle = Math.atan2(ax * cy - ay * cx, ax * cx + ay * cy);
        constraints.push({
          kind: "bending_constraint",
          idxA: i - 1,
          idxB: i,
          idxC: i + 1,
          restValue: angle,
          originalRest: angle,
          breakThreshold: 0,
          compliance: MESH_BENDING_BASE_COMPLIANCE * chainInvStiffness,
          damage: 0,
          color: 0,
          broken: false,
          lambda: 0,
        });
      }
    }
    physics.spawnMeshObject({ particles, constraints, faces: [] } as MeshObject);

    const globalStart = existingParticleCount;
    // Zachowujemy osobną grupę liny. Constraint endpointu nie scala grup kolizyjnych, dzięki czemu
    // lina i połączona bryła oraz dwie bryły połączone liną nadal mogą się ze sobą zderzać.
    const chainCollisionGroupId = objectId;
    const endpointPairs = [
      { localIndex: 0, pos: nodes[0]! },
      { localIndex: particles.length - 1, pos: nodes[nodes.length - 1]! },
    ];
    for (const endpoint of endpointPairs) {
      pendingChainAttachments.push({
        chainIdx: globalStart + endpoint.localIndex,
        chainCollisionGroupId,
        pos: endpoint.pos,
        radius,
      });
    }
  }
}

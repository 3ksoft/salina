// Czyste buildery brył XPBD z poligonu (world-space): poligon → MeshObject
// (cząstki + więzy + faces, indeksy LOKALNE). Zero spawnu, zero side-effectów —
// loader excalidraw woła je i spawnuje, edytor (pira) wkłada wynik do dokumentu.
//
// Fizyka kształtu (masa z pola, structural/shear/area/bending, cross-brace, próg
// pęknięcia) jest TU i tylko tu; oba konsumenty dostają identyczną bryłę.

import { createGridMeshFromPolygons } from "../../../engine/src/core/Mesh";
import { orientPolygon, type Vec2 } from "../../../engine/src/core/Polygon";
import {
  type Constraint,
  DEFAULT_SOLID_MATERIALS,
  type MeshObject,
  type Particle,
  type SolidType,
} from "../../../engine/src/util";
import {
  AREA_CONSTRAINT_BASE_COMPLIANCE,
  BENDING_BASE_COMPLIANCE,
  MESH_BENDING_BASE_COMPLIANCE,
  CONSTRAINT_BASE_COMPLIANCE,
  particleMassFromMaterial,
} from "./xpbdMaterialPhysics";

export interface SolidMeshOptions {
  material: SolidType;
  radius: number;
  /** Krok siatki (world units) — odległość między cząstkami. */
  polyDensity: number;
  /** Maksymalny krok próbkowania obwodu pełnej siatki; domyślnie taki jak w środku. */
  boundarySpacing?: number;
  /** 0 = "nieustawione" (silnik przydzieli w spawnMeshObject). */
  objectId: number;
  isStatic: boolean;
  /** Próg pęknięcia (ułamek odkształcenia; 0 = niezniszczalny). */
  breakThreshold: number;
  temp?: number;
  // Wypełnienie: "solid" pełny grid; "outline" pojedyncza zamknięta pętla-sznurek wzdłuż
  // obwodu (skóra balonika). "shell" usunięty 2026-07-18.
  fill?: "solid" | "outline";
  // Dziury w meshu (world-space, np. z wektoryzacji obrazka) — ignorowane przy fill=outline.
  holes?: Vec2[][];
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
  // Cross-brace (w grupie shear): false — bez nich, tylko krawędzie siatki. Grubej bryle nie są potrzebne,
  // a to ~+50% więzów odległości (duże bryły z terenu mieszczą się wtedy w MAX_CONSTRAINTS).
  crossBrace?: boolean;
  collidesWithMpm?: boolean;
}

/** Bryła gotowa do `physics.spawnMeshObject` albo do dokumentu edytora. */
export type BuiltMesh = Pick<MeshObject, "particles" | "constraints" | "faces">;

// Resample obwodu wielokąta na punkty w RÓWNYCH odstępach wzdłuż obwodu, sąsiednie NIE BLIŻEJ niż spacing (prosto,
// nie po łuku) — pętla z cząstek o średnicy spacing (balonik, obręcz) nie ma zachodzących na siebie sąsiadów.
// Punktów floor(obwód / spacing), a gdy cięciwa na zakręcie albo w rogu wychodzi krótsza — o jeden mniej, aż
// wystarczy (co najmniej 3; gdy żadna liczba nie spełnia, ta z najdłuższą najkrótszą cięciwą). Dawniej każdy bok
// osobno na ceil(len/spacing): kontur z obrazka dawał krawędzie 0.22–0.33 przy kroku 0.44, a powtórzony punkt
// (kontur zamknięty: ostatni = pierwszy) — dwie cząstki w jednym miejscu i więz długości 0, który pękał od razu.
// Rogi nie są przypinane: ostry róg ścina się najwyżej o pół kroku.
export function resamplePerimeter(poly: Vec2[], spacing: number): Vec2[] {
  const cum = [0];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % poly.length]!;
    cum.push(cum[i]! + Math.hypot(b.x - a.x, b.y - a.y));
  }
  const total = cum[poly.length]!;
  if (total < 1e-6) return [];
  const sample = (n: number): Vec2[] => {
    const out: Vec2[] = [];
    let i = 0;
    for (let k = 0; k < n; k++) {
      const d = (k * total) / n;
      while (cum[i + 1]! <= d && i < poly.length - 1) i++;
      const a = poly[i]!;
      const b = poly[(i + 1) % poly.length]!;
      const len = cum[i + 1]! - cum[i]!;
      const t = len > 1e-9 ? (d - cum[i]!) / len : 0;
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    }
    return out;
  };
  const minChord = (pts: Vec2[]) => {
    let m = Infinity;
    for (let k = 0; k < pts.length; k++) {
      const a = pts[k]!;
      const b = pts[(k + 1) % pts.length]!;
      m = Math.min(m, Math.hypot(b.x - a.x, b.y - a.y));
    }
    return m;
  };
  const step = Math.max(spacing, 1e-3);
  let best: Vec2[] = [];
  let bestChord = -1;
  for (let n = Math.max(3, Math.floor(total / step)); n >= 3; n--) {
    const pts = sample(n);
    const m = minChord(pts);
    if (m >= step * (1 - 1e-6)) return pts;
    if (m > bestChord) [best, bestChord] = [pts, m];
  }
  return best;
}

const makeParticle = (
  pt: Vec2,
  mass: number,
  opts: Pick<SolidMeshOptions, "material" | "radius" | "isStatic" | "objectId" | "temp">,
): Particle => ({
  kind: "particle",
  pos: [pt.x, pt.y],
  prevPos: [pt.x, pt.y],
  mass,
  friction: DEFAULT_SOLID_MATERIALS[opts.material].friction,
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
});

// Kąt w węźle B pętli (prev=A, next=C): atan2(cross, dot) — ta sama konwencja co solver bending.
const loopAngle = (A: Vec2, B: Vec2, C: Vec2): number => {
  const ax = A.x - B.x;
  const ay = A.y - B.y;
  const cx = C.x - B.x;
  const cy = C.y - B.y;
  return Math.atan2(ax * cy - ay * cx, ax * cx + ay * cy);
};

const bendingAt = (
  ia: number,
  ib: number,
  ic: number,
  angle: number,
  compliance: number,
  breakThreshold: number,
): Constraint => ({
  kind: "bending_constraint",
  idxA: ia,
  idxB: ib,
  idxC: ic,
  restValue: angle,
  originalRest: angle,
  breakThreshold,
  compliance,
  damage: 0,
  broken: false,
  lambda: 0,
});

// Tryb "outline": 1 warstwa cząstek po obwodzie, zamknięta pętla distance (i→i+1, ostatni→pierwszy).
// isBoundary=true → pętla jest powierzchnią kolizyjną (może zamknąć gaz jak skóra balonika). Sama
// z siebie floppy (brak area/ciśnienia) — zapada się pod grawitacją; z gazem w środku rozdmuchuje się.
// `null` gdy obwód za mały na pętlę.
export function buildOutlineLoop(polygon: Vec2[], opts: SolidMeshOptions): BuiltMesh | null {
  const loop = resamplePerimeter(orientPolygon(polygon), opts.polyDensity);
  if (loop.length < 3) return null;
  const mass = particleMassFromMaterial(opts.material, opts.radius);
  const particles = loop.map((pt) => makeParticle(pt, mass, opts));
  const constraints: Constraint[] = [];
  // "Stiffness ×" działa też na outline (sznurek/balonik) — dzieli compliance pętli.
  const invStiffness = 1 / Math.max(opts.stiffness ?? 1, 1e-3);
  const n = loop.length;
  // Pętla outline = krawędzie strukturalne (structural OFF → luźne cząstki bez sznurka).
  if (opts.structuralConstraints !== false) {
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const a = loop[i]!;
      const b = loop[j]!;
      const rest = Math.hypot(a.x - b.x, a.y - b.y);
      constraints.push({
        kind: "distance_constraint",
        isJoint: 0,
        minRatio: 0,
        maxRatio: 0,
        idxA: i,
        idxB: j,
        isBoundary: true,
        collidesWithMpm: opts.collidesWithMpm !== false,
        isRope: false,
        oneSided: false,
        solidSide: 0,
        restValue: rest,
        compliance: CONSTRAINT_BASE_COMPLIANCE * invStiffness,
        damping: 0,
        breakThreshold: opts.breakThreshold,
        damage: 0,
        broken: false,
        originalRest: rest,
        lambda: 0,
      });
    }
  }
  // Bending: w każdym węźle kąt (prev, i, next) wraca do wartości spawnu → pętla trzyma kształt
  // (obręcz/drut) zamiast zapadać się jak sznurek.
  if (opts.bendingConstraints) {
    for (let i = 0; i < n; i++) {
      const ia = (i - 1 + n) % n;
      const ic = (i + 1) % n;
      constraints.push(
        bendingAt(
          ia,
          i,
          ic,
          loopAngle(loop[ia]!, loop[i]!, loop[ic]!),
          BENDING_BASE_COMPLIANCE * invStiffness,
          opts.breakThreshold,
        ),
      );
    }
  }
  return { particles, constraints, faces: [] };
}

// Resample otwartej łamanej (rope/łańcuch) co ~spacing, zachowując OBA końce oraz każdy narysowany
// róg. Każda krawędź dzielona na round(len/spacing) odcinków (start włączony), a na końcu doklejamy
// ostatni wierzchołek — dzięki temu endpointy (mocowanie do brył) trafiają dokładnie na cząstki.
export function resamplePolyline(pts: [number, number][], spacing: number): [number, number][] {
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

export interface RopeMeshOptions {
  material: SolidType;
  radius: number;
  /** Krok siatki (world units); odstęp węzłów liny to max(polyDensity, 2·radius). */
  polyDensity: number;
  objectId: number;
  isStatic: boolean;
  temp?: number;
  stiffness?: number;
  collidesWithMpm?: boolean;
  bendingConstraints?: boolean;
}

// Otwarta lina z łamanej: własne cząstki wzdłuż linii + distance constraints między nimi (isRope,
// niezniszczalne), opcjonalnie bending w węzłach (drut). `nodes` — położenia cząstek, końce liny
// są dokładnie na końcach łamanej (mocowanie do brył). `null` gdy łamana ma mniej niż 2 punkty.
export function buildRopeMesh(points: [number, number][], opts: RopeMeshOptions): (BuiltMesh & { nodes: [number, number][] }) | null {
  if (points.length < 2) return null;
  // Particle size (radius) to dolne ograniczenie odstępu: cząstki nie zagęszczają się
  // gęściej niż ~2·radius, żeby nie nakładały się na siebie i nie rozsadzały solvera kolizji.
  const nodes = resamplePolyline(points, Math.max(opts.polyDensity, opts.radius * 2));
  const mass = particleMassFromMaterial(opts.material, opts.radius);
  // Sekwencyjny indeks węzła liny → self-collision wyklucza sąsiednie węzły (solveMeshCollisions).
  // y jest ustawiane na 1 dopiero przez attach pass, jeśli endpoint faktycznie zostanie zamocowany do bryły.
  const particles = nodes.map(([x, y], i) => ({ ...makeParticle({ x, y }, mass, opts), topoIndex: [i, 0] as [number, number] }));
  // "Stiffness ×" na łańcuchu: dzieli compliance segmentów i bendingu (drut vs sznurek).
  const invStiffness = 1 / Math.max(opts.stiffness ?? 1, 1e-3);
  const constraints: Constraint[] = [];
  for (let i = 0; i < particles.length - 1; i++) {
    const a = nodes[i]!;
    const b = nodes[i + 1]!;
    // Baza; GPU domnaża complianceScale materiału. XPBD niestabilny przy compliance 0.
    constraints.push({
      kind: "distance_constraint",
      isJoint: 0,
      minRatio: 0,
      maxRatio: 0,
      // Segment liny uczestniczy w kolizjach punkt–segment. Shader pomija własne końce oraz
      // najbliższych sąsiadów topologicznych, ale pozwala zderzać się odległym fragmentom liny.
      idxA: i,
      idxB: i + 1,
      isBoundary: true,
      collidesWithMpm: opts.collidesWithMpm !== false,
      isRope: true,
      oneSided: false,
      solidSide: 0,
      restValue: Math.hypot(a[0] - b[0], a[1] - b[1]),
      compliance: CONSTRAINT_BASE_COMPLIANCE * invStiffness,
      damping: 0,
      breakThreshold: 0,
      damage: 0,
      broken: false,
      originalRest: 0,
      lambda: 0,
    });
  }
  // Bending: kąt w każdym wewnętrznym węźle wraca do spawnu → lina staje się drutem/prętem. Ta sama
  // sztywna baza co obwód mesh'a; breakThreshold 0 jak segmenty liny (niezniszczalny).
  if (opts.bendingConstraints) {
    for (let i = 1; i < nodes.length - 1; i++) {
      const [A, B, C] = [nodes[i - 1]!, nodes[i]!, nodes[i + 1]!].map(([x, y]) => ({ x, y })) as [Vec2, Vec2, Vec2];
      constraints.push(bendingAt(i - 1, i, i + 1, loopAngle(A, B, C), MESH_BENDING_BASE_COMPLIANCE * invStiffness, 0));
    }
  }
  return { particles, constraints, faces: [], nodes };
}

// Pełna bryła: triangulacja gridem + cząstki XPBD (masa z pola) + więzy + faces.
// `fill: "outline"` przekierowuje do buildOutlineLoop. `null` gdy triangulacja nic nie dała
// (poligon zdegenerowany albo mniejszy od kroku siatki).
export function buildSolidMesh(polygon: Vec2[], opts: SolidMeshOptions): BuiltMesh | null {
  if (opts.fill === "outline") return buildOutlineLoop(polygon, opts);

  // createGridMeshFromPolygons klasyfikuje poligon po znaku polygonArea: >0 = outer, <0 = dziura.
  // Flip w źródle (excalidraw, obrazek, rysowanie w drugą stronę) odwraca nawinięcie → poligon
  // trafiłby do dziur. Orientujemy TĄ SAMĄ funkcją (polygonArea): outer dodatni, dziury ujemne.
  const oriented = orientPolygon(polygon);
  const holePolys = (opts.holes ?? []).map((h) => orientPolygon(h).slice().reverse());
  const mesh = createGridMeshFromPolygons([oriented, ...holePolys], opts.polyDensity, opts.boundarySpacing);
  if (mesh.points.length === 0) return null;
  return buildTriangleMesh(mesh.points, mesh.indices, opts);
}

// Bryła z gotowej triangulacji (punkty world-space + indeksy trójkątów): ta sama fizyka co
// buildSolidMesh, np. dla siatki wyciętej z terenu węzeł po węźle. `polyDensity` = krok siatki
// (próg diagonali shear). Trójkąty dowolnie nawinięte — area bierze pole ze znakiem z spawnu.
export function buildTriangleMesh(points: Vec2[], indices: ArrayLike<number>, opts: SolidMeshOptions): BuiltMesh | null {
  if (points.length === 0 || indices.length < 3) return null;
  const mesh = { points, indices };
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
    const share = (matProps.density * area) / 3;
    vertexMasses[ia] += share;
    vertexMasses[ib] += share;
    vertexMasses[ic] += share;
  }
  const particles = mesh.points.map((pt, index) =>
    makeParticle(pt, Math.max(vertexMasses[index]!, 1e-8), opts),
  );

  // "Stiffness ×": dzieli compliance bazowe (większy = sztywniej). Clamp od dołu,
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
    const isShear = forceShear || (edgeUseCount.get(key) !== 1 && dx * dx + dy * dy > shearLenSq);
    if (isShear ? !shearOn : !structuralOn) return;
    const rest = Math.hypot(dx, dy);
    constraints.push({
      kind: "distance_constraint",
      isJoint: 0,
      minRatio: 0,
      maxRatio: 0,
      idxA: am,
      idxB: bm,
      // Krawędź należąca do jednego trójkąta jest obwodem. Krawędź wspólna dla dwóch
      // trójkątów pozostaje więzem mechanicznym, ale nie może kolidować z MPM.
      isBoundary: edgeUseCount.get(key) === 1,
      collidesWithMpm: opts.collidesWithMpm !== false,
      isRope: false,
      oneSided: false,
      solidSide: 0,
      restValue: rest,
      // Baza × Stiffness; GPU domnaża complianceScale/breakScale materiału.
      compliance: CONSTRAINT_BASE_COMPLIANCE * invStiffness,
      damping: 0,
      breakThreshold: opts.breakThreshold,
      damage: 0,
      broken: false,
      originalRest: rest,
      lambda: 0,
    });
  };

  // Bending po OBWODZIE mesh'a (jak w outline). Krawędzie brzegowe (edgeUseCount==1) sklejamy
  // w uporządkowane pętle i w każdym węźle pętli wieszamy bending constraint (kąt prev–curr–next
  // wraca do spawnu). Usztywnia zginanie samej powierzchni — uzupełnia cross-brace tam, gdzie
  // diagonale nie wystarczają (długie cienkie belki).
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
        if (curr === start) {
          closed = true;
          break;
        }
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
        constraints.push(
          bendingAt(
            ia,
            ib,
            ic,
            loopAngle(mesh.points[ia]!, mesh.points[ib]!, mesh.points[ic]!),
            MESH_BENDING_BASE_COMPLIANCE * invStiffness,
            opts.breakThreshold,
          ),
        );
      }
    }
  }

  // Cross-brace (bend springs): dla każdej WEWNĘTRZNEJ krawędzi (wspólnej dla 2 trójkątów)
  // distance constraint między przeciwległymi wierzchołkami. Bez tego cienki pasek trójkątów
  // (belka, deska, most) zgina się ZA DARMO: przeguby na wspólnych krawędziach obracają się
  // nie zmieniając ani długości krawędzi, ani pól. Brace zamienia zgięcie w rozciąganie
  // diagonali → belka trzyma linię. isBoundary=false, breakThreshold jak krawędzie.
  // Koszt: ~+50% distance constraints. Grupa: shear.
  if (shearOn && opts.crossBrace !== false) {
    for (const [key, opposite] of edgeOpposite) {
      if (edgeUseCount.get(key) === 2 && opposite.length === 2 && opposite[0] !== opposite[1]) {
        addEdge(opposite[0]!, opposite[1]!, true);
      }
    }
  }

  const areaOn = opts.areaConstraints !== false;
  const faces: MeshObject["faces"] = [];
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
    faces.push({ idxA: i0, idxB: i1, idxC: i2, objectId: opts.objectId, alive: true, restArea: 0, brokenEdges: 0 });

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
      // krawędzi. breakScale materiału auto-gejtuje. Dawniej 0 (nigdy) → zombie-trójkąty.
      breakThreshold: opts.breakThreshold,
      damage: 0,
      broken: false,
      originalRest: restArea,
      lambda: 0,
    });
  }

  return { particles, constraints, faces };
}

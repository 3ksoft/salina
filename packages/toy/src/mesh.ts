// Bezpośredni builder siatek XPBD dla toya — BEZ loadera excalidraw (backdoor wykopany:
// pełna kontrola nad topologią + izolacja buga Adreno). Kostka = regularna siatka
// res×res cząstek NIEZALEŻNIE od wymiarów (spacing skaluje się z rozmiarem, masa z pola),
// więc koszt spawnu jest stały i przewidywalny.
//
// Topologia per komórka siatki (quad):
//   - structural: krawędzie poziome/pionowe (obwodowe mają isBoundary → kolizje z MPM),
//   - shear: OBIE diagonale quada (odporność na ścinanie i zginanie),
//   - area: 2 trójkąty (signed area — ta sama konwencja co solver),
//   - faces: 2 trójkąty per quad (render + topologia fracture).
// Stałe compliance jak w loaderze (xpbdMaterialPhysics) — GPU domnaża scale materiału.
import type * as S from "../../engine/src/util";
import { DEFAULT_SOLID_MATERIALS, type SolidType } from "../../engine/src/util";
import {
  AREA_CONSTRAINT_BASE_COMPLIANCE,
  CONSTRAINT_BASE_COMPLIANCE,
} from "../../sandbox/src/loader/xpbdMaterialPhysics";
import { TUNING } from "./tuning";

export interface BoxMeshOpts {
  material: SolidType;
  /** Środek w world units. */
  x: number;
  y: number;
  /** Pełne wymiary w world units. */
  w: number;
  h: number;
  /** Próg zrywania w % (0 = niezniszczalne). */
  breakPercent?: number;
  /** Rozdzielczość siatki (cząstek na bok) — default TUNING.mesh.boxRes. */
  res?: number;
  /** Wyłączniki klas więzów (bisekcja buga Adreno): default wszystko ON. */
  shearConstraints?: boolean;
  areaConstraints?: boolean;
}

export function buildBoxMesh(opts: BoxMeshOpts): S.MeshObject {
  const res = Math.max(2, opts.res ?? TUNING.mesh.boxRes);
  const mat = DEFAULT_SOLID_MATERIALS[opts.material];
  const breakThreshold = (opts.breakPercent ?? 0) / 100;
  const dx = opts.w / (res - 1);
  const dy = opts.h / (res - 1);
  // Masa całkowita = density·pole, równo po cząstkach — niezależna od rozdzielczości.
  const massPer = Math.max((mat.density * opts.w * opts.h) / (res * res), 1e-8);

  const particles: S.Particle[] = [];
  for (let gy = 0; gy < res; gy++) {
    for (let gx = 0; gx < res; gx++) {
      const px = opts.x - opts.w / 2 + gx * dx;
      const py = opts.y - opts.h / 2 + gy * dy;
      particles.push({
        kind: "particle",
        pos: [px, py],
        prevPos: [px, py],
        mass: massPer,
        friction: mat.friction,
        radius: TUNING.mesh.particleRadius,
        isStatic: false,
        material: opts.material,
        objectId: 0, // engine przydzieli własny (spawnMeshObject fallback counter)
        collisionGroupId: 0,
        wetness: 0,
        salinity: 0,
        damage: 0,
        topoIndex: [0, 0],
        flags: 0,
        temp: 20,
      });
    }
  }

  const idx = (gx: number, gy: number) => gy * res + gx;
  const constraints: S.Constraint[] = [];
  const distance = (a: number, b: number, isBoundary: boolean) => {
    const pa = particles[a]!;
    const pb = particles[b]!;
    const rest = Math.hypot(pa.pos[0] - pb.pos[0], pa.pos[1] - pb.pos[1]);
    constraints.push({
      kind: "distance_constraint",
      minRatio: 0,
      maxRatio: 0,
      idxA: a,
      idxB: b,
      isBoundary,
      collidesWithMpm: true,
      isRope: false,
      oneSided: false,
      solidSide: 0,
      restValue: rest,
      compliance: CONSTRAINT_BASE_COMPLIANCE,
      damping: 0,
      breakThreshold,
      damage: 0,
      color: 0,
      broken: false,
      originalRest: rest,
      lambda: 0,
    });
  };
  const area = (a: number, b: number, c: number) => {
    const pa = particles[a]!;
    const pb = particles[b]!;
    const pc = particles[c]!;
    // Signed area (shoelace) — solver też liczy signed; znak musi się zgadzać.
    const rest =
      0.5 *
      ((pb.pos[0] - pa.pos[0]) * (pc.pos[1] - pa.pos[1]) -
        (pb.pos[1] - pa.pos[1]) * (pc.pos[0] - pa.pos[0]));
    constraints.push({
      kind: "area_constraint",
      idxA: a,
      idxB: b,
      idxC: c,
      restValue: rest,
      compliance: AREA_CONSTRAINT_BASE_COMPLIANCE,
      breakThreshold,
      damage: 0,
      color: 0,
      broken: false,
      originalRest: rest,
      lambda: 0,
    });
  };

  // Structural: krawędzie siatki (obwód = isBoundary).
  for (let gy = 0; gy < res; gy++) {
    for (let gx = 0; gx < res; gx++) {
      if (gx + 1 < res) distance(idx(gx, gy), idx(gx + 1, gy), gy === 0 || gy === res - 1);
      if (gy + 1 < res) distance(idx(gx, gy), idx(gx, gy + 1), gx === 0 || gx === res - 1);
    }
  }

  const faces: S.MeshFace[] = [];
  for (let gy = 0; gy + 1 < res; gy++) {
    for (let gx = 0; gx + 1 < res; gx++) {
      const a = idx(gx, gy);
      const b = idx(gx + 1, gy);
      const c = idx(gx + 1, gy + 1);
      const d = idx(gx, gy + 1);
      // Shear: obie diagonale quada.
      if (opts.shearConstraints !== false) {
        distance(a, c, false);
        distance(b, d, false);
      }
      // Area + faces: podział wzdłuż diagonali a–c, spójne nawinięcie CCW.
      if (opts.areaConstraints !== false) {
        area(a, b, c);
        area(a, c, d);
      }
      faces.push({ idxA: a, idxB: b, idxC: c, objectId: 0, alive: true, restArea: 0, brokenEdges: 0 });
      faces.push({ idxA: a, idxB: c, idxC: d, objectId: 0, alive: true, restArea: 0, brokenEdges: 0 });
    }
  }

  return { particles, constraints, faces } as S.MeshObject;
}

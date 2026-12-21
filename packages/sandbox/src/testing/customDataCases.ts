import { World } from "miniplex";
import {
  assert,
  assertApprox,
  assertFinite,
  type UnitTest,
  test,
} from "../../../engine/src/testing/harness";
import { setGlobalForce, stepN } from "../../../engine/src/testing/helpers";
import type { Entity } from "../types";
import { loadExcalidrawScene } from "../loader/excalidraw";
import { SchedulerSystem } from "../systems/SchedulerSystem";
import {
  createSalinaData,
  readSalinaData,
  type SalinaCustomData,
  type SalinaKind,
} from "../loader/salinaCustomData";
import reproRaw from "../scenes/repro.excalidraw?raw";

type TestElement = {
  id: string;
  type: "rectangle" | "ellipse" | "line" | "diamond" | "text" | "arrow" | "image";
  fileId?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  angle?: number;
  points?: number[][];
  groupIds?: string[];
  customData?: unknown;
  isDeleted?: boolean;
  strokeStyle?: "solid" | "dashed" | "dotted";
  roughness?: 0 | 1 | 2;
  link?: string | null;
};

const salina = (
  kind: SalinaKind,
  props: Record<string, unknown> = {},
): { salina: SalinaCustomData } => {
  const data = createSalinaData(kind);
  return {
    salina: {
      ...data,
      props: { ...data.props, ...props },
    },
  };
};

const rect = (
  id: string,
  customData: unknown,
  patch: Partial<TestElement> = {},
): TestElement => ({
  id,
  type: "rectangle",
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  customData,
  ...patch,
});

const gamearea = (props: Record<string, unknown> = {}): TestElement =>
  rect("gamearea", salina("gamearea", props), {
    x: -100,
    y: -100,
    width: 200,
    height: 200,
  });

export const CUSTOM_DATA_TESTS: UnitTest[] = [

  test("MPM wypełnia wklęsły wielokąt bez cząstek w wycięciu", async (p) => {
    const shape = rect("water", salina("fluid", { material: "water", spacing: 0.5, jitter: 50, temp: 5 }), {
      type: "line", x: -30, y: -30, width: 60, height: 60,
      points: [[0, 0], [60, 0], [60, 20], [20, 20], [20, 60], [0, 60], [0, 0]],
    });
    await loadExcalidrawScene({ elements: [gamearea(), shape] }, new World<Entity>(), p);
    const water = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    assert(water.length === 80, `wielokąt powinien mieć 80 cząstek, dostał ${water.length}`);
    assert(water.every(({ pos: [x, y], temp }) => (x! < -1 || y! > 1) && temp === 5), "woda wychodzi poza wklęsły obrys");
  }),

  test("5.7 metal w wodzie nie odpala runaway termicznego (CFL cap + symetryczny clamp)", async (p) => {
    // Regresja z repro.excalidraw: metal (conductivity 50) spawnowany w wodzie odpalał
    // wykładniczą oscylację temperatur (Jacobi per para bez capu CFL) + ratchet energii
    // z asymetrii clampu → woda 20°→40 000°, niedeterministycznie (siane kolejnością atomiców).
    await loadExcalidrawScene(JSON.parse(reproRaw), new World<Entity>(), p);
    let maxT = -Infinity;
    for (let s = 0; s < 5; s++) {
      stepN(p, 24);
      const mpm = await p.readMpmParticlesBack();
      for (const q of mpm) {
        if (q.mass <= 0) continue;
        assert(Number.isFinite(q.temp), "temp musi być skończone");
        maxT = Math.max(maxT, q.temp);
      }
    }
    assert(maxT < 25, `woda przy metalu ma zostać ~20° (było maxT=${maxT})`);
  }),

  test("8.1 scheduler łapie progi enable/disable przy skoku klatek", () => {
    // Systemy biegną raz na rAF, fizyka do 5 stepów naraz — frameCount potrafi PRZESKOCZYĆ
    // próg. Symulujemy skoki fake-fizyką (tylko frameCount jest czytany przez scheduler).
    const world = new World<Entity>();
    const fakePhysics = { frameCount: 0 } as any;
    const heater = { enabled: false, targetTemp: 100, power: 5, affectMpm: true, affectXpbd: true } as any;
    world.add({
      transform: { pos: { x: 0, y: 0 } },
      heater,
      schedule: { enableOnFrame: 10, disableOnFrame: 30 },
    } as any);
    const sched = new SchedulerSystem(world, fakePhysics);

    fakePhysics.frameCount = 4;
    sched.update(0);
    assert(heater.enabled === false, "przed progiem enable pozostaje off");
    fakePhysics.frameCount = 13; // przeskoczyliśmy 10 (dawne === gubiło ten próg)
    sched.update(0);
    assert(heater.enabled === true, "próg enable=10 ma złapać mimo skoku 4→13");
    fakePhysics.frameCount = 29;
    sched.update(0);
    assert(heater.enabled === true, "przed progiem disable dalej on");
    fakePhysics.frameCount = 42; // przeskoczyliśmy 30
    sched.update(0);
    assert(heater.enabled === false, "próg disable=30 ma złapać mimo skoku 29→42");
    // Reset fizyki (reload sceny): frameCount spada → progi mają działać od nowa.
    fakePhysics.frameCount = 0;
    sched.update(0);
    fakePhysics.frameCount = 100;
    sched.update(0);
    assert(heater.enabled === false, "po resecie disable=30 znów wygrywa (oba progi w oknie 0→100)");
  }),

  test("6.1 customData parser czyta valid salina i uzupełnia defaulty", () => {
    const data = readSalinaData({
      customData: {
        salina: {
          version: 1,
          kind: "solid",
          props: { material: "wood" },
        },
      },
    });

    if (!data) throw new Error("expected valid salina data");
    assert(data.kind === "solid", "expected kind=solid");
    assert(data.props.material === "wood", "expected explicit material to survive");
    assertApprox(data.props.radius as number, 0.3, 1e-9, "missing radius default");
    // Default 10 (%) = fracture włączony; efektywny próg = 10% · breakScale materiału.
    assertApprox(data.props.breakThreshold as number, 10, 1e-9, "missing breakThreshold default");
    assert(data.props.isStatic === false, "missing boolean default");
    assert(data.props.collidesWithMpm === true, "missing collidesWithMpm default");
  }),

  test("6.2 customData parser odrzuca brak i nieznany kind", () => {
    assert(readSalinaData({}) === null, "missing customData must be null");
    assert(
      readSalinaData({ customData: { salina: { version: 1, kind: "legacy", props: {} } } }) === null,
      "unknown kind must be null",
    );
    assert(
      readSalinaData({ customData: { salina: { version: 2, kind: "solid", props: {} } } }) === null,
      "unknown version must be null",
    );
  }),

  test("6.3 loader używa customData gamearea i ignoruje starą semantykę", async (p) => {
    const world = new World<Entity>();
    await loadExcalidrawScene(
      {
        elements: [
          gamearea({ border: false }),
          rect("legacy-solid", undefined, {
            x: -20,
            y: -20,
            width: 40,
            height: 40,
            link: "fluid",
            strokeStyle: "solid",
            roughness: 1,
          }),
        ],
      },
      world,
      p,
    );

    assertApprox(p.params.worldBounds[0], -10, 1e-6, "worldBounds min x");
    assertApprox(p.params.worldBounds[3], 10, 1e-6, "worldBounds max y");
    assert(p.particleCount === 0, `legacy element spawned XPBD particles: ${p.particleCount}`);
    assert(p.mpmParticleCount === 0, `legacy element spawned MPM particles: ${p.mpmParticleCount}`);
  }),

  test("6.5 loader solid rectangle tworzy XPBD mesh", async (p) => {
    const world = new World<Entity>();
    await loadExcalidrawScene(
      {
        elements: [
          gamearea({ border: false }),
          rect("solid", salina("solid", { material: "styrofoam", radius: 0.25, polyDensity: 2, breakThreshold: 1.25 }), {
            x: -20,
            y: -20,
            width: 40,
            height: 40,
          }),
        ],
      },
      world,
      p,
    );

    assert(p.particleCount > 0, "solid should spawn XPBD particles");
    assert(p.constraintCount > 0, "solid should spawn XPBD constraints");
    const distanceConstraints = p.constraints.filter((c) => c.kind === "distance_constraint");
    assert(distanceConstraints.length > 0, "solid should spawn distance constraints");
    assert(
      distanceConstraints.some((c) => c.isBoundary) && distanceConstraints.some((c) => !c.isBoundary),
      "only the outer mesh perimeter should be an MPM collision boundary",
    );
    assertApprox(distanceConstraints[0].breakThreshold, 0.0125, 1e-9, "solid breakThreshold should convert percent to strain");
  }),

  test("6.5e Stiffness × usztywnia belkę (dzieli compliance per obiekt)", async (p) => {
    const beamScene = (stiffness: number) => ({
      elements: [
        gamearea({ border: false }),
        // Słupki 0.8 pod spodem belki (cząstki r 0.3): na starcie nic nie nachodzi. Wcześniej
        // belka była narysowana w słupkach i test mierzył wybuch z przenikania, a nie zwis.
        rect("pillar-l", salina("solid", { isStatic: true }), { x: -96, y: 14, width: 32, height: 40 }),
        rect("pillar-r", salina("solid", { isStatic: true }), { x: 64, y: 14, width: 32, height: 40 }),
        rect("beam", salina("solid", {
          material: "rubber", // miękki materiał → duży zwis → wyraźny efekt mnożnika
          polyDensity: 2,
          breakThreshold: 0,
          stiffness,
        }), { x: -80, y: -6, width: 160, height: 12 }),
      ],
    });
    const sag = async (stiffness: number): Promise<number> => {
      p.reset();
      await loadExcalidrawScene(beamScene(stiffness), new World<Entity>(), p);
      setGlobalForce(p, [0, -9.81]);
      stepN(p, 90);
      const rb = await p.readParticlesBack();
      assertFinite(rb, "6.5e");
      let minY = Infinity;
      // Tylko przęsło między słupkami (|x| < 6): cząstki słupków nie wchodzą do zwisu.
      for (const q of rb) if (Math.abs(q.pos[0]) < 6) minY = Math.min(minY, q.pos[1]);
      return -0.6 - minY; // zwis poniżej startowego dołu belki
    };
    const soft = await sag(1);
    const stiff = await sag(20);
    assert(soft > 0.05, `gumowa belka ma zwisać przy stiffness 1 (zwis=${soft})`);
    assert(stiff < soft * 0.5, `stiffness 20 ma wyraźnie zmniejszyć zwis (soft=${soft}, stiff=${stiff})`);
  }),

  test("6.5d tryb tkaniny: shear OFF wycina diagonale, structural trzyma obwód", async (p) => {
    const solidScene = (props: Record<string, unknown>) => ({
      elements: [
        gamearea({ border: false }),
        rect("sheet", salina("solid", { material: "rock", polyDensity: 2, ...props }), {
          x: -40,
          y: -40,
          width: 80,
          height: 80,
        }),
      ],
    });
    const count = async (props: Record<string, unknown>): Promise<number> => {
      p.reset();
      await loadExcalidrawScene(solidScene(props), new World<Entity>(), p);
      return p.constraints.filter((c) => c.kind === "distance_constraint").length;
    };
    const full = await count({});
    const cloth = await count({ shearConstraints: false, areaConstraints: false });
    assert(cloth > 0, "tkanina zachowuje krawędzie strukturalne");
    assert(cloth < full * 0.7, `shear OFF ma wyciąć diagonale+brace (cloth=${cloth}, full=${full})`);
    p.reset();
    await loadExcalidrawScene(solidScene({ shearConstraints: false, areaConstraints: false }), new World<Entity>(), p);
    assert(p.meshFaceCount > 0, "topologia faces istnieje niezależnie od areaConstraints");
    assert(
      p.meshFaces.every((face) =>
        face.alive && face.idxA < p.particleCount && face.idxB < p.particleCount && face.idxC < p.particleCount
      ),
      "faces mają żywe, poprawnie zremapowane indeksy globalne",
    );
    assert(
      p.constraints.some((c) => c.kind === "distance_constraint" && c.isBoundary),
      "obwód (isBoundary) zostaje w trybie tkaniny",
    );
  }),


  test("6.5a masa bryły XPBD nie zależy od gęstości mesha", async (p) => {
    const world = new World<Entity>();
    await loadExcalidrawScene(
      {
        elements: [
          gamearea({ border: false }),
          rect("coarse-solid", salina("solid", { material: "rock", polyDensity: 2 }), {
            x: -60,
            y: -20,
            width: 40,
            height: 40,
          }),
          rect("fine-solid", salina("solid", { material: "rock", polyDensity: 1 }), {
            x: 20,
            y: -20,
            width: 40,
            height: 40,
          }),
        ],
      },
      world,
      p,
    );

    const masses = new Map<number, number>();
    for (const particle of p.particles) {
      masses.set(particle.objectId, (masses.get(particle.objectId) ?? 0) + particle.mass);
    }
    const totals = [...masses.values()];
    assert(totals.length === 2, `expected two solid objects, got ${totals.length}`);
    assertApprox(totals[0]!, totals[1]!, Math.max(...totals) * 0.02, "solid mass at coarse/fine mesh density");
  }),

  test("6.6 loader open solid line attaches both endpoints to nearby meshes", async (p) => {
    const world = new World<Entity>();
    await loadExcalidrawScene(
      {
        elements: [
          gamearea({ border: false }),
          {
            id: "link",
            type: "line",
            x: 0,
            y: -40,
            width: 0,
            height: 60,
            points: [
              [0, 0],
              [0, 60],
            ],
            customData: salina("solid", { material: "wood", radius: 0.25 }),
          },
          rect("top-box", salina("solid", { material: "wood", radius: 0.25, polyDensity: 2 }), {
            x: -10,
            y: -50,
            width: 20,
            height: 20,
          }),
          rect("bottom-box", salina("solid", { material: "wood", radius: 0.25, polyDensity: 2 }), {
            x: -10,
            y: 20,
            width: 20,
            height: 20,
          }),
        ],
      },
      world,
      p,
    );

    const nonBoundaryDistanceConstraints = p.constraints.filter(
      (c) => c.kind === "distance_constraint" && c.isBoundary === false,
    );
    const shortAttachments = nonBoundaryDistanceConstraints.filter(
      (c) => c.kind === "distance_constraint" && c.restValue <= 1.5,
    );
    assert(shortAttachments.length >= 2, "open solid line endpoints should attach to nearby mesh particles");
    const boundaryDistanceConstraints = p.constraints.filter(
      (c) => c.kind === "distance_constraint" && c.isBoundary === true,
    );
    assert(
      boundaryDistanceConstraints.some((c) => c.kind === "distance_constraint" && c.isRope),
      "open solid line segments should be collision boundaries",
    );
    assert(
      p.particles.filter((particle) => particle.topoIndex[1] > 0.5).length === 2,
      "both attached rope endpoints should be marked for local contact filtering",
    );
    const groupsByObject = new Map<number, Set<number>>();
    for (const particle of p.particles) {
      const groups = groupsByObject.get(particle.objectId) ?? new Set<number>();
      groups.add(particle.collisionGroupId);
      groupsByObject.set(particle.objectId, groups);
    }
    const objectGroups = [...groupsByObject.values()].map((groups) => [...groups]);
    assert(objectGroups.every((groups) => groups.length === 1 && groups[0] !== 0), "all XPBD objects should collide");
    const solidGroups = objectGroups.map((groups) => groups[0]);
    assert(
      solidGroups.length >= 3 && new Set(solidGroups).size === solidGroups.length,
      "the chain and linked XPBD solids should keep distinct collision groups",
    );
    assert(
      new Set(p.particles.map((particle) => particle.objectId)).size >= 3,
      "linked XPBD objects should keep distinct debug objectId values",
    );
  }),

  test("6.7 loader fluid/gas tworzy MPM particles", async (p) => {
    const world = new World<Entity>();
    const batches: Parameters<typeof p.spawnMpm>[0][] = [];
    const originalSpawnMpm = p.spawnMpm.bind(p);
    p.spawnMpm = (items: Parameters<typeof p.spawnMpm>[0]) => {
      batches.push(items);
      return originalSpawnMpm(items);
    };
    await loadExcalidrawScene(
      {
        elements: [
          gamearea({ border: false }),
          rect("fluid", salina("fluid", { material: "water", spacing: 0.5, particleSize: 0.15, jitter: 0 }), {
            x: -40,
            y: -20,
            width: 30,
            height: 30,
          }),
          rect("gas", salina("gas", { material: "nitrogen", spacing: 0.5, particleSize: 0.2, jitter: 0 }), {
            x: 10,
            y: -20,
            width: 30,
            height: 30,
          }),
        ],
      },
      world,
      p,
    );

    assert(p.mpmParticleCount > 0, "fluid/gas should spawn MPM particles");
    assert(p.particleCount === 0, `fluid/gas should not spawn XPBD particles, got ${p.particleCount}`);
    assertApprox(batches[0]![0]!.radius, 0.15, 1e-9, "fluid particle size should be independent from spacing");
    assertApprox(batches[1]![0]!.radius, 0.2, 1e-9, "gas particle size should be independent from spacing");
  }),

  test("6.7a masa MPM nie zależy od rozdzielczości próbkowania", async (p) => {
    const world = new World<Entity>();
    const batches: Array<Array<{ mass: number }>> = [];
    const originalSpawnMpm = p.spawnMpm.bind(p);
    p.spawnMpm = (items: Parameters<typeof p.spawnMpm>[0]) => {
      batches.push(items);
      return originalSpawnMpm(items);
    };
    await loadExcalidrawScene(
      {
        elements: [
          gamearea({ border: false }),
          rect("coarse", salina("fluid", { material: "water", spacing: 0.5, jitter: 0 }), {
            x: -60,
            y: -20,
            width: 40,
            height: 40,
          }),
          rect("fine", salina("fluid", { material: "water", spacing: 0.25, jitter: 0 }), {
            x: 20,
            y: -20,
            width: 40,
            height: 40,
          }),
        ],
      },
      world,
      p,
    );

    assert(batches.length === 2, `expected two MPM batches, got ${batches.length}`);
    const masses = batches.map((batch) => batch.reduce((sum, particle) => sum + particle.mass, 0));
    assertApprox(
      masses[0],
      masses[1],
      Math.max(masses[0], masses[1]) * 0.15,
      "total fluid mass at coarse/fine spacing",
    );
  }),

  test("6.6b bending na otwartej linii robi z liny drut (checkbox)", async (p) => {
    const lineScene = (bending: boolean) => ({
      elements: [
        gamearea({ border: false }),
        {
          id: "rope",
          type: "line" as const,
          x: -40,
          y: 0,
          width: 80,
          height: 0,
          points: [
            [0, 0],
            [80, 0],
          ],
          customData: salina("solid", { material: "rock", polyDensity: 2, bendingConstraints: bending }),
        },
      ],
    });
    await loadExcalidrawScene(lineScene(false), new World<Entity>(), p);
    assert(
      !p.constraints.some((c) => c.kind === "bending_constraint"),
      "bez checkboxa łańcuch nie ma bending constraints",
    );
    p.reset();
    await loadExcalidrawScene(lineScene(true), new World<Entity>(), p);
    const bends = p.constraints.filter((c) => c.kind === "bending_constraint");
    assert(bends.length > 0, "checkbox bending dodaje więzy kątowe na łańcuchu");
    // Resampling co max(polyDensity=2, 2·r) na 8 world units → ~5 węzłów → ~3 bendingi.
    assert(bends.length >= 2, `oczekiwano bendingu w każdym wewnętrznym węźle, było ${bends.length}`);
  }),

  test("6.6c lina uwiązana do statycznej bryły dostaje tethery i nie rozciąga się pod ciężarem", async (p) => {
    await loadExcalidrawScene(
      {
        elements: [
          gamearea({ border: false }),
          rect("hook", salina("solid", { material: "rock", isStatic: true, polyDensity: 1 }), {
            x: -10, y: -60, width: 20, height: 20,
          }),
          {
            id: "rope",
            type: "line",
            x: 0,
            y: -40,
            width: 0,
            height: 60,
            points: [[0, 0], [0, 60]],
            customData: salina("solid", { material: "metal", radius: 0.05, polyDensity: 0.5, stiffness: 10 }),
          },
          // Metal 4×4: ~6400 węzłów liny.
          rect("weight", salina("solid", { material: "metal", polyDensity: 0.5 }), { x: -20, y: 20, width: 40, height: 40 }),
        ],
      },
      new World<Entity>(),
      p,
    );
    const segments = p.constraints.filter((c) => c.kind === "distance_constraint" && c.isRope);
    const tethers = p.constraints.filter((c) => c.kind === "distance_constraint" && c.maxRatio === 1 && !c.isRope);
    // Od statycznej cząstki haka do każdego węzła liny poza uwiązanym końcem i do cząstki ciężarka.
    assert(tethers.length === segments.length + 1, `tetherów ${tethers.length}, segmentów ${segments.length}`);
    setGlobalForce(p, [0, -9.81]);
    stepN(p, 300);
    const rb = await p.readParticlesBack();
    let length = 0;
    let rest = 0;
    for (const c of segments) {
      if (c.kind !== "distance_constraint") continue;
      const [a, b] = [rb[c.idxA]!.pos, rb[c.idxB]!.pos];
      length += Math.hypot(a[0] - b[0], a[1] - b[1]);
      rest += c.restValue;
    }
    assertFinite(rb, "cząstki");
    // 1.04×. Bez tetherów 16 iteracji Jacobiego nie przenosi ciężaru przez 12 ogniw (1.52×); z tetherami
    // tylko do węzłów liny lekki węzeł końca przegrywa z ciężarkiem (1.17×).
    assert(length / rest < 1.08, `lina rozciągnięta ${(length / rest).toFixed(3)}×`);
  }),

  test("6.12 kind=hole wycina kształt z solid mesh'a (boolean cut)", async (p) => {
    const world = new World<Entity>();
    await loadExcalidrawScene(
      {
        elements: [
          gamearea({ border: false }),
          rect("plate", salina("solid", { material: "rock", polyDensity: 1.5, breakThreshold: 0 }), {
            x: -50,
            y: -50,
            width: 100,
            height: 100,
          }),
          { ...rect("cut", salina("hole"), { x: -20, y: -20, width: 40, height: 40 }), type: "ellipse" },
        ],
      },
      world,
      p,
    );
    assert(p.particleCount > 0, "płyta z dziurą nadal ma cząstki");
    // Elipsa r=2 world @ (0,0) wycięta — brak cząstek przy środku.
    const nearCenter = p.particles.filter((q) => Math.hypot(q.pos[0], q.pos[1]) < 1.2).length;
    assert(nearCenter === 0, `środek płyty ma być wycięty (cząstek: ${nearCenter})`);
    // Dziura tworzy nową pętlę obwodu → są krawędzie isBoundary nie leżące na zewnętrznym obrysie
    // (|x| i |y| < 4 world — wewnątrz płyty 10×10).
    const innerBoundary = p.constraints.filter((c) => {
      if (c.kind !== "distance_constraint" || !c.isBoundary) return false;
      const a = p.particles[c.idxA]!;
      const b = p.particles[c.idxB]!;
      return [a, b].every((q) => Math.abs(q.pos[0]) < 4 && Math.abs(q.pos[1]) < 4);
    });
    assert(innerBoundary.length > 0, "obwód dziury powinien być powierzchnią kolizyjną (isBoundary)");
  }),

  test("6.12b hole wystający poza solid wycina wcięcie w krawędzi", async (p) => {
    const world = new World<Entity>();
    await loadExcalidrawScene(
      {
        elements: [
          gamearea({ border: false }),
          // Płyta world x∈[-5,5], y∈[-5,5].
          rect("plate", salina("solid", { material: "rock", polyDensity: 1.5, breakThreshold: 0 }), {
            x: -50,
            y: -50,
            width: 100,
            height: 100,
          }),
          // Hole przecina lewą krawędź: world x∈[-7.5,-3.5], y∈[-1.5,1.5] → wcięcie.
          rect("bite", salina("hole"), { x: -75, y: -15, width: 40, height: 30 }),
        ],
      },
      world,
      p,
    );
    assert(p.particleCount > 0, "płyta z wcięciem nadal istnieje");
    const inNotch = p.particles.filter(
      (q) => q.pos[0] < -3.9 && Math.abs(q.pos[1]) < 0.9,
    ).length;
    assert(inNotch === 0, `wcięcie w krawędzi ma być puste (cząstek: ${inNotch})`);
    // Lewa krawędź poza wcięciem istnieje (płyta nie została zjedzona w całości).
    const leftEdge = p.particles.filter((q) => q.pos[0] < -4.2 && Math.abs(q.pos[1]) > 2).length;
    assert(leftEdge > 0, "reszta lewej krawędzi płyty ma zostać");
  }),

  test("6.11 image kind=solid wektoryzuje się do mesh'a z dziurą (donut)", async (p) => {
    // Donut rysowany na canvasie: koło r=56 z wyciętym środkiem r=24 (alfa=0 → dziura).
    const canvas = document.createElement("canvas");
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#c96f2b";
    ctx.beginPath();
    ctx.arc(64, 64, 56, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalCompositeOperation = "destination-out";
    ctx.beginPath();
    ctx.arc(64, 64, 24, 0, Math.PI * 2);
    ctx.fill();
    const dataURL = canvas.toDataURL("image/png");

    const world = new World<Entity>();
    await loadExcalidrawScene(
      {
        elements: [
          gamearea({ border: false }),
          {
            id: "img",
            type: "image",
            x: -60,
            y: -60,
            width: 120,
            height: 120,
            fileId: "f1",
            customData: salina("solid", { material: "rock", polyDensity: 1.5, breakThreshold: 0 }),
          },
        ],
        files: { f1: { dataURL } },
      },
      world,
      p,
    );

    assert(p.particleCount > 20, `wektoryzacja powinna dać mesh (particles=${p.particleCount})`);
    assert(p.constraintCount > 0, "mesh z obrazka ma constrainty");
    // Dziura: żadna cząstka nie może siedzieć przy środku donuta (hole r≈2.25 world).
    const nearCenter = p.particles.filter((q) => Math.hypot(q.pos[0], q.pos[1]) < 1.4).length;
    assert(nearCenter === 0, `dziura donuta ma być pusta (cząstek przy środku: ${nearCenter})`);
    // Obwód mesh'a z bitmapy MUSI być powierzchnią kolizyjną dla MPM (isBoundary),
    // inaczej woda przelatuje przez zwektoryzowane kształty.
    const dist = p.constraints.filter((c) => c.kind === "distance_constraint");
    const boundary = dist.filter((c: any) => c.isBoundary).length;
    assert(boundary > 0, `mesh z obrazka ma mieć krawędzie isBoundary (dist=${dist.length}, boundary=${boundary})`);
  }, { needsDom: true }),

  test("6.11b woda NIE przelatuje przez mesh z bitmapy (kolizja funkcjonalnie)", async (p) => {
    // Statyczny donut z bitmapy + woda lana z góry: pierścień musi zatrzymać wodę
    // (dziura w środku zostaje sucha — jedyna droga prowadzi PRZEZ solidny band).
    const canvas = document.createElement("canvas");
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#c96f2b";
    ctx.beginPath();
    ctx.arc(64, 64, 56, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalCompositeOperation = "destination-out";
    ctx.beginPath();
    ctx.arc(64, 64, 24, 0, Math.PI * 2);
    ctx.fill();
    const dataURL = canvas.toDataURL("image/png");

    const world = new World<Entity>();
    await loadExcalidrawScene(
      {
        elements: [
          gamearea({ border: false }),
          {
            id: "img",
            type: "image",
            x: -60,
            y: -60,
            width: 120,
            height: 120,
            fileId: "f1",
            customData: salina("solid", { material: "rock", polyDensity: 1.5, breakThreshold: 0, isStatic: true }),
          },
          // Wąski słup wody dokładnie nad środkiem donuta.
          rect("water", salina("fluid", { material: "water", spacing: 0.35 }), {
            x: -10, y: -95, width: 20, height: 25,
          }),
        ],
      },
      world,
      p,
    );
    setGlobalForce(p, [0, -9.81]);
    // Grawitacja też dla MPM.
    p.simulation.forces[0] = { ...p.simulation.forces[0], affectMpm: true } as any;
    p.markSimulationDirty();
    stepN(p, 240);
    const mpm = await p.readMpmParticlesBack();
    let inHole = 0;
    for (const q of mpm) {
      if (q.mass <= 0) continue;
      if (Math.hypot(q.pos[0], q.pos[1]) < 1.6) inHole++;
    }
    assert(inHole === 0, `woda nie może przeniknąć do dziury donuta (w dziurze: ${inHole})`);
  }, { needsDom: true }),

  test("6.10 loader fan (strzałka) tworzy Force z field=cone i zasięgiem z range", async (p) => {
    const world = new World<Entity>();
    await loadExcalidrawScene(
      {
        elements: [
          gamearea({ border: false }),
          {
            id: "fan-arrow",
            type: "arrow",
            x: 0,
            y: 0,
            width: 60,
            height: 0,
            points: [
              [0, 0],
              [60, 0],
            ],
            customData: salina("fan", { range: 12 }),
          },
        ],
      },
      world,
      p,
    );
    const forces = [...world.with("transform", "force")];
    assert(forces.length === 1, `expected one fan force entity, got ${forces.length}`);
    assert(forces[0].force!.field === "cone", `fan ma być field=cone, było ${forces[0].force!.field}`);
    assertApprox(forces[0].force!.force.x, 6, 1e-6, "siła fana z długości strzałki (60px/scale10)");
    assert(forces[0].force!.shape === "circle", "zasięg fana = SDF circle");
    assertApprox(forces[0].force!.size[0], 12, 1e-6, "promień SDF z propa range");
  }),

  test("6.9 loader force shape czyta jawne składowe przyspieszenia", async (p) => {
    const world = new World<Entity>();
    await loadExcalidrawScene(
      {
        elements: [
          gamearea({ border: false }),
          rect("gravity-zone", salina("force", {
            accelerationX: 1.5,
            accelerationY: -9.81,
            affectMpm: true,
            affectXpbd: true,
          }), { x: -30, y: -20, width: 60, height: 40 }),
        ],
      },
      world,
      p,
    );

    const forces = [...world.with("transform", "force")];
    assert(forces.length === 1, `expected one shape force entity, got ${forces.length}`);
    assertApprox(forces[0].force!.force.x, 1.5, 1e-6, "force shape acceleration x");
    assertApprox(forces[0].force!.force.y, -9.81, 1e-6, "force shape acceleration y");
  }),
];

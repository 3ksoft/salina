// Case'y testów fizyki — patrz docs/physics-tests.md. Kolejność od podstaw.
import { assert, assertApprox, assertFinite, assertPos, type UnitTest, test } from "./harness";
import * as S from "../util";
import { AudioImpacts, decodeBurns, decodeFaceDeaths, ingestBreaks } from "../physics/events";
import { collisionGridFor, CONTACT_FLAGS, decodeGroupContacts, type Physics, withContactChannel, withParticleSpill } from "../physics/Physics";
import {
  jointAngle,
  mkAnchor,
  mkAngle,
  mkArea,
  mkDistance,
  mkGridMesh,
  mkMpmParticle,
  mkParticle,
  pointInPolygon,
  readSensorsOnce,
  breakConstraints,
  sandboxProfile,
  setForce,
  setGlobalForce,
  setParams,
  spawnMesh,
  stepN,
  triArea,
  wrapAngle,
} from "./helpers";

const distance2 = (a: readonly number[], b: readonly number[]): number =>
  Math.hypot(a[0] - b[0], a[1] - b[1]);

// Odczyt sensora zawężony do rodzaju — `assert` nie jest type guardem, a test ma mówić
// wprost, gdy silnik odda inny rodzaj niż ten, który wysłano.
const asRegion = (sensor: S.Sensor | undefined, what: string): S.RegionSensor => {
  if (sensor?.kind !== "region_sensor") throw new Error(`${what}: oczekiwano region_sensor, było ${sensor?.kind}`);
  return sensor;
};
const asAbsorb = (sensor: S.Sensor | undefined, what: string): S.AbsorbSensor => {
  if (sensor?.kind !== "absorb_sensor") throw new Error(`${what}: oczekiwano absorb_sensor, było ${sensor?.kind}`);
  return sensor;
};
// Ustawia sensory i czeka na pierwszy odczyt (kroki symulacji robi readSensorsOnce).
const readSensorsOnceAfter = (p: Physics, list: S.Sensor[]): Promise<S.Sensor[]> => {
  p.setSensors(list);
  return readSensorsOnce(p);
};
// Czeka, aż odczyty alokatora zlecone wcześniej wrócą i ich `.then` się wykona: mapAsync
// rozwiązują się w kolejności zgłoszeń, a makrotask domyka łańcuchy promise'ów.
const settleReadbacks = async (p: { readXpbdAllocatorBack(): Promise<unknown> }): Promise<void> => {
  await p.readXpbdAllocatorBack();
  await new Promise((resolve) => setTimeout(resolve, 0));
};
const asBreak = (sensor: S.Sensor | undefined, what: string): S.BreakSensor => {
  if (sensor?.kind !== "break_sensor") throw new Error(`${what}: oczekiwano break_sensor, było ${sensor?.kind}`);
  return sensor;
};

// Blok żwiru jak wysyp w grze: ziarna co 0.08 z lekkim (deterministycznym) rozrzutem, prędkość początkowa vel.
const gravelBlock = (x0: number, x1: number, y0: number, y1: number, vel: [number, number]): S.MpmParticle[] => {
  const sp = 0.08;
  const out: S.MpmParticle[] = [];
  let k = 0;
  for (let x = x0; x <= x1; x += sp) {
    for (let y = y0; y <= y1; y += sp) {
      const jx = (((k * 7919) % 101) / 101 - 0.5) * sp * 0.3;
      const jy = (((k * 104729) % 97) / 97 - 0.5) * sp * 0.3;
      k++;
      out.push(mkMpmParticle([x + jx, y + jy], { material: "gravel", mass: sp * sp * S.DEFAULT_FLUID_MATERIALS.gravel.density, radius: sp / 2, vel }));
    }
  }
  return out;
};

// Zamknięte pudło 3 × 2 z samych krawędzi (bez solidSide) wypełnione gazem, komórka 0.25. Samotne cząstki nie
// znikają, woda nie paruje. `shift` przesuwa cały gaz w x. Oddaje liczbę cząstek.
const closedGasBox = (p: Physics, material: "steam" | "methane", shift = 0): number => {
  p.reset();
  p.mpmCellSize = 0.25;
  setParams(p, { worldBounds: [-8, -6, 8, 10], substeps: 4 });
  p.simulation.params.mpmIsolatedLifetime = 0;
  p.simulation.params.mpmEvaporationRate = 0;
  setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: false });
  const outline: [number, number][] = [[-1.5, 0], [1.5, 0], [1.5, 2], [-1.5, 2]];
  const edges = outline.map((a, i) => {
    const j = (i + 1) % outline.length;
    return { ...mkDistance(i, j, distance2(a, outline[j]!)), isBoundary: true } as S.Constraint;
  });
  spawnMesh(p, outline.map((pos) => mkParticle(pos, { isStatic: true, radius: 0.05 })), edges);
  const gas: S.MpmParticle[] = [];
  for (let x = -1.2; x <= 1.21; x += 0.15) {
    for (let y = 0.3; y <= 1.71; y += 0.15) {
      gas.push(mkMpmParticle([x + shift, y], { material, mass: 0.02, radius: 0.05, temp: material === "steam" ? 150 : 20 }));
    }
  }
  p.spawnMpm(gas);
  return gas.length;
};
const outsideGasBox = (q: S.MpmParticle): boolean => Math.abs(q.pos[0]) > 1.5 || q.pos[1] < 0 || q.pos[1] > 2;

// Kolider (Physics.setColliders): statyczny prostokąt bez cząstek.
const collider =(pos: [number, number], hx: number, hy: number, o: Partial<S.Collider> = {}): S.Collider => ({
  shape: "box",
  size: [hx, hy, 0, 0],
  pos,
  rotation: 0,
  angVel: 0,
  enabled: true,
  oneWay: false,
  passMpm: false,
  passMask: 0,
  passXpbd: false,
  attachA: 0,
  attachB: 0,
  friction: 0.5,
  surfaceSpeed: 0,
  onlyGroup: 0,
  vel: [0, 0],
  ...o,
});

// Przeniesienie — pompa (Physics.setTransfers): prostokątny wlot, bez limitu, bez sprawdzania wylotu.
const transfer = (pos: [number, number], half: [number, number], outlet: [number, number], o: Partial<S.Transfer> = {}): S.Transfer => ({
  shape: "box",
  size: [half[0], half[1], 0, 0],
  pos,
  rotation: 0,
  enabled: true,
  outlet,
  outletRadius: 0.1,
  outletVel: [0, 0],
  filterMaterials: 0,
  rate: 0,
  maxPacking: 0,
  tally: 0,
  ...o,
});

// Indeks materiału MPM (MpmType) z wygenerowanego enuma i jego bit w masce (1 << MpmType).
const mpmIdx = (material: S.MpmType): number => {
  const view = new DataView(new ArrayBuffer(4));
  S.serializeMpmType(material, view, 0);
  return view.getUint8(0);
};
const mpmBit = (material: S.MpmType): number => 1 << mpmIdx(material);
const mpmMaterials = Object.keys({ ...S.DEFAULT_GAS_MATERIALS, ...S.DEFAULT_FLUID_MATERIALS }) as S.MpmType[];

// Pole powietrza: węzły prostokąta air.grid z funkcji położenia (świat) → słowo węzła (air.setCells).
const AIR_OPEN = 255;
const airPort = (id: number): number => AIR_OPEN | (id << 8);
const inBox = (x: number, y: number, x0: number, x1: number, y0: number, y1: number): boolean =>
  x >= x0 - 1e-6 && x <= x1 + 1e-6 && y >= y0 - 1e-6 && y <= y1 + 1e-6;
const setAirScene = (p: Physics, cell: (x: number, y: number) => number): void => {
  const g = p.air.grid;
  const cells = new Uint32Array(g.w * g.h);
  for (let j = 0; j < g.h; j++) {
    for (let i = 0; i < g.w; i++) cells[j * g.w + i] = cell(g.origin[0] + (g.x0 + i) * g.dx, g.origin[1] + (g.y0 + j) * g.dx);
  }
  p.air.setCells(g.x0, g.y0, g.w, g.h, cells);
};
// Pętla: szyb A (x −6..−5) z łapaczem na górze (port 1), chodnik y −6..−5 do szybu B (x 5..6) z niebem
// na górze (port 2), ślepy chodnik w dół z połowy (x −1..0, y −9..−6). Szerokość wszędzie 5 węzłów.
const AIR_CATCHER = 4;
const airLoop = (x: number, y: number): number => {
  if (inBox(x, y, -6, -5, 5.5, 6)) return airPort(1);
  if (inBox(x, y, 5, 6, 5.5, 6)) return airPort(2);
  const open =
    inBox(x, y, -6, -5, -6, 6) || inBox(x, y, 5, 6, -6, 6) || inBox(x, y, -6, 6, -6, -5) || inBox(x, y, -1, 0, -9, -6);
  return open ? AIR_OPEN : 0;
};
const airLoopSetup = (p: Physics): void => {
  setParams(p, { worldBounds: [-10, -10, 10, 10] });
  p.air.enabled = true;
  p.air.iterations = 300;
  p.air.setPort(1, { fixed: true, pressure: AIR_CATCHER });
  p.air.setPort(2, { fixed: true, pressure: 0 });
};

// Statyczna łamana-podłoże jak teren gry: prosta pod kątem `deg` przez (0,0), od −half do +half,
// bryła pod spodem. at(s, r) = punkt s wzdłuż stoku, na którym leży cząstka o promieniu r.
const groundLine = (p: Parameters<UnitTest["fn"]>[0], deg: number, half: number, friction: number) => {
  const dir: [number, number] = [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
  const nrm: [number, number] = [-dir[1], dir[0]];
  const re = 0.1;
  const pts: S.Particle[] = [];
  for (let s = -half; s <= half + 1e-6; s += 0.5) pts.push(mkParticle([dir[0] * s, dir[1] * s], { isStatic: true, radius: re, friction }));
  // A→B w górę stoku, bryła po prawej (2) — pod spodem.
  const chain = pts.slice(1).map((_, i) => mkDistance(i, i + 1, 0.5, { isBoundary: true, solidSide: 2 }));
  spawnMesh(p, pts, chain);
  const at = (s: number, r: number): [number, number] => [dir[0] * s + nrm[0] * (r + re), dir[1] * s + nrm[1] * (r + re)];
  return { count: pts.length, dir, at };
};
// Prędkość cząstki (wu/s) z Verleta: pos − prevPos to przemieszczenie w podkroku.
const velOf = (q: S.Particle, subDt: number): [number, number] => [(q.pos[0] - q.prevPos[0]) / subDt, (q.pos[1] - q.prevPos[1]) / subDt];
// Cząstki MPM w tym samym miejscu (1e-3 wu): ile ich stoi w punktach po więcej niż jednej i najwięcej w jednym.
const stacking = (all: readonly S.MpmParticle[]) => {
  const at = new Map<string, number>();
  for (const q of all) {
    const k = `${Math.round(q.pos[0] / 1e-3)},${Math.round(q.pos[1] / 1e-3)}`;
    at.set(k, (at.get(k) ?? 0) + 1);
  }
  const stacked = [...at.values()].filter((n) => n > 1).reduce((a, n) => a + n, 0);
  return { stacked, worst: Math.max(0, ...at.values()) };
};

export const ALL_TESTS: UnitTest[] = [
  test("0.0 radix sort porządkuje stabilnie klucze u32 między workgroupami", async (p, device) => {
    const count = 513;
    const keys = Uint32Array.from({ length: count }, (_, i) =>
      i % 17 === 0 ? 0xffffffff : ((i * 2654435761) ^ (i % 23)) >>> 0,
    );
    // Powtarzające się klucze sprawdzają stabilność, a 513 elementów przekracza 4 workgroupy.
    for (let i = 40; i < 48; i++) keys[i] = 7;
    const values = Uint32Array.from({ length: count }, (_, i) => i);
    const expected = Array.from(keys, (key, index) => ({ key, index })).sort(
      (a, b) => a.key - b.key || a.index - b.index,
    );
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const keysBuffer = device.createBuffer({ label: "radix_test_keys", size: keys.byteLength, usage });
    const valuesBuffer = device.createBuffer({ label: "radix_test_values", size: values.byteLength, usage });
    const readback = device.createBuffer({
      label: "radix_test_readback",
      size: keys.byteLength * 2,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });

    try {
      device.queue.writeBuffer(keysBuffer, 0, keys);
      device.queue.writeBuffer(valuesBuffer, 0, values);
      const encoder = device.createCommandEncoder({ label: "radix_test_encoder" });
      const sorted = p.radixSort.encodeSort(encoder, keysBuffer, valuesBuffer, count);
      encoder.copyBufferToBuffer(sorted.keys, 0, readback, 0, keys.byteLength);
      encoder.copyBufferToBuffer(sorted.values, 0, readback, keys.byteLength, values.byteLength);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const result = new Uint32Array(readback.getMappedRange());
      for (let i = 0; i < count; i++) {
        assert(result[i] === expected[i]!.key, `radix key[${i}]: ${result[i]} != ${expected[i]!.key}`);
        assert(result[count + i] === expected[i]!.index, `radix value[${i}]: ${result[count + i]} != ${expected[i]!.index}`);
      }
      readback.unmap();
    } finally {
      if (readback.mapState === "mapped") readback.unmap();
      keysBuffer.destroy();
      valuesBuffer.destroy();
      readback.destroy();
    }
  }),

  test("0.0b radix sort tylko młodszych bitów klucza: wynik w miejscu (też po nieparzystej liczbie przebiegów), puste sloty na końcu", async (p, device) => {
    // Siatki kolizji i MPM mają klucze z ~13–18 bitów — sortowanie wszystkich 32 to puste przebiegi.
    for (const bits of [13, 18]) {
      const count = 700;
      const limit = 2 ** bits - 1;
      const keys = Uint32Array.from({ length: count }, (_, i) =>
        i % 11 === 0 ? 0xffffffff : ((i * 2654435761) >>> 0) % limit,
      );
      for (let i = 100; i < 110; i++) keys[i] = 5;
      const values = Uint32Array.from({ length: count }, (_, i) => i);
      const expected = Array.from(keys, (key, index) => ({ key, index })).sort(
        (a, b) => a.key - b.key || a.index - b.index,
      );
      const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
      const keysBuffer = device.createBuffer({ label: "radix_bits_keys", size: keys.byteLength, usage });
      const valuesBuffer = device.createBuffer({ label: "radix_bits_values", size: values.byteLength, usage });
      const readback = device.createBuffer({
        label: "radix_bits_readback",
        size: keys.byteLength * 2,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      try {
        device.queue.writeBuffer(keysBuffer, 0, keys);
        device.queue.writeBuffer(valuesBuffer, 0, values);
        const encoder = device.createCommandEncoder({ label: "radix_bits_encoder" });
        p.radixSort.encodeSortBindings(encoder, { buffer: keysBuffer }, { buffer: valuesBuffer }, count, bits);
        encoder.copyBufferToBuffer(keysBuffer, 0, readback, 0, keys.byteLength);
        encoder.copyBufferToBuffer(valuesBuffer, 0, readback, keys.byteLength, values.byteLength);
        device.queue.submit([encoder.finish()]);
        await readback.mapAsync(GPUMapMode.READ);
        const result = new Uint32Array(readback.getMappedRange());
        for (let i = 0; i < count; i++) {
          assert(result[i] === expected[i]!.key, `${bits} bitów: key[${i}] ${result[i]} != ${expected[i]!.key}`);
          assert(result[count + i] === expected[i]!.index, `${bits} bitów: value[${i}] ${result[count + i]} != ${expected[i]!.index}`);
        }
        readback.unmap();
      } finally {
        if (readback.mapState === "mapped") readback.unmap();
        keysBuffer.destroy();
        valuesBuffer.destroy();
        readback.destroy();
      }
    }
  }),

  // === Poziom 0 — spawn/readback ===
  test("0.1 spawn 1 cząstki → count=1, pozycja == spawn", async (p) => {
    setParams(p);
    spawnMesh(p, [mkParticle([5, 5])]);
    assert(p.particleCount === 1, `particleCount == 1, było ${p.particleCount}`);
    const rb = await p.readParticlesBack();
    assert(rb.length === 1, `readback.length == 1, było ${rb.length}`);
    assertPos(rb[0].pos, [5, 5], 1e-3, "pozycja po spawnie");
  }),

  test("0.2 spawn N cząstek → count=N, pozycje zachowane", async (p) => {
    setParams(p);
    const pts: [number, number][] = [[-2, 1], [0, 0], [3, 4]];
    spawnMesh(p, pts.map((pos) => mkParticle(pos)));
    assert(p.particleCount === pts.length, `particleCount == ${pts.length}, było ${p.particleCount}`);
    const rb = await p.readParticlesBack();
    assert(rb.length === pts.length, `readback.length == ${pts.length}, było ${rb.length}`);
    for (let i = 0; i < pts.length; i++) {
      assertPos(rb[i].pos, pts[i], 1e-3, `pozycja cząstki ${i} po spawnie`);
    }
  }),

  test("0.3 reset czyści count i pozwala spawnować od zera", async (p) => {
    setParams(p);
    spawnMesh(p, [mkParticle([1, 1]), mkParticle([2, 2])], [mkDistance(0, 1, Math.SQRT2)]);
    assert(p.particleCount === 2, `particleCount przed reset == 2, było ${p.particleCount}`);
    assert(p.constraintCount === 1, `constraintCount przed reset == 1, było ${p.constraintCount}`);

    p.reset();
    assert(p.particleCount === 0, `particleCount po reset == 0, było ${p.particleCount}`);
    assert(p.constraintCount === 0, `constraintCount po reset == 0, było ${p.constraintCount}`);

    spawnMesh(p, [mkParticle([4, -2])]);
    const rb = await p.readParticlesBack();
    assert(rb.length === 1, `readback.length po ponownym spawnie == 1, było ${rb.length}`);
    assertPos(rb[0].pos, [4, -2], 1e-3, "pozycja po reset + respawn");
  }),

  test("0.4 reset czyści obiekty simulation", async (p) => {
    setParams(p);
    setForce(p, 0, { size: [10, 10, 0, 0], force: [1, 0], affectMpm: true });
    p.zoneCount = 1;
    p.reset();
    assert(p.zoneCount === 0, `zoneCount po reset powinien być 0, było ${p.zoneCount}`);
    assert(
      p.simulation.forces.every((o) => o.kind === "none"),
      "simulation.forces powinny być wyczyszczone po reset",
    );
  }),

  test("0.5 odrzucony spawn nie zostawia częściowo dodanych cząstek", async (p) => {
    p.constraintCount = S.ENGINE.MAX_CONSTRAINTS;
    spawnMesh(
      p,
      [mkParticle([0, 0]), mkParticle([1, 0])],
      [mkDistance(0, 1, 1)],
    );
    assert(p.particleCount === 0, `odrzucony spawn zmienił particleCount na ${p.particleCount}`);
    assert(p.particles.length === 0, `odrzucony spawn zostawił ${p.particles.length} cząstek CPU`);
  }),

  test("0.6 allocator objectId zawija u8 bez aliasowania i odrzuca wartości spoza zakresu", async (p) => {
    (p as unknown as { nextObjectId: number }).nextObjectId = 255;
    spawnMesh(p, [mkParticle([0, 0])]);
    spawnMesh(p, [mkParticle([2, 0])]);
    assert(p.particles[0]?.objectId === 255, `pierwszy objectId powinien być 255, był ${p.particles[0]?.objectId}`);
    assert(p.particles[1]?.objectId === 1, `objectId po zawinięciu powinien być 1, był ${p.particles[1]?.objectId}`);

    const invalid = mkParticle([4, 0]);
    invalid.objectId = 256;
    invalid.collisionGroupId = 256;
    spawnMesh(p, [invalid]);
    assert(p.particleCount === 2, `spawn z objectId=256 zmienił particleCount na ${p.particleCount}`);
  }),

  // Asynchroniczne odczyty alokatora (skan sierot co 15 klatek, sync po vertex split) wracają
  // po kilku klatkach. Spawn z CPU w tym oknie nie może zostać „cofnięty" przez stary odczyt —
  // inaczej następny spawn trafia w zajęte sloty (zduplikowane cząstki, nadpisane więzy).
  test("0.7 spóźniony odczyt alokatora nie cofa liczników po spawnie z CPU", async (p) => {
    setParams(p);
    spawnMesh(p, [mkParticle([0, 0]), mkParticle([2, 0])], [mkDistance(0, 1, 2)]);
    (p as unknown as { syncGpuAllocatedParticleCount(): void }).syncGpuAllocatedParticleCount();
    spawnMesh(p, [mkParticle([4, 0]), mkParticle([6, 0])], [mkDistance(0, 1, 2)]);
    await settleReadbacks(p);
    assert(p.particleCount === 4, `particleCount po spóźnionym odczycie == 4, było ${p.particleCount}`);
    assert(p.constraintCount === 2, `constraintCount po spóźnionym odczycie == 2, było ${p.constraintCount}`);

    spawnMesh(p, [mkParticle([8, 0])]);
    const rb = await p.readParticlesBack();
    assert(rb.length === 5, `po kolejnym spawnie 5 cząstek, było ${rb.length}`);
    assertPos(rb[2]!.pos, [4, 0], 1e-6, "cząstka ze spawnu w oknie odczytu nie nadpisana");
    assertPos(rb[4]!.pos, [8, 0], 1e-6, "kolejny spawn w nowym slocie");
  }),

  test("0.8 reset unieważnia odczyt alokatora w locie", async (p) => {
    setParams(p);
    spawnMesh(p, [mkParticle([0, 0]), mkParticle([2, 0]), mkParticle([4, 0])]);
    (p as unknown as { syncGpuAllocatedParticleCount(): void }).syncGpuAllocatedParticleCount();
    p.reset();
    spawnMesh(p, [mkParticle([5, 5])]);
    await settleReadbacks(p);
    assert(p.particleCount === 1, `odczyt sprzed resetu przywrócił particleCount=${p.particleCount}`);
  }),

  test("0.9 kompaktowanie wycofuje się, gdy CPU zapisał coś w trakcie jego readbacku", async (p) => {
    setParams(p);
    spawnMesh(p, [mkParticle([0, 0]), mkParticle([2, 0])]);
    const pending = p.degradeXpbdParticles([0]);
    spawnMesh(p, [mkParticle([4, 0])]);
    const converted = await pending;
    assert(!converted, "kompaktowanie na snapshocie sprzed spawnu powinno się wycofać");
    assert(p.particleCount === 3, `spawn z okna readbacku zgubiony: particleCount=${p.particleCount}`);
    const rb = await p.readParticlesBack();
    assertPos(rb[2]!.pos, [4, 0], 1e-6, "cząstka ze spawnu w oknie readbacku");

    // Bez przeszkadzania kompaktowanie przechodzi.
    assert(await p.degradeXpbdParticles([0]), "ponowne kompaktowanie bez zapisów CPU");
    assert(p.particleCount === 2, `po kompaktowaniu 2 cząstki, było ${p.particleCount}`);
  }),

  test("0.10 kompaktowanie zgłasza przenumerowanie cząstek i więzów", async (p) => {
    setParams(p);
    spawnMesh(p, [mkParticle([0, 0]), mkParticle([2, 0]), mkParticle([4, 0])], [mkDistance(1, 2, 2)]);
    spawnMesh(p, [mkParticle([6, 0]), mkParticle([8, 0])], [mkDistance(0, 1, 2)]);
    let got: { particles: number[]; constraints: number[] } | null = null;
    p.onXpbdCompacted = (particles, constraints) => {
      got = { particles: [...particles], constraints: [...constraints] };
    };
    assert(await p.degradeXpbdParticles([1]), "kompaktowanie cząstki 1");
    const remap = got as { particles: number[]; constraints: number[] } | null;
    if (!remap) throw new Error("onXpbdCompacted nie został wywołany");
    assert(
      JSON.stringify(remap.particles) === "[0,-1,1,2,3]",
      `remap cząstek [0,-1,1,2,3], było ${JSON.stringify(remap.particles)}`,
    );
    assert(
      JSON.stringify(remap.constraints) === "[-1,0]",
      `remap więzów [-1,0], było ${JSON.stringify(remap.constraints)}`,
    );
  }),

  test("0.11 degradeXpbdFragments zabiera małe kawałki (składowe po niezerwanych więzach), statyczne zostają", async (p) => {
    // bosho-trash: „usuń gruz” zabiera też odłamki brył, nie tylko ziarna MPM.
    setParams(p);
    // Jedna bryła z zerwanym więzem: kawałek 3 cząstek (x 0..2) i kawałek 2 cząstek (x 5..6).
    spawnMesh(
      p,
      [mkParticle([0, 0]), mkParticle([1, 0]), mkParticle([2, 0]), mkParticle([5, 0]), mkParticle([6, 0])],
      [mkDistance(0, 1, 1), mkDistance(1, 2, 1), { ...mkDistance(2, 3, 3), broken: true }, mkDistance(3, 4, 1)],
    );
    // Mały, ale przypięty (statyczna cząstka) — nie jest gruzem.
    spawnMesh(p, [mkParticle([10, 0], { isStatic: true }), mkParticle([11, 0])], [mkDistance(0, 1, 1)]);
    const seen: { count: number; center: [number, number] }[] = [];
    const ok = await p.degradeXpbdFragments((f) => {
      seen.push({ count: f.count, center: f.center });
      return f.count <= 2;
    });
    assert(ok, "coś zabrał");
    assert(seen.length === 2, `kawałki bez statycznych: 2, było ${JSON.stringify(seen)}`);
    assert(seen.some((f) => f.count === 2 && Math.abs(f.center[0] - 5.5) < 1e-4), `kawałek 2 cząstek ze środkiem x 5.5: ${JSON.stringify(seen)}`);
    const xs = (await p.readParticlesBack()).filter((q) => q.mass > 0).map((q) => q.pos[0]).sort((a, b) => a - b);
    assert(JSON.stringify(xs) === "[0,1,2,10,11]", `zostały x ${JSON.stringify(xs)}`);
  }),

  // === Poziom 1 — pojedyncza cząstka w próżni ===
  test("1.1 cząstka w próżni trzyma pozycję (100 kroków)", async (p) => {
    setParams(p);
    spawnMesh(p, [mkParticle([3, 7])]);
    stepN(p, 100);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "1.1");
    assertPos(rb[0].pos, [3, 7], 1e-3, "pozycja po 100 krokach w próżni");
  }),

  test("1.2 cząstka isStatic nie rusza się (z grawitacją)", async (p) => {
    setParams(p);
    setGlobalForce(p, [0, -9.81]);
    spawnMesh(p, [mkParticle([0, 10], { isStatic: true })]);
    stepN(p, 60);
    const rb = await p.readParticlesBack();
    assertPos(rb[0].pos, [0, 10], 1e-3, "static + grawitacja");
  }),

  test("1.3 cząstka z prędkością → ruch jednostajny (próżnia)", async (p) => {
    // globalDamping = RETENCJA prędkości (integrate.wgsl: vel=(pos-prevPos)*globalDamping).
    // 1 = brak tłumienia (pełna inercja Verlet). 0 zabiłoby prędkość.
    setParams(p, { damping: 1 });
    const v: [number, number] = [0.1, 0];
    spawnMesh(p, [mkParticle([0, 0], { vel: v })]);
    stepN(p, 10);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "1.3");
    // Verlet inercja: przemieszczenie ~ v * N (tolerancja luźniejsza — zależy od integracji).
    assertPos(rb[0].pos, [v[0] * 10, 0], 0.05, "pozycja po ruchu jednostajnym");
  }),

  test("1.4 globalDamping < 1 wygasza prędkość monotonicznie", async (p) => {
    setParams(p, { damping: 0.5 });
    spawnMesh(p, [mkParticle([0, 0], { vel: [1, 0] })]);

    p.step(0.016, false);
    const rb1 = await p.readParticlesBack();
    p.step(0.016, false);
    const rb2 = await p.readParticlesBack();
    p.step(0.016, false);
    const rb3 = await p.readParticlesBack();

    assertFinite(rb3, "1.4");
    const dx1 = rb1[0].pos[0];
    const dx2 = rb2[0].pos[0] - rb1[0].pos[0];
    const dx3 = rb3[0].pos[0] - rb2[0].pos[0];
    assert(dx1 > 0 && dx2 > 0 && dx3 > 0, `cząstka powinna nadal iść w +X, dx=[${dx1},${dx2},${dx3}]`);
    assert(dx1 > dx2 && dx2 > dx3, `przyrosty powinny maleć, dx=[${dx1},${dx2},${dx3}]`);
    assertApprox(rb3[0].pos[1], 0, 1e-3, "brak dryfu w Y przy tłumieniu");
  }),

  test("1.5 step(dt) synchronizuje simulation.params.dt dla shaderów", async (p) => {
    spawnMesh(p, [mkParticle([0, 0])]);
    p.step(1 / 60, false);
    assertApprox(p.simulation.params.dt, 1 / 240, 1e-8, "dt substepu po Physics.step");
  }),

  // === Poziom 2 — cząstka + siła ===
  test("2.1 cząstka + grawitacja przyspiesza w dół", async (p) => {
    setParams(p, { damping: 1 }); // pełna inercja — grawitacja akumuluje prędkość (swobodny spadek)
    setGlobalForce(p, [0, -9.81]);
    const y0 = 20;
    spawnMesh(p, [mkParticle([0, y0])]);
    const n = 30;
    const dt = 0.016;
    stepN(p, n, dt);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "2.1");
    const y = rb[0].pos[1];
    assert(y < y0 - 0.3, `cząstka powinna spaść pod grawitacją, y=${y}`);
    assertApprox(rb[0].pos[0], 0, 1e-3, "brak dryfu w X przy pionowej grawitacji");
    // Zgrubne porównanie do swobodnego spadania s=½gt² (Verlet, tolerancja luźna).
    const t = n * dt;
    const expectedDrop = 0.5 * 9.81 * t * t;
    assertApprox(y0 - y, expectedDrop, expectedDrop * 0.4 + 0.2, "wielkość spadku vs ½gt²");
  }),

  test("2.2 grawitacja respektuje dolny world-bound", async (p) => {
    setParams(p, { damping: 1, worldBounds: [-10, 0, 10, 10] });
    setGlobalForce(p, [0, -9.81]);
    spawnMesh(p, [mkParticle([0, 2], { radius: 0.5 })]);
    stepN(p, 180);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "2.2");
    assert(rb[0].pos[1] >= 0.5 - 1e-3, `cząstka przeszła przez dolny bound, y=${rb[0].pos[1]}`);
    assertApprox(rb[0].pos[1], 0.5, 0.05, "cząstka osiada na dolnym boundzie z marginesem radius");
  }),

  test("2.3 force box działa tylko wewnątrz strefy", async (p) => {
    setParams(p, { damping: 1 });
    setForce(p, 0, { pos: [0, 0], size: [1, 1, 0, 0], force: [10, 0] });
    spawnMesh(p, [mkParticle([0.5, 0]), mkParticle([3, 0])]);
    stepN(p, 12);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "2.3");
    assert(rb[0].pos[0] > 0.55, `cząstka wewnątrz force box powinna ruszyć w +X, x=${rb[0].pos[0]}`);
    assertPos(rb[1].pos, [3, 0], 1e-3, "cząstka poza force box");
  }),

  test("2.4 force poziomy daje ruch poziomy bez dryfu Y", async (p) => {
    setParams(p, { damping: 1 });
    setForce(p, 0, { size: [1e4, 1e4, 0, 0], force: [8, 0] });
    spawnMesh(p, [mkParticle([0, 1])]);
    stepN(p, 20);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "2.4");
    assert(rb[0].pos[0] > 0.1, `force poziomy powinien przesunąć w +X, x=${rb[0].pos[0]}`);
    assertApprox(rb[0].pos[1], 1, 1e-3, "brak dryfu Y przy poziomej sile");
  }),

  test("2.5 dwie siły sumują się wektorowo", async (p) => {
    setParams(p, { damping: 1 });
    setForce(p, 0, { size: [1e4, 1e4, 0, 0], force: [6, 0] });
    setForce(p, 1, { size: [1e4, 1e4, 0, 0], force: [0, 4] });
    spawnMesh(p, [mkParticle([1, 1])]);
    stepN(p, 20);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "2.5");
    const dx = rb[0].pos[0] - 1;
    const dy = rb[0].pos[1] - 1;
    assert(dx > 0.1 && dy > 0.1, `obie składowe force powinny działać, delta=[${dx},${dy}]`);
    assertApprox(dx / dy, 6 / 4, 0.35, "proporcja przemieszczeń odpowiada sumie sił");
  }),

  // drive = serwo prędkości liczone na GPU z bieżącej prędkości cząstki (sterowanie postacią
  // bez opóźnienia readbacku). `force` to prędkość DOCELOWA.
  test("2.17 drive: cząstka dąży do prędkości docelowej i jej nie przestrzeliwuje", async (p) => {
    setParams(p, { damping: 1 });
    setForce(p, 0, { field: "drive", size: [1e4, 1e4, 0, 0], force: [5, 0], driveGain: 20 });
    spawnMesh(p, [mkParticle([0, 0])]);
    const vel = (q: S.Particle) => [(q.pos[0] - q.prevPos[0]) / 0.016, (q.pos[1] - q.prevPos[1]) / 0.016];
    let maxVx = 0;
    for (let i = 0; i < 6; i++) {
      stepN(p, 10);
      maxVx = Math.max(maxVx, vel((await p.readParticlesBack())[0]!)[0]!);
    }
    const [vx, vy] = vel((await p.readParticlesBack())[0]!);
    assertApprox(vx!, 5, 0.05, "vx po 60 krokach");
    assertApprox(vy!, 0, 1e-4, "vy (cel ma zerową składową pionową)");
    assert(maxVx <= 5 + 1e-3, `przestrzał celu: max vx=${maxVx.toFixed(4)}`);
  }),

  test("2.18 drive z driveMaxAccel rozpędza liniowo z zadanym przyspieszeniem", async (p) => {
    setParams(p, { damping: 1 });
    setForce(p, 0, { field: "drive", size: [1e4, 1e4, 0, 0], force: [10, 0], driveGain: 100, driveMaxAccel: 5 });
    spawnMesh(p, [mkParticle([0, 0])]);
    stepN(p, 30);
    const q = (await p.readParticlesBack())[0]!;
    assertApprox((q.pos[0] - q.prevPos[0]) / 0.016, 5 * 30 * 0.016, 0.05, "vx = a·t przy limicie");
  }),

  test("2.19 strefa z objectId działa tylko na cząstki tego obiektu", async (p) => {
    setParams(p, { damping: 1 });
    spawnMesh(p, [mkParticle([-2, 0])]);
    spawnMesh(p, [mkParticle([2, 0])]);
    const target = p.particles[0]!.objectId;
    assert(target !== p.particles[1]!.objectId, "dwa spawny powinny dostać różne objectId");
    setForce(p, 0, { size: [1e4, 1e4, 0, 0], force: [0, 3], objectId: target });
    stepN(p, 30);
    const rb = await p.readParticlesBack();
    assert(rb[0]!.pos[1] > 0.1, `cząstka obiektu ${target} powinna ruszyć w górę, y=${rb[0]!.pos[1]}`);
    assertApprox(rb[1]!.pos[1], 0, 1e-6, "cząstka innego obiektu stoi");
  }),

  test("2.20 ostatni slot strefy siły (SIMULATION_FORCES_LEN − 1) działa jak pierwszy", async (p) => {
    const n = S.SIMULATION_FORCES_LEN;
    assert(n >= 32, `SIMULATION_FORCES_LEN >= 32, było ${n}`);
    assert(p.simulation.forces.length === n, `simulation.forces.length == ${n}, było ${p.simulation.forces.length}`);
    setParams(p, { damping: 1 });
    spawnMesh(p, [mkParticle([0, 0])]);
    setForce(p, n - 1, { size: [1e4, 1e4, 0, 0], force: [0, 3] });
    stepN(p, 30);
    const rb = await p.readParticlesBack();
    assert(rb[0]!.pos[1] > 0.1, `siła z ostatniego slotu powinna ruszyć cząstkę w górę, y=${rb[0]!.pos[1]}`);
  }),

  test("2.13 force field=vortex wiruje wokół środka (nie dmucha)", async (p) => {
    setParams(p, { damping: 1 });
    // CCW (force.x >= 0). Cząstki po przeciwnych stronach środka muszą ruszyć w PRZECIWNE
    // strony Y — jednorodny "dmuch" pchnąłby obie tak samo (regresja sprzed fixu).
    setForce(p, 0, { field: "vortex", size: [1e4, 1e4, 0, 0], force: [5, 0] });
    spawnMesh(p, [mkParticle([2, 0]), mkParticle([-2, 0])]);
    stepN(p, 20);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "2.13");
    const dyR = rb[0].pos[1] - 0; // przy (2,0) tangent CCW = (0,+1)
    const dyL = rb[1].pos[1] - 0; // przy (-2,0) tangent CCW = (0,-1)
    assert(dyR > 0.05, `cząstka z prawej powinna iść w +Y (CCW), dy=${dyR}`);
    assert(dyL < -0.05, `cząstka z lewej powinna iść w -Y (CCW), dy=${dyL}`);
    // Dośrodkowa składowa nie może dominować: przemieszczenie głównie styczne.
    const dxR = Math.abs(rb[0].pos[0] - 2);
    assert(dxR < Math.abs(dyR) * 1.5, `ruch ma być głównie styczny, |dx|=${dxR} vs |dy|=${dyR}`);
  }),

  test("2.6 MPM cząstka z prędkością poziomą porusza się", async (p) => {
    setParams(p, { substeps: 1, worldBounds: [-10, -10, 10, 10] });
    p.spawnMpm([mkMpmParticle([0, 0], { vel: [1, 0], material: "water" })]);
    stepN(p, 20);
    const rb = await p.readMpmParticlesBack();
    assertFinite(rb, "2.6");
    assert(rb[0]!.pos[0] > 0.05, `MPM particle should move in +X, x=${rb[0]!.pos[0]}`);
    assertApprox(rb[0]!.pos[1], 0, 0.05, "MPM horizontal velocity should not drift in Y");
  }),

  test("2.6b MpmMaterial.maxSpeed przycina prędkość tylko swojego materiału", async (p) => {
    setParams(p, { substeps: 1, worldBounds: [-20, -20, 20, 20] });
    const index = (m: S.MpmType) => {
      const v = new DataView(new ArrayBuffer(1));
      S.serializeMpmType(m, v, 0);
      return v.getUint8(0);
    };
    const water = index("water");
    // Materiały nie wracają do domyślnych przy resecie między testami — przywracamy sami.
    const before = p.simulation.materials[water]!;
    p.simulation.materials[water] = { ...before, maxSpeed: 5 };
    p.markSimulationDirty();
    let rb: S.MpmParticle[];
    try {
      p.spawnMpm([
        mkMpmParticle([-10, 0], { vel: [40, 0], material: "water" }),
        mkMpmParticle([10, 0], { vel: [-40, 0], material: "oil" }),
      ]);
      stepN(p, 2);
      rb = await p.readMpmParticlesBack();
    } finally {
      p.simulation.materials[water] = before;
      p.markSimulationDirty();
    }
    assertFinite(rb, "2.6b");
    const speed = (q: S.MpmParticle) => Math.hypot(q.vel[0], q.vel[1]);
    const w = rb.find((q) => q.material === "water")!;
    const o = rb.find((q) => q.material === "oil")!;
    assert(speed(w) <= 5.01, `woda ograniczona do 5 wu/s, ma ${speed(w).toFixed(2)}`);
    assert(speed(o) > 30, `olej bez limitu leci dalej (${speed(o).toFixed(2)} wu/s)`);
  }),

  test("2.6c samotne ziarno sypkiego wraca do J = 1 (nie trzyma dawnego ściśnięcia)", async (p) => {
    // Ziarno raz ściśnięte (J 0.2) bez sąsiadów: dawniej J zostawało, a EOS wystrzeliwał je przy
    // następnym kontakcie. jRelaxationRate 2/s → po 2 s zostaje ~e^−4 różnicy.
    setParams(p, { substeps: 1, worldBounds: [-10, -10, 10, 10] });
    p.spawnMpm([mkMpmParticle([0, 0], { material: "gravel", J: 0.2, mass: 0.027, radius: 0.15 })]);
    stepN(p, 120);
    const rb = await p.readMpmParticlesBack();
    assertFinite(rb, "2.6c");
    assert(rb[0]!.J > 0.9, `J po 2 s: ${rb[0]!.J.toFixed(3)} (ma wrócić do ~1)`);
  }),

  test("2.7 MPM force zone porusza fluid w pionie", async (p) => {
    setParams(p, { substeps: 1, worldBounds: [-10, -10, 10, 10] });
    setForce(p, 0, {
      size: [1e4, 1e4, 0, 0],
      force: [0, -9.81],
      affectMpm: true,
      affectXpbd: false,
    });
    p.spawnMpm([mkMpmParticle([0, 4], { material: "water" })]);
    stepN(p, 30);
    const rb = await p.readMpmParticlesBack();
    assertFinite(rb, "2.7");
    assert(rb[0]!.pos[1] < 3.8, `MPM particle should fall under force zone, y=${rb[0]!.pos[1]}`);
    assertApprox(rb[0]!.pos[0], 0, 0.1, "MPM vertical force should not drift in X");
  }),

  test("2.8 blok MPM pod grawitacją zachowuje objętość", async (p) => {
    sandboxProfile(p);
    // Parametry odpowiadają loaderowi sandboxa: spacing=0.5, stała masa=0.0225.
    const spawnBlock = (shiftX: number) => {
      setParams(p, { worldBounds: [-10, 0, 10, 20] });
      setForce(p, 0, {
        force: [0, -9.81],
        size: [1e4, 1e4, 0, 0],
        affectMpm: true,
        affectXpbd: false,
      });
      const particles = [];
      for (let x = -1; x <= 1; x += 0.5) {
        for (let y = 3; y <= 5; y += 0.5) {
          particles.push(mkMpmParticle([x + shiftX, y], { mass: 0.0225, material: "water" }));
        }
      }
      p.spawnMpm(particles);
      return particles.length;
    };

    const shifts = [-0.027, -0.013, 0.013, 0.027];
    p.collectSpatialStats = true;
    const count = spawnBlock(shifts[0]!);
    p.step(0.016, false);
    const initialStats = await p.readP2gWorkgroupStats();
    assert(initialStats.shared > 0, `typowy blok MPM nie użył shared P2G: ${JSON.stringify(initialStats)}`);
    const activeCells = await p.readMpmActiveCellCount();
    assert(activeCells > 1 && activeCells <= count, `active MPM cells=${activeCells}`);
    const activeCellIds = await p.readMpmActiveCells();
    assert(activeCellIds.length === activeCells, "active cell list length mismatch");
    assert(
      activeCellIds.every((cell, index) => index === 0 || activeCellIds[index - 1]! < cell),
      "active cell list must be strictly ordered",
    );
    p.collectSpatialStats = false;

    // Bias sprawdzamy na ZESPOLE warunków początkowych, nie na jednym przebiegu. Rozlany blok
    // rozpada się na krople i chlupocze chaotycznie: który bok dostanie więcej wody, decyduje
    // numeryczny drobiazg (blok przesunięty o 0.013 wu dawał +0.95 zamiast −1.2), a rozlana
    // woda zostaje potem po tej stronie przez sekundy — jeden przebieg, nawet uśredniony po
    // czasie, mierzył fazę chaosu. Systematyczna asymetria (martwy pas przy jednej ścianie)
    // przesuwa średnią zespołu; chaotyczny rozdział się w niej znosi.
    const means: number[] = [];
    let minHeight = Infinity;
    for (const [i, shift] of shifts.entries()) {
      if (i > 0) {
        p.reset();
        spawnBlock(shift);
      }
      stepN(p, i === 0 ? 129 : 130);
      let sum = 0;
      let rb = await p.readMpmParticlesBack();
      for (let sample = 0; ; sample++) {
        assertFinite(rb, "2.8");
        sum += rb.reduce((acc, particle) => acc + particle.pos[0], 0) / rb.length;
        if (sample === 11) break;
        stepN(p, 10);
        rb = await p.readMpmParticlesBack();
      }
      means.push(sum / 12);
      const ys = rb.map((particle) => particle.pos[1]);
      minHeight = Math.min(minHeight, Math.max(...ys) - Math.min(...ys));
    }
    const bias = means.reduce((a, b) => a + b, 0) / means.length;
    console.log(`[TESTS] DIAG 2.8: średni centroidX per przesunięcie ${shifts.map((sh, i) => `${sh}→${means[i]!.toFixed(2)}`).join(", ")}; bias ${bias.toFixed(3)}`);
    assert(minHeight > 0.45, `blok MPM zapadł się do cienkiej linii, wysokość=${minHeight}`);
    assert(Math.abs(bias) < 0.5, `symetryczny blok MPM ma poziomy bias: średnia zespołu centroidX=${bias.toFixed(3)}`);
  }),

  test("2.8b shared P2G zachowuje masę dla 64 cząstek w jednej komórce", async (p) => {
    setParams(p, { substeps: 1, worldBounds: [-10, -10, 10, 10] });
    p.collectSpatialStats = true;
    const particles = Array.from({ length: 64 }, () =>
      mkMpmParticle([0, 0], { material: "water", mass: 0.01 }),
    );
    p.spawnMpm(particles);
    p.step(0.001, false);
    const rb = await p.readMpmParticlesBack();
    assertFinite(rb, "2.8b");
    const totalMass = rb.reduce((sum, particle) => sum + particle.mass, 0);
    assertApprox(totalMass, 0.64, 1e-4, "shared P2G total mass");
    assert(rb.every((particle) => Number.isFinite(particle.temp)), "shared P2G temperature is finite");
    const stats = await p.readP2gWorkgroupStats();
    assert(stats.total === 1, `shared P2G workgroups total=${stats.total}, oczekiwano 1`);
    assert(stats.shared === 1 && stats.fallback === 0, `shared P2G stats=${JSON.stringify(stats)}`);
    assert((await p.readMpmActiveCellCount()) === 1, "dense MPM block should occupy one base cell");
    p.collectSpatialStats = false;
  }),

  test("2.9 wypór MPM: metan wznosi się, tlen opada", async (p) => {
    setParams(p, { worldBounds: [-10, -10, 10, 10] });
    setForce(p, 0, {
      force: [0, -9.81],
      size: [100, 100, 0, 0],
      affectMpm: true,
      affectXpbd: false,
      buoyancy: true,
    });
    p.simulation.params.enableReactions = 0;
    p.markSimulationDirty();
    p.spawnMpm([
      mkMpmParticle([-3, 0], { material: "methane", mass: 0.05 }),
      mkMpmParticle([3, 0], { material: "oxygen", mass: 0.05 }),
    ]);
    stepN(p, 90);
    const rb = await p.readMpmParticlesBack();
    assertFinite(rb, "2.9");
    assert(rb[0]!.pos[1] > 0.2, `metan powinien wznieść się, y=${rb[0]!.pos[1]}`);
    assert(rb[1]!.pos[1] < -0.05, `tlen powinien opaść, y=${rb[1]!.pos[1]}`);
  }),

  test("2.16 cone (fan): nadmuch stożkowy od apexu z falloffem", async (p) => {
    setParams(p, { damping: 1 });
    // Apex (start strzałki) w (-4,0), dmuch +X, zasięg 8 (SDF circle(range) wokół apexu).
    setForce(p, 0, { field: "cone", force: [8, 0], pos: [-4, 0], shape: "circle", size: [8, 8, 0, 0] });
    spawnMesh(p, [
      mkParticle([-3, 0]), // tuż przy wentylatorze — najmocniejszy strumień
      mkParticle([3, 0]), // przy przedniej krawędzi — falloff, ale wciąż dmucha
      mkParticle([0, 1.5]), // z boku osi — rozpychana na zewnątrz stożka
    ]);
    stepN(p, 20);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "2.16");
    const dxBack = rb[0].pos[0] - -3;
    const dxFront = rb[1].pos[0] - 3;
    assert(dxBack > 0.1, `strumień przy apexie powinien pchać w +X, dx=${dxBack}`);
    assert(dxFront > 0.02, `przód strefy wciąż ma dmuchać (podłoga falloffu), dx=${dxFront}`);
    assert(dxFront < dxBack * 0.7, `falloff: przód słabiej niż tył, front=${dxFront} back=${dxBack}`);
    const dyLat = rb[2].pos[1] - 1.5;
    assert(dyLat > 0.01, `stożek rozpycha na zewnątrz osi (+Y dla cząstki nad osią), dy=${dyLat}`);
    assert(rb[2].pos[0] > 0.02, `boczna cząstka też płynie z wiatrem w +X, x=${rb[2].pos[0]}`);
  }),

  test("2.14 konwekcja Boussinesq: gorąca woda opada wolniej od zimnej", async (p) => {
    setParams(p, { worldBounds: [-10, -10, 10, 10] });
    setForce(p, 0, {
      force: [0, -9.81],
      size: [100, 100, 0, 0],
      affectMpm: true,
      affectXpbd: false,
      buoyancy: true,
    });
    p.simulation.params.enableReactions = 0;
    p.markSimulationDirty();
    // 80° (poniżej wrzenia): fluid_scale ≈ 0.91 vs 1.0 — gorąca spada wyraźnie wolniej.
    p.spawnMpm([
      mkMpmParticle([-3, 5], { material: "water", temp: 20 }),
      mkMpmParticle([3, 5], { material: "water", temp: 80 }),
    ]);
    stepN(p, 30);
    const rb = await p.readMpmParticlesBack();
    assertFinite(rb, "2.14");
    const dyCold = 5 - rb[0]!.pos[1];
    const dyHot = 5 - rb[1]!.pos[1];
    assert(dyCold > 0.3, `zimna woda powinna opadać, dy=${dyCold}`);
    assert(dyHot < dyCold * 0.97, `gorąca woda ma opadać wolniej, hot=${dyHot} cold=${dyCold}`);
    assert(dyHot > dyCold * 0.75, `konwekcja nie może zawiesić gorącej wody, hot=${dyHot} cold=${dyCold}`);
  }),

  test("2.10 gorąca mieszanina CH4/O2 podtrzymuje reakcję bez utraty masy", async (p) => {
    sandboxProfile(p);
    setParams(p, { worldBounds: [-10, -10, 10, 10] });
    p.simulation.params.enableReactions = 1;
    p.markSimulationDirty();
    const particles: S.MpmParticle[] = [];
    for (let i = 0; i < 24; i++) {
      const x = (i % 6) * 0.18 - 0.45;
      const y = Math.floor(i / 6) * 0.18 - 0.27;
      particles.push(mkMpmParticle([x, y], { material: i % 3 === 0 ? "methane" : "oxygen", mass: 0.05, temp: 700 }));
    }
    p.spawnMpm(particles);
    const initialMass = particles.reduce((sum, particle) => sum + particle.mass, 0);
    stepN(p, 120);
    const rb = await p.readMpmParticlesBack();
    assertFinite(rb, "2.10");
    assert(rb.some((particle) => particle.material === "steam" || particle.material === "co"), "hot CH4/O2 should produce steam or CO");
    const finalMass = rb.reduce((sum, particle) => sum + particle.mass, 0);
    assertApprox(finalMass, initialMass, 0.01, "combustion should conserve represented MPM mass");
  }),

  test("2.11 fluid odzyskuje objętość J po kompresji", async (p) => {
    setParams(p, { worldBounds: [-10, -10, 10, 10], jRelaxationRate: 2 });
    p.spawnMpm([mkMpmParticle([0, 0], { material: "water", mass: 0.05, J: 0.4 })]);
    stepN(p, 30);
    const rb = await p.readMpmParticlesBack();
    assertFinite(rb, "2.11");
    assert(rb[0]!.J > 0.55, `fluid powinien odzyskiwać objętość po kompresji, J=${rb[0]!.J}`);
  }),

  test("2.12 woda zużywa latentHeat na zamarzanie przy 0°C", async (p) => {
    setParams(p, { worldBounds: [-10, -10, 10, 10] });
    p.spawnMpm([mkMpmParticle([0, 0], { material: "water", mass: 0.05, temp: -20 })]);
    stepN(p, 1);
    const particle = (await p.readMpmParticlesBack())[0]!;
    assert(
      particle.solidFraction > 0 && particle.solidFraction < 1,
      `woda przy częściowym zamarznięciu powinna mieć 0<solidFraction<1, got ${particle.solidFraction}`,
    );
    assertApprox(particle.temp, 0, 0.25, "partially frozen water temperature plateau");
  }),

  test("2.12 MPM solid reaguje na shear zapisany w F", async (p) => {
    setParams(p, { worldBounds: [-10, -10, 10, 10] });
    const particles: S.MpmParticle[] = [];
    for (let x = -0.6; x <= 0.6; x += 0.3) {
      for (let y = -0.6; y <= 0.6; y += 0.3) {
        particles.push(mkMpmParticle([x, y], {
          material: "gravel",
          mass: 0.09 * S.DEFAULT_FLUID_MATERIALS.gravel.density,
          F0: [1, 0.2],
          F1: [0, 1],
        }));
      }
    }
    p.spawnMpm(particles);
    stepN(p, 20);
    const rb = await p.readMpmParticlesBack();
    assertFinite(rb, "2.10");
    const corotatedStrain = (particle: S.MpmParticle): number => {
      const [f00, f01] = particle.F0;
      const [f10, f11] = particle.F1;
      const len = Math.max(Math.hypot(f00 + f11, f10 - f01), 1e-8);
      const c = (f00 + f11) / len;
      const s = (f10 - f01) / len;
      return Math.hypot(f00 - c, f01 + s, f10 - s, f11 - c);
    };
    const avgShear = rb.reduce((sum, particle) => sum + corotatedStrain(particle), 0) / rb.length;
    assert(avgShear < 0.14, `shear w F nie został skorygowany/projektowany, avg=${avgShear}`);
  }),

  test("2.21 para stygnie do otoczenia (mpmAmbientCooling) i skrapla się w wodę; bez chłodzenia trzyma ciepło", async (p) => {
    // Ciepło tylko krążyło między cząstkami i bryłami: para zamknięta w jaskini trzymała 150 °C bez
    // końca i nigdy się nie skraplała. Stygnięcie Newtona do otoczenia ją studzi, zimna się skrapla.
    setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
    p.simulation.params.enableReactions = 1;
    p.simulation.params.mpmAmbientTemp = 20;
    p.simulation.params.mpmAmbientCooling = 0;
    p.markSimulationDirty();
    setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
    // Zamknięte pudło 4 × 4 przeciwnie do zegara — bryła na zewnątrz (solidSide 2).
    const corners: [number, number][] = [[-2, -2], [2, -2], [2, 2], [-2, 2]];
    const pts: S.Particle[] = [];
    for (let k = 0; k < 4; k++) {
      const [ax, ay] = corners[k]!;
      const [bx, by] = corners[(k + 1) % 4]!;
      for (let j = 0; j < 8; j++) pts.push(mkParticle([ax + ((bx - ax) * j) / 8, ay + ((by - ay) * j) / 8], { isStatic: true, radius: 0.05 }));
    }
    const n = pts.length;
    spawnMesh(p, pts, pts.map((_, i) => mkDistance(i, (i + 1) % n, 0.5, { isBoundary: true, solidSide: 2 })));
    const sp = 0.1;
    const steam: S.MpmParticle[] = [];
    for (let x = -1.2; x <= 1.2 + 1e-6; x += sp) {
      for (let y = -1.5; y <= 0.5 + 1e-6; y += sp) steam.push(mkMpmParticle([x, y], { material: "steam", mass: 0.62 * sp * sp, radius: sp / 2, temp: 150 }));
    }
    p.spawnMpm(steam);
    const avgTemp = (list: S.MpmParticle[]) => list.reduce((sum, q) => sum + q.temp, 0) / Math.max(1, list.length);
    stepN(p, 120);
    const hot = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    assertFinite(hot, "2.21 bez chłodzenia");
    const hotWater = hot.filter((q) => q.material === "water").length;
    assert(avgTemp(hot) > 130, `bez chłodzenia para nie powinna stygnąć: ${avgTemp(hot).toFixed(0)} °C`);
    assert(hotWater <= hot.length * 0.05, `bez chłodzenia gorąca para się skropliła: ${hotWater} z ${hot.length}`);
    p.simulation.params.mpmAmbientCooling = 2;
    p.markSimulationDirty();
    stepN(p, 400);
    const cooled = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    assertFinite(cooled, "2.21 z chłodzeniem");
    const water = cooled.filter((q) => q.material === "water");
    assert(cooled.length === hot.length, `zgubione cząstki: ${hot.length} → ${cooled.length}`);
    assert(
      water.length >= cooled.length * 0.8,
      `ostygła para powinna się skroplić: woda ${water.length} z ${cooled.length}, ${avgTemp(cooled).toFixed(0)} °C`,
    );
    assert(avgTemp(cooled) < 40, `para i woda nie ostygły do otoczenia: ${avgTemp(cooled).toFixed(0)} °C`);
    // Skroplona woda spływa na dno (kałuża ~0.75 wu nad poduszką siatki) i stoi. Rzadka para dokrapla
    // się jeszcze przez chwilę, więc pojedyncza kropla może akurat spadać — liczymy udział, nie maksimum.
    const upper = water.filter((q) => q.pos[1] > 0).length;
    const resting = water.filter((q) => Math.hypot(q.vel[0], q.vel[1]) < 1).length;
    assert(upper <= water.length * 0.03, `skroplona woda wisi w górnej połowie pudła: ${upper} z ${water.length}`);
    assert(resting >= water.length * 0.95, `skroplona woda się nie uspokoiła: stoi ${resting} z ${water.length}`);
  }),

  test("2.22 skroplona para nie wybija wody: w klatce przemiany cząstka zachowuje prędkość pary", async (p) => {
    sandboxProfile(p);
    // Skraplanie ustawiało wodzie J = 0.8 — 20% ściśnięcia, czyli przy gamma 7 ciśnienie ~3.8·bulk.
    // Świeża kropla i woda wokół dostawały po 10–90 wu/s, skroplona woda bryzgała jak dawniej para.
    // Teraz kropla zaczyna bez ciśnienia (J = 1) i bez afinicznego pola prędkości gazu.
    setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
    p.simulation.params.enableReactions = 1;
    p.simulation.params.mpmAmbientTemp = 20;
    p.simulation.params.mpmAmbientCooling = 2;
    p.markSimulationDirty();
    setForce(p, 0, { field: "gravity", force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true, buoyancy: true });
    const corners: [number, number][] = [[-2, -2], [2, -2], [2, 2], [-2, 2]];
    const pts: S.Particle[] = [];
    for (let k = 0; k < 4; k++) {
      const [ax, ay] = corners[k]!;
      const [bx, by] = corners[(k + 1) % 4]!;
      for (let j = 0; j < 8; j++) pts.push(mkParticle([ax + ((bx - ax) * j) / 8, ay + ((by - ay) * j) / 8], { isStatic: true, radius: 0.05 }));
    }
    const n = pts.length;
    spawnMesh(p, pts, pts.map((_, i) => mkDistance(i, (i + 1) % n, 0.5, { isBoundary: true, solidSide: 2 })));
    const sp = 0.1;
    const steam: S.MpmParticle[] = [];
    for (let x = -1.2; x <= 1.2 + 1e-6; x += sp) {
      for (let y = -1.5; y <= 0.5 + 1e-6; y += sp) steam.push(mkMpmParticle([x, y], { material: "steam", mass: 0.62 * sp * sp, radius: sp / 2, temp: 150 }));
    }
    p.spawnMpm(steam);
    // Odczyt co klatkę: Δv cząstki, która w tej klatce była parą, a jest wodą (sama zmiana wyporu
    // na grawitację to ~0.3 wu/s), i Δv wody, która już była wodą (sąsiedzi świeżej kropli).
    let prev = await p.readMpmParticlesBack();
    const kick: number[] = [];
    const waterDv: number[] = [];
    for (let f = 0; f < 320; f++) {
      stepN(p, 1);
      const rb = await p.readMpmParticlesBack();
      for (let i = 0; i < rb.length; i++) {
        const a = prev[i];
        const b = rb[i]!;
        if (!a || a.mass <= 0 || b.mass <= 0 || b.material !== "water") continue;
        const dv = Math.hypot(b.vel[0] - a.vel[0], b.vel[1] - a.vel[1]);
        if (a.material === "steam") kick.push(dv);
        else if (a.material === "water") waterDv.push(dv);
      }
      prev = rb;
    }
    assertFinite(prev.filter((q) => q.mass > 0), "2.22");
    const pct = (list: number[], k: number) => {
      const s = [...list].sort((x, y) => x - y);
      return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * k))]! : 0;
    };
    assert(kick.length >= steam.length * 0.7, `para się nie skropliła: ${kick.length} z ${steam.length}`);
    // Przed poprawką: p90 12.4, max 88, woda wokół p99.9 14 wu/s. Po: 1.6, 2.6 i 0.3.
    assert(pct(kick, 0.9) < 4, `świeża kropla dostaje kopa: Δv p90 ${pct(kick, 0.9).toFixed(2)} wu/s`);
    assert(pct(kick, 1) < 8, `świeża kropla dostaje kopa: Δv max ${pct(kick, 1).toFixed(2)} wu/s`);
    assert(pct(waterDv, 0.999) < 2, `skraplanie rozpycha wodę wokół: Δv p99.9 ${pct(waterDv, 0.999).toFixed(2)} wu/s`);
  }),

  test("2.23 strefa siły z maską materiałów: ssanie tylko wody ciągnie wodę, żwiru nie rusza", async (p) => {
    // Wąż w grze wsysał żwir i wylewał go jako wodę. Strefa (jak absorber) może dotyczyć tylko
    // jednego materiału MPM.
    setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
    const mt = new DataView(new ArrayBuffer(1));
    S.serializeMpmType("water", mt, 0);
    const water = mt.getUint8(0);
    const sp = 0.1;
    const blob = (cx: number, material: "water" | "gravel") => {
      const out: S.MpmParticle[] = [];
      for (let x = cx - 0.3; x <= cx + 0.3 + 1e-6; x += sp) for (let y = -0.3; y <= 0.3 + 1e-6; y += sp) {
        out.push(mkMpmParticle([x, y], { material, mass: sp * sp * (material === "water" ? 1 : S.DEFAULT_FLUID_MATERIALS.gravel.density), radius: sp / 2 }));
      }
      return out;
    };
    p.spawnMpm([...blob(-2, "water"), ...blob(2, "gravel")]);
    setForce(p, 0, { field: "radial", shape: "circle", size: [4, 4, 0, 0], pos: [0, 0], force: [60, 0], affectMpm: true, affectXpbd: false, filterMaterials: 1 << water });
    const meanX = (list: S.MpmParticle[], m: string) => {
      const sel = list.filter((q) => q.mass > 0 && q.material === m);
      return sel.reduce((s, q) => s + q.pos[0], 0) / Math.max(1, sel.length);
    };
    stepN(p, 30);
    const rb = await p.readMpmParticlesBack();
    assertFinite(rb, "2.23");
    const wx = meanX(rb, "water");
    const gx = meanX(rb, "gravel");
    assert(wx > -1.4, `woda powinna płynąć do środka ssania: średnie x ${wx.toFixed(2)} (start -2)`);
    assertApprox(gx, 2, 0.1, "żwir poza filtrem stoi");
  }),

  test("2.24 samotne krople i ziarna znikają po mpmIsolatedLifetime, zwarta woda zostaje; 0 = nic nie znika", async (p) => {
    sandboxProfile(p);
    // Pojedyncze cząstki MPM (krople po chlapnięciu, ziarna obok utwardzonej kupki) leżały na ziemi
    // na zawsze. Samotna (małe upakowanie w jądrze 3×3) po mpmIsolatedLifetime s znika.
    const scene = (lifetime: number) => {
      p.reset();
      setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
      setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
      p.simulation.params.mpmIsolatedLifetime = lifetime;
      p.markSimulationDirty();
      const pts: S.Particle[] = [];
      for (let x = -8; x <= 8 + 1e-6; x += 0.5) pts.push(mkParticle([x, 0], { isStatic: true, radius: 0.05 }));
      spawnMesh(p, pts, pts.slice(1).map((_, i) => mkDistance(i, i + 1, 0.5, { isBoundary: true, solidSide: 2 })));
      const sp = 0.1;
      const parts: S.MpmParticle[] = [];
      // Zwarty blok wody.
      for (let x = -4; x <= -2.8 + 1e-6; x += sp) for (let y = 0.4; y <= 1.0 + 1e-6; y += sp) parts.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
      const block = parts.length;
      // Samotne krople i ziarna, daleko od siebie.
      for (const x of [1, 2.5, 4, 5.5]) parts.push(mkMpmParticle([x, 0.3], { material: "water", mass: sp * sp, radius: sp / 2 }));
      for (const x of [-6, 7]) parts.push(mkMpmParticle([x, 0.3], { material: "gravel", mass: sp * sp * S.DEFAULT_FLUID_MATERIALS.gravel.density, radius: 0.08 }));
      p.spawnMpm(parts);
      return { block, lonely: parts.length - block };
    };
    // Po resecie bufor MPM zaczyna od zera: blok to pierwsze cząstki, samotne za nim (woda z bloku
    // rozlewa się po podłodze, więc położenie nie mówi, skąd cząstka jest).
    const alive = async (block: number) => {
      const rb = await p.readMpmParticlesBack();
      return {
        total: rb.filter((q) => q.mass > 0).length,
        inBlock: rb.slice(0, block).filter((q) => q.mass > 0).length,
      };
    };
    const on = scene(1);
    stepN(p, 120);
    const a = await alive(on.block);
    assert(a.inBlock === on.block, `zwarty blok wody nie powinien tracić cząstek: ${a.inBlock} z ${on.block}`);
    assert(a.total === on.block, `samotne krople i ziarna powinny zniknąć: zostało ${a.total - a.inBlock} z ${on.lonely}`);
    const off = scene(0);
    stepN(p, 120);
    const b = await alive(off.block);
    assert(b.total === off.block + off.lonely, `przy 0 nic nie znika: ${b.total} z ${off.block + off.lonely}`);
  }),

  test("2.25 metan płonie w powietrzu (mpmAmbientAir) bez cząstek tlenu: płomień od jednej gorącej cząstki idzie przez chmurę, gra dostaje zdarzenia", async (p) => {
    sandboxProfile(p);
    // Gra bez atmosfery z cząstek tlenu: spalanie bierze tlen z powietrza. Średnia temperatura węzła
    // rozmywała jedną gorącą cząstkę wśród zimnych — zapłon od sąsiada idzie po temp_max węzła.
    const scene = (air: number) => {
      p.reset();
      setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
      p.simulation.params.enableReactions = 1;
      p.simulation.params.mpmAmbientAir = air;
      p.simulation.params.mpmBurnRate = 10;
      p.markSimulationDirty();
      const sp = 0.1;
      const gas: S.MpmParticle[] = [];
      for (let x = -0.6; x <= 0.6 + 1e-6; x += sp) {
        for (let y = -0.6; y <= 0.6 + 1e-6; y += sp) gas.push(mkMpmParticle([x, y], { material: "methane", mass: 0.55 * sp * sp, radius: sp / 2 }));
      }
      gas[0]!.temp = 1000;
      p.spawnMpm(gas);
      return gas.length;
    };
    const methane = async () => (await p.readMpmParticlesBack()).filter((q) => q.mass > 0 && q.material === "methane").length;

    const total = scene(0);
    stepN(p, 60);
    assert((await methane()) === total, "bez powietrza i bez cząstek tlenu metan nie płonie");
    assert((await p.readCombustionEvents()).length === 0, "bez spalania nie ma zdarzeń");

    // 10 kroków (0.16 s): z zapłonem od temp_max zostaje kilka cząstek; od samej średniej węzła
    // chmura stała nietknięta ~20 kroków, aż rozprężanie ją rozrzedziło.
    scene(1);
    stepN(p, 10);
    const rb = await p.readMpmParticlesBack();
    assertFinite(rb, "2.25");
    const left = rb.filter((q) => q.mass > 0 && q.material === "methane").length;
    const burnt = total - left;
    assert(left <= total * 0.1, `płomień powinien szybko przejść przez gęstą chmurę: zostało ${left} z ${total}`);
    assert(rb.filter((q) => q.mass > 0).length === total, "spalanie zachowuje cząstki (przemiana w produkt)");
    const events = await p.readCombustionEvents();
    assert(events.length === burnt, `zdarzenie na każdą spaloną cząstkę: ${events.length} vs ${burnt}`);
    assert(events.every((e) => e.material === "methane" && e.mass > 0), "zdarzenia niosą paliwo i masę");
    assert(events.every((e) => Math.hypot(e.pos[0], e.pos[1]) < 4), "zdarzenia w miejscu chmury");

    // Udział pary w produktach: przy zapasie tlenu dochodzi do mpmMethaneSteamMax, reszta to dym.
    const share = async (steamMax: number) => {
      scene(1);
      p.simulation.params.mpmMethaneSteamMax = steamMax;
      p.markSimulationDirty();
      stepN(p, 20);
      const out = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
      return out.filter((q) => q.material === "steam" || q.material === "water").length / Math.max(1, out.filter((q) => q.material !== "methane").length);
    };
    const sandbox = await share(0.85);
    const smoky = await share(0.5);
    assert(sandbox > 0.7, `przy 0.85 produkty głównie para: ${sandbox.toFixed(2)}`);
    assert(smoky > 0.35 && smoky < 0.65, `przy 0.5 pół na pół para i dym: ${smoky.toFixed(2)}`);
  }),

  test("2.26 olej płonie tylko z dostępem do powietrza: zasypany żwirem nie, odkryty — z wierzchu w dym", async (p) => {
    // Plama gorącego oleju; nad nią żwir albo nic. Bez grawitacji, żeby warstwy stały w miejscu.
    const scene = (buried: boolean) => {
      p.reset();
      setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
      p.simulation.params.enableReactions = 1;
      p.simulation.params.mpmAmbientAir = 1;
      p.simulation.params.mpmOilBurnRate = 10;
      p.markSimulationDirty();
      const sp = 0.1;
      const parts: S.MpmParticle[] = [];
      for (let x = -1; x <= 1 + 1e-6; x += sp) {
        for (let y = 0; y <= 0.5 + 1e-6; y += sp) parts.push(mkMpmParticle([x, y], { material: "oil", mass: 0.9 * sp * sp, radius: sp / 2, temp: 300 }));
      }
      const oil = parts.length;
      if (buried) {
        for (let x = -1.5; x <= 1.5 + 1e-6; x += sp) {
          for (let y = 0.6; y <= 1.5 + 1e-6; y += sp) parts.push(mkMpmParticle([x, y], { material: "gravel", mass: S.DEFAULT_FLUID_MATERIALS.gravel.density * sp * sp, radius: sp / 2 }));
        }
      }
      p.spawnMpm(parts);
      return oil;
    };
    const burnt = async (oil: number) => {
      const rb = await p.readMpmParticlesBack();
      assertFinite(rb, "2.26");
      return rb.slice(0, oil).filter((q) => q.material !== "oil");
    };

    const oilBuried = scene(true);
    stepN(p, 30);
    const buried = await burnt(oilBuried);
    assert(buried.length === 0, `zasypany olej nie powinien płonąć: spłonęło ${buried.length} z ${oilBuried}`);

    const oilOpen = scene(false);
    stepN(p, 30);
    const open = await burnt(oilOpen);
    assert(open.length >= 5, `odkryty gorący olej powinien płonąć z wierzchu: spłonęło ${open.length} z ${oilOpen}`);
    const smoke = open.filter((q) => q.material === "co").length;
    assert(smoke >= open.length * 0.6, `olej spala się głównie w dym: ${smoke} z ${open.length}`);
    const events = await p.readCombustionEvents();
    assert(events.length === open.length && events.every((e) => e.material === "oil"), `zdarzenia spalenia oleju: ${events.length} vs ${open.length}`);
  }),

  test("2.26b trociny płoną jak olej (z wierzchu, w dym), tylko wolniej — mpmSplinterBurnRate", async (p) => {
    // Ta sama gorąca warstwa raz z oleju, raz z trocin; tempo trocin 0.3 tempa oleju. Leżące trociny
    // się nie ruszają, więc losują raz na krok (state.tick) — bez niego nie płonęły wcale.
    const scene = (material: "oil" | "splinter") => {
      p.reset();
      setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
      p.simulation.params.enableReactions = 1;
      p.simulation.params.mpmAmbientAir = 1;
      p.simulation.params.mpmOilBurnRate = 10;
      p.simulation.params.mpmSplinterBurnRate = 3;
      p.markSimulationDirty();
      const sp = 0.1;
      const density = material === "oil" ? 0.9 : S.DEFAULT_FLUID_MATERIALS.splinter.density;
      const parts: S.MpmParticle[] = [];
      for (let x = -2; x <= 2 + 1e-6; x += sp) {
        for (let y = 0; y <= 0.5 + 1e-6; y += sp) parts.push(mkMpmParticle([x, y], { material, mass: density * sp * sp, radius: sp / 2, temp: 300 }));
      }
      p.spawnMpm(parts);
      return parts.length;
    };
    const burnt = async (n: number, material: string) => {
      const rb = await p.readMpmParticlesBack();
      assertFinite(rb, "2.26b");
      return rb.slice(0, n).filter((q) => q.material !== material);
    };

    const nOil = scene("oil");
    stepN(p, 60);
    const oil = await burnt(nOil, "oil");

    const nWood = scene("splinter");
    stepN(p, 60);
    const wood = await burnt(nWood, "splinter");
    assert(wood.length >= 2, `gorące trociny z dostępem do powietrza powinny płonąć: spłonęło ${wood.length} z ${nWood}`);
    assert(wood.length < oil.length * 0.6, `trociny płoną wolniej niż olej: ${wood.length} vs ${oil.length}`);
    const smoke = wood.filter((q) => q.material === "co").length;
    assert(smoke >= wood.length * 0.6, `trociny spalają się głównie w dym: ${smoke} z ${wood.length}`);
    const events = await p.readCombustionEvents();
    assert(events.length === wood.length && events.every((e) => e.material === "splinter"), `zdarzenia spalenia trocin: ${events.length} vs ${wood.length}`);
  }),

  test("2.26c dym i para duszą ogień (mpmSmotherDensity): olej pod kocem dymu nie płonie, na wolnym powietrzu tak", async (p) => {
    // Ta sama gorąca warstwa oleju jak w 2.26b: bez duszenia, z duszeniem pod warstwą zimnego dymu
    // i z duszeniem bez dymu (własny dym pożaru na otwartym powietrzu nie może go zgasić).
    const scene = (smother: number, blanket: boolean) => {
      p.reset();
      setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
      p.simulation.params.enableReactions = 1;
      p.simulation.params.mpmAmbientAir = 1;
      p.simulation.params.mpmOilBurnRate = 10;
      p.simulation.params.mpmSmotherDensity = smother;
      p.markSimulationDirty();
      const sp = 0.1;
      const parts: S.MpmParticle[] = [];
      for (let x = -2; x <= 2 + 1e-6; x += sp) {
        for (let y = 0; y <= 0.5 + 1e-6; y += sp) parts.push(mkMpmParticle([x, y], { material: "oil", mass: 0.9 * sp * sp, radius: sp / 2, temp: 300 }));
      }
      const n = parts.length;
      if (blanket) {
        for (let x = -2.4; x <= 2.4 + 1e-6; x += sp) {
          for (let y = 0.6; y <= 1.6 + 1e-6; y += sp) parts.push(mkMpmParticle([x, y], { material: "co", mass: 0.97 * sp * sp, radius: sp / 2 }));
        }
      }
      p.spawnMpm(parts);
      return n;
    };
    const burnt = async (n: number) => {
      const rb = await p.readMpmParticlesBack();
      assertFinite(rb, "2.26c");
      return rb.slice(0, n).filter((q) => q.material !== "oil").length;
    };

    let n = scene(0, true);
    stepN(p, 60);
    const off = await burnt(n);
    n = scene(0.5, true);
    stepN(p, 60);
    const smothered = await burnt(n);
    n = scene(0.5, false);
    stepN(p, 60);
    const open = await burnt(n);
    assert(off >= 10, `bez duszenia olej pod dymem płonie: ${off}`);
    assert(smothered < off * 0.3, `pod kocem dymu olej powinien się dusić: ${smothered} vs ${off}`);
    assert(open >= off * 0.6, `na wolnym powietrzu własny dym nie gasi ognia: ${open} vs ${off}`);
  }),

  test("2.26d ciepło parowania (mpmBoilHeat): wrząca woda trzyma 100° i paruje stopniowo, bez niego od razu para", async (p) => {
    const scene = (boilHeat: number) => {
      p.reset();
      setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
      p.simulation.params.enableReactions = 1;
      p.simulation.params.mpmBoilHeat = boilHeat;
      p.markSimulationDirty();
      const sp = 0.1;
      const parts: S.MpmParticle[] = [];
      for (let x = -1; x <= 1 + 1e-6; x += sp) {
        for (let y = 0; y <= 0.5 + 1e-6; y += sp) parts.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2, temp: 130 }));
      }
      p.spawnMpm(parts);
      return parts.length;
    };
    const n = scene(0);
    stepN(p, 10);
    const instant = (await p.readMpmParticlesBack()).slice(0, n).filter((q) => q.material === "water").length;
    scene(2257);
    stepN(p, 10);
    const rb = await p.readMpmParticlesBack();
    assertFinite(rb, "2.26d");
    const water = rb.slice(0, n).filter((q) => q.material === "water");
    assert(instant === 0, `bez ciepła parowania woda 130° od razu paruje: zostało ${instant}`);
    // Nadwyżka 30° na 540° całej przemiany: paruje ~5%.
    assert(water.length > n * 0.8, `z ciepłem parowania większość zostaje wodą: ${water.length} z ${n}`);
    assert(water.length < n, `część wrze: ${water.length} z ${n}`);
    assert(water.every((q) => q.temp <= 100.5), `wrząca woda trzyma 100°: ${Math.max(...water.map((q) => q.temp)).toFixed(1)}`);
  }),

  test("2.26e mokre paliwo nie płonie (mpmQuenchWater): gorące trociny z wodą nie płoną i stygną do 100°, suche tak", async (p) => {
    const scene = (quench: number, wet: boolean) => {
      p.reset();
      setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
      p.simulation.params.enableReactions = 1;
      p.simulation.params.mpmAmbientAir = 1;
      p.simulation.params.mpmSplinterBurnRate = 3;
      p.simulation.params.mpmQuenchWater = quench;
      p.markSimulationDirty();
      const sp = 0.1;
      const wood: S.MpmParticle[] = [];
      const water: S.MpmParticle[] = [];
      for (let x = -2; x <= 2 + 1e-6; x += sp) {
        for (let y = 0; y <= 0.5 + 1e-6; y += sp) {
          // Mokre: co drugie miejsce w szachownicę woda zamiast trocin.
          const isWater = wet && Math.round(x / sp + y / sp) % 2 !== 0;
          (isWater ? water : wood).push(mkMpmParticle([x, y], { material: isWater ? "water" : "splinter", mass: (isWater ? 1 : 0.8) * sp * sp, radius: sp / 2, temp: isWater ? 20 : 300 }));
        }
      }
      p.spawnMpm([...wood, ...water]);
      return wood.length;
    };
    const burnt = async (n: number) => (await p.readMpmParticlesBack()).slice(0, n).filter((q) => q.material !== "splinter").length;
    let n = scene(0.15, false);
    stepN(p, 60);
    const dry = await burnt(n);
    n = scene(0, true);
    stepN(p, 60);
    const wetOff = await burnt(n);
    n = scene(0.15, true);
    stepN(p, 60);
    const rb = await p.readMpmParticlesBack();
    assertFinite(rb, "2.26e");
    const wood = rb.slice(0, n);
    const wetOn = wood.filter((q) => q.material !== "splinter").length;
    assert(dry >= 2, `suche gorące trociny płoną: ${dry}`);
    assert(wetOff >= 2, `bez mpmQuenchWater mokre też płoną: ${wetOff}`);
    assert(wetOn === 0, `mokre trociny nie płoną: spłonęło ${wetOn}`);
    // Pojedyncze ziarna na brzegu, z których woda odciekła albo wyparowała, mogą zostać cieplejsze.
    const cool = wood.filter((q) => q.temp <= 100.5).length;
    assert(cool >= n * 0.9, `mokre trociny stygną do 100°: ${cool} z ${n}`);
  }),

  test("2.26f spalone ziarno i skroplona para dostają promień płynu (mpmFluidRadius); 0 — promień bez zmian", async (p) => {
    // Trociny z rozpadu drewna mają promień ziarna (1.4 × mpmGrainSpacing ≈ 0.12): spalone w dym albo parę
    // zostawały z nim, a para skraplała się w wodę ~3× większą niż z rozlewu (mniam: wielkie krople po wybuchu
    // zapałek).
    const GRAIN = 0.12;
    const FLUID = 0.035;
    const burnScene = (fluidRadius: number) => {
      p.reset();
      setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
      p.simulation.params.enableReactions = 1;
      p.simulation.params.mpmAmbientAir = 1;
      p.simulation.params.mpmSplinterBurnRate = 3;
      p.simulation.params.mpmFluidRadius = fluidRadius;
      p.markSimulationDirty();
      const sp = 0.1;
      const wood: S.MpmParticle[] = [];
      for (let x = -2; x <= 2 + 1e-6; x += sp) {
        for (let y = 0; y <= 0.5 + 1e-6; y += sp) wood.push(mkMpmParticle([x, y], { material: "splinter", mass: 0.8 * sp * sp, radius: GRAIN, temp: 300 }));
      }
      p.spawnMpm(wood);
      return wood.length;
    };
    const burnt = async (n: number) => {
      const rb = await p.readMpmParticlesBack();
      assertFinite(rb, "2.26f spalanie");
      return rb.slice(0, n);
    };
    let n = burnScene(FLUID);
    stepN(p, 60);
    let rb = await burnt(n);
    const gas = rb.filter((q) => q.material !== "splinter");
    assert(gas.length >= 2, `gorące trociny płoną: ${gas.length}`);
    assert(gas.every((q) => Math.abs(q.radius - FLUID) < 1e-6), `spalone trociny z promieniem płynu: ${[...new Set(gas.map((q) => q.radius.toFixed(3)))].join(", ")}`);
    assert(rb.filter((q) => q.material === "splinter").every((q) => Math.abs(q.radius - GRAIN) < 1e-6), "niespalone trociny zostają z promieniem ziarna");
    n = burnScene(0);
    stepN(p, 60);
    rb = await burnt(n);
    const keep = rb.filter((q) => q.material !== "splinter");
    assert(keep.length >= 2 && keep.every((q) => Math.abs(q.radius - GRAIN) < 1e-6), `mpmFluidRadius 0: spalone zostają z promieniem ziarna (${keep.length})`);

    // Zimna gęsta para z promieniem ziarna skrapla się od razu (P_v ≫ P_sat przy 20°).
    p.reset();
    setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
    p.simulation.params.enableReactions = 1;
    p.simulation.params.mpmFluidRadius = FLUID;
    p.markSimulationDirty();
    const sp = 0.1;
    const steam: S.MpmParticle[] = [];
    for (let x = -1; x <= 1 + 1e-6; x += sp) {
      for (let y = -1; y <= 1 + 1e-6; y += sp) steam.push(mkMpmParticle([x, y], { material: "steam", mass: 0.62 * sp * sp, radius: GRAIN, temp: 20 }));
    }
    p.spawnMpm(steam);
    stepN(p, 20);
    const cond = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    assertFinite(cond, "2.26f skraplanie");
    const water = cond.filter((q) => q.material === "water");
    assert(water.length >= cond.length * 0.5, `zimna gęsta para się skrapla: ${water.length} z ${cond.length}`);
    assert(water.every((q) => Math.abs(q.radius - FLUID) < 1e-6), `skroplona woda z promieniem płynu: ${[...new Set(water.map((q) => q.radius.toFixed(3)))].join(", ")}`);
  }),

  test("2.27 dym (co) rozwiewa się przy mpmSmokeFade, przy 0 zostaje", async (p) => {
    const scene = (fade: number) => {
      p.reset();
      setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
      p.simulation.params.mpmSmokeFade = fade;
      p.markSimulationDirty();
      const sp = 0.1;
      const smoke: S.MpmParticle[] = [];
      for (let x = -0.5; x <= 0.5 + 1e-6; x += sp) {
        for (let y = -0.5; y <= 0.5 + 1e-6; y += sp) smoke.push(mkMpmParticle([x, y], { material: "co", mass: 0.97 * sp * sp, radius: sp / 2 }));
      }
      p.spawnMpm(smoke);
      return smoke.length;
    };
    const alive = async () => (await p.readMpmParticlesBack()).filter((q) => q.mass > 0).length;
    const n = scene(0);
    stepN(p, 60);
    assert((await alive()) === n, "przy mpmSmokeFade = 0 dym zostaje");
    scene(2);
    // ~1 s przy 2/s: zostaje e^-2 ≈ 14%.
    stepN(p, 60);
    const left = await alive();
    assert(left < n * 0.35 && left > 0, `dym powinien się rozwiewać stopniowo: zostało ${left} z ${n}`);
  }),

  test("2.28 płomień gaśnie (mpmFlameCooling): gaz 1500° stygnie poniżej 460° w 0.3 s, para 160° jak bez niego", async (p) => {
    // Gazowi J wraca do 1, więc gorący rozpycha się, póki jest gorący: produkty spalania stygły
    // do otoczenia sekundami i rozlatywały się na pół świata.
    const scene = (cooling: number) => {
      p.reset();
      setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
      p.simulation.params.enableReactions = 0;
      p.simulation.params.mpmFlameCooling = cooling;
      p.markSimulationDirty();
      p.spawnMpm([
        mkMpmParticle([-4, 0], { material: "co", mass: 0.01, radius: 0.05, temp: 1500 }),
        mkMpmParticle([4, 0], { material: "steam", mass: 0.01, radius: 0.05, temp: 160 }),
      ]);
    };
    scene(0);
    stepN(p, 20);
    const off = await p.readMpmParticlesBack();
    scene(3000);
    stepN(p, 20);
    const on = await p.readMpmParticlesBack();
    assertFinite(on, "2.28");
    assert(off[0]!.temp > 1000, `bez mpmFlameCooling gorący gaz stygnie powoli: ${off[0]!.temp.toFixed(0)}°`);
    assert(on[0]!.temp < 460, `płomień powinien zgasnąć w 0.3 s: ${on[0]!.temp.toFixed(0)}°`);
    assert(on[0]!.temp >= 199, `promieniowanie nie schodzi poniżej 200°: ${on[0]!.temp.toFixed(0)}°`);
    assertApprox(on[1]!.temp, off[1]!.temp, 0.5, "para poniżej 200° stygnie jak bez mpmFlameCooling");
  }),

  // === Poziom 3 — dwie cząstki + distance constraint ===
  test("3.1 distance na rest w spoczynku → trzyma pozycję (próżnia)", async (p) => {
    setParams(p);
    const a: [number, number] = [0, 0];
    const b: [number, number] = [0, 2];
    spawnMesh(p, [mkParticle(a), mkParticle(b)], [mkDistance(0, 1, 2)]);
    stepN(p, 50);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "3.1");
    assertPos(rb[0].pos, a, 2e-3, "cząstka A dryf");
    assertPos(rb[1].pos, b, 2e-3, "cząstka B dryf");
  }),

  test("3.2 distance ściśnięty → rozpycha się do rest", async (p) => {
    setParams(p, { constraintIterations: 8 });
    spawnMesh(p, [mkParticle([0, 0]), mkParticle([0, 1])], [mkDistance(0, 1, 2)]);
    stepN(p, 100);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "3.2");
    assertApprox(distance2(rb[0].pos, rb[1].pos), 2, 0.1, "odległość po rozepchnięciu do rest");
  }),

  test("3.3 distance rozciągnięty → ściąga się do rest", async (p) => {
    setParams(p, { constraintIterations: 8 });
    spawnMesh(p, [mkParticle([0, 0]), mkParticle([0, 3])], [mkDistance(0, 1, 2)]);
    stepN(p, 100);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "3.3");
    assertApprox(distance2(rb[0].pos, rb[1].pos), 2, 0.1, "odległość po ściągnięciu do rest");
  }),

  test("3.4 distance z jednym statycznym końcem → wolny koniec trzyma rest", async (p) => {
    setParams(p, { constraintIterations: 8 });
    spawnMesh(p, [mkParticle([0, 0], { isStatic: true }), mkParticle([0, 3])], [mkDistance(0, 1, 2)]);
    stepN(p, 100);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "3.4");
    assertPos(rb[0].pos, [0, 0], 1e-3, "statyczny koniec distance");
    assertApprox(distance2(rb[0].pos, rb[1].pos), 2, 0.1, "wolny koniec osiada w rest distance");
  }),

  test("3.5 compliance: sztywny distance koryguje mocniej niż miękki", async (p) => {
    setParams(p, { constraintIterations: 1 });
    spawnMesh(
      p,
      [mkParticle([0, 0]), mkParticle([0, 3]), mkParticle([10, 0]), mkParticle([10, 3])],
      [
        mkDistance(0, 1, 2, { compliance: 1e-8 }),
        mkDistance(2, 3, 2, { compliance: 1 }),
      ],
    );
    stepN(p, 10);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "3.5");
    const rigidErr = Math.abs(distance2(rb[0].pos, rb[1].pos) - 2);
    const softErr = Math.abs(distance2(rb[2].pos, rb[3].pos) - 2);
    assert(rigidErr < softErr, `sztywny constraint powinien być bliżej rest niż miękki, err=[${rigidErr},${softErr}]`);
  }),

  test("3.6 breakThreshold: zbyt rozciągnięty distance oznacza broken", async (p) => {
    setParams(p, { constraintIterations: 1 });
    spawnMesh(p, [mkParticle([0, 0]), mkParticle([0, 100])], [mkDistance(0, 1, 2, { breakThreshold: 1 })]);
    stepN(p, 1);
    const constraints = await p.readConstraintsBack();
    const c = constraints[0];
    if (c?.kind !== "distance_constraint") {
      throw new Error(`constraint powinien być distance_constraint, był ${c?.kind}`);
    }
    assert(c.broken === true, "distance powinien być oznaczony jako broken po przekroczeniu breakThreshold");
  }),

  test("3.6b bending pęka razem z zerwaną krawędzią ramienia", async (p) => {
    // Kąt nie zależy od długości ramion: bending przez zerwaną krawędź trzymałby oderwaną cząstkę „pod kątem”
    // z dowolnej odległości (słoik ze skorupy w bosho-trash — długie widmowe więzy przez pół kosza).
    // Bending bez progu (breakThreshold 0): pęka tylko z ramieniem.
    setParams(p, { constraintIterations: 1 });
    const bend: S.BendingConstraint = {
      kind: "bending_constraint",
      idxA: 0,
      idxB: 1,
      idxC: 2,
      restValue: Math.PI,
      originalRest: Math.PI,
      breakThreshold: 0,
      damage: 0,
      compliance: 1e-6,
      broken: false,
      lambda: 0,
    };
    spawnMesh(
      p,
      [mkParticle([-100, 0]), mkParticle([0, 0], { isStatic: true }), mkParticle([1, 0])],
      [mkDistance(0, 1, 1, { breakThreshold: 0.1 }), mkDistance(1, 2, 1), bend],
    );
    stepN(p, 3);
    const cs = await p.readConstraintsBack();
    assert(cs[0]?.kind === "distance_constraint" && cs[0].broken, "krawędź A–B powinna pęknąć");
    assert(cs[1]?.kind === "distance_constraint" && !cs[1].broken, "krawędź B–C cała");
    assert(cs[2]?.kind === "bending_constraint" && cs[2].broken, "bending A–B–C powinien pęknąć z krawędzią A–B");
  }),

  test("3.7 grawitacja + distance do statycznego punktu → długość zachowana", async (p) => {
    setParams(p, { damping: 1, constraintIterations: 8 });
    setGlobalForce(p, [0, -9.81]);
    spawnMesh(p, [mkParticle([0, 5], { isStatic: true }), mkParticle([0, 3])], [mkDistance(0, 1, 2)]);
    stepN(p, 120);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "3.7");
    assertPos(rb[0].pos, [0, 5], 1e-3, "statyczny punkt pod grawitacją");
    assertApprox(distance2(rb[0].pos, rb[1].pos), 2, 0.12, "distance trzyma długość pod grawitacją");
  }),

  test("3.8 dwa distance na wspólnej cząstce → obie długości trzymane", async (p) => {
    setParams(p, { damping: 0, constraintIterations: 16 });
    spawnMesh(
      p,
      [mkParticle([0, 0]), mkParticle([0, 1]), mkParticle([0, 2])],
      [mkDistance(0, 1, 2, { compliance: 1e-8 }), mkDistance(1, 2, 2, { compliance: 1e-8 })],
    );
    stepN(p, 40);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "3.8");
    assertApprox(distance2(rb[0].pos, rb[1].pos), 2, 0.08, "distance 0–1");
    assertApprox(distance2(rb[1].pos, rb[2].pos), 2, 0.08, "distance 1–2");
  }),

  // === Poziom 4 — struktury (repro kolapsu meshu) ===
  test("4.1 area trójkąta na rest → trzyma pole i pozycje", async (p) => {
    setParams(p, { constraintIterations: 8 });
    const p0: [number, number] = [0, 0];
    const p1: [number, number] = [2, 0];
    const p2: [number, number] = [1, 1.5];
    const area = triArea(p0, p1, p2);
    spawnMesh(p, [mkParticle(p0), mkParticle(p1), mkParticle(p2)], [mkArea(0, 1, 2, area)]);
    stepN(p, 100);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "4.1");
    assertApprox(triArea(rb[0].pos as [number, number], rb[1].pos as [number, number], rb[2].pos as [number, number]), area, 0.02, "pole area rest");
    assertPos(rb[0].pos, p0, 0.02, "area rest p0");
    assertPos(rb[1].pos, p1, 0.02, "area rest p1");
    assertPos(rb[2].pos, p2, 0.02, "area rest p2");
  }),

  test("4.2 trójkąt (3 distance + 1 area) w spoczynku → STABILNY", async (p) => {
    setParams(p, { constraintIterations: 8 });
    const p0: [number, number] = [0, 0];
    const p1: [number, number] = [2, 0];
    const p2: [number, number] = [1, 1.5];
    const d01 = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    const d12 = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    const d20 = Math.hypot(p0[0] - p2[0], p0[1] - p2[1]);
    const area = triArea(p0, p1, p2);
    spawnMesh(
      p,
      [mkParticle(p0), mkParticle(p1), mkParticle(p2)],
      [mkDistance(0, 1, d01), mkDistance(1, 2, d12), mkDistance(2, 0, d20), mkArea(0, 1, 2, area)],
    );
    stepN(p, 100);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "4.2");
    // Trójkąt ma się NIE zapaść — pozycje ~= początkowe (tolerancja luźna na drobny relaks).
    assertPos(rb[0].pos, p0, 0.1, "wierzchołek 0 (kolaps?)");
    assertPos(rb[1].pos, p1, 0.1, "wierzchołek 1 (kolaps?)");
    assertPos(rb[2].pos, p2, 0.1, "wierzchołek 2 (kolaps?)");
  }),

  test("4.3 area trójkąta zbyt mała → wraca do restArea", async (p) => {
    setParams(p, { constraintIterations: 8 });
    const restArea = 1.5;
    spawnMesh(p, [mkParticle([0, 0]), mkParticle([2, 0]), mkParticle([1, 0.5])], [mkArea(0, 1, 2, restArea)]);
    stepN(p, 100);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "4.3");
    const area = triArea(rb[0].pos as [number, number], rb[1].pos as [number, number], rb[2].pos as [number, number]);
    assertApprox(area, restArea, 0.12, "area constraint przywraca pole");
  }),

  test("4.4 mesh trójkąta + grawitacja → opada i zachowuje kształt", async (p) => {
    setParams(p, { damping: 1, constraintIterations: 8 });
    setGlobalForce(p, [0, -9.81]);
    const p0: [number, number] = [0, 20];
    const p1: [number, number] = [2, 20];
    const p2: [number, number] = [1, 21.5];
    const d01 = distance2(p0, p1);
    const d12 = distance2(p1, p2);
    const d20 = distance2(p2, p0);
    const area0 = triArea(p0, p1, p2);
    spawnMesh(
      p,
      [mkParticle(p0), mkParticle(p1), mkParticle(p2)],
      [mkDistance(0, 1, d01), mkDistance(1, 2, d12), mkDistance(2, 0, d20), mkArea(0, 1, 2, area0)],
    );
    stepN(p, 60);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "4.4");
    const centroidY0 = (p0[1] + p1[1] + p2[1]) / 3;
    const centroidY = (rb[0].pos[1] + rb[1].pos[1] + rb[2].pos[1]) / 3;
    assert(centroidY < centroidY0 - 0.5, `mesh powinien opaść pod grawitacją, centroidY=${centroidY}`);
    assertApprox(distance2(rb[0].pos, rb[1].pos), d01, 0.15, "mesh gravity d01");
    assertApprox(distance2(rb[1].pos, rb[2].pos), d12, 0.15, "mesh gravity d12");
    assertApprox(distance2(rb[2].pos, rb[0].pos), d20, 0.15, "mesh gravity d20");
    assertApprox(triArea(rb[0].pos as [number, number], rb[1].pos as [number, number], rb[2].pos as [number, number]), area0, 0.15, "mesh gravity area");
  }),

  // === Poziom 5 — kolizje ===
  test("5.3 mesh collision ujemna delta nie eksploduje", async (p) => {
    setParams(p, {
      damping: 1,
      constraintIterations: 1,
      collisionIterations: 1,
      worldBounds: [-20, -20, 20, 20],
    });

    spawnMesh(
      p,
      [
        mkParticle([0, -1], { radius: 0.5, material: "rock" }),
        mkParticle([0, 1], { radius: 0.5, material: "rock" }),
      ],
      [{ ...mkDistance(0, 1, 2), isBoundary: true }],
    );
    spawnMesh(p, [mkParticle([-0.2, 0], { radius: 0.5, material: "wood" })]);

    p.step(0.016, false);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.3");
    assert(
      Math.abs(rb[2]!.pos[0]) < 10,
      `mesh collision delta powinna być signed i mała, pos=${rb[2]!.pos}`,
    );
    assert(rb[2]!.pos[0] < -0.2, `cząstka powinna zostać wypchnięta w lewo, pos=${rb[2]!.pos}`);
  }),

  test("5.79 siatka kolizji z worldBounds: w długim pasie bryły przy x = 400 zderzają się jak przy x = 0, każda we własnych komórkach, a MPM stoi na krawędzi", async (p, device) => {
    // Świat jak bieżnia w redecathlonie: 1000 × 60 wu. Dawna siatka 64 × 64 na ±51.2 wrzucała wszystko
    // za x = 51.2 do skrajnej kolumny — kontakty działały, ale cały koniec bieżni był jedną komórką.
    const wb: [number, number, number, number] = [-500, -10, 500, 50];
    // Świat w ±51.2 (domyślne worldBounds) dostaje dokładnie dawną siatkę; za długi pas — przycięty w długiej osi.
    const def = collisionGridFor(S.SimulationParamsDefaults.worldBounds);
    assert(def.width === 64 && def.height === 64 && def.origin[0] === -51.2 && def.origin[1] === -51.2 && !def.clamped,
      `domyślna siatka ${def.width} × ${def.height} od (${def.origin}), oczekiwano 64 × 64 od -51.2`);
    const long = collisionGridFor([-5000, -10, 5000, 50]);
    assert(long.clamped && long.height === 64 && long.width * long.height <= S.ENGINE.COLLISION_GRID_SIZE && Math.abs(long.origin[0] + (long.width * 1.6) / 2) < 1e-6,
      `przycięty pas: ${long.width} × ${long.height} od ${long.origin[0]}`);
    const readGrid = async (): Promise<number[]> => {
      await device.queue.onSubmittedWorkDone();
      const staging = device.createBuffer({ size: S.SIZEOF_Spatials, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      try {
        const enc = device.createCommandEncoder();
        enc.copyBufferToBuffer(p.buffers.spatialsBuffer, 0, staging, 0, S.SIZEOF_Spatials);
        device.queue.submit([enc.finish()]);
        await staging.mapAsync(GPUMapMode.READ);
        return S.deserializeSpatials(new DataView(staging.getMappedRange()), 0).collision_grid;
      } finally {
        if (staging.mapState === "mapped") staging.unmap();
        staging.destroy();
      }
    };
    // Przy x = 400 f32 ma ~300× grubszą rozdzielczość niż przy zerze, więc odbicie (czułe na ułamki
    // penetracji) różni się o ~0.1 wu. Porównujemy to, co od niej nie zależy: czy bryły się nie minęły
    // i na jakiej wysokości bryła spoczęła na drugiej (w pionie rozdzielczość jest ta sama).
    const scene = async (cx: number) => {
      p.reset();
      setParams(p, { damping: 1, substeps: 2, collisionIterations: 2, worldBounds: wb });
      const spawn = (origin: [number, number], nx: number, ny: number, o: Parameters<typeof mkGridMesh>[4]) => {
        const m = mkGridMesh(origin, nx, ny, 0.5, { radius: 0.1, ...o });
        const first = p.particleCount;
        spawnMesh(p, m.particles, m.constraints, m.faces);
        return [first, first + m.particles.length] as const;
      };
      // Dwie bryły 1 × 1 wu lecą na siebie po ~3 wu/s (bez kontaktu minęłyby się o ~2 wu), wysoko nad resztą.
      const a = spawn([cx - 1.75, 20], 2, 2, { vel: [0.025, 0] });
      const b = spawn([cx + 0.75, 20], 2, 2, { vel: [-0.025, 0] });
      // Bryła 1 × 1 spada z 0.5 wu na nieruchomą płytę 6 × 0.5 (wierzch y = 0).
      spawn([cx - 3, -0.5], 12, 1, { isStatic: true });
      const drop = spawn([cx - 0.5, 0.5], 2, 2, {});
      setForce(p, 0, { force: [0, -9.81], size: [10, 4, 0, 0], pos: [cx, 0], affectXpbd: true });
      stepN(p, 150);
      const rb = await p.readParticlesBack();
      assertFinite(rb, `5.79 x=${cx}`);
      const xs = ([i, j]: readonly [number, number]) => rb.slice(i, j).map((q) => q.pos[0] - cx);
      return {
        aMax: Math.max(...xs(a)),
        bMin: Math.min(...xs(b)),
        dropY: Math.min(...rb.slice(drop[0], drop[1]).map((q) => q.pos[1])),
        dropX: Math.min(...xs(drop)),
        live: rb.filter((q) => q.mass > 0).length,
        grid: await readGrid(),
      };
    };

    const near = await scene(0);
    const far = await scene(400);
    const g = p.collisionGrid;
    assert(!g.clamped && g.width === 625 && g.height === 64, `siatka ${g.width} × ${g.height} (przycięta: ${g.clamped}), oczekiwano 625 × 64`);
    assertApprox(g.origin[0], -500, 1e-9, "początek siatki x");
    assertApprox(g.origin[1], -51.2, 1e-9, "początek siatki y (co najmniej dawne ±51.2)");
    const cellX = (x: number) => Math.min(g.width - 1, Math.max(0, Math.floor((x - g.origin[0]) / g.cellSize)));

    for (const [label, r] of [["x = 0", near], ["x = 400", far]] as const) {
      assert(r.aMax < r.bMin + 0.1, `${label}: bryły przeszły przez siebie (prawa krawędź A ${r.aMax.toFixed(3)}, lewa B ${r.bMin.toFixed(3)})`);
      // Spoczywa na płycie: dół bryły ≈ wierzch płyty + 2 promienie (0.2).
      assert(r.dropY > 0.1 && r.dropY < 0.3, `${label}: bryła nie leży na płycie, dół y=${r.dropY.toFixed(3)}`);
    }
    assertApprox(far.dropY, near.dropY, 0.01, "x = 400 vs x = 0: wysokość bryły na płycie");
    // Przy zerze bryła pełznie ~0.03 wu w bok (asymetria przekątnych mkGridMesh), przy x = 400 ten ruch
    // ginie poniżej rozdzielczości f32 — tolerancja na to, nie na zjazd.
    assertApprox(far.dropX, near.dropX, 0.1, "x = 400 vs x = 0: bryła na płycie nie zjeżdża w bok");

    // Siatka na GPU: wszystko przy x ≈ 400 leży w kolumnach wokół 562, nie w skrajnej (624).
    const count = (grid: number[], x0: number, x1: number) => {
      let n = 0;
      for (let cy = 0; cy < g.height; cy++) for (let cx = x0; cx <= x1; cx++) n += grid[cx + cy * g.width]! >>> 16;
      return n;
    };
    const lo = cellX(396);
    const hi = cellX(404);
    assert(hi - lo >= 4 && hi < g.width - 1, `kolumny sceny przy x = 400: ${lo}..${hi} z ${g.width}`);
    assert(count(far.grid, lo, hi) === far.live, `w kolumnach ${lo}..${hi} ${count(far.grid, lo, hi)} cząstek, oczekiwano ${far.live}`);
    assert(count(far.grid, g.width - 1, g.width - 1) === 0, "skrajna kolumna siatki powinna być pusta");

    // MPM też szuka krawędzi XPBD w tej siatce (grid solve, G2P, CCD): woda przy x = 30 (domena MPM
    // ma 128 wu wokół środka) stoi na statycznej krawędzi, a bez kontaktu z MPM przez nią spada.
    for (const collidesWithMpm of [true, false]) {
      p.reset();
      setParams(p, { worldBounds: wb });
      setForce(p, 0, { force: [0, -9.81], size: [2000, 200, 0, 0], affectMpm: true, affectXpbd: false });
      const edge = { ...mkDistance(0, 1, 6, { compliance: 1e-8, breakThreshold: 0 }), isBoundary: true, collidesWithMpm } as S.Constraint;
      spawnMesh(p, [mkParticle([27, 0], { isStatic: true, radius: 0.2 }), mkParticle([33, 0], { isStatic: true, radius: 0.2 })], [edge]);
      p.spawnMpm([mkMpmParticle([30, 2], { material: "water", mass: 0.09 })]);
      stepN(p, 180);
      const y = (await p.readMpmParticlesBack())[0]!.pos[1];
      if (collidesWithMpm) assert(y > -0.1, `MPM przy x = 30 przeszło przez krawędź XPBD, y=${y}`);
      else assert(y < -1, `krawędź bez collidesWithMpm zatrzymała MPM przy x = 30, y=${y}`);
    }
  }),

  test("5.4 MPM nie przenika przez statyczną krawędź XPBD", async (p) => {
    setParams(p, { worldBounds: [-10, -10, 10, 10] });
    setForce(p, 0, {
      force: [0, -9.81],
      size: [100, 100, 0, 0],
      affectMpm: true,
      affectXpbd: false,
    });
    const boundary = {
      ...mkDistance(0, 1, 6, { compliance: 1e-8, breakThreshold: 0 }),
      isBoundary: true,
    } as S.Constraint;
    spawnMesh(p, [
      mkParticle([-3, 0], { isStatic: true, radius: 0.2 }),
      mkParticle([3, 0], { isStatic: true, radius: 0.2 }),
    ], [boundary]);
    p.spawnMpm([mkMpmParticle([0, 2], { material: "water", mass: 0.09 })]);
    stepN(p, 180);
    const rb = await p.readMpmParticlesBack();
    assertFinite(rb, "5.4");
    assert(rb[0]!.pos[1] > -0.1, `MPM przeszło przez krawędź XPBD, y=${rb[0]!.pos[1]}`);
  }),

  test("5.4b collidesWithMpm=false wyłącza kontakt krawędzi z MPM", async (p) => {
    setParams(p, { worldBounds: [-10, -10, 10, 10] });
    setForce(p, 0, {
      force: [0, -9.81],
      size: [100, 100, 0, 0],
      affectMpm: true,
      affectXpbd: false,
    });
    const boundary = {
      ...mkDistance(0, 1, 6, { compliance: 1e-8, breakThreshold: 0 }),
      isBoundary: true,
      collidesWithMpm: false,
    } as S.Constraint;
    spawnMesh(p, [
      mkParticle([-3, 0], { isStatic: true, radius: 0.2 }),
      mkParticle([3, 0], { isStatic: true, radius: 0.2 }),
    ], [boundary]);
    p.spawnMpm([mkMpmParticle([0, 2], { material: "water", mass: 0.09 })]);
    // Asercja na MINIMUM trajektorii: feature = przelot przez wyłączoną krawędź. Samotna
    // cząstka MPM potrafi się później skatapultować z dna (impact → J↓ → EOS overshoot,
    // znany brak — patrz ROADMAP "known issues"), więc pozycja KOŃCOWA bywa nad progiem.
    let minY = Infinity;
    for (let s = 0; s < 6; s++) {
      stepN(p, 30);
      const probe = await p.readMpmParticlesBack();
      assertFinite(probe, "5.4b");
      minY = Math.min(minY, probe[0]!.pos[1]);
    }
    assert(minY < -0.5, `MPM powinno przejść przez wyłączoną krawędź (min y=${minY})`);
  }),

  test("5.4c szybka cząstka MPM nie tuneluje przez granicę XPBD", async (p) => {
    sandboxProfile(p);
    setParams(p, { worldBounds: [-10, -10, 10, 10] });
    const boundary = {
      ...mkDistance(0, 1, 6, { compliance: 1e-8, breakThreshold: 0 }),
      isBoundary: true,
    } as S.Constraint;
    spawnMesh(p, [
      mkParticle([-3, 0], { isStatic: true, radius: 0.15 }),
      mkParticle([3, 0], { isStatic: true, radius: 0.15 }),
    ], [boundary]);
    p.spawnMpm([mkMpmParticle([0, 2], { material: "water", mass: 0.01, radius: 0.1, vel: [0, -300] })]);
    p.step(0.016, false);
    const rb = await p.readMpmParticlesBack();
    assertFinite(rb, "5.4c");
    assert(rb[0]!.pos[1] > 0, `szybkie MPM przeszło przez krawędź XPBD, y=${rb[0]!.pos[1]}`);
    assert(rb[0]!.vel[1] >= -1e-3, `kontakt CCD nie zatrzymał prędkości normalnej, vy=${rb[0]!.vel[1]}`);
  }),

  test("5.4d zbiornik XPBD uczestniczy w grid solve bez trwałego prądu przy ścianach", async (p) => {
    setParams(p, { worldBounds: [-12, -6, 12, 16], substeps: 4 });
    setForce(p, 0, {
      force: [0, -9.81],
      size: [100, 100, 0, 0],
      affectMpm: true,
      affectXpbd: false,
    });
    // Real mesh boundaries are resampled at roughly particle spacing. Keep the same
    // topology here because the constraint spatial hash indexes segment midpoints.
    const boundaryPoints: [number, number][] = [];
    for (let x = -5; x < 5; x += 0.5) boundaryPoints.push([x, 0]);
    for (let y = 0; y < 8; y += 0.5) boundaryPoints.push([5, y]);
    for (let x = 5; x > -5; x -= 0.5) boundaryPoints.push([x, 8]);
    for (let y = 8; y > 0; y -= 0.5) boundaryPoints.push([-5, y]);
    const edges = boundaryPoints.map((a, i) => {
      const b = boundaryPoints[(i + 1) % boundaryPoints.length]!;
      return {
        ...mkDistance(i, (i + 1) % boundaryPoints.length, Math.hypot(b[0] - a[0], b[1] - a[1])),
        isBoundary: true,
      } as S.Constraint;
    });
    spawnMesh(p, boundaryPoints.map((pos) => mkParticle(pos, { isStatic: true, radius: 0.2 })), edges);

    const fluid: S.MpmParticle[] = [];
    for (let x = -4.5; x <= 4.5; x += 0.5) {
      for (let y = 0.5; y <= 5.5; y += 0.5) {
        fluid.push(mkMpmParticle([x, y], { material: "water", mass: 0.25, radius: 0.5 }));
      }
    }
    p.spawnMpm(fluid);
    stepN(p, 600);
    const rb = await p.readMpmParticlesBack();
    assertFinite(rb, "5.4d");
    const escaped = rb.filter((q) => q.pos[0] < -5.1 || q.pos[0] > 5.1 || q.pos[1] < -0.1).length;
    const side = rb.filter((q) => Math.abs(q.pos[0]) > 4.0);
    const sideMeanVy = side.length ? side.reduce((sum, q) => sum + q.vel[1], 0) / side.length : 0;
    const sideMeanSpeed = side.length
      ? side.reduce((sum, q) => sum + Math.hypot(q.vel[0], q.vel[1]), 0) / side.length
      : 0;
    assert(escaped === 0, `cząstki opuściły zbiornik XPBD: ${escaped}`);
    assert(
      Math.abs(sideMeanVy) < 0.3 && sideMeanSpeed < 0.45,
      `trwały prąd przy krawędzi XPBD: meanVy=${sideMeanVy.toFixed(3)}, meanSpeed=${sideMeanSpeed.toFixed(3)}`,
    );
  }),

  test("5.4e woda nie przecieka przez ostre kąty konturu (wcięcie i kolec) bez trójkątów", async (p) => {
    setParams(p, { worldBounds: [-8, -6, 8, 10], substeps: 4 });
    setForce(p, 0, {
      force: [0, -9.81],
      size: [100, 100, 0, 0],
      affectMpm: true,
      affectXpbd: false,
    });
    // Jak kontur „outline" z sandboksa: wierzchołki tylko w narożnikach (długie krawędzie),
    // malutkie cząstki, brak trójkątów (krawędzie dwustronne). Dno z wcięciem 21° w dół
    // i kolcem 19° w górę, zamknięte pokrywą.
    const outline: [number, number][] = [
      [-3, 4], [-3, 0], [-1.2, 0], [-0.9, -1.6], [-0.6, 0], [0.6, 0], [0.9, 1.8], [1.2, 0], [3, 0], [3, 4],
    ];
    const edges = outline.map((a, i) => {
      const b = outline[(i + 1) % outline.length]!;
      return { ...mkDistance(i, (i + 1) % outline.length, Math.hypot(b[0] - a[0], b[1] - a[1])), isBoundary: true } as S.Constraint;
    });
    spawnMesh(p, outline.map((pos) => mkParticle(pos, { isStatic: true, radius: 0.021 })), edges);
    const inside = (x: number, y: number) => {
      let c = false;
      for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) {
        const [xi, yi] = outline[i]!;
        const [xj, yj] = outline[j]!;
        if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
      }
      return c;
    };
    const fluid: S.MpmParticle[] = [];
    const sp = 0.2;
    for (let x = -2.8; x <= 2.8; x += sp) {
      for (let y = 0.25; y <= 2.6; y += sp) {
        if (inside(x, y) && Math.abs(x - 0.9) > 0.5) fluid.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
      }
    }
    p.spawnMpm(fluid);
    let worst: S.MpmParticle[] = [];
    for (let k = 0; k < 6; k++) {
      stepN(p, 100);
      const rb = await p.readMpmParticlesBack();
      assertFinite(rb, "5.4e");
      const out = rb.filter((q) => q.mass > 0 && !inside(q.pos[0], q.pos[1]));
      if (out.length > worst.length) worst = out;
    }
    const where = worst.slice(0, 4).map((q) => `(${q.pos[0].toFixed(2)}, ${q.pos[1].toFixed(2)})`).join(" ");
    assert(worst.length === 0, `woda wyciekła przez kontur: ${worst.length} z ${fluid.length} cząstek poza zbiornikiem ${where}`);
  }),

  test("5.4f drobna siatka MPM (mpmCellSize 0.25): woda rozlewa się bliżej ścian zbiornika, bez wybuchu", async (p) => {
    // Gra w małej skali (zbiornik 3 wu) przy komórce 0.5 dostawała „poduszkę": grid solve trzyma
    // węzły ~komórkę od krawędzi, więc woda stała z dala od ścian. Ta sama scena przy 0.5 i 0.25.
    const run = async (cell: number) => {
      p.reset();
      p.mpmCellSize = cell;
      setParams(p, { worldBounds: [-8, -6, 8, 10], substeps: 4 });
      // Sama woda: parowanie losowo robi z kilku cząstek parę, która psuje profil tafli (gaz: 5.4g).
      p.simulation.params.mpmEvaporationRate = 0;
      setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: false });
      const outline: [number, number][] = [[-1.5, 2.5], [-1.5, 0], [1.5, 0], [1.5, 2.5]];
      const edges = outline.slice(0, -1).map((a, i) => {
        const b = outline[i + 1]!;
        return { ...mkDistance(i, i + 1, Math.hypot(b[0] - a[0], b[1] - a[1])), isBoundary: true } as S.Constraint;
      });
      spawnMesh(p, outline.map((pos) => mkParticle(pos, { isStatic: true, radius: 0.05 })), edges);
      const sp = 0.1;
      const fluid: S.MpmParticle[] = [];
      for (let x = -0.7; x <= 0.7; x += sp) {
        for (let y = 0.3; y <= 1.3; y += sp) fluid.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
      }
      p.spawnMpm(fluid);
      stepN(p, 400);
      const rb = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
      assertFinite(rb, `5.4f (${cell})`);
      const speed = Math.max(...rb.map((q) => Math.hypot(q.vel[0], q.vel[1])));
      const outside = rb.filter((q) => Math.abs(q.pos[0]) > 1.5 || q.pos[1] < 0).length;
      // Profil tafli: najwyższa cząstka w 12 pasach po 0.25 wu. Wypełniony pas = tafla ponad
      // połową mediany (pojedyncza cząstka przy ścianie się nie liczy).
      const prof: number[] = [];
      for (let k = 0; k < 12; k++) {
        const x0 = -1.5 + k * 0.25;
        const ys = rb.filter((q) => q.pos[0] >= x0 && q.pos[0] < x0 + 0.25).map((q) => q.pos[1]);
        prof.push(ys.length ? Math.max(...ys) : 0);
      }
      const median = [...prof].sort((a, b) => a - b)[6]!;
      const filled = prof.filter((h) => h > median * 0.5).length;
      const inner = prof.filter((h) => h > median * 0.5).slice(1, -1);
      const bumpiness = Math.max(...inner) - Math.min(...inner);
      // Odstęp wody od dalszej ze ścian (poduszka siatki).
      const xs = rb.map((q) => q.pos[0]);
      const wallGap = Math.max(1.5 + Math.min(...xs), 1.5 - Math.max(...xs));
      return { n: rb.length, spawned: fluid.length, speed, outside, filled, wallGap, bumpiness, prof: prof.map((h) => h.toFixed(2)).join(" ") };
    };
    try {
      const coarse = await run(0.5);
      const fine = await run(0.25);
      const info = `0.5: ${JSON.stringify(coarse)} · 0.25: ${JSON.stringify(fine)}`;
      assert(fine.n === fine.spawned && fine.outside === 0, `woda zginęła albo uciekła ze zbiornika: ${info}`);
      assert(fine.speed < 1, `woda przy drobnej siatce nie uspokoiła się (wybuch/drganie): ${info}`);
      assert(fine.filled >= 10, `drobna siatka nie rozlała wody po zbiorniku (pasy z wodą z 12): ${info}`);
      assert(fine.wallGap < 0.5 * coarse.wallGap, `drobna siatka nie zbliżyła wody do ścian: ${info}`);
      assert(fine.bumpiness < 0.2, `tafla przy drobnej siatce nie jest płaska: ${info}`);
    } finally {
      p.mpmCellSize = 0.5;
    }
  }),

  // Szum gazu (mpmGasJitter) zmienia prędkość po adwekcji. CCD odtwarzało początek toru z pos − vel·dt, więc
  // przy ściance wypadał po jej drugiej stronie: po 150 krokach na zewnątrz było ~50 z 170 cząstek.
  test("5.4g gaz nie ucieka z zamkniętego pudła z samych krawędzi (szum gazu nie myli CCD)", async (p) => {
    for (const material of ["steam", "methane"] as const) {
      const spawned = closedGasBox(p, material);
      p.simulation.params.mpmAmbientCooling = 0; // para zostaje parą
      for (let k = 1; k <= 3; k++) {
        stepN(p, 50);
        const rb = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
        assertFinite(rb, `5.4g ${material}`);
        const outside = rb.filter(outsideGasBox).length;
        assert(rb.length === spawned && outside === 0, `${material} po ${k * 50} krokach: ${outside} z ${spawned} cząstek poza pudłem, zostało ${rb.length}`);
      }
    }
  }),

  // Dwa przebiegi porównujemy z tolerancją, nie co do bitu: ten sam mpmG2p z tych samych danych zaokrągla czasem
  // ostatni bit inaczej (prawdopodobnie sterownik GPU podmienia w tle skompilowany shader), a ruch gazu to
  // rozdmuchuje. Drugi przebieg zaczyna przesunięty o 1e-6, więc taka różnica jest w teście zawsze. Progi z 14 startów: po 200 krokach 36–40 cząstek
  // wody, po 600 wszystkie, średnia wysokość 0.45–0.47, temperatura 50.4–51.1°.
  test("5.4h para zamknięta w pudle stygnie i skrapla się na dno: nic nie ucieka, drobne zaburzenie nie zmienia wyniku", async (p) => {
    const run = async (shift: number) => {
      const spawned = closedGasBox(p, "steam", shift);
      const read = async (steps: number) => {
        stepN(p, steps);
        const rb = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
        assertFinite(rb, "5.4h");
        const outside = rb.filter(outsideGasBox).length;
        assert(rb.length === spawned && outside === 0, `para: ${outside} z ${spawned} cząstek poza pudłem, zostało ${rb.length}`);
        const mean = (f: (q: S.MpmParticle) => number) => rb.reduce((sum, q) => sum + f(q), 0) / rb.length;
        return { water: rb.filter((q) => q.material === "water").length, y: mean((q) => q.pos[1]), temp: mean((q) => q.temp) };
      };
      return { spawned, early: await read(200), late: await read(400) };
    };
    const a = await run(0);
    const b = await run(1e-6);
    const info = JSON.stringify([a, b]);
    for (const r of [a, b]) {
      assert(r.early.water > 15 && r.early.water < 70, `po 200 krokach powinna skroplić się część pary: ${info}`);
      assert(r.late.water === r.spawned, `po 600 krokach cała para powinna być wodą: ${info}`);
      assert(r.late.y < 0.6, `woda ze skroplonej pary powinna leżeć na dnie: ${info}`);
    }
    assert(Math.abs(a.early.water - b.early.water) <= 10, `liczba skroplonych cząstek zależy od drobnego zaburzenia: ${info}`);
    assertApprox(b.late.y, a.late.y, 0.05, `wysokość wody zależy od drobnego zaburzenia: ${info}`);
    assertApprox(b.late.temp, a.late.temp, 2, `temperatura zależy od drobnego zaburzenia: ${info}`);
  }),

  // Odplątywanie (resolvePenetrations): cząstka w środku cudzej bryły wychodzi najbliższym brzegiem.
  // Bez tego kontakt punkt–odcinek nie widział jej głębiej niż promień kontaktu, a płytko za
  // krawędzią pchał ją od najbliższego punktu — w głąb.
  test("5.9 cząstka zespawnowana w środku bryły wychodzi najbliższym brzegiem, bez wystrzału", async (p) => {
    setParams(p, { damping: 1, collisionIterations: 1, worldBounds: [-20, -20, 20, 20] });
    const box = mkGridMesh([-2, -1], 8, 4, 0.5, { isStatic: true, radius: 0.1 });
    spawnMesh(p, box.particles, box.constraints, box.faces);
    const n = box.particles.length;
    // Najbliżej lewy brzeg (0.5), górny 0.7.
    spawnMesh(p, [mkParticle([-1.5, 0.3], { radius: 0.1 })]);
    stepN(p, 60);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.9");
    const q = rb[n]!;
    assert(q.pos[0] < -2.15, `cząstka powinna wyjść lewym brzegiem, x=${q.pos[0].toFixed(3)}`);
    assertApprox(q.pos[1], 0.3, 0.05, "wychodzi prostopadle do brzegu");
    const speed = Math.hypot(q.pos[0] - q.prevPos[0], q.pos[1] - q.prevPos[1]) / 0.016;
    const limit = p.simulation.params.depenetrationSpeed;
    assert(speed <= limit * 1.1, `wyjście z prędkością <= ${limit}, było ${speed.toFixed(2)}`);
  }),

  test("5.10 dwie bryły zespawnowane na sobie rozplątują się i nie wybuchają", async (p) => {
    setParams(p, { damping: 1, collisionIterations: 2, worldBounds: [-20, -20, 20, 20] });
    const a = mkGridMesh([-1.3, -0.8], 4, 4, 0.4, { radius: 0.1 });
    const b = mkGridMesh([-0.2, -0.6], 3, 3, 0.4, { radius: 0.1 });
    spawnMesh(p, a.particles, a.constraints, a.faces);
    spawnMesh(p, b.particles, b.constraints, b.faces);
    const na = a.particles.length;
    stepN(p, 120);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.10");
    const polyA = a.outline.map((i) => rb[i]!.pos);
    const polyB = b.outline.map((i) => rb[na + i]!.pos);
    const aInB = a.particles.filter((_, i) => pointInPolygon(rb[i]!.pos, polyB)).length;
    const bInA = b.particles.filter((_, i) => pointInPolygon(rb[na + i]!.pos, polyA)).length;
    assert(aInB === 0 && bInA === 0, `bryły nadal przeplecione: A w B ${aInB}, B w A ${bInA}`);
    let maxSpeed = 0;
    for (const q of rb) maxSpeed = Math.max(maxSpeed, Math.hypot(q.pos[0] - q.prevPos[0], q.pos[1] - q.prevPos[1]) / 0.016);
    const limit = p.simulation.params.depenetrationSpeed;
    assert(maxSpeed < 2 * limit, `rozplątanie bez wybuchu: max v=${maxSpeed.toFixed(2)} (limit ${limit})`);
    const area = (poly: readonly (readonly number[])[]) =>
      Math.abs(poly.reduce((s, q, i) => {
        const r = poly[(i + 1) % poly.length]!;
        return s + q[0]! * r[1]! - r[0]! * q[1]!;
      }, 0)) / 2;
    assertApprox(area(polyA), 1.6 * 1.6, 0.35, "bryła A zachowuje pole");
    assertApprox(area(polyB), 1.2 * 1.2, 0.25, "bryła B zachowuje pole");
  }),

  test("5.63 dwie deski przebite na krzyż rozplątują się bez wybuchu", async (p) => {
    setParams(p, { damping: 1, substeps: 4, collisionIterations: 3, worldBounds: [-20, -20, 20, 20] });
    setForce(p, 0, { force: [0, -15], size: [100, 100, 0, 0], affectXpbd: true });
    // Podłoga 1 wu pod deskami: spadają na nią jeszcze przeplecione.
    p.setColliders([collider([0, -2.6], 6, 0.5)]);
    // Pozioma deska 3 × 0.3 i pionowa 0.3 × 2.4 przez jej środek — każda przebija drugą na wylot.
    const a = mkGridMesh([-1.5, 0], 10, 1, 0.3, { radius: 0.06 });
    const b = mkGridMesh([-0.15, -1.05], 1, 8, 0.3, { radius: 0.06 });
    spawnMesh(p, a.particles, a.constraints, a.faces);
    spawnMesh(p, b.particles, b.constraints, b.faces);
    // Odczyt co krok: pik trwa 2–3 kroki i próbkowanie co 10 trafiało w niego albo nie.
    let maxSpeed = 0;
    let maxAt = 0;
    const trace: string[] = [];
    for (let k = 0; k < 240; k++) {
      stepN(p, 1);
      const rb = await p.readParticlesBack();
      assertFinite(rb, "5.63");
      let m = 0;
      for (const q of rb) m = Math.max(m, Math.hypot(q.pos[0] - q.prevPos[0], q.pos[1] - q.prevPos[1]) / (0.016 / 4));
      if (m > maxSpeed) { maxSpeed = m; maxAt = k + 1; }
      if (k % 10 === 9) trace.push(m.toFixed(1));
    }
    // Wybuch, przeciw któremu jest test, dawał ~2000 wu/s. Bez niego: spadek z 1 wu to ~5.5 wu/s,
    // a gdy pionowa deska uderzy pierwsza, koniec poziomej zamiata — pik 10.5 w kolorach, 12.6
    // w Jacobim (miększa deska). Limit z zapasem dla obu solverów.
    const limit = 15;
    assert(maxSpeed < limit, `deski na krzyż wybuchają: max v=${maxSpeed.toFixed(1)} w kroku ${maxAt} (limit ${limit}); co 10 kroków: ${trace.join(" ")}`);
  }),

  ...[
    { label: "więzy niełamliwe", breakThreshold: 0, collide: true, strandsPerBundle: 4 },
    { label: "więzy łamliwe", breakThreshold: 0.08, collide: true, strandsPerBundle: 4 },
    { label: "kontrola bez kolizji między nićmi", breakThreshold: 0, collide: false, strandsPerBundle: 4 },
    { label: "40 nici niełamliwych", breakThreshold: 0, collide: true, strandsPerBundle: 20 },
  ].map(({ label, breakThreshold, collide, strandsPerBundle }) => test(`5.77 skrzyżowane wiązki nici bez wybuchu (${label})`, async (p) => {
    const dt = 1 / 60;
    const substeps = 4;
    setParams(p, { damping: S.SimulationParamsDefaults.globalDamping, substeps, collisionIterations: 5, worldBounds: [-51, -51, 51, 51] });
    setForce(p, 0, { field: "gravity", force: [0, -30], size: [200, 200, 0, 0] });

    // Dwie prostopadłe wiązki. Odstęp w wiązce jest mniejszy od średnicy nici (0.2 wu).
    // Każda nić ma kotwicę na jednym końcu i własną grupę kolizji; topoIndex = [0, 0] jak w Zyziu.
    const groups: number[] = [];
    for (const horizontal of [true, false]) {
      for (let i = 0; i < strandsPerBundle; i++) {
        const offset = i * 0.012;
        const span = horizontal ? 12.8 : 11.8;
        const segments = Math.round(span / 0.5);
        const rest = span / segments;
        const particles = Array.from({ length: segments + 1 }, (_, j) => {
          const d = j * rest;
          const pos: [number, number] = horizontal ? [12 - d, -29 + offset] : [4 + offset, -22 - d];
          return mkParticle(pos, { mass: 0.01, radius: 0.1, friction: 0.8, isStatic: j === 0 });
        });
        const constraints = Array.from({ length: segments }, (_, j) => mkDistance(j, j + 1, rest, {
          isRope: true, isBoundary: true, maxRatio: 1, compliance: 1e-5, breakThreshold,
        }));
        spawnMesh(p, particles, constraints);
        const group = particles[0]!.collisionGroupId;
        if (!collide) {
          for (const other of groups) p.setGroupsCollide(group, other, false);
        }
        groups.push(group);
      }
    }

    const speedLimit = 100;
    const trace: string[] = [];
    let peakSpeed = 0;
    for (let step = 1; step <= 6; step++) {
      stepN(p, 1, dt);
      const particles = await p.readParticlesBack();
      const constraints = await p.readConstraintsBack();
      assertFinite(particles, `5.77 ${label}, krok ${step}`);
      const speed = Math.max(...particles.map((q) => distance2(q.pos, q.prevPos) / (dt / substeps)));
      let peakStretch = 1;
      let broken = 0;
      for (const c of constraints) {
        if (c.kind !== "distance_constraint") continue;
        if (c.broken) broken++;
        else peakStretch = Math.max(peakStretch, distance2(particles[c.idxA]!.pos, particles[c.idxB]!.pos) / c.originalRest);
      }
      peakSpeed = Math.max(peakSpeed, speed);
      trace.push(`${step}: ${speed.toFixed(1)} wu/s, ${peakStretch.toFixed(2)}×, pęknięte ${broken}`);
    }
    assert(peakSpeed < speedLimit, `nici wybuchają (limit ${speedLimit} wu/s). Krok: prędkość, rozciągnięcie, pęknięcia | ${trace.join(" | ")}`);
  })),

  test("5.78 pękanie drewna zostawia smukły trójkąt statycznego terenu", async (p) => {
    const terrain = [[0, 0], [7, 0], [0.02, 0.006]] as [number, number][];
    spawnMesh(p, terrain.map((q) => mkParticle(q, { isStatic: true, radius: 0.1 })),
      terrain.map((q, i) => mkDistance(i, (i + 1) % 3, distance2(q, terrain[(i + 1) % 3]!), { isBoundary: true })),
      [{ idxA: 0, idxB: 1, idxC: 2, objectId: 0, alive: true, brokenEdges: 0, restArea: 0 }]);
    const wood = mkGridMesh([0, 4], 1, 1, 0.5, { material: "wood", radius: 0.1 });
    const edgeStart = p.constraintCount;
    for (const c of wood.constraints) {
      if (c.kind === "distance_constraint") c.breakThreshold = 0.12;
    }
    spawnMesh(p, wood.particles, wood.constraints, wood.faces);
    p.debugBreakConstraint(edgeStart);
    stepN(p, 1);
    const faces = await p.readMeshFacesBack();
    assert(faces[0]?.alive && faces[0].brokenEdges === 0, "statyczna ścianka terenu przeżywa uruchomienie pękania");
    assert(faces.slice(1).some((f) => f.brokenEdges !== 0), "silnik zapisuje pęknięcie w drewnianej ściance");
  }),

  test("5.11 szybka cząstka, która w substepie przeskoczyła brzeg, wraca na zewnątrz", async (p) => {
    setParams(p, { damping: 1, collisionIterations: 1, worldBounds: [-20, -20, 20, 20] });
    const box = mkGridMesh([-2, -1], 8, 4, 0.5, { isStatic: true, radius: 0.1 });
    spawnMesh(p, box.particles, box.constraints, box.faces);
    const n = box.particles.length;
    // Po pierwszym integrate 0.15 pod górnym brzegiem (płycej niż promień kontaktu 0.2):
    // kontakt dwustronny pchałby ją w dół, a pusta w środku bryła przepuściłaby ją na wylot.
    spawnMesh(p, [mkParticle([0.1, 1.35], { radius: 0.1, vel: [0, -0.5] })]);
    stepN(p, 30);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.11");
    const q = rb[n]!;
    assert(q.pos[1] > 1.1, `cząstka powinna zostać nad bryłą, y=${q.pos[1].toFixed(3)}`);
    const vy = (q.pos[1] - q.prevPos[1]) / 0.016;
    assert(vy <= p.simulation.params.depenetrationSpeed * 1.1, `bez odbicia w kosmos, vy=${vy.toFixed(2)}`);
  }),

  test("5.12 brzeg bez strony bryły (pusty obwód bez trójkątów) nie wypycha cząstki ze środka", async (p) => {
    setParams(p, { damping: 1, collisionIterations: 1, worldBounds: [-20, -20, 20, 20] });
    // Zbiornik jak w 5.4d: obwód z samych krawędzi brzegowych. Środek jest pusty, nie „w bryle".
    const box = mkGridMesh([-2, -2], 4, 4, 1, { isStatic: true, radius: 0.1 });
    const ring = box.outline.map((i) => box.particles[i]!);
    const edges = ring.map((q, i) => {
      const r = ring[(i + 1) % ring.length]!;
      return mkDistance(i, (i + 1) % ring.length, Math.hypot(r.pos[0] - q.pos[0], r.pos[1] - q.pos[1]), { isBoundary: true });
    });
    spawnMesh(p, ring, edges);
    spawnMesh(p, [mkParticle([0.6, -0.4], { radius: 0.1 })]);
    stepN(p, 30);
    const rb = await p.readParticlesBack();
    assertPos(rb[ring.length]!.pos, [0.6, -0.4], 1e-4, "cząstka w pustym zbiorniku stoi");
  }),

  test("5.13 bryła z wklęsłym narożnikiem: na zewnątrz nic, w środku przy narożniku wyjście przez róg", async (p) => {
    setParams(p, { damping: 1, collisionIterations: 1, worldBounds: [-20, -20, 20, 20] });
    // L: kwadrat 4×4 bez prawej górnej ćwiartki, wklęsły róg w (0, 0).
    const l = mkGridMesh([-2, -2], 8, 8, 0.5, { isStatic: true, radius: 0.1 }, (i, j) => i < 4 || j < 4);
    spawnMesh(p, l.particles, l.constraints, l.faces);
    const n = l.particles.length;
    const sides = (await p.readConstraintsBack()).filter(
      (c): c is S.DistanceConstraint => c.kind === "distance_constraint" && c.isBoundary,
    );
    assert(sides.length === 32 && sides.every((c) => c.solidSide !== 0), "spawn nadał stronę bryły każdemu brzegowi");
    // Wycięcie przy wklęsłym rogu i skos przy wypukłym — poza zasięgiem kontaktu (0.15).
    spawnMesh(p, [mkParticle([0.3, 0.3], { radius: 0.05 })]);
    spawnMesh(p, [mkParticle([2.3, -2.3], { radius: 0.05 })]);
    // W środku, w obszarze wierzchołka wklęsłego rogu (najbliższy punkt = róg z obu krawędzi).
    spawnMesh(p, [mkParticle([-0.2, -0.25], { radius: 0.05 })]);
    stepN(p, 40);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.13");
    assertPos(rb[n]!.pos, [0.3, 0.3], 1e-4, "cząstka w wycięciu przy wklęsłym rogu stoi");
    assertPos(rb[n + 1]!.pos, [2.3, -2.3], 1e-4, "cząstka przy wypukłym rogu stoi");
    const c = rb[n + 2]!.pos;
    assert(c[0] > 0.1 && c[1] > 0.1, `cząstka ze środka powinna wyjść przez wklęsły róg, pos=${c[0].toFixed(3)},${c[1].toFixed(3)}`);
  }),

  test("5.14 kontur bez trójkątów ze stroną podaną ręcznie (teren) wypycha cząstkę na właściwą stronę", async (p) => {
    setParams(p, { damping: 1, collisionIterations: 1, worldBounds: [-20, -20, 20, 20] });
    // Otwarta łamana (−5,0) → (5,0), bryła pod spodem: A→B w prawo, więc bryła po PRAWEJ (2).
    const pts: S.Particle[] = [];
    for (let x = -5; x <= 5 + 1e-6; x += 0.5) pts.push(mkParticle([x, 0], { isStatic: true, radius: 0.1 }));
    const chain = pts.slice(1).map((_, i) => mkDistance(i, i + 1, 0.5, { isBoundary: true, solidSide: 2 }));
    spawnMesh(p, pts, chain);
    spawnMesh(p, [mkParticle([0.25, -0.5], { radius: 0.1 })]);
    stepN(p, 40);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.14");
    const q = rb[pts.length]!;
    assert(q.pos[1] > 0.15, `cząstka powinna wyjść nad kontur, y=${q.pos[1].toFixed(3)}`);
    assertApprox(q.pos[0], 0.25, 0.05, "wychodzi prostopadle");
  }),

  test("5.15 setGroupsCollide wyłącza kontakt pary grup (i rozplątywanie), bez ruszania cząstek", async (p) => {
    const run = async (collide: boolean) => {
      p.reset();
      setParams(p, { damping: 1, collisionIterations: 1, worldBounds: [-20, -20, 20, 20] });
      setGlobalForce(p, [0, -9.81]);
      const box = mkGridMesh([-2, -1], 8, 4, 0.5, { isStatic: true, radius: 0.1 });
      spawnMesh(p, box.particles, box.constraints, box.faces);
      const n = box.particles.length;
      spawnMesh(p, [mkParticle([0, 2], { radius: 0.2 })]);
      p.setGroupsCollide(p.particles[0]!.collisionGroupId, p.particles[n]!.collisionGroupId, collide);
      stepN(p, 90);
      const rb = await p.readParticlesBack();
      assertFinite(rb, "5.15");
      return rb[n]!.pos[1];
    };
    const off = await run(false);
    assert(off < -1.5, `wyłączona para: cząstka powinna przelecieć przez bryłę, y=${off.toFixed(2)}`);
    const on = await run(true);
    assert(on > 1.0 && on < 1.5, `włączona para: cząstka leży na bryle, y=${on.toFixed(2)}`);
  }),

  test("5.16 setGroupGhost: duch przelatuje przez ruchomą bryłę, ale ląduje na nieruchomej", async (p) => {
    setParams(p, { damping: 1, collisionIterations: 1, worldBounds: [-20, -20, 20, 20] });
    setGlobalForce(p, [0, -9.81]);
    const ground = mkGridMesh([-4, -3], 16, 2, 0.5, { isStatic: true, radius: 0.1 });
    spawnMesh(p, ground.particles, ground.constraints, ground.faces);
    const ng = ground.particles.length;
    // Ruchoma płyta nad gruntem i spadająca na nią cząstka-duch.
    const plank = mkGridMesh([-2, 0], 8, 1, 0.5, { radius: 0.1 });
    spawnMesh(p, plank.particles, plank.constraints, plank.faces);
    const np = plank.particles.length;
    spawnMesh(p, [mkParticle([0, 3], { radius: 0.15 })]);
    const ghost = ng + np;
    p.setGroupGhost(p.particles[ghost]!.collisionGroupId, true);
    stepN(p, 120);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.16");
    const y = rb[ghost]!.pos[1];
    // Grunt ma wierzch na y=-2, płyta osiada na nim (wierzch ≈-1.3). Duch na płycie leżałby przy
    // ≈-1.05, przeleciawszy przez nią leży na gruncie przy ≈-1.75.
    assert(y < -1.5 && y > -2.0, `duch powinien przelecieć przez płytę i leżeć na gruncie, y=${y.toFixed(2)}`);
  }),

  test("5.80 duchy w jednym miejscu: kopie bryły spadają na nieruchomy grunt bit w bit jak jedna (staticCells)", async (p) => {
    // Gałęzie symulacji: kilka identycznych brył-duchów nałożonych na siebie. Krawędź ducha przegląda tylko
    // komórki z czymś nieruchomym (xpbd_acc.staticCells), więc kopie nie czytają siebie nawzajem — ale
    // wynik musi być ten sam co bez pominięcia: każda kopia ląduje na gruncie, tak samo jak pierwsza.
    setParams(p, { damping: 1, collisionIterations: 2, worldBounds: [-20, -20, 20, 20] });
    setGlobalForce(p, [0, -9.81]);
    const ground = mkGridMesh([-4, -3], 16, 2, 0.5, { isStatic: true, radius: 0.1 });
    spawnMesh(p, ground.particles, ground.constraints, ground.faces);
    const ng = ground.particles.length;
    const COPIES = 4;
    let n = 0;
    for (let k = 0; k < COPIES; k++) {
      const box = mkGridMesh([-0.5, 0], 3, 3, 0.25, { radius: 0.08 });
      spawnMesh(p, box.particles, box.constraints, box.faces);
      n = box.particles.length;
      p.setGroupGhost(p.particles[ng + k * n]!.collisionGroupId, true);
    }
    stepN(p, 150);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.80");
    // Grunt ma wierzch na y=-2: kopie leżą na nim (nie przeleciały, nie wypchnęły się nawzajem).
    const low = Math.min(...rb.slice(ng, ng + n).map((q) => q.pos[1]));
    assert(low > -2.0 && low < -1.6, `kopia powinna leżeć na gruncie, najniższa cząstka y=${low.toFixed(3)}`);
    for (let k = 1; k < COPIES; k++) {
      for (let i = 0; i < n; i++) {
        const a = rb[ng + i]!.pos, b = rb[ng + k * n + i]!.pos;
        assert(a[0] === b[0] && a[1] === b[1], `kopia ${k}, cząstka ${i}: (${b[0]}, ${b[1]}) zamiast (${a[0]}, ${a[1]})`);
      }
    }
  }),

  test("5.17 kolider: korytko trzyma cząstkę XPBD i wodę, wypycha z wnętrza", async (p) => {
    setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 4 });
    setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
    // Dno y∈[−0.25, 0.25], ściany x=±2 do y=2.
    p.setColliders([
      collider([0, 0], 2.25, 0.25),
      collider([-2, 1], 0.25, 1),
      collider([2, 1], 0.25, 1, { shape: "rounded_box", size: [0.25, 1, 0.1, 0] }),
    ]);
    // Spadająca cząstka, cząstka w środku dna (bliżej wierzchu) i woda.
    spawnMesh(p, [mkParticle([-1, 3], { radius: 0.2 }), mkParticle([1, 0.1], { radius: 0.2 })]);
    const fluid: S.MpmParticle[] = [];
    const sp = 0.1;
    for (let x = -0.6; x <= 0.6; x += sp) {
      for (let y = 1.2; y <= 2.0; y += sp) fluid.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
    }
    p.spawnMpm(fluid);
    stepN(p, 300);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.17");
    const [falling, inside] = [rb[0]!.pos[1], rb[1]!.pos[1]];
    assert(Math.abs(falling - 0.45) < 0.05, `cząstka powinna leżeć na dnie (y≈0.45), y=${falling.toFixed(3)}`);
    assert(Math.abs(inside - 0.45) < 0.05, `cząstka z wnętrza dna powinna wyjść na wierzch (y≈0.45), y=${inside.toFixed(3)}`);
    const water = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    assertFinite(water, "5.17 woda");
    const out = water.filter((q) => q.pos[1] < 0.25 || Math.abs(q.pos[0]) > 1.75);
    const speed = Math.max(...water.map((q) => Math.hypot(q.vel[0], q.vel[1])));
    assert(water.length === fluid.length, `woda zginęła: ${water.length} z ${fluid.length}`);
    assert(out.length === 0, `woda w koliderze albo poza korytkiem: ${out.length}, np. (${out[0]?.pos.map((v) => v.toFixed(2))})`);
    assert(speed < 1, `woda w korytku się nie uspokoiła: ${speed.toFixed(2)} wu/s`);
  }),

  test("5.18 kolider oneWay (półka): od dołu przepuszcza, od góry trzyma — cząstkę XPBD i wodę", async (p) => {
    setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 4 });
    // Grawitacja w górę: cząstka spod półki i woda spod niej przelatują na drugą stronę.
    setForce(p, 0, { force: [0, 9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
    p.setColliders([collider([0, 2], 2, 0.1, { oneWay: true })]);
    spawnMesh(p, [mkParticle([0, 0.5], { radius: 0.2 })]);
    const fluid: S.MpmParticle[] = [];
    const sp = 0.1;
    for (let x = -0.5; x <= 0.5; x += sp) {
      for (let y = 0.6; y <= 1.2; y += sp) fluid.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
    }
    p.spawnMpm(fluid);
    stepN(p, 60);
    const up = (await p.readParticlesBack())[0]!.pos[1];
    const waterUp = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    const passed = waterUp.filter((q) => q.pos[1] > 2.1).length;
    assert(up > 2.3, `cząstka spod półki powinna przelecieć w górę, y=${up.toFixed(2)}`);
    assert(passed > fluid.length * 0.9, `woda spod półki powinna przelecieć w górę: ${passed} z ${fluid.length}`);
    // Grawitacja w dół: cząstka spada na półkę i na niej zostaje.
    setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
    stepN(p, 200);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.18");
    const y = rb[0]!.pos[1];
    assert(Math.abs(y - 2.3) < 0.05, `cząstka powinna leżeć na półce (y≈2.3), y=${y.toFixed(3)}`);
    // Woda z góry (świeża scena — tamta rozlała się pod sufitem świata) zostaje na półce. Woda
    // rozlewa się bez końca, więc półka jest dnem kubka ze zwykłymi ścianami.
    p.reset();
    setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 4 });
    setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
    p.setColliders([
      collider([0, 2], 2, 0.1, { oneWay: true }),
      collider([-1.2, 3], 0.2, 1),
      collider([1.2, 3], 0.2, 1),
    ]);
    p.spawnMpm(fluid.map((q) => ({ ...q, pos: [q.pos[0], q.pos[1] + 2] as [number, number] })));
    stepN(p, 300);
    const water = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    assertFinite(water, "5.18 woda");
    const onShelf = water.filter((q) => q.pos[1] > 2.1 && Math.abs(q.pos[0]) < 1).length;
    const ys = water.map((q) => q.pos[1]).sort((a, b) => a - b);
    const xs = water.map((q) => q.pos[0]).sort((a, b) => a - b);
    assert(
      onShelf > fluid.length * 0.9,
      `woda powinna zostać na półce: ${onShelf} z ${fluid.length} (y ${ys[0]!.toFixed(2)}…${ys[ys.length >> 1]!.toFixed(2)}…${ys[ys.length - 1]!.toFixed(2)}, x ${xs[0]!.toFixed(2)}…${xs[xs.length - 1]!.toFixed(2)})`,
    );
  }),

  test("5.38 kolider passMpm (kratka): woda i żwir przelatują na dno, cząstka XPBD leży na kratce", async (p) => {
    setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 4 });
    setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
    // Kubek: dno y∈[−0.25, 0.25], ściany x=±2; kratka w poprzek na y≈1.5.
    p.setColliders([
      collider([0, 0], 2.25, 0.25),
      collider([-2, 2], 0.25, 2),
      collider([2, 2], 0.25, 2),
      collider([0, 1.5], 1.75, 0.1, { passMpm: true }),
    ]);
    spawnMesh(p, [mkParticle([0.8, 2.5], { radius: 0.2 })]);
    const sp = 0.1;
    const water: S.MpmParticle[] = [];
    const gravel: S.MpmParticle[] = [];
    for (let x = -1.2; x <= -0.2; x += sp) {
      for (let y = 2.2; y <= 2.8; y += sp) water.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
    }
    for (let x = 0.2; x <= 1.2; x += sp) {
      for (let y = 3.0; y <= 3.5; y += sp) gravel.push(mkMpmParticle([x, y], { material: "gravel", mass: sp * sp * 2.7, radius: sp / 2 }));
    }
    p.spawnMpm([...water, ...gravel]);
    stepN(p, 400);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.38");
    const y = rb[0]!.pos[1];
    assert(Math.abs(y - 1.8) < 0.05, `cząstka XPBD powinna leżeć na kratce (y≈1.8), y=${y.toFixed(3)}`);
    const mpm = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    assertFinite(mpm, "5.38 MPM");
    const above = mpm.filter((q) => q.pos[1] > 1.4).length;
    assert(mpm.length === water.length + gravel.length, `MPM zginęło: ${mpm.length} z ${water.length + gravel.length}`);
    assert(above === 0, `MPM powinno przelecieć przez kratkę na dno: ${above} z ${mpm.length} zostało nad nią`);
  }),

  test("5.39 kolider cieńszy niż krawędź bryły: bryła nie nadziewa się na słupek (kontakt krawędź–róg), na płaskim leży jak dawniej", async (p) => {
    setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 4 });
    setGlobalForce(p, [0, -9.81]);
    // Grunt (wierzch y=0) i słupki 0.08 wu do y=1.5 (ostry box i zaokrąglony). Bryła 3×3 komórki
    // po 0.4 wu, cząstki r 0.05: szpara między cząstkami brzegu 0.3 wu. Dawniej z koliderów
    // pchały się tylko cząstki — słupek przechodził między nimi i bryła zsuwała się po nim na grunt.
    p.setColliders([
      collider([0, -0.25], 6, 0.25),
      collider([-2, 0.75], 0.04, 0.75),
      collider([2, 0.75], 0.04, 0.75, { shape: "rounded_box", size: [0.04, 0.75, 0.04, 0] }),
    ]);
    const meshes = [mkGridMesh([-2.6, 2.0], 3, 3, 0.4, { radius: 0.05 }), mkGridMesh([1.4, 2.0], 3, 3, 0.4, { radius: 0.05 }), mkGridMesh([-0.6, 1.0], 3, 3, 0.4, { radius: 0.05 })];
    for (const m of meshes) spawnMesh(p, m.particles, m.constraints, m.faces);
    stepN(p, 300);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.39");
    let from = 0;
    const span = meshes.map((m) => {
      const base = from;
      const qs = rb.slice(from, (from += m.particles.length));
      const poly = m.outline.map((i) => rb[base + i]!.pos);
      return { poly, x0: Math.min(...qs.map((q) => q.pos[0])), x1: Math.max(...qs.map((q) => q.pos[0])), y0: Math.min(...qs.map((q) => q.pos[1])) };
    });
    for (const [k, post] of [[0, -2], [1, 2]] as const) {
      const s = span[k]!;
      // Nadziana = słupek przechodzi przez wnętrze bryły (punkt słupka w obrysie). Samo „okrakiem
      // i spodem niżej niż czubek” łapało też bryłę przechyloną o 45°, opartą rogiem o czubek
      // i bokiem o bryłę obok — to leżenie, nie nadzianie.
      let pierced: number | null = null;
      for (let y = 0.05; y <= 1.45 && pierced === null; y += 0.05) if (pointInPolygon([post, y], s.poly)) pierced = y;
      assert(pierced === null, `bryła ${k} nadziana na słupek x=${post} (y=${pierced?.toFixed(2)} w obrysie): x ${s.x0.toFixed(2)}…${s.x1.toFixed(2)}, spód y=${s.y0.toFixed(2)}`);
    }
    // Na płaskim gruncie rogi nic nie dokładają: spód na r = 0.05 nad wierzchem.
    assert(Math.abs(span[2]!.y0 - 0.05) < 0.03, `bryła na gruncie powinna leżeć spodem na y≈0.05, y=${span[2]!.y0.toFixed(3)}`);
  }),

  test("5.40 kolider passMask (kratka z filtrem): przelatuje tylko woda, olej i żwir zostają na kratce", async (p) => {
    setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 4 });
    setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
    const index = (m: S.MpmType) => {
      const v = new DataView(new ArrayBuffer(1));
      S.serializeMpmType(m, v, 0);
      return v.getUint8(0);
    };
    // Kubek jak w 5.38, kratka na y≈1.5 przepuszcza tylko wodę.
    p.setColliders([
      collider([0, 0], 2.25, 0.25),
      collider([-2, 2], 0.25, 2),
      collider([2, 2], 0.25, 2),
      collider([0, 1.5], 1.75, 0.1, { passMask: 1 << index("water") }),
    ]);
    const sp = 0.1;
    const water: S.MpmParticle[] = [];
    const gravel: S.MpmParticle[] = [];
    for (let x = -1.2; x <= -0.2; x += sp) {
      for (let y = 2.2; y <= 2.8; y += sp) water.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
    }
    for (let x = 0.2; x <= 1.2; x += sp) {
      for (let y = 2.2; y <= 2.7; y += sp) gravel.push(mkMpmParticle([x, y], { material: "gravel", mass: sp * sp * 2.7, radius: sp / 2 }));
    }
    // Olej po drugiej stronie kubka, nad żwirem.
    const oil: S.MpmParticle[] = [];
    for (let x = 0.2; x <= 1.2; x += sp) {
      for (let y = 3.0; y <= 3.4; y += sp) oil.push(mkMpmParticle([x, y], { material: "oil", mass: sp * sp * 0.9, radius: sp / 2 }));
    }
    p.spawnMpm([...water, ...gravel, ...oil]);
    stepN(p, 400);
    const mpm = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    assertFinite(mpm, "5.40");
    const oilAbove = mpm.filter((q) => q.material === "oil" && q.pos[1] > 1.4).length;
    const waterAbove = mpm.filter((q) => q.material === "water" && q.pos[1] > 1.4).length;
    const gravelAbove = mpm.filter((q) => q.material === "gravel" && q.pos[1] > 1.4).length;
    assert(waterAbove === 0, `woda powinna przelecieć przez kratkę: ${waterAbove} z ${water.length} nad nią`);
    assert(mpm.length === water.length + gravel.length + oil.length, `MPM zginęło: ${mpm.length} z ${water.length + gravel.length + oil.length}`);
    assert(oilAbove > oil.length * 0.9, `olej powinien zostać nad kratką: ${oilAbove} z ${oil.length}`);
    assert(gravelAbove > gravel.length * 0.9, `żwir powinien zostać na kratce: ${gravelAbove} z ${gravel.length}`);
  }),

  test("5.44 kolider passXpbd (odwrotna kratka): bryła XPBD przelatuje na dno, woda zostaje na płycie", async (p) => {
    setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 4 });
    setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
    // Kubek jak w 5.38, w poprzek na y≈1.5 płyta, którą widzi tylko MPM.
    p.setColliders([
      collider([0, 0], 2.25, 0.25),
      collider([-2, 2], 0.25, 2),
      collider([2, 2], 0.25, 2),
      collider([0, 1.5], 1.75, 0.1, { passXpbd: true }),
    ]);
    // Bryła (jej krawędzie idą też przez rogi płyty — solveColliderCorners) i pojedyncza cząstka.
    const m = mkGridMesh([0.5, 2.2], 3, 3, 0.3, { radius: 0.05 });
    spawnMesh(p, m.particles, m.constraints, m.faces);
    spawnMesh(p, [mkParticle([1.5, 2.5], { radius: 0.15 })]);
    const sp = 0.1;
    const water: S.MpmParticle[] = [];
    for (let x = -1.6; x <= -0.6; x += sp) {
      for (let y = 2.2; y <= 2.8; y += sp) water.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
    }
    p.spawnMpm(water);
    stepN(p, 400);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.44");
    const high = rb.filter((q) => q.pos[1] > 1.2).length;
    assert(high === 0, `bryła XPBD powinna przelecieć przez płytę na dno: ${high} z ${rb.length} cząstek nad nią`);
    const mpm = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    assertFinite(mpm, "5.44 MPM");
    const below = mpm.filter((q) => q.pos[1] < 1.4).length;
    assert(mpm.length === water.length, `MPM zginęło: ${mpm.length} z ${water.length}`);
    assert(below === 0, `woda powinna zostać na płycie: ${below} z ${water.length} pod nią`);
  }),

  test("5.62 kolider onlyGroup: trzyma bryłę swojej grupy, inna bryła i woda przez niego przelatują", async (p) => {
    setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 4 });
    setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
    // Dno i ściany kubka; na y≈1.5 płyta tylko dla pierwszej bryły (grupa = objectId), przepuszczająca MPM.
    p.setColliders([collider([0, 0], 2.25, 0.25), collider([-2, 2], 0.25, 2), collider([2, 2], 0.25, 2)]);
    const a = mkGridMesh([-1, 2.2], 3, 3, 0.3, { radius: 0.05 });
    spawnMesh(p, a.particles, a.constraints, a.faces);
    const groupA = p.particles[0]!.collisionGroupId;
    const nA = p.particleCount;
    const b = mkGridMesh([0.8, 2.2], 3, 3, 0.3, { radius: 0.05 });
    spawnMesh(p, b.particles, b.constraints, b.faces);
    p.setColliders([
      collider([0, 0], 2.25, 0.25),
      collider([-2, 2], 0.25, 2),
      collider([2, 2], 0.25, 2),
      collider([0, 1.5], 1.75, 0.1, { onlyGroup: groupA, passMpm: true }),
    ]);
    const sp = 0.1;
    const water: S.MpmParticle[] = [];
    // Woda z dala od bryły A (inaczej zostaje na niej, nie na płycie).
    for (let x = 0.1; x <= 0.6; x += sp) {
      for (let y = 2.2; y <= 2.6; y += sp) water.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
    }
    p.spawnMpm(water);
    stepN(p, 400);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.70");
    const aLow = rb.slice(0, nA).filter((q) => q.pos[1] < 1.5).length;
    const bHigh = rb.slice(nA).filter((q) => q.mass > 0 && q.pos[1] > 1.2).length;
    assert(groupA > 0, `bryła powinna mieć grupę: ${groupA}`);
    assert(aLow === 0, `bryła grupy płyty powinna na niej leżeć: ${aLow} z ${nA} cząstek pod płytą`);
    assert(bHigh === 0, `bryła innej grupy powinna przelecieć na dno: ${bHigh} cząstek nad płytą`);
    const mpm = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    const above = mpm.filter((q) => q.pos[1] > 1.4).length;
    assert(above === 0, `woda powinna przelecieć przez płytę (passMpm): ${above} z ${mpm.length} nad nią`);
  }),

  test("5.45 kolider przypięty do cząstek (attachA/B) z passXpbd: woda w środku pierścienia wychodzi, bez niego zostaje", async (p) => {
    // Pierścień (same cząstki obwodu i krawędzie, jak bryły gry) z wodą w środku — tak zostaje woda,
    // która raz przeskoczyła obwód: kontakt MPM jest tylko przy krawędziach. Koło przypięte do dwóch
    // przeciwległych cząstek (środek pierścienia, a nie pos = 0,0) wypycha ją; bryła go nie widzi.
    const n = 12;
    const R = 0.4;
    const pr = 0.08;
    const center: [number, number] = [0.7, 0.25 + R + pr + 0.02];
    const inner = R - pr - 0.03;
    const run = async (attached: boolean) => {
      p.reset();
      setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 4 });
      setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
      const pts: S.Particle[] = [];
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        pts.push(mkParticle([center[0] + Math.cos(a) * R, center[1] + Math.sin(a) * R], { radius: pr }));
      }
      const chord = (k: number) => 2 * R * Math.sin((Math.PI * k) / n);
      const cons: S.Constraint[] = [];
      for (let i = 0; i < n; i++) cons.push(mkDistance(i, (i + 1) % n, chord(1), { isBoundary: true, solidSide: 1 }));
      for (let i = 0; i < n / 2; i++) cons.push(mkDistance(i, i + n / 2, 2 * R));
      for (let i = 0; i < n; i++) cons.push(mkDistance(i, (i + 2) % n, chord(2)));
      spawnMesh(p, pts, cons);
      p.setColliders([
        collider([0, 0], 2.25, 0.25),
        collider([-2, 2], 0.25, 2),
        collider([2, 2], 0.25, 2),
        ...(attached ? [collider([0, 0], inner, inner, { shape: "circle", passXpbd: true, attachA: 1, attachB: n / 2 + 1 })] : []),
      ]);
      const sp = 0.07;
      const water: S.MpmParticle[] = [];
      for (let x = -inner; x <= inner; x += sp) {
        for (let y = -inner; y <= inner; y += sp) {
          if (Math.hypot(x, y) < inner - 0.05) water.push(mkMpmParticle([center[0] + x, center[1] + y], { material: "water", mass: sp * sp, radius: sp / 2 }));
        }
      }
      p.spawnMpm(water);
      stepN(p, 200);
      const rb = await p.readParticlesBack();
      assertFinite(rb, "5.45");
      const cx = rb.slice(0, n).reduce((s, q) => s + q.pos[0], 0) / n;
      const cy = rb.slice(0, n).reduce((s, q) => s + q.pos[1], 0) / n;
      const mpm = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
      assertFinite(mpm, "5.45 MPM");
      return { total: water.length, left: mpm.length, inside: mpm.filter((q) => Math.hypot(q.pos[0] - cx, q.pos[1] - cy) < R - pr - 0.05).length };
    };
    const loose = await run(false);
    assert(loose.inside > loose.total * 0.3, `bez kolidera woda powinna zostać w środku (dowód, że test coś mierzy): ${loose.inside} z ${loose.total}`);
    const held = await run(true);
    assert(held.left === held.total, `MPM zginęło: ${held.left} z ${held.total}`);
    assert(held.inside === 0, `przypięty kolider powinien wypchnąć wodę ze środka: ${held.inside} z ${held.total} zostało`);
  }),

  test("5.46 cząstka MPM dokładnie na krawędzi konturu schodzi z niej nad grunt (nie utyka na linii)", async (p) => {
    // W mniam ~60% wody przy gruncie stało DOKŁADNIE na linii konturu (odległość 0.000): CCD brało
    // start toru na linii za przecięcie w ułamku 0 i cofało cząstkę na start — każdy ruch, też w górę,
    // kończył się z powrotem na linii; wypchnięcie z gruntu wymagało bycia ściśle pod nią.
    // Woda jak w mniam (engineSetup): przy domyślnej sztywności 1500 w tej skali rozrzucało cząstki.
    const wIdx = (() => {
      const v = new DataView(new ArrayBuffer(1));
      S.serializeMpmType("water", v, 0);
      return v.getUint8(0);
    })();
    const waterMat = p.simulation.materials[wIdx]!;
    const params = { ...p.simulation.params };
    try {
      p.mpmCellSize = 0.25;
      setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 3 });
      setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
      p.simulation.materials[wIdx] = { ...waterMat, bulkModulus: 300, maxSpeed: 15 };
      Object.assign(p.simulation.params, { mpmEdgeSkin: 0.5, mpmWallDrag: 6, mpmSparseFluid: 0.3, mpmXpbdFluidResponse: 0.1 });
      p.markSimulationDirty();
      // Niecka z konturu: lewa ściana w dół, dno w prawo, prawa w górę (grunt na zewnątrz, solidSide 2).
      const outline: [number, number][] = [];
      for (let y = 2; y > 1e-6; y -= 0.5) outline.push([-4, y]);
      for (let x = -4; x < 4 - 1e-6; x += 0.5) outline.push([x, 0]);
      for (let y = 0; y <= 2 + 1e-6; y += 0.5) outline.push([4, y]);
      const pts = outline.map((q) => mkParticle(q, { isStatic: true, radius: 0.05 }));
      spawnMesh(p, pts, pts.slice(1).map((_, i) => mkDistance(i, i + 1, 0.5, { isBoundary: true, solidSide: 2 })));
      const sp = 0.07;
      const water: S.MpmParticle[] = [];
      // Na samej linii, w środkach odcinków i bliżej końców; w spoczynku, w dół, w bok i w górę.
      const vels: [number, number][] = [[0, 0], [0, -1], [1, 0], [0, 1]];
      [-3.37, -2.1, -0.83, 0.42, 1.69, 2.88].forEach((x, i) => water.push(mkMpmParticle([x, 0], { material: "water", mass: sp * sp, radius: sp / 2, vel: vels[i % vels.length] })));
      // Tuż nad linią, ślizgające się po niej pod małym kątem (jak woda spływająca po gruncie w mniam).
      [-3, -1, 1, 3].forEach((x, i) => water.push(mkMpmParticle([x, 0.003], { material: "water", mass: sp * sp, radius: sp / 2, vel: [i % 2 ? -1.5 : 1.5, -0.2] })));
      // I gęsta woda (bierze prędkość z siatki) wylana na kontur między tymi cząstkami.
      const dense: S.MpmParticle[] = [];
      for (let x = -3.5; x <= 3.5; x += sp) for (let y = 0.15; y <= 0.6; y += sp) dense.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
      p.spawnMpm([...water, ...dense]);
      stepN(p, 240, 1 / 60);
      // W rogu przy ściance kilka cząstek krąży: spływa po ściance do linii, a wypchnięcie z gruntu
      // podnosi je na odległość kontaktu. Zdjęcie w jednej chwili łapie je w drodze — liczy się, że
      // żadna nie STOI na linii.
      const total = water.length + dense.length;
      const samples: Set<number>[] = [];
      for (let k = 0; k < 8; k++) {
        stepN(p, 15, 1 / 60);
        const all = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
        assertFinite(all, "5.46");
        assert(all.length === total, `MPM zginęło: ${all.length} z ${total}`);
        const under = all.filter((q) => q.pos[1] <= -0.02).length;
        assert(under === 0, `woda pod konturem: ${under} z ${all.length}`);
        const on = new Set(all.map((q, i) => ({ q, i })).filter(({ q }) => Math.abs(q.pos[1]) < 0.02).map(({ i }) => i));
        samples.push(on);
      }
      const counts = samples.map((on) => on.size);
      const stuck = [...samples[0]!].filter((i) => samples.every((on) => on.has(i)));
      const singles = stuck.filter((i) => i < water.length);
      assert(stuck.length === 0, `cząstki stoją na linii konturu przez 120 kroków: ${stuck.length} (w tym pojedynczych ${singles.length}), na linii w próbkach: ${counts.join(" ")}`);
      assert(Math.max(...counts) <= total * 0.02, `za dużo wody na linii konturu: ${counts.join(" ")} z ${total}`);
    } finally {
      p.mpmCellSize = 0.5;
      p.simulation.materials[wIdx] = waterMat;
      Object.assign(p.simulation.params, params);
      p.markSimulationDirty();
    }
  }),

  test("5.47 woda w płytkim dołku konturu nie zbiega się w jeden punkt", async (p) => {
    // W mniam ~2/3 wody stało w kilkudziesięciu punktach po kilkaset cząstek: wypchnięcie na odległość
    // kontaktu z najbliższej krawędzi w dołku \/ rzucało cząstkę raz na jedną, raz na drugą ściankę
    // i zbiegało do jednego punktu w odległości kontaktu od obu. Cząstek w tym samym miejscu siatka
    // już nie rozdzieli (ta sama prędkość z G2P), a szumu Browna mniam nie ma.
    const wIdx = (() => {
      const v = new DataView(new ArrayBuffer(1));
      S.serializeMpmType("water", v, 0);
      return v.getUint8(0);
    })();
    const waterMat = p.simulation.materials[wIdx]!;
    const params = { ...p.simulation.params };
    try {
      p.mpmCellSize = 0.25;
      setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 3 });
      setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
      p.simulation.materials[wIdx] = { ...waterMat, bulkModulus: 300, maxSpeed: 15 };
      Object.assign(p.simulation.params, { mpmEdgeSkin: 0.5, mpmWallDrag: 6, mpmSparseFluid: 0.3, mpmXpbdFluidResponse: 0.1, mpmFluidJitter: 0 });
      p.markSimulationDirty();
      // Niecka z płytkim dołkiem na dnie jak w zapisie z mniam (spadek 0.09 i wznios 0.21 na wu).
      const outline: [number, number][] = [];
      for (let y = 1.5; y > 0.35; y -= 0.5) outline.push([-2.5, y]);
      for (let x = -2.5; x < 2.5 + 1e-6; x += 0.25) outline.push([x, x < 0 ? -0.09 * x : 0.21 * x]);
      for (let y = 0.8; y <= 1.5 + 1e-6; y += 0.5) outline.push([2.5, y]);
      const pts = outline.map((q) => mkParticle(q, { isStatic: true, radius: 0.05 }));
      spawnMesh(p, pts, pts.slice(1).map((_, i) => mkDistance(i, i + 1, 0.25, { isBoundary: true, solidSide: 2 })));
      const sp = 0.07;
      const water: S.MpmParticle[] = [];
      for (let x = -2.2; x <= 2.2; x += sp) for (let y = 0.6; y <= 0.68; y += sp) water.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
      // I pojedyncze krople (balistyczne), które spadną na zbocza i do dołka same.
      for (const x of [-1.6, -1.1, -0.6, -0.35, -0.2, 0.15, 0.3, 0.5, 0.9, 1.4]) water.push(mkMpmParticle([x, 1.1 + 0.05 * x], { material: "water", mass: sp * sp, radius: sp / 2 }));
      p.spawnMpm(water);
      stepN(p, 600, 1 / 60);
      const all = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
      assertFinite(all, "5.47");
      assert(all.length === water.length, `MPM zginęło: ${all.length} z ${water.length}`);
      const at = new Map<string, number>();
      for (const q of all) {
        const k = `${Math.round(q.pos[0] / 1e-3)},${Math.round(q.pos[1] / 1e-3)}`;
        at.set(k, (at.get(k) ?? 0) + 1);
      }
      const stacked = [...at.values()].filter((n) => n > 1).reduce((a, n) => a + n, 0);
      const worst = Math.max(...at.values());
      assert(stacked <= all.length * 0.02 && worst <= 2, `cząstki w tym samym miejscu (1e-3 wu): ${stacked} z ${all.length}, najwięcej w jednym punkcie ${worst}`);
    } finally {
      p.mpmCellSize = 0.5;
      p.simulation.materials[wIdx] = waterMat;
      Object.assign(p.simulation.params, params);
      p.markSimulationDirty();
    }
  }),





  test("5.41 mpmWallDrag: cienka warstwa wody na zboczu (kontur jak teren) spływa wolniej niż bez oporu", async (p) => {
    sandboxProfile(p);
    // Woda ma friction 0, a Coulomb i tak ledwo hamuje warstwę, która prawie nie naciska — bez oporu
    // przy ścianie tafla zjeżdżała po zboczu jak po lodzie.
    const slide = async (drag: number) => {
      p.reset();
      setParams(p, { damping: 1, substeps: 4, worldBounds: [-10, -8, 10, 10] });
      setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
      p.simulation.params.mpmWallDrag = drag;
      p.markSimulationDirty();
      // Zbocze 20° w dół w prawo, grunt pod nim (A→B w prawo — bryła po prawej, jak w 5.14).
      const k = Math.tan((20 * Math.PI) / 180);
      const yAt = (x: number) => 3 - (x + 7) * k;
      const pts: S.Particle[] = [];
      for (let x = -7; x <= 7 + 1e-6; x += 0.25) pts.push(mkParticle([x, yAt(x)], { isStatic: true, radius: 0.05 }));
      const step = Math.hypot(0.25, 0.25 * k);
      spawnMesh(p, pts, pts.slice(1).map((_, i) => mkDistance(i, i + 1, step, { isBoundary: true, solidSide: 2 })));
      const sp = 0.1;
      const water: S.MpmParticle[] = [];
      for (let x = -5; x <= -3.5 + 1e-6; x += sp) {
        for (let r = 0; r < 2; r++) water.push(mkMpmParticle([x, yAt(x) + 0.12 + r * sp], { material: "water", mass: sp * sp, radius: sp / 2 }));
      }
      p.spawnMpm(water);
      stepN(p, 60);
      const mpm = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
      assertFinite(mpm, "5.41");
      return mpm.reduce((a, q) => a + q.pos[0], 0) / mpm.length - -4.25;
    };
    const free = await slide(0);
    const dragged = await slide(30);
    assert(free > 0.5, `bez oporu woda powinna spłynąć: Δx=${free.toFixed(2)}`);
    assert(dragged < free * 0.6, `z oporem przy ścianie woda powinna spływać wolniej: Δx=${dragged.toFixed(2)} vs ${free.toFixed(2)}`);
    assert(dragged > 0.02, `z oporem dalej spływa (to nie klej): Δx=${dragged.toFixed(2)}`);
  }),

  test("5.19 półka a bryła z wielu cząstek: okrakiem (środek pod półką) przelatuje, cała nad nią — staje", async (p) => {
    setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 4 });
    setGlobalForce(p, [0, -9.81]);
    p.setColliders([collider([-2, 1.95], 1.5, 0.05, { oneWay: true }), collider([2, 1.95], 1.5, 0.05, { oneWay: true })]);
    // Siatka 3×3 komórek = 4×4 cząstki. Lewa: rzędy 1.4 … 2.15 — górny nad półką (wierzch 2.0),
    // środek bryły (1.78) pod nią. Dawniej górny rząd stawał na półce i bryła na niej wisiała.
    // Prawa: cała nad półką — leży dolnym rzędem na 2.08, środek 2.455.
    const straddle = mkGridMesh([-2.25, 1.4], 3, 3, 0.25, { radius: 0.08 });
    spawnMesh(p, straddle.particles, straddle.constraints, straddle.faces);
    const above = mkGridMesh([1.75, 2.4], 3, 3, 0.25, { radius: 0.08 });
    spawnMesh(p, above.particles, above.constraints, above.faces);
    // Trzecia: zrzucona z wysoka (~9 wu/s przy półce) — spód po kroku jest już w półce.
    const dropped = mkGridMesh([1.75, 6.4], 3, 3, 0.25, { radius: 0.08 });
    spawnMesh(p, dropped.particles, dropped.constraints, dropped.faces);
    stepN(p, 150);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.19");
    const n = straddle.particles.length;
    const cy = (from: number, to: number) => rb.slice(from, to).reduce((s, q) => s + q.pos[1], 0) / (to - from);
    const fell = cy(0, n);
    const rest = cy(n, n + above.particles.length);
    assert(fell < 0, `bryła okrakiem powinna przelecieć przez półkę, środek y=${fell.toFixed(2)}`);
    const ys = rb.slice(n, n + above.particles.length).map((q) => q.pos[1].toFixed(2));
    assert(Math.abs(rest - 2.455) < 0.05, `bryła nad półką powinna na niej stać (środek y≈2.455), y=${rest.toFixed(2)} [${ys.join(" ")}]`);
    const m = n + above.particles.length;
    const landed = cy(m, m + dropped.particles.length);
    assert(landed > 2.2, `bryła zrzucona z wysoka powinna wylądować na półce, środek y=${landed.toFixed(2)}`);
  }),

  test("5.48 pochyła półka (15°) trzyma bryłę z wielu cząstek", async (p) => {
    // Dawniej bryła stawała na półce, gdy nad nią był punkt (x środka bryły, y najniższej cząstki).
    // Na pochyłej najniższa jest cząstka od strony spadku, a półka pod środkiem leży wyżej niż pod
    // nią (0.375 · tg 15° ≈ 0.1 wu) — leżąca bryła wyglądała na okrakiem i przelatywała.
    setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 4 });
    setGlobalForce(p, [0, -9.81]);
    const rot = Math.PI / 12;
    // Długa: rzucona bryła po lądowaniu podskakuje i stacza się kawałek w dół, nie może spaść z końca.
    const shelf = collider([0, 2], 6, 0.05, { oneWay: true, rotation: rot, friction: 1 });
    p.setColliders([shelf]);
    // Nad wyższym końcem: wierzch półki pod prawym brzegiem bryły (x = 1.5) to ≈ 2.45.
    const body = mkGridMesh([0.75, 2.7], 3, 3, 0.25, { radius: 0.08 });
    spawnMesh(p, body.particles, body.constraints, body.faces);
    // Druga pod środkiem, rzucona w górę (7 wu/s): przelatuje od dołu i ląduje na wierzchu.
    const thrown = mkGridMesh([-0.375, 0.9], 3, 3, 0.25, { radius: 0.08, vel: [0, 7 * (0.016 / 4)] });
    spawnMesh(p, thrown.particles, thrown.constraints, thrown.faces);
    stepN(p, 150);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.48");
    // Spód najniższej cząstki nad wierzchem półki w jej układzie.
    const low = (from: number, to: number) =>
      Math.min(...rb.slice(from, to).map((q) => -q.pos[0] * Math.sin(rot) + (q.pos[1] - 2) * Math.cos(rot) - 0.05 - q.radius));
    const n = body.particles.length;
    const rest = low(0, n);
    assert(rest > -0.03, `bryła powinna leżeć na pochyłej półce, najniższa cząstka ${rest.toFixed(3)} wu pod wierzchem`);
    const landed = low(n, n + thrown.particles.length);
    assert(landed > -0.03, `bryła rzucona od dołu powinna przelecieć i wylądować na półce, najniższa cząstka ${landed.toFixed(3)} wu pod wierzchem`);
  }),

  test("5.49 lina przeciągana przez cienką ściankę kolidera nie wchodzi w nią (przejście rogu przez krawędź z prevPos)", async (p) => {
    // Wąż (odcinek 0.5, r 0.05) przewieszony przez ściankę 0.1 × 3 (wierzch y = 0), końce na kotwicach
    // 2.5 wu od wierzchu po obu stronach; lewy odjeżdża, prawy dojeżdża (2 wu/s) — lina jedzie po
    // ściance. Dawniej róg ścianki przechodził przez oś odcinka w jednym podkroku, a kontakt liczony
    // od najbliższego punktu dopychał go dalej: odcinek zostawał w ściance (ławka, rodzina 3).
    setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4, collisionIterations: 3 });
    setGlobalForce(p, [0, -9.81]);
    p.setColliders([collider([0, -1.5], 0.05, 1.5)]);
    const dir = (deg: number): [number, number] => [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
    const uA = dir(-100);
    const uB = dir(-80);
    const A0: [number, number] = [uA[0] * 2.5, uA[1] * 2.5];
    const B0: [number, number] = [uB[0] * 2.5, uB[1] * 2.5];
    const path: [number, number][] = [A0, [-0.2, 0.6], [0.2, 0.6], B0];
    const pts: [number, number][] = [path[0]!];
    const rests: number[] = [];
    for (let i = 0; i + 1 < path.length; i++) {
      const [a, b] = [path[i]!, path[i + 1]!];
      const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const k = Math.max(1, Math.round(l / 0.5));
      for (let j = 1; j <= k; j++) {
        pts.push([a[0] + ((b[0] - a[0]) * j) / k, a[1] + ((b[1] - a[1]) * j) / k]);
        rests.push((l / k) * 0.97);
      }
    }
    const n = pts.length - 1;
    spawnMesh(
      p,
      pts.map((q) => mkParticle(q, { mass: 0.04, radius: 0.05 })),
      [
        ...rests.map((r, i) => mkDistance(i, i + 1, r, { isRope: true, isBoundary: true, maxRatio: 1, compliance: 4e-7 })),
        mkAnchor(0, A0, { compliance: 1e-9 }),
        mkAnchor(n, B0, { compliance: 1e-9 }),
      ],
    );
    const anchorA = p.constraints.findIndex((c) => c.kind === "anchor_constraint" && c.idxA === 0);
    const anchorB = p.constraints.findIndex((c) => c.kind === "anchor_constraint" && c.idxA === n);
    // Najgłębszy punkt osi liny w ściance (> 0 — w środku).
    const depth = (rb: S.Particle[]) => {
      let d = -Infinity;
      for (let i = 0; i < n; i++) {
        const [a, b] = [rb[i]!.pos, rb[i + 1]!.pos];
        for (let j = 0; j <= 50; j++) {
          const x = a[0]! + ((b[0]! - a[0]!) * j) / 50;
          const y = a[1]! + ((b[1]! - a[1]!) * j) / 50;
          d = Math.max(d, Math.min(0.05 - Math.abs(x), -y, y + 3));
        }
      }
      return d;
    };
    let worst = -Infinity;
    for (let k = 0; k < 31 + 50 + 31; k++) {
      const s = Math.min(1.6, 2 * Math.max(0, (k + 1 - 31) * 0.016));
      p.setAnchorPos(anchorA, [A0[0] + uA[0] * s, A0[1] + uA[1] * s]);
      p.setAnchorPos(anchorB, [B0[0] - uB[0] * s, B0[1] - uB[1] * s]);
      p.step(0.016, false);
      if (k % 3 === 2) {
        const rb = await p.readParticlesBack();
        assertFinite(rb, "5.49");
        worst = Math.max(worst, depth(rb));
      }
    }
    assert(worst <= 0, `oś liny weszła w ściankę kolidera na ${worst.toFixed(3)} wu`);
  }),

  test("5.50 woda w wewnętrznym narożniku dwóch koliderów nie zbiega się w jeden punkt", async (p) => {
    // W mniam po kilku minutach w narożnikach bazy (podłoga i ściana z koliderów) stało po ~100 cząstek
    // w jednym punkcie: wypchnięcie z każdego kolidera na promień cząstki ustawia jedną współrzędną na
    // stałą, a z dwóch naraz — obie. Siatka (komórka ≫ odstęp cząstek) skupiska nie widzi.
    const wIdx = (() => {
      const v = new DataView(new ArrayBuffer(1));
      S.serializeMpmType("water", v, 0);
      return v.getUint8(0);
    })();
    const waterMat = p.simulation.materials[wIdx]!;
    const params = { ...p.simulation.params };
    try {
      p.mpmCellSize = 0.25;
      setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 3 });
      setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
      p.simulation.materials[wIdx] = { ...waterMat, bulkModulus: 300, maxSpeed: 15 };
      Object.assign(p.simulation.params, { mpmEdgeSkin: 0.5, mpmWallDrag: 6, mpmSparseFluid: 0.3, mpmXpbdFluidResponse: 0.1, mpmFluidJitter: 0 });
      p.markSimulationDirty();
      // Podłoga i dwie ściany stojące na niej, jak płyty bazy w mniam.
      p.setColliders([collider([0, -0.125], 3, 0.125), collider([-1.625, 0.75], 0.125, 0.75), collider([1.625, 0.75], 0.125, 0.75)]);
      const sp = 0.07;
      const water: S.MpmParticle[] = [];
      for (let x = -1.45; x <= 1.45; x += sp) for (let y = 0.05; y <= 0.4; y += sp) water.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
      p.spawnMpm(water);
      stepN(p, 900, 1 / 60);
      const all = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
      assertFinite(all, "5.50");
      assert(all.length === water.length, `MPM zginęło: ${all.length} z ${water.length}`);
      const { stacked, worst } = stacking(all);
      assert(stacked <= all.length * 0.02 && worst <= 2, `cząstki w tym samym miejscu (1e-3 wu): ${stacked} z ${all.length}, najwięcej w jednym punkcie ${worst}`);
    } finally {
      p.mpmCellSize = 0.5;
      p.setColliders([]);
      p.simulation.materials[wIdx] = waterMat;
      Object.assign(p.simulation.params, params);
      p.markSimulationDirty();
    }
  }),

  test("5.51 żwir w dołku konturu nie zbiega się w punkty (wypchnięcie z gruntu)", async (p) => {
    // W mniam ziarna stały po kilka w jednym punkcie w odległości kontaktu od gruntu w dołkach:
    // wypchnięcie z gruntu na odległość kontaktu raz od jednej, raz od drugiej ścianki. Ściśnięte
    // skupisko pompuje ciśnienie (J z gęstości siatki) i rozrzuca sąsiadów.
    const gIdx = (() => {
      const v = new DataView(new ArrayBuffer(1));
      S.serializeMpmType("gravel", v, 0);
      return v.getUint8(0);
    })();
    const gravelMat = p.simulation.materials[gIdx]!;
    const params = { ...p.simulation.params };
    try {
      p.mpmCellSize = 0.25;
      setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 3 });
      setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
      p.simulation.materials[gIdx] = { ...gravelMat, bulkModulus: 1800, gamma: 4, maxSpeed: 10 };
      Object.assign(p.simulation.params, { mpmEdgeSkin: 0.5, mpmWallDrag: 6, mpmSparseFluid: 0.3, mpmXpbdFluidResponse: 0.1, mpmFluidJitter: 0 });
      p.markSimulationDirty();
      // Dwa dołki \/ w dnie niecki (grunt na zewnątrz, solidSide 2), ścianki ~35° i ~50°.
      const outline: [number, number][] = [[-3, 2], [-3, 1], [-2, 0.7], [-1.2, 0], [-0.4, 0.8], [0.4, 0.8], [1, 0], [1.6, 0.7], [3, 1], [3, 2]];
      const pts = outline.map((q) => mkParticle(q, { isStatic: true, radius: 0.05 }));
      spawnMesh(p, pts, pts.slice(1).map((_, i) => mkDistance(i, i + 1, Math.hypot(outline[i + 1]![0] - outline[i]![0], outline[i + 1]![1] - outline[i]![1]), { isBoundary: true, solidSide: 2 })));
      const sp = 0.1;
      const mass = gravelMat.density * sp * sp;
      const grains: S.MpmParticle[] = [];
      let k = 0;
      for (let x = -2.4; x <= 2.4; x += sp) {
        for (let y = 1.2; y <= 1.6; y += sp) {
          const j = (((k++ * 2654435761) >>> 0) % 1000) / 1000 - 0.5;
          grains.push(mkMpmParticle([x + j * sp * 0.4, y - j * sp * 0.3], { material: "gravel", mass, radius: 0.15 }));
        }
      }
      p.spawnMpm(grains);
      stepN(p, 900, 1 / 60);
      const all = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
      assertFinite(all, "5.51");
      assert(all.length === grains.length, `MPM zginęło: ${all.length} z ${grains.length}`);
      const { stacked, worst } = stacking(all);
      assert(stacked <= all.length * 0.02 && worst <= 2, `ziarna w tym samym miejscu (1e-3 wu): ${stacked} z ${all.length}, najwięcej w jednym punkcie ${worst}`);
      const fast = all.filter((q) => Math.hypot(q.vel[0], q.vel[1]) > 1).length;
      assert(fast === 0, `żwir w dołkach powinien leżeć, a ${fast} ziaren leci > 1 wu/s`);
    } finally {
      p.mpmCellSize = 0.5;
      p.simulation.materials[gIdx] = gravelMat;
      Object.assign(p.simulation.params, params);
      p.markSimulationDirty();
    }
  }),

  test("5.52 objectId z puli zaczyna z domyślnym stanem grupy: duch i wyłączona para po poprzedniej bryle znikają", async (p, device) => {
    // Maski grup są per objectId, a gra zwalnia bryłę, zerując masę — następna bryła z puli dostaje to
    // samo id. Dziedziczyła ducha (mniam: puszka po dłoni-duchu przelatywała przez inne puszki).
    setParams(p, { damping: 1, collisionIterations: 1, worldBounds: [-20, -20, 20, 20] });
    setGlobalForce(p, [0, -9.81]);
    const ground = mkGridMesh([-4, -3], 16, 2, 0.5, { isStatic: true, radius: 0.1 });
    spawnMesh(p, ground.particles, ground.constraints, ground.faces);
    const ng = ground.particles.length;
    const plank = mkGridMesh([-2, 0], 8, 1, 0.5, { radius: 0.1 });
    spawnMesh(p, plank.particles, plank.constraints, plank.faces);
    const np = plank.particles.length;
    const plankGroup = p.particles[ng]!.collisionGroupId;
    // Poprzednia bryła z tym id: duch, bez zderzeń z płytą — i zwolniona (masa 0, jak w grze).
    spawnMesh(p, [mkParticle([8, 3], { radius: 0.15 })]);
    const old = ng + np;
    const id = p.particles[old]!.objectId;
    p.setGroupGhost(id, true);
    p.setGroupsCollide(id, plankGroup, false);
    p.particles[old]!.mass = 0;
    const staging = new ArrayBuffer(S.SIZEOF_Particle);
    S.serializeParticle(p.particles[old]!, new DataView(staging), 0);
    p.notifyXpbdWrite();
    device.queue.writeBuffer(p.buffers.particlesBuffer, old * S.SIZEOF_Particle, staging);
    // Pula wraca do tego id (w grze po pełnym obrocie licznika).
    (p as unknown as { nextObjectId: number }).nextObjectId = id;
    spawnMesh(p, [mkParticle([0, 3], { radius: 0.15 })]);
    const fresh = old + 1;
    assert(p.particles[fresh]!.objectId === id, `nowa bryła powinna dostać zwolnione id ${id}, ma ${p.particles[fresh]!.objectId}`);
    assert(p.groupsCollide(id, plankGroup), "para wyłączona dla poprzedniej bryły powinna się zderzać");
    stepN(p, 120);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.52");
    const y = rb[fresh]!.pos[1];
    // Płyta osiada na gruncie (wierzch ≈-1.3): cząstka na płycie leży przy ≈-1.05; duch albo
    // wyłączona para — przeleciałaby na grunt (≈-1.75), jak w 5.16.
    assert(y > -1.3 && y < -0.8, `nowa bryła powinna leżeć na płycie, y=${y.toFixed(2)}`);
  }),

  test("5.20 półka: duża kula przelatująca od dołu nie dostaje kopa, potem na niej ląduje", async (p) => {
    setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 20], substeps: 4 });
    setGlobalForce(p, [0, -9.81]);
    p.setColliders([collider([0, 1.95], 1.5, 0.05, { oneWay: true })]);
    // Kula r=0.5 pod półką (wierzch 2.0), 7 wu/s w górę: szczyt na 1.0 + 7²/(2·9.81) ≈ 3.5.
    // Dawniej, gdy jej środek mijał wierzch, półka wypychała ją o resztę promienia jednym ruchem.
    const v = 7 * (0.016 / 4);
    spawnMesh(p, [mkParticle([0, 1.0], { radius: 0.5, vel: [0, v] })]);
    let peak = -Infinity;
    for (let k = 0; k < 12; k++) {
      stepN(p, 5);
      peak = Math.max(peak, (await p.readParticlesBack())[0]!.pos[1]);
    }
    assert(peak < 3.65, `kula poleciała wyżej, niż wynika z prędkości (≈3.5): szczyt y=${peak.toFixed(2)}`);
    stepN(p, 120);
    const y = (await p.readParticlesBack())[0]!.pos[1];
    assert(Math.abs(y - 2.5) < 0.05, `kula powinna leżeć na półce (y≈2.5), y=${y.toFixed(3)}`);
  }),

  test("5.21 tarcie punkt–odcinek: poniżej atan μ stoi, powyżej zjeżdża z g(sinθ−μcosθ), po płaskim hamuje na v²/2μg", async (p) => {
    // Do 2026-10-02 kontakt z krawędzią w ogóle nie miał tarcia: wszystko stało na lodzie, owoc
    // kołysał się w dołku terenu bez końca. μ = √(0.5·0.5) = 0.5, kąt tarcia 26.6°.
    const g = 9.81;
    const subDt = 0.016 / 4;
    const run = async (deg: number, steps: number, o: { speed?: number; contactFriction?: number } = {}) => {
      p.reset();
      setParams(p, { damping: 1, substeps: 4, collisionIterations: 3, worldBounds: [-30, -30, 30, 30] });
      p.simulation.params.contactFriction = o.contactFriction ?? 1;
      p.markSimulationDirty();
      setGlobalForce(p, [0, -g]);
      const ground = groundLine(p, deg, 7, 0.5);
      const start = ground.at(0, 0.2);
      const v = (o.speed ?? 0) * subDt;
      spawnMesh(p, [mkParticle(start, { radius: 0.2, friction: 0.5, vel: [ground.dir[0] * v, ground.dir[1] * v] })]);
      stepN(p, steps);
      const rb = await p.readParticlesBack();
      assertFinite(rb, "5.21");
      const q = rb[ground.count]!;
      return (q.pos[0] - start[0]) * ground.dir[0] + (q.pos[1] - start[1]) * ground.dir[1];
    };
    const gentle = await run(15, 125);
    assert(Math.abs(gentle) < 0.03, `na zboczu 15° (< atan 0.5) cząstka powinna stać, zjechała ${gentle.toFixed(3)}`);
    // 40°, ~1 s: a = g(sin40° − 0.5·cos40°) ≈ 2.55 → droga ≈ 1.25 (bez tarcia ≈ 3.1).
    const t = 62 * 0.016;
    const expected = -0.5 * g * (Math.sin((40 * Math.PI) / 180) - 0.5 * Math.cos((40 * Math.PI) / 180)) * t * t;
    const steep = await run(40, 62);
    assert(Math.abs(steep - expected) < 0.2 * Math.abs(expected), `40°: droga ${steep.toFixed(2)}, z tarciem ≈${expected.toFixed(2)}`);
    const slick = await run(40, 62, { contactFriction: 0 });
    assert(slick < -2.7, `contactFriction 0 = bez tarcia: na 40° droga ≈−3.1, było ${slick.toFixed(2)}`);
    // Po płaskim z 3 wu/s: staje po 3²/(2·0.5·g) ≈ 0.92.
    const stop = await run(0, 95, { speed: 3 });
    assert(Math.abs(stop - 0.917) < 0.15, `hamowanie z 3 wu/s: droga ${stop.toFixed(2)}, oczekiwane ≈0.92`);
    const glide = await run(0, 95, { speed: 3, contactFriction: 0 });
    assert(glide > 4, `bez tarcia sunie dalej (≈4.6), było ${glide.toFixed(2)}`);
  }),

  test("5.22 napęd w kontakcie (setGroupTraction): rozpędza do zadanej prędkości z ≤ μ·g, na zboczu stoi bez pełzania", async (p) => {
    const g = 9.81;
    const subDt = 0.016 / 4;
    // Cząstka bez zwykłego tarcia (friction 0): po podłożu niesie ją tylko napęd.
    const run = async (deg: number, steps: number, traction: { speed: number; grip: number } | null) => {
      p.reset();
      setParams(p, { damping: 1, substeps: 4, collisionIterations: 3, worldBounds: [-30, -30, 30, 30] });
      setGlobalForce(p, [0, -g]);
      const ground = groundLine(p, deg, 7, 0.8);
      const start = ground.at(0, 0.2);
      spawnMesh(p, [mkParticle(start, { radius: 0.2, friction: 0 })]);
      p.setGroupTraction(p.particles[ground.count]!.collisionGroupId, traction);
      stepN(p, steps);
      const rb = await p.readParticlesBack();
      assertFinite(rb, "5.22");
      const q = rb[ground.count]!;
      const v = velOf(q, subDt);
      return {
        along: (q.pos[0] - start[0]) * ground.dir[0] + (q.pos[1] - start[1]) * ground.dir[1],
        speed: v[0] * ground.dir[0] + v[1] * ground.dir[1],
      };
    };
    // Rozpęd: po 0.096 s najwyżej μ·g·t = 0.94 wu/s (przyczepność 1), po 1.4 s zadane 2 wu/s.
    const early = await run(0, 6, { speed: 2, grip: 1 });
    assert(early.speed > 0.5 && early.speed < 1.1, `po 0.1 s prędkość ≈ μ·g·t ≈ 0.94, było ${early.speed.toFixed(2)}`);
    const cruise = await run(0, 90, { speed: 2, grip: 1 });
    assert(Math.abs(cruise.speed - 2) < 0.1, `po 1.4 s prędkość powinna być zadana (2), było ${cruise.speed.toFixed(2)}`);
    // Zbocze 20° bez zwykłego tarcia: napęd z prędkością 0 trzyma w miejscu (serwo prędkości
    // w grze pełzło w dół z g·sinθ/gain), bez napędu zjeżdża.
    const hold = await run(20, 125, { speed: 0, grip: 1 });
    assert(Math.abs(hold.along) < 0.03, `napęd 0 na 20° powinien stać, przesunięcie ${hold.along.toFixed(3)}`);
    const loose = await run(20, 125, null);
    assert(loose.along < -1, `bez napędu i tarcia cząstka zjeżdża z 20°, przesunięcie ${loose.along.toFixed(2)}`);
    // Za mała przyczepność na zbocze (μ 0.2 < tan 20° = 0.36): ślizga się mimo napędu.
    const slip = await run(20, 125, { speed: 0, grip: 0.2 });
    assert(slip.along < -0.3, `przyczepność 0.2 na 20° nie utrzyma, przesunięcie ${slip.along.toFixed(2)}`);
  }),

  test("5.23 napęd w kontakcie: na koliderze, ściany bez napędu, reakcja pcha ruchome podłoże (pęd zachowany)", async (p) => {
    const g = 9.81;
    const subDt = 0.016 / 4;
    setParams(p, { damping: 1, substeps: 4, collisionIterations: 3, worldBounds: [-30, -30, 30, 30] });
    setGlobalForce(p, [0, -g]);
    // Kolider-podłoga i ściana po prawej; napęd w prawo dojeżdża do ściany i przy niej stoi
    // (ściana ma normalną.y = 0 < minNy, więc nie „wjeżdża" po niej w górę).
    p.setColliders([collider([0, -0.25], 10, 0.25), collider([3, 1], 0.25, 1)]);
    spawnMesh(p, [mkParticle([0, 0.2], { radius: 0.2, friction: 0 })]);
    p.setGroupTraction(p.particles[0]!.collisionGroupId, { speed: 1.5, grip: 1 });
    stepN(p, 60);
    let q = (await p.readParticlesBack())[0]!;
    assertApprox(velOf(q, subDt)[0], 1.5, 0.1, "na koliderze zadana prędkość");
    stepN(p, 120);
    q = (await p.readParticlesBack())[0]!;
    assert(q.pos[1] < 0.3 && q.pos[0] > 2.4, `przy ścianie stoi na podłodze, pos=${q.pos.map((v) => v.toFixed(2))}`);

    // Ruchoma deska na podłożu bez tarcia, na niej cząstka z napędem 2 wu/s: deska jedzie
    // do tyłu, pęd układu zostaje ≈0, prędkość względna = zadana.
    p.reset();
    setParams(p, { damping: 1, substeps: 4, collisionIterations: 3, worldBounds: [-30, -30, 30, 30] });
    setGlobalForce(p, [0, -g]);
    const ground = groundLine(p, 0, 9, 0);
    const plank = mkGridMesh([-3, 0.2], 12, 1, 0.5, { radius: 0.1, friction: 0, mass: 0.1 });
    spawnMesh(p, plank.particles, plank.constraints, plank.faces);
    const first = ground.count;
    const rider = first + plank.particles.length;
    spawnMesh(p, [mkParticle([0, 1.0], { radius: 0.2, friction: 0, mass: 1 })]);
    p.setGroupTraction(p.particles[rider]!.collisionGroupId, { speed: 2, grip: 1 });
    stepN(p, 60);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.23");
    const plankParts = rb.slice(first, rider);
    const plankMass = plankParts.reduce((s, x) => s + x.mass, 0);
    const plankV = plankParts.reduce((s, x) => s + x.mass * velOf(x, subDt)[0], 0) / plankMass;
    const riderV = velOf(rb[rider]!, subDt)[0];
    const momentum = plankMass * plankV + rb[rider]!.mass * riderV;
    assert(plankV < -0.3, `deska powinna jechać do tyłu, v=${plankV.toFixed(2)}`);
    assertApprox(riderV - plankV, 2, 0.25, "prędkość względem deski");
    assert(Math.abs(momentum) < 0.25 * riderV, `pęd układu powinien zostać ≈0: ${momentum.toFixed(2)} (jeździec ${riderV.toFixed(2)}, deska ${plankV.toFixed(2)})`);
  }),

  test("5.24 kolider z prędkością powierzchni (taśmociąg): tarcie wiezie, napęd liczy się względem pasa", async (p) => {
    const subDt = 0.016 / 4;
    setParams(p, { damping: 1, substeps: 4, collisionIterations: 3, worldBounds: [-30, -30, 30, 30] });
    setGlobalForce(p, [0, -9.81]);
    // Dwa pasy po 1.5 wu/s zgodnie z zegarem (wierzch w prawo): na lewym zwykła cząstka z tarciem,
    // na prawym cząstka z napędem −1 wu/s (idzie pod prąd).
    p.setColliders([
      collider([-6, -0.25], 5, 0.25, { surfaceSpeed: 1.5 }),
      collider([6, -0.25], 5, 0.25, { surfaceSpeed: 1.5 }),
    ]);
    spawnMesh(p, [mkParticle([-9, 0.2], { radius: 0.2, friction: 0.5 })]);
    spawnMesh(p, [mkParticle([6, 0.2], { radius: 0.2, friction: 0 })]);
    p.setGroupTraction(p.particles[1]!.collisionGroupId, { speed: -1, grip: 1 });
    stepN(p, 60);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.24");
    assertApprox(velOf(rb[0]!, subDt)[0], 1.5, 0.1, "tarcie wiezie z prędkością pasa");
    assertApprox(velOf(rb[1]!, subDt)[0], 0.5, 0.1, "napęd −1 na pasie 1.5 → 0.5 względem ziemi");
  }),

  test("5.24b ruchomy kolider (Collider.vel od gry) niesie tarciem to, co na nim leży; bez vel cząstka zostaje", async (p) => {
    const subDt = 0.016 / 4;
    setParams(p, { damping: 1, substeps: 4, collisionIterations: 3, worldBounds: [-30, -30, 30, 30] });
    setGlobalForce(p, [0, -9.81]);
    // Dwie platformy jadą w prawo 1 wu/s, przestawiane co klatkę (Godot: AnimatableBody2D). Lewa podaje vel.
    spawnMesh(p, [mkParticle([-8, 0.2], { radius: 0.2, friction: 0.5 })]);
    spawnMesh(p, [mkParticle([4, 0.2], { radius: 0.2, friction: 0.5 })]);
    for (let k = 1; k <= 60; k++) {
      const x = k * 0.016;
      p.setColliders([
        collider([-8 + x, -0.25], 2, 0.25, { vel: [1, 0] }),
        collider([4 + x, -0.25], 2, 0.25),
      ]);
      stepN(p, 1);
    }
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.24b");
    assertApprox(velOf(rb[0]!, subDt)[0], 1, 0.1, "platforma z vel wiezie cząstkę");
    assertApprox(rb[0]!.pos[0], -8 + 0.96, 0.1, "cząstka przejechała z platformą");
    assert(Math.abs(velOf(rb[1]!, subDt)[0]) < 0.3, `bez vel platforma ślizga się pod cząstką: v=${velOf(rb[1]!, subDt)[0].toFixed(2)}`);
  }),

  test("5.24c obracany kolider (Collider.angVel) niesie tarciem: wirujące koło spycha cząstkę ze szczytu", async (p) => {
    const subDt = 0.016 / 4;
    setParams(p, { damping: 1, substeps: 4, collisionIterations: 3, worldBounds: [-30, -30, 30, 30] });
    setGlobalForce(p, [0, -9.81]);
    // Dwa koła R = 1: lewe kręci się 1 rad/s przeciwnie do zegara (wierzch jedzie w lewo, −1 wu/s), prawe stoi.
    // Kształt koła nie zależy od obrotu, więc rotation zostaje — samo angVel.
    p.setColliders([
      { ...collider([-5, 0], 0, 0, { angVel: 1, friction: 1 }), shape: "circle", size: [1, 0, 0, 0] },
      { ...collider([5, 0], 0, 0, { friction: 1 }), shape: "circle", size: [1, 0, 0, 0] },
    ]);
    spawnMesh(p, [mkParticle([-5, 1.2], { radius: 0.2, friction: 1 })]);
    spawnMesh(p, [mkParticle([5, 1.2], { radius: 0.2, friction: 1 })]);
    stepN(p, 10);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.24c");
    // Brzeg na szczycie jedzie z −ω·R; cząstka (środek 1.2 od osi) dostaje prędkość brzegu w punkcie styku.
    assert(velOf(rb[0]!, subDt)[0] < -0.5, `wirujące koło nie niesie: v=${velOf(rb[0]!, subDt)[0].toFixed(2)}`);
    assert(Math.abs(rb[1]!.pos[0] - 5) < 0.01, `na stojącym kole cząstka zjechała: x=${rb[1]!.pos[0].toFixed(3)}`);
  }),

  test("5.25 martwa bryła (masa 0) nie jest ścianą: woda przelatuje przez bryłę zabitą w miejscu", async (p, device) => {
    // Gra „usuwa" bryłę, zerując masę (slot zwalnia dopiero kompaktowanie). Krawędzie takiej bryły
    // zostawały w siatce krawędzi: kontakt MPM ich nie odsiewał (woda leżała na niewidzialnej
    // płycie), a zebrane w jednej komórce spowalniały każdy skan obok niej (mniam: 13 → 30 ms/krok).
    setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 4 });
    setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
    const lid = mkGridMesh([-1.5, 1], 6, 1, 0.5, { isStatic: true, radius: 0.1 });
    spawnMesh(p, lid.particles, lid.constraints, lid.faces);
    const n = lid.particles.length;
    const staging = new ArrayBuffer(n * S.SIZEOF_Particle);
    const view = new DataView(staging);
    for (let i = 0; i < n; i++) {
      p.particles[i]!.mass = 0;
      S.serializeParticle(p.particles[i]!, view, i * S.SIZEOF_Particle);
    }
    p.notifyXpbdWrite();
    device.queue.writeBuffer(p.buffers.particlesBuffer, 0, staging);
    const fluid: S.MpmParticle[] = [];
    const sp = 0.1;
    for (let x = -0.6; x <= 0.6; x += sp) {
      for (let y = 2; y <= 2.6; y += sp) fluid.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
    }
    p.spawnMpm(fluid);
    stepN(p, 200);
    const water = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    assertFinite(water, "5.25");
    const held = water.filter((q) => q.pos[1] > 1.2).length;
    assert(held < fluid.length * 0.05, `woda nie powinna leżeć na martwej płycie: ${held} z ${fluid.length} nad nią`);
  }),

  test("5.26 setGroupDropThrough: bryła schodzi z półki w dół, bez flagi znów ląduje na półce", async (p) => {
    setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 4 });
    setGlobalForce(p, [0, -9.81]);
    // Półki z wierzchami na 3.0 i 1.0, podłoga z wierzchem na 0.
    p.setColliders([
      collider([0, 2.95], 1.5, 0.05, { oneWay: true }),
      collider([0, 0.95], 1.5, 0.05, { oneWay: true }),
      collider([0, -0.5], 5, 0.5),
    ]);
    const box = mkGridMesh([-0.375, 3.1], 3, 3, 0.25, { radius: 0.08 });
    spawnMesh(p, box.particles, box.constraints, box.faces);
    const group = p.particles[0]!.collisionGroupId;
    const n = box.particles.length;
    const centerY = async () => (await p.readParticlesBack()).slice(0, n).reduce((s, q) => s + q.pos[1], 0) / n;
    stepN(p, 60);
    const top = await centerY();
    assert(top > 3.0, `bryła powinna stać na górnej półce, środek y=${top.toFixed(2)}`);
    // Chwila z flagą: spód schodzi pod wierzch półki, a takiej bryły półka już nie łapie — spada
    // na następną.
    p.setGroupDropThrough(group, true);
    stepN(p, 12);
    p.setGroupDropThrough(group, false);
    stepN(p, 120);
    const mid = await centerY();
    assert(mid > 1.0 && mid < 2.0, `po zejściu bryła powinna stać na dolnej półce, środek y=${mid.toFixed(2)}`);
    // Flaga trzymana dłużej: przez wszystkie półki aż na podłogę (zwykły kolider dalej trzyma).
    p.setGroupDropThrough(group, true);
    stepN(p, 120);
    const floor = await centerY();
    assert(floor > 0 && floor < 0.8, `z włączoną flagą bryła powinna spaść na podłogę, środek y=${floor.toFixed(2)}`);
  }),

  test("5.27 nieruchoma cząstka w środku ruchomej bryły wypycha bryłę (skan tylko komórek z ruchomymi krawędziami)", async (p) => {
    // Pojedyncza nieruchoma cząstka nie ma krawędzi — bryła jej nie widzi, rozplątuje ją tylko
    // ścieżka nieruchomej cząstki w resolvePenetrations (jak wierzchołek terenu wbity w pierścień).
    // Ta przegląda wyłącznie komórki siatki z krawędziami ruchomych brył (xpbd_acc.dynamicCells).
    setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 4 });
    setGlobalForce(p, [0, 0]);
    spawnMesh(p, [mkParticle([0, 0.2], { isStatic: true, radius: 0.05 })]);
    const box = mkGridMesh([-0.5, 0], 4, 4, 0.25, { radius: 0.05 });
    spawnMesh(p, box.particles, box.constraints, box.faces);
    stepN(p, 120);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.27");
    const ys = rb.slice(1).map((q) => q.pos[1]);
    const bottom = Math.min(...ys);
    const speed = Math.max(...rb.slice(1).map((q) => Math.hypot(q.pos[0] - q.prevPos[0], q.pos[1] - q.prevPos[1]) / (0.016 / 4)));
    assert(bottom > 0.25, `bryła powinna zejść z nieruchomej cząstki w górę (spód nad 0.25), spód y=${bottom.toFixed(3)}`);
    // Bez grawitacji bryła dalej leci z prędkością wypychania — byle nie szybciej niż jej limit.
    assert(speed <= p.params.depenetrationSpeed * 1.1, `wypchnięcie bez wystrzału (limit ${p.params.depenetrationSpeed} wu/s): ${speed.toFixed(2)} wu/s`);
  }),

  test("5.28 żwir na konturze terenu (krawędzie XPBD, drobna siatka MPM) usypuje się w kupkę, nie rozlewa w placek", async (p) => {
    // Grid solve przy krawędziach XPBD robi tylko poślizg, a siatka trzyma MPM ~komórkę od nich:
    // kontakt z tarciem (solveMpmXpbdCollisions) prawie nie zachodził i żwir na terenie gry
    // (kontur bez trójkątów, komórka 0.25) rozjeżdżał się na ~7 wu i dalej płynął. Tarcie
    // warstwy przyściennej w G2P działa teraz też przy krawędziach, nie tylko przy ścianach świata.
    try {
      p.mpmCellSize = 0.25;
      setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 4 });
      setForce(p, 0, { force: [0, -15], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
      const pts: S.Particle[] = [];
      for (let x = -8; x <= 8 + 1e-6; x += 0.5) pts.push(mkParticle([x, 0], { isStatic: true, radius: 0.05 }));
      // A→B w prawo, skała pod spodem (solidSide 2) — jak kontur terenu gry.
      spawnMesh(p, pts, pts.slice(1).map((_, i) => mkDistance(i, i + 1, 0.5, { isBoundary: true, solidSide: 2 })));
      // Wysyp jak w grze: blok 2 × 1.4 tuż nad konturem, ziarna z lekkim (deterministycznym) rozrzutem.
      const sp = 0.08;
      const column: S.MpmParticle[] = [];
      let k = 0;
      for (let x = -1; x <= 1; x += sp) {
        for (let y = 0.15; y <= 1.55; y += sp) {
          const jx = (((k * 7919) % 101) / 101 - 0.5) * sp * 0.3;
          const jy = (((k * 104729) % 97) / 97 - 0.5) * sp * 0.3;
          k++;
          column.push(mkMpmParticle([x + jx, y + jy], { material: "gravel", mass: sp * sp * S.DEFAULT_FLUID_MATERIALS.gravel.density, radius: sp / 2 }));
        }
      }
      p.spawnMpm(column);
      stepN(p, 400);
      const pile = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
      assertFinite(pile, "5.28");
      const xs = pile.map((q) => q.pos[0]).sort((a, b) => a - b);
      // Szerokość bez skrajnych 2% (pojedyncze ziarna odskakują przy zawaleniu).
      const halfWidth = (xs[Math.floor(xs.length * 0.98)]! - xs[Math.floor(xs.length * 0.02)]!) / 2;
      const top = Math.max(...pile.map((q) => q.pos[1]));
      const speeds = pile.map((q) => Math.hypot(q.vel[0], q.vel[1])).sort((a, b) => a - b);
      const median = speeds[speeds.length >> 1]!;
      const info = `pół szerokości ${halfWidth.toFixed(2)}, wierzch ${top.toFixed(2)}, mediana prędkości ${median.toFixed(2)}`;
      // Z tarciem o kontur: pół podstawy ≈ 1.6, wierzch ≈ 1.3. Bez niego ≈ 2.9 i 0.9 (w grze, z większą
      // liczbą ziaren, rozjeżdżał się na ~7 wu).
      assert(halfWidth < 2.2, `żwir rozlał się zamiast usypać: ${info}`);
      assert(top > 1.1, `kupka za płaska: ${info}`);
      assert(median < 0.2, `żwir dalej płynie: ${info}`);
    } finally {
      p.mpmCellSize = 0.5;
    }
  }),

  test("5.28b żwir na koliderze usypuje się w kupkę, nie rozlewa w placek (tarcie o kolider)", async (p) => {
    // Jak 5.28, ale podłogą jest kolider (Physics.setColliders), nie kontur XPBD. Grid solve robi przy
    // koliderze tylko poślizg, kontakt cząstki z tarciem (solveMpmXpbdCollisions) prawie nie zachodzi
    // (siatka trzyma MPM ~komórkę od brzegu), a tarcie warstwy przyściennej w G2P działało tylko przy
    // ścianach świata i krawędziach XPBD — sypkie na koliderze leżały na lodzie.
    try {
      p.mpmCellSize = 0.25;
      setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 4 });
      setForce(p, 0, { force: [0, -15], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
      // Wierzch kolidera na y = 0; tarcie kolidera 1 (μ = materiał × kolider).
      p.setColliders([collider([0, -1], 9, 1, { friction: 1 })]);
      p.spawnMpm(gravelBlock(-1, 1, 0.15, 1.55, [0, 0]));
      stepN(p, 400);
      const pile = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
      assertFinite(pile, "5.28b");
      const xs = pile.map((q) => q.pos[0]).sort((a, b) => a - b);
      const halfWidth = (xs[Math.floor(xs.length * 0.98)]! - xs[Math.floor(xs.length * 0.02)]!) / 2;
      const top = Math.max(...pile.map((q) => q.pos[1]));
      const speeds = pile.map((q) => Math.hypot(q.vel[0], q.vel[1])).sort((a, b) => a - b);
      const median = speeds[speeds.length >> 1]!;
      const info = `pół szerokości ${halfWidth.toFixed(2)}, wierzch ${top.toFixed(2)}, mediana prędkości ${median.toFixed(2)}`;
      assert(halfWidth < 2.2, `żwir na koliderze rozlał się zamiast usypać: ${info}`);
      assert(top > 1.1, `kupka na koliderze za płaska: ${info}`);
      assert(median < 0.2, `żwir na koliderze dalej płynie: ${info}`);
    } finally {
      p.mpmCellSize = 0.5;
    }
  }),

  test("5.28c warstwa żwiru pchnięta w bok po koliderze hamuje na tarciu, nie odjeżdża (piaskownica)", async (p) => {
    // W redecathlonie cała piaskownica (dół z koliderów wypełniony żwirem) po lądowaniu zawodnika odjeżdżała
    // o ~40 cm i wracała od ściany. Warstwa 6 × 0.3 z prędkością 2 wu/s: z tarciem μ·g hamuje na kilkunastu
    // cm (v²/2μg ≈ 0.15), na lodzie jedzie ~2 wu/s przez cały pomiar.
    try {
      p.mpmCellSize = 0.25;
      setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 4 });
      setForce(p, 0, { force: [0, -15], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
      p.setColliders([collider([0, -1], 9, 1, { friction: 1 })]);
      const slab = gravelBlock(-3, 3, 0.05, 0.35, [2, 0]);
      const meanX = (qs: S.MpmParticle[]) => qs.reduce((s, q) => s + q.pos[0], 0) / qs.length;
      const x0 = meanX(slab);
      p.spawnMpm(slab);
      stepN(p, 120);
      const out = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
      assertFinite(out, "5.28c");
      const shift = meanX(out) - x0;
      const vx = out.reduce((s, q) => s + q.vel[0], 0) / out.length;
      assert(shift < 0.6, `warstwa żwiru odjechała po koliderze o ${shift.toFixed(2)} (średnia vx ${vx.toFixed(2)})`);
      assert(Math.abs(vx) < 0.2, `warstwa żwiru dalej jedzie po koliderze: średnia vx ${vx.toFixed(2)}, przesunięcie ${shift.toFixed(2)}`);
    } finally {
      p.mpmCellSize = 0.5;
    }
  }),

  test("5.29 MPM w środku nieruchomej bryły (kontur ze stroną, pusty w środku) wychodzi na brzeg — woda i para", async (p) => {
    // Teren gier to kontur bez trójkątów: MPM, które trafiło do środka (szybki gaz przy ściance,
    // ścisk, dosypany grunt), zostawało tam na zawsze. Teraz wychodzi najbliższym brzegiem.
    setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 4 });
    setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
    // Kwadrat 2.4 × 2.4 przeciwnie do zegara — bryła po lewej krawędzi (solidSide 1).
    const corners: [number, number][] = [[-1.2, -1.2], [1.2, -1.2], [1.2, 1.2], [-1.2, 1.2]];
    const pts: S.Particle[] = [];
    for (let k = 0; k < 4; k++) {
      const [ax, ay] = corners[k]!;
      const [bx, by] = corners[(k + 1) % 4]!;
      for (let j = 0; j < 6; j++) pts.push(mkParticle([ax + ((bx - ax) * j) / 6, ay + ((by - ay) * j) / 6], { isStatic: true, radius: 0.05 }));
    }
    const n = pts.length;
    spawnMesh(p, pts, pts.map((_, i) => mkDistance(i, (i + 1) % n, 0.4, { isBoundary: true, solidSide: 1 })));
    const sp = 0.1;
    const inside: S.MpmParticle[] = [];
    for (let x = -0.8; x <= 0.8; x += sp) {
      for (let y = -0.8; y <= 0.8; y += sp) {
        const steam = (Math.round(x / sp) + Math.round(y / sp)) % 2 === 0;
        inside.push(
          mkMpmParticle(
            [x, y],
            steam ? { material: "steam", mass: 0.6 * sp * sp, radius: sp / 2, temp: 150 } : { material: "water", mass: sp * sp, radius: sp / 2 },
          ),
        );
      }
    }
    p.spawnMpm(inside);
    stepN(p, 200);
    const rb = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    assertFinite(rb, "5.29");
    const stuck = rb.filter((q) => Math.abs(q.pos[0]) < 1.15 && Math.abs(q.pos[1]) < 1.15);
    const speed = Math.max(...rb.filter((q) => q.material === "water").map((q) => Math.hypot(q.vel[0], q.vel[1])));
    assert(
      stuck.length <= rb.length * 0.02,
      `MPM zostało w środku bryły: ${stuck.length} z ${rb.length} (np. ${stuck[0]?.material} @ ${stuck[0]?.pos.map((v) => v.toFixed(2))})`,
    );
    assert(speed < 30, `wypchnięcie wystrzeliło wodę: ${speed.toFixed(1)} wu/s`);
  }),

  test("5.30 rzadkie ziarna żwiru spadają na podłoże i leżą na nim, nie wiszą nad nim ani nad sobą", async (p) => {
    // Siatka MPM rozmazuje masę cząstki na ~1.5 komórki: samotne ziarna wisiały na poduszce nad
    // ziemią, a ziarno zrzucone na inne zatrzymywało się nad nim w odstępie rzędu jądra. Rzadkie
    // sypkie lecą teraz balistycznie i lądują na krawędzi (CCD z tarciem).
    try {
      p.mpmCellSize = 0.25;
      setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 10], substeps: 4 });
      setForce(p, 0, { force: [0, -15], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
      const pts: S.Particle[] = [];
      for (let x = -8; x <= 8 + 1e-6; x += 0.5) pts.push(mkParticle([x, 0], { isStatic: true, radius: 0.05 }));
      spawnMesh(p, pts, pts.slice(1).map((_, i) => mkDistance(i, i + 1, 0.5, { isBoundary: true, solidSide: 2 })));
      const sp = 0.08;
      const grain = (x: number, y: number) => mkMpmParticle([x, y], { material: "gravel", mass: sp * sp * S.DEFAULT_FLUID_MATERIALS.gravel.density, radius: sp / 2 });
      // Rząd ziaren co 0.4 wu i nad co drugim drugie, 1 wu wyżej.
      const grains: S.MpmParticle[] = [];
      for (let k = 0; k < 8; k++) grains.push(grain(-3 + k * 0.4, 0.6));
      for (let k = 0; k < 8; k += 2) grains.push(grain(-3 + k * 0.4, 1.6));
      p.spawnMpm(grains);
      stepN(p, 240);
      const rb = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
      assertFinite(rb, "5.30");
      const heights = rb.map((q) => q.pos[1]).sort((a, b) => b - a);
      const speed = Math.max(...rb.map((q) => Math.hypot(q.vel[0], q.vel[1])));
      // Leżące ziarno: środek ~promień kontaktu nad konturem (0.05 + 0.04 + skórka) — nie 0.3+.
      assert(heights[0]! < 0.25, `ziarno wisi nad podłożem albo nad innym: najwyżej y=${heights[0]!.toFixed(2)} [${heights.map((h) => h.toFixed(2)).join(" ")}]`);
      assert(speed < 0.5, `ziarna się nie uspokoiły: ${speed.toFixed(2)} wu/s`);
    } finally {
      p.mpmCellSize = 0.5;
    }
  }),

  test("5.31 napęd z limitem przyspieszenia (accel): lądowanie z pędem na zboczu hamuje poślizgiem; strome zbocze (slopeNy) ma tarcie stopy zamiast lodu", async (p) => {
    // Hamowanie stopy ograniczał tylko nacisk·μ, a przy lądowaniu nacisk jest ogromny: postać spadająca
    // na zbocze z pędem stawała w jednym podkroku. Stromiej niż minNy nie było ani napędu, ani tarcia
    // (cząstki postaci mają friction 0, żeby ściany nie zjadały skoków) — zjeżdżała jak po lodzie.
    const g = 9.81;
    const subDt = 0.016 / 4;
    type Traction = { speed: number; grip: number; minNy?: number; accel?: number; slopeNy?: number };
    const run = async (deg: number, at: number, drop: number, steps: number, traction: Traction) => {
      p.reset();
      setParams(p, { damping: 1, substeps: 4, collisionIterations: 3, worldBounds: [-30, -30, 30, 30] });
      setGlobalForce(p, [0, -g]);
      const ground = groundLine(p, deg, 7, 0.8);
      const contact = ground.at(at, 0.2);
      spawnMesh(p, [mkParticle([contact[0], contact[1] + drop], { radius: 0.2, friction: 0 })]);
      p.setGroupTraction(p.particles[ground.count]!.collisionGroupId, traction);
      stepN(p, steps);
      const q = (await p.readParticlesBack())[ground.count]!;
      assertFinite([q], "5.31");
      const v = velOf(q, subDt);
      // + = w dół zbocza (dir wskazuje pod górę).
      return {
        down: -(v[0] * ground.dir[0] + v[1] * ground.dir[1]),
        slid: -((q.pos[0] - contact[0]) * ground.dir[0] + (q.pos[1] - contact[1]) * ground.dir[1]),
      };
    };
    // Zrzut z 1 wu na zbocze 30°: ląduje po ~0.45 s (28 kroków) z ~2.2 wu/s w dół zbocza.
    const oldEarly = await run(30, 2, 1, 32, { speed: 0, grip: 1 });
    const newEarly = await run(30, 2, 1, 32, { speed: 0, grip: 1, accel: 12 });
    const oldLate = await run(30, 2, 1, 120, { speed: 0, grip: 1 });
    const newLate = await run(30, 2, 1, 120, { speed: 0, grip: 1, accel: 12 });
    assert(oldEarly.down < 0.4, `bez limitu lądowanie zatrzymuje w miejscu, było ${oldEarly.down.toFixed(2)} wu/s`);
    assert(newEarly.down > 0.8, `z limitem 12 wu/s² tuż po lądowaniu powinna jeszcze jechać w dół, było ${newEarly.down.toFixed(2)} wu/s`);
    assert(Math.abs(newLate.down) < 0.15, `z limitem większym niż g·sin30° w końcu staje, było ${newLate.down.toFixed(2)} wu/s`);
    assert(newLate.slid > oldLate.slid + 0.1, `z limitem powinna dojechać dalej: ${newLate.slid.toFixed(2)} vs ${oldLate.slid.toFixed(2)}`);
    // Zbocze 65° (normalna.y 0.42 < minNy 0.5): bez pasa tarcia lód (g·sin65° = 8.9 wu/s²), z slopeNy
    // tarcie stopy (g·(sin − μ·cos) = 4.7 wu/s²), a napęd pod górę nic tu nie robi.
    const ice = await run(65, 3, 0, 30, { speed: 0, grip: 1 });
    const rub = await run(65, 3, 0, 30, { speed: 0, grip: 1, slopeNy: 0.2 });
    const climb = await run(65, 3, 0, 30, { speed: 3, grip: 1, slopeNy: 0.2 });
    assert(ice.down > 3.6, `bez slopeNy na 65° zjeżdża jak po lodzie (~4.3 wu/s po 0.48 s), było ${ice.down.toFixed(2)}`);
    assert(rub.down > 1 && rub.down < ice.down * 0.7, `ze slopeNy zjeżdża hamowana (~2.3 wu/s), było ${rub.down.toFixed(2)} (lód ${ice.down.toFixed(2)})`);
    assert(Math.abs(climb.down - rub.down) < 0.4, `na zboczu stromszym niż minNy napęd nie działa: ${climb.down.toFixed(2)} vs ${rub.down.toFixed(2)}`);
  }),

  test("5.32 napęd: hamowanie przy nadmiernej prędkości (brake) — zbiegając ze zbocza stromszego niż brake/g przyspiesza, puszczona gałka dalej stoi", async (p) => {
    // Napęd trzymał zadaną prędkość na każdym zboczu, więc zbieganie z 50° wyglądało jak spacer.
    const g = 9.81;
    const subDt = 0.016 / 4;
    type Traction = { speed: number; grip: number; accel?: number; brake?: number };
    const run = async (steps: number, traction: Traction) => {
      p.reset();
      setParams(p, { damping: 1, substeps: 4, collisionIterations: 3, worldBounds: [-30, -30, 30, 30] });
      setGlobalForce(p, [0, -g]);
      const ground = groundLine(p, 30, 7, 0.8);
      const start = ground.at(4, 0.2);
      spawnMesh(p, [mkParticle(start, { radius: 0.2, friction: 0 })]);
      p.setGroupTraction(p.particles[ground.count]!.collisionGroupId, traction);
      stepN(p, steps);
      const q = (await p.readParticlesBack())[ground.count]!;
      assertFinite([q], "5.32");
      const v = velOf(q, subDt);
      // + = w dół zbocza (dir i styczna napędu wskazują pod górę, więc bieg w dół to speed < 0).
      return {
        down: -(v[0] * ground.dir[0] + v[1] * ground.dir[1]),
        slid: -((q.pos[0] - start[0]) * ground.dir[0] + (q.pos[1] - start[1]) * ground.dir[1]),
      };
    };
    const hold = await run(70, { speed: -2, grip: 1, accel: 20 });
    const free = await run(70, { speed: -2, grip: 1, accel: 20, brake: 2 });
    const stop = await run(70, { speed: 0, grip: 1, accel: 20, brake: 2 });
    assert(Math.abs(hold.down - 2) < 0.3, `bez brake bieg w dół trzyma zadane 2 wu/s, było ${hold.down.toFixed(2)}`);
    // g·sin30° = 4.9 > brake 2: po dobiegnięciu do 2 wu/s przyspiesza o ~2.9 wu/s² (po 1.1 s ~4.8).
    assert(free.down > 3.2, `z brake 2 wu/s² zbiegając z 30° powinna przyspieszać, było ${free.down.toFixed(2)} wu/s`);
    assert(Math.abs(stop.down) < 0.15 && Math.abs(stop.slid) < 0.05, `puszczona gałka hamuje pełnym accel i stoi: v ${stop.down.toFixed(2)}, przesunięcie ${stop.slid.toFixed(3)}`);
  }),

  test("5.33 pole spin: kręci przypiętą bryłą wokół środka masy do zadanej ω bez siły wypadkowej, a koło z tarciem toczy się po podłożu", async (p) => {
    // Silnik koła na GPU. Wir (vortex) kręci wokół punktu z CPU, a koło przy 4 wu/s ucieka z niego
    // o ~0.07 wu w ciągu klatki — wychodziły fałszywe siły wypadkowe. Spin kręci wokół środka masy.
    const subDt = 0.016 / 4;
    const n = 12;
    const R = 0.5;
    const ring = (center: [number, number], o: { mass?: number; vel?: [number, number] } = {}) => {
      const pts = Array.from({ length: n }, (_, i) =>
        mkParticle([center[0] + Math.cos((2 * Math.PI * i) / n) * R, center[1] + Math.sin((2 * Math.PI * i) / n) * R], { radius: 0.1, friction: 0.8, ...o }),
      );
      const chord = (k: number) => 2 * R * Math.sin((Math.PI * k) / n);
      const cons: S.Constraint[] = [];
      // Obwód przeciwnie do zegara — bryła po lewej (solidSide 1); średnice i co druga — sztywność.
      for (let i = 0; i < n; i++) cons.push(mkDistance(i, (i + 1) % n, chord(1), { isBoundary: true, solidSide: 1 }));
      for (let i = 0; i < n / 2; i++) cons.push(mkDistance(i, i + n / 2, 2 * R));
      for (let i = 0; i < n; i++) cons.push(mkDistance(i, (i + 2) % n, chord(2)));
      spawnMesh(p, pts, cons);
    };
    const motion = (rb: S.Particle[], start: number) => {
      let cx = 0, cy = 0, vx = 0, vy = 0;
      for (let k = 0; k < n; k++) {
        const q = rb[start + k]!;
        const v = velOf(q, subDt);
        cx += q.pos[0] / n;
        cy += q.pos[1] / n;
        vx += v[0] / n;
        vy += v[1] / n;
      }
      let L = 0, I = 0;
      for (let k = 0; k < n; k++) {
        const q = rb[start + k]!;
        const v = velOf(q, subDt);
        const rx = q.pos[0] - cx, ry = q.pos[1] - cy;
        L += rx * (v[1] - vy) - ry * (v[0] - vx);
        I += rx * rx + ry * ry;
      }
      return { c: [cx, cy], v: [vx, vy], w: L / I };
    };
    // 1. W próżni (bez grawitacji): ω dochodzi do zadanej 4 rad/s, a środek stoi w miejscu.
    setParams(p, { damping: 1, substeps: 4, collisionIterations: 3, worldBounds: [-30, -30, 30, 30] });
    ring([0, 0]);
    setForce(p, 0, { field: "spin", force: [4, 0], size: [100, 100, 0, 0], objectId: p.particles[0]!.objectId, driveGain: 20 });
    stepN(p, 60);
    const rb1 = await p.readParticlesBack();
    assertFinite(rb1, "5.33 próżnia");
    const free = motion(rb1, 0);
    assert(Math.abs(free.w - 4) < 0.4, `spin powinien rozkręcić pierścień do 4 rad/s, było ${free.w.toFixed(2)}`);
    assert(
      Math.hypot(free.v[0], free.v[1]) < 0.05 && Math.hypot(free.c[0], free.c[1]) < 0.05,
      `spin nie może pchać bryły: v (${free.v.map((x) => x.toFixed(3))}), środek (${free.c.map((x) => x.toFixed(3))})`,
    );
    // 2. Na podłożu z tarciem: ω = −6 rad/s (zgodnie z zegarem) toczy w prawo z v ≈ |ω|·0.6 ≈ 3.6 wu/s.
    p.reset();
    setParams(p, { damping: 1, substeps: 4, collisionIterations: 3, worldBounds: [-30, -30, 30, 30] });
    setGlobalForce(p, [0, -9.81]);
    const ground = groundLine(p, 0, 8, 0.8);
    ring(ground.at(-3, R + 0.1));
    setForce(p, 1, { field: "spin", force: [-6, 0], size: [100, 100, 0, 0], objectId: p.particles[ground.count]!.objectId, driveGain: 20, driveMaxAccel: 60 });
    stepN(p, 90);
    const rb2 = await p.readParticlesBack();
    assertFinite(rb2, "5.33 podłoże");
    const roll = motion(rb2, ground.count);
    assert(roll.v[0] > 2.4 && roll.v[0] < 4.2, `koło kręcone spinem powinno toczyć się w prawo ~3.6 wu/s, było ${roll.v[0].toFixed(2)}`);
    assert(Math.abs(roll.w + 6) < 1, `na podłożu ω powinna trzymać się zadanej (−6), było ${roll.w.toFixed(2)}`);
    // 3. Lekka bryła w locie (masa cząstki jak postać theminer: m·GROUP_MOTION_SCALE ≈ 72.5): serwo z ω = 0
    // i dużym wzmocnieniem trzyma obrót, a prędkości nie zmienia. Gdy Σ m i Σ m·v zaokrąglały się osobno,
    // średnia prędkość bryły wychodziła za duża i serwo ją rozpędzało.
    p.reset();
    setParams(p, { damping: 1, substeps: 4, collisionIterations: 3, worldBounds: [-30, -30, 30, 30] });
    ring([-10, 0], { mass: 0.0177, vel: [3 * subDt, 0] });
    setForce(p, 0, { field: "spin", force: [0, 0], size: [100, 100, 0, 0], objectId: p.particles[0]!.objectId, driveGain: 900 });
    stepN(p, 60);
    const rb3 = await p.readParticlesBack();
    assertFinite(rb3, "5.33 lekka bryła");
    const coast = motion(rb3, 0);
    assert(
      Math.abs(coast.v[0] - 3) < 0.03 && Math.abs(coast.v[1]) < 0.03 && Math.abs(coast.w) < 0.05,
      `spin z ω = 0 nie może rozpędzać lekkiej bryły: v (${coast.v.map((x) => x.toFixed(3))}), ω ${coast.w.toFixed(3)}`,
    );
  }),

  test("5.34 raport kontaktów grupy: podpora z normalną, ściana z boku, sufit, żwir i woda — tylko dla włączonych grup", async (p) => {
    sandboxProfile(p);
    // Gra zgadywała kontakt sondami geometrii: ściana obok albo coś nad głową psuło „stoi" i skok,
    // a żwiru (MPM) sondy nie widziały wcale. Salina zbiera prawdziwe kontakty grupy przez krok.
    const n = 12;
    const R = 0.5;
    const ring = (center: [number, number]) => {
      const pts = Array.from({ length: n }, (_, i) =>
        mkParticle([center[0] + Math.cos((2 * Math.PI * i) / n) * R, center[1] + Math.sin((2 * Math.PI * i) / n) * R], { radius: 0.1, friction: 0.5 }),
      );
      const chord = (k: number) => 2 * R * Math.sin((Math.PI * k) / n);
      const cons: S.Constraint[] = [];
      for (let i = 0; i < n; i++) cons.push(mkDistance(i, (i + 1) % n, chord(1), { isBoundary: true, solidSide: 1 }));
      for (let i = 0; i < n / 2; i++) cons.push(mkDistance(i, i + n / 2, 2 * R));
      for (let i = 0; i < n; i++) cons.push(mkDistance(i, (i + 2) % n, chord(2)));
      const start = p.particleCount;
      spawnMesh(p, pts, cons);
      return p.particles[start]!.collisionGroupId;
    };
    const line = (a: [number, number], b: [number, number], side: number) => {
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const k = Math.max(1, Math.round(len / 0.5));
      const pts: S.Particle[] = [];
      for (let i = 0; i <= k; i++) pts.push(mkParticle([a[0] + ((b[0] - a[0]) * i) / k, a[1] + ((b[1] - a[1]) * i) / k], { isStatic: true, radius: 0.1, friction: 0.8 }));
      spawnMesh(p, pts, pts.slice(1).map((_, i) => mkDistance(i, i + 1, len / k, { isBoundary: true, solidSide: side })));
    };
    const scene = () => {
      p.reset();
      setParams(p, { damping: 1, substeps: 4, collisionIterations: 3, worldBounds: [-30, -30, 30, 30] });
      setGlobalForce(p, [0, -9.81]);
    };
    // 1. Na podłodze: podpora w górę, bez boków i sufitu; grupa bez raportu — same zera.
    scene();
    line([-6, 0], [6, 0], 2);
    const g1 = ring([0, R + 0.2 + 0.05]);
    const g2 = ring([3, R + 0.2 + 0.05]);
    p.setGroupContactReport(g1, true);
    stepN(p, 60);
    let words = await p.readContactReport();
    const floor = decodeGroupContacts(words, g1);
    const off = decodeGroupContacts(words, g2);
    assert(floor.support.count > 0 && floor.support.ny > 0.95, `na podłodze podpora w górę: ${JSON.stringify(floor.support)}`);
    assert(floor.left === 0 && floor.right === 0 && floor.ceiling === 0, `na podłodze bez boków i sufitu: ${JSON.stringify(floor)}`);
    assert(floor.all.count > 0 && floor.all.ny > 0.95, `normalna wszystkich kontaktów na podłodze w górę: ${JSON.stringify(floor.all)}`);
    assert((floor.flags & CONTACT_FLAGS.static) !== 0, `podłoga to nieruchoma krawędź: flagi ${floor.flags}`);
    assert(off.support.count === 0 && off.flags === 0, `grupa bez raportu nic nie zbiera: ${JSON.stringify(off)}`);
    // 2. Dociśnięte w prawo do ściany: kontakt z prawej, dalej podpora.
    scene();
    line([-6, 0], [6, 0], 2);
    line([1.2, 0], [1.2, 3], 1);
    const gw = ring([0.5, R + 0.2 + 0.05]);
    p.setGroupContactReport(gw, true);
    setForce(p, 1, { force: [8, 0], size: [100, 100, 0, 0], objectId: p.particles[p.particleCount - n]!.objectId });
    stepN(p, 60);
    words = await p.readContactReport();
    const wall = decodeGroupContacts(words, gw);
    assert(wall.right > 0 && wall.left === 0, `ściana z prawej: right ${wall.right}, left ${wall.left}`);
    assert(wall.all.nx < -0.2, `normalna wszystkich kontaktów odchyla się od ściany (w lewo): ${JSON.stringify(wall.all)}`);
    assert(wall.support.count > 0, `przy ścianie dalej stoi na podłodze: ${JSON.stringify(wall.support)}`);
    // 3. Wypchnięte w górę pod sufit: sufit bez podpory.
    scene();
    line([6, 2], [-6, 2], 2);
    const gc = ring([0, 2 - R - 0.2 - 0.05]);
    p.setGroupContactReport(gc, true);
    setForce(p, 1, { force: [0, 25], size: [100, 100, 0, 0], objectId: p.particles[p.particleCount - n]!.objectId });
    stepN(p, 60);
    words = await p.readContactReport();
    const ceil = decodeGroupContacts(words, gc);
    assert(ceil.ceiling > 0 && ceil.support.count === 0, `pod sufitem: ceiling ${ceil.ceiling}, podpora ${ceil.support.count}`);
    assert(ceil.all.count > 0 && ceil.all.ny < -0.9, `normalna wszystkich kontaktów pod sufitem w dół: ${JSON.stringify(ceil.all)}`);
    // 4. Na warstwie żwiru (nie dotyka podłogi XPBD): podpora z sypkiego MPM.
    scene();
    line([-6, 0], [6, 0], 2);
    line([-3, 0], [-3, 2], 1);
    line([3, 2], [3, 0], 1);
    const sp = 0.25;
    const grains: S.MpmParticle[] = [];
    for (let x = -2.8; x <= 2.8; x += sp) for (let y = 0.35; y <= 0.9; y += sp) grains.push(mkMpmParticle([x, y], { material: "gravel", mass: sp * sp * S.DEFAULT_FLUID_MATERIALS.gravel.density, radius: 0.2 }));
    p.spawnMpm(grains);
    stepN(p, 30);
    const gg = ring([0, 0.9 + 0.2 + R + 0.3]);
    p.setGroupContactReport(gg, true);
    stepN(p, 90);
    words = await p.readContactReport();
    const gravel = decodeGroupContacts(words, gg);
    assert(gravel.mpmSupport > 0 && (gravel.flags & CONTACT_FLAGS.mpmSolid) !== 0, `na żwirze podpora z sypkiego MPM: ${JSON.stringify(gravel)}`);
    assert(gravel.all.count > 0 && gravel.all.ny > 0.5, `żwir wchodzi do normalnej wszystkich kontaktów (w górę): ${JSON.stringify(gravel.all)}`);
    assert(gravel.granular.count > 0 && gravel.granular.ny > 0.5, `kontakty z sypkim: średnia normalna w górę (leży na żwirze): ${JSON.stringify(gravel.granular)}`);
    assertApprox(gravel.granular.density, S.DEFAULT_FLUID_MATERIALS.gravel.density, 0.05, "średnia gęstość sypkiego w raporcie (żwir)");
    // 5. W wodzie: flaga płynu, bez podpory z MPM.
    scene();
    line([-6, 0], [6, 0], 2);
    line([-2, 0], [-2, 3], 1);
    line([2, 3], [2, 0], 1);
    const drops: S.MpmParticle[] = [];
    for (let x = -1.8; x <= 1.8; x += 0.2) for (let y = 0.2; y <= 2.2; y += 0.2) drops.push(mkMpmParticle([x, y], { material: "water", mass: 0.04, radius: 0.1 }));
    p.spawnMpm(drops);
    stepN(p, 30);
    const gwet = ring([0, 1.4]);
    p.setGroupContactReport(gwet, true);
    stepN(p, 60);
    words = await p.readContactReport();
    const wet = decodeGroupContacts(words, gwet);
    assert((wet.flags & CONTACT_FLAGS.mpmFluid) !== 0 && wet.mpmSupport === 0, `w wodzie flaga płynu bez podpory z MPM: ${JSON.stringify(wet)}`);
  }),

  test("5.36 raport kontaktów: płyn wokół ciała — liczba, średnia normalna (zanurzenie) i prąd", async (p) => {
    // Gra nie wiedziała, jak głęboko ciało siedzi w wodzie (flaga płynu mówi tylko „dotyka").
    // Normalne kontaktów z płynem: woda tylko pod spodem → średnia w górę, ciało całe w wodzie →
    // znoszą się. Średnia prędkość płynu to prąd wokół ciała.
    const n = 12;
    const R = 0.5;
    const ring = (center: [number, number]) => {
      const pts = Array.from({ length: n }, (_, i) =>
        mkParticle([center[0] + Math.cos((2 * Math.PI * i) / n) * R, center[1] + Math.sin((2 * Math.PI * i) / n) * R], { radius: 0.1, isStatic: true }),
      );
      const chord = 2 * R * Math.sin(Math.PI / n);
      const start = p.particleCount;
      spawnMesh(p, pts, pts.map((_, i) => mkDistance(i, (i + 1) % n, chord, { isBoundary: true, solidSide: 1 })));
      const g = p.particles[start]!.collisionGroupId;
      p.setGroupContactReport(g, true);
      return g;
    };
    const line = (a: [number, number], b: [number, number], side: number) => {
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const k = Math.max(1, Math.round(len / 0.5));
      const pts: S.Particle[] = [];
      for (let i = 0; i <= k; i++) pts.push(mkParticle([a[0] + ((b[0] - a[0]) * i) / k, a[1] + ((b[1] - a[1]) * i) / k], { isStatic: true, radius: 0.1 }));
      spawnMesh(p, pts, pts.slice(1).map((_, i) => mkDistance(i, i + 1, len / k, { isBoundary: true, solidSide: side })));
    };
    setParams(p, { damping: 1, substeps: 4, worldBounds: [-30, -30, 30, 30] });
    setGlobalForce(p, [0, -9.81]);
    // Zbiornik 6 wu szeroki, woda ~2.4 wu.
    line([-4, 0], [4, 0], 2);
    line([-3, 0], [-3, 4], 1);
    line([3, 4], [3, 0], 1);
    const sp = 0.1;
    const water: S.MpmParticle[] = [];
    for (let x = -2.8; x <= 2.8 + 1e-6; x += sp) for (let y = 0.3; y <= 2.6 + 1e-6; y += sp) water.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
    p.spawnMpm(water);
    stepN(p, 90);
    const rb = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    const ys = rb.map((q) => q.pos[1]).sort((a, b) => a - b);
    const surface = ys[Math.floor(ys.length * 0.98)]!;
    const deep = ring([-1.4, 1.1]);
    const half = ring([1.4, surface]);
    const dry = ring([10, 3]);
    stepN(p, 60);
    let words = await p.readContactReport();
    const rDeep = decodeGroupContacts(words, deep).fluid;
    const rHalf = decodeGroupContacts(words, half).fluid;
    const rDry = decodeGroupContacts(words, dry).fluid;
    const mag = (f: { nx: number; ny: number }) => Math.hypot(f.nx, f.ny);
    console.log(`[TESTS] 5.36 powierzchnia ${surface.toFixed(2)} | głęboko ${JSON.stringify(rDeep)} |n| ${mag(rDeep).toFixed(2)} | na powierzchni ${JSON.stringify(rHalf)} |n| ${mag(rHalf).toFixed(2)}`);
    assert(rDry.count === 0, `suchy pierścień bez kontaktów z płynem: ${JSON.stringify(rDry)}`);
    assert(rDeep.count > 0 && mag(rDeep) < 0.3, `cały w wodzie: normalne powinny się znosić: ${JSON.stringify(rDeep)}`);
    assert(rHalf.count > 0 && rHalf.ny > 0.45, `na powierzchni woda pod spodem — średnia normalna w górę: ${JSON.stringify(rHalf)}`);
    // Prąd: woda pchana w prawo.
    setForce(p, 1, { force: [25, 0], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: false });
    stepN(p, 8);
    words = await p.readContactReport();
    const flow = decodeGroupContacts(words, deep).fluid;
    console.log(`[TESTS] 5.36 prąd ${JSON.stringify(flow)}`);
    assert(flow.vx > 0.5, `prąd w prawo wokół ciała: ${JSON.stringify(flow)}`);
  }),

  test("5.37 sprzężenie grupy z MPM: odsprzężona od płynu bryła tonie, ale wody nie przenika; od żwiru nie — stoi na nim", async (p) => {
    sandboxProfile(p);
    // Siatka MPM trzyma wodę komórkę od krawędzi ciała: wypór był zawyżony, a pod ciałem na dnie
    // wody nie było wcale (słup wody dociskał je do dna). Postać może z płynem nie wymieniać sił
    // (pływanie liczy gra), a na żwirze dalej stać.
    const n = 12;
    const R = 0.5;
    const ring = (center: [number, number]) => {
      const pts = Array.from({ length: n }, (_, i) =>
        mkParticle([center[0] + Math.cos((2 * Math.PI * i) / n) * R, center[1] + Math.sin((2 * Math.PI * i) / n) * R], { radius: 0.1, mass: 0.03 }),
      );
      const chord = (k: number) => 2 * R * Math.sin((Math.PI * k) / n);
      const cons: S.Constraint[] = [];
      for (let i = 0; i < n; i++) cons.push(mkDistance(i, (i + 1) % n, chord(1), { isBoundary: true, solidSide: 1 }));
      for (let i = 0; i < n / 2; i++) cons.push(mkDistance(i, i + n / 2, 2 * R));
      for (let i = 0; i < n; i++) cons.push(mkDistance(i, (i + 2) % n, chord(2)));
      const start = p.particleCount;
      spawnMesh(p, pts, cons);
      return { start, group: p.particles[start]!.collisionGroupId };
    };
    const line = (a: [number, number], b: [number, number], side: number) => {
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const k = Math.max(1, Math.round(len / 0.5));
      const pts: S.Particle[] = [];
      for (let i = 0; i <= k; i++) pts.push(mkParticle([a[0] + ((b[0] - a[0]) * i) / k, a[1] + ((b[1] - a[1]) * i) / k], { isStatic: true, radius: 0.1 }));
      spawnMesh(p, pts, pts.slice(1).map((_, i) => mkDistance(i, i + 1, len / k, { isBoundary: true, solidSide: side })));
    };
    const centerY = (rb: S.Particle[], start: number) => rb.slice(start, start + n).reduce((s, q) => s + q.pos[1], 0) / n;
    const tank = (x0: number, material: "water" | "gravel", top: number) => {
      line([x0 - 2.5, 0], [x0 + 2.5, 0], 2);
      line([x0 - 2, 0], [x0 - 2, 4], 1);
      line([x0 + 2, 4], [x0 + 2, 0], 1);
      const sp = 0.1;
      const parts: S.MpmParticle[] = [];
      for (let x = x0 - 1.8; x <= x0 + 1.8 + 1e-6; x += sp) {
        for (let y = 0.3; y <= top + 1e-6; y += sp) {
          parts.push(
            material === "water"
              ? mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 })
              : mkMpmParticle([x, y], { material: "gravel", mass: sp * sp * S.DEFAULT_FLUID_MATERIALS.gravel.density, radius: 0.08 }),
          );
        }
      }
      p.spawnMpm(parts);
    };
    setParams(p, { damping: 1, substeps: 4, collisionIterations: 3, worldBounds: [-30, -30, 30, 30] });
    setGlobalForce(p, [0, -9.81]);
    tank(-6, "water", 2.4);
    tank(0, "water", 2.4);
    tank(6, "gravel", 1.2);
    tank(12, "gravel", 1.2);
    tank(18, "water", 2.4);
    stepN(p, 60);
    const floats = ring([-6, 3.3]);
    const sinks = ring([0, 3.3]);
    const stands = ring([6, 2.2]);
    const falls = ring([12, 2.2]);
    const restored = ring([18, 3.3]);
    p.setGroupMpmCoupling(sinks.group, { fluid: 0 });
    p.setGroupMpmCoupling(stands.group, { fluid: 0 });
    p.setGroupMpmCoupling(falls.group, { granular: 0 });
    p.setGroupMpmCoupling(restored.group, { fluid: 0 });
    // Zasypany: nieruchomy pierścień na dnie pustego zbiornika, żwir sypany na niego z góry (lekki
    // pierścień zgniatał się pod żwirem o dno i wybijał go w górę).
    line([21.5, 0], [26.5, 0], 2);
    line([22, 0], [22, 4], 1);
    line([26, 4], [26, 0], 1);
    const buriedStart = p.particleCount;
    {
      const pts = Array.from({ length: n }, (_, i) =>
        mkParticle([24 + Math.cos((2 * Math.PI * i) / n) * R, 0.7 + Math.sin((2 * Math.PI * i) / n) * R], { radius: 0.1, isStatic: true }),
      );
      const chord = 2 * R * Math.sin(Math.PI / n);
      spawnMesh(p, pts, pts.map((_, i) => mkDistance(i, (i + 1) % n, chord, { isBoundary: true, solidSide: 1 })));
    }
    const buriedRing = { start: buriedStart, group: p.particles[buriedStart]!.collisionGroupId };
    p.setGroupContactReport(buriedRing.group, true);
    const pile: S.MpmParticle[] = [];
    for (let x = 22.2; x <= 25.8 + 1e-6; x += 0.1) for (let y = 1.4; y <= 2.8 + 1e-6; y += 0.1) pile.push(mkMpmParticle([x, y], { material: "gravel", mass: 0.01 * S.DEFAULT_FLUID_MATERIALS.gravel.density, radius: 0.08 }));
    p.spawnMpm(pile);
    // Wpada do wody odsprzężony; w połowie głębokości (zanim siądzie na dnie — tam wody pod nim nie
    // ma i nic go nie wypycha) null przywraca pełną reakcję.
    stepN(p, 24);
    const yMid = centerY(await p.readParticlesBack(), restored.start);
    p.setGroupMpmCoupling(restored.group, null);
    stepN(p, 126);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.37");
    const yFloat = centerY(rb, floats.start);
    const ySink = centerY(rb, sinks.start);
    const yStand = centerY(rb, stands.start);
    const yFall = centerY(rb, falls.start);
    console.log(`[TESTS] 5.37 pływa ${yFloat.toFixed(2)} tonie ${ySink.toFixed(2)} na żwirze ${yStand.toFixed(2)} przez żwir ${yFall.toFixed(2)}`);
    assert(yFloat > 2.0, `lekki pierścień z pełnym sprzężeniem pływa: środek na ${yFloat.toFixed(2)}`);
    assert(ySink < 1.0, `odsprzężony od płynu tonie jak w powietrzu: środek na ${ySink.toFixed(2)}`);
    assert(yStand > 1.2, `odsprzężony od płynu dalej stoi na żwirze: środek na ${yStand.toFixed(2)}`);
    assert(yFall < 1.0, `odsprzężony od sypkiego przelatuje przez żwir: środek na ${yFall.toFixed(2)}`);
    // Raport kontaktów: zasypany na dnie — żwir naciska z góry (średnia normalna od sypkiego w dół).
    const buried = decodeGroupContacts(await p.readContactReport(), buriedRing.group).granular;
    assert(buried.count > 0 && buried.ny < -0.15, `zasypany pierścień: żwir powinien naciskać z góry: ${JSON.stringify(buried)}`);
    // Woda dalej widzi odsprzężony pierścień jako ścianę — nie wchodzi do środka.
    const poly = rb.slice(sinks.start, sinks.start + n).map((q) => q.pos);
    const water = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0 && q.material === "water");
    const inside = water.filter((q) => pointInPolygon(q.pos, poly)).length;
    assert(inside <= 3, `woda w środku odsprzężonego pierścienia: ${inside}`);
    const back = centerY(rb, restored.start);
    assert(yMid > 0.8 && yMid < 2.6, `pierścień do przywrócenia powinien być w połowie wody: ${yMid.toFixed(2)}`);
    assert(back > 2.0, `po przywróceniu sprzężenia pierścień wypływa: z ${yMid.toFixed(2)} na ${back.toFixed(2)}`);
  }),

  test("5.35 zdarzenia zerwania więzów: przeciążony zrywalny więz zgłasza swój indeks raz (i broken w kopii CPU), niezrywalny nic", async (p) => {
    // Gra nie wiedziała, że więz pękł na GPU (owoc oderwany od łodygi zostawał w logice na roślinie,
    // zapis z CPU mógł więz „wskrzesić"). Salina zbiera indeksy zerwanych więzów w pierścieniu.
    setParams(p, { damping: 1, substeps: 4, worldBounds: [-30, -30, 30, 30] });
    setGlobalForce(p, [0, -9.81]);
    // Dwie nieruchome kotwice z ciężarkami: lewy więz miękki i zrywalny (próg 1%), prawy sztywny bez progu.
    const pts = [
      mkParticle([-2, 2], { isStatic: true, radius: 0.1 }),
      mkParticle([-2, 1], { radius: 0.1, mass: 5 }),
      mkParticle([2, 2], { isStatic: true, radius: 0.1 }),
      mkParticle([2, 1], { radius: 0.1, mass: 5 }),
    ];
    const first = p.constraintCount;
    spawnMesh(p, pts, [mkDistance(0, 1, 1, { compliance: 1e-2, breakThreshold: 0.01 }), mkDistance(2, 3, 1, { compliance: 1e-4 })]);
    stepN(p, 60);
    const ids = await p.readConstraintBreaks();
    assert(ids.length === 1 && ids[0] === first, `zgłoszony powinien być tylko zrywalny więz #${first}: [${ids.join(", ")}]`);
    const c = p.constraints[first]!;
    assert(c.kind === "distance_constraint" && c.broken, "kopia CPU zerwanego więzu ma broken = true");
    const rb = await p.readParticlesBack();
    assert(rb[1]!.pos[1] < 0, `ciężarek na zerwanym więzie powinien spaść, y=${rb[1]!.pos[1].toFixed(2)}`);
    assert(Math.abs(rb[3]!.pos[1] - 1) < 0.3, `ciężarek na niezrywalnym wisi, y=${rb[3]!.pos[1].toFixed(2)}`);
    stepN(p, 10);
    const again = await p.readConstraintBreaks();
    assert(again.length === 0, `zerwanie zgłasza się raz: drugi odczyt [${again.join(", ")}]`);
  }),

  test("5.42 kompaktowanie nie włącza maszynerii pękania: zrywalny więz bez ścianek (łodyga) trzyma bryłę ze ściankami", async (p) => {
    // mniam: owoc (obręcz ze ściankami do renderu, więzy niezrywalne) wisi na zrywalnym więzie
    // dodanym addConstraints do statycznej kotwicy. Spawn włącza markDeadFaces/vertex split tylko
    // dla bryły ze ściankami i zrywalnymi krawędziami; kompaktowanie liczyło flagę od nowa z samych
    // więzów, łodyga ją włączała i po pierwszym GC maszyneria zrywała łodygi (broken bez damage)
    // i rozszczepiała obręcze.
    setParams(p, { damping: 1, substeps: 4, worldBounds: [-30, -30, 30, 30] });
    setGlobalForce(p, [0, -9.81]);
    spawnMesh(p, [mkParticle([0, 2], { isStatic: true, radius: 0.05 })]);
    const body = mkGridMesh([-0.25, 0.5], 2, 2, 0.25, { radius: 0.05, mass: 0.05 });
    const bodyStart = p.particleCount;
    spawnMesh(p, body.particles, body.constraints, body.faces);
    const top = bodyStart + body.outline.find((i) => body.particles[i]!.pos[1] === 1 && body.particles[i]!.pos[0] === 0)!;
    spawnMesh(p, [mkParticle([10, 10], { isStatic: true, radius: 0.05 })]);
    const victim = p.particleCount - 1;
    const link = p.constraintCount;
    p.addConstraints([mkDistance(0, top, 1, { compliance: 1e-7, breakThreshold: 0.01 })]);
    stepN(p, 60);
    let linkNow = -1;
    p.onXpbdCompacted = (_particles, constraints) => {
      linkNow = constraints[link]!;
    };
    assert(await p.degradeXpbdParticles([victim]), "kompaktowanie cząstki-ofiary");
    assert(linkNow >= 0, `łodyga zgubiona przy kompaktowaniu (remap ${linkNow})`);
    stepN(p, 120);
    const c = (await p.readConstraintsBack(p.constraintCount))[linkNow]!;
    assert(c.kind === "distance_constraint" && !c.broken, `łodyga po kompaktowaniu zerwana (broken=${(c as S.DistanceConstraint).broken})`);
    // Ofiara była za bryłą — indeksy bryły bez zmian.
    const y = (await p.readParticlesBack())[top]!.pos[1];
    assert(Math.abs(y - 1) < 0.1, `bryła wisi na łodydze, szczyt y=${y.toFixed(2)}`);
  }),

  test("5.53 rozszczepianie wierzchołków nie zrywa więzów cząstki spoza ścianek (piasta kapsuły), skan sierot jej nie zabiera", async (p) => {
    // theminer: kapsuła postaci ma ścianki tylko na obwódce, piasta jest poza nimi i trzyma się szprych.
    // Zrywalna bryła gdzie indziej włącza maszynerię; co 16 klatek rewriteSplitConstraints brał szprychy
    // za przekątne — piasta nie ma komponentu, więc wszystkie pękały, a skan sierot zamieniał piastę w MPM.
    setParams(p, { damping: 1, substeps: 4, worldBounds: [-30, -30, 30, 30] });
    const glass = mkGridMesh([-3, 0], 2, 2, 0.25, { radius: 0.05, mass: 0.05 });
    for (const c of glass.constraints) (c as S.DistanceConstraint).breakThreshold = 0.5;
    spawnMesh(p, glass.particles, glass.constraints, glass.faces);
    const ring: [number, number][] = [
      [1, 0],
      [2, 0],
      [1.5, 0.8],
    ];
    const hubPos: [number, number] = [1.5, 0.3];
    const capStart = p.particleCount;
    const hub = capStart + 3;
    const capC = p.constraintCount;
    spawnMesh(
      p,
      [...ring.map((q) => mkParticle(q, { radius: 0.05, mass: 0.1 })), mkParticle(hubPos, { radius: 0.2, mass: 0.5 })],
      [
        ...[0, 1, 2].map((i) => mkDistance(i, (i + 1) % 3, Math.hypot(ring[(i + 1) % 3]![0] - ring[i]![0], ring[(i + 1) % 3]![1] - ring[i]![1]), { isBoundary: true })),
        ...[0, 1, 2].map((i) => mkDistance(3, i, Math.hypot(ring[i]![0] - hubPos[0], ring[i]![1] - hubPos[1]))),
      ],
      [{ idxA: 0, idxB: 1, idxC: 2, objectId: 0, alive: true, restArea: 0, brokenEdges: 0 }],
    );
    let lost = false;
    p.onXpbdCompacted = (particles) => {
      if ((particles[hub] ?? -1) < 0) lost = true;
    };
    // Kilka pełnych cykli faceComponentPhase (16 klatek) i skanów sierot (co 15); odczyty dają czas obietnicom skanu.
    for (let k = 0; k < 4; k++) {
      stepN(p, 16);
      await p.readParticlesBack();
    }
    const cs = await p.readConstraintsBack(p.constraintCount);
    const spokes = [3, 4, 5].map((k) => cs[capC + k] as S.DistanceConstraint);
    assert(spokes.every((c) => c.kind === "distance_constraint" && !c.broken), `szprychy piasty zerwane: broken=[${spokes.map((c) => c.broken).join(", ")}]`);
    assert(!lost, "piasta usunięta przy kompaktowaniu (skan sierot)");
  }),

  test("5.83 rozszczepianie wierzchołków nie zrywa złączy między bryłami (więzy odległości i kąta z addConstraints)", async (p) => {
    // Złącza Godota (Joints.Build): skrzynka przyspawana do półki więzami odległości, staw kąta przez obie bryły.
    // Łamliwa bryła gdziekolwiek włącza maszynerię; co 16 klatek rewriteSplitConstraints brał więz między siatkami
    // dwóch obiektów za przekątną (końce w różnych komponentach) i zrywał go bez zdarzenia.
    setParams(p, { damping: 1, substeps: 4, worldBounds: [-30, -30, 30, 30] });
    const glass = mkGridMesh([-3, 0], 2, 2, 0.25, { radius: 0.05, mass: 0.05 });
    for (const c of glass.constraints) (c as S.DistanceConstraint).breakThreshold = 0.5;
    spawnMesh(p, glass.particles, glass.constraints, glass.faces);
    const shelf = mkGridMesh([0, 0], 2, 1, 0.25, { radius: 0.05, mass: 0.05, isStatic: true });
    const shelfStart = p.particleCount;
    spawnMesh(p, shelf.particles, shelf.constraints, shelf.faces);
    // Skrzynka 0.15 za prawym bokiem półki (x = 0.5), bez kontaktu.
    const box = mkGridMesh([0.65, 0], 1, 1, 0.25, { radius: 0.05, mass: 0.05 });
    const boxStart = p.particleCount;
    spawnMesh(p, box.particles, box.constraints, box.faces);
    const at = (start: number, mesh: { particles: S.Particle[] }, x: number, y: number) =>
      start + mesh.particles.findIndex((q) => Math.hypot(q.pos[0] - x, q.pos[1] - y) < 1e-6);
    const diagonal = Math.hypot(0.15, 0.25);
    const joints = [
      mkDistance(at(boxStart, box, 0.65, 0), at(shelfStart, shelf, 0.5, 0.25), diagonal),
      mkDistance(at(boxStart, box, 0.65, 0.25), at(shelfStart, shelf, 0.5, 0), diagonal),
      mkDistance(at(boxStart, box, 0.9, 0), at(shelfStart, shelf, 0.25, 0), 0.65),
      mkAngle(at(shelfStart, shelf, 0.25, 0), at(shelfStart, shelf, 0.5, 0), at(boxStart, box, 0.9, 0), Math.PI, {
        minAngle: -0.1, maxAngle: 0.1,
      }),
    ];
    const first = p.constraintCount;
    p.addConstraints(joints);
    for (let k = 0; k < 4; k++) {
      stepN(p, 16);
      await p.readParticlesBack();
    }
    const cs = await p.readConstraintsBack(p.constraintCount);
    const kept = joints.map((_, k) => cs[first + k] as S.DistanceConstraint | S.AngleConstraint);
    assert(kept.every((c) => !c.broken), `złącza zerwane: broken=[${kept.map((c) => c.broken).join(", ")}]`);
    const rb = await p.readParticlesBack();
    const drop = Math.max(...[0, 1, 2, 3].map((k) => Math.abs(rb[boxStart + k]!.pos[1] - box.particles[k]!.pos[1])));
    assert(drop < 0.02, `skrzynka odpadła od półki: przesunięcie ${drop.toFixed(3)} wu`);
  }),

  test("5.84 rozszczepianie wierzchołków nie zrywa stawów między częściami jednego obiektu (joint, ragdoll toya)", async (p) => {
    // Ragdoll toya: części bez wspólnych wierzchołków w JEDNYM MeshObject (jedna grupa kolizji), spięte szpilką
    // (distance o długości 0) i stawem kąta. Części to osobne komponenty ścianek, więc więz między nimi wygląda dla
    // rewriteSplitConstraints jak przekątna przez pęknięcie. Flaga joint mówi, że tak ma być od spawnu.
    setParams(p, { damping: 1, substeps: 4, worldBounds: [-30, -30, 30, 30] });
    const glass = mkGridMesh([-3, 0], 2, 2, 0.25, { radius: 0.05, mass: 0.05 });
    for (const c of glass.constraints) (c as S.DistanceConstraint).breakThreshold = 0.5;
    spawnMesh(p, glass.particles, glass.constraints, glass.faces);
    // Ramię (statyczne) i przedramię jak deski 2×1; lewa kolumna przedramienia pokrywa się z prawą ramienia.
    const arm = mkGridMesh([0, 0], 2, 1, 0.25, { radius: 0.05, mass: 0.05, isStatic: true });
    const fore = mkGridMesh([0.5, 0], 2, 1, 0.25, { radius: 0.05, mass: 0.05 });
    const n = arm.particles.length;
    const shift = <T extends object>(c: T): T => {
      const out = { ...c } as Record<string, unknown>;
      for (const k of ["idxA", "idxB", "idxC"]) if (typeof out[k] === "number") out[k] = (out[k] as number) + n;
      return out as T;
    };
    const at = (mesh: { particles: S.Particle[] }, x: number, y: number, base = 0) =>
      base + mesh.particles.findIndex((q) => Math.hypot(q.pos[0] - x, q.pos[1] - y) < 1e-6);
    const joints: S.Constraint[] = [
      mkDistance(at(arm, 0.5, 0), at(fore, 0.5, 0, n), 0, { isJoint: 1 }),
      mkDistance(at(arm, 0.5, 0.25), at(fore, 0.5, 0.25, n), 0, { isJoint: 1 }),
      mkAngle(at(arm, 0.25, 0), at(arm, 0.5, 0), at(fore, 1, 0, n), Math.PI, { minAngle: -0.1, maxAngle: 0.1, isJoint: 1 }),
    ];
    const start = p.particleCount;
    const first = p.constraintCount + arm.constraints.length + fore.constraints.length;
    spawnMesh(
      p,
      [...arm.particles, ...fore.particles],
      [...arm.constraints, ...fore.constraints.map(shift), ...joints],
      [...arm.faces, ...fore.faces.map(shift)],
    );
    for (let k = 0; k < 4; k++) {
      stepN(p, 16);
      await p.readParticlesBack();
    }
    const cs = await p.readConstraintsBack(p.constraintCount);
    const kept = joints.map((_, k) => cs[first + k] as S.DistanceConstraint | S.AngleConstraint);
    assert(kept.every((c) => !c.broken), `stawy zerwane: broken=[${kept.map((c) => c.broken).join(", ")}]`);
    const rb = await p.readParticlesBack();
    const tip = at(fore, 1, 0, start + n);
    const drop = Math.abs(rb[tip]!.pos[1]);
    assert(drop < 0.02, `przedramię opadło: koniec ${drop.toFixed(3)} wu niżej`);
  }),

  test("5.54 tablice materiałów w kolejności enumów (sól, solanka, sypka sól); sól degraduje się do sypkiej soli", async (p) => {
    // Shader czyta materials[MpmType] i xpbd_materials[SolidType]. Nowe nazwy przesuwają indeksy
    // (enum sortowany alfabetycznie) — każdy materiał musi czytać swoje parametry.
    const view = new DataView(new ArrayBuffer(1));
    const mpm = { ...S.DEFAULT_GAS_MATERIALS, ...S.DEFAULT_FLUID_MATERIALS };
    assert(p.simulation.materials.length === Object.keys(mpm).length, `materials: ${p.simulation.materials.length} zamiast ${Object.keys(mpm).length}`);
    for (const [name, m] of Object.entries(mpm)) {
      S.serializeMpmType(name as S.MpmType, view, 0);
      const got = p.simulation.materials[view.getUint8(0)]!;
      assert(got.density === m.density && got.viscosity === m.viscosity && got.phase === m.phase, `${name}: indeks ${view.getUint8(0)} czyta cudze parametry`);
    }
    assert(p.simulation.xpbd_materials.length === Object.keys(S.DEFAULT_SOLID_MATERIALS).length, "xpbd_materials: zła długość");
    for (const [name, m] of Object.entries(S.DEFAULT_SOLID_MATERIALS)) {
      S.serializeSolidType(name as S.SolidType, view, 0);
      const got = p.simulation.xpbd_materials[view.getUint8(0)]!;
      assert(got.density === m.density && got.breakScale === m.breakScale, `${name}: indeks ${view.getUint8(0)} czyta cudze parametry`);
    }
    setParams(p, { damping: 1, substeps: 4, worldBounds: [-30, -30, 30, 30] });
    spawnMesh(p, [mkParticle([0, 0], { radius: 0.05, mass: 0.1, material: "salt" })]);
    stepN(p, 2);
    assert(await p.degradeXpbdParticles([0]), "degradacja cząstki soli");
    const grains = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    assert(grains.length > 0 && grains.every((q) => q.material === "saltgrain"), `sól → ${grains.map((q) => q.material).join(", ")}`);
  }),

  test("5.56 fractureGrains: martwe ścianki sypią MPM na swoim trójkącie (ilość z pola), sierota znika bez MPM", async (p, device) => {
    // Siatka 3×3 komórek co 0.25 bez grawitacji; więzy środkowego węzła (0.25, 0.25) są zrywane zaraz po spawnie (jak
    // kilofem w theminer, bez szarpnięcia), więc 6 ścianek wokół niego traci po dwa boki i umiera.
    // Pole 6 × 0.03125 = 0.1875, przy odstępie 0.085 średnio ~26 ziaren — w kwadracie [0, 0.5]², nie w środku
    // bryły po opadnięciu. Węzeł zostaje sierotą: skan go usuwa, nie dosypując nic więcej.
    setParams(p, { damping: 1, substeps: 4, worldBounds: [-30, -30, 30, 30] });
    const g = mkGridMesh([0, 0], 3, 3, 0.25, { radius: 0.025, mass: 0.05, material: "salt" });
    const center = g.particles.findIndex((q) => Math.hypot(q.pos[0] - 0.25, q.pos[1] - 0.25) < 1e-6);
    for (const c of g.constraints) {
      const d = c as S.DistanceConstraint;
      d.breakThreshold = 0.5;
    }
    const start = p.particleCount;
    const cStart = p.constraintCount;
    spawnMesh(p, g.particles, g.constraints, g.faces);
    breakConstraints(p, device, g.constraints.flatMap((c, k) => ((c as S.DistanceConstraint).idxA === center || (c as S.DistanceConstraint).idxB === center ? [cStart + k] : [])));
    let removed = false;
    p.onXpbdCompacted = (particles) => {
      if ((particles[start + center] ?? -1) < 0) removed = true;
    };
    const grainsNow = async () => (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    stepN(p, 4);
    await p.readParticlesBack();
    stepN(p, 4);
    const early = await grainsNow();
    // Kilka skanów sierot (co 15 klatek); odczyty dają czas obietnicom.
    for (let k = 0; k < 4; k++) {
      stepN(p, 16);
      await p.readParticlesBack();
    }
    const late = await grainsNow();
    assert(early.length >= 14 && early.length <= 40, `ziaren z 6 ścianek (oczekiwane ~26): ${early.length}`);
    assert(early.every((q) => q.material === "saltgrain"), "ziarna nie z soli");
    assert(early.every((q) => q.pos[0] > -0.05 && q.pos[0] < 0.55 && q.pos[1] > -0.05 && q.pos[1] < 0.55), `ziarno poza martwymi ściankami: x ${Math.min(...early.map((q) => q.pos[0])).toFixed(2)}..${Math.max(...early.map((q) => q.pos[0])).toFixed(2)}, y ${Math.min(...early.map((q) => q.pos[1])).toFixed(2)}..${Math.max(...early.map((q) => q.pos[1])).toFixed(2)}, v ${Math.max(...early.map((q) => Math.hypot(q.vel[0], q.vel[1]))).toFixed(2)}`);
    assert(removed, "sierota (środkowy węzeł) nie została usunięta");
    assert(late.length === early.length, `sierota dosypała MPM: ${early.length} → ${late.length}`);
  }),

  test("5.64 fractureGrains: rozciągnięta ścianka sypie MPM z pola przy spawnie (restArea), nie z rozciągniętego", async (p, device) => {
    // Jak 5.56, ale środkowy węzeł przed zerwaniem więzów odjeżdża z (0.25, 0.25) na (0.25, 3) — 6 ścianek wokół niego
    // ma teraz łącznie kilkanaście razy większe pole. Z pola w chwili śmierci sypało ~300 ziaren smugą do y ≈ 3;
    // z restArea (6 × 0.03125) ma być dalej ~26, w trójkątach zmniejszonych wokół środka do pola przy spawnie.
    setParams(p, { damping: 1, substeps: 4, worldBounds: [-30, -30, 30, 30] });
    const g = mkGridMesh([0, 0], 3, 3, 0.25, { radius: 0.025, mass: 0.05, material: "salt" });
    const center = g.particles.findIndex((q) => Math.hypot(q.pos[0] - 0.25, q.pos[1] - 0.25) < 1e-6);
    for (const c of g.constraints) (c as S.DistanceConstraint).breakThreshold = 0.5;
    const start = p.particleCount;
    const cStart = p.constraintCount;
    spawnMesh(p, g.particles, g.constraints, g.faces);
    const faces = await p.readMeshFacesBack();
    assert(faces.every((f) => Math.abs(f.restArea - 0.03125) < 1e-5), `restArea ze spawnu: ${faces.map((f) => f.restArea.toFixed(5)).join(" ")}`);

    // Rozciągnięcie: węzeł w nowym miejscu, bez prędkości.
    p.notifyXpbdWrite();
    const moved = p.particles[start + center]!;
    moved.pos = [0.25, 3];
    moved.prevPos = [0.25, 3];
    const raw = new ArrayBuffer(S.SIZEOF_Particle);
    S.serializeParticle(moved, new DataView(raw), 0);
    device.queue.writeBuffer(p.buffers.particlesBuffer, (start + center) * S.SIZEOF_Particle, raw);
    breakConstraints(p, device, g.constraints.flatMap((c, k) => ((c as S.DistanceConstraint).idxA === center || (c as S.DistanceConstraint).idxB === center ? [cStart + k] : [])));
    stepN(p, 4);
    await p.readParticlesBack();
    stepN(p, 4);
    const grains = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    const ys = grains.map((q) => q.pos[1]);
    assert(grains.length >= 14 && grains.length <= 40, `ziaren z 6 rozciągniętych ścianek (oczekiwane ~26 z restArea): ${grains.length}`);
    // Każde ziarno blisko środka którejś z rozciągniętych ścianek: zmniejszony trójkąt ma bok ≤ 2.5·√restArea, więc
    // wierzchołki ≤ ⅔ tego od środka (≈ 0.29). Bez zmniejszania ziarna szły smugą aż do węzła na y = 3.
    const pos = (i: number) => (i === center ? [0.25, 3] : g.particles[i]!.pos);
    const centroids = g.faces
      .filter((f) => f.idxA === center || f.idxB === center || f.idxC === center)
      .map((f) => [f.idxA, f.idxB, f.idxC].map(pos).reduce((s, q) => [s[0]! + q[0]! / 3, s[1]! + q[1]! / 3], [0, 0]));
    const far = grains.map((q) => Math.min(...centroids.map((c) => Math.hypot(q.pos[0] - c[0]!, q.pos[1] - c[1]!))));
    assert(Math.max(...far) < 0.35, `smuga ziaren po rozciągniętej ściance: y ${Math.min(...ys).toFixed(2)}..${Math.max(...ys).toFixed(2)}, najdalej ${Math.max(...far).toFixed(2)} od środka ścianki`);
  }),

  test("5.65 spawn z force: false tuż po rozszczepieniu wierzchołków czeka na licznik GPU, nie nadpisuje wydzielonych cząstek", async (p, device) => {
    // Dwa kwadraty 0.25 obok siebie; pęka ich wspólna pionowa krawędź, więc kawałki łączą już tylko dwa wierzchołki —
    // rozszczepienie (co 16 klatek) wydziela dla jednego kawałka ich kopie na GPU (licznik alokatora rośnie o 2).
    // Spawn w tej samej chwili, zanim CPU odczyta licznik, pisał od starego — na te kopie: ścianki kawałka sięgały
    // wtedy do nowej bryły 3 wu dalej. Z force: false odmawia, a po odczycie licznika spawnuje za kopiami.
    setParams(p, { damping: 1, substeps: 4, worldBounds: [-30, -30, 30, 30] });
    const a = mkGridMesh([0, 0], 2, 1, 0.25, { radius: 0.025, mass: 0.05, material: "salt" });
    for (const c of a.constraints) (c as S.DistanceConstraint).breakThreshold = 0.5;
    const cStart = p.constraintCount;
    spawnMesh(p, a.particles, a.constraints, a.faces);
    // Węzły (0.25, 0) i (0.25, 0.25): indeksy 1 i 2 w mkGridMesh.
    breakConstraints(p, device, a.constraints.flatMap((c, k) => {
      const d = c as S.DistanceConstraint;
      return Math.min(d.idxA, d.idxB) === 1 && Math.max(d.idxA, d.idxB) === 2 ? [cStart + k] : [];
    }));
    // Bez await — obietnica odczytu licznika nie ma kiedy wrócić, jak w grze, która spawnuje w kroku.
    stepN(p, 17);
    const b = mkGridMesh([3, 0], 1, 1, 0.25, { radius: 0.025, mass: 0.05, material: "salt" });
    const mesh = { particles: b.particles, constraints: b.constraints, faces: b.faces } as S.MeshObject;
    assert(!p.xpbdSpawnSafe, "po rozszczepieniu licznik CPU powinien czekać na odczyt");
    assert(!p.spawnMeshObject(mesh, { force: false }), "spawn z force: false w oknie po rozszczepieniu powinien odmówić");
    // Odczyt licznika wraca w trakcie await (pętla zdarzeń).
    for (let k = 0; k < 4 && !p.xpbdSpawnSafe; k++) await p.readParticlesBack(1);
    assert(p.xpbdSpawnSafe && p.particleCount === 8, `po odczycie licznik CPU zna kopie: ${p.particleCount} (oczekiwane 8)`);
    assert(p.spawnMeshObject(mesh, { force: false }), "spawn po odczycie licznika");
    stepN(p, 2);
    const rb = await p.readParticlesBack(S.ENGINE.MAX_PARTICLES);
    const faces = (await p.readMeshFacesBack()).filter((f) => f.alive);
    const used = rb.filter((q) => q.mass > 0).length;
    assert(used >= 6 + 2 + 4, `rozszczepienie nie wydzieliło kopii albo spawn je nadpisał: ${used} żywych cząstek (oczekiwane 12)`);
    const spans = faces.map((f) => {
      const [pa, pb, pc] = [rb[f.idxA]!.pos, rb[f.idxB]!.pos, rb[f.idxC]!.pos];
      return Math.max(Math.hypot(pb[0] - pa[0], pb[1] - pa[1]), Math.hypot(pc[0] - pb[0], pc[1] - pb[1]), Math.hypot(pa[0] - pc[0], pa[1] - pc[1]));
    });
    assert(spans.every((s) => s < 0.5), `ścianka łączy dwie bryły: boki do ${Math.max(...spans).toFixed(2)} wu`);
    // Kopia CPU (particles) też zna kopie z rozszczepienia: nowa bryła stoi w niej pod tymi samymi indeksami co na GPU.
    // Dopisana za krótką tablicą stała o 2 za nisko — writeParticle (setParticleCollisionGroup…) wysyłał wtedy na GPU
    // cudzą cząstkę, a uploadConstraintOrder oceniał ruchomość więzów po złych cząstkach.
    assert(p.particles.length === p.particleCount, `kopia CPU: ${p.particles.length} cząstek, licznik ${p.particleCount}`);
    const misplaced = p.particles.findIndex((q, i) => q.objectId !== rb[i]!.objectId || Math.fround(q.mass) !== rb[i]!.mass);
    assert(misplaced < 0, `kopia CPU cząstki ${misplaced} to nie ta z GPU (objectId ${p.particles[misplaced]?.objectId} vs ${rb[misplaced]?.objectId})`);
  }),

  test("5.68 ciężka bryła spada na drugą (prosto i rogiem): zatrzymuje się na niej, nie przechodzi na wylot", async (p) => {
    // Dwa metalowe klocki 4×4 wu jak przedmioty w rozwałce bosho (buildSolidMesh, krok 0.22, Jacobi + Czebyszew).
    // Para jest „przepleciona” (tangled) już przy jednym rogu wbitym w sąsiada; wyciszona w całości (5.63) przepuszczała
    // górny klocek przez dolny aż do podłogi (zanurzenie 4.0) — nawet przy 3 wu/s.
    const { buildSolidMesh } = await import("../../../sandbox/src/loader/solidMesh");
    const out: string[] = [];
    let deepest = 0;
    for (const speed of [3, 15]) {
      for (const tilt of [0, 0.5]) {
        p.reset();
        setParams(p, { damping: 1, substeps: 4, collisionIterations: 3, worldBounds: [-20, -20, 20, 20] });
        Object.assign(p.simulation.params, { constraintIterations: 16, chebyshevRho: 0.95, chebyshevDelay: 1, depenetrationSpeed: 2.5 });
        p.markSimulationDirty();
        setForce(p, 0, { force: [0, -15], size: [100, 100, 0, 0], affectXpbd: true });
        p.setColliders([collider([0, -0.5], 10, 0.5)]);
        const box = (cx: number, cy: number, a: number) => {
          const c = Math.cos(a), s = Math.sin(a);
          return [[-2, -2], [2, -2], [2, 2], [-2, 2]].map(([x, y]) => ({ x: cx + x! * c - y! * s, y: cy + x! * s + y! * c }));
        };
        const bottom = buildSolidMesh(box(0, 2, 0), { material: "metal", radius: 0.06, polyDensity: 0.22, objectId: 0, isStatic: false, breakThreshold: 0 })!;
        p.spawnMeshObject(bottom as S.MeshObject);
        const nb = p.particleCount;
        const top = buildSolidMesh(box(0.8, 7.5, tilt), { material: "metal", radius: 0.06, polyDensity: 0.22, objectId: 0, isStatic: false, breakThreshold: 0 })!;
        for (const q of top.particles) q.prevPos = [q.pos[0], q.pos[1] + speed * 0.004];
        p.spawnMeshObject(top as S.MeshObject);
        let worst = 0;
        for (let k = 0; k < 24; k++) {
          stepN(p, 10);
          const rb = await p.readParticlesBack();
          // Najgłębiej w dolnym klocku: cząstka górnego poniżej górnej krawędzi dolnego (y < max dolnego) i w jego obrysie x.
          const b = rb.slice(0, nb);
          const bTop = Math.max(...b.map((q) => q.pos[1]));
          const bx0 = Math.min(...b.map((q) => q.pos[0]));
          const bx1 = Math.max(...b.map((q) => q.pos[0]));
          for (const q of rb.slice(nb)) if (q.pos[0] > bx0 + 0.1 && q.pos[0] < bx1 - 0.1) worst = Math.max(worst, bTop - q.pos[1]);
        }
        out.push(`v=${speed} obrót=${tilt}: ${worst.toFixed(2)}`);
        deepest = Math.max(deepest, worst);
      }
    }
    // Uderzenie rogiem z 15 wu/s wchodzi ~1.1 wu, prosto i wolno ~0.2–0.5.
    assert(deepest < 1.6, `górny klocek wchodzi w dolny (najgłębsza cząstka pod jego wierzchem, wu): ${out.join(", ")}`);
  }),

  test("5.69 fractureGrains: zgnieciona ścianka sypie tyle, ile się w niej mieści, nie całe pole spawnu", async (p) => {
    // Galareta pod prasą w bosho-trash: ścianki ściśnięte do ~10% pola umierały i sypały ziarna z całego pola spawnu
    // w zgnieciony trójkąt — wielokrotna gęstość MPM w środku bryły, ciśnienie i reakcja płynu na krawędzie
    // (mpmGridSolve) wystrzeliwały cząstki galarety z setkami wu/s. Rozciągnięta dalej sypie pole spawnu (5.64).
    const faceGrains = (e: S.FaceDeath) => (p as unknown as { faceGrains(e: S.FaceDeath): S.MpmParticle[] }).faceGrains(e);
    const sp = p.degradeGrainSpacing > 0 ? p.degradeGrainSpacing : p.mpmCellSize / 3;
    const full = (1 * p.fractureGrainFill) / (sp * sp);
    // Trójkąt prostokątny o polu `area` (przyprostokątne √(2·area)), pole przy spawnie 1.
    const face = (area: number): S.FaceDeath => {
      const k = Math.sqrt(2 * area);
      return { ax: 0, ay: 0, bx: k, by: 0, cx: 0, cy: k, dx: 0, dy: 0, material: 0, group: 0, restArea: 1, spill: 0, temp: 20 };
    };
    const count = (area: number) => {
      let n = 0;
      for (let t = 0; t < 20; t++) n += faceGrains(face(area)).length;
      return n / 20;
    };
    const crushed = count(0.1);
    const atRest = count(1);
    const stretched = count(4);
    assert(crushed <= 0.1 * full * 1.2 + 1, `zgnieciona do 10% pola: ${crushed.toFixed(1)} ziaren (mieści się ~${(0.1 * full).toFixed(1)}, całe pole spawnu ${full.toFixed(1)})`);
    assertApprox(atRest, full, 0.1 * full + 1, "ścianka w spoczynku sypie pole spawnu");
    assertApprox(stretched, full, 0.1 * full + 1, "rozciągnięta sypie pole spawnu, nie rozciągnięte");
  }),

  test("5.75 ogień: bryła ponad zapłonem płonie w gorące paliwo, proch płonie bez powietrza, złom z plastiku", async (p) => {
    // bosho-trash: świeczka na torcie, płonący olej w koszu. Ścianka, której wierzchołek przekroczył
    // XpbdMaterial.ignitionTemp, umiera jak pęknięta (markDeadFaces) i sypie gorącym paliwem (faceGrains: trociny,
    // złom); zimna bryła obok zostaje. Czarny proch ma utleniacz w sobie — płonie też bez powietrza; plastikowy
    // złom bez tlenu nie.
    setParams(p, { damping: 1, substeps: 4, worldBounds: [-30, -30, 30, 30] });
    p.simulation.params.mpmAmbientAir = 0;
    p.markSimulationDirty();
    const cloth = (ox: number, temp: number) => {
      const g = mkGridMesh([ox, 0], 3, 3, 0.25, { radius: 0.025, mass: 0.05, material: "fabric", temp });
      for (const c of g.constraints) (c as S.DistanceConstraint).breakThreshold = 0.5;
      spawnMesh(p, g.particles, g.constraints, g.faces);
    };
    cloth(0, 500);
    cloth(6, 20);
    const powder: S.MpmParticle[] = [];
    const scrap: S.MpmParticle[] = [];
    for (let i = 0; i < 5; i++)
      for (let j = 0; j < 5; j++) {
        powder.push(mkMpmParticle([20 + i * 0.1, j * 0.1], { material: "gunpowder", mass: 0.01, radius: 0.05, temp: i + j === 0 ? 600 : 20 }));
        scrap.push(mkMpmParticle([-20 + i * 0.1, j * 0.1], { material: "scrap", mass: 0.006, radius: 0.05, temp: 400 }));
      }
    p.spawnMpm([...powder, ...scrap]);
    // Zdarzenia śmierci ścianek wracają z GPU asynchronicznie (pierścień FaceDeaths), ziarna sypią się krok później.
    for (let k = 0; k < 15; k++) {
      stepN(p, 10);
      await p.readParticlesBack();
    }
    stepN(p, 2);
    await p.readParticlesBack();
    stepN(p, 2);
    const mpm = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    const near = (x0: number, x1: number) => mpm.filter((q) => q.pos[0] >= x0 && q.pos[0] < x1);
    const burnt = near(-3, 3);
    assert(burnt.length > 0 && burnt.every((q) => ["splinter", "co", "steam"].includes(q.material)), `tkanina ponad zapłonem: ${burnt.map((q) => q.material).join(", ") || "nic"}`);
    assert(near(3, 10).length === 0, `zimna tkanina nie płonie: ${near(3, 10).map((q) => q.material).join(", ")}`);
    const left = near(15, 30).filter((q) => q.material === "gunpowder").length;
    assert(left <= 5, `proch bez powietrza: zostało ${left}/25 ziaren`);
    const scrapLeft = near(-30, -15).filter((q) => q.material === "scrap").length;
    assert(scrapLeft === 25, `złom bez tlenu nie płonie: zostało ${scrapLeft}/25`);

    // faceGrains: gorąca ścianka tkaniny sypie gorącymi trocinami, zimna — gruzem tkaniny (junk).
    const faceGrains = (e: S.FaceDeath) => (p as unknown as { faceGrains(e: S.FaceDeath): S.MpmParticle[] }).faceGrains(e);
    const view = new DataView(new ArrayBuffer(1));
    S.serializeSolidType("fabric", view, 0);
    const fabric = view.getUint8(0);
    const face = (temp: number): S.FaceDeath => ({ ax: 0, ay: 0, bx: 1, by: 0, cx: 0, cy: 1, dx: 0, dy: 0, material: fabric, group: 0, restArea: 0.5, spill: 0, temp });
    const hot = faceGrains(face(400));
    assert(hot.length > 0 && hot.every((q) => q.material === "splinter" && q.temp === 400), `gorąca tkanina: ${hot.map((q) => `${q.material}@${q.temp}`).join(", ")}`);
    assert(faceGrains(face(20)).every((q) => q.material === "junk"), "zimna tkanina — gruz junk");
    for (const material of ["jello", "food"] as const) {
      S.serializeSolidType(material, view, 0);
      const crumbs = faceGrains({ ...face(20), material: view.getUint8(0) });
      assert(crumbs.length > 0 && crumbs.every((q) => q.material === "crumbs" && q.solidFraction === 1), `${material}: oczekiwano sypkich okruszków`);
    }
    // Wysyp: ciecz z solidFraction 0 (woda z 1 startowała jako lód), temperatura ścianki bez progu 20°.
    const spillOf = (m: S.MpmType) => {
      S.serializeMpmType(m, view, 0);
      return view.getUint8(0) + 1;
    };
    const water = faceGrains({ ...face(20), spill: spillOf("water") });
    assert(water.length > 0 && water.every((q) => q.material === "water" && q.solidFraction === 0 && q.temp === 20), `woda z wysypu: ${water.map((q) => `${q.material}@${q.temp}/${q.solidFraction}`).join(", ")}`);
    const ice = faceGrains({ ...face(-10), spill: spillOf("water") });
    assert(ice.length > 0 && ice.every((q) => q.temp === -10 && q.solidFraction === 1), `zimna woda z wysypu — lód: ${ice.map((q) => `${q.temp}/${q.solidFraction}`).join(", ")}`);
    const lava = faceGrains({ ...face(1000), spill: spillOf("lava") });
    assert(lava.length > 0 && lava.every((q) => q.material === "lava" && q.temp === 1000 && q.solidFraction === 0), `gorąca lawa z wysypu: ${lava.map((q) => `${q.material}@${q.temp}/${q.solidFraction}`).join(", ")}`);
    assert(faceGrains(face(-10)).every((q) => q.temp === 20), "gruz skorupy najmniej 20°");
  }),

  test("5.74 wysyp (ENGINE.PARTICLE_SPILL_SHIFT): pęknięta ścianka i rozpad sypią zawartością zamiast gruzu materiału", async (p, device) => {
    // Wysyp ma pierwszeństwo przed odłamkami materiału. Konstrukcyjne wnętrze pustego naczynia nie sypie.
    setParams(p, { damping: 1, substeps: 4, worldBounds: [-30, -30, 30, 30] });
    const glassMesh = (ox: number, spill: S.MpmType | undefined, flags = 0) => {
      const g = mkGridMesh([ox, 0], 3, 3, 0.25, { radius: 0.025, mass: 0.05, material: "glass" });
      for (const q of g.particles) q.flags = (withParticleSpill(q.flags, spill) | flags) >>> 0;
      for (const c of g.constraints) (c as S.DistanceConstraint).breakThreshold = 0.5;
      const cStart = p.constraintCount;
      spawnMesh(p, g.particles, g.constraints, g.faces);
      return Array.from({ length: g.constraints.length }, (_, k) => cStart + k);
    };
    const full = glassMesh(0, "water");
    const plain = glassMesh(10, undefined);
    const support = glassMesh(20, undefined, S.ENGINE.PARTICLE_FLAG_NO_DEBRIS);
    stepN(p, 2);
    breakConstraints(p, device, [...full, ...plain, ...support]);
    stepN(p, 4);
    await p.readParticlesBack();
    stepN(p, 4);
    const grains = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    const left = grains.filter((q) => q.pos[0] < 5);
    const right = grains.filter((q) => q.pos[0] >= 5 && q.pos[0] < 15);
    assert(left.length > 0 && left.every((q) => q.material === "water"), `szkło z wysypem wody: ${left.map((q) => q.material).join(", ") || "nic"}`);
    assert(right.length > 0 && right.every((q) => q.material === "glass_shard"), `szkło sypie odłamkami: ${right.map((q) => q.material).join(", ") || "nic"}`);
    assert(grains.every((q) => q.pos[0] < 15), "węzły konstrukcyjne nie tworzą MPM");

    // Ścianka sypie wysypem większości wierzchołków (faceGrains dostaje go z markDeadFaces); bez niego — materiał.
    const faceGrains = (e: S.FaceDeath) => (p as unknown as { faceGrains(e: S.FaceDeath): S.MpmParticle[] }).faceGrains(e);
    const view = new DataView(new ArrayBuffer(1));
    S.serializeSolidType("glass", view, 0);
    const glass = view.getUint8(0);
    S.serializeMpmType("oil", view, 0);
    const oil = view.getUint8(0) + 1;
    const face = (spill: number): S.FaceDeath => ({ ax: 0, ay: 0, bx: 1, by: 0, cx: 0, cy: 1, dx: 0, dy: 0, material: glass, group: 0, restArea: 0.5, spill, temp: 20 });
    assert(faceGrains(face(oil)).every((q) => q.material === "oil"), "ścianka z wysypem oleju");
    assert(faceGrains(face(0)).every((q) => q.material === "glass_shard"), "ścianka bez wysypu — odłamki szkła");

    // Rozpad cząstki (degradeXpbdParticles z toMpm) też sypie wysypem.
    const before = p.mpmParticleCount;
    const one = p.particleCount;
    spawnMesh(p, [{ ...mkParticle([20, 0], { radius: 0.05, mass: 0.1, material: "glass" }), flags: withParticleSpill(0, "methane") }]);
    stepN(p, 2);
    assert(await p.degradeXpbdParticles([one]), "rozpad cząstki szkła z wysypem");
    const gas = (await p.readMpmParticlesBack()).slice(before).filter((q) => q.mass > 0 && q.pos[0] > 15);
    assert(gas.length > 0 && gas.every((q) => q.material === "methane"), `rozpad szkła z wysypem metanu: ${gas.map((q) => q.material).join(", ") || "nic"}`);
  }),

  test("5.70 rozdzieranie przecięciem: bryła w bryle przerywa miększą, nabita na nieruchomą rwie się z niej", async (p) => {
    // Gra (bosho-trash): lokomotywa wbita w gumową kaczkę tkwiła w niej (kontakt przeplecionej pary jest miękki,
    // a rozplątywanie wolne), a pękające wokół ścianki sypały ziarna do jej wnętrza aż do wybuchu. Przecięty cudzym
    // brzegiem więz miększej bryły pęka; nieruchoma nie ustępuje, więc nabita na nią rwie się zawsze — nawet guma
    // z progiem do 400%.
    const { buildSolidMesh } = await import("../../../sandbox/src/loader/solidMesh");
    const box = (cx: number, cy: number, hx: number, hy: number) => [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]].map(([x, y]) => ({ x: cx + x!, y: cy + y! }));
    const crossings = async (softFrom: number, softTo: number, hardFrom: number, hardTo: number) => {
      const rb = await p.readParticlesBack();
      const cs = (await p.readConstraintsBack()) as S.DistanceConstraint[];
      const cr = (a: number[], b: number[], c: number[]) => (b[0]! - a[0]!) * (c[1]! - a[1]!) - (b[1]! - a[1]!) * (c[0]! - a[0]!);
      const hard = cs.filter((c) => c.kind === "distance_constraint" && c.isBoundary && !c.broken && c.idxA >= hardFrom && c.idxA < hardTo);
      let n = 0;
      for (const c of cs) {
        if (c.kind !== "distance_constraint" || c.broken || c.idxA < softFrom || c.idxA >= softTo) continue;
        const a = rb[c.idxA]!.pos, b = rb[c.idxB]!.pos;
        for (const e of hard) {
          const q = rb[e.idxA]!.pos, r = rb[e.idxB]!.pos;
          if (cr(a, b, q) * cr(a, b, r) < 0 && cr(q, r, a) * cr(q, r, b) < 0) { n++; break; }
        }
      }
      const hardBroken = cs.filter((c) => c.kind === "distance_constraint" && c.broken && c.idxA >= hardFrom && c.idxA < hardTo).length;
      return { n, hardBroken };
    };
    const scene = async (tear: boolean, staticSpike: boolean) => {
      p.reset();
      setParams(p, { damping: 1, substeps: 4, collisionIterations: 3, worldBounds: [-20, -20, 20, 20] });
      Object.assign(p.simulation.params, { constraintIterations: 16, chebyshevRho: 0.95, chebyshevDelay: 1, depenetrationSpeed: 2.5 });
      p.markSimulationDirty();
      p.fractureGrains = false;
      p.tearOnCrossing = tear;
      setForce(p, 0, { force: [0, -15], size: [100, 100, 0, 0], affectXpbd: true });
      p.setColliders([collider([0, -0.5], 10, 0.5)]);
      const hardFrom = p.particleCount;
      const hard = staticSpike
        ? buildSolidMesh(box(0, 2, 0.15, 2), { material: "rock", radius: 0.06, polyDensity: 0.22, objectId: 0, isStatic: true, breakThreshold: 0 })!
        : buildSolidMesh(box(0.3, 2.6, 0.7, 0.7), { material: "metal", radius: 0.06, polyDensity: 0.22, objectId: 0, isStatic: false, breakThreshold: 0.03 })!;
      p.spawnMeshObject(hard as S.MeshObject);
      const softFrom = p.particleCount;
      const soft = staticSpike
        ? buildSolidMesh(box(0, 2.5, 1.2, 0.6), { material: "rubber", radius: 0.06, polyDensity: 0.22, objectId: 0, isStatic: false, breakThreshold: 0.08, stiffness: 4.8 })!
        : buildSolidMesh(box(0, 1.5, 1.5, 1.0), { material: "jello", radius: 0.06, polyDensity: 0.22, objectId: 0, isStatic: false, breakThreshold: 0.004, stiffness: 10 })!;
      p.spawnMeshObject(soft as S.MeshObject);
      const softTo = p.particleCount;
      const hardTo = softFrom;
      stepN(p, 40);
      return crossings(softFrom, softTo, hardFrom, hardTo);
    };
    const out: string[] = [];
    for (const staticSpike of [false, true]) {
      const off = await scene(false, staticSpike);
      const on = await scene(true, staticSpike);
      const name = staticSpike ? "guma na nieruchomym kolcu" : "metal w galarecie";
      out.push(`${name}: przecięć bez rozdzierania ${off.n}, z rozdzieraniem ${on.n}, pękniętych więzów twardszej ${on.hardBroken}`);
      assert(off.n > 0, `${name}: scena ma przecięcia bez rozdzierania (${off.n})`);
      assert(on.n <= 1, `${name}: z rozdzieraniem więzy przecięte cudzym brzegiem pękają: ${out.join("; ")}`);
      assert(on.hardBroken === 0, `${name}: twardsza strona się nie rwie: ${out.join("; ")}`);
    }
  }),

  test("5.71 łamliwy więz rozciągnięty ponad 3× pęka od razu, niezależnie od materiału", async (p) => {
    // Guma w bosho-trash pękała przy +400% (próg × breakScale 50) i ciągnęła trójkąty w kolce przez pół kosza.
    setParams(p, { damping: 1, substeps: 1, worldBounds: [-20, -20, 20, 20] });
    const pair = (len: number) => {
      const start = p.particleCount;
      const a = mkParticle([0, 5 * start], { mass: 1, material: "rubber" });
      const b = mkParticle([len, 5 * start], { mass: 1, material: "rubber" });
      // Długość spoczynkowa 1, cząstki od razu na `len` — miękki więz, żeby solver nie ściągnął ich w jednym kroku.
      spawnMesh(p, [a, b], [mkDistance(0, 1, 1, { breakThreshold: 0.08, compliance: 1 })]);
      return p.constraintCount - 1;
    };
    const far = pair(3.5);
    const near = pair(2.5);
    stepN(p, 1);
    const cs = (await p.readConstraintsBack()) as S.DistanceConstraint[];
    assert(cs[far]!.broken, `więz gumy rozciągnięty do 3.5× pęka od razu (damage ${cs[far]!.damage.toFixed(2)})`);
    assert(!cs[near]!.broken, `więz gumy rozciągnięty do 2.5× (poniżej progu gumy) trzyma`);
  }),

  test("5.81 strefa siły z tear (wybuch) rwie łamliwy więz przy środku, przy brzegu i poza strefą więz trzyma", async (p) => {
    // bosho-trash: wybuch rakiety tylko odpychał — pluszowy miś przy samym wybuchu odlatywał w całości.
    setParams(p, { damping: 1, substeps: 1, worldBounds: [-20, -20, 20, 20] });
    // Bez siły (force 0): sprawdza samo obniżenie progu, nie pchnięcie.
    setForce(p, 0, { field: "radial", shape: "circle", size: [3, 0, 0, 0], pos: [0, 0], force: [0, 0], tear: 0.9 });
    const pair = (x: number, y: number) => {
      const a = mkParticle([x - 0.75, y], { mass: 1, material: "rubber" });
      const b = mkParticle([x + 0.75, y], { mass: 1, material: "rubber" });
      // Długość spoczynkowa 1, cząstki na 1.5 (+50%) — guma (próg 400%) normalnie to wytrzymuje.
      spawnMesh(p, [a, b], [mkDistance(0, 1, 1, { breakThreshold: 0.08, compliance: 1 })]);
      return p.constraintCount - 1;
    };
    const center = pair(0, 0);
    const edge = pair(0, 2.7);
    const outside = pair(10, 0);
    stepN(p, 1);
    const cs = (await p.readConstraintsBack()) as S.DistanceConstraint[];
    assert(cs[center]!.broken, `więz w środku strefy z tear 0.9 pęka przy +50% (damage ${cs[center]!.damage.toFixed(2)})`);
    assert(!cs[edge]!.broken, "więz przy brzegu strefy (fade 0.1) trzyma");
    assert(!cs[outside]!.broken, "więz poza strefą trzyma");
  }),

  test("5.81b silne tear rwie nieodkształcone więzy bez nadawania prędkości", async (p) => {
    setParams(p, { damping: 1, substeps: 1, worldBounds: [-20, -20, 20, 20] });
    const pair = (y: number, breakThreshold: number) => {
      const a = mkParticle([-0.5, y], { mass: 1, material: "rubber" });
      const b = mkParticle([0.5, y], { mass: 1, material: "rubber" });
      spawnMesh(p, [a, b], [mkDistance(0, 1, 1, { breakThreshold })]);
      return p.constraintCount - 1;
    };
    const center = pair(0, 0.08);
    const unbreakable = pair(0.8, 0);
    const edge = pair(2.7, 0.08);
    const zone = { field: "radial", shape: "circle", size: [3, 0, 0, 0], pos: [0, 0], force: [0, 0] } satisfies Parameters<typeof setForce>[2];
    setForce(p, 0, { ...zone, tear: 0.9 });
    stepN(p, 1);
    const before = (await p.readConstraintsBack()) as S.DistanceConstraint[];
    assert(!before[center]!.broken, "tear 0.9 wymaga wydłużenia");
    setForce(p, 0, { ...zone, tear: 1.5 });
    stepN(p, 1);
    const after = (await p.readConstraintsBack()) as S.DistanceConstraint[];
    const particles = await p.readParticlesBack();
    assert(after[center]!.broken, "tear 1.5 zrywa więz w środku bez wydłużenia");
    assert(!after[unbreakable]!.broken, "nierozrywalny więz pozostaje cały");
    assert(!after[edge]!.broken, "nieodkształcony więz przy brzegu strefy pozostaje cały");
    assert(particles.every(({ pos, prevPos }) => Math.hypot(pos[0] - prevPos[0], pos[1] - prevPos[1]) < 1e-5),
      "samo rwanie nie nadaje prędkości");
  }),

  test("5.82 kwas żre metal: cząstki metalu przy kwasie rdzewieją i tracą więzy, kwas zobojętnia się; plastik w kwasie stoi", async (p) => {
    // bosho-trash: kwas z baterii nie ruszał blaszanego robota — żarł tylko sypki gruz (5.76).
    const sp = 0.1;
    setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
    Object.assign(p.simulation.params, { enableReactions: 1, mpmAcidRate: 0.5, mpmAcidGrains: 3, mpmEvaporationRate: 0, mpmIsolatedLifetime: 0 });
    p.markSimulationDirty();
    // Płytka 1 × 0.5 wu (bez grawitacji, nie statyczna — więzy między nieruchomymi cząstkami się nie liczą).
    const plate = (x0: number, material: S.SolidType) => {
      const g = mkGridMesh([x0, 0.3], 4, 2, 0.25, { radius: 0.05, mass: 0.05, material });
      for (const c of g.constraints) (c as S.DistanceConstraint).breakThreshold = 0.05;
      const first = p.particleCount;
      const firstC = p.constraintCount;
      spawnMesh(p, g.particles, g.constraints, g.faces);
      return { first, n: g.particles.length, firstC, m: g.constraints.length };
    };
    const metal = plate(-3, "metal");
    const plastic = plate(2, "plastic");
    // Kwas dookoła płytek, z odstępem na promienie.
    const rho = S.DEFAULT_FLUID_MATERIALS.acid.density;
    const acid: S.MpmParticle[] = [];
    for (const x0 of [-3, 2]) {
      for (let i = -5; i <= 15; i++) {
        for (let j = -3; j <= 11; j++) {
          const [x, y] = [x0 + i * sp, j * sp];
          if (x > x0 - 0.15 && x < x0 + 1.15 && y > 0.15 && y < 0.95) continue;
          acid.push(mkMpmParticle([x, y], { material: "acid", mass: rho * sp * sp, radius: sp / 2 }));
        }
      }
    }
    const metalAcid = acid.length / 2;
    p.spawnMpm(acid);
    stepN(p, 240);
    const ps = await p.readParticlesBack();
    const cs = (await p.readConstraintsBack()) as S.DistanceConstraint[];
    const mpm = await p.readMpmParticlesBack();
    const corroded = (o: { first: number; n: number }) => ps.slice(o.first, o.first + o.n).filter((q) => q.salinity > 0).length;
    const broken = (o: { firstC: number; m: number }) => cs.slice(o.firstC, o.firstC + o.m).filter((c) => c.broken).length;
    const brine = (from: number, to: number) => mpm.slice(from, to).filter((q) => q.mass > 0 && q.material === "brine").length;
    const info = `metal: ${corroded(metal)}/${metal.n} cząstek z korozją, ${broken(metal)}/${metal.m} więzów pękło, ` +
      `solanki ${brine(0, metalAcid)}; plastik: ${corroded(plastic)} z korozją, ${broken(plastic)} pękło, solanki ${brine(metalAcid, acid.length)}`;
    assert(corroded(metal) >= metal.n / 2, `metal rdzewieje przy kwasie (${info})`);
    assert(broken(metal) > 0, `przeżarty metal traci więzy (${info})`);
    assert(brine(0, metalAcid) > 0, `kwas przy metalu zobojętnia się w solankę (${info})`);
    assert(corroded(plastic) === 0 && broken(plastic) === 0, `plastik w kwasie stoi (${info})`);
    assert(brine(metalAcid, acid.length) === 0, `kwas przy plastiku się nie zużywa (${info})`);
  }),

  test("5.72 reset w trakcie kompaktowania: nowy świat liczy od pierwszego kroku", async (p) => {
    // Kompaktowanie (degradeXpbd*, skan sierot) wstrzymuje step() na czas odczytów z GPU. Jego flaga przeżywała
    // reset: zaległe kompaktowanie starego świata trzymało ją, aż odczyty wróciły, a step() nowego nic nie liczył
    // (po rozdarciu na nieruchomej bryle w 5.70 pierwszy krok 5.71 stał w miejscu).
    setParams(p, { damping: 1, substeps: 1, worldBounds: [-20, -20, 20, 20] });
    setForce(p, 0, { force: [0, -15], size: [100, 100, 0, 0], affectXpbd: true });
    const g = mkGridMesh([0, 0], 3, 3, 0.25, { radius: 0.05, mass: 0.05 });
    spawnMesh(p, g.particles, g.constraints, g.faces);
    stepN(p, 2);
    const pending = p.degradeXpbdParticles([0]);
    p.reset();
    setParams(p, { damping: 1, substeps: 1, worldBounds: [-20, -20, 20, 20] });
    setForce(p, 0, { force: [0, -15], size: [100, 100, 0, 0], affectXpbd: true });
    spawnMesh(p, [mkParticle([5, 5], { mass: 1, radius: 0.05 })]);
    stepN(p, 1);
    const q = (await p.readParticlesBack())[0]!;
    assert(q.pos[1] < 5, `pierwszy krok po resecie przesunął cząstkę (y = ${q.pos[1].toFixed(5)})`);
    assert((await pending) === false, "kompaktowanie starego świata odrzuca swój zrzut");
  }),

  test("5.73 drzazga trzymana samym polem pęka i znika, choć pole się nie zmieniło", async (p) => {
    // Ścianka, której więzy boków pękły albo po rozszczepieniu zostały przy sąsiedzie, trzymała się samym więzem
    // pola: wierzchołek odjeżdżał w cienki kolec pod kosz (bosho-trash), bo pole prawie się nie zmieniało, a krawędź
    // bez więzu faceEdgeBroken uznaje za całą.
    setParams(p, { damping: 1, substeps: 1, worldBounds: [-20, -20, 20, 20] });
    const tri = (ox: number, cx: number) => {
      const start = p.particleCount;
      const q = [mkParticle([ox, 0], { mass: 0.05 }), mkParticle([ox + 0.25, 0], { mass: 0.05 }), mkParticle([ox + cx, 0.25], { mass: 0.05 })];
      // Pole przy spawnie jak trójkąta (0,0) (0.25,0) (0,0.25) — drzazga ma je takie samo, tylko wierzchołek C daleko.
      spawnMesh(p, q, [mkDistance(0, 1, 0.25, { breakThreshold: 0.5 }), mkArea(0, 1, 2, 0.03125, { breakThreshold: 0.5 })], [
        { idxA: 0, idxB: 1, idxC: 2, objectId: 0, alive: true, restArea: 0.03125, brokenEdges: 0 },
      ]);
      return { face: p.meshFaceCount - 1, area: p.constraintCount - 1, start };
    };
    const sliver = tri(0, 3);
    const normal = tri(10, 0);
    stepN(p, 2);
    const cs = (await p.readConstraintsBack()) as S.AreaConstraint[];
    const faces = await p.readMeshFacesBack();
    assert(cs[sliver.area]!.broken, "więz pola drzazgi pęka");
    assert(!faces[sliver.face]!.alive, "ścianka drzazgi umiera");
    assert(!cs[normal.area]!.broken && faces[normal.face]!.alive, "zwykły trójkąt o tym samym polu zostaje");
  }),

  test("5.67 reset w trakcie pękania: nowa bryła po resecie stoi (nic z poprzedniego świata — prędkość, MPM, kontakty)", async (p, device) => {
    // Poprzedni świat: rozpędzona siatka z grawitacją na podłodze, łamliwa — pęka, sypie ziarna, rozszczepia się, a
    // odczyty (ścianki, licznik, sieroty, pęknięcia) są w locie w chwili resetu. Po resecie bez sił: bryła w spoczynku
    // musi zostać w spoczynku, a MPM ma nie być.
    setParams(p, { damping: 1, substeps: 4, worldBounds: [-30, -30, 30, 30] });
    setForce(p, 0, { force: [0, -15], size: [100, 100, 0, 0], affectXpbd: true });
    p.setColliders([collider([0, -1], 6, 0.5)]);
    for (let run = 0; run < 3; run++) {
      const g = mkGridMesh([-1, 2], 8, 4, 0.25, { radius: 0.05, mass: 0.05, material: "salt", vel: [0.02, -0.12] });
      for (const c of g.constraints) (c as S.DistanceConstraint).breakThreshold = 0.02;
      spawnMesh(p, g.particles, g.constraints, g.faces);
      // Bez await w środku — odczyty zostają w locie; krótkie await co jakiś czas, żeby część wróciła.
      for (let k = 0; k < 6; k++) {
        stepN(p, 7 + run);
        if (k % 2 === 1) await p.readParticlesBack(1);
      }
    }
    const before = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0).length;
    stepN(p, 3);
    p.reset();
    setParams(p, { damping: 1, substeps: 4, worldBounds: [-30, -30, 30, 30] });
    const b = mkGridMesh([3, 3], 4, 2, 0.25, { radius: 0.05, mass: 0.05, material: "salt" });
    for (const c of b.constraints) (c as S.DistanceConstraint).breakThreshold = 0.02;
    spawnMesh(p, b.particles, b.constraints, b.faces);
    for (let k = 0; k < 6; k++) {
      stepN(p, 5);
      await p.readParticlesBack(1);
    }
    const rb = (await p.readParticlesBack()).slice(0, b.particles.length);
    const moved = rb.map((q, i) => Math.hypot(q.pos[0] - b.particles[i]!.pos[0], q.pos[1] - b.particles[i]!.pos[1]));
    const speed = rb.map((q) => Math.hypot(q.pos[0] - q.prevPos[0], q.pos[1] - q.prevPos[1]) / (0.016 / 4));
    const mpm = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0).length;
    assert(before > 0, `poprzedni świat miał nie pękać? MPM ${before}`);
    assert(p.particleCount === b.particles.length, `cząstek po resecie: ${p.particleCount} (oczekiwane ${b.particles.length})`);
    assert(mpm === 0, `MPM z poprzedniego świata po resecie: ${mpm}`);
    assert(Math.max(...speed) < 1e-3 && Math.max(...moved) < 1e-4, `bryła po resecie się rusza: v do ${Math.max(...speed).toExponential(2)}, przesunięcie do ${Math.max(...moved).toExponential(2)}`);
  }),

  test("5.66 ścianka umiera po dwóch pękniętych krawędziach także wtedy, gdy więz jednej został po rozszczepieniu przy sąsiedzie", async (p, device) => {
    // Kwadraty L (0..0.25) i P (0.25..0.5); trójkąty przy wspólnej krawędzi x = 0.25: L0 (0,0)(0.25,0)(0.25,0.25)
    // i P1 (0.25,0)(0.5,0.25)(0.25,0.25). Pęka wspólna krawędź → kawałki łączą tylko dwa wierzchołki → rozszczepienie.
    // Po nim wierzchołki (0.25,0) w L i (0.25,0.25) w P wiszą na jednym więzie — peelDanglingMeshConstraints zrywa
    // dół L0 i górę P1. Oba mają już dwie pęknięte krawędzie i muszą umrzeć; żyją L1 i P0. Więz wspólnej krawędzi
    // zostaje jednak przy jednym z nich, drugi ma ją na nowych indeksach bez więzu — liczył ją jako całą i żył dalej.
    setParams(p, { damping: 1, substeps: 4, worldBounds: [-30, -30, 30, 30] });
    const a = mkGridMesh([0, 0], 2, 1, 0.25, { radius: 0.025, mass: 0.05, material: "salt" });
    for (const c of a.constraints) (c as S.DistanceConstraint).breakThreshold = 0.5;
    const cStart = p.constraintCount;
    spawnMesh(p, a.particles, a.constraints, a.faces);
    breakConstraints(p, device, a.constraints.flatMap((c, k) => {
      const d = c as S.DistanceConstraint;
      return Math.min(d.idxA, d.idxB) === 1 && Math.max(d.idxA, d.idxB) === 2 ? [cStart + k] : [];
    }));
    stepN(p, 17);
    for (let k = 0; k < 4 && !p.xpbdSpawnSafe; k++) await p.readParticlesBack(1);
    assert(p.particleCount === 8, `rozszczepienie powinno wydzielić 2 kopie: ${p.particleCount} cząstek`);
    stepN(p, 8);
    const rb = await p.readParticlesBack();
    const alive = (await p.readMeshFacesBack()).filter((f) => f.alive);
    const centers = alive.map((f) => [f.idxA, f.idxB, f.idxC].map((i) => rb[i]?.pos ?? [NaN, NaN])
      .reduce((s, q) => [s[0]! + q[0]! / 3, s[1]! + q[1]! / 3], [0, 0]).map((v) => v.toFixed(2)).join(","));
    assert(alive.length === 2, `żywe ścianki: ${alive.length} (oczekiwane 2 — L1 i P0), środki: ${centers.join(" | ")}`);
  }),

  test("5.57 rozcięta statyczna siatka: kawałki w osobnych grupach (zderzają się), mniejszy puszcza, objectId wspólny; nowa bryła nie bierze ich numeru", async (p, device) => {
    // Statyczny pas 5×2 komórek co 0.25; więzy węzłów kolumny x = 0.5 zrywane zaraz po spawnie — ścianki wokół niej
    // umierają, węzły kolumny zostają sierotami (skan je usuwa), a lewy (2 kolumny) i prawy (3) kawałek nie mają już
    // wspólnego wierzchołka. Większy prawy zostaje statyczny, odcięty lewy spada (releaseStaticFragments).
    setParams(p, { damping: 1, substeps: 4, worldBounds: [-30, -30, 30, 30] });
    const g = mkGridMesh([0, 0], 5, 2, 0.25, { radius: 0.025, mass: 0.05, material: "salt", isStatic: true });
    const cut = new Set(g.particles.flatMap((q, i) => (Math.abs(q.pos[0] - 0.5) < 1e-6 ? [i] : [])));
    for (const c of g.constraints) {
      const d = c as S.DistanceConstraint;
      d.breakThreshold = 0.5;
    }
    const cStart = p.constraintCount;
    spawnMesh(p, g.particles, g.constraints, g.faces);
    breakConstraints(p, device, g.constraints.flatMap((c, k) => (cut.has((c as S.DistanceConstraint).idxA) || cut.has((c as S.DistanceConstraint).idxB) ? [cStart + k] : [])));
    for (let k = 0; k < 5; k++) {
      stepN(p, 16);
      await p.readParticlesBack();
    }
    const rb = (await p.readParticlesBack()).filter((q) => q.mass > 0);
    const left = rb.filter((q) => q.pos[0] < 0.4);
    const right = rb.filter((q) => q.pos[0] > 0.6);
    assert(left.length > 0 && right.length > 0, `kawałki: ${left.length} / ${right.length}`);
    const groups = (list: S.Particle[]) => [...new Set(list.map((q) => q.collisionGroupId))];
    assert(groups(left).length === 1 && groups(right).length === 1, `grupy w kawałku: ${groups(left)} / ${groups(right)}`);
    assert(groups(left)[0] !== groups(right)[0], `oba kawałki w grupie ${groups(left)[0]}`);
    assert(new Set(rb.map((q) => q.objectId)).size === 1, "kawałki zmieniły objectId");
    assert(p.groupsCollide(groups(left)[0]!, groups(right)[0]!), "kawałki nie zderzają się ze sobą");
    assert(left.every((q) => !q.isStatic) && right.every((q) => q.isStatic), "odcięty mniejszy kawałek powinien puścić, reszta zostać");
    const other = mkGridMesh([3, 0], 1, 1, 0.25, { radius: 0.025, mass: 0.05 });
    const start = p.particleCount;
    spawnMesh(p, other.particles, other.constraints, other.faces);
    const fresh = (await p.readParticlesBack())[start]!;
    assert(![...groups(left), ...groups(right)].includes(fresh.collisionGroupId), `nowa bryła w grupie kawałka: ${fresh.collisionGroupId}`);
  }),

  test("5.58 solanka: 1 woda + k ziaren = 1 solanka (pary sąsiadów), odparowana z tafli i wrzeniem oddaje k ziaren pełnej wielkości (k < 1 — ziarno z prawdopodobieństwem k)", async (p) => {
    // Bez grawitacji: szachownica ziaren sypkiej soli i wody (każda cząstka ma sąsiadów drugiego rodzaju). Parowanie
    // wyłączone — liczy się samo rozpuszczanie: na każdą cząstkę wody, która stała się solanką, znika średnio k ziaren
    // (na krótko, zanim którychś ubędzie). Osobna kupka soli daleko od wody zostaje. Odparowana solanka: ziarno
    // z samej cząstki i k − 1 dosypane przez Physics (pierścień spalań), rozmiar jak z rozpadu XPBD
    // (degradeGrainSpacing → mpmGrainSpacing) — tu taki sam jak kratka sceny. Z tafli solanka paruje we własnym
    // tempie (mpmBrineEvaporationRate): przy 0 nie paruje, choć woda tak.
    const sp = 0.1;
    const k = 3;
    const prev = p.degradeGrainSpacing;
    p.degradeGrainSpacing = sp;
    try {
      type Liquid = "saltgrain" | "water" | "brine";
      const rho = (m: Liquid) => S.DEFAULT_FLUID_MATERIALS[m].density;
      const block = (x0: number, x1: number, y1: number, pick: (i: number, j: number) => Liquid, temp = 20) => {
        const out: S.MpmParticle[] = [];
        for (let i = 0; x0 + i * sp <= x1 + 1e-6; i++) {
          for (let j = 0; j * sp <= y1 + 1e-6; j++) {
            const material = pick(i, j);
            out.push(mkMpmParticle([x0 + i * sp, j * sp], { material, mass: rho(material) * sp * sp, radius: sp / 2, temp }));
          }
        }
        return out;
      };
      const scene = (o: { dissolve: number; evaporation: number; brineEvaporation?: number; grains?: number }) => {
        p.reset();
        setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
        Object.assign(p.simulation.params, {
          enableReactions: 1,
          mpmDissolveRate: o.dissolve,
          mpmBrineGrains: o.grains ?? k,
          mpmEvaporationRate: o.evaporation,
          mpmBrineEvaporationRate: o.brineEvaporation ?? o.evaporation,
          mpmEvaporationThin: 0,
          mpmBoilHeat: 0,
          mpmIsolatedLifetime: 0,
        });
        p.markSimulationDirty();
      };
      const live = (rb: S.MpmParticle[]) => rb.filter((q) => q.mass > 0);
      const count = (rb: S.MpmParticle[], m: S.MpmType) => live(rb).filter((q) => q.material === m).length;
      const grainMass = rho("saltgrain") * sp * sp;

      scene({ dissolve: 0.05, evaporation: 0 });
      const mixed = block(-3, 3, 1, (i, j) => ((i + j) % 2 === 0 ? "saltgrain" : "water"));
      const dry = block(-6, -5, 0.5, () => "saltgrain");
      p.spawnMpm([...mixed, ...dry]);
      stepN(p, 100);
      let rb = await p.readMpmParticlesBack();
      assertFinite(rb, "5.58");
      const brineMade = rb.slice(0, mixed.length).filter((q, n) => mixed[n]!.material === "water" && q.mass > 0 && q.material === "brine").length;
      const grainsGone = rb.slice(0, mixed.length).filter((q, n) => mixed[n]!.material === "saltgrain" && q.mass <= 0).length;
      assert(brineMade >= 30, `solanki z wody: ${brineMade} (ziaren ubyło ${grainsGone})`);
      assert(count(rb, "steam") === 0, "para bez parowania");
      const ratio = grainsGone / brineMade;
      assert(ratio > 0.6 * k && ratio < 1.4 * k, `ziaren na cząstkę solanki ${ratio.toFixed(2)} (${grainsGone} / ${brineMade}), oczekiwane ${k}`);
      assert(rb.slice(mixed.length).every((q) => q.mass > 0 && q.material === "saltgrain"), "sucha sól się rozpuściła");

      // Cienka warstwa solanki paruje z wierzchu: każda odparowana cząstka oddaje k ziaren pełnej wielkości, bez pary.
      scene({ dissolve: 0, evaporation: 3 });
      const brine = block(-2, 2, 0.1, () => "brine");
      p.spawnMpm(brine);
      stepN(p, 60);
      await p.readCombustionEvents();
      rb = await p.readMpmParticlesBack();
      let gone = brine.length - count(rb, "brine");
      let salt = count(rb, "saltgrain");
      assert(gone >= 30, `odparowało ${gone} z ${brine.length}`);
      assert(count(rb, "steam") + count(rb, "water") === 0, "solanka nie paruje w parę");
      assert(Math.abs(salt - k * gone) <= 0.1 * k * gone, `ziaren z odparowanej solanki ${salt}, oczekiwane ${k} × ${gone}`);
      const grains = live(rb).filter((q) => q.material === "saltgrain");
      assert(grains.every((q) => Math.abs(q.mass - grainMass) < 1e-6 && Math.abs(q.radius - 1.4 * sp) < 1e-6), `ziarno z solanki: masa ${grains[0]?.mass} (ma ${grainMass}), promień ${grains[0]?.radius}`);

      // Wrząca solanka bez ciepła parowania: od razu cała w sól.
      scene({ dissolve: 0, evaporation: 0 });
      const hot = block(-1, 1, 0.5, () => "brine", 130);
      p.spawnMpm(hot);
      stepN(p, 4);
      await p.readCombustionEvents();
      rb = await p.readMpmParticlesBack();
      gone = hot.length - count(rb, "brine");
      salt = count(rb, "saltgrain");
      assert(gone === hot.length, `wrząca solanka została: ${count(rb, "brine")}`);
      assert(Math.abs(salt - k * gone) <= 0.1 * k * gone, `ziaren z wrzenia ${salt}, oczekiwane ${k} × ${gone}`);

      // k < 1: z wrzącej solanki zostaje ziarno z prawdopodobieństwem k, reszta znika — bez dosypywania przez Physics.
      const frac = 0.25;
      scene({ dissolve: 0, evaporation: 0, grains: frac });
      p.spawnMpm(block(-1, 1, 0.5, () => "brine", 130));
      stepN(p, 4);
      await p.readCombustionEvents();
      rb = await p.readMpmParticlesBack();
      salt = count(rb, "saltgrain");
      // Rozkład dwumianowy: ±4 odchylenia standardowe.
      const sigma = Math.sqrt(hot.length * frac * (1 - frac));
      assert(count(rb, "brine") + count(rb, "water") + count(rb, "steam") === 0, `zostało coś poza solą: ${live(rb).map((q) => q.material).join(",")}`);
      assert(Math.abs(salt - frac * hot.length) <= 4 * sigma, `ziaren z wrzenia przy k = ${frac}: ${salt}, oczekiwane ${frac} × ${hot.length}`);
      assert(rb.length === hot.length, `Physics nic nie dosypało: ${rb.length} slotów z ${hot.length}`);

      // Solanka bez własnego tempa parowania nie paruje z tafli, woda obok tak.
      scene({ dissolve: 0, evaporation: 3, brineEvaporation: 0 });
      const still = block(-2, 2, 0.1, () => "brine");
      const pond = block(4, 8, 0.1, () => "water");
      p.spawnMpm([...still, ...pond]);
      stepN(p, 60);
      rb = await p.readMpmParticlesBack();
      assert(count(rb, "brine") === still.length && count(rb, "saltgrain") === 0, `solanka paruje bez mpmBrineEvaporationRate: zostało ${count(rb, "brine")} z ${still.length}`);
      assert(count(rb, "water") < pond.length, "woda obok paruje");
    } finally {
      p.degradeGrainSpacing = prev;
    }
  }),

  test("5.59 woda kapiąca na kupkę żwiru przesiąka przez nią na dno, a kupka zachowuje kształt", async (p) => {
    // Woda i żwir miały jeden wspólny pęd w węźle: kropla przy leżącym żwirze dostawała jego prędkość (≈0)
    // i zostawała na kupce. Teraz fazy mają osobne pędy i opór przesiąkania (mpmPorousDrag): woda spływa
    // przez pory, a kupka — której ciecz już nie rozpycha (kotwica gęstości względem miejsca w porach) —
    // ma bbox jak sucha.
    try {
      p.mpmCellSize = 0.25;
      setParams(p, { damping: 1, worldBounds: [-4, 0, 4, 6], substeps: 4 });
      setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
      const sp = 0.08;
      const grains: S.MpmParticle[] = [];
      for (let x = -1; x <= 1; x += sp) {
        for (let y = 0.2; y <= 1.0; y += sp) {
          grains.push(mkMpmParticle([x, y], { material: "gravel", mass: sp * sp * S.DEFAULT_FLUID_MATERIALS.gravel.density, radius: sp / 2 }));
        }
      }
      p.spawnMpm(grains);
      stepN(p, 300);
      const dry = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0 && q.material === "gravel");
      const bbox = (ps: typeof dry) => {
        const xs = ps.map((q) => q.pos[0]).sort((a, b) => a - b);
        return { half: (xs[Math.floor(xs.length * 0.98)]! - xs[Math.floor(xs.length * 0.02)]!) / 2, top: Math.max(...ps.map((q) => q.pos[1])) };
      };
      const before = bbox(dry);
      const water: S.MpmParticle[] = [];
      for (let x = -0.3; x <= 0.3; x += sp) {
        for (let y = before.top + 0.4; y <= before.top + 0.8; y += sp) {
          water.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
        }
      }
      p.spawnMpm(water);
      stepN(p, 500);
      const all = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
      assertFinite(all, "5.59");
      const wet = all.filter((q) => q.material === "water");
      const after = bbox(all.filter((q) => q.material === "gravel"));
      const wy = wet.map((q) => q.pos[1]).sort((a, b) => a - b);
      const medianY = wy[wy.length >> 1]!;
      const info = `wody ${wet.length}/${water.length}, mediana y ${medianY.toFixed(2)} (wierzch kupki ${before.top.toFixed(2)}), kupka: pół szerokości ${before.half.toFixed(2)} → ${after.half.toFixed(2)}, wierzch ${before.top.toFixed(2)} → ${after.top.toFixed(2)}`;
      assert(medianY < 0.35, `woda została na kupce zamiast przesiąknąć na dno: ${info}`);
      assert(Math.abs(after.half - before.half) < 0.15 * before.half, `woda rozepchnęła kupkę: ${info}`);
      assert(Math.abs(after.top - before.top) < 0.15, `woda zmieniła wysokość kupki: ${info}`);
    } finally {
      p.mpmCellSize = 0.5;
    }
  }),

  test("5.60 nasycona kupka żwiru pod kolumną wody: woda stoi nad kupką, kupka się nie rozpycha", async (p) => {
    // Kotwica gęstości cieczy liczy upakowanie względem miejsca w porach, więc woda w kupce nie jest
    // „przepakowana" przez szkielet ziaren, a szkielet nie liczy ściśnięcia z masy wody (to dawało falę
    // uderzeniową). Zbiornik z kupką na dnie zalany do góry: ziarna zostają na dnie, prędkości małe.
    try {
      p.mpmCellSize = 0.25;
      setParams(p, { damping: 1, worldBounds: [-1.5, 0, 1.5, 6], substeps: 4 });
      setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
      const sp = 0.08;
      const grains: S.MpmParticle[] = [];
      for (let x = -1; x <= 1; x += sp) {
        for (let y = 0.2; y <= 0.7; y += sp) {
          grains.push(mkMpmParticle([x, y], { material: "gravel", mass: sp * sp * S.DEFAULT_FLUID_MATERIALS.gravel.density, radius: sp / 2 }));
        }
      }
      p.spawnMpm(grains);
      stepN(p, 200);
      const dryBack = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
      const dry = dryBack.filter((q) => q.material === "gravel");
      const dryTop = Math.max(...dry.map((q) => q.pos[1]));
      const dryMeanY = dry.reduce((s, q) => s + q.pos[1], 0) / dry.length;
      const water: S.MpmParticle[] = [];
      for (let x = -1; x <= 1; x += sp) {
        for (let y = dryTop + 0.15; y <= dryTop + 0.15 + 1.2; y += sp) {
          water.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
        }
      }
      p.spawnMpm(water);
      stepN(p, 500);
      const all = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
      assertFinite(all, "5.60");
      const gr = all.filter((q) => q.material === "gravel");
      const wet = all.filter((q) => q.material === "water");
      const meanY = gr.reduce((s, q) => s + q.pos[1], 0) / gr.length;
      const grTop = Math.max(...gr.map((q) => q.pos[1]));
      const grSpeed = gr.map((q) => Math.hypot(q.vel[0], q.vel[1])).sort((a, b) => a - b)[Math.floor(gr.length * 0.9)]!;
      const waterTop = wet.map((q) => q.pos[1]).sort((a, b) => a - b)[Math.floor(wet.length * 0.95)]!;
      const waterSpeed = wet.map((q) => Math.hypot(q.vel[0], q.vel[1])).sort((a, b) => a - b)[Math.floor(wet.length * 0.9)]!;
      const info = `ziarna: średnie y ${dryMeanY.toFixed(2)} → ${meanY.toFixed(2)}, wierzch ${dryTop.toFixed(2)} → ${grTop.toFixed(2)}, v90 ${grSpeed.toFixed(2)}; woda: ${wet.length}/${water.length}, lustro ${waterTop.toFixed(2)}, v90 ${waterSpeed.toFixed(2)}`;
      assert(Math.abs(meanY - dryMeanY) < 0.12, `woda rozepchnęła albo wypchnęła kupkę: ${info}`);
      assert(grTop < dryTop + 0.15, `kupka urosła pod wodą: ${info}`);
      // Lustro wynika z objętości: woda (pole = masa/ρ) plus szkielet ziaren (bez porów) w zbiorniku szerokim na 3.
      const level = (water.length * sp * sp + (grains.length * sp * sp * (1 - S.DEFAULT_FLUID_MATERIALS.gravel.porosity))) / 3;
      assert(waterTop > grTop + 0.05, `woda nie utworzyła lustra nad kupką: ${info}, oczekiwane ≈ ${level.toFixed(2)}`);
      assert(waterTop > 0.7 * level, `woda ściśnięta albo zniknęła w porach: ${info}, oczekiwane ≈ ${level.toFixed(2)}`);
      assert(waterSpeed < 1.5 && grSpeed < 1.5, `układ nie uspokoił się: ${info}`);
    } finally {
      p.mpmCellSize = 0.5;
    }
  }),

  test("5.76 kwas żre gruz: ziarno przy kwasie znika, kwas po k ziarnach zobojętnia się w solankę; woda gruzu nie rusza", async (p) => {
    // Bez grawitacji: szachownica żwiru i kwasu — na cząstkę kwasu, która stała się solanką, znika średnio k ziaren
    // (pary sąsiadów, jak rozpuszczanie soli). Szachownica żwiru i wody obok zostaje cała, sucha kupka też.
    const sp = 0.1;
    const k = 3;
    type M = "gravel" | "acid" | "water";
    const rho = (m: M) => S.DEFAULT_FLUID_MATERIALS[m].density;
    const block = (x0: number, x1: number, pick: (i: number, j: number) => M) => {
      const out: S.MpmParticle[] = [];
      for (let i = 0; x0 + i * sp <= x1 + 1e-6; i++) {
        for (let j = 0; j * sp <= 1 + 1e-6; j++) {
          const material = pick(i, j);
          out.push(mkMpmParticle([x0 + i * sp, j * sp], { material, mass: rho(material) * sp * sp, radius: sp / 2 }));
        }
      }
      return out;
    };
    setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
    Object.assign(p.simulation.params, { enableReactions: 1, mpmAcidRate: 0.5, mpmAcidGrains: k, mpmEvaporationRate: 0, mpmIsolatedLifetime: 0 });
    p.markSimulationDirty();
    const acid = block(-3, 0, (i, j) => ((i + j) % 2 === 0 ? "gravel" : "acid"));
    const wet = block(3, 6, (i, j) => ((i + j) % 2 === 0 ? "gravel" : "water"));
    p.spawnMpm([...acid, ...wet]);
    stepN(p, 100);
    const rb = await p.readMpmParticlesBack();
    assertFinite(rb, "5.76");
    const brine = rb.slice(0, acid.length).filter((q, n) => acid[n]!.material === "acid" && q.mass > 0 && q.material === "brine").length;
    const eaten = rb.slice(0, acid.length).filter((q, n) => acid[n]!.material === "gravel" && q.mass <= 0).length;
    assert(brine >= 20, `zobojętnionego kwasu: ${brine} (żwiru ubyło ${eaten})`);
    const ratio = eaten / brine;
    assert(ratio > 0.6 * k && ratio < 1.4 * k, `ziaren na cząstkę kwasu ${ratio.toFixed(2)} (${eaten} / ${brine}), oczekiwane ${k}`);
    assert(rb.slice(acid.length).every((q) => q.mass > 0), "woda zjadła żwir");
  }),

  test("5.61 pojedyncze ziarno w wodzie opada z prędkością ≈ g/mpmPorousDrag", async (p) => {
    // Opór przesiąkania działa w obie strony: ziarno żwiru w zbiorniku wody opada względem niej ze stałą
    // prędkością g/k (k = mpmPorousDrag), a nie swobodnie. Woda trzymana w zbiorniku (zamknięte ściany).
    try {
      p.mpmCellSize = 0.25;
      setParams(p, { damping: 1, worldBounds: [-1.5, 0, 1.5, 8], substeps: 4 });
      setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
      const k = p.simulation.params.mpmPorousDrag;
      const sp = 0.08;
      const water: S.MpmParticle[] = [];
      for (let x = -1.2; x <= 1.2; x += sp) {
        for (let y = 0.1; y <= 4.5; y += sp) water.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
      }
      p.spawnMpm(water);
      stepN(p, 200);
      // Kilka ziaren tworzy zwarty blok 3×3 (pojedyncza cząstka byłaby rzadkim „ziarnem balistycznym").
      const block: S.MpmParticle[] = [];
      for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
          block.push(mkMpmParticle([-0.08 + i * sp, 3.0 + j * sp], { material: "gravel", mass: sp * sp * S.DEFAULT_FLUID_MATERIALS.gravel.density, radius: sp / 2 }));
        }
      }
      p.spawnMpm(block);
      const meanGrain = async () => {
        const g = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0 && q.material === "gravel");
        return { y: g.reduce((s, q) => s + q.pos[1], 0) / g.length, n: g.length };
      };
      stepN(p, 60);
      const a = await meanGrain();
      stepN(p, 60);
      const b = await meanGrain();
      const speed = (a.y - b.y) / (60 * 0.016);
      // Woda wokół ma ≈ ρ = 1, ziarno 2.7: wyporność zmniejsza efektywne g, ale drag liczony na pędzie względem
      // fazy cieczy — mierzymy tylko rząd wielkości.
      const expected = 9.81 / k;
      const info = `prędkość opadania ${speed.toFixed(2)} wu/s, g/k = ${expected.toFixed(2)} (k = ${k}), ziaren ${b.n}/9`;
      assert(speed > 0.3 * expected && speed < 2.5 * expected, `ziarno w wodzie opada z inną prędkością niż g/k: ${info}`);
    } finally {
      p.mpmCellSize = 0.5;
    }
  }),

  test("5.55 rozpad XPBD z degradeGrainSpacing: cząstka siatki → kratka ziaren na jej polu, masa i promień z odstępu", async (p) => {
    // Cząstka soli z siatki co 0.25 (masa = gęstość × 0.25²) przy odstępie 0.085 → 3×3 ziarna saltgrain co 0.085
    // wokół niej (±12.5% odstępu rozrzutu), każde z masą gęstość saltgrain × 0.085² i promieniem 1.4 × 0.085.
    const sp = 0.085;
    const prev = p.degradeGrainSpacing;
    p.degradeGrainSpacing = sp;
    try {
      setParams(p, { damping: 1, substeps: 4, worldBounds: [-30, -30, 30, 30] });
      spawnMesh(p, [mkParticle([1, 2], { radius: 0.025, mass: S.DEFAULT_SOLID_MATERIALS.salt.density * 0.0625, material: "salt" })]);
      stepN(p, 2);
      assert(await p.degradeXpbdParticles([0]), "degradacja cząstki soli");
      const grains = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
      assert(grains.length === 9, `ziaren: ${grains.length}`);
      const mass = S.DEFAULT_FLUID_MATERIALS.saltgrain.density * sp * sp;
      for (const q of grains) {
        assert(q.material === "saltgrain", `materiał ${q.material}`);
        assert(Math.abs(q.mass - mass) < 1e-6 && Math.abs(q.radius - 1.4 * sp) < 1e-6, `masa ${q.mass}, promień ${q.radius}`);
        assert(Math.abs(q.pos[0] - 1) < sp * 1.2 && Math.abs(q.pos[1] - 2) < sp * 1.2, `ziarno poza polem cząstki: ${q.pos}`);
      }
    } finally {
      p.degradeGrainSpacing = prev;
    }
  }),

  test("5.43 zapis i wczytanie stanu: exportXpbd/importXpbd (te same indeksy, maski grup) i exportMpm/importMpm", async (p) => {
    // Save/load gry: stan po nazwach pól, wczytany pod tymi samymi indeksami. Bryła ze ściankami na
    // łodydze (zrywalny więz do statycznej kotwicy), grupa-duch, para bez kolizji, krople wody.
    setParams(p, { damping: 1, substeps: 4, worldBounds: [-30, -30, 30, 30] });
    setGlobalForce(p, [0, -9.81]);
    spawnMesh(p, [mkParticle([0, 2], { isStatic: true, radius: 0.05 })]);
    const body = mkGridMesh([-0.25, 0.5], 2, 2, 0.25, { radius: 0.05, mass: 0.05 });
    const bodyStart = p.particleCount;
    spawnMesh(p, body.particles, body.constraints, body.faces);
    const top = bodyStart + body.outline.find((i) => body.particles[i]!.pos[1] === 1 && body.particles[i]!.pos[0] === 0)!;
    const link = p.constraintCount;
    p.addConstraints([mkDistance(0, top, 1, { compliance: 1e-7, breakThreshold: 0.01 })]);
    const bodyGroup = p.particles[bodyStart]!.collisionGroupId;
    p.setGroupGhost(bodyGroup, true);
    p.setGroupsCollide(bodyGroup, 1, false);
    p.spawnMpm(Array.from({ length: 20 }, (_, i) => mkMpmParticle([-2 + (i % 5) * 0.1, -1 + Math.floor(i / 5) * 0.1], { material: "water" })));
    stepN(p, 60);

    const xs = await p.exportXpbd();
    assert(xs !== null, "eksport XPBD");
    const ms = await p.exportMpm();
    assert(ms.particles.length > 0, "eksport MPM: żywe krople");
    // Zapis przechodzi przez JSON (tak go trzyma gra); stary zapis bez pola i z nieznanym rodzajem więzu.
    const snap = JSON.parse(JSON.stringify(xs)) as typeof xs & object;
    delete (snap.particles[top] as Record<string, unknown>).temp;
    (snap.particles[top] as Record<string, unknown>).bogus = 7;
    const extra = snap.constraints.length;
    snap.constraints.push({ kind: "teleport_constraint", idxA: 0, idxB: top });
    const mpm = JSON.parse(JSON.stringify(ms));
    const before = await p.readParticlesBack();

    // Inny świat w międzyczasie (reset + coś innego), potem wczytanie.
    p.reset();
    setParams(p, { damping: 1, substeps: 4, worldBounds: [-30, -30, 30, 30] });
    setGlobalForce(p, [0, -9.81]);
    spawnMesh(p, [mkParticle([5, 5], { radius: 0.05, mass: 0.1 })]);
    stepN(p, 5);
    p.importXpbd(snap);
    p.importMpm(mpm);

    assert(p.particleCount === before.length, `liczba cząstek ${p.particleCount} vs ${before.length}`);
    const after = await p.readParticlesBack();
    for (let i = 0; i < before.length; i++) {
      assert(distance2(after[i]!.pos, before[i]!.pos) < 1e-6, `cząstka ${i} w tym samym miejscu`);
    }
    assertApprox(after[top]!.temp, 20, 1e-3, "brakujące pole → domyślne ze schematu");
    const cs = await p.readConstraintsBack(p.constraintCount);
    assert(cs[link]!.kind === "distance_constraint", "łodyga pod tym samym indeksem");
    assert(cs[extra]!.kind === "none", "nieznany rodzaj więzu → pusty slot");
    assert(!p.groupsCollide(bodyGroup, 1), "para bez kolizji przywrócona");
    assert(p.mpmParticleCount === ms.particles.length, `krople MPM ${p.mpmParticleCount} vs ${ms.particles.length}`);

    // Po wczytaniu świat żyje dalej: bryła wisi na łodydze, nic nie wybucha.
    stepN(p, 120);
    const live = await p.readParticlesBack();
    assertFinite(live.slice(bodyStart, bodyStart + body.particles.length), "bryła po wczytaniu");
    assert(Math.abs(live[top]!.pos[1] - 1) < 0.1, `bryła wisi na łodydze po wczytaniu, szczyt y=${live[top]!.pos[1].toFixed(2)}`);
    const c = (await p.readConstraintsBack(p.constraintCount))[link]!;
    assert(c.kind === "distance_constraint" && !c.broken, "łodyga cała po wczytaniu");
  }),

  // === Poziom 6 — queries (lupa/inspekcja) ===
  // Broni czterech osobnych bugów rozjazdu, które zerowały cały tor query:
  //  1. tagi unii Query w shaderach vs kanoniczny codec,
  //  2. writeBuffer dataOffset (query nie trafiał na GPU),
  //  3. warunek mp.kind==0u (MpmParticleKind ma tylko 0 → zerował wszystko),
  //  4. MpmType_steam(4) vs MpmType_steam(9) w klasyfikacji materiału.
  test("6.1 radius query MPM liczy materiały w promieniu (pomija spoza)", async (p) => {
    const parts: S.MpmParticle[] = [];
    for (let i = 0; i < 12; i++) {
      parts.push(mkMpmParticle([Math.cos(i * 0.5) * 1.2, Math.sin(i * 0.5) * 1.2], { material: "water" }));
    }
    for (let i = 0; i < 6; i++) {
      parts.push(mkMpmParticle([Math.cos(i) * 1.0, Math.sin(i) * 1.0], { material: "steam" }));
    }
    for (let i = 0; i < 40; i++) {
      parts.push(mkMpmParticle([Math.cos(i * 0.31) * 2.0, Math.sin(i * 0.31) * 2.0], { material: "oxygen" }));
    }
    for (let i = 0; i < 9; i++) {
      parts.push(mkMpmParticle([Math.cos(i * 0.7) * 2.5, Math.sin(i * 0.7) * 2.5], { material: "methane" }));
    }
    for (let i = 0; i < 20; i++) {
      parts.push(mkMpmParticle([50 + i, 50], { material: "oil" })); // daleko poza promieniem
    }
    p.spawnMpm(parts);

    const promise = p.submitRadiusQuery([0, 0], 6, "mpm");
    p.step(1 / 60, true); // paused: cząstki się nie ruszają, bloki query i tak działają
    const res: any = await promise;

    assert(res != null && res.kind === "mpm_result", `oczekiwano mpm_result, było ${res?.kind}`);
    assertApprox(res.water, 12, 0, "liczba water w promieniu");
    assertApprox(res.steam, 6, 0, "liczba steam w promieniu");
    assertApprox(res.oxygen, 40, 0, "pełna liczba oxygen nie może być ograniczona próbką");
    assertApprox(res.methane, 9, 0, "pełna liczba methane nie może zależeć od kolejności bufora");
    // Cap próbki = QUERY_RESULT_MAX (8 od 2026-07-20; zmniejszone z 32, bo lokalne kopie
    // unii Query przekraczały private memory na Metal/Adreno — patrz processQueries*.wgsl).
    assertApprox(res.sampleCount, 8, 0, "próbka szczegółowa pozostaje ograniczona do QUERY_RESULT_MAX");
    assertApprox(res.totalCount, 67, 0, "totalCount obejmuje wszystkie trafienia w promieniu");
    assertApprox(res.oil, 0, 0, "olej poza promieniem nie liczony");
  }),

  test("6.2 radius query XPBD zbiera cząstki brył w promieniu (pomija spoza)", async (p) => {
    spawnMesh(p, [
      mkParticle([0, 0], { material: "glass" }),
      mkParticle([1, 0], { material: "glass" }),
      mkParticle([0, 1], { material: "rubber" }),
      mkParticle([-1, 0], { material: "rubber" }),
      mkParticle([30, 30], { material: "rock" }), // daleko poza promieniem
    ]);
    // XPBD query chodzi po spatials.collision_grid — jeden nie-pauzowany krok buduje grid.
    p.step(1 / 60, false);
    const promise = p.submitRadiusQuery([0, 0], 5, "xpbd");
    p.step(1 / 60, true);
    const res: any = await promise;

    assert(res != null && res.kind === "xpbd_result", `oczekiwano xpbd_result, było ${res?.kind}`);
    const parts = (res.xpbd as any[]).filter((q) => q && q.mass > 0);
    assertApprox(parts.length, 4, 0, "4 cząstki w promieniu, daleka pominięta");
    const mats = parts.map((q) => q.material).sort();
    assert(
      mats.filter((m) => m === "glass").length === 2 && mats.filter((m) => m === "rubber").length === 2,
      `materiały próbki zachowane, było ${mats.join(",")}`,
    );
  }),

  test("6.3 telemetry query używa kanonicznego tagu i łączy MPM z XPBD", async (p) => {
    spawnMesh(p, [mkParticle([0, 0], { temp: 20 })]);
    p.spawnMpm([mkMpmParticle([2, 0], { temp: 40 })]);
    p.queryTelemetry();
    p.step(1 / 60, true);
    await p.waitForGpu();
    for (let i = 0; i < 50 && p.lastTelemetry === null; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }

    const telemetry = p.lastTelemetry;
    if (!telemetry) throw new Error("telemetry query nie zwróciło wyniku");
    assertApprox(telemetry.mpmParticles, 1, 0, "liczba MPM w telemetrii");
    assertApprox(telemetry.xpbdParticles, 1, 0, "liczba XPBD w telemetrii");
    assertApprox(telemetry.xpbdConstraints, 0, 0, "liczba constraintów w telemetrii");
    assertApprox(telemetry.averageTemperature, 30, 1e-3, "średnia temperatura telemetrii");
    assertApprox(telemetry.maxTemperature, 40, 1e-3, "maksymalna temperatura telemetrii");
  }),

  test("6.4 pierścienie zdarzeń: kursor, przepełnienie, solanka i zerwane więzy", async () => {
    const raw = new ArrayBuffer(S.SIZEOF_FaceDeaths);
    const view = new DataView(raw);
    const faces = S.deserializeFaceDeaths(view, 0);
    assert(decodeFaceDeaths(raw).events.length === 0, "pusty pierścień");
    faces.cursor = faces.events.length + 3;
    faces.events.at(-1)!.group = 7;
    S.serializeFaceDeaths(faces, view, 0);
    const result = decodeFaceDeaths(raw);
    assert(result.events.length === faces.events.length && result.overflow === 3, "limit i nadmiar");
    assert(result.events.at(-1)!.group === 7, "ostatnia ścianka");

    const burns = S.deserializeMpmBurns(view, 0);
    burns.cursor = 2;
    burns.events[0] = { x: 1, y: 2, mass: 3, material: mpmIdx("brine") };
    burns.events[1] = { x: 4, y: 5, mass: 6, material: mpmIdx("methane") };
    S.serializeMpmBurns(burns, view, 0);
    const { events, brine } = decodeBurns(raw);
    assert(events.length === 1 && events[0]!.mass === 6 && brine[0]![0] === 1, "sól osobno od paliwa");

    const constraints = [mkDistance(0, 1, 1), mkDistance(1, 2, 1)];
    S.serializeConstraintBreaks({ cursor: 1, ids: Array(S.CONSTRAINT_BREAKS_IDS_LEN).fill(1) }, view, 0);
    const ids = ingestBreaks(raw, constraints);
    assert(ids.length === 1 && !constraints[0]!.broken && constraints[1]!.broken, "tylko zerwany więz");
  }),

  test("6.5 dźwięk: suma energii grupy, pozycja najsilniejszego kontaktu i przerwa", async () => {
    const raw = new ArrayBuffer(S.SIZEOF_AudioSignals);
    const view = new DataView(raw);
    const signals = S.deserializeAudioSignals(view, 0);
    signals.cursor = 2;
    signals.impacts[0] = { pos: [1, 1], energy: 1, material: 2, groupId: 3 };
    signals.impacts[1] = { pos: [2, 2], energy: 3, material: 2, groupId: 3 };
    S.serializeAudioSignals(signals, view, 0);
    const audio = new AudioImpacts();
    const config = { audioEnergyReference: 4, audioMinEnergy: 0 };
    const hits = audio.decode(raw, 0, config);
    assert(hits.length === 1 && hits[0]!.pos[0] === 2, "pozycja silniejszego kontaktu");
    assertApprox(hits[0]!.energy, 1 - Math.exp(-1), 1e-6, "energia po zsumowaniu");
    assert(audio.decode(raw, 1, config).length === 0, "przerwa po uderzeniu");
    audio.reset();
    assert(audio.decode(raw, 1, config).length === 1, "reset usuwa przerwę");
  }),

  // === Poziom 9 — regresje objętości MPM ===
  // Regresja rozjazdu J vs faktyczna gęstość: jednostronne BC przy podłodze (vy=max(vy,0))
  // działa jak zapadka — połówki cyklu w dół są wymazywane z gridu, w górę przechodzą —
  // pompując J cząstek przy dnie do jMax, podczas gdy fizycznie stoją zbite 3-4× ponad rest.
  // EOS widział wtedy "ekspansję" → zero ciśnienia → trwała utrata objętości + hipergęsta
  // warstwa przy dnie. Broni fixa: kotwica gęstościowa dla płynów w mpmG2p (relaks J w dół
  // do mat.density/local_heavy_density, gdy pomiar > rest).
  // WYŁĄCZONE (2026-09-26, prośba usera): 2× 20 s symulacji wody zarzyna maszynę.
  // Przywrócić: `[] as number[]` → `[4, 16]`.
  ...([] as number[]).map((substeps) => test(`9.1 woda pod grawitacją: J śledzi gęstość, brak zbitej warstwy przy dnie (substeps=${substeps})`, async (p) => {
    setParams(p, { worldBounds: [-10, -3, 10, 20], substeps });
    setForce(p, 0, {
      force: [0, -9.81],
      size: [1e4, 1e4, 0, 0],
      affectMpm: true,
      affectXpbd: false,
    });
    // Podłoga i ściany są statycznymi boundary XPBD; worldBounds pozostaje tylko
    // awaryjnym clampem domeny. Segmenty są próbkowane pod spatial hash midpointów.
    const boundaryPoints: [number, number][] = [];
    for (let x = -9; x < 9; x += 0.5) boundaryPoints.push([x, 0]);
    for (let y = 0; y < 20; y += 0.5) boundaryPoints.push([9, y]);
    boundaryPoints.push([9, 20]);
    const rightTop = boundaryPoints.length - 1;
    const leftStart = boundaryPoints.length;
    for (let y = 20; y > 0; y -= 0.5) boundaryPoints.push([-9, y]);
    const edges: S.Constraint[] = [];
    for (let i = 0; i < 36; i++) edges.push({ ...mkDistance(i, i + 1, 0.5), isBoundary: true } as S.Constraint);
    for (let i = 36; i < rightTop; i++) edges.push({ ...mkDistance(i, i + 1, 0.5), isBoundary: true } as S.Constraint);
    edges.push({ ...mkDistance(0, leftStart + 39, 0.5), isBoundary: true } as S.Constraint);
    for (let i = leftStart; i < leftStart + 39; i++) edges.push({ ...mkDistance(i, i + 1, 0.5), isBoundary: true } as S.Constraint);
    spawnMesh(p, boundaryPoints.map((pos) => mkParticle(pos, { isStatic: true, radius: 0.2 })), edges);
    // Odwzorowanie problematycznego presetu sandboxa: sampling gęstszy niż grid MPM,
    // mały promień render/contact i pełny jitter.
    const spacing = 0.3;
    const particles: S.MpmParticle[] = [];
    let seed = 0;
    const jitter = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return (seed / 0x7fffffff - 0.5) * spacing;
    };
    for (let x = -8.75 + spacing / 2; x < 8.75; x += spacing) {
      for (let y = spacing / 2; y < 8; y += spacing) {
        particles.push(
          mkMpmParticle([x + jitter(), y + jitter()], { mass: spacing * spacing, radius: 0.15, material: "water" }),
        );
      }
    }
    const cols = Math.round(17.5 / spacing);
    p.spawnMpm(particles);
    stepN(p, 600);
    const rbMid = await p.readMpmParticlesBack();
    assertFinite(rbMid, "9.1 (600)");
    const avgSpeedMid =
      rbMid.reduce((s, q) => s + Math.hypot(q.vel[0], q.vel[1]), 0) / rbMid.length;
    // Drugie 10 s: odróżnia gasnące dzwonienie po osiadaniu od wiecznego ruchu
    // (kotwica-regulator wstrzykiwała energię bez końca — woda "żyła").
    stepN(p, 600);
    const rb = await p.readMpmParticlesBack();
    assertFinite(rb, "9.1");
    // Pasma wysokości 0.5 (=dx) od podłogi. Przy sampling spacing<dx na pasmo
    // przypada odpowiednio więcej niż jeden rząd cząstek.
    const bandH = 0.5;
    const restPerBand = cols * bandH / spacing;
    const bands = new Map<number, { n: number; jSum: number; jMin: number; vSum: number }>();
    for (const q of rb) {
      const b = Math.floor((q.pos[1] - 0) / bandH);
      const e = bands.get(b) ?? { n: 0, jSum: 0, jMin: Infinity, vSum: 0 };
      e.n++;
      e.jSum += q.J;
      e.jMin = Math.min(e.jMin, q.J);
      e.vSum += Math.hypot(q.vel[0], q.vel[1]);
      bands.set(b, e);
    }
    const ys = rb.map((q) => q.pos[1]);
    const speeds = rb.map((q) => Math.hypot(q.vel[0], q.vel[1]));
    const avgSpeed = speeds.reduce((a, b) => a + b, 0) / speeds.length;
    const maxSpeed = Math.max(...speeds);
    // Zjazd po ścianach: średnie vy w pasach 1.0 od powierzchni ścian (x=±9) vs wnętrze.
    // Ujemne wallVy przy ~zerowym wnętrzu = kolumna przyścienna niedopodpierana (zapadka J).
    const meanVy = (qs: S.MpmParticle[]) =>
      qs.length ? qs.reduce((s, q) => s + q.vel[1], 0) / qs.length : 0;
    const wallVy = meanVy(rb.filter((q) => Math.abs(q.pos[0]) > 8.0));
    const bulkVy = meanVy(rb.filter((q) => Math.abs(q.pos[0]) < 7.0));
    // Średnia całej ściany potrafi ukryć zamknięty wir (góra i dół znoszą się).
    // Mierzymy więc spójny przepływ osobno w pionowych segmentach obu ścian.
    const wallSegments = new Map<string, S.MpmParticle[]>();
    for (const q of rb) {
      if (Math.abs(q.pos[0]) <= 8.0) continue;
      const key = `${q.pos[0] < 0 ? "L" : "R"}:${Math.floor(q.pos[1])}`;
      const segment = wallSegments.get(key) ?? [];
      segment.push(q);
      wallSegments.set(key, segment);
    }
    const maxSegmentVy = Math.max(0, ...[...wallSegments.values()]
      .filter((segment) => segment.length >= 4)
      .map((segment) => Math.abs(meanVy(segment))));
    console.log(
      `[TESTS] DIAG s=${substeps}: N=${rb.length}, wysokość końcowa=${(Math.max(...ys) - Math.min(...ys)).toFixed(2)} (start 8.0), rest/pasmo=${cols}, avg|v|@10s=${avgSpeedMid.toFixed(3)}, avg|v|@20s=${avgSpeed.toFixed(3)}, max|v|@20s=${maxSpeed.toFixed(3)}, wallVy=${wallVy.toFixed(3)}, maxSegmentVy=${maxSegmentVy.toFixed(3)}, bulkVy=${bulkVy.toFixed(3)}`,
    );
    for (const b of [...bands.keys()].sort((a, z) => a - z)) {
      const e = bands.get(b)!;
      console.log(
        `[TESTS] DIAG s=${substeps}: pasmo y=[${(b * bandH).toFixed(1)},${((b + 1) * bandH).toFixed(1)}) n=${e.n} (${(e.n / restPerBand).toFixed(2)}× rest) avgJ=${(e.jSum / e.n).toFixed(3)} minJ=${e.jMin.toFixed(3)} avg|v|=${(e.vSum / e.n).toFixed(3)}`,
      );
    }
    // Przed fixami (zapadka bez pasa buforowego obstacle, kotwica bez martwej strefy):
    // wysokość ~5.8, pasmo nad dnem 3.13× rest przy avgJ≈1.0+ (desync), avg|v| rosło bez
    // limitu (kotwica-regulator pompowała energię). Po fixach: wysokość ~7.0-7.3, dno
    // ~1.4-1.8× (hydrostatyka + tolerancja martwej strefy), avg|v| plateau ≈ 4·g·subDt
    // (szum dyskretnej grawitacji — nieusuwalny dla explicit MPM, maleje z substeps).
    const height = Math.max(...ys) - Math.min(...ys);
    assert(height > 6.5, `słup wody stracił objętość (start 8.0), wysokość=${height.toFixed(2)}`);
    assert(
      avgSpeed < 0.25 && avgSpeed < Math.max(0.25, avgSpeedMid * 1.3),
      `woda "żyje": avg|v|@20s=${avgSpeed.toFixed(3)} (@10s=${avgSpeedMid.toFixed(3)}) — energia nie gaśnie`,
    );
    // Prądy wzdłuż ścian (zapadka J / pas buforowy / nadkompensacja pomiaru dawały spójny
    // zjazd lub wznoszenie ±0.2-1.2). Po fixach prąd ścienny ma tonąć w ogólnym szumie.
    assert(
      Math.abs(wallVy) < 0.3,
      `spójny prąd wzdłuż ścian: wallVy=${wallVy.toFixed(3)} (bulk=${bulkVy.toFixed(3)})`,
    );
    assert(maxSegmentVy < 0.25, `lokalna komórka cyrkulacyjna przy ścianie: maxSegmentVy=${maxSegmentVy.toFixed(3)}`);
    let worstPack = 0;
    let worstJGap = 0;
    for (const e of bands.values()) {
      if (e.n < 8) continue; // skrajne, niepełne pasma (dno/powierzchnia) nie są miarodajne
      const pack = e.n / restPerBand;
      worstPack = Math.max(worstPack, pack);
      // J ma śledzić upakowanie: przy pack× rest oczekujemy avgJ ≈ 1/pack, nie J>1.
      if (pack > 1.2) worstJGap = Math.max(worstJGap, e.jSum / e.n - 1 / pack);
    }
    assert(worstPack < 2.0, `zbita warstwa: ${worstPack.toFixed(2)}× rest w jednym paśmie`);
    assert(
      worstJGap < 0.6,
      `J zdesynchronizowany z gęstością w zbitym paśmie (avgJ - 1/pack = ${worstJGap.toFixed(2)})`,
    );
  })),

  // === Poziom 10 — luz liny, limit kotwicy, staw (angle_constraint), sensory ===
  // Wszystko przy globalDamping = 0 (setParams): brak inercji Verleta, więc każdy krok jest
  // quasi-statyczną projekcją i asercje liczą się z ołówkiem, bez oscylacji.
  test("10.1 lina: powyżej maxRatio ściąga do granicy, w luzie nie koryguje, poniżej minRatio odpycha", async (p) => {
    setParams(p, { constraintIterations: 8 });
    const r = { radius: 0.1 };
    // Trzy pary daleko od siebie; rest = 1 w każdej.
    spawnMesh(p, [mkParticle([0, 0], { ...r, isStatic: true }), mkParticle([0, -2.5], r)], [mkDistance(0, 1, 1, { maxRatio: 2 })]);
    spawnMesh(p, [mkParticle([10, 0], { ...r, isStatic: true }), mkParticle([10, -1.5], r)], [mkDistance(0, 1, 1, { maxRatio: 2 })]);
    spawnMesh(p, [mkParticle([20, 0], { ...r, isStatic: true }), mkParticle([20, -0.3], r)], [mkDistance(0, 1, 1, { minRatio: 0.5, maxRatio: 2 })]);
    stepN(p, 60);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "10.1");
    assertApprox(distance2(rb[0].pos, rb[1].pos), 2, 0.05, "za daleko → ściągnięte do maxRatio·rest");
    assertApprox(distance2(rb[2].pos, rb[3].pos), 1.5, 1e-3, "w luzie → bez korekty");
    assertApprox(distance2(rb[4].pos, rb[5].pos), 0.5, 0.05, "za blisko → odepchnięte do minRatio·rest");
  }),

  test("10.2 kotwica z maxForce ciągnie o ograniczony impuls na krok; bez limitu dociąga od razu", async (p) => {
    setParams(p, { constraintIterations: 8 });
    // λ na substep ≤ maxForce·dt² → przesunięcie na krok = 100·0.016²/m = 0.0256.
    spawnMesh(
      p,
      [mkParticle([0, 0]), mkParticle([0, 50])],
      [mkAnchor(0, [10, 0], { maxForce: 100 }), mkAnchor(1, [10, 50])],
    );
    stepN(p, 20);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "10.2");
    assertApprox(rb[0].pos[0], 20 * 0.0256, 0.06, "ograniczona kotwica: 20 kroków po 0.0256");
    assertApprox(rb[0].pos[1], 0, 1e-3, "ograniczona kotwica nie schodzi z osi");
    assertApprox(rb[1].pos[0], 10, 0.05, "kotwica bez limitu dociąga do celu");
  }),

  test("10.2c podatna kotwica z tłumieniem nie buja; tłumi tylko ruch względem celu (vel)", async (p) => {
    // 4 podkroki i bez tłumienia globalnego (domyślne 0 testów zeruje prędkość) — jak w grach.
    setParams(p, { constraintIterations: 8, substeps: 4, damping: 1 });
    // Sprężyna k = 1/α = 25, masa 1: tłumienie krytyczne 2·√(k·m) = 10.
    const alpha = 0.04;
    const crit = 2 * Math.sqrt(1 / alpha);
    spawnMesh(
      p,
      [mkParticle([1, 0]), mkParticle([1, 10])],
      [mkAnchor(0, [0, 0], { compliance: alpha }), mkAnchor(1, [0, 10], { compliance: alpha, damping: crit })],
    );
    let swing = 0;
    let settled = 0;
    for (let k = 0; k < 150; k++) {
      stepN(p, 1);
      if (k < 120) continue;
      const rb = await p.readParticlesBack();
      swing = Math.max(swing, Math.abs(rb[0].pos[0]));
      settled = Math.max(settled, Math.abs(rb[1].pos[0]));
    }
    assert(swing > 0.3, `bez tłumienia sprężyna powinna dalej bujać, |x| ≤ ${swing.toFixed(3)}`);
    assert(settled < 0.02, `tłumiona krytycznie powinna stanąć, |x| = ${settled.toFixed(3)}`);

    // Cel jedzie 1 wu/s: z vel celu tłumienie go nie hamuje (cząstka w miejscu celu), bez vel —
    // ciągnie się za nim o tłumienie × v / k = 0.4.
    p.reset();
    setParams(p, { constraintIterations: 8, substeps: 4, damping: 1 });
    spawnMesh(
      p,
      [mkParticle([0, 0]), mkParticle([0, 10])],
      [mkAnchor(0, [0, 0], { compliance: alpha, damping: crit }), mkAnchor(1, [0, 10], { compliance: alpha, damping: crit })],
    );
    const dt = 0.016; // krok stepN
    for (let k = 1; k <= 150; k++) {
      p.setAnchorPos(0, [k * dt, 0], [1, 0]);
      p.setAnchorPos(1, [k * dt, 10]);
      stepN(p, 1);
    }
    const rb = await p.readParticlesBack();
    assertFinite(rb, "10.2c");
    const target = 150 * dt;
    assertApprox(rb[0].pos[0], target, 0.03, "z prędkością celu cząstka jedzie z celem");
    assertApprox(target - rb[1].pos[0], crit / (1 / alpha), 0.05, "bez prędkości celu zostaje w tyle o tłumienie·v/k");
  }),

  test("10.2d podatny distance z tłumieniem nie buja; ruchu i obrotu pary nie hamuje", async (p) => {
    // Sprężyna wzdłuż x: koniec 0 trzyma sztywna kotwica, koniec 1 startuje rozciągnięty o 0.5.
    // k = 1/α = 25, masa 1: tłumienie krytyczne 2·√(k·m) = 10.
    const alpha = 0.04;
    const crit = 2 * Math.sqrt(1 / alpha);
    const spring = async (damping: number) => {
      p.reset();
      setParams(p, { constraintIterations: 8, substeps: 4, damping: 1 });
      spawnMesh(p, [mkParticle([0, 0]), mkParticle([1.5, 0])], [mkAnchor(0, [0, 0], { compliance: 1e-9 }), mkDistance(0, 1, 1, { compliance: alpha, damping })]);
      let swing = 0;
      for (let k = 0; k < 150; k++) {
        stepN(p, 1);
        if (k < 120) continue;
        const rb = await p.readParticlesBack();
        swing = Math.max(swing, Math.abs(rb[1].pos[0] - 1));
      }
      return swing;
    };
    const free = await spring(0);
    const damped = await spring(crit);
    assert(free > 0.2, `bez tłumienia sprężyna powinna dalej bujać, |x − 1| ≤ ${free.toFixed(3)}`);
    assert(damped < 0.02, `tłumiona krytycznie powinna stanąć, |x − 1| = ${damped.toFixed(3)}`);

    // Para wiruje (ω = 2 rad/s) i leci (1 wu/s w x) — tłumienie wzdłuż więzu nie zabiera ani obrotu, ani pędu.
    p.reset();
    setParams(p, { constraintIterations: 8, substeps: 4, damping: 1 });
    const sub = 0.016 / 4;
    const omega = 2;
    spawnMesh(
      p,
      [mkParticle([-0.5, 0], { vel: [1 * sub, -omega * 0.5 * sub] }), mkParticle([0.5, 0], { vel: [1 * sub, omega * 0.5 * sub] })],
      [mkDistance(0, 1, 1, { compliance: alpha, damping: crit * 4 })],
    );
    const steps = 50;
    stepN(p, steps);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "10.2d");
    const t = steps * 0.016;
    const cx = (rb[0].pos[0] + rb[1].pos[0]) / 2;
    assertApprox(cx, t, 0.03, "środek pary leci dalej 1 wu/s");
    const turned = Math.atan2(rb[1].pos[1] - rb[0].pos[1], rb[1].pos[0] - rb[0].pos[0]);
    assertApprox(turned, omega * t, 0.08, "para obraca się dalej z ω");
  }),

  test("10.3 staw z limitem ±0.1 rad trzyma ramię pod grawitacją; staw bez limitu opada", async (p) => {
    setParams(p, { constraintIterations: 8 });
    setGlobalForce(p, [0, -9.81]);
    const r = { radius: 0.1 };
    const rest = -Math.PI / 2; // A(0,1)→B(0,0)→C(1,0): kąt prosty
    spawnMesh(
      p,
      [
        mkParticle([0, 1], { ...r, isStatic: true }), mkParticle([0, 0], { ...r, isStatic: true }), mkParticle([1, 0], r),
        mkParticle([10, 1], { ...r, isStatic: true }), mkParticle([10, 0], { ...r, isStatic: true }), mkParticle([11, 0], r),
      ],
      [
        mkDistance(1, 2, 1), mkAngle(0, 1, 2, rest, { minAngle: -0.1, maxAngle: 0.1 }),
        mkDistance(4, 5, 1), mkAngle(3, 4, 5, rest),
      ],
    );
    stepN(p, 200);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "10.3");
    const limited = wrapAngle(jointAngle(rb[0].pos, rb[1].pos, rb[2].pos) - rest);
    assert(limited <= 0.02, `ramię z limitem poszło w górę: diff=${limited.toFixed(3)}`);
    assert(limited >= -0.13, `limit -0.1 rad nie utrzymał ramienia: diff=${limited.toFixed(3)}`);
    assert(rb[2].pos[1] < -0.05, `ramię z limitem w ogóle nie opadło: y=${rb[2].pos[1].toFixed(3)}`);
    assert(rb[5].pos[1] < -0.3, `ramię bez limitu powinno opaść: y=${rb[5].pos[1].toFixed(3)}`);
  }),

  test("10.4 motor stawu dojeżdża do celu; bierny staw stoi", async (p) => {
    setParams(p, { constraintIterations: 8 });
    const r = { radius: 0.1 };
    const target = -Math.PI / 2 + 0.6;
    spawnMesh(
      p,
      [
        mkParticle([0, 1], { ...r, isStatic: true }), mkParticle([0, 0], { ...r, isStatic: true }), mkParticle([1, 0], r),
        mkParticle([10, 1], { ...r, isStatic: true }), mkParticle([10, 0], { ...r, isStatic: true }), mkParticle([11, 0], r),
      ],
      [
        mkDistance(1, 2, 1), mkAngle(0, 1, 2, target, { motorTorque: 50 }),
        mkDistance(4, 5, 1), mkAngle(3, 4, 5, target),
      ],
    );
    stepN(p, 300);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "10.4");
    const driven = wrapAngle(jointAngle(rb[0].pos, rb[1].pos, rb[2].pos) - target);
    const passive = wrapAngle(jointAngle(rb[3].pos, rb[4].pos, rb[5].pos) - target);
    assertApprox(driven, 0, 0.05, "motor: odchylenie od celu");
    assertApprox(passive, -0.6, 0.01, "bierny staw bez limitu nie rusza ramienia");
    assertApprox(distance2(rb[1].pos, rb[2].pos), 1, 0.02, "ramię trzyma długość podczas napędu");
  }),

  test("10.4b motor kąta świata (worldAxis) obraca swobodny pręt bez przesuwania; trzyma pręt na kotwicy poziomo", async (p) => {
    setParams(p);
    const r = { radius: 0.1 };
    const target = 1.0;
    // Pręt 0–1 swobodny, bez grawitacji (siła tylko w polu przy drugim pręcie). Pręt 2–3 przypięty
    // kotwicą za koniec 2 — bez motoru zwisłby pionowo.
    spawnMesh(
      p,
      [mkParticle([-0.5, 0], r), mkParticle([0.5, 0], r), mkParticle([10, 0], r), mkParticle([11, 0], r)],
      [
        mkDistance(0, 1, 1), mkAngle(0, 0, 1, target, { worldAxis: true, motorTorque: 50 }),
        mkDistance(2, 3, 1), mkAnchor(2, [10, 0]), mkAngle(2, 2, 3, 0, { worldAxis: true, motorTorque: 200 }),
      ],
    );
    setForce(p, 0, { force: [0, -9.81], pos: [10.5, 0], size: [3, 3, 0, 0], affectXpbd: true });
    stepN(p, 300);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "10.4b");
    const rod = Math.atan2(rb[1].pos[1] - rb[0].pos[1], rb[1].pos[0] - rb[0].pos[0]);
    assertApprox(rod, target, 0.05, "swobodny pręt: kąt świata");
    const cx = (rb[0].pos[0] + rb[1].pos[0]) / 2;
    const cy = (rb[0].pos[1] + rb[1].pos[1]) / 2;
    assert(Math.hypot(cx, cy) < 0.01, `motor kąta świata przesunął środek pręta: (${cx.toFixed(3)}, ${cy.toFixed(3)})`);
    assertApprox(distance2(rb[0].pos, rb[1].pos), 1, 0.02, "pręt trzyma długość podczas obrotu");
    const held = Math.atan2(rb[3].pos[1] - rb[2].pos[1], rb[3].pos[0] - rb[2].pos[0]);
    assert(Math.abs(held) < 0.1, `pręt na kotwicy powinien zostać poziomo, kąt=${held.toFixed(3)}`);
  }),

  test("10.4c tłumiony silnik kąta świata staje na celu; nietłumiony buja", async (p) => {
    setParams(p, { constraintIterations: 8, substeps: 4, damping: 1 });
    const r = { radius: 0.1 };
    // Pręt 1 wu, masy 1 na końcach: moment bezwładności wokół środka 0.5. Silnik k = 1/α = 5,
    // tłumienie krytyczne 2·√(k·I) ≈ 3.2.
    const alpha = 0.2;
    const crit = 2 * Math.sqrt(0.5 / alpha);
    spawnMesh(
      p,
      [mkParticle([-0.5, 0], r), mkParticle([0.5, 0], r), mkParticle([9.5, 0], r), mkParticle([10.5, 0], r)],
      [
        mkDistance(0, 1, 1), mkAngle(0, 0, 1, 1, { worldAxis: true, motorTorque: 100, motorCompliance: alpha }),
        mkDistance(2, 3, 1), mkAngle(2, 2, 3, 1, { worldAxis: true, motorTorque: 100, motorCompliance: alpha, motorDamping: crit }),
      ],
    );
    const ang = (q: readonly { pos: number[] }[], a: number) => Math.atan2(q[a + 1]!.pos[1]! - q[a]!.pos[1]!, q[a + 1]!.pos[0]! - q[a]!.pos[0]!);
    let swing = 0;
    let settled = 0;
    for (let k = 0; k < 200; k++) {
      stepN(p, 1);
      if (k < 160) continue;
      const rb = await p.readParticlesBack();
      swing = Math.max(swing, Math.abs(ang(rb, 0) - 1));
      settled = Math.max(settled, Math.abs(ang(rb, 2) - 1));
    }
    assert(swing > 0.2, `bez tłumienia pręt powinien dalej bujać, odchyłka ≤ ${swing.toFixed(3)}`);
    assert(settled < 0.03, `tłumiony powinien stanąć na celu, odchyłka ${settled.toFixed(3)}`);
  }),

  test("10.4f silnik obrotowy (motorSpin) kręci pręt z motorRate; zablokowany pcha w swoją stronę, nie zawraca", async (p) => {
    // Lekkie tłumienie globalne wygasza wahadło, a swobodnemu prętowi nie przeszkadza (silnik trzyma tempo).
    setParams(p, { constraintIterations: 8, substeps: 4, damping: 0.99 });
    const r = { radius: 0.1 };
    const rate = 2;
    // Pręt 0–1 swobodny bez grawitacji, silnik w lewo (+rate). Pręt 2–3 wisi pionowo na kotwicy
    // za koniec 2 w polu g = 9.81, cel = jego kąt (świeży staw), silnik w prawo (−rate) o momencie
    // 4 < m·g·L: nie podniesie pręta, ale trzyma go odchylonego w prawo. Bez motorSpin cel by stał
    // i pręt wisiałby pionowo; cel obracany z CPU nawinąłby się za ±π i silnik by zawrócił.
    spawnMesh(
      p,
      [mkParticle([-0.5, 0], r), mkParticle([0.5, 0], r), mkParticle([10, 0], r), mkParticle([10, -1], r)],
      [
        mkDistance(0, 1, 1), mkAngle(0, 0, 1, 0, { worldAxis: true, motorTorque: 50, motorDamping: 2, motorRate: rate, motorSpin: 1 }),
        mkDistance(2, 3, 1), mkAnchor(2, [10, 0]),
        mkAngle(2, 2, 3, -Math.PI / 2, { worldAxis: true, motorTorque: 4, motorRate: -rate, motorSpin: 1 }),
      ],
    );
    setForce(p, 0, { force: [0, -9.81], pos: [10.5, 0], size: [3, 3, 0, 0], affectXpbd: true });
    const ang = (q: readonly { pos: number[] }[], a: number) => Math.atan2(q[a + 1]!.pos[1]! - q[a]!.pos[1]!, q[a + 1]!.pos[0]! - q[a]!.pos[0]!);
    const wrap = (x: number) => x - 2 * Math.PI * Math.round(x / (2 * Math.PI));
    stepN(p, 160);
    let rb = await p.readParticlesBack();
    let last = ang(rb, 0);
    let turned = 0;
    const hanging = -Math.PI / 2 - Math.asin(4 / 9.81);
    let lo = Infinity;
    let hi = -Infinity;
    const samples = 20;
    for (let k = 0; k < samples; k++) {
      stepN(p, 5);
      rb = await p.readParticlesBack();
      assertFinite(rb, "10.4f");
      const now = ang(rb, 0);
      turned += wrap(now - last);
      last = now;
      lo = Math.min(lo, ang(rb, 2));
      hi = Math.max(hi, ang(rb, 2));
    }
    const expected = rate * samples * 5 * 0.016;
    assertApprox(turned / expected, 1, 0.1, `obrót swobodnego pręta ${turned.toFixed(2)} rad, oczekiwane ${expected.toFixed(2)}`);
    assertApprox(distance2(rb[0].pos, rb[1].pos), 1, 0.02, "pręt trzyma długość podczas obrotu");
    // Odchylenie w prawo, stałe i nie większe niż przy pełnym momencie (asin(4/g) ≈ 0.42 rad). Mniejsze
    // jest w porządku: Jacobi dzieli korektę C między jej więzy, efektywny moment wychodzi ~1.7.
    const swing = -Math.PI / 2 - (lo + hi) / 2;
    assert(swing > 0.1 && hi - lo < 0.02 && lo > hanging - 0.05,
      `zablokowany silnik: pręt powinien stać odchylony w prawo (do ${hanging.toFixed(2)} rad), kąty ${lo.toFixed(3)}..${hi.toFixed(3)}`);
  }),

  test("10.4e sonda kontaktu: kanał w Particle.flags raportuje kontakt samej cząstki obok raportu grupy", async (p) => {
    setParams(p, { damping: 1, substeps: 4, collisionIterations: 3, worldBounds: [-10, -10, 10, 10] });
    setGlobalForce(p, [0, -9.81]);
    p.setColliders([collider([0, -0.5], 6, 0.5)]);
    const [foot, head] = p.reserveContactGroups(2) ?? [];
    assert(foot !== undefined && head !== undefined, "powinny być wolne kanały");
    // Prostokąt 1 × 0.6 tuż nad podłogą: lewy dolny róg — sonda „stopa", lewy górny — sonda „głowa".
    const r = { radius: 0.05 };
    const pts = [mkParticle([-0.5, 0.06], r), mkParticle([0.5, 0.06], r), mkParticle([0.5, 0.66], r), mkParticle([-0.5, 0.66], r)];
    pts[0]!.flags = withContactChannel(pts[0]!.flags, foot!);
    pts[3]!.flags = withContactChannel(pts[3]!.flags, head!);
    const d = Math.hypot(1, 0.6);
    spawnMesh(p, pts, [mkDistance(0, 1, 1), mkDistance(1, 2, 0.6), mkDistance(2, 3, 1), mkDistance(3, 0, 0.6), mkDistance(0, 2, d), mkDistance(1, 3, d)]);
    const group = p.particles[0]!.collisionGroupId;
    assert(group !== foot && group !== head, `bryła nie dostaje zarezerwowanego kanału (grupa ${group}, kanały ${foot}, ${head})`);
    p.setGroupContactReport(group, true);
    stepN(p, 40);
    const words = await p.readContactReport();
    const footC = decodeGroupContacts(words, foot!);
    const headC = decodeGroupContacts(words, head!);
    const all = decodeGroupContacts(words, group);
    assert(footC.support.count > 0 && footC.support.ny > 0.95, `sonda stopy stoi na podłodze: ${JSON.stringify(footC.support)}`);
    assert((footC.flags & CONTACT_FLAGS.collider) !== 0, `sonda stopy dotyka kolidera: flagi ${footC.flags}`);
    assert(headC.all.count === 0 && headC.flags === 0, `sonda głowy nic nie dotyka: ${JSON.stringify(headC.all)}`);
    assert(all.support.count > footC.support.count, `raport grupy dalej liczy obie dolne cząstki: grupa ${all.support.count}, stopa ${footC.support.count}`);
    // Kolejna bryła też nie trafi na kanał.
    spawnMesh(p, [mkParticle([3, 1], r)]);
    const next = p.particles[p.particleCount - 1]!.objectId;
    assert(next !== foot && next !== head, `nowa bryła ma objectId ${next} poza kanałami`);
  }),

  test("10.4d mirrorXpbdObject: odbite położenia, a staw, pole i kąt świata trzymają odbity kształt", async (p) => {
    setParams(p, { constraintIterations: 8, substeps: 4, damping: 1 });
    const r = { radius: 0.05 };
    // Ramię zgięte o 1 rad w stawie B (silnik z limitem), trójkąt z polem i pręt na silniku kąta świata 0.4 rad.
    const pts: [number, number][] = [
      [0, 0], [1, 0], [1 + Math.cos(1), Math.sin(1)],
      [3, 0], [4, 0], [3.5, 0.8],
      [6, 0], [6 + Math.cos(0.4), Math.sin(0.4)],
    ];
    const bend = jointAngle(pts[0]!, pts[1]!, pts[2]!);
    const area = triArea(pts[3]!, pts[4]!, pts[5]!);
    const motor = { motorTorque: 100, motorCompliance: 0.01, motorDamping: 2 };
    spawnMesh(
      p,
      pts.map((q) => mkParticle(q, r)),
      [
        mkDistance(0, 1, 1), mkDistance(1, 2, 1), mkAngle(0, 1, 2, bend, { ...motor, minAngle: -0.3, maxAngle: 0.3 }),
        mkDistance(3, 4, 1), mkDistance(4, 5, Math.hypot(0.5, 0.8)), mkDistance(5, 3, Math.hypot(0.5, 0.8)), mkArea(3, 4, 5, area),
        mkDistance(6, 7, 1), mkAngle(6, 6, 7, 0.4, { ...motor, worldAxis: true }),
      ],
    );
    stepN(p, 30);
    const before = await p.readParticlesBack();
    const axis = 2;
    assert(await p.mirrorXpbdObject(p.particles[0]!.objectId, axis), "odbicie powinno się udać");
    const mirrored = await p.readParticlesBack();
    for (const [i, q] of mirrored.entries()) {
      assertApprox(q.pos[0], 2 * axis - before[i]!.pos[0], 1e-4, `cząstka ${i}: x odbite względem x = ${axis}`);
      assertApprox(q.pos[1], before[i]!.pos[1], 1e-4, `cząstka ${i}: y bez zmian`);
    }
    stepN(p, 60);
    const after = (await p.readParticlesBack()).map((q) => q.pos as [number, number]);
    // Bez przestawienia więzów staw wracałby do +1 rad, trójkąt by się wywinął, a pręt wracał do 0.4 rad.
    assertApprox(jointAngle(after[0]!, after[1]!, after[2]!), -bend, 0.05, "staw trzyma odbity kąt");
    assertApprox(triArea(after[3]!, after[4]!, after[5]!), -area, 0.05 * area, "trójkąt trzyma odbite pole");
    const rod = Math.atan2(after[7]![1] - after[6]![1], after[7]![0] - after[6]![0]);
    assertApprox(wrapAngle(rod - (Math.PI - 0.4)), 0, 0.05, "pręt trzyma odbity kąt świata");
  }),

  test("10.5 RegionSensor: ułamek cząstek w prostokącie, count i próg", async (p) => {
    setParams(p);
    const r = { radius: 0.1 };
    spawnMesh(p, [mkParticle([0.5, 0.5], r), mkParticle([0.2, 0.8], r), mkParticle([5, 5], r), mkParticle([6, 6], r)]);
    const box = { kind: "region_sensor", shape: "box", pos: [0.5, 0.5], size: [0.5, 0.5, 0, 0] };
    p.setSensors([
      S.Sensor.assert({ ...box, threshold: 0.5 }),
      S.Sensor.assert({ ...box, threshold: 0.75 }),
    ]);
    const got = await readSensorsOnce(p);
    const half = asRegion(got[0], "10.5 sensor 0");
    const strict = asRegion(got[1], "10.5 sensor 1");
    assertApprox(half.state, 0.5, 1e-6, "2 z 4 cząstek w pudełku");
    assert(half.count === 2, `count powinien być 2, był ${half.count}`);
    assert(half.triggered === true, "próg 0.5 przy 0.5 → triggered");
    assert(strict.triggered === false, "próg 0.75 przy 0.5 → nie triggered");
  }),

  test("10.6 BreakSensor: ułamek zerwanych więzów obiektu i świata", async (p) => {
    setParams(p);
    const r = { radius: 0.1 };
    spawnMesh(p, [mkParticle([0, 0], r), mkParticle([1, 0], r), mkParticle([2, 0], r)], [mkDistance(0, 1, 1), mkDistance(1, 2, 1)]);
    const objectId = p.particles[0]!.objectId;
    assert(objectId > 0, "spawn powinien nadać objectId");
    p.setSensors([
      S.Sensor.assert({ kind: "break_sensor", objectId, threshold: 0.5 }),
      S.Sensor.assert({ kind: "break_sensor", objectId: 0, threshold: 0.75 }),
    ]);
    p.debugBreakConstraint(0);
    const got = await readSensorsOnce(p);
    const sensors = got.map((sensor, i) => asBreak(sensor, `10.6 sensor ${i}`));
    for (const [i, sensor] of sensors.entries()) {
      assertApprox(sensor.state, 0.5, 1e-6, `sensor ${i}: 1 z 2 więzów zerwany`);
      assert(sensor.count === 1, `sensor ${i}: count powinien być 1, był ${sensor.count}`);
    }
    assert(sensors[0]!.triggered === true, "próg 0.5 → triggered");
    assert(sensors[1]!.triggered === false, "próg 0.75 → nie triggered");
  }),

  test("10.6b BreakSensor: więzy usunięte przez kompaktowanie liczą się jako zerwane (removed)", async (p) => {
    setParams(p);
    const r = { radius: 0.1 };
    // Bryła A: łańcuch 0-1-2-3, bryła B: 4-5-6 — obie bez grawitacji w miejscu.
    spawnMesh(p, [0, 1, 2, 3].map((x) => mkParticle([x, 0], r)), [mkDistance(0, 1, 1), mkDistance(1, 2, 1), mkDistance(2, 3, 1)]);
    spawnMesh(p, [0, 1, 2].map((x) => mkParticle([x, 3], r)), [mkDistance(0, 1, 1), mkDistance(1, 2, 1)]);
    const a = p.particles[0]!.objectId;
    const sensors = [
      S.Sensor.assert({ kind: "break_sensor", objectId: a, threshold: 0.5 }),
      S.Sensor.assert({ kind: "break_sensor", objectId: 0, threshold: 0.5 }),
    ];
    p.setSensors(sensors);
    p.debugBreakConstraint(0);
    await readSensorsOnce(p);
    // Zerwany 0-1 i odcięty 2-3 odchodzą przy kompaktowaniu; z A zostaje tylko 1-2.
    assert(await p.degradeXpbdParticles([3]), "kompaktowanie cząstki 3");
    assert(p.constraintCount === 3, `po kompaktowaniu 3 więzy (1-2 A i dwa B), było ${p.constraintCount}`);
    const check = (got: S.Sensor[], when: string) => {
      const [own, world] = got.map((s, i) => asBreak(s, `10.6b ${when} sensor ${i}`));
      assert(own!.removed === 2 && world!.removed === 2, `${when}: removed 2/2, było ${own!.removed}/${world!.removed}`);
      assertApprox(own!.state, 2 / 3, 1e-6, `${when}: A — 2 z 3 więzów zerwane (2 usunięte)`);
      assert(own!.count === 2 && own!.triggered, `${when}: A count 2 i triggered, było ${own!.count}/${own!.triggered}`);
      assertApprox(world!.state, 2 / 5, 1e-6, `${when}: świat — 2 z 5`);
    };
    check(await readSensorsOnce(p), "po kompaktowaniu");
    // Nowy zestaw sensorów (edytor pisze go po każdej edycji) też wie o usuniętych.
    check(await readSensorsOnceAfter(p, sensors), "po setSensors");

    // Zapis gry niesie liczniki; wczytanie je przywraca.
    const snap = await p.exportXpbd();
    assert(snap !== null, "exportXpbd");
    assert(snap!.removedBreakables[0] === 2 && snap!.removedBreakables[a] === 2, `zapis: ${snap!.removedBreakables[0]}/${snap!.removedBreakables[a]}`);
    p.importXpbd({ ...snap!, removedBreakables: [] });
    const cleared = asBreak((await readSensorsOnce(p))[0], "10.6b bez liczników");
    assert(cleared.removed === 0 && cleared.state === 0, `zapis bez liczników: removed ${cleared.removed}, state ${cleared.state}`);
    p.importXpbd(snap!);
    check(await readSensorsOnce(p), "po importXpbd");
  }),

  test("10.7 RegionSensor.objectId zawęża populację do jednego obiektu", async (p) => {
    setParams(p);
    const r = { radius: 0.1 };
    spawnMesh(p, [mkParticle([0.5, 0.5], r), mkParticle([0.5, 5], r)]); // 1 z 2 w pudełku
    spawnMesh(p, [mkParticle([0.3, 0.3], r), mkParticle([0.7, 0.7], r)]); // 2 z 2 w pudełku
    const first = p.particles[0]!.objectId;
    const second = p.particles[2]!.objectId;
    assert(first !== second, "dwa spawny powinny dostać różne objectId");
    const box = { kind: "region_sensor", shape: "box", pos: [0.5, 0.5], size: [0.5, 0.5, 0, 0] };
    p.setSensors([
      S.Sensor.assert({ ...box, objectId: first }),
      S.Sensor.assert({ ...box, objectId: second }),
      S.Sensor.assert({ ...box, objectId: 0 }),
    ]);
    const got = await readSensorsOnce(p);
    const states = got.map((sensor, i) => asRegion(sensor, `10.7 sensor ${i}`)).map((r) => [r.state, r.count]);
    assertApprox(states[0]![0]!, 0.5, 1e-6, "obiekt 1: połowa w pudełku");
    assertApprox(states[1]![0]!, 1, 1e-6, "obiekt 2: całość w pudełku");
    assertApprox(states[2]![0]!, 0.75, 1e-6, "świat: 3 z 4");
    assert(states[2]![1] === 3, `świat: count 3, był ${states[2]![1]}`);
  }),

  test("10.8 RegionSensor z includeMpm liczy cząstki MPM w populacji świata", async (p) => {
    setParams(p);
    p.spawnMpm([mkMpmParticle([0.5, 0.5]), mkMpmParticle([0.4, 0.4]), mkMpmParticle([9, 9])]);
    const box = { kind: "region_sensor", shape: "box", pos: [0.5, 0.5], size: [0.5, 0.5, 0, 0] };
    p.setSensors([S.Sensor.assert({ ...box, includeMpm: true }), S.Sensor.assert({ ...box, includeMpm: false })]);
    const got = await readSensorsOnce(p);
    const withMpm = asRegion(got[0], "10.8 sensor 0");
    const without = asRegion(got[1], "10.8 sensor 1");
    assertApprox(withMpm.state, 2 / 3, 1e-3, "2 z 3 cząstek MPM w pudełku");
    assert(withMpm.count === 2, `count MPM powinien być 2, był ${withMpm.count}`);
    assertApprox(without.state, 0, 1e-6, "bez MPM i bez XPBD populacja jest pusta");
    assert(without.triggered === false, "pusta populacja nie wyzwala");
  }),

  test("10.9 wyłączony sensor nic nie liczy i czyta jako zero", async (p) => {
    setParams(p);
    const r = { radius: 0.1 };
    spawnMesh(p, [mkParticle([0.5, 0.5], r), mkParticle([0.2, 0.8], r)]);
    const box = { kind: "region_sensor", shape: "box", pos: [0.5, 0.5], size: [0.5, 0.5, 0, 0], threshold: 0.5 };
    p.setSensors([S.Sensor.assert({ ...box, enabled: false }), S.Sensor.assert(box)]);
    const got = await readSensorsOnce(p);
    const off = asRegion(got[0], "10.9 sensor 0");
    const on = asRegion(got[1], "10.9 sensor 1");
    assert(off.state === 0 && off.count === 0 && off.triggered === false, `wyłączony sensor czyta ${off.state}/${off.count}/${off.triggered}`);
    assertApprox(on.state, 1, 1e-6, "włączony sensor obok widzi obie cząstki");
    assert(on.triggered === true, "włączony sensor wyzwala");
  }),

  test("10.12 spawnMpm bierze martwe sloty z odczytu i nie nadpisuje żywych", async (p) => {
    setParams(p, { substeps: 1, worldBounds: [-10, -10, 10, 10] });
    const absorber = (enabled: boolean): S.GameObject => ({ kind: "absorber", shape: "box", size: [1, 1, 0, 0], pos: [0.5, 0.5], rotation: 0, filterMaterials: 0, enabled, tally: 0 });
    p.simulation.absorbers[0] = absorber(true);
    p.markSimulationDirty();
    p.spawnMpm([mkMpmParticle([0.5, 0.5]), mkMpmParticle([-6, 6]), mkMpmParticle([0.5, 0.5])]);
    stepN(p, 5);
    p.simulation.absorbers[0] = absorber(false);
    p.markSimulationDirty();
    const first = await p.readMpmParticlesBack();
    assert(first.filter((q) => q.mass > 0).length === 1, `absorber kasuje dwie z trzech, żyje ${first.filter((q) => q.mass > 0).length}`);
    // Dwie nowe wchodzą w dwa martwe sloty, trzecia dopiero za koniec.
    p.spawnMpm([mkMpmParticle([3, 6]), mkMpmParticle([4, 6]), mkMpmParticle([5, 6])]);
    assert(p.mpmParticleCount === 4, `bufor rośnie tylko o jedną, jest ${p.mpmParticleCount}`);
    const second = await p.readMpmParticlesBack();
    assert(second.length === 4 && second.every((q) => q.mass > 0), "wszystkie cztery sloty żywe");
    assert(second[1]!.pos[0] < -5, `żywa cząstka została w swoim slocie, x=${second[1]!.pos[0]}`);
  }),

  test("10.10 AbsorbSensor liczy cząstki MPM skasowane przez absorbery z tym samym tally", async (p) => {
    setParams(p);
    const absorber = (pos: [number, number], tally: number): S.GameObject => ({
      kind: "absorber",
      shape: "box",
      size: [0.5, 0.5, 0, 0],
      pos,
      rotation: 0,
      filterMaterials: 0,
      enabled: true,
      tally,
    });
    p.simulation.absorbers[0] = absorber([0.5, 0.5], 2);
    p.simulation.absorbers[1] = absorber([4.5, 0.5], 0);
    p.simulation.absorbers[2] = absorber([8.5, 0.5], 2);
    // Ostatni licznik (ENGINE.ABSORB_TALLIES = 64, dawniej 16).
    p.simulation.absorbers[3] = absorber([2.5, 3.5], 64);
    p.markSimulationDirty();
    p.spawnMpm([
      mkMpmParticle([0.4, 0.5]), mkMpmParticle([0.6, 0.5]), mkMpmParticle([0.5, 0.7]), // tally 2
      mkMpmParticle([4.4, 0.5]), mkMpmParticle([4.6, 0.5]), // bez licznika
      mkMpmParticle([8.5, 0.5]), // tally 2, drugi absorber
      mkMpmParticle([2.5, 3.5]), // tally 64
      mkMpmParticle([-6, 6]), // poza absorberami
    ]);
    p.setSensors([
      S.Sensor.assert({ kind: "absorb_sensor", tally: 2 }),
      S.Sensor.assert({ kind: "absorb_sensor", tally: 1 }),
      S.Sensor.assert({ kind: "absorb_sensor", tally: 2, enabled: false }),
      S.Sensor.assert({ kind: "absorb_sensor", tally: 64 }),
    ]);
    const counts = async () =>
      (await readSensorsOnce(p)).map((sensor, i) => {
        if (sensor.kind !== "absorb_sensor") throw new Error(`10.10 sensor ${i}: oczekiwano absorb_sensor, było ${sensor.kind}`);
        return sensor.count;
      });
    const first = await counts();
    assert(first[0] === 4, `tally 2: 4 skasowane (dwa absorbery), było ${first[0]}`);
    assert(first[1] === 0, `tally 1 nikt nie nabija, było ${first[1]}`);
    assert(first[2] === 0, `wyłączony sensor czyta 0, było ${first[2]}`);
    assert(first[3] === 1, `tally 64 (ostatni licznik): 1 skasowana, było ${first[3]}`);
    const later = await counts();
    assert(later[0] === 4, `licznik narastający, nie liczy martwych drugi raz: ${later[0]}`);
    const rb = await p.readMpmParticlesBack();
    const alive = rb.filter((q) => q.mass > 0).length;
    assert(alive === 1, `żyje tylko cząstka poza absorberami, żyje ${alive}`);
  }),

  test("10.11 readMpmParticlesBack ze spawnMpm w trakcie odczytu oddaje stan z chwili zlecenia", async (p) => {
    setParams(p);
    p.spawnMpm([mkMpmParticle([0, 0]), mkMpmParticle([1, 0])]);
    stepN(p, 1);
    const pending = p.readMpmParticlesBack();
    p.spawnMpm([mkMpmParticle([2, 0]), mkMpmParticle([3, 0]), mkMpmParticle([4, 0])]);
    const rb = await pending;
    assert(rb.length === 2, `odczyt powinien mieć 2 cząstki sprzed spawnu, ma ${rb.length}`);
    assertFinite(rb, "10.11");
    assert((await p.readMpmParticlesBack()).length === 5, "kolejny odczyt widzi wszystkie 5");
  }),

  test("10.13 przeniesienie: cząstki z wlotu w kole wylotu, z jego prędkością; masa, materiał i temperatura zostają, maska zostawia żwir", async (p) => {
    setParams(p, { substeps: 1, worldBounds: [-10, -10, 10, 10] });
    const sp = 0.1;
    const water = (pos: [number, number]) => mkMpmParticle(pos, { material: "water", mass: sp * sp, radius: sp / 2, temp: 55 });
    p.spawnMpm([
      water([0.4, 0.5]), water([0.6, 0.5]), water([0.5, 0.7]), // we wlocie
      mkMpmParticle([0.5, 0.3], { material: "gravel", mass: sp * sp * 2.7, radius: sp / 2, temp: 55 }), // we wlocie, poza maską
      water([4, -4]), // poza wlotem
    ]);
    const outlet: [number, number] = [-5, 5];
    p.setTransfers([transfer([0.5, 0.5], [0.5, 0.5], outlet, { outletRadius: 0.3, outletVel: [1.5, -0.5], filterMaterials: mpmBit("water") })]);
    // Jeden krok: przeniesienie to ostatnia rzecz, która rusza MPM w podkroku, więc odczyt widzi dokładnie wylot.
    stepN(p, 1);
    const rb = await p.readMpmParticlesBack();
    assertFinite(rb, "10.13");
    assert(rb.every((q) => q.mass > 0), "nic nie zginęło");
    const moved = rb.slice(0, 3);
    for (const [i, q] of moved.entries()) {
      const d = Math.hypot(q.pos[0] - outlet[0], q.pos[1] - outlet[1]);
      assert(d <= 0.3 + 1e-4, `woda ${i} w kole wylotu (r ≤ 0.3), odległość ${d.toFixed(3)}`);
      assertApprox(q.vel[0], 1.5, 1e-5, `woda ${i}: vx wylotu`);
      assertApprox(q.vel[1], -0.5, 1e-5, `woda ${i}: vy wylotu`);
      assert(q.material === "water", `woda ${i} zostaje wodą, jest ${q.material}`);
      assertApprox(q.mass, sp * sp, 1e-7, `woda ${i}: masa`);
      assertApprox(q.temp, 55, 0.5, `woda ${i}: temperatura`);
      assert(q.J === 1 && q.F0[0] === 1 && q.F0[1] === 0 && q.F1[0] === 0 && q.F1[1] === 1, `woda ${i}: odkształcenie świeżej cząstki`);
    }
    const spread = Math.min(
      Math.hypot(moved[0]!.pos[0] - moved[1]!.pos[0], moved[0]!.pos[1] - moved[1]!.pos[1]),
      Math.hypot(moved[0]!.pos[0] - moved[2]!.pos[0], moved[0]!.pos[1] - moved[2]!.pos[1]),
      Math.hypot(moved[1]!.pos[0] - moved[2]!.pos[0], moved[1]!.pos[1] - moved[2]!.pos[1]),
    );
    assert(spread > 1e-3, `przeniesione nie lądują w jednym punkcie, najbliższa para ${spread.toExponential(2)}`);
    const gravel = rb[3]!;
    assert(Math.hypot(gravel.pos[0] - 0.5, gravel.pos[1] - 0.3) < 0.2, `żwir poza maską zostaje we wlocie: (${gravel.pos[0].toFixed(2)}, ${gravel.pos[1].toFixed(2)})`);
    const outside = rb[4]!;
    assert(Math.hypot(outside.pos[0] - 4, outside.pos[1] + 4) < 0.2, `woda poza wlotem zostaje: (${outside.pos[0].toFixed(2)}, ${outside.pos[1].toFixed(2)})`);
  }),

  test("10.14 przeniesienie z wydajnością: rate cząstek na sekundę, ułamek przechodzi na następne podkroki", async (p) => {
    setParams(p, { substeps: 4, worldBounds: [-10, -10, 10, 10] });
    // Przeniesione leżą przy wylocie samotnie — bez sprzątania samotnych kropel.
    p.simulation.params.mpmIsolatedLifetime = 0;
    p.markSimulationDirty();
    const sp = 0.1;
    const block: S.MpmParticle[] = [];
    for (let x = 0; x <= 1 + 1e-6; x += sp) for (let y = 0; y <= 1 + 1e-6; y += sp) block.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
    p.spawnMpm(block);
    p.setTransfers([transfer([0.5, 0.5], [1.5, 1.5], [-6, 6], { outletRadius: 1, rate: 30 })]);
    // 60 kroków po 0.016 s (240 podkroków po 0.004 s): 30 · 0.96 = 28.8 cząstki.
    stepN(p, 60);
    const alive = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    assert(alive.length === block.length, `nic nie zginęło: ${alive.length} z ${block.length}`);
    const moved = alive.filter((q) => q.pos[0] < -3).length;
    assert(moved >= 27 && moved <= 29, `przeniesione ~28.8 (rate 30/s przez 0.96 s), jest ${moved}`);
  }),

  test("10.15 przeniesienie: zatkany wylot (upakowanie od maxPacking) stoi, wolny przenosi", async (p) => {
    setParams(p, { substeps: 4, worldBounds: [-10, -10, 10, 10] });
    p.simulation.params.mpmIsolatedLifetime = 0;
    p.markSimulationDirty();
    const sp = 0.1;
    const water = (pos: [number, number]) => mkMpmParticle(pos, { material: "water", mass: sp * sp, radius: sp / 2 });
    // Pełna kałuża (upakowanie ~1) wokół (−5, 5) i dziewięć cząstek we wlocie w (3, 0).
    const pool: S.MpmParticle[] = [];
    for (let x = -5.6; x <= -4.4 + 1e-6; x += sp) for (let y = 4.4; y <= 5.6 + 1e-6; y += sp) pool.push(water([x, y]));
    const inlet: S.MpmParticle[] = [];
    for (let x = 2.9; x <= 3.1 + 1e-6; x += sp) for (let y = -0.1; y <= 0.1 + 1e-6; y += sp) inlet.push(water([x, y]));
    p.spawnMpm([...pool, ...inlet]);
    const pump = (outlet: [number, number]) => transfer([3, 0], [0.5, 0.5], outlet, { maxPacking: 0.5 });
    p.setTransfers([pump([-5, 5])]);
    stepN(p, 20);
    let alive = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    const stayed = alive.filter((q) => Math.hypot(q.pos[0] - 3, q.pos[1]) < 0.6).length;
    assert(stayed === inlet.length, `wylot w kałuży: nic nie przechodzi, we wlocie ${stayed} z ${inlet.length}`);
    p.setTransfers([pump([5, -5])]);
    stepN(p, 5);
    alive = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    const moved = alive.filter((q) => Math.hypot(q.pos[0] - 5, q.pos[1] + 5) < 1).length;
    assert(moved === inlet.length, `wolny wylot: przeniesione ${moved} z ${inlet.length}`);
    assert(alive.length === pool.length + inlet.length, `nic nie zginęło: ${alive.length} z ${pool.length + inlet.length}`);
  }),

  test("10.16 kaskada trzech pomp: woda z dolnej niecki trafia do górnej, nic nie ginie", async (p) => {
    setParams(p, { damping: 1, worldBounds: [-10, -6, 10, 12], substeps: 4 });
    // Próba liczy tylko pompy: bez parowania i sprzątania samotnych kropel (spadają z wylotów).
    p.simulation.params.mpmIsolatedLifetime = 0;
    p.simulation.params.mpmEvaporationRate = 0;
    setForce(p, 0, { force: [0, -9.81], size: [100, 100, 0, 0], affectMpm: true, affectXpbd: true });
    // Niecki schodami: dno k na y = 2k, środek x = −7.5 + 5k, wnętrze szerokie na 3.5, ściany do y = 2k + 2.
    const basins = [0, 1, 2, 3].map((k) => ({ cx: -7.5 + 5 * k, y: 2 * k }));
    p.setColliders(
      basins.flatMap(({ cx, y }) => [
        collider([cx, y - 0.25], 2.25, 0.25),
        collider([cx - 2, y + 1], 0.25, 1),
        collider([cx + 2, y + 1], 0.25, 1),
      ]),
    );
    const sp = 0.1;
    const water: S.MpmParticle[] = [];
    for (let x = basins[0]!.cx - 1.5; x <= basins[0]!.cx + 1.5 + 1e-6; x += sp) {
      for (let y = 0.05; y <= 0.35 + 1e-6; y += sp) water.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
    }
    p.spawnMpm(water);
    // Pompa k: wlot przy dnie niecki k, wylot 1.2 nad dnem niecki k + 1.
    p.setTransfers(
      [0, 1, 2].map((k) => {
        const from = basins[k]!;
        const to = basins[k + 1]!;
        return transfer([from.cx, from.y + 0.3], [1.75, 0.3], [to.cx, to.y + 1.2], { outletRadius: 0.3, rate: 150, maxPacking: 0.8, filterMaterials: mpmBit("water") });
      }),
    );
    stepN(p, 400);
    const alive = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    assertFinite(alive, "10.16");
    assert(alive.length === water.length, `nic nie zginęło: ${alive.length} z ${water.length}`);
    const per = basins.map(({ cx, y }) => alive.filter((q) => Math.abs(q.pos[0] - cx) < 2 && q.pos[1] > y - 0.2 && q.pos[1] < y + 2).length);
    assert(per[3]! >= water.length * 0.95, `woda w górnej niecce: ${per[3]} z ${water.length} (niecki ${per.join(" / ")})`);
  }),

  test("10.17 maska absorbera: kasuje tylko materiały z maski, reszta zostaje", async (p) => {
    setParams(p, { substeps: 1, worldBounds: [-10, -10, 10, 10] });
    const sp = 0.1;
    const at = (pos: [number, number], material: S.MpmType) => mkMpmParticle(pos, { material, mass: sp * sp, radius: sp / 2 });
    p.simulation.absorbers[0] = {
      kind: "absorber", shape: "box", size: [0.5, 0.5, 0, 0], pos: [0.5, 0.5], rotation: 0, enabled: true, tally: 3,
      filterMaterials: mpmBit("water") | mpmBit("brine"),
    };
    p.markSimulationDirty();
    // brine to MpmType 0 — dawniej filtr 0 znaczył „tylko ten materiał”, teraz maska 0 to „każdy”.
    p.spawnMpm([
      at([0.3, 0.5], "water"), at([0.7, 0.5], "water"), at([0.5, 0.3], "brine"),
      at([0.5, 0.7], "saltgrain"), at([0.5, 0.5], "gravel"),
    ]);
    const got = await readSensorsOnceAfter(p, [S.Sensor.assert({ kind: "absorb_sensor", tally: 3 })]);
    const ab = asAbsorb(got[0], "10.17");
    assert(ab.count === 3, `skasowane 3 (dwie wody, solanka), było ${ab.count}`);
    assert(ab.counts[mpmIdx("water")] === 2 && ab.counts[mpmIdx("brine")] === 1, `po materiale: woda ${ab.counts[mpmIdx("water")]}, solanka ${ab.counts[mpmIdx("brine")]}`);
    const alive = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0).map((q) => q.material).sort();
    assert(alive.join() === "gravel,saltgrain", `zostają sól i żwir spoza maski, zostało ${alive.join()}`);
  }),

  test("10.18 AbsorbSensor po materiale: counts[MpmType] z wszystkich absorberów tally, count = suma", async (p) => {
    setParams(p, { substeps: 1, worldBounds: [-10, -10, 10, 10] });
    const sp = 0.1;
    const at = (pos: [number, number], material: S.MpmType) => mkMpmParticle(pos, { material, mass: sp * sp, radius: sp / 2 });
    const absorber = (pos: [number, number], tally: number): S.GameObject => ({
      kind: "absorber", shape: "box", size: [0.5, 0.5, 0, 0], pos, rotation: 0, enabled: true, tally, filterMaterials: 0,
    });
    p.simulation.absorbers[0] = absorber([0.5, 0.5], 5);
    p.simulation.absorbers[1] = absorber([4.5, 0.5], 5);
    // Ostatnia komórka liczników: tally 64 × water (ostatni MpmType).
    p.simulation.absorbers[2] = absorber([2.5, 3.5], 64);
    p.markSimulationDirty();
    p.spawnMpm([
      at([0.3, 0.5], "water"), at([0.7, 0.5], "water"), at([0.5, 0.5], "gravel"),
      at([4.3, 0.5], "water"), at([4.7, 0.5], "oil"),
      at([2.5, 3.5], "water"),
    ]);
    const sensors = [
      S.Sensor.assert({ kind: "absorb_sensor", tally: 5 }),
      S.Sensor.assert({ kind: "absorb_sensor", tally: 64 }),
      S.Sensor.assert({ kind: "absorb_sensor", tally: 5, enabled: false }),
    ];
    const read = async (got: S.Sensor[]) => got.map((s, i) => asAbsorb(s, `10.18 sensor ${i}`));
    assert(mpmMaterials.length === S.ENGINE.MPM_MATERIALS, `ENGINE.MPM_MATERIALS = ${S.ENGINE.MPM_MATERIALS}, a MpmType ma ${mpmMaterials.length}`);
    const [five, last, off] = await read(await readSensorsOnceAfter(p, sensors));
    const expect: Partial<Record<S.MpmType, number>> = { water: 3, gravel: 1, oil: 1 };
    for (const [m, i] of mpmMaterials.map((m) => [m, mpmIdx(m)] as const)) {
      assert(five!.counts[i] === (expect[m] ?? 0), `tally 5, ${m}: ${expect[m] ?? 0}, było ${five!.counts[i]}`);
    }
    assert(five!.count === 5, `tally 5: count = suma 5, było ${five!.count}`);
    assert(last!.count === 1 && last!.counts[mpmIdx("water")] === 1, `tally 64 × water: 1, było ${last!.counts[mpmIdx("water")]}`);
    assert(off!.count === 0 && off!.counts.every((n) => n === 0), `wyłączony sensor czyta zera: ${off!.counts.join()}`);
    const [again] = await read(await readSensorsOnce(p));
    assert(again!.count === 5 && again!.counts[mpmIdx("water")] === 3, `liczniki narastające, martwych nie liczą drugi raz: ${again!.count}`);
  }),

  test("10.19 pompa z tally: AbsorbSensor liczy przeniesione po materiale, dokładnie tyle, ile przeszło", async (p) => {
    setParams(p, { substeps: 4, worldBounds: [-10, -10, 10, 10] });
    p.simulation.params.mpmIsolatedLifetime = 0;
    p.markSimulationDirty();
    const sp = 0.1;
    const block: S.MpmParticle[] = [];
    for (let x = 0; x <= 1 + 1e-6; x += sp) for (let y = 0; y <= 1 + 1e-6; y += sp) block.push(mkMpmParticle([x, y], { material: "water", mass: sp * sp, radius: sp / 2 }));
    // Żwir we wlocie, poza maską: nie przechodzi i nie liczy się.
    block.push(mkMpmParticle([0.55, 0.55], { material: "gravel", mass: sp * sp * 2.7, radius: sp / 2 }));
    p.spawnMpm(block);
    p.setTransfers([transfer([0.5, 0.5], [1.5, 1.5], [-6, 6], { outletRadius: 1, rate: 30, tally: 7, filterMaterials: mpmBit("water") })]);
    p.setSensors([S.Sensor.assert({ kind: "absorb_sensor", tally: 7 })]);
    stepN(p, 40);
    // Pompa staje, zanim przyjdzie odczyt — liczniki i cząstki widzą ten sam stan. Pierwszy odczyt
    // może być zleconym jeszcze w trakcie pompowania (stepN nie oddaje pętli zdarzeń), więc przepada.
    p.setTransfers([]);
    await readSensorsOnce(p);
    const ab = asAbsorb((await readSensorsOnce(p))[0], "10.19");
    const alive = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
    assert(alive.length === block.length, `nic nie zginęło: ${alive.length} z ${block.length}`);
    const moved = alive.filter((q) => q.pos[0] < -3).length;
    assert(moved > 10, `pompa przeniosła wodę, ${moved}`);
    assert(ab.count === moved && ab.counts[mpmIdx("water")] === moved, `licznik = przeniesione (${moved}), było ${ab.count} / woda ${ab.counts[mpmIdx("water")]}`);
    assert(ab.counts[mpmIdx("gravel")] === 0, `żwir się nie liczy, było ${ab.counts[mpmIdx("gravel")]}`);
  }),

  test("11.1 raport obiektów: środek, prędkość, prostokąt, brzeg, pole i ścianki zgadzają się z cząstkami", async (p, device) => {
    // Prostokąt 2 × 1 z siatki 4 × 2 (bok 0.5), cały w ruchu w prawo; nawinięcie ścianek z meshu dowolne.
    const mesh = mkGridMesh([1, 2], 4, 2, 0.5, { radius: 0.1, vel: [0.004, 0] });
    mesh.faces.forEach((f, k) => {
      if (k % 2) [f.idxB, f.idxC] = [f.idxC, f.idxB];
    });
    spawnMesh(p, mesh.particles, mesh.constraints, mesh.faces);
    stepN(p, 1);
    const report = await p.readObjectReport();
    const ps = await p.readParticlesBack();
    const id = ps[0]!.objectId;
    assert(id > 0, "bryła dostała objectId");
    assert(report.count(id) === ps.length, `count ${report.count(id)} ≠ ${ps.length}`);
    const dt = p.simulation.params.dt;
    const mean = (f: (q: S.Particle) => number) => ps.reduce((a, q) => a + f(q), 0) / ps.length;
    const [cx, cy] = report.centroid(id);
    assertApprox(cx, mean((q) => q.pos[0]), 2e-3, "środek x");
    assertApprox(cy, mean((q) => q.pos[1]), 2e-3, "środek y");
    const [vx, vy] = report.velocity(id);
    assertApprox(vx, mean((q) => (q.pos[0] - q.prevPos[0]) / dt), 2e-2, "prędkość x");
    assertApprox(vy, mean((q) => (q.pos[1] - q.prevPos[1]) / dt), 2e-2, "prędkość y");
    assert(vx > 0.1, `bryła jedzie w prawo (vx ${vx})`);
    const box = report.bounds(id)!;
    assertApprox(box[0], Math.min(...ps.map((q) => q.pos[0])) - 0.1, 2e-3, "prostokąt minX");
    assertApprox(box[3], Math.max(...ps.map((q) => q.pos[1])) + 0.1, 2e-3, "prostokąt maxY");
    assert(report.boundaryEdges(id) === 12, `krawędzie brzegu ${report.boundaryEdges(id)} ≠ 12`);
    assertApprox(report.stretch(id), 1, 0.02, "rozciągnięcie w spoczynku");
    assertApprox(report.area(id), 2, 0.02, "pole 2 × 1");
    assert(report.faces(id) === mesh.faces.length, `ścianki ${report.faces(id)} ≠ ${mesh.faces.length}`);
    assert(report.invertedFaces(id) === 0, `odwrócone ścianki zdrowej bryły: ${report.invertedFaces(id)}`);
    assert(report.count(id + 1) === 0 && report.bounds(id + 1) === null, "pusty objectId bez danych");

    // Lustrzane odbicie (x → 2 − x) spełnia wszystkie więzy odległości, ale wywraca bryłę na lewą
    // stronę: pole ujemne, każda ścianka odwrócona.
    const start = ps.findIndex((q) => q.objectId === id);
    const flipped = ps.map((q) => ({ ...q, pos: [2 * cx - q.pos[0], q.pos[1]], prevPos: [2 * cx - q.pos[0], q.pos[1]] }));
    const raw = new ArrayBuffer(flipped.length * S.SIZEOF_Particle);
    flipped.forEach((q, k) => S.serializeParticle(q as S.Particle, new DataView(raw), k * S.SIZEOF_Particle));
    p.notifyXpbdWrite();
    device.queue.writeBuffer(p.buffers.particlesBuffer, start * S.SIZEOF_Particle, raw);
    const inverted = await p.readObjectReport();
    assertApprox(inverted.area(id), -2, 0.02, "pole wywiniętej");
    assert(inverted.invertedFaces(id) === mesh.faces.length, `odwrócone ${inverted.invertedFaces(id)} ≠ ${mesh.faces.length}`);
  }),

  test("11.2 raport obiektów w kroku: włączony daje świeży raport z kontaktami, rozciągnięcie rośnie", async (p, device) => {
    const mesh = mkGridMesh([0, 0], 2, 1, 0.5, { radius: 0.1 });
    spawnMesh(p, mesh.particles, mesh.constraints, mesh.faces);
    const id = (await p.readParticlesBack())[0]!.objectId;
    p.objectReports = true;
    let calls = 0;
    p.onObjectReport = () => calls++;
    stepN(p, 4);
    await p.waitForGpu();
    for (let i = 0; i < 200 && calls === 0; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const r = p.objectReport;
    assert(r !== null && calls > 0, "krok oddał raport");
    assert(r!.frame <= p.frameCount && r!.frame > 0, `klatka raportu ${r!.frame}`);
    assert(r!.count(id) === mesh.particles.length, "raport z kroku widzi bryłę");
    assert(r!.contacts(1).support.count >= 0, "kontakty dekodują się z tej samej kopii");
    // Jedna cząstka rogu odsunięta o 0.5: jej krawędź brzegu ma ~2× długość spoczynkową.
    const ps = await p.readParticlesBack();
    const moved = { ...ps[0]!, pos: [ps[0]!.pos[0] - 0.5, ps[0]!.pos[1]], prevPos: [ps[0]!.pos[0] - 0.5, ps[0]!.pos[1]] };
    const raw = new ArrayBuffer(S.SIZEOF_Particle);
    S.serializeParticle(moved as S.Particle, new DataView(raw), 0);
    p.notifyXpbdWrite();
    device.queue.writeBuffer(p.buffers.particlesBuffer, 0, raw);
    const stretched = await p.readObjectReport();
    assert(stretched.stretch(id) > 1.8, `rozciągnięcie po odsunięciu ${stretched.stretch(id).toFixed(2)}`);
    p.objectReports = false;
    p.onObjectReport = null;
    p.reset();
    assert(p.objectReport === null, "reset czyści raport");
  }),

  test("11.3 raport obiektów: środek i prędkość ważone masą, daleko od początku układu", async (p) => {
    // Masy 1 i 3 w odległości 4: środek masy 3 od lżejszej. Daleko od (0, 0) — sumy idą względem
    // kotwicy, więc położenie bryły nie psuje precyzji.
    const light = mkParticle([40, 30], { mass: 1, radius: 0.1, vel: [0.002, 0] });
    const heavy = mkParticle([44, 30], { mass: 3, radius: 0.1, vel: [0.002, 0] });
    spawnMesh(p, [light, heavy], [mkDistance(0, 1, 4)]);
    stepN(p, 1);
    const report = await p.readObjectReport();
    const ps = await p.readParticlesBack();
    const id = ps[0]!.objectId;
    assertApprox(report.mass(id), 4, 1e-3, "masa");
    const [cx, cy] = report.centroid(id);
    assertApprox(cx, (ps[0]!.pos[0] + 3 * ps[1]!.pos[0]) / 4, 1e-3, "środek masy x");
    assertApprox(cy, 30, 1e-3, "środek masy y");
    const a = report.anchor(id)!;
    assertApprox(a[0], ps[0]!.pos[0], 1e-4, "kotwica to cząstka o najniższym indeksie");
    const dt = p.simulation.params.dt;
    const v = (q: S.Particle) => (q.pos[0] - q.prevPos[0]) / dt;
    assertApprox(report.velocity(id)[0], (v(ps[0]!) + 3 * v(ps[1]!)) / 4, 1e-2, "prędkość środka masy");
  }),

  test("11.4 raport obiektów: ścianka płaska przy spawnie nie jest odwrócona od drgnięcia, przewrócona jest", async (p, device) => {
    // Trzy cząstki na prostej (ucho triangulacji wzdłuż prostego brzegu) + czwarta nad nimi.
    const pts = [mkParticle([0, 0]), mkParticle([1, 0]), mkParticle([2, 0]), mkParticle([1, 1])];
    const faces: S.MeshFace[] = [
      { idxA: 0, idxB: 1, idxC: 2, objectId: 0, alive: true, restArea: 0, brokenEdges: 0 },
      { idxA: 0, idxB: 2, idxC: 3, objectId: 0, alive: true, restArea: 0, brokenEdges: 0 },
    ];
    spawnMesh(p, pts, [mkDistance(0, 1, 1), mkDistance(1, 2, 1), mkDistance(2, 3, Math.SQRT2), mkDistance(3, 0, Math.SQRT2)], faces);
    const move = async (k: number, pos: [number, number]) => {
      const q = (await p.readParticlesBack())[k]!;
      const raw = new ArrayBuffer(S.SIZEOF_Particle);
      S.serializeParticle({ ...q, pos, prevPos: pos }, new DataView(raw), 0);
      p.notifyXpbdWrite();
      device.queue.writeBuffer(p.buffers.particlesBuffer, k * S.SIZEOF_Particle, raw);
    };
    const id = (await p.readParticlesBack())[0]!.objectId;
    assert((await p.readObjectReport()).invertedFaces(id) === 0, "spawn: nic odwróconego");
    await move(1, [1, 0.01]);
    assert((await p.readObjectReport()).invertedFaces(id) === 0, "płaska ścianka ugięta o 0.6° się nie liczy");
    await move(1, [1, 0.6]);
    assert((await p.readObjectReport()).invertedFaces(id) === 1, "przewrócona o ~30° już tak");
  }),

  test("12.1 powietrze: łapacz nad jednym szybem pędzi pętlę przez chodnik do drugiego, ślepy chodnik stoi", async (p) => {
    airLoopSetup(p);
    setAirScene(p, airLoop);
    stepN(p, 8);
    const air = await p.air.read();
    const down = -air.flux(1, 0, -6, -5);
    const along = air.flux(0, 2, -6, -5);
    const up = air.flux(1, 0, 5, 6);
    const blind = air.flux(1, -7.5, -1, 0);
    // Ciąg 33 wu (2 × 11 szybów + 11 chodnika), szerokość 5 węzłów: Q ≈ P · 5·dx / L.
    const expected = (AIR_CATCHER * 5 * air.grid.dx) / 33;
    assert(down > 0 && along > 0 && up > 0, `w dół szybem A, w prawo chodnikiem, w górę szybem B: ${down.toFixed(4)} / ${along.toFixed(4)} / ${up.toFixed(4)}`);
    assertApprox(along, down, 0.02 * down, "chodnik niesie tyle, ile wpada szybem A");
    assertApprox(up, down, 0.02 * down, "szyb B oddaje tyle, ile wpada szybem A");
    assertApprox(along, expected, 0.25 * expected, `wydatek z oporu ciągu (oczekiwane ~${expected.toFixed(3)})`);
    assert(Math.abs(blind) < 0.01 * along, `ślepy chodnik prawie stoi: ${blind.toExponential(2)} przy ${along.toFixed(4)}`);
    stepN(p, 2);
    const again = (await p.air.read()).flux(0, 2, -6, -5);
    assertApprox(again, along, 0.005 * along, "ustalony: dwa kroki później to samo");
  }),

  test("12.2 powietrze: zamknięte drzwi w chodniku zatrzymują pętlę, ciśnienie łapacza stoi przed nimi", async (p) => {
    airLoopSetup(p);
    setAirScene(p, (x, y) => (inBox(x, y, 0, 0.25, -6, -5) ? 0 : airLoop(x, y)));
    stepN(p, 8);
    const air = await p.air.read();
    const along = air.flux(0, -3, -6, -5);
    assert(Math.abs(along) < 1e-5, `za drzwiami nic nie płynie: ${along.toExponential(2)}`);
    const [ia, ja] = air.node(-5.5, 0);
    const [ib, jb] = air.node(5.5, 0);
    assertApprox(air.phiAt(ia, ja), AIR_CATCHER, 0.01 * AIR_CATCHER, "szyb A pod ciśnieniem łapacza");
    assertApprox(air.phiAt(ib, jb), 0, 0.01 * AIR_CATCHER, "szyb B jak niebo");
  }),

  test("12.3 powietrze: miech na końcu ślepego chodnika wydmuchuje przez szyb swój wydatek; w zamkniętej komorze staje na maxPressure", async (p) => {
    setParams(p, { worldBounds: [-10, -10, 10, 10] });
    p.air.enabled = true;
    p.air.iterations = 300;
    p.air.setPort(2, { fixed: true, pressure: 0 });
    const perNode = 0.01;
    // Miech w chodniku prawie idealny (opór ciągu daje mu ~1 ciśnienia), w komorze z charakterystyką.
    p.air.setPort(3, { source: perNode, maxPressure: 1e6 });
    p.air.setPort(4, { source: 0.1, maxPressure: 6 });
    let bellowsNodes = 0;
    setAirScene(p, (x, y) => {
      if (inBox(x, y, -1, 0, 5.5, 6)) return airPort(2);
      if (inBox(x, y, 5.5, 6, -6, -5)) return bellowsNodes++, airPort(3);
      if (inBox(x, y, 8, 8, 8, 8)) return airPort(4);
      return inBox(x, y, -1, 0, -6, 6) || inBox(x, y, -1, 6, -6, -5) || inBox(x, y, 7.5, 8.5, 7.5, 8.5) ? AIR_OPEN : 0;
    });
    assert(bellowsNodes === 15, `miech na 3 × 5 węzłach, jest ${bellowsNodes}`);
    stepN(p, 8);
    const air = await p.air.read();
    const total = perNode * bellowsNodes;
    assertApprox(air.flux(0, 2, -6, -5), -total, 0.02 * total, "chodnikiem w stronę szybu idzie cały wydatek miecha");
    assertApprox(air.flux(1, 0, -1, 0), total, 0.02 * total, "szybem w górę też");
    const [ic, jc] = air.node(8, 8);
    const sealed = air.phiAt(ic, jc);
    assertApprox(sealed, 6, 0.01 * 6, "zamknięta komora z miechem: ciśnienie z charakterystyki");
    const [ie, je] = air.node(7.5, 7.5);
    assertApprox(air.phiAt(ie, je), 6, 0.01 * 6, "w całej komorze to samo (nic nie płynie)");
  }),

  test("12.4 powietrze: woda w poprzek chodnika zamyka przepływ (przewodność z siatki MPM)", async (p) => {
    airLoopSetup(p);
    setAirScene(p, airLoop);
    stepN(p, 8);
    const open = (await p.air.read()).flux(0, 2, -6, -5);
    const sp = 0.0625;
    const water = p.simulation.materials[mpmIdx("water")]!.density;
    const block: S.MpmParticle[] = [];
    for (let x = 1; x <= 2 + 1e-6; x += sp) {
      for (let y = -6.25; y <= -4.75 + 1e-6; y += sp) block.push(mkMpmParticle([x, y], { material: "water", mass: water * sp * sp, radius: sp / 2 }));
    }
    p.spawnMpm(block);
    stepN(p, 3);
    const air = await p.air.read();
    const [i, j] = air.node(1.5, -5.5);
    assert(air.kAt(i, j) < 0.1, `węzeł w wodzie prawie zamknięty: k = ${air.kAt(i, j).toFixed(3)}`);
    const blocked = air.flux(0, -3, -6, -5);
    assert(blocked < 0.15 * open, `woda dławi pętlę: ${blocked.toFixed(4)} przy ${open.toFixed(4)} bez wody`);
    assertFinite(await p.readMpmParticlesBack(), "12.4");
  }),

  test("12.5 powietrze: oddech w zamkniętej komorze — objętość gazu się zgadza, zużyte powietrze opada pod spąg", async (p) => {
    setParams(p, { worldBounds: [-10, -10, 10, 10] });
    p.air.enabled = true;
    p.air.iterations = 1;
    setAirScene(p, (x, y) => (inBox(x, y, -1.5, 1.5, -1, 1) ? AIR_OPEN : 0));
    const rate = 0.05;
    p.air.setSources([{ pos: [0, 0], radius: 0.5, rate: [rate, 0, 0, 0] }]);
    stepN(p, 120);
    let air = await p.air.read({ flow: false });
    const total = (f: typeof air) => {
      let sum = 0;
      for (let x = -1.5; x <= 1.5 + 1e-6; x += f.grid.dx) for (let y = -1; y <= 1 + 1e-6; y += f.grid.dx) sum += f.gasAt(...f.node(x, y)) * f.grid.dx ** 2;
      return sum;
    };
    const made = rate * 120 * 0.016;
    assertApprox(total(air), made, 0.15 * made, "w komorze tyle gazu, ile wyszło ze źródła (minus nasycenie przy nim)");
    p.air.setSources([]);
    stepN(p, 1500);
    air = await p.air.read({ flow: false });
    assertApprox(total(air), made, 0.05 * made, "bez źródła gaz nie znika ani nie przybywa");
    const row = (y: number) => {
      let sum = 0;
      for (let x = -1.5; x <= 1.5 + 1e-6; x += air.grid.dx) sum += air.gasAt(...air.node(x, y));
      return sum;
    };
    assert(row(-1) > 1.5 * row(1), `przy spągu więcej niż pod stropem: ${row(-1).toFixed(3)} / ${row(1).toFixed(3)}`);
    assert(air.sample(5, 5) === 0, "w ścianie nic");
  }),

  test("12.6 powietrze: przepływ wynosi zużyte powietrze szybem na niebo; bez źródła chodnik się przewietrza", async (p) => {
    airLoopSetup(p);
    p.air.setPort(1, { fixed: true, pressure: 40 });
    setAirScene(p, airLoop);
    stepN(p, 8);
    p.air.iterations = 24;
    p.air.setSources([{ pos: [-3, -5.5], radius: 0.5, rate: [0.2, 0, 0, 0] }]);
    stepN(p, 1000);
    let air = await p.air.read();
    const down = air.sample(2, -5.5);
    const up = air.sample(-5.5, -5.5);
    assert(down > 0.01, `za źródłem (z prądem) zużyte powietrze: ${down.toFixed(4)}`);
    assert(up < 0.01 * down, `przed źródłem (pod prąd) czysto: ${up.toExponential(2)} przy ${down.toFixed(4)}`);
    assert(air.sample(5.5, 2) > 0.2 * down, `szybem B idzie na górę: ${air.sample(5.5, 2).toFixed(4)}`);
    assert(air.sample(5.5, 7) === 0, "niebo nad szybem B świeże");
    p.air.setSources([]);
    stepN(p, 1500);
    air = await p.air.read();
    assert(air.sample(2, -5.5) < 0.05 * down, `chodnik przewietrzony: ${air.sample(2, -5.5).toExponential(2)} (było ${down.toFixed(4)})`);
  }),

  test("12.7 powietrze: stężenia przeżywają exportAirGas → importAirGas", async (p) => {
    setParams(p, { worldBounds: [-10, -10, 10, 10] });
    p.air.enabled = true;
    p.air.iterations = 1;
    setAirScene(p, (x, y) => (inBox(x, y, -3, 3, -1, 1) ? AIR_OPEN : 0));
    p.air.setSources([{ pos: [-2, 0], radius: 0.5, rate: [0.1, 0.05, 0, 0] }]);
    stepN(p, 60);
    const saved = await p.air.exportGas();
    assert(saved.some((v) => v > 0), "coś jest do zapisania");
    p.air.setSources([{ pos: [2, 0], radius: 0.5, rate: [0.3, 0, 0, 0] }]);
    stepN(p, 60);
    p.air.importGas(saved);
    const back = await p.air.exportGas();
    assert(back.every((v, i) => v === saved[i]), "po wczytaniu to samo co w zapisie");
  }),

  test("12.8 powietrze: ciąg kominowy — ognisko na dnie szybu B wyciąga powietrze nim w górę, szyb A wciąga", async (p) => {
    setParams(p, { worldBounds: [-10, -10, 10, 10] });
    p.air.enabled = true;
    p.air.iterations = 300;
    p.air.setPort(2, { fixed: true, pressure: 0 });
    // Pętla jak w 12.1, ale oba szyby otwarte na niebo — bez łapacza nic jej nie pędzi.
    setAirScene(p, (x, y) => (inBox(x, y, -6, -5, 5.5, 6) ? airPort(2) : airLoop(x, y)));
    stepN(p, 8);
    let air = await p.air.read();
    assert(Math.abs(air.flux(0, 2, -6, -5)) < 1e-4, `zimna pętla stoi: ${air.flux(0, 2, -6, -5).toExponential(2)}`);
    p.air.iterations = 40;
    p.air.setSources([{ pos: [5.5, -5.5], radius: 0.6, rate: [0, 0, 0, 200] }]);
    stepN(p, 600);
    air = await p.air.read();
    const [i, j] = air.node(5.5, -2);
    assert(air.gasAt(i, j, 3) > 5, `szyb B nad ogniskiem ciepły: ${air.gasAt(i, j, 3).toFixed(1)}°`);
    const up = air.flux(1, 0, 5, 6);
    const down = -air.flux(1, 0, -6, -5);
    const along = air.flux(0, 2, -6, -5);
    assert(up > 0.01 && down > 0.01 && along > 0.01, `w górę szybem B, w dół szybem A, chodnikiem w prawo: ${up.toFixed(4)} / ${down.toFixed(4)} / ${along.toFixed(4)}`);
    assertApprox(along, down, 0.05 * down, "chodnik niesie tyle, ile wpada szybem A");
    assert(air.sample(-5.5, 0, 3) < 0.05 * air.gasAt(i, j, 3), `szyb A zimny (wciąga świeże z góry): ${air.sample(-5.5, 0, 3).toFixed(2)}°`);
  }),

  test("12.9 powietrze: gorąca cząstka MPM (ponad progiem reakcji) grzeje powietrze przy sobie", async (p) => {
    setParams(p, { worldBounds: [-10, -10, 10, 10] });
    p.air.enabled = true;
    p.air.iterations = 8;
    setAirScene(p, (x, y) => (inBox(x, y, -3, 3, -1, 1) ? AIR_OPEN : 0));
    p.spawnMpm([mkMpmParticle([0, 0], { material: "gravel", mass: 0.01, radius: 0.05, temp: 600 })]);
    stepN(p, 10);
    const air = await p.air.read();
    assert(air.sample(0, 0, 3) > 50, `przy gorącej cząstce ciepło: ${air.sample(0, 0, 3).toFixed(1)}°`);
    assert(air.sample(-2.5, 0, 3) < 1, `z daleka zimno: ${air.sample(-2.5, 0, 3).toFixed(2)}°`);
  }),

  test("12.10 powietrze: metan (kanał 1) zbiera się pod stropem; patchAirGas zeruje go w prostokącie", async (p) => {
    setParams(p, { worldBounds: [-10, -10, 10, 10] });
    p.air.enabled = true;
    p.air.iterations = 1;
    setAirScene(p, (x, y) => (inBox(x, y, -1.5, 1.5, -1, 1) ? AIR_OPEN : 0));
    p.air.setSources([{ pos: [0, 0], radius: 0.5, rate: [0, 0.05, 0, 0] }]);
    stepN(p, 120);
    p.air.setSources([]);
    stepN(p, 1500);
    let air = await p.air.read({ flow: false });
    const row = (f: typeof air, y: number) => {
      let sum = 0;
      for (let x = -1.5; x <= 1.5 + 1e-6; x += f.grid.dx) sum += f.gasAt(...f.node(x, y), 1);
      return sum;
    };
    assert(row(air, 1) > 1.5 * row(air, -1), `pod stropem więcej niż przy spągu: ${row(air, 1).toFixed(3)} / ${row(air, -1).toFixed(3)}`);
    // Górna połowa komory: metan do zera, zużyte powietrze 0.5 — reszta pola zostaje.
    const [i0, j0] = air.node(-1.5, 0.25);
    const [i1, j1] = air.node(1.5, 1);
    const w = i1 - i0 + 1;
    const h = j1 - j0 + 1;
    const patch = new Float32Array(w * h * 4);
    for (let k = 0; k < w * h; k++) patch[k * 4] = 0.5;
    const below = row(air, -1);
    p.air.patchGas(i0, j0, w, h, patch);
    air = await p.air.read({ flow: false });
    assert(row(air, 1) === 0 && air.gasAt(...air.node(0, 1), 0) === 0.5, "w prostokącie to, co wpisane");
    assert(row(air, -1) === below, "pod prostokątem bez zmian");
  }),

  test("12.11 powietrze: lżejszy metan rozpływa się pod stropem zamkniętego chodnika (wypór od składu, air.lift)", async (p) => {
    setParams(p, { worldBounds: [-10, -10, 10, 10] });
    p.air.enabled = true;
    p.air.iterations = 40;
    const far = async (lift: [number, number, number, number]) => {
      p.air.clear();
      p.air.lift = lift;
      setAirScene(p, (x, y) => (inBox(x, y, -3, 3, -0.5, 0.75) ? AIR_OPEN : 0));
      p.air.setSources([{ pos: [2.5, 0.5], radius: 0.4, rate: [0, 0.05, 0, 0] }]);
      stepN(p, 300);
      p.air.setSources([]);
      stepN(p, 3450);
      const air = await p.air.read({ flow: false });
      return { roof: air.sample(-2, 0.75, 1), floor: air.sample(-2, -0.5, 1) };
    };
    const plain = await far([0, 0, 0, 1]);
    // Przepływ potencjalny nie ma bezwładności (jak przez porowaty ośrodek), więc prąd grawitacyjny jest w nim wolny —
    // gra stroi metan wyżej niż fizyczne 132 (theminer: 1000).
    const layered = await far([-32, 1000, 9, 1]);
    assert(layered.roof > 3 * plain.roof, `pod stropem po drugiej stronie więcej z wyporem: ${layered.roof.toFixed(4)} przy ${plain.roof.toFixed(4)} bez`);
    assert(layered.roof > 2 * layered.floor, `pod stropem, nie przy spągu: ${layered.roof.toFixed(4)} / ${layered.floor.toFixed(4)}`);
  }),

  test("12.12 powietrze: ogień bierze tlen z pola — olej zużywa powietrze w komorze, w zużytym (chokeAt) się dusi", async (p) => {
    // Plama gorącego oleju jak w 2.26 w zamkniętej komorze pola powietrza, które startuje z zużyciem `stale`.
    const scene = (stale: number) => {
      p.reset();
      setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
      p.simulation.params.enableReactions = 1;
      p.simulation.params.mpmAmbientAir = 1;
      p.simulation.params.mpmOilBurnRate = 10;
      p.simulation.params.mpmSmotherDensity = 0;
      p.simulation.params.mpmSmokeFade = 0;
      p.markSimulationDirty();
      p.air.enabled = true;
      p.air.iterations = 8;
      setAirScene(p, (x, y) => (inBox(x, y, -3, 3, -1, 2) ? AIR_OPEN : 0));
      const g = p.air.grid;
      const gas = new Float32Array(g.w * g.h * 4);
      for (let k = 0; k < g.w * g.h; k++) gas[k * 4] = stale;
      p.air.patchGas(g.x0, g.y0, g.w, g.h, gas);
      const sp = 0.1;
      const parts: S.MpmParticle[] = [];
      for (let x = -1; x <= 1 + 1e-6; x += sp) {
        for (let y = 0; y <= 0.5 + 1e-6; y += sp) parts.push(mkMpmParticle([x, y], { material: "oil", mass: 0.9 * sp * sp, radius: sp / 2, temp: 300 }));
      }
      p.spawnMpm(parts);
      return parts.length;
    };
    const burnt = async (n: number) => {
      const rb = await p.readMpmParticlesBack();
      assertFinite(rb, "12.12");
      return rb.slice(0, n).filter((q) => q.material !== "oil").length;
    };
    let n = scene(0);
    stepN(p, 60);
    const fresh = await burnt(n);
    const air = await p.air.read({ flow: false });
    let used = 0;
    for (let x = -3; x <= 3 + 1e-6; x += air.grid.dx) for (let y = -1; y <= 2 + 1e-6; y += air.grid.dx) used += air.sample(x, y);
    n = scene(0.5 * p.air.chokeAt);
    stepN(p, 60);
    const half = await burnt(n);
    n = scene(1.2 * p.air.chokeAt);
    stepN(p, 60);
    const choked = await burnt(n);
    assert(fresh >= 10, `w świeżym powietrzu olej płonie: ${fresh}`);
    assert(used > 0.05 * fresh, `spalanie zużywa powietrze w komorze (burnGas): ${used.toFixed(3)} w węzłach przy ${fresh} spalonych`);
    assert(half < 0.8 * fresh && half > 0.2 * fresh, `w powietrzu zużytym do połowy chokeAt płonie wolniej: ${half} przy ${fresh}`);
    assert(choked <= 0.1 * fresh, `w zużytym powietrzu (ponad chokeAt) się dusi: ${choked} przy ${fresh}`);
  }),

  test("12.13 powietrze: gaz MPM leci z przeciągiem (air.gasDrag, tłumienie względem wiatru)", async (p) => {
    const damping = p.simulation.params.mpmGasDamping;
    const drift = async (drag: number, gasDamping: number) => {
      p.reset();
      airLoopSetup(p);
      p.air.setPort(1, { fixed: true, pressure: 40 });
      p.air.gasDrag = drag;
      p.simulation.params.mpmSmokeFade = 0;
      p.simulation.params.mpmGasDamping = gasDamping;
      p.markSimulationDirty();
      setAirScene(p, airLoop);
      stepN(p, 8);
      p.air.iterations = 24;
      const sp = 0.1;
      const parts: S.MpmParticle[] = [];
      for (let x = -3.2; x <= -2.8 + 1e-6; x += sp) {
        for (let y = -5.7; y <= -5.3 + 1e-6; y += sp) parts.push(mkMpmParticle([x, y], { material: "co", mass: 0.97 * sp * sp, radius: sp / 2 }));
      }
      p.spawnMpm(parts);
      stepN(p, 60);
      const rb = await p.readMpmParticlesBack();
      assertFinite(rb, "12.13");
      const live = rb.slice(0, parts.length).filter((q) => q.mass > 0);
      return live.reduce((sum, q) => sum + q.pos[0], 0) / live.length + 3;
    };
    const air = await (async () => {
      p.reset();
      airLoopSetup(p);
      p.air.setPort(1, { fixed: true, pressure: 40 });
      setAirScene(p, airLoop);
      stepN(p, 8);
      return p.air.read();
    })();
    const v = air.velocity(...air.node(-3, -5.5))[0];
    // Bez oporu i bez tłumienia nic gazu do wiatru nie ciągnie.
    const still = await drift(0, 1);
    const carried = await drift(2, damping);
    assert(v > 0.3, `chodnikiem wieje w prawo: ${v.toFixed(3)} wu/s`);
    assert(Math.abs(still) < 0.15, `bez oporu i tłumienia dym stoi: ${still.toFixed(3)} wu`);
    // Tłumienie gazu (mpmGasDamping) liczy się względem wiatru — dym dochodzi do prędkości powietrza w ułamku sekundy.
    assert(carried > 0.55 * v * 0.96, `z oporem leci z wiatrem: ${carried.toFixed(3)} wu w 0.96 s przy ${v.toFixed(3)} wu/s`);
  }),

  test("12.14 powietrze: rozwiany dym MPM (mpmSmokeFade) przechodzi do pola (air.smokeGas)", async (p) => {
    const fade = async (smokeGas: number) => {
      p.reset();
      setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
      p.simulation.params.mpmSmokeFade = 3;
      p.markSimulationDirty();
      p.air.enabled = true;
      p.air.iterations = 8;
      p.air.gasDrag = 0;
      p.air.smokeGas = [smokeGas, 0, 0, 0];
      setAirScene(p, (x, y) => (inBox(x, y, -3, 3, -1, 1) ? AIR_OPEN : 0));
      const sp = 0.1;
      const parts: S.MpmParticle[] = [];
      for (let x = -0.5; x <= 0.5 + 1e-6; x += sp) {
        for (let y = -0.3; y <= 0.3 + 1e-6; y += sp) parts.push(mkMpmParticle([x, y], { material: "co", mass: 0.97 * sp * sp, radius: sp / 2 }));
      }
      p.spawnMpm(parts);
      stepN(p, 60);
      const left = (await p.readMpmParticlesBack()).slice(0, parts.length).filter((q) => q.mass > 0).length;
      const air = await p.air.read({ flow: false });
      let sum = 0;
      for (let x = -3; x <= 3 + 1e-6; x += air.grid.dx) for (let y = -1; y <= 1 + 1e-6; y += air.grid.dx) sum += air.sample(x, y);
      return { n: parts.length, left, sum };
    };
    const off = await fade(0);
    const on = await fade(1);
    assert(on.left < 0.3 * on.n, `dym się rozwiewa: zostało ${on.left} z ${on.n}`);
    assert(off.sum === 0, `bez smokeGas pole czyste: ${off.sum}`);
    assert(on.sum > 0.5, `rozwiany dym w polu: ${on.sum.toFixed(3)}`);
  }),

  test("12.15 powietrze: niedotleniony ogień daje CO (burnStarved), w świeżym powietrzu spaliny (burnGas)", async (p) => {
    // Plama oleju jak w 12.12; w świeżym powietrzu spalanie daje kanał 0, przy zużyciu chokeAt kanał 2. Mało spalin
    // na masę, żeby świeża komora nie zużyła się od samego ognia.
    const scene = async (stale: number) => {
      p.reset();
      setParams(p, { damping: 1, worldBounds: [-10, -10, 10, 10], substeps: 4 });
      p.simulation.params.enableReactions = 1;
      p.simulation.params.mpmAmbientAir = 1;
      p.simulation.params.mpmOilBurnRate = 10;
      p.simulation.params.mpmSmotherDensity = 0;
      p.simulation.params.mpmSmokeFade = 0;
      p.markSimulationDirty();
      p.air.enabled = true;
      p.air.iterations = 8;
      p.air.burnGas = [0.1, 0, 0, 0];
      p.air.burnStarved = [0, 0, 1, 0];
      setAirScene(p, (x, y) => (inBox(x, y, -3, 3, -1, 2) ? AIR_OPEN : 0));
      const g = p.air.grid;
      const gas = new Float32Array(g.w * g.h * 4);
      for (let k = 0; k < g.w * g.h; k++) gas[k * 4] = stale;
      p.air.patchGas(g.x0, g.y0, g.w, g.h, gas);
      const sp = 0.1;
      const parts: S.MpmParticle[] = [];
      for (let x = -1; x <= 1 + 1e-6; x += sp) {
        for (let y = 0; y <= 0.5 + 1e-6; y += sp) parts.push(mkMpmParticle([x, y], { material: "oil", mass: 0.9 * sp * sp, radius: sp / 2, temp: 300 }));
      }
      p.spawnMpm(parts);
      stepN(p, 60);
      const burnt = (await p.readMpmParticlesBack()).slice(0, parts.length).filter((q) => q.material !== "oil").length;
      const air = await p.air.read({ flow: false });
      let co = 0;
      for (let x = -3; x <= 3 + 1e-6; x += air.grid.dx) for (let y = -1; y <= 2 + 1e-6; y += air.grid.dx) co += air.sample(x, y, 2);
      return { burnt, co: co / Math.max(burnt, 1) };
    };
    const fresh = await scene(0);
    const starved = await scene(0.6 * p.air.chokeAt);
    assert(fresh.burnt >= 10 && starved.burnt >= 3, `płonie w obu: ${fresh.burnt} i ${starved.burnt}`);
    assert(starved.co > 2 * fresh.co, `w zużytym powietrzu więcej CO na spalone paliwo: ${starved.co.toFixed(4)} przy ${fresh.co.toFixed(4)}`);
  }),

  test("12.16 powietrze: miech z dwóch portów (AirPort.pair) przenosi powietrze wlotu na wylot, pod ciśnieniem tła też", async (p) => {
    // Zamknięta komora: wlot (port 3) na lewym końcu, w metanie, wylot (port 2) na prawym, w zużytym powietrzu.
    const run = async (background: number) => {
      p.reset();
      setParams(p, { worldBounds: [-10, -10, 10, 10] });
      p.air.enabled = true;
      p.air.iterations = 40;
      const g = p.air.grid;
      const node = (x: number, y: number) => Math.round((y - g.origin[1]) / g.dx) * g.res + Math.round((x - g.origin[0]) / g.dx);
      // Port 4 (stałe ciśnienie tła) w kominku nad środkiem komory — cała komora stoi na tym ciśnieniu.
      setAirScene(p, (x, y) => {
        if (inBox(x, y, 0, 0, 0.5, 0.75)) return airPort(4);
        if (!inBox(x, y, -3, 3, -0.5, 0.5)) return 0;
        if (x >= 2.5 - 1e-6) return airPort(2);
        if (x <= -2.5 + 1e-6) return airPort(3);
        return AIR_OPEN;
      });
      p.air.setPort(4, { fixed: true, pressure: background });
      const ports = (x0: number, x1: number) => {
        let n = 0;
        for (let x = x0; x <= x1 + 1e-6; x += g.dx) for (let y = -0.5; y <= 0.5 + 1e-6; y += g.dx) n++;
        return n;
      };
      const q = 0.3;
      p.air.setPort(2, { source: q / ports(2.5, 3), maxPressure: 4, pair: node(-2.75, 0) });
      p.air.setPort(3, { source: -q / ports(-3, -2.5), maxPressure: 4, pair: node(2.75, 0) });
      const gas = new Float32Array(g.w * g.h * 4);
      for (let j = 0; j < g.h; j++) {
        for (let i = 0; i < g.w; i++) {
          const x = g.origin[0] + (g.x0 + i) * g.dx;
          const k = (j * g.w + i) * 4;
          if (x < 0) gas[k + 1] = 0.2;
          else gas[k] = 0.5;
        }
      }
      p.air.patchGas(g.x0, g.y0, g.w, g.h, gas);
      stepN(p, 600);
      return p.air.read();
    };
    for (const background of [0, 10]) {
      const air = await run(background);
      const back = air.flux(0, 0, -0.5, 0.5);
      assert(back < -0.15, `przy tle ${background}: powietrze wraca komorą od wylotu do wlotu: ${back.toFixed(3)}`);
      assert(air.sample(2.75, 0, 0) < 0.2, `przy tle ${background}: przy wylocie zużyte powietrze wymienione: ${air.sample(2.75, 0, 0).toFixed(3)}`);
      assert(air.sample(2.75, 0, 1) > 0.03, `przy tle ${background}: wylot wdmuchuje metan zassany wlotem: ${air.sample(2.75, 0, 1).toFixed(3)}`);
    }
  }),
];

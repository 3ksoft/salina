// Case'y testów fizyki — patrz docs/physics-tests.md. Kolejność od podstaw.
import { assert, assertApprox, assertFinite, assertPos, type UnitTest, test } from "./harness";
import * as S from "../util";
import {
  jointAngle,
  mkAnchor,
  mkAngle,
  mkArea,
  mkDistance,
  mkMpmParticle,
  mkParticle,
  readSensorsOnce,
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

  test("3.8 graph coloring rozwiązuje constrainty z wielu kolorów", async (p) => {
    setParams(p, { damping: 0, constraintIterations: 16 });
    spawnMesh(
      p,
      [mkParticle([0, 0]), mkParticle([0, 1]), mkParticle([0, 2])],
      [mkDistance(0, 1, 2, { compliance: 1e-8 }), mkDistance(1, 2, 2, { compliance: 1e-8 })],
    );
    assert(p.maxColor >= 1, `scena powinna wymusić co najmniej 2 kolory, maxColor=${p.maxColor}`);
    stepN(p, 40);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "3.8");
    assertApprox(distance2(rb[0].pos, rb[1].pos), 2, 0.08, "kolor 0 distance");
    assertApprox(distance2(rb[1].pos, rb[2].pos), 2, 0.08, "kolor 1 distance");
  }),

  test("3.9 graph coloring rozdziela anchor i distance współdzielące cząstkę", async (p) => {
    const anchor: S.AnchorConstraint = {
      kind: "anchor_constraint",
      maxForce: 0,
      idxA: 0,
      pos: [0, 0],
      color: 0,
      broken: false,
      compliance: 1e-6,
      lambda: 0,
    };
    spawnMesh(
      p,
      [mkParticle([0, 0]), mkParticle([2, 0])],
      [anchor, mkDistance(0, 1, 2)],
    );
    assert(p.maxColor >= 1, `anchor + distance powinny użyć 2 kolorów, maxColor=${p.maxColor}`);
    assert(
      p.constraints[0]?.color !== p.constraints[1]?.color,
      `współdzielone constrainty dostały ten sam kolor ${p.constraints[0]?.color}`,
    );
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

  // Krawędź jednostronna: statyczny odcinek A=(5,0) → B=(−5,0); bryła po lewej stronie A→B,
  // czyli pod spodem (y<0), zewnątrz nad nim. Cząstka spada z prędkością 0.7/substep — w jednym
  // kroku ląduje 0.1 POD krawędzią. Dwustronna krawędź wypchnęłaby ją od najbliższego punktu,
  // czyli w dół (głębiej w bryłę); jednostronna musi ją oddać na zewnątrz.
  test("5.5 jednostronna krawędź wypycha na zewnątrz cząstkę, która przeskoczyła ją w jednym substepie", async (p) => {
    setParams(p, { damping: 1, collisionIterations: 1, worldBounds: [-20, -20, 20, 20] });
    const edge = (oneSided: boolean) => {
      spawnMesh(
        p,
        [mkParticle([5, 0], { radius: 0.1, isStatic: true }), mkParticle([-5, 0], { radius: 0.1, isStatic: true })],
        [mkDistance(0, 1, 10, { isBoundary: true, oneSided })],
      );
    };
    edge(true);
    spawnMesh(p, [mkParticle([0, 0.6], { radius: 0.1, vel: [0, -0.7] })]);
    stepN(p, 12);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.5");
    assert(rb[2]!.pos[1] > 0, `cząstka powinna zostać nad krawędzią, y=${rb[2]!.pos[1].toFixed(3)}`);
    assert(rb[2]!.pos[1] < 0.5, `bez odbicia w kosmos, y=${rb[2]!.pos[1].toFixed(3)}`);

    // Kontrola: ta sama scena z dwustronną krawędzią tuneluje — test mierzy to, co naprawiamy.
    p.reset();
    setParams(p, { damping: 1, collisionIterations: 1, worldBounds: [-20, -20, 20, 20] });
    edge(false);
    spawnMesh(p, [mkParticle([0, 0.6], { radius: 0.1, vel: [0, -0.7] })]);
    stepN(p, 12);
    const rb2 = await p.readParticlesBack();
    assert(rb2[2]!.pos[1] < 0, `dwustronna krawędź miała przepuścić cząstkę, y=${rb2[2]!.pos[1].toFixed(3)}`);
  }),

  test("5.6 jednostronna krawędź nie ściąga cząstki leżącej głęboko w bryle", async (p) => {
    setParams(p, { damping: 1, collisionIterations: 1, worldBounds: [-20, -20, 20, 20] });
    spawnMesh(
      p,
      [mkParticle([5, 0], { radius: 0.1, isStatic: true }), mkParticle([-5, 0], { radius: 0.1, isStatic: true })],
      [mkDistance(0, 1, 10, { isBoundary: true, oneSided: true })],
    );
    // Np. przeciwna strona ściany: 1.0 pod krawędzią (> 2·minDist), bez ruchu.
    spawnMesh(p, [mkParticle([0, -1], { radius: 0.1 })]);
    stepN(p, 12);
    const rb = await p.readParticlesBack();
    assertPos(rb[2]!.pos, [0, -1], 1e-4, "cząstka głęboko w bryle zostaje na miejscu");
  }),

  test("5.8 jednostronna krawędź podpiera cząstkę z zewnątrz jak zwykła krawędź", async (p) => {
    setParams(p, { damping: 1, collisionIterations: 1, worldBounds: [-20, -20, 20, 20] });
    setGlobalForce(p, [0, -9.81]);
    spawnMesh(
      p,
      [mkParticle([5, 0], { radius: 0.1, isStatic: true }), mkParticle([-5, 0], { radius: 0.1, isStatic: true })],
      [mkDistance(0, 1, 10, { isBoundary: true, oneSided: true })],
    );
    spawnMesh(p, [mkParticle([0, 1], { radius: 0.1 })]);
    stepN(p, 120);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.8");
    assertApprox(rb[2]!.pos[1], 0.2, 0.05, "cząstka leży na krawędzi (y ≈ minDist)");
  }),

  // Segment liny (0,0) → (4,0) nad statycznym punktem (jak narożnik terenu) w (2,−0.5), r=0.2;
  // lina opada 0.7/substep, więc w jednym kroku ląduje 0.2 POD punktem (minDist 0.3). Sam test
  // odległości wypchnąłby ją od punktu, czyli dalej w dół — lina przeskoczyłaby narożnik.
  test("5.9 statyczny punkt nie przechodzi przez segment liny (test przejścia)", async (p) => {
    const scene = (isRope: boolean) => {
      setParams(p, { damping: 1, collisionIterations: 1, worldBounds: [-20, -20, 20, 20] });
      spawnMesh(p, [mkParticle([2, -0.5], { radius: 0.2, isStatic: true })]);
      spawnMesh(
        p,
        [mkParticle([0, 0], { radius: 0.1, vel: [0, -0.7] }), mkParticle([4, 0], { radius: 0.1, vel: [0, -0.7] })],
        [mkDistance(0, 1, 4, { isBoundary: true, isRope, maxRatio: 1 })],
      );
      stepN(p, 12);
    };
    scene(true);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.9");
    for (const i of [1, 2]) {
      assert(rb[i]!.pos[1] > -0.6, `lina powinna zostać nad punktem, y=${rb[i]!.pos[1].toFixed(3)}`);
      assert(rb[i]!.pos[1] < 0.5, `bez odbicia w kosmos, y=${rb[i]!.pos[1].toFixed(3)}`);
    }

    // Kontrola: ten sam segment bez isRope (sam test odległości) przeskakuje punkt.
    p.reset();
    scene(false);
    const rb2 = await p.readParticlesBack();
    assert(rb2[1]!.pos[1] < -0.5, `bez testu przejścia segment miał przeskoczyć punkt, y=${rb2[1]!.pos[1].toFixed(3)}`);
  }),

  test("5.10 lina mijająca statyczny punkt za końcem segmentu nie jest traktowana jak przejście", async (p) => {
    setParams(p, { damping: 1, collisionIterations: 1, worldBounds: [-20, -20, 20, 20] });
    // Punkt 1 wu za końcem B — lina opadając zmienia jego stronę prostej AB, ale go nie mija.
    spawnMesh(p, [mkParticle([5, -0.5], { radius: 0.1, isStatic: true })]);
    spawnMesh(
      p,
      [mkParticle([0, 0], { radius: 0.1, vel: [0, -0.7] }), mkParticle([4, 0], { radius: 0.1, vel: [0, -0.7] })],
      [mkDistance(0, 1, 4, { isBoundary: true, isRope: true, maxRatio: 1 })],
    );
    stepN(p, 4);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.10");
    for (const i of [1, 2]) assert(rb[i]!.pos[1] < -1.5, `lina powinna swobodnie opaść, y=${rb[i]!.pos[1].toFixed(3)}`);
    assertApprox(rb[2]!.pos[0], 4, 1e-3, "bez odchylenia w bok");
  }),

  // Segment liny ze statycznym końcem A (kotwica) obraca się w dół i przechodzi przez statyczny punkt
  // tuż przy A (u ≈ 0.23). Wypchnięcie obracałoby segment wokół A i lekki koniec B dostawałby korektę
  // ~ penetracja/u — kilkakrotnie większą niż jego ruch; w grze nić przy kotwicy wylatywała w kosmos.
  // Wypchnięcie (tylko do linii punktu, z ograniczoną dźwignią) nie może wyrzucić końca.
  test("5.12 przejście statycznego punktu tuż przy kotwicy liny nie wyrzuca jej końca", async (p) => {
    setParams(p, { damping: 1, collisionIterations: 3, worldBounds: [-20, -20, 20, 20] });
    spawnMesh(p, [mkParticle([0.3, -0.35], { radius: 0.2, isStatic: true })]);
    spawnMesh(
      p,
      [mkParticle([0, 0], { radius: 0.1, isStatic: true }), mkParticle([2, 0], { radius: 0.1, mass: 0.01, vel: [0, -0.6] })],
      [mkDistance(0, 1, 2, { isBoundary: true, isRope: true, maxRatio: 1 })],
    );
    for (let s = 0; s < 6; s++) {
      p.step(0.016, false);
      const rb = await p.readParticlesBack();
      assertFinite(rb, "5.12");
      const b = rb[2]!;
      const v = Math.hypot(b.pos[0] - b.prevPos[0], b.pos[1] - b.prevPos[1]);
      assert(v <= 0.65, `koniec liny nie może przyspieszyć ponad swój ruch, przesunięcie/substep=${v.toFixed(3)} (krok ${s})`);
      // Lina zatrzymuje się na punkcie (kąt −49°) — nie przechodzi pod niego.
      assert(Math.atan2(b.pos[1], b.pos[0]) > -1.0, `lina przeszła przez punkt, B=${b.pos.map((x) => x.toFixed(2))}`);
    }
  }),

  // Lina opada skosem na statyczny punkt: przejście wypycha ją wzdłuż normalnej, ale ruch wzdłuż
  // segmentu zostaje — lina ślizga się po narożniku. (Cofanie końców po drodze z substepu zabijało
  // też ten ruch i nić naciągnięta na narożnik zamierała w powietrzu.)
  test("5.13 lina przechodząca przez statyczny punkt zachowuje ruch wzdłuż segmentu", async (p) => {
    setParams(p, { damping: 1, collisionIterations: 1, worldBounds: [-20, -20, 20, 20] });
    spawnMesh(p, [mkParticle([2, 0], { radius: 0.2, isStatic: true })]);
    spawnMesh(
      p,
      [mkParticle([0, 0.35], { radius: 0.1, vel: [0.2, -0.5] }), mkParticle([4, 0.35], { radius: 0.1, vel: [0.2, -0.5] })],
      [mkDistance(0, 1, 4, { isBoundary: true, isRope: true, maxRatio: 1 })],
    );
    p.step(0.016, false);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.13");
    for (const i of [1, 2]) {
      const vx = rb[i]!.pos[0] - rb[i]!.prevPos[0];
      assertApprox(vx, 0.2, 0.02, `ruch wzdłuż segmentu zachowany (cząstka ${i})`);
      assert(rb[i]!.pos[1] > -0.1, `lina powinna zostać nad punktem, y=${rb[i]!.pos[1].toFixed(3)}`);
    }
  }),

  // Test przejścia liny działa tylko dla punktów STATYCZNYCH (narożniki terenu, kotwice). Dla
  // dynamicznych (inne liny, ciała) sumowane pełne korekty wielu kontaktów przestrzeliwały: dwie
  // lekkie nici zaczepione o siebie albo ciało pchane przez nić eksplodowały (tysiące wu/substep).
  // Dynamiczna cząstka przelatująca przez segment liny zachowuje się jak przed testem przejścia.
  test("5.11 dynamiczna cząstka nie dostaje testu przejścia przez linę (tylko statyczne punkty)", async (p) => {
    setParams(p, { damping: 1, collisionIterations: 1, worldBounds: [-20, -20, 20, 20] });
    spawnMesh(
      p,
      [mkParticle([0, 0], { radius: 0.1, isStatic: true }), mkParticle([4, 0], { radius: 0.1, isStatic: true })],
      [mkDistance(0, 1, 4, { isBoundary: true, isRope: true, maxRatio: 1 })],
    );
    spawnMesh(p, [mkParticle([2, 0.6], { radius: 0.1, vel: [0, -0.7] })]);
    stepN(p, 4);
    const rb = await p.readParticlesBack();
    assertFinite(rb, "5.11");
    assert(rb[2]!.pos[1] < -0.5, `cząstka dynamiczna miała przelecieć jak dawniej, y=${rb[2]!.pos[1].toFixed(3)}`);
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
    assert(telemetry !== null, "telemetry query nie zwróciło wyniku");
    assertApprox(telemetry.mpmParticles, 1, 0, "liczba MPM w telemetrii");
    assertApprox(telemetry.xpbdParticles, 1, 0, "liczba XPBD w telemetrii");
    assertApprox(telemetry.xpbdConstraints, 0, 0, "liczba constraintów w telemetrii");
    assertApprox(telemetry.averageTemperature, 30, 1e-3, "średnia temperatura telemetrii");
    assertApprox(telemetry.maxTemperature, 40, 1e-3, "maksymalna temperatura telemetrii");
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
];

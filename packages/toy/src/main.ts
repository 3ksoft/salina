// Salina Toy — mobilna zabawka fizyczna (chaos toy): tap/flick rzuca prefaby w studnię
// grawitacyjną, woda leje się spod palca, bomba robi ciśnieniowy wybuch pary.
// Bootstrap przez AppEngine z sandboxa (canvas + WebGPU + Physics + Renderer + systemy ECS);
// zero Vue/Excalidraw — cały UI to kilka przycisków DOM.
import { AppEngine } from "../../sandbox/src/core/AppEngine";
import { loadExcalidrawScene } from "../../sandbox/src/loader/excalidraw";
import {
  clampToWorld,
  initialScene,
  spawnPrefab,
  type SpawnShape,
  WORLD_HALF_H,
  WORLD_HALF_W,
} from "./prefabs";
import {
  clearBlasts,
  explode,
  type RagdollHandle,
  setNextObjectId,
  spawnBoxDirect,
  spawnMpmBlob,
  spawnRagdoll,
  spawnSolid,
  spawnWater,
  tickBlasts,
} from "./spawn";
import { type GrabHandle, startGrab } from "./grab";
import { type MpmType, type SolidType, serializeSolidType } from "../../engine/src/util";
import type { Entity } from "../../sandbox/src/types";
import {
  attachEngine,
  attachWindowHandlers,
  record,
  recordProgress,
  showErrorPanel,
} from "./errorReport";
import { SpawnerTool } from "./spawnerTool";
import { CornerMenu } from "./cornerMenu";
import { TUNING } from "./tuning";
import type { Renderable } from "../../renderer/src/core/Renderer";
import { Soundblaster } from "./audio/Soundblaster";
import { TiltSensor } from "./tilt";
import { Juice } from "./juice";

type Tool = "grab" | "spawn" | "water" | "heat" | "bomb" | "tornado" | "magnet";
type GravityMode = "down" | "tilt" | "zero";

const appEl = document.getElementById("app")!;
const hudEl = document.getElementById("hud")!;
const errorEl = document.getElementById("error")!;

let tool: Tool = "grab";
let engine: AppEngine;
const sound = new Soundblaster();
const tilt = new TiltSensor();
const juice = new Juice();
// SolidType jest sortowany alfabetycznie przez schema-pop (patrz createDefaultSimulation).
const SOLID_AUDIO_MATERIAL_BY_ID = [
  "glass",
  "rock", // ice → najbliższy twardy preset
  "rubber", // jello → najbliższy miękki preset
  "metal",
  "rubber", // plastic
  "rock",
  "rubber",
  "styrofoam",
  "wood",
] as const;

// Wybór w narzędziu Spawn (dock kształt → materiał). Płyny/sypkie/gazy tylko dla koła —
// pozostałe kształty to bryły XPBD / chain / outline. Listy CELOWO węższe niż engine
// (decyzja 2026-07-20: nie idziemy w ilość; engine zostaje jak jest).
const SOLID_MATS = ["wood", "rock", "glass", "metal", "rubber", "styrofoam"] as const;
// MPM: sypkie (phase solid) + płyny + gazy — silnik ma je wszystkie od dawna.
const MPM_MATS = ["water", "oil", "lava", "gravel", "junk", "splinter", "oxygen", "methane", "steam"] as const;
let spawnShape: SpawnShape = "circle";
let spawnMat: string = "rock";

const isMpmMat = (m: string) => (MPM_MATS as readonly string[]).includes(m);
// Żywe ragdolle (indeksy stawów/szpilek) — reset czyści; e2e czyta przez window.toy.
const ragdolls: RagdollHandle[] = [];

// FSM spawnera (TOOLS.md): ghost-podgląd + pinch-resize; spawn na primaryUp.
const spawner = new SpawnerTool(
  () => ({ shape: spawnShape, material: spawnMat, isMpm: isMpmMat(spawnMat) }),
  (req) => {
    const [px, py] = clampToWorld(
      req.pos[0],
      req.pos[1],
      Math.max(req.dims.w, req.dims.h) / 2 + 0.5,
    );
    if (isMpmMat(req.material)) {
      spawnMpmBlob(engine.physics, req.material as MpmType, px, py, req.dims.w / 2, req.vel);
    } else if (req.shape === "ragdoll") {
      const handle = spawnRagdoll(engine, req.material as SolidType, px, py, req.dims.h, req.vel, GRAVITY);
      if (handle) ragdolls.push(handle);
    } else if (req.shape === "square" || req.shape === "plank") {
      // Kostka/deska: bezpośredni builder siatki (bez loadera).
      spawnBoxDirect(engine, req.material as SolidType, px, py, req.dims.w, req.dims.h, req.vel, 0, BOX_FLAGS);
    } else {
      void spawnSolid(engine, spawnPrefab(req.shape, req.material, px, py, req.dims), req.vel);
    }
    const speed = Math.hypot(req.vel[0], req.vel[1]);
    if (isMpmMat(req.material))
      sound.emit({ kind: "splash", position: [px, py], amount: Math.min(1, 0.25 + speed / 35) });
    else
      sound.emit({
        kind: "impact",
        position: [px, py],
        material: req.material,
        energy: Math.min(1, 0.2 + speed / 35),
      });
  },
);

// Heat/Cool: jedno narzędzie, drugi tap na aktywnym przycisku odwraca tryb (TOOLS.md).
let heatHot = true;
// Water/Absorb: analogicznie — drugi tap odwraca kran ↔ odkurzacz.
let waterAbsorb = false;
// Magnet/Repel: analogicznie — wariant w menu odwraca przyciąganie.
let magnetRepel = false;

// Tornado (wir, MPM + bryły) i magnes (radial, tylko bryły) — strefa siły jadąca za palcem,
// jak odkurzacz. Siły w wielokrotności g (knob ?g= nie może ich rozstrajać).
function addForceZone(kind: "tornado" | "magnet", x: number, y: number): Entity {
  const vortex = kind === "tornado";
  const r = vortex ? TUNING.tornado.radius : TUNING.magnet.radius;
  const a = (vortex ? TUNING.tornado.strengthG : TUNING.magnet.strengthG) * GRAVITY;
  return engine.world.add({
    transform: { pos: { x, y } },
    force: {
      enabled: true,
      field: vortex ? "vortex" : "radial",
      shape: "circle",
      size: [r, r, 0, 0],
      rotation: 0,
      // radial: dodatnie ssie do środka, ujemne odpycha; vortex: znak = skrętność.
      force: { x: !vortex && magnetRepel ? -a : a, y: 0 },
      affectMpm: vortex,
      affectXpbd: true,
    },
  } as Entity);
}

// --- Grawitacja: down → tilt (akcelerometr) → zero-g. Mutujemy wektor istniejącej
// strefy gravity (encja world → ZoneSystem syncuje do simulation.forces co klatkę).
// Tilt: TiltSensor daje kierunek w g, pętla juice co klatkę mnoży go przez GRAVITY. ---
let gravityMode: GravityMode = "down";

function setGravity(x: number, y: number) {
  for (const e of engine.world.with("transform", "force")) {
    if (e.force!.field === "gravity") {
      e.force!.force.x = x;
      e.force!.force.y = y;
      return;
    }
  }
}

async function setGravityMode(mode: GravityMode): Promise<void> {
  if (mode !== "tilt") tilt.stop();
  // tilt — iOS wymaga requestPermission Z GESTU (jesteśmy w handlerze klika ✓); odmowa = down.
  if (mode === "tilt" && !(await tilt.start())) mode = "down";
  gravityMode = mode;
  // Tilt startuje od „w dół" (desktop bez czujnika zostaje przy zwykłym down).
  if (mode === "zero") setGravity(0, 0);
  else setGravity(0, -GRAVITY);
}

// Knoby jakości w URL — do A/B na słabych telefonach bez przebudowy:
//   ?sub=2      — substeps fizyki (default 4; główny mnożnik kosztu MPM grid)
//   ?iter=4     — constraintIterations XPBD (default 8)
//   ?res=0.6    — skala rozdzielczości renderu (canvas attr vs CSS; <1 = mniej fill-rate)
//   ?space=0.7  — spacing cząstek wody (default 0.5; mniej cząstek na chlust)
//   ?seed=0     — bez startowych kamieni/wody
const query = new URLSearchParams(location.search);
const qnum = (key: string): number | null => {
  const v = query.get(key);
  return v !== null && Number.isFinite(+v) && +v > 0 ? +v : null;
};
// ?g=9.81 — grawitacja (default TUNING.gravity).
const GRAVITY = qnum("g") ?? TUNING.gravity;
const RES_SCALE = Math.min(qnum("res") ?? 1, 2);
// Bisekcja klas więzów w bezpośrednim builderze kostki (?noarea=1 / ?noshear=1):
// wyłącza area/diagonale we WSZYSTKICH kostkach (spawner + scene=box).
// ?wg=32|16 USUNIĘTE: WGSL nie żyje już jako edytowalny string w runtime — jest
// zlinkowany w artefakcie (packages/engine/src/physics.artifact.generated.ts).
// Żeby wrócić do tej bisekcji, zmień @workgroup_size w .wgsl i przebuduj artefakt
// (`bun run artifact`); dzielnik dispatchu Sandblaster wylicza wtedy sam.

const BOX_FLAGS = {
  areaConstraints: query.get("noarea") !== "1",
  shearConstraints: query.get("noshear") !== "1",
};
const WATER_SPACING = qnum("space") ?? TUNING.mpm.fluidSpacing;

// Kamera: dopasuj ortho tak, żeby cała plansza (z małym marginesem) mieściła się
// w canvasie niezależnie od aspektu (renderer: half-height = 50 / zoom).
let cameraZoom = 1;
const cameraPos = new Float32Array(2);
function fitCamera() {
  const canvas = engine.canvas;
  if (canvas.width === 0 || canvas.height === 0) return;
  const aspect = canvas.width / canvas.height;
  const margin = 1.04;
  const zoomH = 50 / (WORLD_HALF_H * margin);
  const zoomW = (50 * aspect) / (WORLD_HALF_W * margin);
  cameraZoom = Math.min(zoomH, zoomW);
  applyCamera();
}

// Kamera = środek planszy + wstrząs. Input liczy się względem kamery BEZ wstrząsu
// (toWorld odejmuje offset), inaczej anchor pod palcem drgałby razem z ekranem.
function applyCamera() {
  cameraPos[0] = juice.offset[0];
  cameraPos[1] = juice.offset[1];
  engine.renderer.updateCamera(cameraPos, cameraZoom);
}

// Sztywność brył w skali toya (TUNING.materials). Materiały siedzą w simulation.xpbd_materials
// w kolejności enuma SolidType — indeks bierzemy z codeca, nie z ręcznej listy (desync
// kolejności materiałów już raz cicho pomieszał parametry). reset() ich nie rusza.
function applyMaterialTuning() {
  const mats = engine.physics.simulation.xpbd_materials;
  const view = new DataView(new ArrayBuffer(1));
  const k = TUNING.gravity / GRAVITY;
  for (const [name, cs] of Object.entries(TUNING.materials.complianceScale)) {
    serializeSolidType(name as SolidType, view, 0);
    const m = mats[view.getUint8(0)];
    if (m) m.complianceScale = cs * k;
  }
  engine.physics.markSimulationDirty();
}

async function loadWorld() {
  const nextId = await loadExcalidrawScene(initialScene(GRAVITY) as any, engine.world, engine.physics, {});
  setNextObjectId(nextId);
}

async function seedContent() {
  const variant = query.get("seed");
  // ?ragdoll=N — N manekinów rzędami u góry (materiał ?mat=, default drewno); łączy się
  // z resztą seeda.
  const ragdollCount = qnum("ragdoll");
  if (ragdollCount) {
    const mat = (query.get("mat") as SolidType) ?? "wood";
    for (let i = 0; i < ragdollCount; i++) {
      const handle = spawnRagdoll(engine, mat, -11 + (i % 3) * 11, 14 - Math.floor(i / 3) * 14, 12, [0, 0], GRAVITY);
      if (handle) ragdolls.push(handle);
    }
  }
  // Repro różnicy Android vs iPhone/desktop (constrainty strzelające same):
  // ?scene=box = jeden ŁAMLIWY kwadrat (próg ?bt=N %, default 10 jak sandbox), bez wody.
  // ?scene=stack: 23 kostki 2×2 w stosie (5 kolumn × 5 warstw) — deterministyczna scena
  // porównawcza strain desktop↔telefon (spawn na boot, potem tylko obserwacja).
  // Knoby: ?mat=, ?bt=, ?flush=1, ?wg=, ?iter=.
  if (query.get("scene") === "stack") {
    const mat = ((query.get("mat") as SolidType) ?? "wood");
    const bt = qnum("bt") ?? 0;
    let n = 0;
    outer: for (let layer = 0; layer < 5; layer++) {
      for (let colIdx = 0; colIdx < 5; colIdx++) {
        if (n >= 23) break outer;
        spawnBoxDirect(engine, mat, -12 + colIdx * 6, -28 + layer * 6.4, 5.6, 5.6, [0, 0], bt, BOX_FLAGS);
        n++;
      }
    }
    return;
  }
  if (query.get("scene") === "box") {
    const bt = qnum("bt") ?? 10;
    // Default tuż nad podłogą (y=-25): bez energii uderzenia KAŻDY broken to anomalia.
    // ?y=10 = wariant z realnym zrzutem. Przez BEZPOŚREDNI builder (bez loadera).
    const y = query.get("y") !== null ? Number(query.get("y")) : -25;
    // ?res=N — rozdzielczość siatki (cząstek na bok, default TUNING.mesh.boxRes).
    // Przy res>2 pęknięcia bywają częściowe → realny tor vertex-split (seam splitting).
    const res = qnum("res");
    spawnBoxDirect(engine, ((query.get("mat") as SolidType) ?? "wood"), 0, y, 6, 6, [0, 0], bt, {
      ...BOX_FLAGS,
      ...(res ? { res } : {}),
    });
    return;
  }
  // Bisekcja initial-spawnu (?seed=): full = komplet, solids = bez wody, water = sama woda.
  // DEFAULT = NIC (czysta plansza — na Adreno każdy kolejny spawn psuje się bardziej,
  // więc debugujemy od zera przyrostowo).
  if (variant === null || variant === "0") return;
  if (variant !== "water") {
    await spawnSolid(engine, spawnPrefab("circle", "rock", -6, 20));
    await spawnSolid(engine, spawnPrefab("square", "wood", 6, 24));
    await spawnSolid(engine, spawnPrefab("circle", "rubber", 0, 12));
  }
  if (variant !== "solids") {
    spawnWater(engine.physics, 0, -20, TUNING.water.seedRadius, [0, 0], WATER_SPACING);
  }
}

async function resetWorld() {
  engine.physics.reset();
  ragdolls.length = 0;
  clearBlasts();
  engine.world.clear();
  await loadWorld();
  await seedContent();
  // Reset odtwarza strefę gravity z defaultem — przywróć aktywny tryb (tilt: uprawnienie
  // już przyznane, requestPermission zwróci "granted" bez promptu).
  await setGravityMode(gravityMode);
}

// --- Input: multi-touch, każdy palec niezależny (TOOLS.md). Grab = anchor/mieszanie MPM,
// water = pour per palec, bomba = tap, solidy = tap/flick. Pointer events (mysz i dotyk). ---
type Finger = {
  downX: number;
  downY: number;
  downT: number;
  x: number;
  y: number;
  // Wygładzona prędkość palca w world units/s (dla grab-MPM i flicka).
  vx: number;
  vy: number;
  prevT: number;
  contactR: number | null;
  grab: GrabHandle | null;
  pourTimer: number | null;
  heater: Entity | null;
  absorber: Entity | null;
  vacuum: Entity | null;
  zone: Entity | null;
  released: boolean;
};

function setupInput() {
  const canvas = engine.canvas;
  const fingers = new Map<number, Finger>();
  // Role palców dla tooli primary+modifier: pierwszy palec prowadzi, drugi jest
  // modyfikatorem (spawner: pinch-resize; water/pour: wektor prędkości strumienia),
  // trzeci+ ignorowany.
  let spawnPrimaryId: number | null = null;
  let spawnSecondaryId: number | null = null;
  let waterPrimaryId: number | null = null;
  let waterSecondaryId: number | null = null;

  // Wektor celowania emitera wody: (drugi palec − pierwszy) × gain, clamp.
  const waterAimVel = (): [number, number] => {
    if (waterPrimaryId === null || waterSecondaryId === null) return [0, 0];
    const a = fingers.get(waterPrimaryId);
    const b = fingers.get(waterSecondaryId);
    if (!a || !b) return [0, 0];
    const [ax, ay] = toWorld(a.x, a.y);
    const [bx, by] = toWorld(b.x, b.y);
    let vx = (bx - ax) * TUNING.water.aimGain;
    let vy = (by - ay) * TUNING.water.aimGain;
    const speed = Math.hypot(vx, vy);
    if (speed > TUNING.water.aimMaxSpeed) {
      vx *= TUNING.water.aimMaxSpeed / speed;
      vy *= TUNING.water.aimMaxSpeed / speed;
    }
    return [vx, vy];
  };

  // offsetX/Y są w CSS px, a canvasToWorld liczy w pikselach atrybutu canvasa —
  // przy res<1 (skalowanie rozdzielczości) trzeba przeliczyć.
  const toWorld = (cx: number, cy: number): [number, number] => {
    const k = canvas.width / Math.max(1, canvas.clientWidth);
    const [wx, wy] = engine.renderer.canvasToWorld(cx * k, cy * k);
    return [wx - juice.offset[0], wy - juice.offset[1]];
  };

  // Promień dotyku: PointerEvent.width/height (CSS px, elipsa kontaktu) → world units.
  // Mysz/digitizer bez danych raportuje ≤1 px → null (mnożnik 1). EMA bo wartości skaczą.
  const worldPerCss = (): number => {
    const [ax] = toWorld(0, 0);
    const [bx] = toWorld(1, 0);
    return Math.abs(bx - ax);
  };
  const updateContact = (f: Finger, e: PointerEvent) => {
    const cssR = Math.max(e.width, e.height) / 2;
    if (cssR <= 0.5) return;
    const r = cssR * worldPerCss();
    f.contactR = f.contactR === null ? r : TUNING.touch.ema * r + (1 - TUNING.touch.ema) * f.contactR;
  };
  const touchScale = (f: Finger): number =>
    f.contactR === null
      ? 1
      : Math.min(TUNING.touch.scaleMax, Math.max(TUNING.touch.scaleMin, f.contactR / TUNING.touch.referenceRadius));

  canvas.addEventListener("pointerdown", (e) => {
    if (anyMenuOpen()) {
      collapseMenus();
      return; // tap w canvas zamyka menu — jedno tapnięcie nie robi dwóch rzeczy
    }
    canvas.setPointerCapture(e.pointerId);
    const f: Finger = {
      downX: e.offsetX,
      downY: e.offsetY,
      downT: performance.now(),
      x: e.offsetX,
      y: e.offsetY,
      vx: 0,
      vy: 0,
      prevT: performance.now(),
      contactR: null,
      grab: null,
      pourTimer: null,
      heater: null,
      absorber: null,
      vacuum: null,
      zone: null,
      released: false,
    };
    updateContact(f, e);
    fingers.set(e.pointerId, f);

    if (tool === "spawn") {
      if (spawnPrimaryId === null) {
        spawnPrimaryId = e.pointerId;
        spawner.primaryDown(toWorld(f.x, f.y));
      } else if (spawnSecondaryId === null) {
        spawnSecondaryId = e.pointerId;
        spawner.secondaryDown(toWorld(f.x, f.y));
      }
    } else if (tool === "grab") {
      const pos = toWorld(f.x, f.y);
      sound.setEmitter(`grab:${e.pointerId}`, {
        kind: "drag",
        position: pos,
        speed: 0,
        material: "rock",
      });
      // readback jest async — palec mógł już puścić zanim anchor powstał.
      void startGrab(engine, pos, touchScale(f), GRAVITY).then((handle) => {
        if (f.released) handle.release();
        else f.grab = handle;
      });
    } else if (tool === "tornado" || tool === "magnet") {
      const [wx, wy] = toWorld(f.x, f.y);
      f.zone = addForceZone(tool, wx, wy);
    } else if (tool === "heat") {
      // Strefa heater/cooler pod palcem (ZoneSystem → simulation.heaters, 16 slotów).
      const [wx, wy] = toWorld(f.x, f.y);
      f.heater = engine.world.add({
        transform: { pos: { x: wx, y: wy } },
        heater: {
          enabled: true,
          shape: "circle",
          size: [TUNING.heat.radius * touchScale(f), TUNING.heat.radius * touchScale(f), 0, 0],
          rotation: 0,
          targetTemp: heatHot ? TUNING.heat.hotTemp : TUNING.heat.coldTemp,
          power: TUNING.heat.power,
          affectMpm: true,
          affectXpbd: true,
        },
      } as Entity);
      sound.setEmitter(`heat:${e.pointerId}`, {
        kind: "steam",
        position: [wx, wy],
        intensity: 0.55,
      });
    } else if (tool === "water") {
      if (!waterAbsorb) {
        // Pour: pierwszy palec = dysza (strumień), drugi = wektor prędkości początkowej.
        if (waterPrimaryId === null) {
          waterPrimaryId = e.pointerId;
          const pour = () => {
            const [wx, wy] = toWorld(f.x, f.y);
            spawnWater(
              engine.physics,
              ...clampToWorld(wx, wy, 1.5),
              TUNING.water.pourRadius * touchScale(f),
              waterAimVel(),
              WATER_SPACING,
            );
          };
          pour();
          f.pourTimer = window.setInterval(pour, TUNING.water.pourIntervalMs);
          sound.setEmitter(`water:${e.pointerId}`, {
            kind: "pour",
            position: toWorld(f.x, f.y),
            intensity: 0.65,
            material: "water",
          });
        } else if (waterSecondaryId === null) {
          waterSecondaryId = e.pointerId;
        }
      } else {
        // Odkurzacz = duet: pole radialne ZASYSA z promienia (nowy field radial),
        // mały absorber w środku KASUJE to, co dotarło do palca.
        const [wx, wy] = toWorld(f.x, f.y);
        f.vacuum = engine.world.add({
          transform: { pos: { x: wx, y: wy } },
          force: {
            enabled: true,
            field: "radial",
            shape: "circle",
            size: [TUNING.water.vacuumRadius * touchScale(f), TUNING.water.vacuumRadius * touchScale(f), 0, 0],
            rotation: 0,
            force: { x: TUNING.water.vacuumStrength, y: 0 },
            affectMpm: true,
            affectXpbd: false,
          },
        } as Entity);
        f.absorber = engine.world.add({
          transform: { pos: { x: wx, y: wy } },
          absorber: {
            enabled: true,
            shape: "circle",
            size: [TUNING.water.absorbRadius * touchScale(f), TUNING.water.absorbRadius * touchScale(f), 0, 0],
            rotation: 0,
          },
        } as Entity);
      }
    }
  });

  canvas.addEventListener("pointermove", (e) => {
    const f = fingers.get(e.pointerId);
    if (!f) return;
    const now = performance.now();
    const dt = Math.max((now - f.prevT) / 1000, 1 / 240);
    const [wx0, wy0] = toWorld(f.x, f.y);
    const [wx1, wy1] = toWorld(e.offsetX, e.offsetY);
    // Wygładzanie EMA — surowe delty touch eventów są zaszumione.
    f.vx = 0.6 * ((wx1 - wx0) / dt) + 0.4 * f.vx;
    f.vy = 0.6 * ((wy1 - wy0) / dt) + 0.4 * f.vy;
    f.x = e.offsetX;
    f.y = e.offsetY;
    f.prevT = now;
    updateContact(f, e);
    if (e.pointerId === spawnPrimaryId) spawner.primaryMove([wx1, wy1], [f.vx, f.vy]);
    else if (e.pointerId === spawnSecondaryId) spawner.secondaryMove([wx1, wy1]);
  });

  const endFinger = (e: PointerEvent, cancelled: boolean) => {
    const f = fingers.get(e.pointerId);
    if (!f) return;
    fingers.delete(e.pointerId);
    f.released = true;
    if (f.pourTimer !== null) clearInterval(f.pourTimer);
    if (f.grab) f.grab.release();
    if (f.heater) engine.world.remove(f.heater);
    if (f.absorber) engine.world.remove(f.absorber);
    if (f.vacuum) engine.world.remove(f.vacuum);
    if (f.zone) engine.world.remove(f.zone);
    sound.setEmitter(`grab:${e.pointerId}`, null);
    sound.setEmitter(`heat:${e.pointerId}`, null);
    sound.setEmitter(`water:${e.pointerId}`, null);
    if (e.pointerId === waterPrimaryId) {
      waterPrimaryId = null;
      waterSecondaryId = null; // gest skończony — trzymany drugi palec traci rolę
    } else if (e.pointerId === waterSecondaryId) {
      waterSecondaryId = null; // strumień wraca do lania bez prędkości
    }

    if (e.pointerId === spawnPrimaryId) {
      spawnPrimaryId = null;
      spawnSecondaryId = null; // trzymany drugi palec traci rolę — gest skończony
      if (cancelled) spawner.cancel();
      else spawner.primaryUp();
      return;
    }
    if (e.pointerId === spawnSecondaryId) {
      spawnSecondaryId = null;
      spawner.secondaryUp();
      return;
    }
    if (cancelled || tool !== "bomb")
      return;

    const [wx, wy] = toWorld(e.offsetX, e.offsetY);
    if (tool === "bomb") {
      const pos = clampToWorld(wx, wy, 2);
      explode(engine, ...pos, GRAVITY);
      sound.emit({ kind: "explosion", position: pos, energy: 1 });
      juice.slowmo();
      juice.shake(TUNING.shake.bomb);
      if ("vibrate" in navigator) navigator.vibrate?.(TUNING.bomb.vibrateMs);
      return;
    }
  };

  canvas.addEventListener("pointerup", (e) => endFinger(e, false));
  canvas.addEventListener("pointercancel", (e) => endFinger(e, true));

  // Zgubione touchend: palec zjeżdża poza ekran / utrata fokusa / gest systemowy —
  // przeglądarka potrafi NIE wysłać pointerup. Twardy cancel wszystkiego, inaczej
  // ghost/anchor/heater wiszą na zawsze.
  const cancelAll = () => {
    for (const [id, f] of [...fingers]) {
      fingers.delete(id);
      f.released = true;
      if (f.pourTimer !== null) clearInterval(f.pourTimer);
      if (f.grab) f.grab.release();
      if (f.heater) engine.world.remove(f.heater);
      if (f.absorber) engine.world.remove(f.absorber);
    if (f.vacuum) engine.world.remove(f.vacuum);
    if (f.zone) engine.world.remove(f.zone);
      sound.setEmitter(`grab:${id}`, null);
      sound.setEmitter(`heat:${id}`, null);
      sound.setEmitter(`water:${id}`, null);
    }
    spawnPrimaryId = null;
    spawnSecondaryId = null;
    waterPrimaryId = null;
    waterSecondaryId = null;
    spawner.cancel();
  };
  window.addEventListener("blur", cancelAll);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) cancelAll();
  });
  // Po normalnym pointerup palec jest już zdjęty z mapy — endFinger wtedy no-op.
  canvas.addEventListener("lostpointercapture", (e) => endFinger(e as PointerEvent, true));

  // Pętla per klatkę: anchor/strefa siły/heater podąża za palcem, a prędkość wygasa
  // gdy palec stoi (bez tego strefa MPM pchałaby wodę w nieskończoność). Tu też
  // odświeżamy gizma spawnera (ghost/resize) — [] czyści warstwę.
  let gizmosShown = false;
  const tickFingers = () => {
    for (const [id, f] of fingers) {
      f.vx *= TUNING.fingerVelDecay;
      f.vy *= TUNING.fingerVelDecay;
      const [wx, wy] = toWorld(f.x, f.y);
      f.grab?.update([wx, wy], [f.vx, f.vy]);
      if (tool === "grab") {
        // Złapane XPBD = cisza (anchor prowadzi bryłę; docelowo feedbackiem będą realne
        // impacty z GPU). Drag-emitter zostaje tylko dla mieszania MPM / pustego palca.
        if (f.grab?.mode === "xpbd") {
          sound.setEmitter(`grab:${id}`, null);
        } else {
          sound.setEmitter(`grab:${id}`, {
            kind: "drag",
            position: [wx, wy],
            speed: Math.min(1, Math.hypot(f.vx, f.vy) / 22),
            material: "rock",
          });
        }
      }
      if (f.heater?.transform) {
        f.heater.transform.pos.x = wx;
        f.heater.transform.pos.y = wy;
        const hr = TUNING.heat.radius * touchScale(f);
        f.heater.heater!.size[0] = hr;
        f.heater.heater!.size[1] = hr;
        sound.setEmitter(`heat:${id}`, {
          kind: "steam",
          position: [wx, wy],
          intensity: 0.55,
        });
      }
      if (f.absorber?.transform) {
        f.absorber.transform.pos.x = wx;
        f.absorber.transform.pos.y = wy;
        const ar = TUNING.water.absorbRadius * touchScale(f);
        f.absorber.absorber!.size[0] = ar;
        f.absorber.absorber!.size[1] = ar;
      }
      if (f.zone?.transform) {
        f.zone.transform.pos.x = wx;
        f.zone.transform.pos.y = wy;
      }
      if (f.vacuum?.transform) {
        f.vacuum.transform.pos.x = wx;
        f.vacuum.transform.pos.y = wy;
        const vr = TUNING.water.vacuumRadius * touchScale(f);
        f.vacuum.force!.size[0] = vr;
        f.vacuum.force!.size[1] = vr;
      }
      if (f.pourTimer !== null) {
        sound.setEmitter(`water:${id}`, {
          kind: "pour",
          position: [wx, wy],
          intensity: 0.65,
          material: "water",
        });
      }
    }

    // Kompozycja gizm: ghost spawnera + strzałka celowania strumienia wody.
    const gizmos: Renderable[] = tool === "spawn" ? [...spawner.renderables()] : [];
    if (tool !== "spawn" && spawner.state !== "idle") spawner.cancel();
    if (tool === "water" && waterPrimaryId !== null && waterSecondaryId !== null) {
      const a = fingers.get(waterPrimaryId);
      const b = fingers.get(waterSecondaryId);
      if (a && b) {
        const from = toWorld(a.x, a.y);
        const to = toWorld(b.x, b.y);
        const dx = to[0] - from[0];
        const dy = to[1] - from[1];
        const len = Math.hypot(dx, dy);
        if (len > 0.3) {
          const ux = dx / len;
          const uy = dy / len;
          // Grot: dwa krótkie odcinki pod ±150° od kierunku.
          const head = 1.2;
          const hx1 = to[0] - (ux * 0.866 - uy * 0.5) * head;
          const hy1 = to[1] - (uy * 0.866 + ux * 0.5) * head;
          const hx2 = to[0] - (ux * 0.866 + uy * 0.5) * head;
          const hy2 = to[1] - (uy * 0.866 - ux * 0.5) * head;
          gizmos.push(
            { id: 101, kind: "line", points: [from, to], width: 0.14, color: [0.21, 0.76, 0.87, 0.9], layer: "gizmo" },
            { id: 102, kind: "line", points: [[hx1, hy1], to, [hx2, hy2]], width: 0.14, color: [0.21, 0.76, 0.87, 0.9], layer: "gizmo" },
          );
        }
      }
    }
    if (gizmos.length > 0) {
      engine.renderer.setRenderables(gizmos);
      gizmosShown = true;
    } else if (gizmosShown) {
      engine.renderer.setRenderables([]);
      gizmosShown = false;
    }
    requestAnimationFrame(tickFingers);
  };
  tickFingers();
}

// === GUI: 4 rogi (koncept packages/toy/concepts/) ===
// lewy dół = narzędzia (warianty pionowo), prawy dół = system (pauza pinned, grawitacja
// z trybami, dźwięk, reset o tap głębiej), lewy góra = materiały (4 rzędy-kategorie),
// prawy góra = kształty (wyszarzane przy materiale MPM — blob nie ma kształtu).
const menus: CornerMenu[] = [];
const refreshMenus = () => menus.forEach((mn) => mn.refresh());
export const anyMenuOpen = () => menus.some((mn) => mn.open);
const collapseMenus = () => menus.forEach((mn) => mn.collapse());

// Tylko JEDNO menu naraz — a gdy któreś jest otwarte, pozostałe narożniki znikają
// całkiem (czysty kadr na czas wyboru).
function coordinateMenus() {
  const els = menus.map((mn) => (mn as unknown as { opts: { el: HTMLElement } }).opts.el);
  const sync = () => {
    const openIdx = menus.findIndex((mn) => mn.open);
    els.forEach((el, i) => el.classList.toggle("cm-hidden", openIdx !== -1 && i !== openIdx));
  };
  menus.forEach((mn, i) => {
    const opts = (mn as unknown as { opts: { onExpandChange?: (o: boolean) => void } }).opts;
    opts.onExpandChange = (open) => {
      if (open) menus.forEach((other, j) => { if (j !== i) other.collapse(); });
      sync();
    };
  });
}

// Materiały jako graficzny select z grupami (jak <optgroup>): same kulki nie mówiły,
// co jest czym, więc każda pozycja ma nazwę.
const MAT_GROUPS: readonly { title: string; mats: readonly string[] }[] = [
  { title: "Solids", mats: SOLID_MATS },
  { title: "Granular", mats: ["gravel", "junk", "splinter"] },
  { title: "Fluids", mats: ["water", "oil", "lava"] },
  { title: "Gases", mats: ["oxygen", "methane", "steam"] },
];
const MAT_LABELS: Record<string, string> = {
  wood: "Wood",
  rock: "Rock",
  glass: "Glass",
  metal: "Metal",
  rubber: "Rubber",
  styrofoam: "Styrofoam",
  gravel: "Gravel",
  junk: "Junk",
  splinter: "Splinters",
  water: "Water",
  oil: "Oil",
  lava: "Lava",
  oxygen: "Oxygen",
  methane: "Methane",
  steam: "Steam",
};

let paused = false;
let muted = false;

function toolIcon(t: Tool): string {
  if (t === "water") return waterAbsorb ? "absorb" : "pour";
  if (t === "heat") return heatHot ? "heat" : "cool";
  if (t === "tornado") return "tornado.svg";
  if (t === "magnet") return magnetRepel ? "repel.svg" : "magnet.svg";
  return t; // grab / spawn / bomb = 1:1 z nazwą pliku
}

function setupCorners() {
  const collapseOnSelect = () => TUNING.gui.collapseOnSelect;

  // --- Lewy dół: narzędzia ---
  const pick = (t: Tool) => {
    tool = t;
    refreshMenus();
  };
  const toolsMenu = new CornerMenu({
    el: document.getElementById("cm-tools")!,
    side: "left",
    vertical: "bottom",
    orientation: "vertical",
    collapseOnSelect,
    activeIcon: () => ({ icon: toolIcon(tool) }),
    rows: () => [[
      { id: "grab", icon: () => "grab", label: "Grab", onPick: () => pick("grab") },
      { id: "spawn", icon: () => "spawn", label: "Spawn", onPick: () => pick("spawn") },
      {
        id: "water",
        icon: () => "pour",
        label: "Water",
        variants: [{ id: "absorb", icon: "absorb" }],
        onPick: (v) => {
          waterAbsorb = v === "absorb";
          pick("water");
        },
      },
      {
        id: "heat",
        icon: () => "heat",
        label: "Heat",
        variants: [{ id: "cool", icon: "cool" }],
        onPick: (v) => {
          heatHot = v !== "cool";
          pick("heat");
        },
      },
      { id: "tornado", icon: () => "tornado.svg", label: "Tornado", onPick: () => pick("tornado") },
      {
        id: "magnet",
        icon: () => "magnet.svg",
        label: "Magnet",
        variants: [{ id: "repel", icon: "repel.svg" }],
        onPick: (v) => {
          magnetRepel = v === "repel";
          pick("magnet");
        },
      },
      { id: "bomb", icon: () => "bomb", label: "Bomb", onPick: () => pick("bomb") },
    ]],
  });
  menus.push(toolsMenu);

  // --- Prawy dół: system (pauza zawsze pod kciukiem, reszta za pillem) ---
  const systemMenu = new CornerMenu({
    el: document.getElementById("cm-system")!,
    side: "right",
    vertical: "bottom",
    orientation: "vertical",
    collapseOnSelect,
    activeIcon: () => ({ icon: "more" }),
    rows: () => [[
      {
        id: "pause",
        icon: () => (paused ? "play" : "pause"),
        label: "Pause",
        toggle: true,
        onPick: () => {
          paused = !paused;
          engine.isPaused = paused;
        },
      },
      {
        id: "gravity",
        icon: () => "gravity-down",
        label: "Gravity",
        variants: [
          { id: "tilt", icon: "gravity-tilt" },
          { id: "zero", icon: "gravity-zero" },
        ],
        onPick: (v) => {
          void setGravityMode((v as GravityMode | undefined) ?? "down").then(refreshMenus);
        },
      },
      {
        id: "sound",
        icon: () => (muted ? "sound-off" : "sound-on"),
        label: "Sound",
        toggle: true,
        onPick: () => {
          muted = !muted;
          sound.setMuted(muted);
        },
      },
      { id: "reset", icon: () => "reset", label: "Reset", onPick: () => void resetWorld() },
    ]],
  });
  menus.push(systemMenu);

  // --- Lewa góra: materiały (rzędy-kategorie) ---
  const materialsMenu = new CornerMenu({
    el: document.getElementById("cm-materials")!,
    side: "left",
    vertical: "top",
    collapseOnSelect,
    activeIcon: () => ({ icon: `mat-${spawnMat}`, swatch: true }),
    activeLabel: () => MAT_LABELS[spawnMat] ?? spawnMat,
    groups: () =>
      MAT_GROUPS.map((g) => ({
        title: g.title,
        entries: g.mats.map((mt) => ({
          id: mt,
          icon: () => `mat-${mt}`,
          swatch: true,
          label: MAT_LABELS[mt] ?? mt,
          active: () => spawnMat === mt,
          onPick: () => {
            spawnMat = mt;
            if (isMpmMat(mt)) spawnShape = "circle"; // blob MPM nie ma kształtu
            tool = "spawn"; // wybór materiału = intencja spawnowania
            refreshMenus();
          },
        })),
      })),
  });
  menus.push(materialsMenu);

  // --- Prawa góra: kształty (tylko dense solid) ---
  // Kształty = ręczne SVG (prosta geometria; dyfuzja to overkill i brak spójności).
  const shapeEntries: { id: SpawnShape; icon: string }[] = [
    { id: "circle", icon: "shape-circle.svg" },
    { id: "square", icon: "shape-square.svg" },
    { id: "plank", icon: "shape-plank.svg" },
    { id: "ragdoll", icon: "shape-ragdoll.svg" },
  ];
  const shapesMenu = new CornerMenu({
    el: document.getElementById("cm-shapes")!,
    side: "right",
    vertical: "top",
    collapseOnSelect,
    activeIcon: () => ({ icon: shapeEntries.find((e) => e.id === spawnShape)!.icon }),
    rows: () => [
      shapeEntries.map((s) => ({
        id: s.id,
        icon: () => s.icon,
        label: s.id,
        disabled: () => s.id !== "circle" && isMpmMat(spawnMat),
        onPick: () => {
          spawnShape = s.id;
          tool = "spawn";
          refreshMenus();
        },
      })),
    ],
  });
  menus.push(shapesMenu);
  coordinateMenus();
}


async function boot() {
  const loaderEl = document.getElementById("loader")!;
  const loaderFill = document.getElementById("loader-fill")!;
  const loaderLabel = document.getElementById("loader-label")!;
  attachWindowHandlers();
  document.addEventListener("pointerdown", () => void sound.unlock(), { capture: true });
  window.addEventListener("pagehide", () => sound.dispose(), { once: true });
  sound.setListener({ position: [0, 0], halfWidth: WORLD_HALF_W });

  engine = new AppEngine(appEl);
  engine.enableAudioSignals = true;
  // Kompilacja jest sekwencyjna (patrz Physics.initPipelines) — pokazujemy per-shader
  // postęp; przy błędzie na mobile od razu wiadomo, który endpoint poległ.
  engine.onInitProgress = (done, total, endpoint) => {
    recordProgress(done, total, endpoint);
    loaderFill.style.width = `${Math.round((done / total) * 100)}%`;
    loaderLabel.textContent = done < total ? `${done + 1}/${total} ${endpoint}` : "ready";
  };
  try {
    await engine.init();
  } catch (err) {
    loaderEl.style.display = "none";
    const detail = err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err);
    record("boot-fail", detail.split("\n")[0] ?? "");
    showErrorPanel(errorEl, "Nie udało się uruchomić silnika", detail);
    return;
  }
  loaderEl.style.display = "none";
  // Wygląd gry: kontur brył zamiast kropek cząstek na meshach (sandbox zostaje debugowy).
  engine.renderer.setDebugFlags({ showOutline: true, hideMeshParticles: true });
  attachEngine(engine, (title, detail) => showErrorPanel(errorEl, title, detail));
  if (query.get("nofracture") === "1") {
    engine.physics.disableFractureMachinery = true;
    record("nofracture", "maszyneria topologii/fracture wyłączona");
  }
  const flushMode = qnum("flush");
  if (flushMode) {
    engine.physics.debugFlushBetweenColorDispatches = flushMode;
    record("flush-override", `flush tryb ${flushMode} między dispatchami kolorów`);
  }

  new ResizeObserver(() => {
    engine.resize(appEl.clientWidth * RES_SCALE, appEl.clientHeight * RES_SCALE);
    fitCamera();
  }).observe(appEl);
  fitCamera();

  // Knoby z URL — patrz komentarz przy `query`.
  const params = engine.physics.simulation.params;
  const sub = qnum("sub");
  const iter = qnum("iter");
  if (sub) params.substeps = Math.round(sub);
  if (iter) params.constraintIterations = Math.round(iter);
  if (sub || iter) engine.physics.markSimulationDirty();

  applyMaterialTuning();
  await loadWorld();
  await seedContent();
  engine.physics.audioEnergyReference = TUNING.audio.impactEnergyReference * (GRAVITY / 9.81);
  engine.physics.audioMinEnergy = TUNING.audio.impactMinEnergy;
  engine.physics.onAudioImpacts = (impacts) => {
    const { impactThreshold, impactGain } = TUNING.shake;
    for (const impact of impacts) {
      if (impact.energy > impactThreshold)
        juice.shake(((impact.energy - impactThreshold) / (1 - impactThreshold)) * impactGain);
      sound.emit({
        kind: "impact",
        position: impact.pos,
        material: SOLID_AUDIO_MATERIAL_BY_ID[impact.material] ?? "rock",
        energy: impact.energy,
      });
    }
  };
  engine.isPaused = false;

  // Pętla juice: slow-mo → AppEngine.timeScale, wstrząs → kamera, tilt → wektor grawitacji.
  let juiceLast = performance.now();
  const juiceTick = () => {
    const now = performance.now();
    juice.update(Math.min(0.1, (now - juiceLast) / 1000));
    juiceLast = now;
    engine.timeScale = juice.timeScale;
    applyCamera();
    tickBlasts(engine);
    if (gravityMode === "tilt" && tilt.source !== "none")
      setGravity(tilt.gravity[0] * GRAVITY, tilt.gravity[1] * GRAVITY);
    requestAnimationFrame(juiceTick);
  };
  juiceTick();
  // Uchwyt dla skryptów e2e (juice-check).
  (window as any).toy = { juice, tilt, ragdolls, gravity: GRAVITY, gravityMode: () => gravityMode };

  // Diag zrywania (?scene=box albo ?breakdiag=1): broken/damaged/maxDamage co pół sekundy.
  // Zmiany broken idą do ring-buffera raportu (Copy details złapie historię na telefonie).
  let breakStats = "";
  let allocStats = "";
  let colorStats = "";
  if (query.get("breakdiag") !== "0") {
    let lastBroken = -1;
    window.setInterval(() => {
      void engine.physics.readXpbdAllocatorBack().then((a) => {
        const alloc = a as unknown as { particleCount: number; constraintCount: number; faceCount: number };
        const p = engine.physics;
        const pOk = alloc.particleCount === p.particleCount;
        const cOk = alloc.constraintCount === p.constraintCount;
        allocStats = `gpu alloc: p ${alloc.particleCount}${pOk ? "" : "≠" + p.particleCount} c ${alloc.constraintCount}${cOk ? "" : "≠" + p.constraintCount} f ${alloc.faceCount}`;
        if (!pOk || !cOk) record("alloc-mismatch", allocStats);
      });
      void Promise.all([
        engine.physics.readConstraintsBack(),
        engine.physics.readParticlesBack(),
      ]).then(([cs2, parts]) => {
        // Strain per kolor: max |dist−rest|/rest po distance constraints.
        const strainByColor = new Map<number, number>();
        for (const c of cs2) {
          if (!c || c.kind !== "distance_constraint" || (c as { broken?: boolean }).broken) continue;
          const dc = c as { idxA: number; idxB: number; restValue: number; color: number };
          const a = parts[dc.idxA];
          const b = parts[dc.idxB];
          if (!a || !b || dc.restValue <= 1e-6) continue;
          const dist = Math.hypot(a.pos[0] - b.pos[0], a.pos[1] - b.pos[1]);
          const strain = Math.abs(dist - dc.restValue) / dc.restValue;
          strainByColor.set(dc.color, Math.max(strainByColor.get(dc.color) ?? 0, strain));
        }
        const worst = [...strainByColor.entries()]
          .sort((x, y) => y[1] - x[1])
          .slice(0, 4)
          .map(([col, st]) => `c${col}:${st.toFixed(2)}`)
          .join(" ");
        colorStats = `col ${engine.physics.maxColor + 1} · strain ${worst || "-"}`;
      });
      void engine.physics.readConstraintsBack().then((cs) => {
        let broken = 0;
        let damaged = 0;
        let maxDamage = 0;
        let total = 0;
        for (const c of cs) {
          if (!c || c.kind === "none") continue;
          total++;
          const cc = c as { broken?: boolean; damage?: number };
          if (cc.broken) broken++;
          const dmg = typeof cc.damage === "number" ? cc.damage : 0;
          if (dmg > 0.01) damaged++;
          if (dmg > maxDamage) maxDamage = dmg;
        }
        breakStats = `break: ${broken}/${total} dmg>1% ${damaged} max ${maxDamage.toFixed(2)}`;
        if (broken !== lastBroken) {
          record("break-diag", `broken ${lastBroken} -> ${broken} (frame ${engine.physics.frameCount}, maxDmg ${maxDamage.toFixed(3)})`);
          lastBroken = broken;
        }
      });
    }, 500);
  }

  engine.onFpsUpdate = (fps) => {
    const p = engine.physics;
    hudEl.textContent =
      `${fps} fps\nxpbd ${p.particleCount} · mpm ${p.mpmParticleCount} · con ${p.constraintCount}` +
      `\nsub ${params.substeps} · iter ${params.constraintIterations} · res ${RES_SCALE} · g ${GRAVITY}` +
      (gravityMode === "tilt" ? `\n${tilt.describe()}` : "") +
      (breakStats ? `\n${breakStats}` : "") +
      (allocStats ? `\n${allocStats}` : "") +
      (colorStats ? `\n${colorStats}` : "");
  };

  setupCorners();
  setupInput();
}

void boot();

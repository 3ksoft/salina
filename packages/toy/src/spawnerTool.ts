// Maszyna stanowa spawnera (TOOLS.md §Maszyny stanowe):
//   idle → primaryDown → spawning → primaryUp → SPAWN → idle
//   spawning → secondaryDown → resize → secondaryUp → spawning
//   resize → primaryUp → idle (ANULUJE spawn — pinch nie kończy się przypadkowym wystrzałem)
// Ghost-podgląd przez renderer.setRenderables (layer worldPreview); wymiary losowane raz
// na gest (rollDims), skala pinch persystentna per kształt.
import type { Renderable } from "../../renderer/src/core/Renderer";
import { type PrefabDims, rollDims, type SpawnShape } from "./prefabs";
import { ragdollOutlines } from "./ragdoll";
import { TUNING } from "./tuning";

export type SpawnerState = "idle" | "spawning" | "resize";

const { scaleMin: SCALE_MIN, scaleMax: SCALE_MAX, maxSpeed: MAX_SPAWN_SPEED } = TUNING.spawn;

const GHOST_FILL: [number, number, number, number] = [1, 1, 1, 0.14];
const GHOST_LINE: [number, number, number, number] = [1, 1, 1, 0.65];
const ACCENT: [number, number, number, number] = [0.21, 0.76, 0.87, 0.9];

// Skala pinch trzymana per kształt, przeżywa gesty i zmiany narzędzia.
const shapeScales = new Map<SpawnShape, number>();

export interface SpawnRequest {
  shape: SpawnShape;
  material: string;
  pos: [number, number];
  vel: [number, number];
  /** Wymiary już przeskalowane (dims × scale). */
  dims: PrefabDims;
}

export class SpawnerTool {
  state: SpawnerState = "idle";
  private pos: [number, number] = [0, 0];
  private vel: [number, number] = [0, 0];
  private secondaryPos: [number, number] = [0, 0];
  private dims: PrefabDims = { w: 6, h: 6 };
  private shape: SpawnShape = "circle";
  private material = "rock";
  private baseDist = 1;
  private baseScale = 1;

  constructor(
    private getSelection: () => { shape: SpawnShape; material: string; isMpm: boolean },
    private doSpawn: (req: SpawnRequest) => void,
  ) {}

  private get scale(): number {
    return shapeScales.get(this.shape) ?? 1;
  }
  private set scale(v: number) {
    shapeScales.set(this.shape, Math.min(SCALE_MAX, Math.max(SCALE_MIN, v)));
  }

  primaryDown(pos: [number, number]) {
    const sel = this.getSelection();
    this.shape = sel.shape;
    this.material = sel.material;
    this.dims = rollDims(sel.shape, sel.isMpm);
    this.pos = pos;
    this.vel = [0, 0];
    this.state = "spawning";
  }

  primaryMove(pos: [number, number], vel: [number, number]) {
    if (this.state === "idle") return;
    this.pos = pos;
    this.vel = vel;
  }

  primaryUp() {
    if (this.state === "spawning") {
      let [vx, vy] = this.vel;
      const speed = Math.hypot(vx, vy);
      if (speed > MAX_SPAWN_SPEED) {
        vx *= MAX_SPAWN_SPEED / speed;
        vy *= MAX_SPAWN_SPEED / speed;
      }
      this.doSpawn({
        shape: this.shape,
        material: this.material,
        pos: [...this.pos],
        vel: [vx, vy],
        dims: { w: this.dims.w * this.scale, h: this.dims.h * this.scale },
      });
    }
    // resize + primaryUp = anulowanie (świadome: patrz TOOLS.md).
    this.state = "idle";
  }

  secondaryDown(pos: [number, number]) {
    if (this.state !== "spawning") return;
    this.secondaryPos = pos;
    this.baseDist = Math.max(0.5, Math.hypot(pos[0] - this.pos[0], pos[1] - this.pos[1]));
    this.baseScale = this.scale;
    this.state = "resize";
  }

  secondaryMove(pos: [number, number]) {
    if (this.state !== "resize") return;
    this.secondaryPos = pos;
    const dist = Math.max(0.5, Math.hypot(pos[0] - this.pos[0], pos[1] - this.pos[1]));
    this.scale = this.baseScale * (dist / this.baseDist);
  }

  secondaryUp() {
    if (this.state === "resize") this.state = "spawning";
  }

  cancel() {
    this.state = "idle";
  }

  /** Gizma bieżącego stanu — wołane per frame, [] w idle. */
  renderables(): Renderable[] {
    if (this.state === "idle") return [];
    const [x, y] = this.pos;
    const w = (this.dims.w * this.scale) / 2;
    const h = (this.dims.h * this.scale) / 2;
    const line = this.state === "resize" ? ACCENT : GHOST_LINE;
    const out: Renderable[] = [];
    let id = 1;

    const circlePts = (rx: number, ry: number, n = 28): [number, number][] =>
      Array.from({ length: n }, (_, i) => {
        const a = (i / n) * Math.PI * 2;
        return [x + Math.cos(a) * rx, y + Math.sin(a) * ry] as [number, number];
      });

    switch (this.shape) {
      case "circle": {
        out.push({ id: id++, kind: "sdf", shape: "circle", position: [x, y], size: [Math.min(w, h), Math.min(w, h)], color: GHOST_FILL });
        out.push({ id: id++, kind: "line", points: circlePts(w, h), closed: true, width: 0.18, color: line });
        break;
      }
      case "square":
      case "plank": {
        out.push({ id: id++, kind: "sdf", shape: "box", position: [x, y], size: [w, h], color: GHOST_FILL });
        out.push({
          id: id++,
          kind: "line",
          points: [[x - w, y - h], [x + w, y - h], [x + w, y + h], [x - w, y + h]],
          closed: true,
          width: 0.18,
          color: line,
        });
        break;
      }
      case "ragdoll": {
        for (const points of ragdollOutlines(x, y, h * 2)) {
          out.push({ id: id++, kind: "line", points, closed: true, width: 0.14, color: line });
        }
        break;
      }
    }

    if (this.state === "resize") {
      out.push({
        id: id++,
        kind: "line",
        points: [this.pos, this.secondaryPos],
        width: 0.1,
        color: ACCENT,
        layer: "gizmo",
      });
    }
    return out;
  }
}

import type { World } from "miniplex";
import type { Physics } from "../../../engine/src/physics/Physics";
import type { Entity } from "../types";

export abstract class BaseSystem {
  constructor(
    protected world: World<Entity>,
    protected physics: Physics,
  ) {}
  init(): void {}
  update(_dt: number): void {}
  teardown(): void {}
}

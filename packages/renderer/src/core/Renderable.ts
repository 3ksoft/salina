export type Vec2 = readonly [number, number];
export type Rgba = readonly [number, number, number, number];

export type RenderSpace = "world" | "screen";
export type RenderLayer = "worldPreview" | "selection" | "gizmo" | "hud";

export interface RenderableBase {
  /** Stable editor-side identifier. Reserved for the picking pass. */
  id: number;
  layer?: RenderLayer;
  space?: RenderSpace;
  color: Rgba;
  /**
   * Pin to two XPBD particles: coordinates (position / vertices / points) are LOCAL to the
   * midpoint of particles `a` and `b`; with `rotate` the axes turn with the direction a→b,
   * otherwise they stay world-aligned. The GPU resolves them at draw time, so the shape rides
   * on the body without the lag of reading particle positions back to the CPU. World space only.
   */
  attach?: RenderAttach;
}

export interface RenderAttach {
  a: number;
  b: number;
  rotate?: boolean;
}

export interface SdfRenderable extends RenderableBase {
  kind: "sdf";
  shape: "circle" | "box" | "ellipse";
  position: Vec2;
  /** Half extents (an ellipse: its semi-axes). A circle uses size[0] as its radius. */
  size: Vec2;
  rotation?: number;
}

export interface MeshRenderable extends RenderableBase {
  kind: "mesh";
  vertices: readonly Vec2[];
  /** Triangle indices. When omitted, vertices are consumed as a triangle list. */
  indices?: readonly number[];
}

export interface LineRenderable extends RenderableBase {
  kind: "line";
  points: readonly Vec2[];
  /** Width in world units or CSS-like screen pixels, depending on `space`. */
  width: number;
  closed?: boolean;
  /**
   * Chain: the particle each point rides on (−1 = the point stays in world space). A point with a
   * particle is an offset from it, resolved by the GPU at draw time — a rope or hose drawn straight
   * from the particle buffer, without reading positions back. Excludes `attach`. World space only.
   */
  particles?: readonly number[];
}

export type Renderable = SdfRenderable | MeshRenderable | LineRenderable;

export const RENDER_LAYER_ORDER: Record<RenderLayer, number> = {
  worldPreview: 0,
  selection: 1,
  gizmo: 2,
  hud: 3,
};

// Publiczne API saliny dla gier (mniam, zyzio). Gry importują tylko stąd: `@salina/runtime`.
// Na razie same reeksporty — runtime gry (AppEngine, ECS, systemy, loadery) leży jeszcze w sandboxie,
// silnik i renderer w swoich pakietach. Przeniesienie ich tutaj nie zmieni importów w grach.
// Wszystko, co stąd wychodzi, to API: zmiana albo usunięcie to wpis w CHANGELOG.md i nowa wersja.

// Runtime gry: kanwa, urządzenie WebGPU, pętla, ECS (encje ze strefami, emiterami, absorberami).
export { AppEngine } from "../sandbox/src/core/AppEngine";
export { ZoneSystem } from "../sandbox/src/systems/ZoneSystem";
export type { Entity } from "../sandbox/src/types";

// Bryły XPBD: siatka z wielokąta, masa i bazowe podatności materiałów.
export { buildSolidMesh, buildTriangleMesh, resamplePerimeter, type BuiltMesh, type SolidMeshOptions } from "../sandbox/src/loader/solidMesh";
export {
  AREA_CONSTRAINT_BASE_COMPLIANCE,
  BENDING_BASE_COMPLIANCE,
  CONSTRAINT_BASE_COMPLIANCE,
  particleMassFromMaterial,
} from "../sandbox/src/loader/xpbdMaterialPhysics";
export { orientPolygon, triangulatePolygon } from "../engine/src/core/Polygon";
// Obrazek → kontur bryły (maska z alfy/cyjanu, marching squares, uproszczenie) — px obrazka, y w dół.
export { extractPolygonsFromImageData, type ImagePolygons } from "../sandbox/src/loader/imageMesh";
export { sampleMpmPolygon, signedPolygonDistance } from "../sandbox/src/loader/mpmPolygon";

// Fizyka: zapis i wczytanie stanu, raport obiektów, kontakty grup, uderzenia dla dźwięku, pole powietrza.
export {
  AirField,
  CONTACT_FLAGS,
  decodeGroupContacts,
  ObjectReportSnapshot,
  particleSpill,
  PHYSICS_PROFILES,
  withContactChannel,
  withParticleSpill,
  type Air,
  type AirConfig,
  type AirGrid,
  type CollisionGrid,
  type CombustionEvent,
  type GroupContacts,
  type MpmMode,
  type MpmSnapshot,
  type Physics,
  type PhysicsAudioImpact,
  type PhysicsProfile,
  type PhysicsProfileName,
  type SensorSpec,
  type XpbdSnapshot,
} from "../engine/src/physics/Physics";
export { Soundblaster } from "../engine/src/audio/Soundblaster";
/** Stałe silnika (ENGINE.MAX_PARTICLES…), typy materiałów i cząstek, serializacja enumów. */
export * as util from "../engine/src/util";

// Renderer.
export { Renderer, THEME_CLEAR_COLORS } from "../renderer/src/core/Renderer";
export type { Renderable, RenderAttach } from "../renderer/src/core/Renderable";

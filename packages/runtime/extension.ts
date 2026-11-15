// Rozszerzenia fizyki po stronie gry (kod gry na GPU na buforach saliny, np. kontroler postaci) — osobne wejście
// @salina/runtime/extension, bo ciągnie arktype i schemat saliny. Implementacja: engine/src/physics/extension.ts.
// Wszystko, co stąd wychodzi, to API: zmiana albo usunięcie to wpis w CHANGELOG.md i nowa wersja.
export {
  createPhysicsExtension,
  PHYSICS_BUFFERS,
  PHYSICS_CONSTANTS_WGSL,
  PHYSICS_SCHEMA_OPTIONS,
  TRACTION_WORDS,
  type PhysicsBufferName,
  type PhysicsExtension,
  type PhysicsExtensionEngine,
  type PhysicsResourceUse,
} from "../engine/src/physics/extension";

// Stałe pojemności silnika — świadomie BEZ importów.
//
// Czyta je zarówno schema (budowa scope arktype, build-time), jak i runtimeowa tabela
// buforów w packages/engine/src/physics.layout.ts. Gdyby siedziały w schema.ts, ta druga
// ciągnęłaby ze sobą cały scope arktype — czyli dokładnie to, czego artefakt ma unikać.

export const ENGINE = {
  MAX_PARTICLES: 8192 * 2,
  MAX_CONSTRAINTS: 8192 * 8,
  MPM_MAX_PARTICLES: 16384 * 4,
  MPM_GRID_RES: 256,
  MPM_GRID_SIZE: 256 * 256,
  MPM_DOMAIN: 128,
  MAX_COLORS: 32,
  TOPOLOGY_EDGE_SLOTS: 131072,
  PARTICLE_FLAG_MESH: 1,
  COLLISION_GRID_SIZE: 64 * 64,
  WORKGROUPS: 512,
};

// MOBILE LIMITS
// export const ENGINE = {
//   MAX_PARTICLES: 2048,
//   MAX_CONSTRAINTS: 2048 * 8,
//   MPM_MAX_PARTICLES: 2048,
//   MPM_GRID_RES: 128,
//   MPM_GRID_SIZE: 128 * 128,
//   MPM_DOMAIN: 128,
//   MAX_COLORS: 32,
//   TOPOLOGY_EDGE_SLOTS: 2048 * 8,
//   PARTICLE_FLAG_MESH: 1,
//   COLLISION_GRID_SIZE: 64 * 64,
//   WORKGROUPS: 128,
// };

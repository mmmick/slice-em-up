// Public surface of the simulation. Nothing in /src/sim may import three, DOM or Node APIs.
export { Sim, initPhysics, TICK_RATE, DT } from './sim';
export type { EntityView, EntityKind, ShapeDesc, ShapePart, PartRole, SwordDebug } from './sim';
export { emptyInput, sanitizeInput, MOUSE_FIXED } from './input';
export type { InputFrame } from './input';
export type { Tuning } from './tuning';
export type { V3, Q4 } from './vec';
export { Rng } from './rng';

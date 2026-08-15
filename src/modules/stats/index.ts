/**
 * What other modules may use from `stats`.
 *
 * Deliberately not everything in the directory. A barrel that re-exported the
 * routes and the plugin pulled the whole HTTP layer in behind a type import,
 * and - because a route imports back out to other modules - closed import
 * cycles that had to be broken by reaching past the barrel for a leaf. That is
 * why two thirds of this codebase's cross-module imports used to be leaves,
 * under a rule nobody could state.
 *
 * Three ways in, and which one you want is never a judgement call:
 *
 * - `@modules/stats` - this file. What the module is *for*.
 * - `@modules/stats/errors[.ws]` - its error classes, kept out of here because
 *   the HTTP and WebSocket hierarchies collide by name and a throw site wants
 *   exactly one of them.
 * - `@modules/stats/routes`, `@modules/stats/plugin` - wiring, for the one
 *   file in `core/` that mounts it and nothing else.
 *
 * `architecture.test.ts` holds all three.
 */

export * from "./achievements";
export * from "./aggregate";
export * from "./entity";
export * from "./live";
export * from "./repository";
export * from "./service";

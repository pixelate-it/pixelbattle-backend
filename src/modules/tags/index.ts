/**
 * What other modules may use from `tags`.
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
 * - `@modules/tags` - this file. What the module is *for*.
 * - `@modules/tags/errors[.ws]` - its error classes, kept out of here because
 *   the HTTP and WebSocket hierarchies collide by name and a throw site wants
 *   exactly one of them.
 * - `@modules/tags/routes`, `@modules/tags/plugin` - wiring, for the one
 *   file in `core/` that mounts it and nothing else.
 *
 * `architecture.test.ts` holds all three.
 */

export * from "./entity";
/* Lives under routes/ because that is where its callers are, but a response
 * shape is surface, not wiring - users/ builds its own responses out of it. */
export * from "./routes/serialize";
export * from "./repository";
export * from "./request.repository";
export * as tagService from "./service";
export * from "./types";

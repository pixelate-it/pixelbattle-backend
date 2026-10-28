/**
 * What other modules may use from `territories` - see plans/territories-plan.md.
 *
 * The same three ways in as every module (see `stats/index.ts`). Its routes
 * are wiring and stay out of the barrel; it has no plugin or errors.
 */

export * from "./entity";
export * from "./ledger";
export * from "./repository";
export * from "./replay";
export * from "./rules";

/* The plugin is deliberately NOT re-exported here: it imports every module
 * that owns a realtime operation, so a barrel carrying it would close an
 * import cycle for anything reaching in for `clients` or a type. `src/core/
 * index.ts` takes it from the leaf, the same way it takes the modes plugin. */
export * from "./broadcast";
export * from "./clients";
export * from "./lifecycle";
export * from "./types";

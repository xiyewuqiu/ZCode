// Server Core public entrypoint.
// Runtime assembly lives in the private sibling module so this boundary stays a stable,
// dependency-light import for the Supervisor entrypoint.
export { runServerCore } from "./core-runtime.js";

# node-bootstrap

Isolated local service bootstrap helpers extracted from `packages/services/src/node.ts` (currently hosting Computer Use local runtime assembly).

Invariants:

- `cuaLocalRuntime.ts` owns the CUA helper lifecycle manager (`defaultCuaProductHelperLifecycle`), PiP credential resolver, and permission service adapter without importing `node.ts`.
- Active-turn state (`resolveHasActiveTurn`) is queried asynchronously through a caller-supplied callback so service wiring stays acyclic.
- On workspace disposal, calling `defaultCuaProductHelperLifecycle.dispose()` stops any managed helper host and closes the lifecycle against post-dispose restarts.

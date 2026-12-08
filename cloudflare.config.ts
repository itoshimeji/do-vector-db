import { bindings, defineConfig, exports } from "cf/config";

import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "do-vector-db",
    compatibilityDate: "2026-12-01",
    entrypoint,
    // One SQLite-backed object per owner.
    exports: { VectorObject: exports.durableObject({ storage: "sqlite" }) },
    env: {
      VECTOR_DB: bindings.durableObject({ worker: "do-vector-db", exportName: "VectorObject" }),
    },
  },
});

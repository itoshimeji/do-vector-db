import { bindings, defineConfig, exports } from "cf/config";

import * as entrypoint from "./worker.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "do-vector-db-bench",
    compatibilityDate: "2026-12-01",
    entrypoint,
    exports: { BenchObject: exports.durableObject({ storage: "sqlite" }) },
    env: {
      BENCH: bindings.durableObject({
        worker: "do-vector-db-bench",
        exportName: "BenchObject",
      }),
    },
  },
});

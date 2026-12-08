import { DurableObject } from "cloudflare:workers";

import { VectorDb } from "../src/vector-db.ts";

interface BenchEnv {
  BENCH: DurableObjectNamespace<BenchObject>;
}

const DIMENSION = 768;
const TOPICS = 2000;
const NOISE = 1.5;
const K = 50;

/** A seeded generator in [-1, 1), so every run measures the same vectors. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;
}

// Synthetic vectors: a random direction per topic, plus noise. Not real embeddings, but an exact
// scan's time is the same for any values, since it multiplies and adds every one of them.
const topics = (() => {
  const next = random(7);
  return Float32Array.from({ length: TOPICS * DIMENSION }, next);
})();

function vectors(count: number, seed: number, from: number) {
  const next = random(seed);
  return Array.from({ length: count }, (_, i) => {
    const topic = Math.floor(((next() + 1) / 2) * TOPICS) % TOPICS;
    return {
      id: `v${String(from + i).padStart(7, "0")}`,
      values: Array.from(
        { length: DIMENSION },
        (_, j) => topics[topic * DIMENSION + j]! + next() * NOISE,
      ),
    };
  });
}

export class BenchObject extends DurableObject<BenchEnv> {
  readonly #db = new VectorDb(this.ctx.storage.sql, { dimension: DIMENSION });

  /** Stores `count` vectors if the object does not hold them yet. */
  ensure(count: number): number {
    for (let from = this.#db.size(); from < count; from += 2000)
      this.#db.put(vectors(Math.min(2000, count - from), from + 11, from));
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM packs").one().n;
  }
  /** Compares `queries` queries in one pass, `repeats` times; returns nothing, so no result's size is timed. */
  scan(queries: number, repeats: number): void {
    const values = vectors(queries, 999, 0).map((vector) => vector.values);
    for (let i = 0; i < repeats; i++) this.#db.nearest(values, { k: K });
  }
}

export default {
  /**
   * workerd does not advance the clock while an object computes, so the caller times the whole
   * request with its own clock. Which parameters it sends is up to `run.ts`.
   */
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const n = Number(url.searchParams.get("n"));
    const stub = env.BENCH.getByName(`bench-${n}`);
    const packs = await stub.ensure(n);
    const queries = Number(url.searchParams.get("queries") ?? 0);
    await stub.scan(queries, Number(url.searchParams.get("repeats") ?? 0));
    return Response.json({ packs });
  },
} satisfies ExportedHandler<BenchEnv>;

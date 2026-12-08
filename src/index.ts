import { DurableObject } from "cloudflare:workers";

import { VectorDb, type Match, type NearestOptions, type VectorInput } from "./vector-db.ts";

/**
 * The Worker's bindings, written out here. Taken from the generated `Env` instead, this class and
 * that type would each wait for the other, and the object's methods would lose their types.
 */
interface Bindings {
  VECTOR_DB: DurableObjectNamespace<VectorObject>;
}

/** One object per owner. Its SQLite holds that owner's vectors and nothing else. */
export class VectorObject extends DurableObject<object> {
  readonly #db: VectorDb;

  constructor(ctx: DurableObjectState, env: object) {
    super(ctx, env);
    this.#db = new VectorDb(ctx.storage.sql, { dimension: 768 });
  }

  put(vectors: VectorInput[]): void {
    this.#db.put(vectors);
  }
  remove(ids: string[]): void {
    this.#db.remove(ids);
  }
  size(): number {
    return this.#db.size();
  }
  nearest(queries: number[][], options: NearestOptions): Match[][] {
    return this.#db.nearest(queries, options);
  }
}

/**
 * A small HTTP face, to try the store with `pnpm dev`:
 *   PUT    /:owner          {"vectors": [{"id", "values"}]}
 *   DELETE /:owner          {"ids": [...]}
 *   GET    /:owner          the number of vectors
 *   QUERY  /:owner/nearest  {"queries": [[...]], "k"}
 */
export default {
  async fetch(request, env): Promise<Response> {
    const [owner, action] = new URL(request.url).pathname.split("/").filter(Boolean);
    if (!owner) return new Response("not found", { status: 404 });

    const stub = env.VECTOR_DB.getByName(owner);
    const method = request.method;

    try {
      if (!action) {
        switch (method) {
          case "PUT":
            const { vectors } = await request.json<{ vectors: VectorInput[] }>();
            await stub.put(vectors);
            return Response.json({ size: await stub.size() });
          case "DELETE":
            const { ids } = await request.json<{ ids: string[] }>();
            await stub.remove(ids);
            return Response.json({ size: await stub.size() });
          case "GET":
            return Response.json({ size: await stub.size() });
        }
      } else if (action === "nearest" && method === "QUERY") {
        const { queries, k } = await request.json<{ queries: number[][]; k: number }>();
        return Response.json({ matches: await stub.nearest(queries, { k }) });
      }
    } catch (error) {
      return Response.json({ error: String(error) }, { status: 400 });
    }
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Bindings>;

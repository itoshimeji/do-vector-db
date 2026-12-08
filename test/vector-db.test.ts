import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vite-plus/test";

import { TopK, unit, VectorDb, type VectorInput } from "../src/vector-db.ts";

const DIMENSION = 8;

/** A seeded generator, so a failing run can be repeated. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;
}

function vectors(count: number, seed = 1): VectorInput[] {
  const next = random(seed);
  return Array.from({ length: count }, (_, i) => ({
    id: `v${String(i).padStart(4, "0")}`,
    values: Array.from({ length: DIMENSION }, next),
  }));
}

/** The answer without packs, heaps or SQLite: score everything, sort, cut. */
function bruteForce(stored: readonly VectorInput[], query: number[], k: number) {
  const q = unit(query);
  return stored
    .map((vector) => {
      const values = unit(vector.values);
      return { id: vector.id, score: values.reduce((sum, value, j) => sum + value * q[j]!, 0) };
    })
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
    .slice(0, k);
}

/** Runs `body` against a store with a fresh storage of its own. */
let counter = 0;
function withStore<R>(body: (db: VectorDb, sql: SqlStorage) => R): Promise<R> {
  const stub = env.VECTOR_DB.getByName(`store-${counter++}`);
  return runInDurableObject(stub, (_object, state) =>
    body(new VectorDb(state.storage.sql, { dimension: DIMENSION }), state.storage.sql),
  );
}

const count = (sql: SqlStorage, table: string) =>
  sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;

function expectSameMatches(
  actual: { id: string; score: number }[],
  expected: { id: string; score: number }[],
) {
  expect(actual.map((match) => match.id)).toEqual(expected.map((match) => match.id));
  actual.forEach((match, i) => expect(match.score).toBeCloseTo(expected[i]!.score, 5));
}

describe("nearest", () => {
  it("answers as a brute-force scan does, across packs and the tail", () =>
    withStore((db, sql) => {
      const stored = vectors(600);
      db.put(stored);
      expect(count(sql, "packs")).toBe(2);
      for (const query of vectors(5, 99))
        expectSameMatches(
          db.nearest([query.values as number[]], { k: 10 })[0]!,
          bruteForce(stored, query.values as number[], 10),
        );
    }));

  it("scores cosine similarity, whatever the length of a vector", () =>
    withStore((db) => {
      db.put([
        { id: "a", values: [1, 0, 0, 0, 0, 0, 0, 0] },
        { id: "b", values: [30, 30, 0, 0, 0, 0, 0, 0] },
        { id: "c", values: [0, 5, 0, 0, 0, 0, 0, 0] },
        { id: "d", values: [-2, 0, 0, 0, 0, 0, 0, 0] },
      ]);
      const [matches] = db.nearest([[7, 0, 0, 0, 0, 0, 0, 0]], { k: 3 });
      expect(matches!.map((match) => match.id)).toEqual(["a", "b", "c"]);
      expect(matches![0]!.score).toBeCloseTo(1);
      expect(matches![1]!.score).toBeCloseTo(Math.SQRT1_2);
      expect(matches![2]!.score).toBeCloseTo(0);
    }));

  it("compares several queries in one pass with the same answers as one by one", () =>
    withStore((db) => {
      db.put(vectors(300));
      const queries = vectors(4, 7).map((query) => query.values as number[]);
      const together = db.nearest(queries, { k: 5 });
      queries.forEach((query, i) => expect(together[i]).toEqual(db.nearest([query], { k: 5 })[0]));
    }));

  it("orders equal scores by ID, wherever they are stored", () =>
    withStore((db) => {
      const same = [1, 2, 3, 4, 5, 6, 7, 8];
      db.put([
        { id: "c", values: same },
        { id: "a", values: same },
        { id: "b", values: same },
      ]);
      expect(db.nearest([same], { k: 2 })[0]!.map((match) => match.id)).toEqual(["a", "b"]);
    }));

  it("refuses a query of another dimension", () =>
    withStore((db) => {
      expect(() => db.nearest([[1, 2, 3]], { k: 1 })).toThrow("dimension_mismatch");
    }));
});

describe("put", () => {
  it("replaces the vector stored under an ID, in the tail and in a pack", () =>
    withStore((db) => {
      const stored = vectors(300);
      db.put(stored);
      const moved = { id: "v0003", values: [9, 9, 9, 9, 9, 9, 9, 9] };
      const inTail = { id: "v0290", values: [-9, 9, 9, 9, 9, 9, 9, 9] };
      db.put([moved, inTail]);
      expect(db.size()).toBe(300);
      const expected = [
        ...stored.filter((v) => v.id !== moved.id && v.id !== inTail.id),
        moved,
        inTail,
      ];
      const query = [1, 1, 1, 1, 1, 1, 1, 1];
      expectSameMatches(db.nearest([query], { k: 5 })[0]!, bruteForce(expected, query, 5));
    }));

  it("keeps the last vector of an ID given twice in one call", () =>
    withStore((db) => {
      db.put([
        { id: "x", values: [1, 0, 0, 0, 0, 0, 0, 0] },
        { id: "x", values: [0, 1, 0, 0, 0, 0, 0, 0] },
      ]);
      expect(db.size()).toBe(1);
      expect(db.nearest([[0, 1, 0, 0, 0, 0, 0, 0]], { k: 1 })[0]![0]!.score).toBeCloseTo(1);
    }));

  it("refuses a vector of another dimension, and a vector without a direction", () =>
    withStore((db) => {
      expect(() => db.put([{ id: "a", values: [1, 2, 3] }])).toThrow("dimension_mismatch");
      expect(() =>
        db.put([{ id: "a", values: Array.from({ length: DIMENSION }, () => 0) }]),
      ).toThrow("vector_not_normalizable");
    }));

  it("packs the tail at 256 vectors and leaves the rest as the tail", () =>
    withStore((db, sql) => {
      db.put(vectors(255));
      expect(count(sql, "packs")).toBe(0);
      db.put(vectors(1, 5).map((vector) => ({ ...vector, id: "last" })));
      expect(count(sql, "packs")).toBe(1);
      expect(count(sql, "pack_vectors")).toBe(1);
      db.put(vectors(10, 6).map((vector) => ({ ...vector, id: `more${vector.id}` })));
      expect(count(sql, "packs")).toBe(1);
      expect(db.size()).toBe(266);
    }));
});

describe("remove", () => {
  it("never returns a removed vector, packed or not", () =>
    withStore((db, sql) => {
      const stored = vectors(300);
      db.put(stored);
      const ids = ["v0000", "v0100", "v0299"];
      db.remove(ids);
      expect(db.size()).toBe(297);
      // Three of a pack's 256 is far under a quarter: the pack stays, with bits set.
      expect(count(sql, "packs")).toBe(1);
      const remaining = stored.filter((vector) => !ids.includes(vector.id));
      // Each removed vector is its own best match if it were still read, so ask with those, and
      // compare the whole ranking rather than its top.
      for (const gone of stored.filter((vector) => ids.includes(vector.id)))
        expectSameMatches(
          db.nearest([gone.values as number[]], { k: remaining.length })[0]!,
          bruteForce(remaining, gone.values as number[], remaining.length),
        );
    }));

  it("packs a pack again once a quarter of it is removed", () =>
    withStore((db, sql) => {
      const stored = vectors(300);
      db.put(stored);
      const ids = stored.slice(0, 64).map((vector) => vector.id);
      db.remove(ids);
      // The pack's 192 live vectors went back to the tail, and 192 + 44 do not fill another pack.
      expect(count(sql, "packs")).toBe(0);
      expect(count(sql, "pack_vectors")).toBe(0);
      expect(db.size()).toBe(236);
      const remaining = stored.slice(64);
      const query = stored[0]!.values as number[];
      expectSameMatches(
        db.nearest([query], { k: remaining.length })[0]!,
        bruteForce(remaining, query, remaining.length),
      );
    }));

  it("removes more IDs than one statement can bind", () =>
    withStore((db) => {
      const stored = vectors(250);
      db.put(stored);
      db.remove(stored.slice(0, 220).map((vector) => vector.id));
      expect(db.size()).toBe(30);
    }));

  it("ignores an ID that is not stored", () =>
    withStore((db) => {
      db.put(vectors(3));
      db.remove(["missing"]);
      expect(db.size()).toBe(3);
    }));
});

describe("TopK", () => {
  it("keeps the k best of many scores", () => {
    const next = random(3);
    const scores = Array.from({ length: 5000 }, (_, i) => ({
      id: `s${String(i).padStart(4, "0")}`,
      score: next(),
    }));
    const top = new TopK(50);
    for (const { id, score } of scores) top.offer(id, score);
    const expected = [...scores].sort((a, b) => b.score - a.score).slice(0, 50);
    expect(top.results()).toEqual(expected);
  });

  it("refuses a k that is not a positive integer", () => {
    expect(() => new TopK(0)).toThrow("k_invalid");
    expect(() => new TopK(1.5)).toThrow("k_invalid");
  });
});

describe("the Worker", () => {
  it("puts, searches and removes over HTTP, one object per owner", async () => {
    const call = async (path: string, method: string, body?: unknown) =>
      (
        await exports.default.fetch(
          new Request(`https://example.com${path}`, {
            method,
            ...(body ? { body: JSON.stringify(body) } : {}),
          }),
        )
      ).json<Record<string, unknown>>();
    const values = (hot: number) => Array.from({ length: 768 }, (_, i) => (i === hot ? 1 : 0));

    await call("/alice", "PUT", {
      vectors: [
        { id: "a", values: values(0) },
        { id: "b", values: values(1) },
      ],
    });
    expect(await call("/alice", "GET")).toEqual({ size: 2 });
    expect(await call("/bob", "GET")).toEqual({ size: 0 });

    const found = (await call("/alice/nearest", "QUERY", { queries: [values(1)], k: 1 })) as {
      matches: { id: string }[][];
    };
    expect(found.matches[0]![0]!.id).toBe("b");

    expect(await call("/alice", "DELETE", { ids: ["b"] })).toEqual({ size: 1 });
  });
});

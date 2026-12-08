/**
 * An exact vector search on one Durable Object's SQLite storage.
 *
 * Vectors are scaled to length 1, so cosine similarity is a dot product. The newest vectors are
 * rows of a "tail". A full tail (256 vectors) is packed into one row, so a scan reads one row per
 * 256 vectors and holds one of them at a time. Everything here is synchronous, so a call runs
 * without another request interleaving and its writes commit together.
 */

/** 256 vectors of 768 float32 values are 786 KB, under the 2 MB row limit of a Durable Object. */
const PACK_SIZE = 256;
/** A pack with this share of its vectors removed is packed again, so scans stop reading them. */
const REPACK_REMOVED_SHARE = 0.25;
/** A Durable Object's SQLite takes at most 100 bound values per statement. */
const MAX_BOUND = 100;

export interface VectorInput {
  id: string;
  values: ArrayLike<number>;
}

export interface Match {
  id: string;
  /** Cosine similarity, from -1 to 1. */
  score: number;
}

export interface NearestOptions {
  /** How many matches each query gets. */
  k: number;
}

export class VectorDb {
  readonly #sql: SqlStorage;
  readonly #dimension: number;

  constructor(sql: SqlStorage, options: { dimension: number }) {
    this.#sql = sql;
    this.#dimension = options.dimension;
    // A vector is in `entries` alone while it is in the tail. Once packed, its `vector` is null,
    // and `pack` and `slot` say where its values are.
    sql.exec(`
      CREATE TABLE IF NOT EXISTS entries (
        id TEXT PRIMARY KEY, pack INTEGER, slot INTEGER, vector BLOB
      );
      CREATE INDEX IF NOT EXISTS entries_pack ON entries (pack);
      -- A pack's small part: which ID is in each slot, and which slots are removed. A scan reads it
      -- instead of the pack's 256 rows of entries.
      CREATE TABLE IF NOT EXISTS packs (
        pack INTEGER PRIMARY KEY, ids TEXT NOT NULL, removed BLOB NOT NULL
      );
      -- A pack's large part, apart from the rest so removing a vector rewrites only the small part.
      CREATE TABLE IF NOT EXISTS pack_vectors (pack INTEGER PRIMARY KEY, vectors BLOB NOT NULL);
    `);
  }

  /** Stores each vector under its ID, replacing any vector already stored under it. */
  put(vectors: readonly VectorInput[]): void {
    // An ID given twice keeps its last vector.
    const last = new Map(vectors.map((vector) => [vector.id, vector]));
    const prepared = [...last.values()].map((vector) => ({
      ...vector,
      values: unit(vector.values),
    }));
    for (const { values } of prepared)
      if (values.length !== this.#dimension) throw new Error("dimension_mismatch");
    this.remove(prepared.map((vector) => vector.id));
    for (const { id, values } of prepared)
      this.#sql.exec("INSERT INTO entries (id, vector) VALUES (?, ?)", id, toBuffer(values));
    this.#packFullTail();
  }

  /** Removes the vectors stored under `ids`. */
  remove(ids: readonly string[]): void {
    const repack = new Set<number>();
    for (const chunk of chunks([...new Set(ids)])) {
      const marks = chunk.map(() => "?").join(",");
      const slotsByPack = new Map<number, number[]>();
      for (const row of this.#sql.exec<{ pack: number | null; slot: number | null }>(
        `SELECT pack, slot FROM entries WHERE id IN (${marks})`,
        ...chunk,
      )) {
        if (row.pack === null || row.slot === null) continue;
        slotsByPack.set(row.pack, [...(slotsByPack.get(row.pack) ?? []), row.slot]);
      }
      // A packed vector is only marked removed; its values stay until the pack is packed again.
      for (const [pack, slots] of slotsByPack) {
        const header = this.#sql
          .exec<{ removed: ArrayBuffer }>("SELECT removed FROM packs WHERE pack = ?", pack)
          .one();
        const removed = new Uint8Array(header.removed.slice(0));
        for (const slot of slots) removed[slot >> 3]! |= 1 << (slot & 7);
        this.#sql.exec("UPDATE packs SET removed = ? WHERE pack = ?", removed.buffer, pack);
        if (countBits(removed) >= PACK_SIZE * REPACK_REMOVED_SHARE) repack.add(pack);
      }
      this.#sql.exec(`DELETE FROM entries WHERE id IN (${marks})`, ...chunk);
    }
    for (const pack of repack) this.#unpack(pack);
    if (repack.size) this.#packFullTail();
  }

  /** How many vectors are stored. */
  size(): number {
    // Every stored vector has one row, in its pack's slot or in the tail.
    return this.#sql.exec<{ n: number }>("SELECT count(*) AS n FROM entries").one().n;
  }

  /**
   * The `k` stored vectors nearest to each query, best first, by an exact scan. Every query is
   * compared in one pass, so each pack is read once however many queries there are.
   */
  nearest(queries: readonly ArrayLike<number>[], options: NearestOptions): Match[][] {
    const units = queries.map((query) => {
      const values = unit(query);
      if (values.length !== this.#dimension) throw new Error("dimension_mismatch");
      return values;
    });
    const best = units.map(() => new TopK(options.k));

    // Packs first, one at a time: only one pack's values are in memory.
    const packs = this.#sql
      .exec<{ pack: number }>("SELECT pack FROM packs ORDER BY pack")
      .toArray();
    for (const { pack } of packs) {
      const header = this.#sql
        .exec<{ ids: string; removed: ArrayBuffer }>(
          "SELECT ids, removed FROM packs WHERE pack = ?",
          pack,
        )
        .one();
      const { vectors } = this.#sql
        .exec<{ vectors: ArrayBuffer }>("SELECT vectors FROM pack_vectors WHERE pack = ?", pack)
        .one();
      const ids = JSON.parse(header.ids) as string[];
      const removed = new Uint8Array(header.removed);
      const values = new Float32Array(vectors);
      for (let slot = 0; slot < ids.length; slot++) {
        if (removed[slot >> 3]! & (1 << (slot & 7))) continue;
        offer(units, best, ids[slot]!, values, slot * this.#dimension);
      }
    }

    // Then the tail, a row at a time.
    for (const row of this.#sql.exec<{ id: string; vector: ArrayBuffer }>(
      "SELECT id, vector FROM entries WHERE pack IS NULL",
    )) {
      offer(units, best, row.id, new Float32Array(row.vector), 0);
    }
    return best.map((top) => top.results());
  }

  #tailSize(): number {
    return this.#sql
      .exec<{ n: number }>("SELECT count(*) AS n FROM entries WHERE pack IS NULL")
      .one().n;
  }

  /** The oldest tail vectors, up to one pack's worth, in the order they were stored. */
  #tail(limit: number) {
    return this.#sql
      .exec<{ id: string; vector: ArrayBuffer }>(
        "SELECT id, vector FROM entries WHERE pack IS NULL ORDER BY rowid LIMIT ?",
        limit,
      )
      .toArray()
      .map((row) => ({ id: row.id, values: new Float32Array(row.vector) }));
  }

  /** Packs the tail while it holds a full pack. */
  #packFullTail() {
    // Counting the tail reads no values, so a put that fills no pack does not load 256 vectors.
    while (this.#tailSize() >= PACK_SIZE) {
      const tail = this.#tail(PACK_SIZE);
      const { last } = this.#sql
        .exec<{ last: number | null }>("SELECT max(pack) AS last FROM packs")
        .one();
      const pack = (last ?? -1) + 1;
      this.#sql.exec(
        "INSERT INTO packs (pack, ids, removed) VALUES (?, ?, ?)",
        pack,
        JSON.stringify(tail.map((entry) => entry.id)),
        new ArrayBuffer(Math.ceil(tail.length / 8)),
      );
      this.#sql.exec(
        "INSERT INTO pack_vectors (pack, vectors) VALUES (?, ?)",
        pack,
        concat(tail.map((entry) => entry.values)).buffer,
      );
      tail.forEach((entry, slot) =>
        this.#sql.exec(
          "UPDATE entries SET pack = ?, slot = ?, vector = NULL WHERE id = ?",
          pack,
          slot,
          entry.id,
        ),
      );
    }
  }

  /** Moves a pack's live vectors back to the tail and deletes the pack. */
  #unpack(pack: number) {
    const header = this.#sql
      .exec<{ ids: string; removed: ArrayBuffer }>(
        "SELECT ids, removed FROM packs WHERE pack = ?",
        pack,
      )
      .one();
    const { vectors } = this.#sql
      .exec<{ vectors: ArrayBuffer }>("SELECT vectors FROM pack_vectors WHERE pack = ?", pack)
      .one();
    const ids = JSON.parse(header.ids) as string[];
    const removed = new Uint8Array(header.removed);
    const values = new Float32Array(vectors);
    ids.forEach((id, slot) => {
      if (removed[slot >> 3]! & (1 << (slot & 7))) return;
      const own = values.slice(slot * this.#dimension, (slot + 1) * this.#dimension);
      this.#sql.exec(
        "UPDATE entries SET pack = NULL, slot = NULL, vector = ? WHERE id = ?",
        own.buffer,
        id,
      );
    });
    this.#sql.exec("DELETE FROM packs WHERE pack = ?", pack);
    this.#sql.exec("DELETE FROM pack_vectors WHERE pack = ?", pack);
  }
}

/** Offers one stored vector to every query's best list. */
function offer(
  queries: readonly Float32Array[],
  best: readonly TopK[],
  id: string,
  values: Float32Array,
  offset: number,
) {
  for (let q = 0; q < queries.length; q++) {
    const query = queries[q]!;
    let dot = 0;
    for (let j = 0; j < query.length; j++) dot += values[offset + j]! * query[j]!;
    best[q]!.offer(id, dot);
  }
}

/** How many bits of the bitmap are set. */
function countBits(bitmap: Uint8Array): number {
  let count = 0;
  for (let byte of bitmap) {
    for (; byte; byte &= byte - 1) count++;
  }
  return count;
}

/** `values` scaled to length 1, so cosine similarity is a dot product. */
export function unit(values: ArrayLike<number>): Float32Array {
  const out = Float32Array.from(values);
  let norm = 0;
  for (let i = 0; i < out.length; i++) norm += out[i]! * out[i]!;
  if (!(norm > 0) || !Number.isFinite(norm)) throw new Error("vector_not_normalizable");
  const scale = 1 / Math.sqrt(norm);
  for (let i = 0; i < out.length; i++) out[i]! *= scale;
  return out;
}

/**
 * The `k` best scores seen, in a min-heap whose root is the worst of them: a scan keeps `k`
 * entries, not every score, and a score below the root is dropped in one comparison.
 */
export class TopK {
  readonly #ids: string[] = [];
  readonly #scores: number[] = [];
  readonly #k: number;

  constructor(k: number) {
    if (!Number.isSafeInteger(k) || k < 1) throw new Error("k_invalid");
    this.#k = k;
  }

  offer(id: string, score: number) {
    const ids = this.#ids;
    const scores = this.#scores;
    if (ids.length < this.#k) {
      ids.push(id);
      scores.push(score);
      for (let i = ids.length - 1; i > 0;) {
        const parent = (i - 1) >> 1;
        if (!this.#worse(i, parent)) break;
        this.#swap(i, parent);
        i = parent;
      }
      return;
    }
    if (score < scores[0]! || (score === scores[0]! && id >= ids[0]!)) return;
    ids[0] = id;
    scores[0] = score;
    for (let i = 0; ;) {
      const left = 2 * i + 1;
      const right = left + 1;
      let worst = i;
      if (left < ids.length && this.#worse(left, worst)) worst = left;
      if (right < ids.length && this.#worse(right, worst)) worst = right;
      if (worst === i) return;
      this.#swap(i, worst);
      i = worst;
    }
  }

  /** Best first; equal scores in ID order, so a result does not depend on storage order. */
  results(): Match[] {
    return this.#ids
      .map((id, i) => ({ id, score: this.#scores[i]! }))
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /** Whether entry `a` leaves the heap before `b`: a lower score, or for equal scores the later ID. */
  #worse(a: number, b: number) {
    const sa = this.#scores[a]!;
    const sb = this.#scores[b]!;
    return sa < sb || (sa === sb && this.#ids[a]! > this.#ids[b]!);
  }

  #swap(a: number, b: number) {
    [this.#ids[a], this.#ids[b]] = [this.#ids[b]!, this.#ids[a]!];
    [this.#scores[a], this.#scores[b]] = [this.#scores[b]!, this.#scores[a]!];
  }
}

/** A copy of the vector's bytes as an ArrayBuffer, which is what SQLite takes for a BLOB. */
function toBuffer(values: Float32Array): ArrayBuffer {
  return values.buffer.slice(
    values.byteOffset,
    values.byteOffset + values.byteLength,
  ) as ArrayBuffer;
}

function concat(vectors: readonly Float32Array[]): Float32Array {
  const out = new Float32Array(vectors.reduce((sum, vector) => sum + vector.length, 0));
  let offset = 0;
  for (const vector of vectors) {
    out.set(vector, offset);
    offset += vector.length;
  }
  return out;
}

function* chunks<T>(items: readonly T[]): Generator<T[]> {
  for (let i = 0; i < items.length; i += MAX_BOUND) yield items.slice(i, i + MAX_BOUND);
}

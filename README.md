# do-vector-db

An exact vector search on a Cloudflare Durable Object's SQLite, one object per user.

It answers one question: for an app where every user searches only their own notes, photos or messages, do you need a managed vector database? With a few tens of thousands of vectors per user, a plain scan of all of them is fast, cheap and simple. This is a small, working version of that idea, one file of about 340 lines.

It is a snapshot made to be read and copied, not a library: copy [`src/vector-db.ts`](src/vector-db.ts) into your Worker and change what you need.

## What it is, and is not

- **Exact.** Every query is compared with every stored vector, so the answer is the true nearest neighbours, with no index to build or to wait for. A write is visible to the next read.
- **One owner per object.** `env.VECTOR_DB.getByName(owner)` gives an owner their own SQLite database. There is no search across owners.
- **Cosine similarity**, by scaling every vector to length 1 on the way in, so the score is a dot product.
- **Not approximate.** There is no ANN index, so the time grows in line with the number of vectors. Beyond about 100,000 vectors per owner, look at something else.
- **No metadata filters.** A search compares every vector. To search only some of an owner's vectors, keep them in another object, or add a column and a filter to the scan.

## How it works

```
entries       one row per vector: id, where it is (pack and slot), and its values while it is in the tail
packs         a pack's small part: the ID of each slot, and a bitmap of the removed slots
pack_vectors  a pack's large part: 256 vectors, one after another (786 KB)
```

- **Write.** A new vector is a row of the _tail_. When the tail holds 256 vectors, they are moved into one pack, in the same synchronous call, so it commits with the write.
- **Delete.** A packed vector only has its bit set in the pack's `removed` bitmap, so its values stay in the pack's row until the pack is packed again. When a quarter of a pack is removed, its live vectors go back to the tail and the pack is packed again.
- **Search.** Packs one at a time, then the tail. Each pack is one row read and one `Float32Array`, so memory holds a single pack. The best `k` scores of each query are kept in a min-heap, so a scan holds `k` entries, not every score. Several queries are compared in one pass over the packs.

Why packs: a Durable Object row is at most 2 MB, and SQLite rows are what Cloudflare bills for. One row per 256 vectors keeps a scan to hundreds of row reads at tens of thousands of vectors, where one row per vector would be tens of thousands of them. 256 vectors of 768 float32 values fit under the limit; for other dimensions, change `PACK_SIZE`.

## Try it

```bash
pnpm install
pnpm dev        # cf dev: the Worker on workerd, behind Vite, at http://localhost:5173
```

```bash
# a 768-dimension vector with a 1 at one position, to keep the example short
vec() { jq -nc --argjson hot "$1" '[range(768) | if . == $hot then 1 else 0 end]'; }

curl -X PUT localhost:5173/alice \
  -d "{\"vectors\":[{\"id\":\"a\",\"values\":$(vec 0)},{\"id\":\"b\",\"values\":$(vec 1)}]}"
curl -X QUERY localhost:5173/alice/nearest -d "{\"queries\":[$(vec 1)],\"k\":2}"
curl -X DELETE localhost:5173/alice -d '{"ids":["b"]}'
```

Search is a `QUERY` request ([RFC 10008](https://www.rfc-editor.org/rfc/rfc10008)): like `GET` it changes nothing and can be repeated, and like `POST` it carries a body, which a list of 768-number vectors needs. A client that cannot send `QUERY` has no `POST` fallback here.

In your own code, call `VectorDb` inside a Durable Object:

```ts
const db = new VectorDb(ctx.storage.sql, { dimension: 768 });
db.put([{ id: "note-1", values: embedding }]);
const [matches] = db.nearest([queryEmbedding], { k: 10 });
db.remove(["note-1"]);
```

## Tests

```bash
pnpm test        # in workerd, through @cloudflare/vitest-plugin
pnpm check       # generates types, then format, lint and type checks
```

The search tests compare every answer with a brute-force sort over the same vectors, across packs and the tail, after writes, replacements and removals.

## Benchmark

```bash
pnpm bench                  # 1,500 to 100,000 vectors
pnpm bench 1000 25000        # your own sizes
```

Apple M4 on AC power, local workerd, 768 dimensions, the 50 best matches of each query, in milliseconds per scan:

| Vectors | Packs | One query | Four queries, one pass |
| ------: | ----: | --------: | ---------------------: |
|   1,500 |     5 |         3 |                      7 |
|   6,000 |    23 |        10 |                     28 |
|  20,000 |    78 |        33 |                     80 |
|  54,000 |   210 |        76 |                    190 |
| 100,000 |   390 |       133 |                    340 |

A second run came within 5% of these. One query takes about 1.3 ms per 10,000 vectors. Four queries in one pass take about 2.5 times as long as one, not four, because each pack is read once.

What these numbers are, and are not:

- **Local, not Cloudflare.** An Apple M4 running workerd on this machine, with other work open. Deployed Durable Objects run on other hardware. Measure there before you rely on them.
- **Synthetic vectors.** Random directions plus noise, not embeddings. An exact scan multiplies and adds every value whatever it is, so the time does not depend on them, but recall is not measured because there is nothing approximate to measure.
- **Warm.** The object is awake and its storage cached. The first call after an object was evicted is slower.
- **Timed from outside.** workerd does not advance the clock while an object computes, so a clock read inside the Worker gave different numbers for the same code. The benchmark times whole requests with Node's clock instead. One request runs the scan once, another runs it 11 or 21 times, and the difference, divided by the extra scans, is the time of one. The median of five such pairs is reported.
- **While a scan runs, nothing else runs in that object.** A Durable Object is single-threaded, so one owner's search delays that owner's other requests, and no one else's.

## Cost

Durable Objects bill rows read and written, storage, requests and duration. A write costs about two rows written per vector (the insert, then the update that marks it as packed), and a scan reads about three rows per pack (its entry in the pack list, its small part and its values), so around a hundred rows for 10,000 vectors. See [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) for current rates.

## Tooling

[`cf`](https://developers.cloudflare.com/cf/) with a typed `cloudflare.config.ts` instead of a Wrangler file, Vite through `@cloudflare/vite-plugin`, and Vite+ (`vp`) for tests, format and lint. `cf` and the Vite plugin are at release-candidate versions (see `package.json`), so their commands and options may change before they are stable.

The Worker's own type for its bindings is written out in `src/index.ts`, because the type `cf workers types` generates for them and the Durable Object class would otherwise wait for each other.

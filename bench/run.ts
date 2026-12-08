/**
 * Measures an exact scan of 768-dimension vectors inside a SQLite-backed Durable Object, under
 * local workerd. Nothing leaves the machine.
 *
 *   pnpm bench                      the default sizes
 *   pnpm bench 1000 25000           the sizes you give
 */
import { createServer } from "vite-plus";

const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1]!;

const sizes = process.argv.slice(2).map(Number);
if (sizes.some((size) => !Number.isSafeInteger(size) || size < 1)) {
  throw new Error("Sizes are whole numbers of vectors, such as: pnpm bench 1500 6000");
}
if (!sizes.length) sizes.push(1_500, 6_000, 20_000, 54_000, 100_000);

const root = new URL(".", import.meta.url).pathname;
const server = await createServer({
  root,
  configFile: `${root}vite.config.ts`,
  logLevel: "error",
  server: { port: 0, open: false },
});
try {
  await server.listen();
  const url = server.resolvedUrls?.local[0];
  if (!url) throw new Error("The dev server did not report its address.");
  const rows: unknown[] = [];
  /** The wall-clock time of one request, which fills the object first if it is empty. */
  const request = async (n: number, queries: number, repeats: number) => {
    const start = performance.now();
    const response = await fetch(`${url}?n=${n}&queries=${queries}&repeats=${repeats}`);
    const { packs } = (await response.json()) as { packs: number };
    return { ms: performance.now() - start, packs };
  };
  // One request runs many scans, and the difference of two requests that run a different number
  // of them is the time of the extra scans: what the request itself costs cancels out.
  const perScan = async (n: number, queries: number) => {
    const extra = n >= 50_000 ? 10 : 20;
    const trials: number[] = [];
    for (let trial = 0; trial < 5; trial++) {
      const base = await request(n, queries, 1);
      const more = await request(n, queries, 1 + extra);
      trials.push((more.ms - base.ms) / extra);
    }
    return Number(median(trials).toFixed(1));
  };
  for (const n of sizes) {
    const { packs } = await request(n, 0, 0);
    rows.push({
      vectors: n,
      packs,
      one_query_ms: await perScan(n, 1),
      four_queries_one_pass_ms: await perScan(n, 4),
    });
  }
  console.table(rows);
} finally {
  await server.close();
}

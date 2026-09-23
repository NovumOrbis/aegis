/** Test-only ESM instrumentation: widen the window after lookup, before create. */
const target = "/dist/run-admission.js";
const needle = "const run = createRun(ctx, null, defaultRunConfig(), goal, {";

export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (!url.endsWith(target)) return loaded;
  const source = String(loaded.source);
  if (!source.includes(needle)) throw new Error("run admission race instrumentation anchor missing");
  return {
    ...loaded,
    source: source.replace(needle,
      "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);\n            " + needle),
  };
}

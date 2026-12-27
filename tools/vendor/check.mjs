import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const here = import.meta.dirname;
const zod = join(here, "node_modules/zod");
assert.equal(
  Bun.version,
  "1.4.4",
  "Use Bun 1.4.4 to reproduce the vendored bundle",
);
const built = await Bun.build({
  entrypoints: [join(zod, "index.js")],
  target: "node",
  format: "esm",
  minify: true,
});
if (!built.success || built.outputs.length !== 1)
  throw new AggregateError(built.logs, "Unable to bundle Zod");
for (const [file, bytes] of [
  ["bin/zod.mjs", Buffer.from(await built.outputs[0].arrayBuffer())],
  ["ZOD-LICENSE", readFileSync(join(zod, "LICENSE"))],
]) {
  assert(
    bytes.equals(readFileSync(join(here, "../..", file))),
    "Review vendored " + file,
  );
}
console.log("Reproduced the CLI validator and its license byte for byte.");

/**
 * Load a built Bun bundle under Bun and check that its entry point is an extension factory.
 *
 *   bun scripts/check-bundle.ts [dir]      (default: dist-bun/; `npm run test:bun`)
 *
 * dist-bun/index.js imports the host packages (`@earendil-works/*`, `typebox`), so `dir` must sit
 * where they resolve: inside this repo (dist-bun/, publish/dist-bun/) or under its node_modules/.
 */
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const entry = `${resolve(process.argv[2] ?? fileURLToPath(new URL("../dist-bun/", import.meta.url)))}/index.js`;
const mod = await import(entry);
if (typeof mod.default !== "function") {
  console.error(`${entry}: default export is ${typeof mod.default}, expected the extension factory function`);
  process.exit(1);
}
console.log(`${entry}: default export is a function`);

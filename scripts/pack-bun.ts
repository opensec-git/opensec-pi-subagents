/**
 * Assemble publish/: the folder the Bun build is published to npm from.
 *
 *   bun scripts/pack-bun.ts                (`npm run pack:bun`)
 *
 * Builds the bundle into publish/dist-bun/, loads it (check-bundle.ts), copies the docs, and writes
 * the public package.json with dist-bun/index.js as the Pi entry point and no
 * dependencies or scripts, since the bundle inlines its dependencies and Pi provides the host
 * packages. The version comes from the scoped Node project. This script never publishes.
 */
import { fileURLToPath } from "node:url";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const root = fileURLToPath(new URL("../", import.meta.url));
const out = `${root}publish/`;
const pkg = JSON.parse(readFileSync(`${root}package.json`, "utf8"));
const name = "opensec-pi-subagents";

/** Shipped next to dist-bun/. */
const FILES = ["docs/", "examples/", "README.md", "CHANGELOG.md", "LICENSE", "NOTICE", "SECURITY.md"];

function run(cmd: string[], env: Record<string, string> = {}) {
  const { exitCode } = Bun.spawnSync({ cmd, env: { ...process.env, ...env }, stdout: "inherit", stderr: "inherit" });
  if (exitCode !== 0) process.exit(exitCode ?? 1);
}

rmSync(out, { recursive: true, force: true });
run(["bun", `${root}scripts/build.ts`], { OUTDIR: `${out}dist-bun` });
run(["bun", `${root}scripts/check-bundle.ts`, `${out}dist-bun`]);
for (const file of FILES) cpSync(`${root}${file}`, `${out}${file}`, { recursive: true });

// The bundle inlines these dependencies, so their own LICENSE files won't ship separately.
const licenses = ["croner", "nanoid"].map(id => {
  const license = readFileSync(`${root}node_modules/${id}/LICENSE`, "utf8").trim();
  return `${id}\n\n${license}`;
});
writeFileSync(`${out}NOTICE`, [readFileSync(`${root}NOTICE`, "utf8").trimEnd(), ...licenses].join("\n\n") + "\n");

const published = {
  name,
  version: pkg.version,
  description:
    "OpenSec Subagents for Pi: specialized agents in separate sessions that inherit the parent's model and thinking level. Bun build, for Pi-Bolt.",
  author: pkg.author,
  contributors: pkg.contributors,
  license: pkg.license,
  repository: pkg.repository,
  homepage: pkg.homepage,
  bugs: pkg.bugs,
  publishConfig: { access: "public", registry: "https://registry.npmjs.org" },
  engines: { bun: ">=1.3.0" },
  keywords: ["pi-package", "pi", "pi-extension", "pi-bolt", "bun", "subagent", "agent", "autonomous", "opensec"],
  files: ["dist-bun/", ...FILES],
  // Only Pi itself: `typebox` reaches the bundle through Pi, like the other host packages.
  peerDependencies: Object.fromEntries(
    Object.entries(pkg.peerDependencies).filter(([id]) => id.startsWith("@earendil-works/")),
  ),
  pi: {
    extensions: ["./dist-bun/index.js"],
    video: pkg.pi.video,
    image: pkg.pi.image,
    messages: pkg.pi.messages,
  },
};
writeFileSync(`${out}package.json`, `${JSON.stringify(published, null, 2)}\n`);
console.log(`${out}: ${name}@${pkg.version}, local bundle verified`);

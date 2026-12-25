import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defineConfig, type Options } from "tsup";

type Plugin = NonNullable<Options["esbuildPlugins"]>[number];

/** Bundled packages leave their license files behind, so ship the notices next to the code. */
const thirdPartyLicenses: Plugin = {
  name: "third-party-licenses",
  setup(build) {
    build.onEnd(async ({ metafile }) => {
      const packages = Object.keys(metafile?.inputs ?? {}).flatMap(
        (path) => /^.*node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/.exec(path)?.[0] ?? [],
      );
      const notices = await Promise.all([...new Set(packages)].sort().map(readNotice));
      // tsup writes its own output only after this hook.
      await mkdir("dist", { recursive: true });
      await writeFile("dist/THIRD_PARTY_LICENSES.txt", notices.join(`\n${"-".repeat(80)}\n\n`));
    });
  },
};

async function readNotice(directory: string): Promise<string> {
  const { name, version } = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
  const file = (await readdir(directory)).find((entry) => /^licen[cs]e/i.test(entry));
  if (!file) throw new Error(`${name} is bundled but has no license file to ship.`);
  return `${name}@${version}\n\n${await readFile(join(directory, file), "utf8")}`;
}

// Packages in `dependencies` stay external. Every other import is bundled, which saves each
// command from opening hundreds of small files.
export default defineConfig({
  entry: { cli: "src/cli.ts", "cursor-worker": "src/cursor/worker.ts" },
  format: ["esm"],
  target: "node22",
  outDir: "dist",
  clean: true,
  sourcemap: true,
  dts: false,
  shims: true,
  // Bundled CommonJS packages call require() for Node built-ins.
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
  esbuildPlugins: [thirdPartyLicenses],
  external: ["node:sqlite", "@cursor/sdk"],
});

import { build } from "esbuild";
import { mkdir, readFile, writeFile, realpath, readdir } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
const root = dirname(dirname(fileURLToPath(import.meta.url)));
process.chdir(root);
await mkdir("dist", { recursive: true });
const meta = JSON.parse(await readFile("package.json", "utf8"));
// Log only error identifiers declared by the product. Never copy exception
// messages, plug-in supplied strings, or arbitrary caller data into history.
const codes = new Set();
for (const dir of ["src", "native"]) {
  for (const file of (await readdir(dir)).sort()) {
    if (!/\.(ts|swift)$/.test(file)) continue;
    const source = await readFile(join(dir, file), "utf8");
    for (const [, code] of source.matchAll(
      /(?:\b[Pp]roblem\(|\bcode:|"code":|\bkill\(|\binvalid\()\s*"([a-z][a-z0-9_]{0,63})"/g,
    ))
      codes.add(code);
  }
}
const { metafile } = await build({
  entryPoints: ["src/main.ts"],
  outfile: "dist/main.mjs",
  platform: "node",
  target: "node22.13",
  format: "esm",
  bundle: true,
  metafile: true,
  legalComments: "eof",
  define: {
    __PILOT_VERSION__: JSON.stringify(meta.version),
    __PILOT_DIAGNOSTIC_CODES__: JSON.stringify([...codes].sort()),
    __LISTENING_ROOM__: JSON.stringify(await readFile("scripts/listening.html", "utf8")),
    __SCRIPTER__: JSON.stringify(await readFile("assets/PilotTargets.js", "utf8")),
  },
  banner: {
    js: '#!/usr/bin/env node\nimport {createRequire as __cr} from "node:module";const require=__cr(import.meta.url);',
  },
});
const deps = new Set();
for (const file of Object.keys(metafile.inputs)) {
  if (!file.includes("node_modules/")) continue;
  let base = dirname(await realpath(file));
  while (base !== root && base !== dirname(base)) {
    try {
      const p = JSON.parse(await readFile(join(base, "package.json"), "utf8"));
      if (p.name && p.version) {
        deps.add(relative(root, base));
        break;
      }
    } catch {}
    base = dirname(base);
  }
}
const notices = [];
for (const base of Array.from(deps).sort()) {
  const info = JSON.parse(await readFile(join(base, "package.json"), "utf8"));
  let notice;
  for (const fname of [
    "LICENSE",
    "LICENSE.txt",
    "LICENSE.md",
    "LICENCE",
    "COPYING",
    "license",
    "LICENSE-MIT",
    "MIT-LICENSE.txt",
    "LICENSE.MIT",
  ]) {
    try {
      notice = await readFile(join(base, fname), "utf8");
      break;
    } catch {}
  }
  if (!notice) console.warn("Check license:", base, info.license);
  notices.push(
    [
      info.name + " " + info.version + " (" + info.license + ")",
      notice ?? JSON.stringify({ license: info.license, author: info.author, repository: info.repository }),
    ].join("\n\n"),
  );
}
await writeFile("dist/THIRD-PARTY.txt", notices.join("\n\n----------------------------------------\n\n"));

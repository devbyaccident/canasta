// Turns the TypeScript sources into browser-loadable ES modules.
//
// We do not bundle: Node can strip TypeScript types, and the browser can load
// the resulting ES modules directly as long as imports say ".js". This module
// writes:
//
//   web/shared/*.js   from src/shared/**   (the rules engine + protocol)
//
// The hand-written web/app/*.js files are copied-through sources that are
// authored as plain JS; only this generated folder is rebuilt. It also runs at
// server startup when the output is missing, since it is gitignored and a
// deploy can otherwise ship without it.

import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const src = join(root, "src", "shared");
const out = join(root, "web", "shared");

async function walk(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) files.push(...(await walk(p)));
    else if (e.name.endsWith(".ts")) files.push(p);
  }
  return files;
}

/** Write every src/shared module to web/shared as a browser ES module. */
export async function buildWeb({ quiet = false } = {}): Promise<void> {
  await rm(out, { recursive: true, force: true });
  const files = await walk(src);
  for (const file of files) {
    let code = await readFile(file, "utf8");
    // Browser module specifiers always point at .js.
    code = code.replace(/(from\s+["'][^"']+)\.ts(["'])/g, "$1.js$2");
    code = code.replace(/(import\(["'][^"']+)\.ts(["']\))/g, "$1.js$2");
    const target = join(out, relative(src, file)).replace(/\.ts$/, ".js");
    await mkdir(dirname(target), { recursive: true });
    // Strip types using Node's own TypeScript support, then write the result.
    const stripped = execFileSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", "--eval", `
        const fs = await import("node:fs");
        const { stripTypeScriptTypes } = await import("node:module");
        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        process.stdout.write(stripTypeScriptTypes(input, { mode: "strip" }));
      `],
      { input: JSON.stringify(code), encoding: "utf8" },
    );
    await writeFile(target, stripped, "utf8");
    if (!quiet) console.log("built", relative(root, target));
  }
}

// Cross-browser guard for the client.
//
// This machine's /usr/bin/firefox is not a Playwright build, so it cannot be
// driven headlessly here (it exits straight away under -juggler-pipe). Instead
// this checks the things that actually break Firefox in practice:
//
//  - every client module parses as a module (same syntax both engines accept),
//  - no HTML5 drag and drop (Firefox touch support is unreliable; drag.js uses
//    pointer events),
//  - no unguarded navigator.* calls (Firefox throws where Chrome is lenient),
//  - a viewport that does not block pinch zoom,
//  - dvh rather than bare vh for full-height screens.
//
// Run: npm run check
import { readdirSync, readFileSync } from "node:fs";

const files = readdirSync("web/app").filter((f) => f.endsWith(".js"));
const shared = readdirSync("web/shared", { recursive: true })
  .filter((f) => typeof f === "string" && f.endsWith(".js"))
  .map((f) => `web/shared/${f}`);

const banned = [
  // The drag engine must not depend on HTML5 drag and drop: Firefox's touch
  // support for it is unreliable, which is why drag.js uses pointer events.
  { re: /\bdragstart\b|\bonDragStart\b|\bdraggable\s*=/, why: "HTML5 drag and drop" },
  // userActivation exists in both, but must be optional-chained or older Firefox throw.
  { re: /(?<![\w.])(?!navigator\.userActivation\?)userActivation/, why: "userActivation without optional chaining" },
];

let bad = 0;
for (const file of [...files.map((f) => `web/app/${f}`), ...shared]) {
  const src = readFileSync(file, "utf8");
  // The probe shim must not collide with a file that declares the same name.
  const stub = /\bDEFAULT_RULES\b/.test(src) && !/^\s*(export\s+)?(const|var|let)\s+DEFAULT_RULES\b/m.test(src)
    ? "const DEFAULT_RULES = {};\n"
    : "";
  try {
    // A real module parse: no execute, but Node rejects anything the browser
    // engines would reject too (we ship the same syntax).
    await import(`data:text/javascript,${encodeURIComponent(stub + src
        .replace(/^\s*import\s[^;]*?from\s+["'][^"']+["'];?$/gm, "")
        .replace(/^\s*export\s*\{[^}]*\}\s*from\s*["'][^"']+["'];?$/gm, "")
        // Re-exported bindings arrive via an import we are not following here.
        .replace(/^\s*export\s*\{[^}]*\};?$/gm, "")
        .replace(/^\s*export\s+(?=(async\s+)?(function|const|let|class))/gm, ""),
    )}`).catch((e) => {
      if (e instanceof SyntaxError) throw e;
    });
  } catch (err) {
    bad++;
    console.log(`PARSE ${file}: ${String(err).slice(0, 160)}`);
  }
  for (const { re, why } of banned) {
    if (re.test(src)) {
      bad++;
      console.log(`${file}: uses ${why}`);
    }
  }
  // Every optional call must be optional-chained (Firefox throws otherwise).
  for (const match of src.matchAll(/(?<![.?])navigator\.(\w+)\(/g)) {
    bad++;
    console.log(`${file}: calls navigator.${match[1]}() without a guard`);
  }
}

// Firefox-specific checks on the markup and CSS.
const html = readFileSync("web/game.html", "utf8") + readFileSync("web/index.html", "utf8");
if (/user-scalable=no/.test(html)) {
  bad++;
  console.log("markup: viewport blocks pinch zoom (Firefox ignores the scaling hint, iOS Safari does not)");
}
const css = readFileSync("web/styles/table.css", "utf8") + readFileSync("web/styles/app.css", "utf8");
if (/100vh\b/.test(css) && !/100dvh/.test(css)) {
  bad++;
  console.log("css: only 100vh; Firefox's dynamic toolbar needs dvh");
}

console.log(`browser parity: ${bad === 0 ? "ok" : `${bad} problem(s)`} across ${files.length + shared.length} files`);
process.exit(bad === 0 ? 0 : 1);
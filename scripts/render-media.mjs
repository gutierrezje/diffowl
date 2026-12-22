// Render docs/og-image.png and docs/demo.gif.
//
// Run by hand and commit the output; nothing in the build calls this:
//
//     node scripts/render-media.mjs
//
// Needs Google Chrome (set CHROME to override the path) and ffmpeg. Edit the
// transcript in scripts/demo-transcript.json to change the demo.

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const chrome =
  process.env["CHROME"] ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const fonts = pathToFileURL(join(root, "docs/fonts")).href;
const work = await mkdtemp(join(tmpdir(), "diffowl-media-"));

const DEMO = { width: 880, height: 450, scale: 2 };
const RENDERS_AT_ONCE = 6;

async function renderOgImage() {
  const body = `
    <main class="og">
      <pre class="owl">  ,___,
  (0,0)
  /)__)
  -"-"-</pre>
      <h1>Your agent wrote it.<br /><strong>DiffOwl reviews it.</strong></h1>
      <p>A second reviewer for agent-written code.<br />It remembers what you decided.</p>
      <code>npm install -g diffowl</code>
    </main>`;
  await screenshot("og", body, { width: 1200, height: 630, scale: 1 }, "docs/og-image.png");
}

async function renderDemo() {
  const scenes = JSON.parse(await readFile(join(root, "scripts/demo-transcript.json"), "utf8"));
  const frames = scenes.flatMap(sceneFrames);
  const paths = frames.map((_, index) => join(work, `frame-${index}.png`));

  for (let start = 0; start < frames.length; start += RENDERS_AT_ONCE) {
    const batch = frames.slice(start, start + RENDERS_AT_ONCE);
    // Let every Chrome exit before a failure removes the directory they share.
    const results = await Promise.allSettled(
      batch.map((frame, offset) =>
        screenshot(`frame-${start + offset}`, frame.html, DEMO, paths[start + offset]),
      ),
    );
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  // ffmpeg resolves these names from the list's own directory. It ignores the last
  // duration unless the last file is listed twice.
  const list = frames.map((frame, i) => `file 'frame-${i}.png'\nduration ${frame.seconds}`);
  const listPath = join(work, "frames.txt");
  await writeFile(listPath, `${[...list, `file 'frame-${frames.length - 1}.png'`].join("\n")}\n`);
  await run("ffmpeg", [
    "-y",
    "-loglevel",
    "error",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    listPath,
    "-vf",
    "split[a][b];[a]palettegen=max_colors=48:stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle",
    "-fps_mode",
    "vfr",
    "-loop",
    "0",
    join(root, "docs/demo.gif"),
  ]);
}

/** A scene starts on a cleared screen. Its steps type a command, then show the output. */
function sceneFrames({ caption, steps }) {
  const frames = [];
  let shown = "";
  for (const { command, output, seconds } of steps) {
    for (let typed = 0; typed < command.length; typed += 8) {
      frames.push(frame(caption, shown + prompt(command.slice(0, typed), true), 0.08));
    }
    frames.push(frame(caption, shown + prompt(command, true), 0.5));
    shown += prompt(command, false) + output.map(outputLine).join("");
    frames.push(frame(caption, shown, seconds));
  }
  return frames;
}

function frame(caption, screen, seconds) {
  const html = `
    <main class="term">
      <div class="bar"><i></i><i></i><i></i><span>~/your-repo</span></div>
      <div class="screen">${screen}</div>
      <footer>${escapeHtml(caption)}</footer>
    </main>`;
  return { html, seconds };
}

function prompt(text, cursor) {
  return `<div><span class="dim">$</span> <b>${escapeHtml(text)}</b>${cursor ? '<span class="cursor"></span>' : ""}</div>`;
}

/** Output lines are plain strings, or [style, text] for a colored line. */
function outputLine(line) {
  const [style, text] = Array.isArray(line) ? line : ["out", line];
  return `<div class="${style}">${escapeHtml(text) || "&nbsp;"}</div>`;
}

function escapeHtml(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

async function screenshot(name, body, { width, height, scale }, output) {
  const page = join(work, `${name}.html`);
  await writeFile(page, `<!doctype html><meta charset="utf-8"><style>${CSS}</style>${body}`);
  await run(chrome, [
    "--headless",
    "--disable-gpu",
    "--hide-scrollbars",
    "--allow-file-access-from-files",
    `--user-data-dir=${join(work, `profile-${name}`)}`,
    `--force-device-scale-factor=${scale}`,
    `--window-size=${width},${height}`,
    `--screenshot=${resolve(root, output)}`,
    pathToFileURL(page).href,
  ]);
}

// Colors and type match docs/index.html.
const CSS = `
  @font-face { font-family: Inter; font-weight: 400 700; src: url("${fonts}/inter-core.woff2"); }
  @font-face { font-family: "Space Mono"; font-weight: 400; src: url("${fonts}/mono-400-core.woff2"); }
  @font-face { font-family: "Space Mono"; font-weight: 700; src: url("${fonts}/mono-700-core.woff2"); }
  * { margin: 0; box-sizing: border-box; }
  body { background: #030406; color: #fff; overflow: hidden; -webkit-font-smoothing: antialiased; }

  .og { width: 1200px; height: 630px; padding: 72px 88px; font-family: Inter; position: relative; }
  .og h1 { font-size: 84px; line-height: 1.08; letter-spacing: -0.025em; color: #a1a1aa; }
  .og h1 strong { color: #fff; }
  .og p { margin-top: 32px; font-size: 34px; line-height: 1.4; color: #a1a1aa; }
  .og code { position: absolute; left: 88px; bottom: 72px; padding: 16px 26px; font: 26px "Space Mono";
    border: 1px solid #3f3f46; border-radius: 12px; }
  .og .owl { position: absolute; right: 88px; bottom: 72px; font: 56px/1 "Space Mono"; }

  .term { width: 880px; height: 450px; display: flex; flex-direction: column; font-family: Menlo, monospace; }
  .bar { display: flex; align-items: center; gap: 7px; padding: 12px 18px; border-bottom: 1px solid #27272a; }
  .bar i { width: 11px; height: 11px; border: 1px solid #52525b; border-radius: 50%; }
  .bar span { margin-left: auto; font-size: 13px; color: #71717a; }
  .screen { flex: 1; padding: 16px 20px; font-size: 13.5px; line-height: 1.7; white-space: pre; }
  .out, .dim { color: #a1a1aa; }
  .error { color: #f87171; }
  .warn { color: #fbbf24; }
  .good { color: #4ade80; }
  .cursor { display: inline-block; width: 9px; height: 17px; vertical-align: -3px; background: #fff; }
  footer { padding: 14px 20px; border-top: 1px solid #27272a; font: 600 17px Inter; }
`;

try {
  await renderOgImage();
  await renderDemo();
} finally {
  await rm(work, { recursive: true, force: true });
}

#!/usr/bin/env node
/**
 * Records the README images from `gonequiet --demo`: a simulated n8n, so no real
 * workflow names or data end up in the repo.
 *
 *   npm run build && node scripts/readme-images.mjs
 *
 * Writes docs/demo.gif, docs/page-quiet.png and docs/page-mixed-dark.png.
 * Needs Google Chrome (headless screenshots) and ffmpeg. Takes about 4 minutes,
 * because the demo plays its story in real time.
 */
import { spawn, execFile } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

const run = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, '.e2e', 'readme');
const DOCS = join(ROOT, 'docs');
const PORT = 8399;
const PAGE = `http://127.0.0.1:${PORT}`;
const TZ = 'Europe/Berlin';
const CHROME = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => existsSync(p));
if (!CHROME) throw new Error('Google Chrome or Chromium is needed for the screenshots.');

rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, 'frames'), { recursive: true });

const env = { PATH: process.env.PATH, TZ, GQ_PORT: String(PORT), GQ_TIMEZONE: TZ };
const demo = spawn(process.execPath, [join(ROOT, 'dist', 'src', 'cli.js'), '--demo'], { env, stdio: 'ignore' });
const startedAt = Date.now();
const elapsed = () => (Date.now() - startedAt) / 1000;
process.on('exit', () => demo.kill());

async function shot(file, theme, width, height, scale) {
  await run(
    CHROME,
    ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${join(OUT, 'chrome-profile')}`, `--force-device-scale-factor=${scale}`, `--window-size=${width},${height}`, '--virtual-time-budget=1500', `--screenshot=${file}`, `${PAGE}/?theme=${theme}`],
    { timeout: 40_000, env },
  );
}

for (let i = 0; i < 50; i++) {
  if (await fetch(`${PAGE}/healthz`).then((r) => r.ok, () => false)) break;
  await sleep(200);
}

// One frame every 8 seconds for the first 216 seconds of the demo's 6-minute story: all on time, then one
// workflow stops firing (about 90 s), one starts failing (about 125 s) and one returns nothing (about 155 s).
const keys = [
  { at: 104, file: join(DOCS, 'page-quiet.png'), theme: 'light' },
  { at: 176, file: join(DOCS, 'page-mixed-dark.png'), theme: 'dark' },
];
let n = 0;
for (let t = 4; t <= 216; t += 8) {
  await sleep(Math.max(0, (t - elapsed()) * 1000));
  await shot(join(OUT, 'frames', `frame-${String(++n).padStart(3, '0')}.png`), 'light', 1100, 1000, 1);
  for (const k of keys.filter((k) => !k.done && elapsed() >= k.at)) {
    await shot(k.file, k.theme, 1280, 1640, 1.5);
    k.done = true;
  }
  console.log(`frame ${n} at ${Math.round(elapsed())} s`);
}
demo.kill();

await run('ffmpeg', [
  '-y', '-loglevel', 'error', '-framerate', '1/0.6', '-i', join(OUT, 'frames', 'frame-%03d.png'),
  '-vf', 'scale=780:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4',
  '-loop', '0', join(DOCS, 'demo.gif'),
]);
console.log(`wrote docs/demo.gif (${n} frames), docs/page-quiet.png, docs/page-mixed-dark.png`);

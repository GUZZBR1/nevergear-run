// Serves the MediaPipe runtime locally and checks the committed models against their checksums.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const source = new URL('node_modules/@mediapipe/tasks-vision/wasm/', root);
const target = new URL('public/mediapipe/wasm/', root);
await mkdir(target, { recursive: true });
// Only the classic runtime is copied because createPoseLandmarker runs on the main window
// thread (useModule = false); vision_wasm_module_internal.* is only for module WebWorkers.
for (const file of ['vision_wasm_internal.js', 'vision_wasm_internal.wasm'])
  await copyFile(new URL(file, source), new URL(file, target));

const models = new URL('public/mediapipe/models/', root);
for (const rawLine of (await readFile(new URL('SHA256SUMS', models), 'utf8')).split(/\r?\n/)) {
  const line = rawLine.trim();
  if (!line || line.startsWith('#')) continue;
  const [expected, file] = line.split(/\s+/);
  if (!expected || !file) throw new Error(`Invalid SHA256SUMS line: ${line}`);
  const actual = createHash('sha256').update(await readFile(new URL(file, models))).digest('hex');
  if (actual !== expected) throw new Error(`Checksum mismatch: ${file}`);
}

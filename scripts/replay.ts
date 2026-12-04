// Runs the detector over recorded landmarks: npm run replay -- file.json [file.json ...]
import { readFileSync } from 'node:fs';
import type { PoseSnapshot } from '../src/detector/types.ts';
import { RunPipeline } from '../src/pipeline.ts';

for (const file of process.argv.slice(2)) {
  const { frames, label } = JSON.parse(readFileSync(file, 'utf8')) as {
    label?: string;
    frames: { snapshot: PoseSnapshot }[];
  };
  const pipeline = new RunPipeline();
  const count = { still: 0, walk: 0, run: 0 };
  let jumps = 0;
  let lost = 0;
  for (const { snapshot } of frames) {
    const { controls, locomotion, events } = pipeline.update(snapshot);
    if (controls.trackingState === 'lost') lost += 1;
    else count[locomotion.gait] += 1;
    jumps += events.filter((event) => event.type === 'jump').length;
  }
  const percent = (n: number, total: number) => `${((100 * n) / Math.max(1, total)).toFixed(0)}%`;
  // Gait shares are over tracked frames only; a frame with no player is not standing still.
  const share = (n: number) => percent(n, frames.length - lost);
  console.log(
    `${file.split('/').pop()}${label ? ` [${label}]` : ''}: ${frames.length} quadros | sem rastreio ${percent(lost, frames.length)} | com rastreio: ` +
      `parado ${share(count.still)} | andando ${share(count.walk)} | correndo ${share(count.run)} | pulos ${jumps}`,
  );
}

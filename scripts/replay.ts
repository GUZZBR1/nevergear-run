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
  for (const { snapshot } of frames) {
    const { locomotion, events } = pipeline.update(snapshot);
    count[locomotion.gait] += 1;
    jumps += events.filter((event) => event.type === 'jump').length;
  }
  const share = (n: number) => `${((100 * n) / Math.max(1, frames.length)).toFixed(0)}%`;
  console.log(
    `${file.split('/').pop()}${label ? ` [${label}]` : ''}: ${frames.length} quadros | ` +
      `parado ${share(count.still)} | andando ${share(count.walk)} | correndo ${share(count.run)} | pulos ${jumps}`,
  );
}

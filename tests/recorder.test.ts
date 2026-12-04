import { describe, expect, it } from 'vitest';
import { Recorder } from '../src/recorder.ts';
import { pose } from './fixtures/syntheticPose.ts';

const frames = async (file: Blob) => JSON.parse(await file.text()).frames as { snapshot: { timestampMs: number } }[];

describe('Recorder', () => {
  it('writes one file in the replay format across several batches', async () => {
    const recorder = new Recorder('andando');
    for (let t = 0; t < 700; t += 1) expect(recorder.push(pose(t))).toBeUndefined();
    const file = recorder.take()!;
    expect(JSON.parse(await file.text()).label).toBe('andando');
    expect((await frames(file)).map((f) => f.snapshot.timestampMs)).toEqual([...Array(700).keys()]);
    expect(recorder.take()).toBeUndefined();
  });

  it('hands out full parts that together hold every frame', async () => {
    const recorder = new Recorder('correndo', 50_000);
    const files: Blob[] = [];
    for (let t = 0; t < 100; t += 1) {
      const part = recorder.push(pose(t));
      if (part) files.push(part);
    }
    const rest = recorder.take();
    if (rest) files.push(rest);
    expect(files.length).toBeGreaterThan(2);
    const all = (await Promise.all(files.map(frames))).flat();
    expect(all.map((f) => f.snapshot.timestampMs)).toEqual([...Array(100).keys()]);
  });
});

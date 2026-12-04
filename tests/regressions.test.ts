import { describe, expect, it } from 'vitest';
import { WalkDetector } from '../src/detector/walk.ts';
import { RunPipeline } from '../src/pipeline.ts';
import { pose, poseWithHipBounce } from './fixtures/syntheticPose.ts';

type Frame = ReturnType<typeof pose>;
/** A run seen only in the knees, with a hop at 5 s; the legs rest from `stopAt` on. */
function kneeRunWithJump(t: number, stopAt = Number.POSITIVE_INFINITY) {
  const jumping = t > 5000 && t < 5500;
  const lift = jumping || t >= stopAt ? 0 : 0.12 * Math.sin((2 * Math.PI * t) / 800);
  const rise = jumping ? 0.12 * Math.sin((Math.PI * (t - 5000)) / 500) : 0;
  const base = pose(t, { kneeLeft: Math.max(0, lift), kneeRight: Math.max(0, -lift) });
  return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.1 - rise })) };
}

function drive(frame: (time: number) => Frame, until: number) {
  const pipeline = new RunPipeline();
  const results = [];
  for (let time = 0; time <= until; time += 33) results.push({ time, ...pipeline.update(frame(time)) });
  return results;
}

describe('brisk walking after a run', () => {
  it('leaves the run state when only walking remains, even above the exit cadence', () => {
    const cycle = 120_000 / 135;
    const results = drive((t) => {
      const sway = 0.1 * 0.14 * Math.sin((2 * Math.PI * t) / cycle);
      const bounce = t < 6000 ? 0.012 * Math.sin((2 * Math.PI * t * 175) / 60_000) : 0;
      return poseWithHipBounce(t, bounce, undefined, sway);
    }, 20_000);
    expect(results.some((r) => r.time < 6000 && r.locomotion.gait === 'run')).toBe(true);
    expect(results.filter((r) => r.time > 14_000).map((r) => r.locomotion.gait)).not.toContain('run');
  });
});

describe('jump in a run seen only in the knees', () => {
  it('keeps running through the jump and the landing', () => {
    const results = drive((t) => kneeRunWithJump(t), 9000);
    expect(results.some((r) => r.events.some((e) => e.type === 'jump'))).toBe(true);
    const after = results.filter((r) => r.time > 4000);
    expect(after.filter((r) => r.locomotion.gait !== 'run').map((r) => r.time)).toEqual([]);
  });

  it('still stops when the legs rest after the landing', () => {
    const results = drive((t) => kneeRunWithJump(t, 5000), 12_000);
    expect(results.filter((r) => r.time > 9000).every((r) => r.controls.sprintSpeed01 === 0)).toBe(true);
  });
});

describe('walking with a flickering head', () => {
  it.each([0.7, 0.4, 'flicker'] as const)('registers steady sway with head confidence %s', (head) => {
    let n = 0;
    const results = drive((t) => {
      const base = pose(t, { shiftUserRightSw: 0.1 * Math.sin((2 * Math.PI * t) / 1100) });
      const c = head === 'flicker' ? (n++ % 6 < 3 ? 0.4 : 0.6) : head;
      return { ...base, landmarks: base.landmarks.map((p, i) => (i === 0 ? { ...p, visibility: c, presence: c } : p)) };
    }, 6000);
    expect(results.filter((r) => r.time > 3500).every((r) => r.locomotion.gait === 'walk')).toBe(true);
  });

  it('still rejects a bouncing head', () => {
    const detector = new WalkDetector();
    let out = detector.update(0, 0.5, 0.3, 0.14);
    for (let t = 33; t <= 6000; t += 33)
      out = detector.update(t, 0.5 + 0.018 * Math.sin((2 * Math.PI * t) / 1100), 0.3 + 0.02 * Math.sin(t / 60), 0.14);
    expect(out.walking).toBe(false);
  });
});

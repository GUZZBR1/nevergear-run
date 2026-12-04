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

describe('a run followed by hops', () => {
  it('does not let one carried-over run justify the next hop', () => {
    const results = drive((t) => {
      if (t < 5000) return kneeRunWithJump(t);
      const since = (t - 5000) % 800;
      const rise = since < 500 ? 0.12 * Math.sin((Math.PI * since) / 500) : 0;
      const base = pose(t);
      return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.1 - rise })) };
    }, 18_000);
    expect(results.flatMap((r) => r.events).filter((e) => e.type === 'jump').length).toBeGreaterThan(5);
    expect(results.filter((r) => r.time > 9000 && r.controls.sprintSpeed01 > 0).map((r) => r.time)).toEqual([]);
  });

  it('does not hand the pace from before a jump to a later run', () => {
    const results = drive((t) => {
      // A fast run seen in the knees, a hop, a long rest, then a slow run seen in the shoulders.
      if (t < 5000) {
        const lift = 0.12 * Math.sin((2 * Math.PI * t) / 480);
        const base = pose(t, { kneeLeft: Math.max(0, lift), kneeRight: Math.max(0, -lift) });
        return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.1 })) };
      }
      if (t < 5500) return poseWithHipBounce(t, 0.1 - 0.12 * Math.sin((Math.PI * (t - 5000)) / 500));
      const bounce = t < 11_000 ? 0 : 0.016 * Math.sin((2 * Math.PI * t * 135) / 60_000);
      return poseWithHipBounce(t, 0.1 + bounce);
    }, 16_000);
    expect(results.some((r) => r.events.some((e) => e.type === 'jump'))).toBe(true);
    expect(Math.max(...results.filter((r) => r.time < 5000).map((r) => r.controls.cadenceSpm))).toBeGreaterThan(220);
    const resumed = results.filter((r) => r.time > 11_000);
    expect(resumed.some((r) => r.controls.sprintSpeed01 > 0)).toBe(true);
    expect(Math.max(...resumed.map((r) => r.controls.cadenceSpm))).toBeLessThan(190);
  });
});

/** Knee run with a hop at each of `jumps`; the legs keep alternating between hops. */
function kneeRunWithHops(t: number, jumps: readonly number[], cycle: number) {
  const start = jumps.find((at) => t > at && t < at + 500);
  const lift = start === undefined ? 0.12 * Math.sin((2 * Math.PI * t) / cycle) : 0;
  const rise = start === undefined ? 0 : 0.12 * Math.sin((Math.PI * (t - start)) / 500);
  const base = pose(t, { kneeLeft: Math.max(0, lift), kneeRight: Math.max(0, -lift) });
  return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.1 - rise })) };
}

describe('jumps in a knee run under imperfect conditions', () => {
  it.each([5247, 5379, 5511, 5676])('survives losing the pose frame at %i ms, in the air', (dropped) => {
    const results = drive((t) => {
      const frame = kneeRunWithJump(t);
      return t === dropped ? { ...frame, landmarks: [], worldLandmarks: [] } : frame;
    }, 9000);
    expect(results.filter((r) => r.time > 4000 && r.controls.sprintSpeed01 === 0).map((r) => r.time)).toEqual([]);
  });

  it.each([
    [480, 1100],
    [480, 1300],
    [800, 1300],
  ])('keeps running through repeated hops with steps between (cycle %i ms, every %i ms)', (cycle, every) => {
    const jumps = [0, 1, 2, 3].map((n) => 5000 + n * every);
    const results = drive((t) => kneeRunWithHops(t, jumps, cycle), 12_000);
    expect(results.flatMap((r) => r.events).filter((e) => e.type === 'jump').length).toBeGreaterThanOrEqual(3);
    expect(results.filter((r) => r.time > 4000 && r.controls.sprintSpeed01 === 0).map((r) => r.time)).toEqual([]);
  });

  it('does not let airborne knee switches during ascent prolong a run across repeated hops', () => {
    const results = drive((t) => {
      if (t < 5000) return kneeRunWithJump(t);
      const since = (t - 5000) % 1100;
      const rise = since < 500 ? 0.12 * Math.sin((Math.PI * since) / 500) : 0;
      const kneeLeft = since >= 25 && since <= 95 ? 0.12 : 0;
      const kneeRight = since > 95 && since <= 165 ? 0.12 : 0;
      const base = pose(t, { kneeLeft, kneeRight });
      return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.1 - rise })) };
    }, 18_000);
    expect(results.flatMap((r) => r.events).filter((e) => e.type === 'jump').length).toBeGreaterThan(5);
    expect(results.filter((r) => r.time > 9000 && r.controls.sprintSpeed01 > 0).map((r) => r.time)).toEqual([]);
  });
});

describe('hops after landing with one knee held up', () => {
  it('does not count a knee that never alternates as strides', () => {
    const results = drive((t) => {
      if (t < 5000) return kneeRunWithJump(t);
      const since = (t - 5000) % 1100;
      const rise = since < 500 ? 0.12 * Math.sin((Math.PI * since) / 500) : 0;
      const base = pose(t, { kneeLeft: since < 500 ? 0 : 0.12 });
      return { ...base, landmarks: base.landmarks.map((p) => ({ ...p, y: p.y + 0.1 - rise })) };
    }, 18_000);
    expect(results.filter((r) => r.time > 10_000 && r.controls.sprintSpeed01 > 0).map((r) => r.time)).toEqual([]);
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

import { describe, expect, it } from 'vitest';
import { cadenceHarness } from './fixtures/torsoHarness.ts';
import { pose, poseWithHipBounce } from './fixtures/syntheticPose.ts';

function feedVertical(spm: number, seconds = 5) {
  const { feed } = cadenceHarness();
  const hz = spm / 60;
  const results = [];
  for (let t = 0; t <= seconds * 1000; t += 33) {
    results.push(feed(poseWithHipBounce(t, 0.016 * Math.sin((2 * Math.PI * hz * t) / 1000))));
  }
  return results;
}

describe('cadence evidence surfaced for locomotion analysis', () => {
  it('marks lateral walking evidence without opening the running verdict', () => {
    const { feed } = cadenceHarness();
    const results = [];
    for (let t = 0; t <= 6000; t += 33) {
      const stepHz = 110 / 60;
      const strideHz = stepHz / 2;
      const sway = 0.018 * Math.sin((2 * Math.PI * strideHz * t) / 1000);
      results.push(feed(poseWithHipBounce(t, 0.0015 * Math.sin((2 * Math.PI * stepHz * t) / 1000), undefined, sway)));
    }
    expect(results.some((r) => r.evidence.walking)).toBe(true);
    expect(results.at(-1)!.running).toBe(false);
  });

  it('marks periodic evidence for a centered running cadence', () => {
    const results = feedVertical(170);
    expect(results.some((r) => r.running)).toBe(true);
    expect(results.at(-1)!.evidence.periodic).toBe(true);
    expect(results.at(-1)!.evidence.lastStrideAtMs).toBeGreaterThan(0);
  });

  it('marks knee evidence for confident alternating knees', () => {
    const { feed } = cadenceHarness();
    const results = [];
    for (let t = 0; t <= 5000; t += 33) {
      const lift = 0.16 * Math.sin((2 * Math.PI * 1.4 * t) / 1000);
      results.push(feed(pose(t, { kneeLeft: Math.max(0, lift), kneeRight: Math.max(0, -lift) })));
    }
    expect(results.some((r) => r.evidence.knee)).toBe(true);
  });

  it('clears lateralActive across jumps and tracking dropouts', () => {
    const { tracker, feed } = cadenceHarness();
    for (let t = 0; t <= 3000; t += 33) {
      feed(pose(t, { shiftUserRightSw: 0.1 * Math.sin((2 * Math.PI * t) / 1100) }));
    }
    expect(tracker.update(undefined, 3500, true).evidence.lateral).toBe(false);
    expect(tracker.update(undefined, 4100, false).evidence.lateral).toBe(false);
    expect(feed(pose(4133)).evidence.lateral).toBe(false);
  });

  it('uses infinite sentinels before evidence and finite times after steps', () => {
    const results = feedVertical(170);
    expect(results[0]!.evidence.lastStepAtMs).toBe(Number.NEGATIVE_INFINITY);
    expect(results.some((r) => Number.isFinite(r.evidence.lastStepAtMs))).toBe(true);
  });
});

import { describe, expect, it } from 'vitest';
import { RunPipeline } from '../src/pipeline.ts';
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

  it('masks lateral evidence on a single dropout without dropping a gliding run in the hysteresis band', () => {
    // Low vertical bounce (0.009 image amplitude) + lateral sway latched above entry (0.012 -> ~0.061 sw)
    // then held between exit (0.036 sw) and entry (0.042 sw) (0.008 -> ~0.040 sw).
    const frameAt = (t: number) => {
      const bounce = 0.009 * Math.sin((2 * Math.PI * t) / 400);
      const swayAmp = t < 4000 ? 0.012 : 0.008;
      const sway = swayAmp * Math.sin((2 * Math.PI * t) / 500);
      return poseWithHipBounce(t, bounce, 0.95, sway);
    };

    // Direct tracker check: missing frame itself reports no lateral evidence, next frame retains latch.
    const { tracker, feed } = cadenceHarness();
    for (let t = 0; t < 6000; t += 25) feed(frameAt(t));
    expect(tracker.update(undefined, 6000, false).evidence.lateral).toBe(false);
    expect(feed(frameAt(6025)).evidence.lateral).toBe(true);

    // End-to-end pipeline check: one omitted pose at 6 s stays running at ~150 spm through 8–10 s.
    const steady = new RunPipeline();
    const dropped = new RunPipeline();
    let steadyLateRuns = 0;
    let droppedLateRuns = 0;
    let lastDroppedSpm = 0;
    for (let t = 0; t <= 10_000; t += 25) {
      const frame = frameAt(t);
      const s = steady.update(frame);
      const d = dropped.update(t === 6000 ? { ...frame, landmarks: [], worldLandmarks: [] } : frame);
      if (t >= 8000) {
        if (s.locomotion.gait === 'run') steadyLateRuns += 1;
        if (d.locomotion.gait === 'run') {
          droppedLateRuns += 1;
          lastDroppedSpm = d.controls.cadenceSpm;
        }
      }
    }
    expect(steadyLateRuns).toBeGreaterThan(75);
    expect(droppedLateRuns).toBe(steadyLateRuns);
    expect(lastDroppedSpm).toBeGreaterThan(140);
    expect(lastDroppedSpm).toBeLessThan(160);
  });

  it('uses infinite sentinels before evidence and finite times after steps', () => {
    const results = feedVertical(170);
    expect(results[0]!.evidence.lastStepAtMs).toBe(Number.NEGATIVE_INFINITY);
    expect(results.some((r) => Number.isFinite(r.evidence.lastStepAtMs))).toBe(true);
  });
});

import { describe, expect, it } from 'vitest';
import { RunPipeline } from '../src/pipeline.ts';
import { poseWithHipBounce } from './fixtures/syntheticPose.ts';

function runningFrame(t: number) {
  return poseWithHipBounce(t, 0.016 * Math.sin((2 * Math.PI * 2.5 * t) / 1000));
}

describe('continuous speed in the run pipeline', () => {
  it('exposes cadence and smoothed virtual speed synchronized with pose frames', () => {
    const pipeline = new RunPipeline();
    let result = pipeline.update(runningFrame(0));
    for (let t = 33; t <= 4200; t += 33) result = pipeline.update(runningFrame(t));

    expect(result.continuous.measuredAtMs).toBe(4191);
    expect(result.continuous.periodicity01).toBeGreaterThan(0.55);
    expect(result.continuous.cadenceSpm).toBeGreaterThan(140);
    expect(result.continuous.cadenceSpm).toBeLessThan(160);
    expect(result.continuous.smoothedSpeedMps).toBeGreaterThan(0.8);
  });

  it('keeps braking through missing pose samples instead of treating them as strides', () => {
    const pipeline = new RunPipeline();
    for (let t = 0; t <= 4000; t += 33) pipeline.update(runningFrame(t));
    let result = pipeline.update(runningFrame(4033));
    for (let t = 4066; t <= 4700; t += 33) {
      const frame = runningFrame(t);
      result = pipeline.update({ ...frame, landmarks: [], worldLandmarks: [] });
    }

    expect(result.continuous.speedMps).toBe(0);
    expect(result.continuous.smoothedSpeedMps).toBeLessThan(0.5);
  });
});

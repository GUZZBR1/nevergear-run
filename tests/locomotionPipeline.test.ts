import { describe, expect, it } from 'vitest';
import { RunPipeline } from '../src/pipeline.ts';
import { pose, poseWithHipBounce } from './fixtures/syntheticPose.ts';

function runningFrame(t: number) {
  return poseWithHipBounce(t, 0.016 * Math.sin((2 * Math.PI * 2.5 * t) / 1000));
}

describe('locomotion readings in the action pipeline', () => {
  it('returns a locomotion reading synchronized with the pose frame and sprint cadence', () => {
    const pipeline = new RunPipeline();
    let result = pipeline.update(runningFrame(0));
    for (let t = 33; t <= 3030; t += 33) result = pipeline.update(runningFrame(t));
    expect(result!.locomotion.measuredAtMs).toBe(3003);
    // Locomotion is the fused/smoothed avatar measurement while controls remain the raw torso
    // channel. They are frame-synchronized and physiologically identical, not bit-identical.
    expect(Math.abs(result!.locomotion.cadenceSpm - result!.controls.cadenceSpm)).toBeLessThan(1);
    expect(result!.locomotion.gait).toBe('run');
  });

  it('marks brief missing torso samples as coasting instead of losing the reading', () => {
    const pipeline = new RunPipeline();
    for (let t = 0; t <= 3000; t += 33) pipeline.update(runningFrame(t));
    const missing = pipeline.update(pose(3033, { hiddenLandmarks: [11, 12] }));
    expect(missing.locomotion.measuredAtMs).toBe(2970);
    expect(missing.locomotion.cadenceSpm).toBeGreaterThan(0);
  });

  it('returns to a neutral still reading after reset', () => {
    const pipeline = new RunPipeline();
    for (let t = 0; t <= 3000; t += 33) pipeline.update(runningFrame(t));
    pipeline.reset();
    const result = pipeline.update(pose(3133));
    expect(result.locomotion.gait).toBe('still');
    expect(result.locomotion.intensity01).toBe(0);
  });
});

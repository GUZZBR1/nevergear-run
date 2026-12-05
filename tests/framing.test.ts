import { describe, expect, it } from 'vitest';
import { framingAdvice, HeadWarning, upsideDown } from '../src/detector/framing.ts';
import { RunPipeline } from '../src/pipeline.ts';
import { pose } from './fixtures/syntheticPose.ts';

function goodPose(t = 0) {
  // Default fixture puts nose.y at 0.07 (< MIN_HEADROOM 0.1); shift down slightly for good framing.
  const base = pose(t, { hipRise: -0.25 });
  return {
    ...base,
    landmarks: base.landmarks.map((point, index) => {
      if (index === 11) return { ...point, x: 0.38 };
      if (index === 12) return { ...point, x: 0.62 };
      return point;
    }),
  };
}

describe('framingAdvice', () => {
  it('returns undefined when framing is good', () => {
    expect(framingAdvice(goodPose())).toBeUndefined();
  });

  it('reports every advice token in priority order', () => {
    expect(framingAdvice({ ...goodPose(), landmarks: [] })).toBe('no-body');
    expect(framingAdvice(pose(0, { hiddenLandmarks: [0] }))).toBe('no-body');
    expect(framingAdvice(pose(0, { hiddenLandmarks: [11] }))).toBe('no-body');

    const close = goodPose();
    close.landmarks = close.landmarks.map((p, i) => (i === 11 ? { ...p, x: 0.2 } : i === 12 ? { ...p, x: 0.8 } : p));
    expect(framingAdvice(close)).toBe('too-close');

    // Default pose has nose.y = 0.07 < 0.10.
    expect(framingAdvice(pose(0))).toBe('headroom');

    const far = goodPose();
    far.landmarks = far.landmarks.map((p, i) => (i === 11 ? { ...p, x: 0.46 } : i === 12 ? { ...p, x: 0.54 } : p));
    expect(framingAdvice(far)).toBe('too-far');

    const offCenter = goodPose();
    offCenter.landmarks = offCenter.landmarks.map((p, i) =>
      i === 11 ? { ...p, x: 0.08 } : i === 12 ? { ...p, x: 0.28 } : p,
    );
    expect(framingAdvice(offCenter)).toBe('off-center');
  });

  it('rejects low presence and NaN coordinates/visibility as no-body', () => {
    const lowPresence = goodPose();
    lowPresence.landmarks = lowPresence.landmarks.map((p, i) =>
      i === 11 ? { ...p, visibility: 0.9, presence: 0.2 } : p,
    );
    expect(framingAdvice(lowPresence)).toBe('no-body');

    const nanPose = goodPose();
    nanPose.landmarks = nanPose.landmarks.map((p, i) =>
      i === 0 || i === 11 || i === 12 ? { x: Number.NaN, y: Number.NaN, z: 0, visibility: Number.NaN, presence: 0 } : p,
    );
    expect(framingAdvice(nanPose)).toBe('no-body');

    const croppedHead = goodPose();
    croppedHead.landmarks = croppedHead.landmarks.map((p, i) =>
      i === 0 ? { ...p, y: -0.08, visibility: 0.1, presence: 0.1 } : p,
    );
    expect(framingAdvice(croppedHead)).toBe('headroom');
  });
});

describe('HeadWarning', () => {
  const noseAt = (t: number, y: number, confidence = 0.9) => {
    const base = goodPose(t);
    return {
      ...base,
      landmarks: base.landmarks.map((p, i) => (i === 0 ? { ...p, y, visibility: confidence, presence: confidence } : p)),
    };
  };

  it('waits 1500 ms before showing, uses back margin, retains on empty frames, and resets', () => {
    const warning = new HeadWarning();
    expect(warning.update(noseAt(0, -0.05))).toBe(false);
    expect(warning.update(noseAt(1400, -0.05))).toBe(false);
    expect(warning.update(noseAt(1500, -0.05))).toBe(true);
    // Missing body retains warning while the player may still be clipped above the frame.
    expect(warning.update({ ...goodPose(1700), landmarks: [] })).toBe(true);
    // Just at the edge (0.01 < HEAD_BACK_MARGIN 0.02) stays shown.
    expect(warning.update(noseAt(1800, 0.01))).toBe(true);
    expect(warning.update(noseAt(1900, 0.03))).toBe(false);

    warning.update(noseAt(2000, -0.05));
    warning.update(noseAt(3600, -0.05));
    warning.reset();
    expect(warning.update({ ...goodPose(3700), landmarks: [] })).toBe(false);
  });

  it('warns on low-confidence out-of-frame noses while ignoring NaN and low-confidence in-frame noses', () => {
    const warning = new HeadWarning();
    expect(warning.update(noseAt(0, Number.NaN))).toBe(false);
    expect(warning.update(noseAt(2000, Number.NaN))).toBe(false);
    // Real top-edge head crops receive low visibility from MediaPipe (y < 0, visibility ~0.1).
    expect(warning.update(noseAt(3000, -0.08, 0.1))).toBe(false);
    expect(warning.update(noseAt(4499, -0.08, 0.1))).toBe(false);
    expect(warning.update(noseAt(4500, -0.08, 0.1))).toBe(true);
    // Low-confidence in-frame nose (e.g. occlusion) must not prematurely clear an active warning.
    expect(warning.update(noseAt(4600, 0.05, 0.1))).toBe(true);
    // Confident in-frame nose clears it.
    expect(warning.update(noseAt(4700, 0.05, 0.8))).toBe(false);
  });
});

describe('upsideDown', () => {
  const inverted = (t: number, confidence = 0.9) => {
    const base = pose(t, { confidence });
    return {
      ...base,
      landmarks: base.landmarks.map((p, i) => {
        if (i === 11 || i === 12) return { ...p, y: 0.7 };
        if (i === 23 || i === 24) return { ...p, y: 0.3 };
        return p;
      }),
    };
  };

  it('flags confident inverted skeletons and ignores low confidence or NaN', () => {
    expect(upsideDown(pose(0))).toBe(false);
    expect(upsideDown(inverted(0, 0.9))).toBe(true);
    expect(upsideDown(inverted(0, 0.3))).toBe(false);
    const nanHip = inverted(0);
    nanHip.landmarks = nanHip.landmarks.map((p, i) => (i === 23 ? { ...p, y: Number.NaN } : p));
    expect(upsideDown(nanHip)).toBe(false);
  });

  it('causes RunPipeline to treat inverted frames as empty', () => {
    const pipeline = new RunPipeline();
    expect(pipeline.update(inverted(0)).controls.trackingState).toBe('lost');
  });
});

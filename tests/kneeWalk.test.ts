import { describe, expect, it } from 'vitest';
import { KneeWalkDetector, walkSpeedFromCadence } from '../src/detector/kneeWalk.ts';
import type { Point3 } from '../src/detector/types.ts';

function pose(leftAnkleY: number, rightAnkleY: number, confidence = 0.9): Point3[] {
  const landmarks: Point3[] = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: 0.9 }));
  landmarks[11] = { x: 0.4, y: 0.3, z: 0, visibility: 0.9 };
  landmarks[12] = { x: 0.6, y: 0.3, z: 0, visibility: 0.9 };
  landmarks[25] = { x: 0.45, y: 0.65, z: 0, visibility: confidence };
  landmarks[26] = { x: 0.55, y: 0.65, z: 0, visibility: confidence };
  landmarks[27] = { x: 0.45, y: leftAnkleY, z: 0, visibility: confidence };
  landmarks[28] = { x: 0.55, y: rightAnkleY, z: 0, visibility: confidence };
  return landmarks;
}

describe('KneeWalkDetector', () => {
  it('detects walking in place from alternating ankle lift with still shoulders', () => {
    const detector = new KneeWalkDetector();
    let last = { walking: false, cadenceSpm: 0 };
    // 100 spm = 600 ms per step -> 1.2 s half-period = 0.833 Hz
    for (let t = 0; t <= 2400; t += 33) {
      const lift = 0.04 * Math.sin((2 * Math.PI * t) / 1200);
      last = detector.update(pose(0.85 - lift, 0.85 + lift), t);
    }
    expect(last.walking).toBe(true);
    expect(last.cadenceSpm).toBeGreaterThan(85);
    expect(last.cadenceSpm).toBeLessThan(115);
  });

  it('stays idle when standing still or when both ankles move together', () => {
    const detector = new KneeWalkDetector();
    for (let t = 0; t <= 2000; t += 33) {
      const symmetric = 0.04 * Math.sin((2 * Math.PI * t) / 1000);
      const reading = detector.update(pose(0.85 + symmetric, 0.85 + symmetric), t);
      expect(reading.walking).toBe(false);
      expect(reading.cadenceSpm).toBe(0);
    }
  });

  it('stops walking after stepping pauses past the step timeout', () => {
    const detector = new KneeWalkDetector();
    for (let t = 0; t <= 2000; t += 33) {
      const lift = 0.04 * Math.sin((2 * Math.PI * t) / 1200);
      detector.update(pose(0.85 - lift, 0.85 + lift), t);
    }
    const stopped = detector.update(pose(0.85, 0.85), 3500);
    expect(stopped.walking).toBe(false);
    expect(stopped.cadenceSpm).toBe(0);
  });

  it('maps 100 spm walking cadence to the 1.8 m/s walk animation anchor', () => {
    expect(walkSpeedFromCadence(0)).toBe(0);
    expect(walkSpeedFromCadence(100)).toBeCloseTo(1.8, 2);
  });

  it('detects walking from shoulder-to-elbow width swing even when legs are hidden', () => {
    const detector = new KneeWalkDetector();
    let last = { walking: false, cadenceSpm: 0 };
    for (let t = 0; t <= 2400; t += 33) {
      const swing = 0.03 * Math.sin((2 * Math.PI * t) / 1200);
      const landmarks = pose(0.85, 0.85, 0);
      landmarks[13] = { x: 0.36 + swing, y: 0.45, z: 0, visibility: 0.9 };
      landmarks[14] = { x: 0.64 + swing, y: 0.45, z: 0, visibility: 0.9 };
      last = detector.update(landmarks, t);
    }
    expect(last.walking).toBe(true);
    expect(last.cadenceSpm).toBeGreaterThan(85);
    expect(last.cadenceSpm).toBeLessThan(115);
  });

  it('stays idle when both upper arms move symmetrically together', () => {
    const detector = new KneeWalkDetector();
    for (let t = 0; t <= 2000; t += 33) {
      const symmetric = 0.04 * Math.sin((2 * Math.PI * t) / 1000);
      const landmarks = pose(0.85, 0.85, 0);
      landmarks[13] = { x: 0.36 - symmetric, y: 0.45 + symmetric, z: 0, visibility: 0.9 };
      landmarks[14] = { x: 0.64 + symmetric, y: 0.45 + symmetric, z: 0, visibility: 0.9 };
      const reading = detector.update(landmarks, t);
      expect(reading.walking).toBe(false);
    }
  });
});

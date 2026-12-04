import type { Point3 } from './types.ts';

export const clamp = (value: number, min = 0, max = 1): number => Math.min(max, Math.max(min, value));
export const midpoint = (a: Point3, b: Point3): Point3 => ({
  x: (a.x + b.x) / 2,
  y: (a.y + b.y) / 2,
  z: (a.z + b.z) / 2,
});
export const distance3 = (a: Point3, b: Point3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
export const median = (values: readonly number[]): number => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

export const isFinitePoint = (point: Point3 | undefined): point is Point3 =>
  point !== undefined && Number.isFinite(point.x) && Number.isFinite(point.y) && Number.isFinite(point.z);

export function landmarkConfidence(...points: Point3[]): number {
  if (!points.length) return 0;
  return Math.min(
    ...points.map((point) => {
      const visibility = point.visibility ?? point.presence ?? 0;
      const presence = point.presence ?? point.visibility ?? 0;
      const confidence = Math.min(visibility, presence);
      // NaN/Infinity is not a confidence value: without this floor it passes the `< 0.55` rejection gates
      // (comparisons with NaN are false) and enters the calibration medians as valid data.
      return Number.isFinite(confidence) ? confidence : 0;
    }),
  );
}

export function visibleImagePoint(point: Point3 | undefined, minimumConfidence: number): point is Point3 {
  return (
    point !== undefined &&
    landmarkConfidence(point) >= minimumConfidence &&
    point.x >= 0 &&
    point.x <= 1 &&
    point.y >= 0 &&
    point.y <= 1
  );
}

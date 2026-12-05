import type { PoseLandmarker } from '@mediapipe/tasks-vision';
import { createPoseLandmarker as createSharedPoseLandmarker } from '../landmarker.ts';

/** Shares the same local-only model and settings between the detector and playable trail. */
export async function createPoseLandmarker(): Promise<PoseLandmarker> {
  const model =
    new URLSearchParams(location.search).get('model') === 'lite'
      ? 'pose_landmarker_lite.59929e1d.task'
      : 'pose_landmarker_full.5134a3aa.task';
  const base = (import.meta.env?.BASE_URL ?? '/').replace(/\/?$/, '/');
  return createSharedPoseLandmarker(`${base}mediapipe/models/${model}`);
}

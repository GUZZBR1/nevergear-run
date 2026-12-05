import { describe, expect, it, vi } from 'vitest';
import type { PoseLandmarker, PoseLandmarkerOptions } from '@mediapipe/tasks-vision';
import { createPoseLandmarker } from '../src/landmarker.ts';

const FILESET = { wasmLoaderPath: '/mediapipe/wasm/vision_wasm_internal.js', wasmBinaryPath: '/mediapipe/wasm/vision_wasm_internal.wasm' };
const MODEL_PATH = '/mediapipe/models/pose_landmarker_full.5134a3aa.task';

describe('createPoseLandmarker', () => {
  it('resolves the classic fileset once and returns the GPU landmarker when GPU succeeds', async () => {
    const gpuLandmarker = { id: 'gpu' } as unknown as PoseLandmarker;
    const resolveFileset = vi.fn(async () => FILESET);
    const createFromOptions = vi.fn(async () => gpuLandmarker);

    const result = await createPoseLandmarker(MODEL_PATH, { resolveFileset, createFromOptions });

    expect(result).toBe(gpuLandmarker);
    expect(resolveFileset).toHaveBeenCalledTimes(1);
    expect(resolveFileset).toHaveBeenCalledWith('/mediapipe/wasm', false);
    expect(createFromOptions).toHaveBeenCalledTimes(1);
    expect(createFromOptions).toHaveBeenCalledWith(FILESET, {
      baseOptions: { modelAssetPath: MODEL_PATH, delegate: 'GPU' },
      runningMode: 'VIDEO',
      numPoses: 1,
      minPoseDetectionConfidence: 0.5,
      minPosePresenceConfidence: 0.38,
      minTrackingConfidence: 0.38,
    });
  });

  it('falls back to CPU using the same classic fileset when GPU initialization fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cpuLandmarker = { id: 'cpu' } as unknown as PoseLandmarker;
    const resolveFileset = vi.fn(async () => FILESET);
    const createFromOptions = vi.fn(async (_fileset, options: PoseLandmarkerOptions) => {
      if (options.baseOptions?.delegate === 'GPU') throw new Error('WebGL context lost');
      return cpuLandmarker;
    });

    const result = await createPoseLandmarker(MODEL_PATH, { resolveFileset, createFromOptions });

    expect(result).toBe(cpuLandmarker);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
    expect(resolveFileset).toHaveBeenCalledTimes(1);
    expect(resolveFileset).toHaveBeenCalledWith('/mediapipe/wasm', false);
    expect(createFromOptions).toHaveBeenCalledTimes(2);
    expect(createFromOptions.mock.calls[0]?.[1].baseOptions?.delegate).toBe('GPU');
    expect(createFromOptions.mock.calls[1]).toEqual([
      FILESET,
      {
        baseOptions: { modelAssetPath: MODEL_PATH, delegate: 'CPU' },
        runningMode: 'VIDEO',
        numPoses: 1,
        minPoseDetectionConfidence: 0.5,
        minPosePresenceConfidence: 0.38,
        minTrackingConfidence: 0.38,
      },
    ]);
  });

  it('propagates the error when both GPU and CPU initialization fail', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const resolveFileset = vi.fn(async () => FILESET);
    const createFromOptions = vi.fn(async (_fileset, options: PoseLandmarkerOptions) => {
      throw new Error(`${options.baseOptions?.delegate} failed`);
    });

    await expect(createPoseLandmarker(MODEL_PATH, { resolveFileset, createFromOptions })).rejects.toThrow('CPU failed');
    warn.mockRestore();
    expect(resolveFileset).toHaveBeenCalledTimes(1);
    expect(createFromOptions).toHaveBeenCalledTimes(2);
  });
});

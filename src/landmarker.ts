import { FilesetResolver, PoseLandmarker, type PoseLandmarkerOptions } from '@mediapipe/tasks-vision';

type WasmFileset = Awaited<ReturnType<typeof FilesetResolver.forVisionTasks>>;

export interface LandmarkerDeps {
  resolveFileset?: (basePath: string, useModule?: boolean) => Promise<WasmFileset>;
  createFromOptions?: (fileset: WasmFileset, options: PoseLandmarkerOptions) => Promise<PoseLandmarker>;
}

/**
 * Loads the MediaPipe PoseLandmarker, trying GPU first and falling back to CPU.
 *
 * Both delegates intentionally share the classic WASM runtime (`vision_wasm_internal.*`,
 * `useModule = false`) because `main.ts` runs on the main window thread where MediaPipe's
 * loader injects a classic `<script>` tag (`useModule = true` / `vision_wasm_module_internal.js`
 * only works in module WebWorkers and would throw a `SyntaxError`). Each `createFromOptions` call
 * creates a fresh `GraphRunner`, so `.catch(() => create('CPU'))` isolates GPU/WebGL delegate
 * initialization failures.
 */
export async function createPoseLandmarker(
  modelAssetPath: string,
  deps: LandmarkerDeps = {},
): Promise<PoseLandmarker> {
  const resolveFileset =
    deps.resolveFileset ?? ((basePath, useModule) => FilesetResolver.forVisionTasks(basePath, useModule));
  const createFromOptions =
    deps.createFromOptions ?? ((fileset, options) => PoseLandmarker.createFromOptions(fileset, options));

  const base = (import.meta.env?.BASE_URL ?? '/').replace(/\/?$/, '/');
  const fileset = await resolveFileset(`${base}mediapipe/wasm`, false);
  const create = (delegate: 'GPU' | 'CPU') =>
    createFromOptions(fileset, {
      baseOptions: { modelAssetPath, delegate },
      runningMode: 'VIDEO',
      numPoses: 1,
      minPoseDetectionConfidence: 0.5,
      minPosePresenceConfidence: 0.38,
      minTrackingConfidence: 0.38,
    });

  return create('GPU').catch((gpuError: unknown) => {
    console.warn('MediaPipe GPU delegate failed; falling back to CPU.', gpuError);
    return create('CPU');
  });
}

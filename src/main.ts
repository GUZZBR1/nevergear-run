import type { PoseLandmarker } from '@mediapipe/tasks-vision';
import { framingAdvice, HeadWarning, type FramingAdvice } from './detector/framing.ts';
import type { PoseSnapshot } from './detector/types.ts';
import { createPoseLandmarker } from './landmarker.ts';
import { RunPipeline } from './pipeline.ts';
import { Recorder } from './recorder.ts';

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const video = element<HTMLVideoElement>('video');
const overlay = element<HTMLCanvasElement>('overlay');
const start = element<HTMLButtonElement>('start');
const record = element<HTMLButtonElement>('record');
const label = element<HTMLSelectElement>('label');

const GAIT = { still: 'PARADO', walk: 'ANDANDO', run: 'CORRENDO' } as const;
const ADVICE: Record<FramingAdvice, string> = {
  'no-body': 'Apareça na câmera com os dois ombros',
  'too-close': 'Afaste-se da câmera',
  headroom: 'Incline a câmera para cima ou afaste-se',
  'too-far': 'Chegue mais perto',
  'off-center': 'Vá para o meio da imagem',
};
// ?model=lite trades accuracy for speed on slow machines.
const MODEL =
  new URLSearchParams(location.search).get('model') === 'lite'
    ? 'pose_landmarker_lite.59929e1d.task'
    : 'pose_landmarker_full.5134a3aa.task';

const pipeline = new RunPipeline();
const head = new HeadWarning();
let recording: Recorder | undefined;
let parts = 0;

// Lightweight rolling diagnostics to distinguish inference cost from detector/UI work.
const timings: { inference: number[]; pipeline: number[]; draw: number[] } = {
  inference: [],
  pipeline: [],
  draw: [],
};
let lastTimingReportAt = performance.now();

function reportTimings(now: number): void {
  if (now - lastTimingReportAt < 5_000) return;
  const percentile = (values: number[], fraction: number) => {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))]!;
  };
  const summary = Object.fromEntries(
    Object.entries(timings).map(([name, values]) => [
      name,
      { p50Ms: Number(percentile(values, 0.5).toFixed(1)), p95Ms: Number(percentile(values, 0.95).toFixed(1)) },
    ]),
  );
  console.info('[nevergear perf] last 5s', summary);
  for (const values of Object.values(timings)) values.length = 0;
  lastTimingReportAt = now;
}

/**
 * Lists a finished file as a link. The browser can silently refuse a download the page starts by
 * itself, so each one waits for a click and stays available for another try.
 */
function offer(file: Blob | undefined): void {
  if (!file) return;
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = `corrida-${label.value}-${Date.now()}.json`;
  link.textContent = `Baixar parte ${++parts}: ${label.value} (${(file.size / 1e6).toFixed(1)} MB)`;
  const item = document.createElement('li');
  item.append(link);
  element('files').append(item);
}

// The recordings live only in this page.
addEventListener('beforeunload', (event) => {
  if (recording || parts > 0) event.preventDefault();
});

function draw(snapshot: PoseSnapshot): number {
  const startedAt = performance.now();
  const context = overlay.getContext('2d')!;
  if (overlay.width !== snapshot.frameWidth || overlay.height !== snapshot.frameHeight) {
    overlay.width = snapshot.frameWidth;
    overlay.height = snapshot.frameHeight;
  }
  context.clearRect(0, 0, overlay.width, overlay.height);
  context.fillStyle = context.strokeStyle = '#5f5';
  context.lineWidth = 4;
  const points = [0, 11, 12].map((index) => snapshot.landmarks[index]);
  for (const point of points) {
    if (!point) continue;
    context.beginPath();
    context.arc(point.x * overlay.width, point.y * overlay.height, 8, 0, 2 * Math.PI);
    context.fill();
  }
  const [, left, right] = points;
  if (!left || !right) return performance.now() - startedAt;
  context.beginPath();
  context.moveTo(left.x * overlay.width, left.y * overlay.height);
  context.lineTo(right.x * overlay.width, right.y * overlay.height);
  context.stroke();
  return performance.now() - startedAt;
}

function setText(id: string, text: string): void {
  const node = element(id);
  if (node.textContent !== text) node.textContent = text;
}

function show(snapshot: PoseSnapshot): { pipelineMs: number; drawMs: number } {
  const pipelineStartedAt = performance.now();
  const { locomotion, controls } = pipeline.update(snapshot);
  const pipelineMs = performance.now() - pipelineStartedAt;
  const lost = controls.trackingState === 'lost';
  const state = element('state');
  setText('state', lost ? 'SEM RASTREIO' : GAIT[locomotion.gait]);
  const gait = lost ? '' : locomotion.gait;
  if (state.dataset.gait !== gait) state.dataset.gait = gait;
  setText('numbers', `${Math.round(locomotion.cadenceSpm)} passos/min · intensidade ${Math.round(locomotion.intensity01 * 100)}%`);
  const advice = framingAdvice(snapshot);
  setText('advice', head.update(snapshot)
    ? 'Sua cabeça saiu da imagem'
    : advice
      ? ADVICE[advice]
      : '');
  const drawMs = draw(snapshot);
  return { pipelineMs, drawMs };
}

function watch(landmarker: PoseLandmarker): void {
  const onFrame = (now: number) => {
    try {
      measure(now);
      video.requestVideoFrameCallback(onFrame);
    } catch (error) {
      element('state').textContent = 'ERRO';
      element('advice').textContent = `A detecção parou, recarregue a página: ${error instanceof Error ? error.message : error}`;
    }
  };
  const measure = (now: number) => {
    const inferenceStartedAt = performance.now();
    const result = landmarker.detectForVideo(video, now);
    timings.inference.push(performance.now() - inferenceStartedAt);
    const snapshot: PoseSnapshot = {
      timestampMs: now,
      landmarks: result.landmarks[0] ?? [],
      worldLandmarks: result.worldLandmarks[0] ?? [],
      trackingState: 'tracked',
      bodyConfidence: 1,
      frameWidth: video.videoWidth,
      frameHeight: video.videoHeight,
    };
    offer(recording?.push(snapshot));
    const { pipelineMs, drawMs } = show(snapshot);
    timings.pipeline.push(pipelineMs);
    timings.draw.push(drawMs);
    reportTimings(now);
  };
  video.requestVideoFrameCallback(onFrame);
}

start.addEventListener('click', async () => {
  start.disabled = true;
  start.textContent = 'Carregando…';
  let stream: MediaStream | undefined;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
    });
    video.srcObject = stream;
    await video.play();
    watch(await createPoseLandmarker(`/mediapipe/models/${MODEL}`));
    start.textContent = 'Câmera ligada';
    record.disabled = false;
  } catch (error) {
    stream?.getTracks().forEach((track) => track.stop());
    element('advice').textContent = `Não deu para iniciar: ${error instanceof Error ? error.message : error}`;
    start.textContent = 'Tentar de novo';
    start.disabled = false;
  }
});

record.addEventListener('click', () => {
  if (!recording) {
    recording = new Recorder(label.value);
    record.textContent = 'Parar';
    label.disabled = true;
    return;
  }
  offer(recording.take());
  recording = undefined;
  record.textContent = 'Gravar';
  label.disabled = false;
});

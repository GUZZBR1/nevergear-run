import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';
import { framingAdvice, HeadWarning, type FramingAdvice } from './detector/framing.ts';
import type { PoseSnapshot } from './detector/types.ts';
import { RunPipeline } from './pipeline.ts';
import { Recorder } from './recorder.ts';
import { LocalBroadcastBridge } from './voice/localBroadcastBridge.ts';
import type { PeersUpdate } from './voice/types.ts';
import { ProximityVoice } from './voice/proximityVoice.ts';
import { DEFAULT_PROXIMITY, distanceBetween, proximityGain } from './voice/spatial.ts';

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

async function createLandmarker(): Promise<PoseLandmarker> {
  const vision = await FilesetResolver.forVisionTasks('/mediapipe/wasm');
  const create = (delegate: 'GPU' | 'CPU') =>
    PoseLandmarker.createFromOptions(vision, {
      baseOptions: { modelAssetPath: `/mediapipe/models/${MODEL}`, delegate },
      runningMode: 'VIDEO',
      numPoses: 1,
      minPoseDetectionConfidence: 0.5,
      minPosePresenceConfidence: 0.38,
      minTrackingConfidence: 0.38,
    });
  return create('GPU').catch(() => create('CPU'));
}

function draw(snapshot: PoseSnapshot): void {
  const context = overlay.getContext('2d')!;
  overlay.width = snapshot.frameWidth;
  overlay.height = snapshot.frameHeight;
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
  if (!left || !right) return;
  context.beginPath();
  context.moveTo(left.x * overlay.width, left.y * overlay.height);
  context.lineTo(right.x * overlay.width, right.y * overlay.height);
  context.stroke();
}

function show(snapshot: PoseSnapshot): void {
  const { locomotion, controls } = pipeline.update(snapshot);
  const lost = controls.trackingState === 'lost';
  const state = element('state');
  state.textContent = lost ? 'SEM RASTREIO' : GAIT[locomotion.gait];
  state.dataset.gait = lost ? '' : locomotion.gait;
  element('numbers').textContent =
    `${Math.round(locomotion.cadenceSpm)} passos/min · intensidade ${Math.round(locomotion.intensity01 * 100)}%`;
  const advice = framingAdvice(snapshot);
  element('advice').textContent = head.update(snapshot)
    ? 'Sua cabeça saiu da imagem'
    : advice
      ? ADVICE[advice]
      : '';
  draw(snapshot);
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
    const result = landmarker.detectForVideo(video, now);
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
    show(snapshot);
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
    watch(await createLandmarker());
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

// Voice has its own microphone capture and does not depend on the camera.
const voiceStart = element<HTMLButtonElement>('voice-start');
const voiceMute = element<HTMLButtonElement>('voice-mute');
const voiceX = element<HTMLInputElement>('voice-x');
const voiceZ = element<HTMLInputElement>('voice-z');
const voiceYaw = element<HTMLInputElement>('voice-yaw');
let voice: ProximityVoice | undefined;
// Local test stand-in; the multiplayer bridge goes here.
let bridge: LocalBroadcastBridge | undefined;
let muted = false;
let lastUpdate: PeersUpdate | undefined;

function showPeers(): void {
  if (!lastUpdate) return;
  const { local, peers } = lastUpdate;
  element('voice-peers').textContent =
    [...peers]
      .map(([id, pose]) => {
        const distance = distanceBetween(local, pose);
        const volume = voice?.isPeerCulled(id)
          ? 'fora de alcance (áudio pausado)'
          : `volume ${Math.round(proximityGain(distance, DEFAULT_PROXIMITY) * 100)}%`;
        const yaw = Math.round(((pose.yawRad ?? 0) * 180) / Math.PI);
        return `Aba ${id.slice(0, 4)}: x ${pose.x}, z ${pose.z}, ${yaw}°, ${distance.toFixed(1)} m, ${volume}`;
      })
      .join('\n') || 'Nenhuma outra aba com voz ativa.';
}

function showVoice(): void {
  if (!voice) return;
  const mic = { on: 'microfone ligado', muted: 'microfone mudo', off: 'só ouvindo (sem microfone)' }[voice.microphone];
  const processing = voice.microphoneProcessing;
  const raw =
    processing === 'raw' ? ' (sem filtro de ruído)' : processing === 'unsuppressed' ? ' (sem supressão de ruído)' : '';
  const culled = voice.culledPeers > 0 ? `, ${voice.culledPeers} fora de alcance` : '';
  element('voice-status').textContent = `Voz ativa: ${mic}${raw}, ${voice.connectedPeers} conectado(s)${culled}`;
  voiceMute.disabled = voice.microphone === 'off';
}

function moveVoice(): void {
  const x = voiceX.valueAsNumber;
  const z = voiceZ.valueAsNumber;
  element('voice-x-value').textContent = `${x} m`;
  element('voice-z-value').textContent = `${z} m`;
  const yaw = voiceYaw.valueAsNumber;
  element('voice-yaw-value').textContent = `${yaw}°`;
  bridge?.setPose({ x, y: 0, z, yawRad: (yaw * Math.PI) / 180 });
}

function stopVoice(message: string): void {
  const stopping = voice;
  voice = undefined;
  stopping?.dispose();
  bridge?.close();
  bridge = undefined;
  lastUpdate = undefined;
  muted = false;
  voiceMute.textContent = 'Mutar';
  voiceMute.setAttribute('aria-pressed', 'false');
  voiceMute.disabled = true;
  voiceStart.disabled = false;
  element('voice-status').textContent = message;
  element('voice-peers').textContent = 'Nenhuma outra aba com voz ativa.';
}

voiceStart.addEventListener('click', async () => {
  voiceStart.disabled = true;
  element('voice-status').textContent = 'Ativando voz…';
  try {
    bridge = new LocalBroadcastBridge();
    const current = (voice = new ProximityVoice(bridge, { onChange: () => (showVoice(), showPeers()) }));
    moveVoice();
    bridge.onPeersUpdate((update) => {
      lastUpdate = update;
      showPeers();
    });
    await current.resume();
    if (voice === current) showVoice();
  } catch (error) {
    stopVoice(`Não deu para ativar a voz: ${error instanceof Error ? error.message : error}`);
  }
});

voiceMute.addEventListener('click', () => {
  muted = !muted;
  voice?.setMuted(muted);
  voiceMute.textContent = muted ? 'Desmutar' : 'Mutar';
  voiceMute.setAttribute('aria-pressed', String(muted));
});

voiceX.addEventListener('input', moveVoice);
voiceZ.addEventListener('input', moveVoice);
voiceYaw.addEventListener('input', moveVoice);

// Also resets the controls, in case the page comes back from the back/forward cache.
addEventListener('pagehide', () => {
  voice?.dispose();
  stopVoice('Voz desligada');
});

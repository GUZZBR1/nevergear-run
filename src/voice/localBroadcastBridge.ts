import type { MultiplayerVoiceBridge, PeersUpdate, PlayerPose3D, VoiceSignal } from './types.ts';

const HEARTBEAT_MS = 1000;
/** Generous because browsers slow down timers in background tabs. */
const PEER_TIMEOUT_MS = 10_000;

type Message = { from: string } & (
  | { kind: 'pose'; pose: PlayerPose3D }
  | { kind: 'signal'; to: string; signal: VoiceSignal }
  | { kind: 'leave' }
);

/** Test stand-in for the multiplayer server: connects the tabs of one browser on one origin. */
export class LocalBroadcastBridge implements MultiplayerVoiceBridge {
  readonly localPlayerId: string;
  private readonly channel: BroadcastChannel;
  private readonly peers = new Map<string, { pose: PlayerPose3D; seenAt: number }>();
  private readonly signalHandlers = new Set<(fromPeerId: string, signal: VoiceSignal) => void>();
  private readonly updateHandlers = new Set<(update: PeersUpdate) => void>();
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private pose: PlayerPose3D = { x: 0, y: 0, z: 0 };
  private closed = false;

  constructor(name = 'nevergear-voice', id: string = crypto.randomUUID()) {
    this.localPlayerId = id;
    this.channel = new BroadcastChannel(name);
    this.channel.onmessage = ({ data }: MessageEvent<Message>) => this.receive(data);
    this.heartbeat = setInterval(() => this.tick(), HEARTBEAT_MS);
  }

  setPose(pose: PlayerPose3D): void {
    this.pose = { ...pose };
    this.announce();
    this.publish();
  }

  sendSignal(peerId: string, signal: VoiceSignal): void {
    this.post({ kind: 'signal', from: this.localPlayerId, to: peerId, signal });
  }

  onSignal(handler: (fromPeerId: string, signal: VoiceSignal) => void): () => void {
    this.signalHandlers.add(handler);
    return () => void this.signalHandlers.delete(handler);
  }

  /** The first subscriber makes this tab visible to the others. */
  onPeersUpdate(handler: (update: PeersUpdate) => void): () => void {
    this.updateHandlers.add(handler);
    this.announce();
    this.publish();
    return () => void this.updateHandlers.delete(handler);
  }

  close(): void {
    if (this.closed) return;
    this.post({ kind: 'leave', from: this.localPlayerId });
    this.closed = true;
    clearInterval(this.heartbeat);
    this.channel.close();
    this.signalHandlers.clear();
    this.updateHandlers.clear();
  }

  private receive(message: Message): void {
    if (this.closed || message.from === this.localPlayerId) return;
    if (message.kind === 'signal') {
      if (message.to !== this.localPlayerId) return;
      for (const handler of this.signalHandlers) handler(message.from, message.signal);
      return;
    }
    if (message.kind === 'leave') {
      if (!this.peers.delete(message.from)) return;
    } else {
      const known = this.peers.has(message.from);
      this.peers.set(message.from, { pose: message.pose, seenAt: Date.now() });
      // Answer a newcomer at once instead of on the next heartbeat.
      if (!known) this.announce();
    }
    this.publish();
  }

  private tick(): void {
    const now = Date.now();
    for (const [id, peer] of this.peers) if (now - peer.seenAt > PEER_TIMEOUT_MS) this.peers.delete(id);
    this.announce();
    this.publish();
  }

  private announce(): void {
    if (this.updateHandlers.size > 0) this.post({ kind: 'pose', from: this.localPlayerId, pose: this.pose });
  }

  private publish(): void {
    const update: PeersUpdate = {
      local: this.pose,
      peers: new Map([...this.peers].map(([id, peer]) => [id, peer.pose])),
    };
    for (const handler of this.updateHandlers) handler(update);
  }

  private post(message: Message): void {
    if (!this.closed) this.channel.postMessage(message);
  }
}

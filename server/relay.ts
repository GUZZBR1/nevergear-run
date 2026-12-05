// A single-room relay: forwards runner states and WebRTC signalling. It stores nothing.
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { MAX_PLAYERS, parseState, RELAY_PATH, type ServerMessage } from '../src/net/protocol.ts';

/** Signalling messages carry session descriptions; nothing legitimate is bigger. */
const MAX_BYTES = 16 * 1024;
const MAX_PER_SECOND = 120;

interface UpgradeSource {
  on(event: 'upgrade', listener: (request: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
}

const isText = (value: unknown, max: number) => typeof value === 'string' && value.length <= max;

/** Rebuilds a signal from the few fields WebRTC needs, so nothing else (or nested) is forwarded. */
function cleanSignal(value: unknown): object | undefined {
  const { description, candidate } = (value ?? {}) as { description?: Record<string, unknown>; candidate?: Record<string, unknown> };
  if (description && isText(description.type, 16) && isText(description.sdp, MAX_BYTES))
    return { description: { type: description.type, sdp: description.sdp } };
  if (!candidate || !isText(candidate.candidate, 2048)) return undefined;
  const { sdpMid, sdpMLineIndex, usernameFragment } = candidate;
  return {
    candidate: {
      candidate: candidate.candidate,
      sdpMid: isText(sdpMid, 64) ? sdpMid : null,
      sdpMLineIndex: typeof sdpMLineIndex === 'number' ? sdpMLineIndex : null,
      usernameFragment: isText(usernameFragment, 256) ? usernameFragment : null,
    },
  };
}

function isRelayPath(url = '/'): boolean {
  // The request target is whatever the sender typed: `//[` does not parse.
  return url.split('?')[0] === RELAY_PATH;
}

/** Browsers always send Origin: refusing other sites keeps a stray web page out of the room. */
function sameOrigin(request: IncomingMessage): boolean {
  const { origin, host } = request.headers;
  if (!origin) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function attachRelay(server: UpgradeSource): void {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_BYTES });
  const peers = new Map<number, WebSocket>();
  let nextId = 1;
  const send = (socket: WebSocket, message: ServerMessage) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };

  server.on('upgrade', (request, socket, head) => {
    // Other upgrade paths belong to someone else, such as Vite's hot reload.
    if (!isRelayPath(request.url)) return;
    if (!sameOrigin(request) || peers.size >= MAX_PLAYERS) return void socket.destroy();
    sockets.handleUpgrade(request, socket, head, (client) => {
      const id = nextId++;
      send(client, { t: 'welcome', id, peers: [...peers.keys()] });
      peers.forEach((other) => send(other, { t: 'join', id }));
      peers.set(id, client);
      let windowStart = 0;
      let count = 0;
      client.on('message', (data) => {
        const now = Date.now();
        if (now - windowStart >= 1000) [windowStart, count] = [now, 0];
        if (++count > MAX_PER_SECOND) return;
        let message: unknown;
        try {
          message = JSON.parse(String(data));
        } catch {
          return;
        }
        const state = parseState(message);
        if (state) {
          peers.forEach((other, otherId) => otherId !== id && send(other, { t: 'state', id, d: state }));
          return;
        }
        const { to, signal } = (message ?? {}) as { to?: unknown; signal?: unknown };
        const target = typeof to === 'number' ? peers.get(to) : undefined;
        const clean = cleanSignal(signal);
        if (target && clean) send(target, { t: 'signal', from: id, signal: clean });
      });
      client.on('error', () => client.terminate());
      client.on('close', () => {
        peers.delete(id);
        peers.forEach((other) => send(other, { t: 'leave', id }));
      });
    });
  });
}

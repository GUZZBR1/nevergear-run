import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { attachRelay } from '../server/relay.ts';
import { HAIR_OPTIONS, type Appearance } from '../src/game/avatar.ts';
import { encodeState, packAppearance, parseState, RELAY_PATH, unpackAppearance } from '../src/net/protocol.ts';

describe('wire format', () => {
  it('round-trips every appearance', () => {
    for (const body of ['male', 'female'] as const)
      for (const { id: hair } of HAIR_OPTIONS)
        for (const hairColor of ['natural', 'violet'] as const) {
          const appearance: Appearance = { body, skin: 'light', hair, hairColor, beard: true, glasses: false };
          expect(unpackAppearance(packAppearance(appearance))).toEqual(appearance);
        }
  });

  it('stays under 80 bytes and rejects nonsense', () => {
    const text = encodeState({ s: 987654.321, laneOffset: -2.123456, speed: 11.98765, dance: true, avatar: 511 });
    expect(text.length).toBeLessThan(80);
    expect(parseState(JSON.parse(text))).toBeDefined();
    for (const bad of [null, {}, [1, 2, 3], [-1, 0, 0, 0, 0], [0, 9, 0, 0, 0], [0, 0, 99, 0, 0], [0, 0, 0, 0, 1.5], [0, 0, '1', 0, 0]])
      expect(parseState(bad)).toBeUndefined();
  });
});

describe('relay', () => {
  const server = createServer();
  attachRelay(server);
  let url = '';
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${RELAY_PATH}`;
  });
  afterAll(() => void server.close());

  const connect = (origin?: string) => {
    const socket = new WebSocket(url, origin ? { origin } : {});
    const inbox: unknown[] = [];
    socket.on('message', (data) => inbox.push(JSON.parse(String(data))));
    const next = async () => {
      for (let i = 0; i < 200 && !inbox.length; i += 1) await new Promise((r) => setTimeout(r, 10));
      return inbox.shift() as Record<string, unknown>;
    };
    return { socket, next };
  };

  it('introduces peers, forwards states and signals, and announces departures', async () => {
    const a = connect();
    const first = await a.next();
    const b = connect();
    const second = await b.next();
    expect(second).toMatchObject({ t: 'welcome', peers: [first.id] });
    expect(await a.next()).toEqual({ t: 'join', id: second.id });
    b.socket.send('[10,0,3,0,5]');
    expect(await a.next()).toEqual({ t: 'state', id: second.id, d: [10, 0, 3, 0, 5] });
    b.socket.send('not json');
    const deep = `{"to":${first.id},"signal":{"a":${'['.repeat(5000)}${']'.repeat(5000)}}}`;
    b.socket.send(deep);
    b.socket.send(JSON.stringify({ to: first.id, signal: { candidate: { candidate: 'x', extra: 1 } } }));
    expect(await a.next()).toEqual({
      t: 'signal',
      from: second.id,
      signal: { candidate: { candidate: 'x', sdpMid: null, sdpMLineIndex: null, usernameFragment: null } },
    });
    b.socket.close();
    expect(await a.next()).toEqual({ t: 'leave', id: second.id });
    a.socket.close();
  });

  it('survives a request target that is not a URL', () => {
    expect(() => server.emit('upgrade', { url: '//[', headers: {} }, { destroy() {} }, Buffer.alloc(0))).not.toThrow();
  });

  it('refuses a page from another site', async () => {
    const { socket } = connect('http://elsewhere.example');
    await new Promise((resolve) => socket.on('error', resolve));
  });
});

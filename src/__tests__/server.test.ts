import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { WebSocket } from 'ws';
import jwt from 'jsonwebtoken';

// ── Helpers ──────────────────────────────────────────────────────────────────

const SECRET = 'markus-signal-dev-secret';
const PORT = 19631;

function makeToken(overrides: Partial<{
  userId: string;
  instanceId: string;
  role: 'instance' | 'peer';
}> = {}): string {
  const payload = {
    userId: 'usr_test',
    instanceId: 'inst_test',
    role: 'instance' as const,
    ...overrides,
  };
  return jwt.sign(payload, SECRET, { expiresIn: '1h' });
}

async function waitForServer(port: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return;
    } catch {
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Server on port ${port} did not start within ${timeoutMs}ms`);
}

/**
 * Attach to a WebSocket and collect all incoming messages into a queue.
 * Returns a function to read the next queued message.
 */
function makeMessageReader(ws: WebSocket): () => Promise<Record<string, unknown>> {
  const queue: Record<string, unknown>[] = [];
  let resolvers: ((msg: Record<string, unknown>) => void)[] = [];

  ws.on('message', (raw: Buffer | ArrayBuffer | Buffer[]) => {
    try {
      const msg = JSON.parse(String(raw)) as Record<string, unknown>;
      if (resolvers.length > 0) {
        const resolve = resolvers.shift()!;
        resolve(msg);
      } else {
        queue.push(msg);
      }
    } catch {
      // skip malformed messages
    }
  });

  return () => {
    return new Promise((resolve, reject) => {
      if (queue.length > 0) {
        resolve(queue.shift()!);
      } else {
        resolvers.push(resolve);
        setTimeout(() => reject(new Error('Timed out waiting for message')), 5_000);
      }
    });
  };
}

/**
 * Create a WebSocket connection to the server.
 * Resolves if the WebSocket opens (upgrade succeeds).
 * Rejects if the server sends an HTTP error response or if there's a connection error.
 */
function connectWS(port: number, token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`);
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error('WebSocket connection timeout'));
    }, 5_000);

    ws.on('open', () => {
      clearTimeout(timeout);
      resolve(ws);
    });
    ws.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
    ws.on('unexpected-response', (_req, res) => {
      clearTimeout(timeout);
      // Consume the response body so the socket is freed
      res.resume();
      reject(new Error(`Unexpected response: ${res.statusCode}`));
    });
  });
}

/**
 * Create a WebSocket connection and set up a message reader before the connection completes.
 * This ensures no messages are missed between open and message listener attachment.
 */
async function connectWithReader(
  port: number,
  token: string,
): Promise<{ ws: WebSocket; nextMessage: () => Promise<Record<string, unknown>> }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`);
  const reader = makeMessageReader(ws);

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Connection timeout')), 5_000);
    ws.on('open', () => {
      clearTimeout(timeout);
      resolve();
    });
    ws.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
    ws.on('unexpected-response', (_req, res) => {
      clearTimeout(timeout);
      res.resume();
      reject(new Error(`Unexpected response: ${res.statusCode}`));
    });
  });

  return { ws, nextMessage: reader };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('HTTP health endpoint', () => {
  beforeAll(async () => {
    process.env['PORT'] = String(PORT);
    process.env['SIGNAL_JWT_SECRET'] = SECRET;
    await import('../server.js');
    await waitForServer(PORT);
  });

  it('GET /health returns 200 with status ok', async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');

    const body = await res.json() as Record<string, unknown>;
    expect(body.status).toBe('ok');
    expect(typeof body.uptime).toBe('number');
  });

  it('GET /health returns instance and peer counts', async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/health`);
    const body = await res.json() as Record<string, unknown>;
    expect(body).toHaveProperty('instances');
    expect(body).toHaveProperty('peers');
    expect(typeof body.instances).toBe('number');
    expect(typeof body.peers).toBe('number');
  });

  it('GET /unknown-path returns 404', async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/unknown`);
    expect(res.status).toBe(404);
    const text = await res.text();
    expect(text).toBe('Not found');
  });
});

describe('WebSocket connection lifecycle', () => {
  beforeAll(async () => {
    process.env['PORT'] = String(PORT);
    process.env['SIGNAL_JWT_SECRET'] = SECRET;
    await import('../server.js');
    await waitForServer(PORT);
  });

  describe('authentication rejection', () => {
    it('rejects connection without a token (401)', async () => {
      await expect(
        connectWS(PORT, ''),
      ).rejects.toThrow('Unexpected response: 401');
    });

    it('rejects connection with an invalid token (403)', async () => {
      await expect(
        connectWS(PORT, 'bogus-token-value'),
      ).rejects.toThrow('Unexpected response: 403');
    });

    it('rejects connection with an expired token', async () => {
      const expiredToken = jwt.sign(
        { userId: 'usr_test', instanceId: 'inst_test', role: 'instance' },
        SECRET,
        { expiresIn: '0s' },
      );
      await expect(
        connectWS(PORT, expiredToken),
      ).rejects.toThrow('Unexpected response: 403');
    });
  });

  describe('instance connections', () => {
    it('accepts instance connection with a valid token and sends registered message', async () => {
      const token = makeToken({ instanceId: 'inst_accept_1' });
      const { ws, nextMessage } = await connectWithReader(PORT, token);

      const msg = await nextMessage();
      expect(msg.type).toBe('registered');
      expect(msg.instanceId).toBe('inst_accept_1');

      ws.close();
    });
  });

  describe('peer connections', () => {
    it('rejects peer connection when the target instance is offline', async () => {
      const token = makeToken({
        role: 'peer',
        userId: 'usr_test',
        instanceId: 'inst_nonexistent',
      });

      // The server accepts the WebSocket upgrade but immediately sends an error
      // and closes. Our connectWS should still succeed (open event fires before close).
      const { ws, nextMessage } = await connectWithReader(PORT, token);

      // Expect an error message
      const msg = await nextMessage();
      expect(msg.type).toBe('error');
      expect(msg.code).toBe('INSTANCE_OFFLINE');

      // Then the connection closes
      await new Promise<void>((resolve) => {
        ws.on('close', (code: number) => {
          expect(code).toBe(4004);
          resolve();
        });
      });
    });

    it('accepts peer with valid token when instance is online', async () => {
      // Connect an instance first
      const instToken = makeToken({ role: 'instance', instanceId: 'inst_peer_ok' });
      const { ws: instWs, nextMessage: instReader } = await connectWithReader(PORT, instToken);
      await instReader(); // 'registered'

      // Connect a peer for the same userId and instanceId
      const peerToken = makeToken({
        role: 'peer',
        userId: 'usr_test',
        instanceId: 'inst_peer_ok',
      });
      const { ws: peerWs, nextMessage: peerReader } = await connectWithReader(PORT, peerToken);

      // Peer should receive 'connected' message
      const peerMsg = await peerReader();
      expect(peerMsg.type).toBe('connected');
      expect(peerMsg.instanceId).toBe('inst_peer_ok');
      expect(typeof peerMsg.peerId).toBe('string');

      // Instance should receive 'peer_request' message
      const instMsg = await instReader();
      expect(instMsg.type).toBe('peer_request');
      expect(typeof instMsg.peerId).toBe('string');

      peerWs.close();
      instWs.close();
    });

    it('rejects peer when userId does not match the instance owner', async () => {
      // Connect an instance owned by usr_owner
      const instToken = makeToken({
        role: 'instance',
        userId: 'usr_owner',
        instanceId: 'inst_owner_1',
      });
      const { ws: instWs, nextMessage: instReader } = await connectWithReader(PORT, instToken);
      await instReader(); // 'registered'

      // Peer with different userId tries to connect
      const peerToken = makeToken({
        role: 'peer',
        userId: 'usr_intruder',
        instanceId: 'inst_owner_1',
      });
      const { ws: peerWs, nextMessage: peerReader } = await connectWithReader(PORT, peerToken);

      // Peer should receive error then close
      const peerMsg = await peerReader();
      expect(peerMsg.type).toBe('error');
      expect(peerMsg.code).toBe('FORBIDDEN');

      await new Promise<void>((resolve) => {
        peerWs.on('close', (code: number) => {
          expect(code).toBe(4005);
          resolve();
        });
      });

      instWs.close();
    });
  });
});

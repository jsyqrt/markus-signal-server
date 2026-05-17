import { createServer, type IncomingMessage } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { verifySignalingToken, type SignalingTokenPayload } from './auth.js';

const PORT = parseInt(process.env['PORT'] ?? '4000', 10);
const HEARTBEAT_INTERVAL_MS = 30_000;
const STALE_TIMEOUT_MS = 90_000;

// ── Types ───────────────────────────────────────────────────────────────────

interface InstanceConnection {
  ws: WebSocket;
  userId: string;
  instanceId: string;
  connectedAt: number;
  lastPing: number;
}

interface PeerConnection {
  ws: WebSocket;
  peerId: string;
  userId: string;
  targetInstanceId: string;
  connectedAt: number;
  /** When true, frames are bridged transparently between peer and instance */
  relayMode: boolean;
}

type ClientMessage =
  | { type: 'offer'; sdp: string }
  | { type: 'answer'; sdp: string }
  | { type: 'ice'; candidate: string }
  | { type: 'relay_request' }
  | { type: 'relay_frame'; data: string }
  | { type: 'pong' }
  | { type: 'heartbeat' };

// ── State ───────────────────────────────────────────────────────────────────

const instances = new Map<string, InstanceConnection>();
const peers = new Map<string, PeerConnection>();
/** instanceId → Set<peerId> for quick lookup */
const instancePeers = new Map<string, Set<string>>();

// ── HTTP server ─────────────────────────────────────────────────────────────

const httpServer = createServer((_req, res) => {
  if (_req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      instances: instances.size,
      peers: peers.size,
      uptime: process.uptime(),
    }));
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});

// ── WebSocket server ────────────────────────────────────────────────────────

const wss = new WebSocketServer({ noServer: true });

httpServer.on('upgrade', (req: IncomingMessage, socket, head) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const token = url.searchParams.get('token');

  if (!token) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  const payload = verifySignalingToken(token);
  if (!payload) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req, payload);
  });
});

wss.on('connection', (ws: WebSocket, _req: IncomingMessage, payload: SignalingTokenPayload) => {
  if (payload.role === 'instance') {
    handleInstance(ws, payload);
  } else if (payload.role === 'peer') {
    handlePeer(ws, payload);
  } else {
    ws.close(4001, 'Invalid role');
  }
});

// ── Instance handling ───────────────────────────────────────────────────────

function handleInstance(ws: WebSocket, payload: SignalingTokenPayload): void {
  const instanceId = payload.instanceId!;
  const userId = payload.userId;

  const existing = instances.get(instanceId);
  if (existing) {
    existing.ws.close(4002, 'Replaced by new connection');
    cleanupInstance(instanceId);
  }

  const conn: InstanceConnection = {
    ws,
    userId,
    instanceId,
    connectedAt: Date.now(),
    lastPing: Date.now(),
  };
  instances.set(instanceId, conn);

  log('instance:connect', { instanceId, userId });

  send(ws, { type: 'registered', instanceId });

  ws.on('message', (raw) => {
    let msg: ClientMessage;
    try { msg = JSON.parse(String(raw)); } catch { return; }

    if (msg.type === 'pong' || msg.type === 'heartbeat') {
      conn.lastPing = Date.now();
      return;
    }

    if (msg.type === 'answer' || msg.type === 'ice') {
      const targetPeerId = (msg as Record<string, unknown>)['peerId'] as string | undefined;
      if (targetPeerId) {
        const peer = peers.get(targetPeerId);
        if (peer) {
          send(peer.ws, { type: msg.type, peerId: instanceId, ...(msg.type === 'answer' ? { sdp: msg.sdp } : { candidate: msg.candidate, mid: (msg as Record<string, unknown>)['mid'] }) });
        }
      }
      return;
    }

    if (msg.type === 'relay_frame') {
      const targetPeerId = (msg as Record<string, unknown>)['peerId'] as string | undefined;
      if (targetPeerId) {
        const peer = peers.get(targetPeerId);
        if (peer && peer.ws.readyState === WebSocket.OPEN) {
          send(peer.ws, { type: 'relay_frame', data: msg.data });
        }
      }
      return;
    }
  });

  ws.on('close', () => {
    log('instance:disconnect', { instanceId });
    cleanupInstance(instanceId);
  });

  ws.on('error', (err) => {
    log('instance:error', { instanceId, error: String(err) });
    cleanupInstance(instanceId);
  });
}

function cleanupInstance(instanceId: string): void {
  instances.delete(instanceId);
  const peerIds = instancePeers.get(instanceId);
  if (peerIds) {
    for (const pid of peerIds) {
      const peer = peers.get(pid);
      if (peer) {
        send(peer.ws, { type: 'instance_offline' });
        peer.ws.close(4003, 'Instance went offline');
      }
      peers.delete(pid);
    }
    instancePeers.delete(instanceId);
  }
}

// ── Peer handling ───────────────────────────────────────────────────────────

function handlePeer(ws: WebSocket, payload: SignalingTokenPayload): void {
  const peerId = `peer_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const targetInstanceId = payload.instanceId!;
  const userId = payload.userId;

  const instance = instances.get(targetInstanceId);
  if (!instance) {
    send(ws, { type: 'error', code: 'INSTANCE_OFFLINE', message: 'Target instance is not connected' });
    ws.close(4004, 'Instance offline');
    return;
  }

  if (instance.userId !== userId) {
    send(ws, { type: 'error', code: 'FORBIDDEN', message: 'You do not own this instance' });
    ws.close(4005, 'Forbidden');
    return;
  }

  const conn: PeerConnection = {
    ws,
    peerId,
    userId,
    targetInstanceId,
    connectedAt: Date.now(),
    relayMode: false,
  };
  peers.set(peerId, conn);

  let peerSet = instancePeers.get(targetInstanceId);
  if (!peerSet) {
    peerSet = new Set();
    instancePeers.set(targetInstanceId, peerSet);
  }
  peerSet.add(peerId);

  log('peer:connect', { peerId, targetInstanceId, userId });

  send(ws, { type: 'connected', peerId, instanceId: targetInstanceId });
  send(instance.ws, { type: 'peer_request', peerId });

  ws.on('message', (raw) => {
    let msg: ClientMessage;
    try { msg = JSON.parse(String(raw)); } catch { return; }

    if (msg.type === 'offer' || msg.type === 'ice') {
      if (instance.ws.readyState === WebSocket.OPEN) {
        send(instance.ws, { type: msg.type, peerId, ...(msg.type === 'offer' ? { sdp: msg.sdp } : { candidate: msg.candidate, mid: (msg as Record<string, unknown>)['mid'] }) });
      }
      return;
    }

    if (msg.type === 'relay_request') {
      conn.relayMode = true;
      log('peer:relay_mode', { peerId, targetInstanceId });
      send(ws, { type: 'relay_ready' });
      send(instance.ws, { type: 'relay_activated', peerId });
      return;
    }

    if (msg.type === 'relay_frame') {
      if (instance.ws.readyState === WebSocket.OPEN) {
        send(instance.ws, { type: 'relay_frame', peerId, data: msg.data });
      }
      return;
    }
  });

  ws.on('close', () => {
    log('peer:disconnect', { peerId, targetInstanceId });
    cleanupPeer(peerId, targetInstanceId);
  });

  ws.on('error', (err) => {
    log('peer:error', { peerId, error: String(err) });
    cleanupPeer(peerId, targetInstanceId);
  });
}

function cleanupPeer(peerId: string, instanceId: string): void {
  peers.delete(peerId);
  const peerSet = instancePeers.get(instanceId);
  if (peerSet) {
    peerSet.delete(peerId);
    if (peerSet.size === 0) instancePeers.delete(instanceId);
  }
}

// ── Heartbeat ───────────────────────────────────────────────────────────────

setInterval(() => {
  const now = Date.now();
  for (const [id, conn] of instances) {
    if (now - conn.lastPing > STALE_TIMEOUT_MS) {
      log('instance:stale', { instanceId: id });
      conn.ws.close(4006, 'Heartbeat timeout');
      cleanupInstance(id);
    } else {
      send(conn.ws, { type: 'ping' });
    }
  }
}, HEARTBEAT_INTERVAL_MS);

// ── Helpers ─────────────────────────────────────────────────────────────────

function send(ws: WebSocket, data: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

function log(event: string, data?: Record<string, unknown>): void {
  const ts = new Date().toISOString();
  console.log(JSON.stringify({ ts, event, ...data }));
}

// ── Start ───────────────────────────────────────────────────────────────────

httpServer.listen(PORT, () => {
  log('server:start', { port: PORT });
  console.log(`Signal server listening on :${PORT}`);
});

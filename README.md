# Markus Signal Server

[![CI](https://github.com/jsyqrt/markus-signal-server/actions/workflows/ci.yml/badge.svg)](https://github.com/jsyqrt/markus-signal-server/actions/workflows/ci.yml)

WebSocket signaling server for Markus Remote Access. Enables users to access their local Markus instance from any device (phone, tablet, remote PC) via WebRTC P2P connections.

## Architecture

Markus Remote Access involves three systems working together:

```
┌──────────────────┐                                    ┌──────────────────┐
│  Phone / Browser │                                    │  Local Markus    │
│  (Remote UI)     │◄═══════ WebRTC DataChannel ═══════►│  (localhost:8056)│
└────────┬─────────┘         (P2P, encrypted)           └────────┬─────────┘
         │                                                       │
         │  WSS (signaling)                       WSS (signaling)│
         │                                                       │
         ▼                                                       ▼
┌────────────────────────────────────────────────────────────────────────────┐
│                    signal.markus.global  ← THIS REPO                      │
│                                                                            │
│  • WebSocket signaling for WebRTC (SDP offer/answer, ICE candidates)       │
│  • Instance presence tracking (online/offline, heartbeat)                  │
│  • Relay transport (primary path, always available)                         │
│  • JWT authentication (shared secret with Hub)                             │
└────────────────────────────────────────────────────────────────────────────┘
         ▲                                                       ▲
         │  HTTPS (auth, token)                   HTTPS (register)│
         │                                                       │
         ▼                                                       ▼
┌────────────────────────────────────────────────────────────────────────────┐
│                    markus.global  (Vercel)                                  │
│                    repo: markus-hub                                         │
│                                                                            │
│  • User authentication (GitHub/Google OAuth, email)                        │
│  • Instance registry (register, unregister, list, online status)           │
│  • Signaling token issuance (JWT, 24h expiry)                              │
│  • Remote UI shell page (*.remote.markus.global)                           │
└────────────────────────────────────────────────────────────────────────────┘
```

### Connection Flow

1. **Local Markus starts** → reads `~/.markus/hub-token` → calls Hub `POST /api/remote/instances` to register → receives `signalingToken` + `instanceId`
2. **Local Markus connects** to this signal server via WSS with the `signalingToken`
3. **User opens phone browser** → visits `username.remote.markus.global` → Hub serves a bootstrap page
4. **Phone authenticates** with Hub → calls `POST /api/remote/connect` → receives a peer `signalingToken`
5. **Phone connects** to this signal server via WSS → signal server notifies the local Markus instance
6. **WebRTC negotiation** happens through this server (SDP offer/answer + ICE candidates relayed)
7. **Relay activated** → phone immediately starts proxying requests through the signal server relay
8. **P2P DataChannel established** (in background) → if TURN-assisted P2P succeeds, traffic shifts to the direct channel for lower latency

### Why Three Systems?

| System | Deployed on | Why |
|---|---|---|
| **markus-hub** | Vercel (serverless) | Handles user auth, instance registry, serves remote UI. Cannot hold persistent WebSocket connections. |
| **signal-server** | VPS (persistent process) | Must maintain long-lived WebSocket connections for signaling and relay. Needs a dedicated server. |
| **markus** (local) | User's machine | The actual AI workforce platform. Runs locally, serves Web UI on localhost:8056. |

### Transport Strategy: Relay-First, P2P as Upgrade

The signal server uses a **relay-first** strategy for reliability:

1. **Relay is the primary transport** — activated immediately on connection, no waiting. All HTTP/WS requests flow through the signal server relay. This ensures instant availability regardless of network topology.
2. **P2P WebRTC is an optional upgrade** — attempted in the background using STUN/TURN. If a direct DataChannel establishes, traffic shifts to P2P for lower latency. A **coturn TURN server** runs on the same VPS to enable P2P even behind strict NAT/firewalls.

This approach avoids the previous issue where P2P negotiation (which often fails without TURN) would block the entire connection, causing timeouts.

## Repositories

| Repo | Description |
|---|---|
| [markus](https://github.com/markus-global/markus) | Local AI workforce platform. Contains `@markus/remote` package (WebRTC agent using `node-datachannel`). |
| [markus-hub](https://github.com/jsyqrt/markus-hub) | Community hub on Vercel. Instance registry, auth, remote UI shell. |
| **markus-signal-server** (this repo) | WebSocket signaling server for WebRTC P2P. Deployed on VPS. |

## Project Structure

```
src/
├── auth.ts      # JWT verification (shared secret with markus-hub)
└── server.ts    # WebSocket signaling server, relay, heartbeat
```

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `PORT` | No | `4000` | HTTP/WebSocket listen port |
| `SIGNAL_JWT_SECRET` | **Yes** | `markus-signal-dev-secret` | JWT shared secret. **Must match** `SIGNAL_JWT_SECRET` in markus-hub (Vercel). Generate with `openssl rand -base64 32` |

## Signaling Protocol

All messages are JSON over WebSocket.

### Authentication

Connect with `?token=<signalingToken>` query parameter. The token is a JWT signed by markus-hub containing:

```json
{ "userId": "usr_xxx", "instanceId": "inst_xxx", "role": "instance" | "peer" }
```

### Instance Messages (local Markus → signal server)

| Type | Fields | Description |
|---|---|---|
| `answer` | `peerId`, `sdp` | SDP answer for WebRTC negotiation |
| `ice` | `peerId`, `candidate`, `mid` | ICE candidate |
| `relay_frame` | `peerId`, `data` | Relay data to a specific peer |
| `pong` | — | Heartbeat response |

### Peer Messages (phone browser → signal server)

| Type | Fields | Description |
|---|---|---|
| `offer` | `sdp` | SDP offer for WebRTC negotiation |
| `ice` | `candidate` | ICE candidate |
| `relay_request` | — | Request to activate relay mode |
| `relay_frame` | `data` | Relay data to instance (fallback mode) |

### Server → Client Messages

| Type | Fields | Description |
|---|---|---|
| `registered` | `instanceId` | Confirms instance registration |
| `connected` | `peerId`, `instanceId` | Confirms peer connection |
| `peer_request` | `peerId` | Notifies instance of a new peer |
| `offer` / `answer` / `ice` | `peerId`, `sdp` / `candidate` | Forwarded signaling messages |
| `relay_ready` | — | Relay mode activated for peer |
| `relay_activated` | `peerId` | Notifies instance that relay is active for a peer |
| `relay_frame` | `data` | Relayed data from the other side |
| `instance_offline` | — | Target instance disconnected |
| `ping` | — | Heartbeat (instance must reply `pong`) |
| `error` | `code`, `message` | Error (e.g. `INSTANCE_OFFLINE`, `FORBIDDEN`) |

## TURN Server (coturn)

A **coturn** TURN server runs on the same VPS to enable WebRTC P2P connections through NAT/firewalls. TURN credentials are generated by markus-hub using HMAC-SHA1 (time-limited, `use-auth-secret` mode) and passed to both peers during connection setup.

| Port | Protocol | Purpose |
|---|---|---|
| 3478 | UDP/TCP | TURN (unencrypted) |
| 5349 | TCP | TURNS (TLS-encrypted) |
| 49152–49252 | UDP | Relay media ports |

Config: `/etc/turnserver.conf`. Managed by systemd (`systemctl status coturn`).

The `TURN_SECRET` used by coturn must match the `TURN_SECRET` environment variable in markus-hub (Vercel).

## Deployment

### Prerequisites

- Node.js ≥ 22
- PM2 (process manager)
- Nginx (reverse proxy + SSL termination)
- coturn (TURN server, `apt install coturn`)

### Quick Start

```bash
# Install dependencies
npm install

# Development
npm run dev

# Production build
npm run build

# Start with PM2
cp .env.example .env
# Edit .env — set SIGNAL_JWT_SECRET
pm2 start ecosystem.config.cjs
```

### Production (VPS)

```bash
# 1. Clone to /opt/markus-signal-server
# 2. npm install && npm run build
# 3. Create .env with SIGNAL_JWT_SECRET
# 4. pm2 start ecosystem.config.cjs && pm2 save && pm2 startup

# Nginx config: see below
# SSL: certbot --nginx -d signal.markus.global
```

#### Nginx Configuration

```nginx
server {
    server_name signal.markus.global;

    location / {
        proxy_pass http://127.0.0.1:4000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
    }

    # SSL managed by Certbot
}
```

### Health Check

```bash
curl https://signal.markus.global/health
# {"status":"ok","instances":0,"peers":0,"uptime":123.45}
```

## Testing

Tests are written with [Vitest](https://vitest.dev/) and live in `src/__tests__/`.

| File | What it tests |
|------|---------------|
| `auth.test.ts` | JWT token verification: valid tokens, expired tokens, wrong secret, missing payload fields, malformed tokens |
| `server.test.ts` | HTTP health endpoint (`GET /health`), WebSocket connection lifecycle (auth rejection, instance registration, peer connection, ownership enforcement) |

### Running tests

```bash
# Run all tests (once)
pnpm test

# Run tests in watch mode (development)
pnpm test:watch

# Run a specific test file
pnpm vitest run src/__tests__/auth.test.ts

# Run with coverage
pnpm vitest run --coverage
```

The server tests start a real HTTP/WebSocket server on a dedicated port, test the full request pipeline end-to-end, and clean up on completion. Each test file runs in an isolated Vitest fork to guarantee no port conflicts.

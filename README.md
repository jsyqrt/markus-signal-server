# Markus Signal Server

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
│  • Fallback relay when P2P fails (~30% of cases behind strict NAT)         │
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
7. **P2P DataChannel established** → HTTP/WS requests flow directly between phone and local Markus
8. **If P2P fails** → both sides fall back to relay mode through this server

### Why Three Systems?

| System | Deployed on | Why |
|---|---|---|
| **markus-hub** | Vercel (serverless) | Handles user auth, instance registry, serves remote UI. Cannot hold persistent WebSocket connections. |
| **signal-server** | VPS (persistent process) | Must maintain long-lived WebSocket connections for signaling and relay. Needs a dedicated server. |
| **markus** (local) | User's machine | The actual AI workforce platform. Runs locally, serves Web UI on localhost:8056. |

### Why WebRTC P2P Instead of a Simple Relay?

A relay-only approach would route all traffic through the signal server, causing:
- High bandwidth costs on the VPS
- Added latency for every request
- Single point of failure for all data

With WebRTC P2P, the signal server only handles lightweight signaling messages (~1KB each). The actual data (HTTP requests, WebSocket frames, file uploads) flows directly between phone and local machine through an encrypted DTLS/SRTP channel. The relay is only used as a fallback for ~30% of connections that can't establish P2P due to strict NAT.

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
| `answer` | `sdp` | SDP answer for WebRTC negotiation |
| `ice` | `candidate` | ICE candidate |
| `relay_frame` | `data` | Relay data to peer (fallback mode) |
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
| `offer` / `answer` / `ice` | `from`, `sdp` / `candidate` | Forwarded signaling messages |
| `relay_ready` | — | Relay mode activated |
| `relay_frame` | `data` | Relayed data from the other side |
| `instance_offline` | — | Target instance disconnected |
| `ping` | — | Heartbeat (instance must reply `pong`) |
| `error` | `code`, `message` | Error (e.g. `INSTANCE_OFFLINE`, `FORBIDDEN`) |

## Deployment

### Prerequisites

- Node.js ≥ 22
- PM2 (process manager)
- Nginx (reverse proxy + SSL termination)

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

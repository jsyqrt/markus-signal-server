import jwt from 'jsonwebtoken';

const SIGNING_SECRET = process.env['SIGNAL_JWT_SECRET'] ?? 'markus-signal-dev-secret';

export interface SignalingTokenPayload {
  userId: string;
  instanceId?: string;
  role: 'instance' | 'peer';
  iat?: number;
  exp?: number;
}

export function verifySignalingToken(token: string): SignalingTokenPayload | null {
  try {
    const payload = jwt.verify(token, SIGNING_SECRET) as SignalingTokenPayload;
    if (!payload.userId || !payload.role) return null;
    return payload;
  } catch {
    return null;
  }
}

export function getSigningSecret(): string {
  return SIGNING_SECRET;
}

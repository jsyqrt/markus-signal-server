import { describe, it, expect } from 'vitest';
import jwt from 'jsonwebtoken';
import { verifySignalingToken, getSigningSecret } from '../auth.js';

const DEFAULT_SECRET = 'markus-signal-dev-secret';

describe('verifySignalingToken', () => {
  it('returns the payload for a valid instance token with all required fields', () => {
    const payload = { userId: 'usr_123', instanceId: 'inst_456', role: 'instance' as const };
    const token = jwt.sign(payload, DEFAULT_SECRET, { expiresIn: '1h' });

    const result = verifySignalingToken(token);

    expect(result).not.toBeNull();
    expect(result!.userId).toBe('usr_123');
    expect(result!.instanceId).toBe('inst_456');
    expect(result!.role).toBe('instance');
    expect(result!.iat).toBeDefined();
    expect(result!.exp).toBeDefined();
  });

  it('returns the payload for a valid peer token', () => {
    const payload = { userId: 'usr_789', instanceId: 'inst_abc', role: 'peer' as const };
    const token = jwt.sign(payload, DEFAULT_SECRET, { expiresIn: '1h' });

    const result = verifySignalingToken(token);

    expect(result).not.toBeNull();
    expect(result!.userId).toBe('usr_789');
    expect(result!.role).toBe('peer');
    expect(result!.instanceId).toBe('inst_abc');
  });

  it('returns null for an expired token', () => {
    const payload = { userId: 'usr_123', instanceId: 'inst_456', role: 'instance' as const };
    const token = jwt.sign(payload, DEFAULT_SECRET, { expiresIn: '0s' });

    const result = verifySignalingToken(token);

    expect(result).toBeNull();
  });

  it('returns null for a token signed with a different secret', () => {
    const payload = { userId: 'usr_123', instanceId: 'inst_456', role: 'instance' as const };
    const token = jwt.sign(payload, 'wrong-secret', { expiresIn: '1h' });

    const result = verifySignalingToken(token);

    expect(result).toBeNull();
  });

  it('returns null when userId field is missing from payload', () => {
    const payload = { instanceId: 'inst_456', role: 'instance' as const };
    const token = jwt.sign(payload, DEFAULT_SECRET, { expiresIn: '1h' });

    const result = verifySignalingToken(token);

    expect(result).toBeNull();
  });

  it('returns null when role field is missing from payload', () => {
    const payload = { userId: 'usr_123', instanceId: 'inst_456' };
    const token = jwt.sign(payload, DEFAULT_SECRET, { expiresIn: '1h' });

    const result = verifySignalingToken(token);

    expect(result).toBeNull();
  });

  it('returns null for an invalid token string (non-JWT garbage)', () => {
    const result = verifySignalingToken('not-a-jwt-token');
    expect(result).toBeNull();
  });

  it('returns null for a malformed token (three parts but not valid JWT)', () => {
    const result = verifySignalingToken('abc.def.ghi');
    expect(result).toBeNull();
  });

  it('returns null for an empty string token', () => {
    const result = verifySignalingToken('');
    expect(result).toBeNull();
  });
});

describe('getSigningSecret', () => {
  it('returns the configured secret from the environment at module load time', () => {
    // The module is loaded with SIGNAL_JWT_SECRET set to the default
    expect(getSigningSecret()).toBe(DEFAULT_SECRET);
  });
});

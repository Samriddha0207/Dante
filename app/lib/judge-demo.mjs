import { createHash } from 'node:crypto';

export const JUDGE_DEMO_EMAIL = 'textemaildante@gmail.com';

export function readVerifiedSessionId(accessToken) {
  try {
    const payload = accessToken.split('.')[1];
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(claims.session_id || '')
      ? claims.session_id.toLowerCase()
      : null;
  } catch {
    return null;
  }
}

export function judgeWorkspaceId(userId, sessionId) {
  const dnsNamespace = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex');
  const bytes = createHash('sha1').update(dnsNamespace).update(`dante-judge-demo:${userId}:${sessionId}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

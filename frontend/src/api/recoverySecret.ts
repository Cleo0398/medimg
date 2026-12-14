/** A fresh recovery secret and the hash the server keeps for it. */
export interface RecoverySecret {
  /** 32 random bytes as unpadded base64url. */
  secret: string;
  /** SHA-256 of the secret, lower-case hex. */
  hash: string;
}

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** `null` where the browser offers no `crypto.subtle` (a page served over plain http). */
export async function newRecoverySecret(): Promise<RecoverySecret | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const secret = base64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return { secret, hash: hex(new Uint8Array(digest)) };
}

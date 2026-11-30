// BUSTRACKR_EMAIL_KEY privacy: AES-256-GCM sealed emails ("e1:") plus a keyed HMAC ("h1:") for lookups.
// Same pattern as 273Kelvin NAME_KEY. The key lives only in .env.server. If it changes, sealed emails cannot be read.
import {createCipheriv, createDecipheriv, createHash, createHmac, randomBytes} from 'node:crypto';

const derive = (key, use) => createHash('sha256').update(`bustrackr-${use}|${key}`).digest();

export function emailKey(env = process.env) {
  const key = env.BUSTRACKR_EMAIL_KEY?.trim();
  if (!key || Buffer.from(key, 'base64').length < 32)
    throw new Error('BUSTRACKR_EMAIL_KEY is missing or shorter than 32 bytes (base64). Refusing to open account storage so sealed emails are never overwritten or exposed.');
  return {aes: derive(key, 'aes'), mac: derive(key, 'mac')};
}

export const isSealed = v => typeof v === 'string' && v.startsWith('e1:');

export function seal(keys, text) {
  if (text == null || text === '' || isSealed(text)) return text;
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', keys.aes, iv);
  const ct = Buffer.concat([c.update(String(text), 'utf8'), c.final(), c.getAuthTag()]);
  return `e1:${iv.toString('base64')}.${ct.toString('base64')}`;
}

// Returns null when the value cannot be opened (wrong key or corrupt), never the ciphertext.
export function unseal(keys, v) {
  if (!isSealed(v)) return v;
  try {
    const [a, b] = v.slice(3).split('.');
    const buf = Buffer.from(b, 'base64');
    const d = createDecipheriv('aes-256-gcm', keys.aes, Buffer.from(a, 'base64'));
    d.setAuthTag(buf.subarray(buf.length - 16));
    return Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]).toString('utf8');
  } catch {return null;}
}

export const emailHash = (keys, email) =>
  'h1:' + createHmac('sha256', keys.mac).update('email|' + String(email).trim().toLowerCase()).digest('hex');

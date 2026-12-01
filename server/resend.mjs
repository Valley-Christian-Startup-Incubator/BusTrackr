import {Webhook} from 'svix';
import {z} from 'zod';
import {verifyForwardedRaw} from './forwarded-auth.mjs';
import {parseAlert} from './alerts.mjs';

const address = z.string().min(1).max(320).refine(value => !/[\r\n]/.test(value));
const emailSchema = z.object({
  id: z.string().uuid(), from: address, to: z.array(address), subject: z.string().max(2000),
  created_at: z.string().refine(value => Number.isFinite(Date.parse(value))),
  message_id: z.string().max(1000).optional(), text: z.string().nullable(), html: z.string().nullable(),
  headers: z.record(z.string(), z.string()).optional(),
  raw: z.object({download_url:z.string().url()}).optional(),
  authentication: z.object({dkim: z.string(), dmarc: z.string()}).nullable().optional(),
});
const eventSchema = z.object({type: z.literal('email.received'), data: z.object({email_id: z.string().uuid(), to: z.array(address)})});
const forRecipient = (recipients, recipient) => recipients.some(value => recipient.split(',').map(address => address.trim().toLowerCase()).includes(value.toLowerCase()));
export async function boundedText(stream, limit) {
  const chunks = []; let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk); size += bytes.length;
    if (size > limit) throw new Error('Body exceeds limit');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}
export function resendApi(apiKey, fetchImpl = fetch) {
  return async path => {
    const response = await fetchImpl(`https://api.resend.com${path}`, {
      headers: {Authorization: `Bearer ${apiKey}`}, signal: AbortSignal.timeout(15_000), redirect: 'error',
    });
    if (!response.ok) {await response.body?.cancel(); throw Object.assign(new Error(`Resend request failed with HTTP ${response.status}`), {status: response.status});}
    return JSON.parse(await boundedText(response.body, 2_000_000));
  };
}
export async function checkReceiver(api, config) {
  const webhook = await api(`/webhooks/${encodeURIComponent(config.webhookId)}`);
  if (webhook.status !== 'enabled' || webhook.endpoint !== config.webhookUrl ||
      !webhook.events?.includes('email.received') || webhook.signing_secret !== config.webhookSecret) {
    throw Object.assign(new Error('Resend webhook configuration does not match this receiver'), {misconfigured: true});
  }
}
// A wrong webhook or a rejected key will not fix itself, so it marks the feed down at once.
// Timeouts, network errors, rate limits and Resend outages are left to the 90-second staleness rule.
export const isConfigurationError = error => Boolean(error?.misconfigured) || (error?.status >= 400 && error.status < 500 && error.status !== 429);
export async function receivedAlert(input, config, fetchImpl = fetch) {
  const mail = emailSchema.parse(input);
  if (!forRecipient(mail.to, config.recipient)) return null;
  if (mail.authentication?.dkim !== 'pass' && mail.authentication?.dmarc !== 'pass') {
    if (mail.from.toLowerCase() !== config.sender.toLowerCase() || !mail.raw) return null;
    const url = new URL(mail.raw.download_url);
    if (url.protocol !== 'https:' || url.hostname !== 'cdn.resend.app' || url.port || url.username || url.password) return null;
    const response = await fetchImpl(url,{signal:AbortSignal.timeout(15_000),redirect:'error'});
    if (!response.ok) throw new Error('Raw email retrieval failed');
    const raw = await boundedText(response.body,2_000_000);
    if (!await verifyForwardedRaw(raw,config.sender)) return null;
    return parseAlert(raw,config,new Date(mail.created_at));
  }
  const header = value => value?.replace(/[\r\n]/g, ' ') || '';
  const text = mail.text || mail.html || '';
  const source = [
    `From: ${header(mail.from)}`, `Subject: =?UTF-8?B?${Buffer.from(mail.subject).toString('base64')}?=`,
    `Message-ID: ${header(mail.message_id || `<resend-${mail.id}>`)}`,
    `Date: ${header(mail.headers?.date || mail.headers?.Date)}`,
    `Content-Type: ${mail.text ? 'text/plain' : 'text/html'}; charset=utf-8`,
    'Content-Transfer-Encoding: base64', '', Buffer.from(text).toString('base64'),
  ].join('\r\n');
  return parseAlert(source, config, new Date(mail.created_at));
}
export function verifyReceivingEvent(raw, headers, config) {
  try {new Webhook(config.webhookSecret).verify(raw, headers);} catch {return {status:400, body:{error:'Invalid webhook signature'}};}
  let event;
  try {event = JSON.parse(raw);} catch {return {status:400, body:{error:'Invalid webhook event'}};}
  if (!event || typeof event !== 'object') return {status:400, body:{error:'Invalid webhook event'}};
  if (event.type !== 'email.received') return {status:200, body:{ignored:true}};
  const parsed = eventSchema.safeParse(event);
  if (!parsed.success) return {status:400, body:{error:'Invalid receiving event'}};
  if (!forRecipient(parsed.data.data.to, config.recipient)) return {status:200, body:{ignored:true}};
  return {id:parsed.data.data.email_id};
}
export function createReceiver({history, config, api}) {
  let queue = Promise.resolve(), pending = 0;
  const failures = new Set();
  return {
    get healthy() {return failures.size === 0;},
    async handle(raw, headers) {
      const verified = verifyReceivingEvent(raw, headers, config);
      if (!verified.id) return verified;
      const {id} = verified;
      if (pending >= 32) return {status: 503, body: {error: 'Receiver busy; retry later'}};
      pending++;
      const process = async () => {
        if (history.hasReceipt(id)) {failures.delete(id); return {status: 200, body: {duplicate: true}};}
        const mail = await api(`/emails/receiving/${id}?html_format=cid`);
        if (mail.id !== id) throw new Error('Received email ID mismatch');
        const alert = await receivedAlert(mail, config);
        const stored = history.record(alert, id, config.cooldownSeconds);
        failures.delete(id);
        return {status: 200, body: {stored}};
      };
      const task = queue.then(process);
      queue = task.catch(() => {});
      try {return await task;} catch {failures.add(id); return {status: 503, body: {error: 'Email processing failed; retry later'}};}
      finally {pending--;}
    },
  };
}

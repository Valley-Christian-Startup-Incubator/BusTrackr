import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {boundedText} from './resend.mjs';
import {sessionToken} from './accounts.mjs';

// A manual observation and a camera sighting this close together are the same bus.
export const matchWindowMs = 5 * 60_000;
const historyDays = 14;

const submission = z.object({
  kind: z.enum(['arrived', 'left', 'no-bus']),
  // Only reports from the camera corner can be checked against the camera; Fehren reports time the trip.
  stop: z.enum(['camera', 'fehren']).default('camera'),
  observedAt: z.iso.datetime().optional(),
  note: z.string().trim().max(500).default(''),
});
const backdateMs = 24 * 3_600_000;
export const adminEmails = env => (env.ADMIN_EMAILS || '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean);

const eventTime = event => Date.parse(event.eventAt || event.receivedAt);

const dwellLimitMs = 2 * 3_600_000;
// A rider in Simple mode doesn't pick a stop; Simple mode is for the camera corner.
const where = report => report.stop ?? 'camera';

// Arrivals and false-alarm reports at the camera corner are paired with the nearest camera sighting.
// A departure is paired with the latest earlier arrival at the same stop to time how long the bus stayed.
// The camera only reports a bus entering its zone, so departures and Fehren reports are never scored against it.
export function reconcile(observations, events, windowMs = matchWindowMs) {
  const sightings = events.filter(event => Number.isFinite(eventTime(event)));
  const verdicts = new Map();
  const dwell = new Map();
  const arrivals = new Map();
  for (const observation of [...observations].sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt))) {
    const at = Date.parse(observation.observedAt), arrived = arrivals.get(where(observation));
    if (observation.kind === 'arrived') arrivals.set(where(observation), at);
    if (observation.kind === 'left' && arrived !== undefined && at - arrived <= dwellLimitMs) {
      dwell.set(observation.id, Math.round((at - arrived) / 1000));
      arrivals.delete(where(observation));
    }
  }
  const paired = observations.map(observation => {
    if (observation.kind === 'left') return {...observation, match: null, dwellSeconds: dwell.get(observation.id) ?? null, verdict: 'left'};
    if (observation.stop === 'fehren') return {...observation, match: null, verdict: 'at-fehren'};
    const at = Date.parse(observation.observedAt);
    let nearest = null;
    for (const event of sightings) {
      const gap = Math.abs(eventTime(event) - at);
      if (gap <= windowMs && (!nearest || gap < Math.abs(eventTime(nearest) - at))) nearest = event;
    }
    const arrived = observation.kind === 'arrived';
    if (nearest) verdicts.set(nearest.id, arrived ? 'confirmed' : 'false-alarm');
    const match = nearest && {id: nearest.id, eventAt: nearest.eventAt || nearest.receivedAt, deltaSeconds: Math.round((eventTime(nearest) - at) / 1000)};
    const verdict = arrived ? (match ? 'camera-caught' : 'camera-missed') : (match ? 'false-alarm' : 'no-alert');
    return {...observation, match, verdict};
  });
  return {
    observations: paired,
    sightings: sightings.map(event => ({...event, verdict: verdicts.get(event.id) ?? 'unchecked'})),
  };
}

export function debugRoutes({accounts, reports, admins, feed, events, allowedOrigins = [], now = () => new Date()}) {
  return async (req, res) => {
    const {pathname} = new URL(req.url, 'http://localhost');
    if (pathname !== '/api/debug' && !pathname.startsWith('/api/debug/')) return false;
    const respond = (status, body) => {res.writeHead(status); res.end(JSON.stringify(body)); return true;};
    const session = sessionToken(req);
    const email = session && accounts?.sessionEmail(session);
    if (!email) return respond(401, {error: 'Not signed in'});
    if (!admins.includes(email)) return respond(403, {error: `${email} can't open the debug panel.`});
    if (!reports) return respond(503, {error: 'Report storage is unavailable.'});
    if (req.method !== 'GET' && req.headers.origin && !allowedOrigins.includes(req.headers.origin)) return respond(403, {error: 'Origin is not allowed'});

    if (req.method === 'GET' && pathname === '/api/debug') {
      const since = new Date(now().getTime() - historyDays * 86_400_000).toISOString();
      const recent = events().filter(event => (event.eventAt || event.receivedAt) >= since);
      // "Looks wrong" is about the map estimate, not a bus at a stop, so it has nothing to reconcile.
      const seen = reports.since(since).filter(report => report.kind !== 'wrong');
      return respond(200, {email, now: now().toISOString(), matchWindowSeconds: matchWindowMs / 1000, feed: feed(), ...reconcile(seen, recent)});
    }
    if (req.method === 'POST' && pathname === '/api/debug/observations') {
      let input;
      try {input = submission.parse(JSON.parse(await boundedText(req, 4000)));}
      catch {return respond(400, {error: 'Invalid observation'});}
      const age = input.observedAt && now().getTime() - Date.parse(input.observedAt);
      if (age < -60_000 || age > backdateMs) return respond(400, {error: 'Pick a time in the last 24 hours.'});
      const {status, latest} = feed(), at = now();
      const {report} = reports.add({id: randomUUID(), source: 'admin', kind: input.kind, stop: input.stop, note: input.note,
        observedAt: new Date(input.observedAt ?? at).toISOString(), receivedAt: at.toISOString(),
        context: {feedStatus: status ?? null, cameraLatestAt: latest?.eventAt || latest?.receivedAt || null}});
      return respond(200, report);
    }
    const removal = pathname.match(/^\/api\/debug\/observations\/([0-9a-f-]{36})$/);
    if (req.method === 'DELETE' && removal) return reports.remove(removal[1]) ? respond(200, {removed: true}) : respond(404, {error: 'Not found'});
    return respond(404, {error: 'Not found'});
  };
}

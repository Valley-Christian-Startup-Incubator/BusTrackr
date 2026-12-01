import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {z} from 'zod';
import {boundedText} from './resend.mjs';
import {sessionToken} from './accounts.mjs';

// A manual observation and a camera sighting this close together are the same bus.
export const matchWindowMs = 5 * 60_000;
const historyDays = 14;

const schema = `CREATE TABLE IF NOT EXISTS observations (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, stop TEXT NOT NULL, observed_at TEXT NOT NULL, note TEXT NOT NULL,
  camera_latest_at TEXT, feed_status TEXT, recorded_at TEXT NOT NULL);`;
const submission = z.object({
  kind: z.enum(['arrived', 'left', 'no-bus']),
  // Only reports from the camera corner can be checked against the camera; Fehren reports time the trip.
  stop: z.enum(['camera', 'fehren']).default('camera'),
  observedAt: z.iso.datetime().optional(),
  note: z.string().trim().max(500).default(''),
});
const backdateMs = 24 * 3_600_000;
export const observationsPath = env => join(dirname(env.ALERT_STATE_FILE || '.data/alerts.json'), 'observations.sqlite');
export const adminEmails = env => (env.ADMIN_EMAILS || '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean);

export function openObservations(path, {now = () => new Date()} = {}) {
  if (path !== ':memory:') mkdirSync(dirname(path), {recursive: true});
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; ${schema}`);
  const row = r => ({id: r.id, kind: r.kind, stop: r.stop, observedAt: r.observed_at, note: r.note,
    cameraLatestAt: r.camera_latest_at, feedStatus: r.feed_status, recordedAt: r.recorded_at});
  return {
    record({kind, stop, observedAt, note}, {cameraLatestAt, feedStatus}) {
      const at = now();
      const entry = {id: randomUUID(), kind, stop, observedAt: new Date(observedAt ?? at).toISOString(), note,
        cameraLatestAt: cameraLatestAt ?? null, feedStatus: feedStatus ?? null, recordedAt: at.toISOString()};
      db.prepare(`INSERT INTO observations (id, kind, stop, observed_at, note, camera_latest_at, feed_status, recorded_at)
        VALUES (:id, :kind, :stop, :observedAt, :note, :cameraLatestAt, :feedStatus, :recordedAt)`).run(entry);
      return entry;
    },
    since: iso => db.prepare('SELECT * FROM observations WHERE observed_at >= ? ORDER BY observed_at').all(iso).map(row),
    remove: id => db.prepare('DELETE FROM observations WHERE id = ?').run(id).changes === 1,
    close: () => db.close(),
  };
}

// A rider's "the bus is here" with no stop comes from Simple mode, which treats it as the camera corner.
const riderReport = report => ({id: report.id, source: 'rider', view: report.view, kind: report.verdict === 'arrived' ? 'arrived' : 'no-bus',
  stop: report.stop === 'fehren' ? 'fehren' : 'camera', observedAt: report.receivedAt, note: ''});

const eventTime = event => Date.parse(event.eventAt || event.receivedAt);

const dwellLimitMs = 2 * 3_600_000;

// Arrivals and false-alarm reports at the camera corner are paired with the nearest camera sighting.
// A departure is paired with the latest earlier arrival at the same stop to time how long the bus stayed.
// The camera only reports a bus entering its zone, so departures and Fehren reports are never scored against it.
export function reconcile(observations, events, windowMs = matchWindowMs) {
  const sightings = events.filter(event => Number.isFinite(eventTime(event)));
  const verdicts = new Map();
  const dwell = new Map();
  const arrivals = new Map();
  for (const observation of [...observations].sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt))) {
    const at = Date.parse(observation.observedAt), arrived = arrivals.get(observation.stop);
    if (observation.kind === 'arrived') arrivals.set(observation.stop, at);
    if (observation.kind === 'left' && arrived !== undefined && at - arrived <= dwellLimitMs) {
      dwell.set(observation.id, Math.round((at - arrived) / 1000));
      arrivals.delete(observation.stop);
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

export function debugRoutes({accounts, observations, admins, feed, events, reports = () => [], allowedOrigins = [], now = () => new Date()}) {
  return async (req, res) => {
    const {pathname} = new URL(req.url, 'http://localhost');
    if (pathname !== '/api/debug' && !pathname.startsWith('/api/debug/')) return false;
    const respond = (status, body) => {res.writeHead(status); res.end(JSON.stringify(body)); return true;};
    const session = sessionToken(req);
    const email = session && accounts?.sessionEmail(session);
    if (!email) return respond(401, {error: 'Not signed in'});
    if (!admins.includes(email)) return respond(403, {error: `${email} can't open the debug panel.`});
    if (!observations) return respond(503, {error: 'Observation storage is unavailable.'});
    if (req.method !== 'GET' && req.headers.origin && !allowedOrigins.includes(req.headers.origin)) return respond(403, {error: 'Origin is not allowed'});

    if (req.method === 'GET' && pathname === '/api/debug') {
      const since = new Date(now().getTime() - historyDays * 86_400_000).toISOString();
      const recent = events().filter(event => (event.eventAt || event.receivedAt) >= since);
      // "Looks wrong" is about the map estimate, not a bus at a stop, so it has nothing to reconcile.
      const riders = reports().filter(report => report.receivedAt >= since && report.verdict !== 'wrong').map(riderReport);
      return respond(200, {email, now: now().toISOString(), matchWindowSeconds: matchWindowMs / 1000, feed: feed(), ...reconcile([...observations.since(since), ...riders], recent)});
    }
    if (req.method === 'POST' && pathname === '/api/debug/observations') {
      let input;
      try {input = submission.parse(JSON.parse(await boundedText(req, 4000)));}
      catch {return respond(400, {error: 'Invalid observation'});}
      const age = input.observedAt && now().getTime() - Date.parse(input.observedAt);
      if (age < -60_000 || age > backdateMs) return respond(400, {error: 'Pick a time in the last 24 hours.'});
      const {status, latest} = feed();
      return respond(200, observations.record(input, {feedStatus: status, cameraLatestAt: latest?.eventAt || latest?.receivedAt}));
    }
    const removal = pathname.match(/^\/api\/debug\/observations\/([0-9a-f-]{36})$/);
    if (req.method === 'DELETE' && removal) return observations.remove(removal[1]) ? respond(200, {removed: true}) : respond(404, {error: 'Not found'});
    return respond(404, {error: 'Not found'});
  };
}

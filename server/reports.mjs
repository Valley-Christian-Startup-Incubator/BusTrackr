import {DatabaseSync} from 'node:sqlite';
import {mkdirSync} from 'node:fs';
import {dirname, join} from 'node:path';

export const reportsPath = env => join(dirname(env.ALERT_STATE_FILE || '.data/alerts.json'), 'reports.sqlite');

// Everything a person told us they saw: a rider's tap in the app, or an admin's entry on /debug.
// kind: arrived | left | no-bus | wrong. stop: camera (the BEI corner, logged on /debug), campus or fehren (picked in the app),
// or null when a rider didn't pick one. The camera corner is its own stop: it scores the camera, it can't time a trip.
// context keeps what was true when the report came in (the shown prediction, or the feed status).
const schema = `CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, kind TEXT NOT NULL, stop TEXT, view TEXT,
  observed_at TEXT NOT NULL, received_at TEXT NOT NULL, note TEXT NOT NULL, context TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS reports_observed_at ON reports (observed_at);`;

const row = r => r && ({id: r.id, source: r.source, kind: r.kind, stop: r.stop, view: r.view,
  observedAt: r.observed_at, receivedAt: r.received_at, note: r.note, context: JSON.parse(r.context)});

export function openReports(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), {recursive: true});
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; ${schema}`);
  const insert = db.prepare(`INSERT OR IGNORE INTO reports (id, source, kind, stop, view, observed_at, received_at, note, context)
    VALUES (:id, :source, :kind, :stop, :view, :observedAt, :receivedAt, :note, :context)`);
  const get = db.prepare('SELECT * FROM reports WHERE id = ?');
  return {
    // A retried report keeps its first copy.
    add({id, source, kind, stop = null, view = null, observedAt, receivedAt, note = '', context = {}}) {
      const added = insert.run({id, source, kind, stop, view, observedAt, receivedAt, note, context: JSON.stringify(context)}).changes === 1;
      return {added, report: row(get.get(id))};
    },
    since: iso => db.prepare('SELECT * FROM reports WHERE observed_at >= ? ORDER BY observed_at').all(iso).map(row),
    arrivals: () => db.prepare("SELECT observed_at, kind, stop FROM reports WHERE kind = 'arrived' AND stop IS NOT NULL ORDER BY observed_at")
      .all().map(r => ({observedAt: r.observed_at, kind: r.kind, stop: r.stop})),
    // Rider reports are the record of what riders said; only an admin's own entries can be taken back.
    remove: id => db.prepare("DELETE FROM reports WHERE id = ? AND source = 'admin'").run(id).changes === 1,
    close: () => db.close(),
  };
}

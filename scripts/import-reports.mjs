// Copies the old report stores into reports.sqlite: riders' taps from the feedback JSONL and
// admin entries from observations.sqlite. Safe to rerun: a report already in the table is skipped.
// Leaves both old files in place. Usage (from the worker's directory, with its env):
//   ALERT_STATE_FILE=.data/alerts.json node scripts/import-reports.mjs
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openReports, reportsPath} from '../server/reports.mjs';
import {riderKinds} from '../server/feedback.mjs';

const state = process.env.ALERT_STATE_FILE || '.data/alerts.json';
const feedbackFile = process.env.FEEDBACK_FILE || `${state}.feedback.jsonl`;
const observationsFile = join(dirname(state), 'observations.sqlite');
const reports = openReports(reportsPath(process.env));
const counts = {rider: [0, 0], admin: [0, 0]};
const add = report => {const {added} = reports.add(report); counts[report.source][added ? 0 : 1]++;};

if (existsSync(feedbackFile)) {
  for (const line of readFileSync(feedbackFile, 'utf8').split('\n')) {
    let entry;
    try {entry = JSON.parse(line);} catch {continue;}
    add({id: entry.id, source: 'rider', kind: riderKinds[entry.verdict], stop: entry.stop ?? null, view: entry.view,
      observedAt: entry.receivedAt, receivedAt: entry.receivedAt, context: {collector: entry.collector, prediction: entry.prediction}});
  }
}
if (existsSync(observationsFile)) {
  const db = new DatabaseSync(observationsFile, {readOnly: true});
  for (const r of db.prepare('SELECT * FROM observations').all()) {
    add({id: r.id, source: 'admin', kind: r.kind, stop: r.stop, note: r.note,
      observedAt: r.observed_at, receivedAt: r.recorded_at, context: {feedStatus: r.feed_status, cameraLatestAt: r.camera_latest_at}});
  }
  db.close();
}
reports.close();
for (const [source, [added, skipped]] of Object.entries(counts)) console.log(`${source}: ${added} imported, ${skipped} already there`);

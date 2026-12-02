process.env.BUSTRACKR_EMAIL_KEY ??= Buffer.alloc(32, 7).toString('base64');
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openAccounts} from './accounts.mjs';
import {debugRoutes, reconcile} from './debug.mjs';
import {feedbackRoutes} from './feedback.mjs';
import {openReports} from './reports.mjs';

const at = (time, extra = {}) => ({id: `cam-${time}`, eventAt: `2026-11-30T${time}:00.000Z`, ...extra});
const seen = (time, kind = 'arrived', stop = 'camera') => ({id: `you-${time}`, kind, stop, observedAt: `2026-11-30T${time}:00.000Z`});

test('each manual observation is matched to the nearest camera sighting within five minutes', () => {
  const {observations, sightings} = reconcile(
    [seen('15:02'), seen('15:30'), seen('16:00', 'no-bus'), seen('17:00', 'no-bus'), seen('16:31', 'arrived', 'fehren'), seen('16:35', 'left', 'fehren'), seen('15:33', 'left')],
    [at('15:00'), at('15:04'), at('15:59'), at('16:30')],
  );
  assert.deepEqual(observations.map(o => [o.verdict, o.match?.id ?? null, o.match?.deltaSeconds ?? null]), [
    ['camera-caught', 'cam-15:00', -120],
    ['camera-missed', null, null],
    ['false-alarm', 'cam-15:59', -60],
    ['no-alert', null, null],
    ['at-fehren', null, null],
    ['left', null, null],
    ['left', null, null],
  ]);
  assert.deepEqual(observations.filter(o => o.kind === 'left').map(o => o.dwellSeconds), [240, 180], 'each departure is timed from the latest arrival at its stop');
  assert.deepEqual(sightings.map(s => s.verdict), ['confirmed', 'unchecked', 'false-alarm', 'unchecked']);
});

async function panel(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bustrackr-debug-'));
  let clock = Date.parse('2026-11-30T16:00:00Z');
  const now = () => new Date(clock);
  const accounts = openAccounts(join(dir, 'accounts.sqlite'), {now});
  const reports = openReports(join(dir, 'reports.sqlite'));
  for (const email of ['owner@example.com', 'rider@example.com']) accounts.approve(email);
  const cookie = email => `bt_session=${accounts.signIn(accounts.issueLoginToken(email))}`;
  const events = [at('15:58'), at('10:00')];
  const feedback = feedbackRoutes(reports, {prediction: () => null, now: () => clock});
  const routes = debugRoutes({accounts, reports, admins: ['owner@example.com'], now, events: () => events,
    feed: () => ({status: 'connected', latest: events[0]}), allowedOrigins: ['https://bustrackr.example']});
  const server = createServer(async (req, res) => {if (!await routes(req, res) && !await feedback(req, res)) {res.writeHead(404); res.end();}});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {await new Promise(resolve => server.close(resolve)); accounts.close(); reports.close(); await rm(dir, {recursive: true, force: true});});
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    owner: cookie('owner@example.com'), rider: cookie('rider@example.com'), tick: ms => {clock += ms;},
    call: (path, cookie, options = {}) => fetch(base + path, {...options, headers: {'Content-Type': 'application/json', ...options.headers, ...(cookie ? {Cookie: cookie} : {})}}),
  };
}

test('only admins can open the debug panel', async t => {
  const app = await panel(t);
  assert.equal((await app.call('/api/debug')).status, 401);
  assert.equal((await app.call('/api/debug', app.rider)).status, 403);
  assert.equal((await app.call('/api/debug/observations', app.rider, {method: 'POST', body: '{"kind":"arrived"}'})).status, 403);
  assert.equal((await app.call('/api/debug', app.owner)).status, 200);
});

test('an admin logs what they see, it is reconciled with the camera, and a mistake can be deleted', async t => {
  const app = await panel(t);
  const logged = await app.call('/api/debug/observations', app.owner, {method: 'POST', body: JSON.stringify({kind: 'arrived', observedAt: '2026-11-30T15:59:00.000Z', note: 'white shuttle'})});
  assert.equal(logged.status, 200);
  const entry = await logged.json();
  assert.deepEqual({source: entry.source, stop: entry.stop, observedAt: entry.observedAt, context: entry.context},
    {source: 'admin', stop: 'camera', observedAt: '2026-11-30T15:59:00.000Z', context: {cameraLatestAt: '2026-11-30T15:58:00.000Z', feedStatus: 'connected'}});
  app.tick(60_000);
  await app.call('/api/debug/observations', app.owner, {method: 'POST', body: JSON.stringify({kind: 'arrived'})});

  const data = await (await app.call('/api/debug', app.owner)).json();
  assert.equal(data.feed.status, 'connected');
  assert.deepEqual(data.observations.map(o => [o.note, o.verdict, o.match?.deltaSeconds]), [['white shuttle', 'camera-caught', -60], ['', 'camera-caught', -180]]);
  assert.deepEqual(data.sightings.map(s => [s.id, s.verdict]), [['cam-15:58', 'confirmed'], ['cam-10:00', 'unchecked']]);

  assert.equal((await app.call('/api/debug/observations', app.owner, {method: 'POST', body: JSON.stringify({kind: 'maybe'})})).status, 400);
  assert.equal((await app.call('/api/debug/observations', app.owner, {method: 'POST', body: JSON.stringify({kind: 'arrived', observedAt: '2026-11-29T15:00:00.000Z'})})).status, 400, 'no more than a day back');
  assert.equal((await app.call('/api/debug/observations', app.owner, {method: 'POST', body: JSON.stringify({kind: 'arrived', observedAt: '2026-11-30T17:00:00.000Z'})})).status, 400, 'not in the future');
  assert.equal((await app.call('/api/debug/observations', app.owner, {method: 'POST', headers: {Origin: 'https://evil.example'}, body: '{"kind":"arrived"}'})).status, 403);
  assert.equal((await app.call(`/api/debug/observations/${entry.id}`, app.owner, {method: 'DELETE'})).status, 200);
  assert.equal((await (await app.call('/api/debug', app.owner)).json()).observations.length, 1);
});

test('a rider tapping "the bus is here" shows up in the timeline as that same report, matched to the camera', async t => {
  const app = await panel(t);
  const id = crypto.randomUUID();
  const tap = body => app.call('/api/feedback', null, {method: 'POST', body: JSON.stringify(body)});
  await tap({id, verdict: 'arrived', view: 'simple'});
  await tap({id, verdict: 'arrived', view: 'simple'});
  await tap({id: crypto.randomUUID(), verdict: 'wrong', view: 'map'});
  const data = await (await app.call('/api/debug', app.owner)).json();
  assert.deepEqual(data.observations.map(o => [o.id, o.source, o.view, o.kind, o.stop, o.verdict, o.match?.id]),
    [[id, 'rider', 'simple', 'arrived', null, 'camera-caught', 'cam-15:58']], 'a retried tap is one row, and "looks wrong" is not a stop report');
  assert.equal(data.sightings.find(s => s.id === 'cam-15:58').verdict, 'confirmed');
  assert.equal((await app.call(`/api/debug/observations/${id}`, app.owner, {method: 'DELETE'})).status, 404, 'rider reports are not deletable from the panel');
});

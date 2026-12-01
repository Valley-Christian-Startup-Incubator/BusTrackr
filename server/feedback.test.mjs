import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {feedbackRoutes} from './feedback.mjs';
import {openReports} from './reports.mjs';
import {learnTrips} from './estimator.mjs';

const prediction = {model:'learned-runs-v1',status:'estimated',runId:'am-1',estimatedArrivalAt:'2026-11-09T15:10:00.000Z'};
async function store(t) {
  const dir = await mkdtemp(join(tmpdir(),'bustrackr-feedback-'));
  const opened = [];
  t.after(async()=>{opened.forEach(reports=>reports.close());await rm(dir,{recursive:true,force:true});});
  return ()=>{const reports = openReports(join(dir,'reports.sqlite'));opened.push(reports);return reports;};
}
async function serve(t, reports, options={}) {
  const routes = feedbackRoutes(reports,{prediction:()=>prediction,now:()=>Date.parse('2026-11-09T15:08:00Z'),
    allowedOrigins:['https://bustrackr.valleychristianai.com'],...options});
  const server = createServer(async(req,res)=>{if(!await routes(req,res)){res.writeHead(404);res.end();}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  return (body,headers={})=>fetch(`http://127.0.0.1:${server.address().port}/api/feedback`,{method:'POST',
    headers:{'Content-Type':'application/json',...headers},body:typeof body==='string'?body:JSON.stringify(body)});
}

test('a rider report is saved with the prediction it judges and the code that made it, once', async t=>{
  const open = await store(t);
  const post = await serve(t,open(),{commit:'f15017a'});
  const report = {id:randomUUID(),verdict:'arrived',view:'simple',release:'f15017a8c2d1'};
  assert.equal((await post(report,{Origin:'https://bustrackr.valleychristianai.com'})).status,200);
  assert.equal((await post(report)).status,200,'a retried report is accepted');
  const restarted = await serve(t,open());
  assert.equal((await restarted(report)).status,200);
  assert.deepEqual(open().since('2026-11-09'),[{id:report.id,source:'rider',kind:'arrived',stop:null,view:'simple',
    observedAt:'2026-11-09T15:08:00.000Z',receivedAt:'2026-11-09T15:08:00.000Z',note:'',
    context:{collector:{commit:'f15017a',release:'f15017a8c2d1'},prediction}}],'retries stay one report, across restarts too');
});

test('invalid or foreign reports are refused without writing', async t=>{
  const open = await store(t);
  const post = await serve(t,open());
  assert.equal((await post({id:randomUUID(),verdict:'great',view:'map'})).status,400);
  assert.equal((await post({id:randomUUID(),verdict:'wrong'})).status,400,'view is required');
  assert.equal((await post({id:'not-a-uuid',verdict:'wrong',view:'map'})).status,400);
  assert.equal((await post({id:randomUUID(),verdict:'wrong',view:'map',release:'<script>'})).status,400);
  assert.equal((await post({id:randomUUID(),verdict:'arrived',view:'map',stop:'mars'})).status,400);
  assert.equal((await post('{')).status,400);
  assert.equal((await post({id:randomUUID(),verdict:'wrong',view:'map'},{'Content-Type':'text/plain'})).status,415);
  assert.equal((await post({id:randomUUID(),verdict:'wrong',view:'map'},{Origin:'https://evil.example'})).status,403);
  assert.deepEqual(open().since('2000-01-01'),[]);
});

test('arrivals with a stop feed the model, whoever reported them', async t=>{
  const open = await store(t), reports = open();
  const post = await serve(t,reports);
  assert.equal((await post({id:randomUUID(),verdict:'arrived',view:'map',stop:'fehren'})).status,200);
  assert.equal((await post({id:randomUUID(),verdict:'arrived',view:'simple'})).status,200);
  assert.equal((await post({id:randomUUID(),verdict:'false-alarm',view:'simple'})).status,200);
  reports.add({id:randomUUID(),source:'admin',kind:'arrived',stop:'fehren',observedAt:'2026-11-09T14:00:00.000Z',receivedAt:'2026-11-09T15:00:00.000Z'});
  reports.add({id:randomUUID(),source:'admin',kind:'arrived',stop:'camera',observedAt:'2026-11-09T14:30:00.000Z',receivedAt:'2026-11-09T15:00:00.000Z'});
  assert.deepEqual(reports.arrivals(),[{observedAt:'2026-11-09T14:00:00.000Z',kind:'arrived',stop:'fehren'},{observedAt:'2026-11-09T14:30:00.000Z',kind:'arrived',stop:'camera'},{observedAt:'2026-11-09T15:08:00.000Z',kind:'arrived',stop:'fehren'}],
    'a backdated admin arrival counts at the time it was seen; a tap with no stop does not time a trip');
  assert.deepEqual(learnTrips([],reports.arrivals(),{checkpoint:'BEI campus corner',now:new Date('2026-11-10T00:00:00Z')}),{},'nothing to learn from one day');
  assert.deepEqual(open().since('2000-01-01').map(r=>r.kind).sort(),['arrived','arrived','arrived','arrived','no-bus']);
});

test('storage failure answers 503', async t=>{
  const post = await serve(t,{add(){throw new Error('disk full');}});
  assert.equal((await post({id:randomUUID(),verdict:'arrived',view:'simple'})).status,503);
});

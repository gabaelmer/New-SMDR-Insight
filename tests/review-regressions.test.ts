import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import fs from 'node:fs';
const dir = vi.hoisted(() => {
  const root = process.getBuiltinModule('fs').mkdtempSync('/tmp/smdr-review-');
  process.env.SMDR_DATA_DIR = root;
  return root;
});
import { db, initSchema, DB_PATH } from '../src/server/db.ts';
import { seedInitialData } from '../src/server/seed.ts';
import { calculateChargeFromRule } from '../src/server/smdr/rating.ts';
import { parseScheduleFrequency, processDueReportSchedules as tick } from '../src/server/reportScheduler.ts';
import { writeReportExportFile } from '../src/server/reports.ts';
beforeAll(() => { expect(DB_PATH).toBe(dir+'/smdr-insight.db'); initSchema(); seedInitialData({cleanProduction:true}); });
afterEach(() => {
  vi.useRealTimers();
  db.exec('DELETE FROM report_schedule_runs; DELETE FROM report_schedules; DELETE FROM report_jobs');
});
afterAll(() => { db.close(); fs.rmSync(dir,{recursive:true,force:true}); });
const due='2026-12-01T06:00:00.000Z';
function schedule() {
  return db.prepare(`INSERT INTO report_schedules
    (name,report_type,frequency,format,recipients,timezone,filters_json,enabled,next_run_at)
    VALUES ('Daily','department_summary','daily 06:00','csv','ops@example.com','UTC','{}',1,?)`).run(due).lastInsertRowid;
}
it('rounds a 2.32 percent markup on 625 centavos half up',()=>{
  const charge=calculateChargeFromRule({durationSec:60,initialChargeCentavos:625,initialIntervalSec:60,
    subsequentChargeCentavos:0,subsequentIntervalSec:60,connectionFeeCentavos:0,
    subscriberMarkupPct:2.32,roundingMode:'ceil',taxPercent:0});
  expect(charge.subscriberChargeCentavos).toBe(640);
});
it('advances after an interrupted final attempt',async()=>{
  const id=schedule();
  db.prepare(`INSERT INTO report_schedule_runs
    (schedule_id,idempotency_key,scheduled_for_utc,started_at,status,attempt_count)
    VALUES (?,'daily:2026-12-01',?,?,'running',3)`).run(id,due,due);
  await tick({now:new Date('2026-12-01T06:10Z')});
  await tick({now:new Date('2026-12-02T06:01Z')});
  expect(db.prepare("SELECT status FROM report_schedule_runs WHERE scheduled_for_utc=?")
    .get('2026-12-02T06:00:00.000Z')).toMatchObject({status:'completed'});
});
it('keeps archive names unique for simultaneous jobs',async()=>{
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(new Date(due));
  const run=(siteId:number)=>writeReportExportFile({reportType:'department_summary',format:'csv',filters:{siteId},generatedBy:'review'});
  const a=await run(1), b=await run(2);
  expect(a.jobId).not.toBe(b.jobId);
  expect(a.fileName).not.toBe(b.fileName);
});
it('reuses the generated report when retrying transport',async()=>{
  schedule();
  await tick({now:new Date(due),transport:{name:'test',isConfigured:true,async deliver(){throw Error('temporary outage');}}});
  const result=await tick({now:new Date('2026-12-01T06:02Z')});
  expect(result.succeeded).toBe(1);
  expect(db.prepare('SELECT id FROM report_jobs').all()).toHaveLength(1);
});
it.each(['daily 09:5','weekly Funday 08:00','monthly 100 06:00'])('rejects invalid cadence %s',raw=>{
  expect(()=>parseScheduleFrequency(raw)).toThrow();
});
import express from 'express';
import http from 'node:http';
import { apiRouter } from '../src/server/routes.ts';
import { hashPassword, signToken } from '../src/server/auth.ts';
it('preserves the selected report filters through schedule creation', async()=>{
  const suf='review';
const adminId = Number(
  db
    .prepare(
      "INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Sched Admin', ?, 'Super Administrator', NULL, ?, 1)"
    )
    .run(`sched_admin_${suf}`, `sa_${suf}@example.com`, hashPassword('SchedPass123!')).lastInsertRowid
);
const token = signToken({
  id: adminId,
  username: `sched_admin_${suf}`,
  fullName: 'Sched Admin',
  email: `sa_${suf}@example.com`,
  role: 'Super Administrator',
  departmentId: null,
});
const app = express();
app.use(express.json());
app.use('/api/v1', apiRouter);
const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as { port: number }).port;
const baseUrl = `http://127.0.0.1:${port}/api/v1`;

  try {
    const filters={departmentUnassigned:true,direction:'OUTBOUND',destinationType:'MOBILE',search:'2004'};
    const response=await fetch(baseUrl+'/reports/schedules',{
method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
body:JSON.stringify({name:'Scoped report',reportType:'department_summary',frequency:'daily 06:00',
  format:'csv',recipients:'ops@example.com',filters})
    });
    expect(response.status).toBe(201);
    const row=db.prepare('SELECT filters_json FROM report_schedules WHERE name=?').get('Scoped report') as {filters_json:string};
    expect(JSON.parse(row.filters_json)).toMatchObject(filters);
  } finally {server.close();}
});

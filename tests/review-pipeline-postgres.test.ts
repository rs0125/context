import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readReviewPipeline } from '../src/lib/review-pipeline';
import { withReadOnlyTransaction } from '../src/lib/db';
import { reviewDetailOutput, reviewSearchOutput, reviewSummaryOutput, validateReviewRequest } from '../src/lib/review-pipeline-query';

const connection = process.env.CONTEXT_REVIEWS_TEST_DATABASE_URL;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const principal = { employeeId: 7, email: 'analyst@example.test', keyId: 'test', scopes: ['reviews:read' as const], isAnalyst: true };
// Explicit local database only. This cross-repository test installs the backend's
// real source DDL and reporting migration, then exercises CE with its real reader.
describe.skipIf(!connection)('review reporting on isolated PostgreSQL', () => {
  const backend = resolve(process.env.REVIEW_REPORTING_BACKEND_ROOT ?? '../Backend_Repository');
  const requireBackend = createRequire(resolve(backend, 'package.json'));
  let owner: pg.Pool, reader: pg.Pool;
  let migrate: (db: unknown, apply?: boolean) => Promise<unknown>;
  let exclusion: (row: unknown) => string | null;
  let beforeHash: string;
  let installed = false;
  const adapter = (client: pg.Pool | pg.PoolClient) => ({
    $executeRawUnsafe: async (sql: string, ...values: unknown[]) => (await client.query(sql, values)).rowCount,
    $queryRawUnsafe: async (sql: string, ...values: unknown[]) => (await client.query(sql, values)).rows,
  });
  const migrationDb = (pool = owner) => ({ ...adapter(pool), $transaction: async (work: (tx: ReturnType<typeof adapter>) => Promise<unknown>) => {
    const client = await pool.connect();
    try { await client.query('BEGIN'); const result = await work(adapter(client)); await client.query('COMMIT'); return result; }
    catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  } });
  const run = (path: string, query = '') => withReadOnlyTransaction(client => readReviewPipeline(client, principal,
    validateReviewRequest(path.split('/'), new URLSearchParams(query))), reader);
  const detail = async (warehouse: number, query = '') => reviewDetailOutput.parse(await run(`reviews/warehouses/${warehouse}`, query));
  const summary = async (query = '') => reviewSummaryOutput.parse(await run('reviews/summary', query));
  const search = async (query = '') => reviewSearchOutput.parse(await run('reviews', query));
  async function hashSource() {
    const hash = createHash('sha256');
    for (const name of ['Warehouse', 'WarehouseFieldReview', 'WarehouseFieldFlag', 'WarehouseFieldReviewEvent', 'WarehouseQaRun', 'WarehouseQaItem', 'WarehouseQaEvent']) {
      const { rows } = await owner.query(`SELECT row_to_json(t)::text AS value FROM public."${name}" t ORDER BY row_to_json(t)::text`);
      hash.update(JSON.stringify(rows));
    }
    return hash.digest('hex');
  }
  beforeAll(async () => {
    const url = new URL(connection!);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.pathname !== '/context_review_pipeline_test') throw new Error('LOCAL_ISOLATED_DATABASE_REQUIRED');
    ({ migrate } = requireBackend('./scripts/migrateReviewReporting.js'));
    ({ exclusion } = requireBackend('./src/warehouseQa/eligibility.js'));
    owner = new pg.Pool({ connectionString: connection, max: 1 });
    // Refuse to adopt or truncate an existing database containing application data.
    const existing = await owner.query("SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','v')");
    if (existing.rowCount) throw new Error('EMPTY_TEST_DATABASE_REQUIRED');
    await owner.query("CREATE ROLE context_engine_runtime LOGIN PASSWORD 'synthetic-reader' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT");
    installed = true;
    // Production provisioning grants public-schema usage; raw-table denial
    // must therefore come from table privileges, not a missing schema grant.
    await owner.query('GRANT USAGE ON SCHEMA public TO context_engine_runtime');
    await requireBackend('./tests/helpers/fieldReviewDatabase.js').createSchema(adapter(owner));
    for (const file of ['fieldReview.sql', 'fieldReviewCancellation.sql', 'warehouseQa.sql']) {
      await owner.query(readFileSync(resolve(backend, 'scripts/sql', file), 'utf8'));
    }
    await owner.query(`INSERT INTO "VerifiedNumber" (id,name,email,phone_number,is_active) VALUES
      (7,'Alice','alice@example.test','private-device-7',true),(8,'Bob','bob@example.test','private-device-8',false);
      INSERT INTO "Warehouse" (id,"warehouseType",address,city,state,zone,"contactPerson","contactNumber",compliances,"ratePerSqft","uploadedBy","totalSpaceSqft")
      SELECT n,'PEB','private-address',CASE WHEN n=2 THEN 'Bhiwandi' ELSE 'Pune' END,'Maharashtra','West','private-owner','+919876543210','Test','22','Alice',ARRAY[50000] FROM generate_series(1,13) n;
      INSERT INTO "WarehouseFieldReview" (id,"warehouseId","assigneeId","createdBy","createdAt","closedAt") VALUES
      ('${id(1)}',1,7,'admin@example.test',now()-interval '60 days',null),
      ('${id(2)}',2,8,'admin@example.test',now()-interval '60 days',null),
      ('${id(3)}',1,7,'admin@example.test',now()-interval '90 days',now()-interval '30 days'),
      ('${id(4)}',3,7,'admin@example.test',now()-interval '60 days',null),
      ('${id(5)}',999,7,'admin@example.test',now()-interval '60 days',null),
      ('${id(6)}',4,8,'admin@example.test','2026-09-01','2026-10-03');`);
    const flags = [
      [11,1,1,'rent','NEEDS_RESPONSE'],[12,1,1,'docks','AWAITING_ADMIN'],[21,2,2,'rent','CHANGES_REQUESTED'],
      [31,3,1,'rent','VERIFIED'],[32,3,1,'docks','CANCELLED'],[41,4,3,'rent','NEEDS_RESPONSE'],[51,5,999,'rent','NEEDS_RESPONSE'],
      ...[61,62,63,64].map(n => [n,6,4,`field${n}`,'VERIFIED']),
    ];
    for (const [flag, review, wh, field, status] of flags) {
      await owner.query(`INSERT INTO "WarehouseFieldFlag" (id,"reviewId","warehouseId","fieldKey","labelSnapshot",comment,explanation,"returnComment","originalValue","proposedValue",status,"createdBy","createdAt","respondedAt","decidedAt")
        VALUES ($1,$2,$3,$4,'Safe label','Call +919876543210 or owner@example.test https://private.example.test/secret','Confirm by owner@example.test','Return: call +919876543210','{"secret":"private-snapshot"}','{"secret":"private-proposal"}',$5,'admin@example.test',now()-interval '60 days',CASE WHEN $5='AWAITING_ADMIN' THEN now()-interval '8 days' END,CASE WHEN $5='VERIFIED' THEN now() END)`,
      [id(Number(flag)),id(Number(review)),wh,field,status]);
    }
    let eventId = 100;
    const event = async (review: number, flag: number | null, action: string, dateSql: string, payload: unknown = {}, actor = 'alice@example.test') =>
      owner.query(`INSERT INTO "WarehouseFieldReviewEvent" (id,"reviewId","flagId",action,"actorEmail","actorName",payload,"createdAt") VALUES ($1,$2,$3,$4,$5,'Safe actor',$6,${dateSql})`,
        [id(eventId++),id(review),flag ? id(flag) : null,action,actor,JSON.stringify(payload)]);
    await event(1,null,'CREATED',"now()-interval '60 days'",{ fields:['rent','docks'],fieldSnapshots:[
      { flagId:id(11),fieldKey:'rent',origin:'AI',qa:{run_id:'main'},originalValue:'private-snapshot' },
      { flagId:id(12),fieldKey:'docks',origin:'HUMAN',qa:{run_id:'main'},originalValue:'private-snapshot' },
    ] });
    await event(1,11,'REOPENED',"now()-interval '5 days'",{ fieldKey:'rent',previousFlagId:id(31) });
    await event(1,12,'SUBMITTED',"now()-interval '8 days'",{ fieldKey:'docks',proposedValue:'private-proposal' });
    await event(1,null,'REVEALED','now()',{ phone:'+919876543210' });
    await event(1,null,'UPLOAD_PREPARED','now()',{ uploadUrl:'https://private.example.test/secret' });
    await event(2,null,'CREATED',"now()-interval '60 days'",{ fields:['rent'],fieldSnapshots:[{flagId:id(21),fieldKey:'rent',originalValue:'private-snapshot'}] });
    await event(2,21,'RETURNED',"now()-interval '20 days'",{fieldKey:'rent'});
    await event(2,null,'REASSIGNED',"now()-interval '19 days'",{from:7,to:8});
    await event(3,null,'CREATED',"now()-interval '90 days'",{fields:['rent','docks'],fieldSnapshots:[{flagId:id(31)},{flagId:id(32)}]});
    await event(3,31,'VERIFIED',"now()-interval '30 days'",{fieldKey:'rent',changed:true});
    await event(3,32,'CANCELLED',"now()-interval '30 days'",{fieldKey:'docks'});
    await event(5,null,'CREATED',"now()-interval '60 days'",{fields:['rent'],fieldSnapshots:[{flagId:id(51)}]});
    await event(6,null,'CREATED',"'2026-09-01'",{fields:['field61','field62','field63','field64'],fieldSnapshots:[61,62,63,64].map(n=>({flagId:id(n)}))});
    for (const [index, stamp] of ['2026-10-01 18:29:59','2026-10-01 18:30:00','2026-10-02 18:29:59.999','2026-10-02 18:30:00'].entries()) {
      await event(6,61+index,'VERIFIED',`'${stamp}'`,{fieldKey:`field${61+index}`,changed:index===1});
    }
    const machine = (key: string, decision: string, reason: string | null = null) => ({field_key:key,label:'Safe label',source:'MACHINE',decision,decision_reason:reason,value:'private-candidate',admin_note:'Owner +919876543210'});
    for (const runId of ['main','old','stale','pilot']) {
      await owner.query(`INSERT INTO "WarehouseQaRun" (id,"requestHash",actor,metadata) VALUES ($1,'private-hash','{"secret":"private-actor"}',$2)`,
        [runId,JSON.stringify({source:runId==='pilot'?'pilot':'warehouse',profile:{policy_version:'test-v1'}})]);
    }
    const items = [
      {run:'main',wh:5,status:'COMPLETED',result:{stage:'AI_REVIEW',candidates:[machine('rent','PENDING'),machine('docks','REJECTED','INCORRECT')],clean_reviews:{x:{covered:true}}}},
      {run:'main',wh:6,status:'QUEUED',result:null},{run:'main',wh:7,status:'RUNNING',result:null},{run:'main',wh:8,status:'FAILED',result:null},
      {run:'main',wh:1,status:'COMPLETED',result:{stage:'ASSIGNED',handoff:{review_id:id(1)},candidates:[machine('rent','APPROVED'),
        {field_key:'docks',source:'ADMIN',decision:'APPROVED',evaluation_label:'ADMIN_FOUND_MISS'},
        {field_key:'media',source:'ADMIN',decision:'APPROVED',evaluation_label:'COVERAGE_GAP'}]}},
      {run:'main',wh:9,status:'FAILED',result:{stage:'AI_REVIEW',candidates:[],coverage:{ai_status:'failed'}}},
      {run:'main',wh:10,status:'SKIPPED',type:'RCC',result:null},
      {run:'main',wh:11,status:'COMPLETED',broker:' YES ',result:{stage:'AI_REVIEW',candidates:[]}},
      {run:'main',wh:12,status:'COMPLETED',type:'RCC',result:{stage:'AI_REVIEW',candidates:[]}},
      {run:'main',wh:999,status:'COMPLETED',result:{stage:'AI_REVIEW',candidates:[]}},
      {run:'old',wh:5,status:'COMPLETED',result:{stage:'SUPERSEDED',candidates:[machine('rent','APPROVED')]}},
      {run:'stale',wh:5,status:'COMPLETED',result:{stage:'STALE',candidates:[machine('rent','REJECTED','OTHER')]}},
      {run:'pilot',wh:5,status:'COMPLETED',result:{stage:'AI_REVIEW',candidates:Array.from({length:30},(_,n)=>machine(`field${n}`,'PENDING'))}},
    ];
    for (const item of items) {
      await owner.query(`INSERT INTO "WarehouseQaItem" ("runId","warehouseId",status,snapshot,result,artifact) VALUES ($1,$2,$3,$4,$5,'{"secret":"private-artifact"}')`,
        [item.run,item.wh,item.status,JSON.stringify({fields:{warehouseType:item.type??'PEB',isBroker:item.broker??'No',contactNumber:'+919876543210'}}),item.result ? JSON.stringify(item.result) : null]);
    }
    await owner.query(`INSERT INTO "WarehouseQaEvent" (id,"runId","warehouseId",actor,action,payload,"createdAt") VALUES
      ('${id(200)}','main',5,'{"email":"admin@example.test"}','QA_EVALUATED','{"secret":"private-payload"}',now()-interval '9 days');`);
    // Different microseconds within one displayed millisecond exercise cursor precision.
    await owner.query(`INSERT INTO "WarehouseQaEvent" (id,"runId","warehouseId",actor,action,payload,"createdAt")
      SELECT ('00000000-0000-4000-8000-'||lpad((300+n)::text,12,'0')),'pilot',5,'{}','DECISION','{}',
      ('2026-10-02 18:29:59.123'||lpad(n::text,3,'0')||'Z')::timestamptz FROM generate_series(1,30) n`);
    expect(await migrate(migrationDb())).toMatchObject({ mode:'dry-run',business_writes:false });
    beforeHash = await hashSource();
    await migrate(migrationDb(), true);
    await migrate(migrationDb(), true);
    expect(await hashSource()).toBe(beforeHash);
    url.username='context_engine_runtime';url.password='synthetic-reader';
    reader=new pg.Pool({connectionString:url.toString(),max:1});
  }, 30000);
  afterAll(async () => {
    await reader?.end();
    if (owner) {
      if (installed) {
        await owner.query('DROP SCHEMA IF EXISTS context_review_reporting CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public; DROP ROLE context_engine_runtime');
      }
      await owner.end();
    }
  });
  it('counts mixed native and eligible AI work once and preserves unknown age and inactive assignees', async () => {
    const result=await summary();
    expect(result.report).toBe('backlog');
    if(result.report!=='backlog') throw new Error('Expected backlog');
    expect(result.totals).toMatchObject({records:8,warehouses:8,native_reviews:3,ai_evaluations:5,active_fields:4,employee_fields:3,reviewer_fields:1,
      ai_origin_fields:1,human_origin_fields:2,unknown_origin_fields:1,waiting_7_days_plus:3,unknown_wait_records:3});
    expect(result.processing).toEqual({queued:1,running:1,failed:2,skipped:0});
    expect(result.assignees.find(a=>a.assignee_id===8)).toMatchObject({active:false,metrics:{records:1}});
    const mixed=await detail(1);
    expect(mixed.record).toMatchObject({review_id:id(1),stage:'to_verify',employee_fields:1,reviewer_fields:1,wait_age_days:8});
    expect(mixed.fields.find(f=>f.id===id(11))?.waiting_since).not.toBe(mixed.record.waiting_since);
    expect(mixed.linked_evaluations).toHaveLength(1);
    expect(mixed.linked_evaluations[0]).toMatchObject({stage:'ai_history',ai_stage:'ASSIGNED',linked_review_id:id(1)});
    expect((await detail(3)).record).toMatchObject({unknown_wait_fields:1,wait_age_days:null,unknown_origin_fields:1});
  });
  it.each(['stage=active','stage=to_verify','stage=awaiting_employee','stage=ai_pending','stage=ai_processing','stage=ai_failed','stage=closed','stage=ai_history',
    'assignee_id=8','city=pune','city=unknown','warehouse_id=1','min_wait_days=7','min_wait_days=30'])('keeps summary and search consistent: %s', async query => {
    const total=await summary(query), rows=await search(query);
    if(total.report!=='backlog') throw new Error('Expected backlog');
    expect(total.totals.records).toBe(rows.items.length);
    expect(total.totals.warehouses).toBe(new Set(rows.items.map(r=>r.warehouse_id)).size);
  });
  it('deduplicates warehouse totals across history while keeping a selected old review addressable', async () => {
    const result=await summary('stage=all&warehouse_id=1');
    if(result.report!=='backlog') throw new Error('Expected backlog');
    expect(result.totals).toMatchObject({records:3,warehouses:1});
    expect(result.stages.reduce((n,s)=>n+s.warehouses,0)).toBe(3);
    expect((await detail(1,`review_id=${id(3)}`)).record.stage).toBe('closed');
    expect((await search('warehouse_id=999&stage=all')).items).toEqual([]);
    expect((await detail(999,`review_id=${id(5)}`)).record.warehouse_exists).toBe(false);
    await expect(detail(2,`review_id=${id(1)}`)).rejects.toMatchObject({status:404});
  });
  it('uses event dates and actors, not current assignee, updated timestamps or erased decision state', async () => {
    const result=await summary('report=activity&warehouse_id=4&date_from=2026-10-02&date_to=2026-10-02');
    if(result.report!=='activity') throw new Error('Expected activity');
    expect(result.totals).toMatchObject({verifications:2,values_changed:1,reviews_acted:1,warehouses_acted:1,fields_raised:0});
    expect(result.days.map(d=>d.date)).toEqual(['2026-10-02']);
    expect(result.actors[0].email).toBe('alice@example.test');
    expect((await detail(4)).record.assignee_email).toBe('bob@example.test');
    const other=await summary('report=activity&warehouse_id=4&date_from=2026-10-02&date_to=2026-10-02&actor_email=bob%40example.test');
    if(other.report==='activity') expect(other.totals.verifications).toBe(0);
  });
  it('keeps AI pending/approved/incorrect/misses/coverage gaps separate and excludes superseded runs by default', async () => {
    const result=await summary('report=ai_outcomes');
    expect(result).toMatchObject({report:'ai_outcomes',evaluations:7,warehouses:6,cohort:'eligible_retained_excluding_superseded',
      outcomes:{machine_fields:4,pending:1,approved:1,rejected_incorrect:1,rejected_other:1,human_found_misses:1,coverage_gaps:1,reviewed_clean_fields:1}});
    expect(await summary('report=ai_outcomes&run_id=old')).toMatchObject({evaluations:1,cohort:'explicit_run',outcomes:{approved:1}});
    expect((await detail(9)).record).toMatchObject({stage:'ai_failed',processing_status:'FAILED',ai_status:'failed',wait_age_days:null});
  });
  it('bounds and binds both UUID search and history cursors to their original filters and review', async () => {
    const all=await search('stage=all'), found:string[]=[];
    let cursor:string|null=null;
    do {
      const page=await search(`stage=all&limit=2${cursor?`&cursor=${cursor}`:''}`);
      found.push(...page.items.map(r=>r.id));cursor=page.nextCursor;
    } while(cursor);
    expect(found).toEqual(all.items.map(r=>r.id));
    const first=await search('limit=1');
    await expect(search(`city=Pune&limit=1&cursor=${first.nextCursor}`)).rejects.toMatchObject({status:400});
    const history=await detail(1,'section=history&limit=1');
    expect(history.nextCursor).not.toBeNull();
    const next=await detail(1,`section=history&limit=1&cursor=${history.nextCursor}`);
    expect(next.history[0].id).not.toBe(history.history[0].id);
    await expect(detail(2,`section=history&cursor=${history.nextCursor}`)).rejects.toMatchObject({status:400});
    await expect(detail(1,`section=fields&cursor=${history.nextCursor}`)).rejects.toMatchObject({status:400});
    const fields=await detail(5,'run_id=main&limit=1');
    expect(fields.nextCursor).not.toBeNull();
    expect((await detail(5,`run_id=main&limit=1&cursor=${fields.nextCursor}`)).fields[0].id).not.toBe(fields.fields[0].id);
  });
  it('redacts notes, excludes reveal/upload payloads, and never changes source data', async () => {
    const result=await detail(1), history=await detail(1,'section=history'), ai=await detail(5,'run_id=main');
    expect(result.fields[0].note.redacted).toBe(true);
    expect((await detail(2)).fields[0].reviewer_note.redacted).toBe(true);
    expect(history.history.map(e=>e.action).sort()).toEqual(['CREATED','REOPENED','SUBMITTED']);
    expect((await detail(3)).history_has_start_event).toBe(false);
    expect(JSON.stringify([result,history,ai])).not.toMatch(/private-|9876543210|owner@example/);
    expect(await hashSource()).toBe(beforeHash);
  });
  it('preserves summary, search and detail facts across independent read transactions', async () => {
    for (const [path, query] of [
      ['reviews/summary', ''], ['reviews/summary', 'report=ai_outcomes'],
      ['reviews/summary', 'report=activity&date_from=2026-10-02&date_to=2026-10-02'],
      ['reviews', 'limit=1'], ['reviews/warehouses/1', ''], ['reviews/warehouses/1', 'section=history'],
    ]) expect(await run(path, query)).toEqual(await run(path, query));
  });
  it('bounds large field and history collections without skipping sub-millisecond events', async () => {
    const first=await detail(5,'run_id=pilot'), next=await detail(5,`run_id=pilot&cursor=${first.nextCursor}`);
    expect(first.fields).toHaveLength(25);
    expect(next.fields).toHaveLength(5);
    expect(new Set([...first.fields,...next.fields].map(f=>f.id)).size).toBe(30);
    const history=await detail(5,'run_id=pilot&section=history&limit=10');
    const found=history.history.map(e=>e.id);
    let cursor=history.nextCursor;
    while(cursor) {
      const next=await detail(5,`run_id=pilot&section=history&limit=10&cursor=${cursor}`);
      found.push(...next.history.map(e=>e.id));cursor=next.nextCursor;
    }
    expect(found).toHaveLength(30);
    expect(new Set(found).size).toBe(30);
  });
  it('grants SELECT only on reporting views and denies raw source reads and operational writes', async () => {
    for(const table of ['WarehouseFieldReview','WarehouseFieldFlag','WarehouseFieldReviewEvent','WarehouseQaRun','WarehouseQaItem','WarehouseQaEvent']) {
      await expect(reader.query(`SELECT * FROM public."${table}"`)).rejects.toMatchObject({code:'42501'});
      await expect(reader.query(`DELETE FROM public."${table}"`)).rejects.toMatchObject({code:'42501'});
    }
    await expect(reader.query('DELETE FROM context_review_reporting.events')).rejects.toThrow();
    await expect(reader.query('CREATE TABLE context_review_reporting.unsafe(id int)')).rejects.toMatchObject({code:'42501'});
    expect(await withReadOnlyTransaction(async c=>(await c.query('SHOW transaction_read_only')).rows[0].transaction_read_only,reader)).toBe('on');
  });
  it('matches the backend eligibility policy including whitespace and unknown types', async () => {
    const variants=[{warehouseType:'\u00a0pEb\ufeff'},{warehouseType:'PEB',isBroker:' YES '},{warehouseType:'PEB',warehouseOwnerType:'\u2003Broker\n'},
      {warehouseType:'RCC'},{warehouseType:''},{},{warehouseType:'PEB',isBroker:'no'}];
    for(const fields of variants) {
      await owner.query('BEGIN');
      try {
        await owner.query('UPDATE "WarehouseQaItem" SET snapshot=$1 WHERE "runId"=\'main\' AND "warehouseId"=5',[JSON.stringify({fields})]);
        const row=(await owner.query('SELECT eligible FROM context_review_reporting.reviews WHERE run_id=\'main\' AND warehouse_id=5')).rows[0];
        expect(row.eligible).toBe(exclusion({fields})===null);
      } finally { await owner.query('ROLLBACK'); }
    }
  });
  it('rolls back migration on unsafe pre-existing source grants instead of silently widening access', async () => {
    await owner.query('GRANT SELECT ON public."WarehouseQaItem" TO context_engine_runtime');
    try { await expect(migrate(migrationDb(),true)).rejects.toThrow('REVIEW_REPORTING_GRANTS_UNSAFE'); }
    finally { await owner.query('REVOKE SELECT ON public."WarehouseQaItem" FROM context_engine_runtime'); }
  });
  it('rejects a migration owner whose RLS-filtered view would silently hide source rows', async () => {
    await owner.query("CREATE ROLE context_review_migration_fixture LOGIN PASSWORD 'synthetic-migration' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT");
    const url=new URL(connection!);url.username='context_review_migration_fixture';url.password='synthetic-migration';
    const restricted=new pg.Pool({connectionString:url.toString(),max:1});
    try {
      await owner.query('GRANT USAGE ON SCHEMA public TO context_review_migration_fixture');
      await owner.query('GRANT SELECT ON "Warehouse","VerifiedNumber","WarehouseFieldReview","WarehouseFieldFlag","WarehouseFieldReviewEvent","WarehouseQaRun","WarehouseQaItem","WarehouseQaEvent" TO context_review_migration_fixture');
      expect((await restricted.query('SELECT count(*)::integer AS n FROM "WarehouseFieldReview"')).rows[0].n).toBe(0);
      await expect(migrate(migrationDb(restricted),true)).rejects.toThrow('REVIEW_REPORTING_SOURCE_ACCESS_REQUIRED');
    } finally {
      await restricted.end();
      await owner.query('DROP OWNED BY context_review_migration_fixture; DROP ROLE context_review_migration_fixture');
    }
  });
  describe('contracts with the backend QA producers', () => {
    // Use real enqueue, engine assembly, worker finalization and review actions.
    // Only inference and source loading are synthetic; no provider is called.
    async function createFixture() {
      const { PrismaClient } = requireBackend('@prisma/client');
      const { QaRepository } = requireBackend('./src/warehouseQa/repository.js');
      const { QaService } = requireBackend('./src/warehouseQa/service.js');
      const { QaWorker } = requireBackend('./src/warehouseQa/worker.js');
      const fixtures = requireBackend('./tests/fixtures/warehouseQa.js');
      const db = new PrismaClient({ datasourceUrl: connection, log: [] });
      const repository = new QaRepository(db);
      const snapshot = fixtures.row(13), runId = randomUUID();
      const actor = { email: 'reviewer@example.test', name: 'Synthetic Reviewer' };
      const service = new QaService({ repository, source: { mode: 'warehouse', load: async () => [snapshot] },
        worker: { drain: async () => {} }, runBy: 'reporting-contract-test' });
      return { db, repository, service, runId, actor,
        evaluate: async (failed = false) => {
          // Claim only this fixture, leaving the baseline queue untouched.
          await owner.query('UPDATE "WarehouseQaItem" SET status=\'RUNNING\',attempts=3,"leaseToken"=$1 WHERE "runId"=$2 AND "warehouseId"=13', [randomUUID(), runId]);
          const worker = new QaWorker({ repository, inference: { evaluate: async () => {
            if (failed) throw new Error('Synthetic provider failure');
            return { result: fixtures.result(snapshot), artifact: null };
          } } });
          await worker.process(await repository.item(runId, 13));
          return (await repository.item(runId, 13)).result;
        },
      };
    }
    let fixture: Awaited<ReturnType<typeof createFixture>>;
    beforeEach(async () => {
      fixture = await createFixture();
      await fixture.service.create({ request_id: fixture.runId, warehouse_ids: [13], mode: 'BACKFILL' }, fixture.actor);
    });
    afterEach(async () => {
      if (!fixture) return;
      try {
        for (const table of ['WarehouseQaEvent', 'WarehouseQaItem']) {
          await owner.query(`DELETE FROM "${table}" WHERE "runId"=$1`, [fixture.runId]);
        }
        await owner.query('DELETE FROM "WarehouseQaRun" WHERE id=$1', [fixture.runId]);
      } finally { await fixture.db.$disconnect(); }
    });
    it('retains the initial enqueue event before an evaluation exists', async () => {
      const response = await detail(13, `run_id=${fixture.runId}&section=history`);
      expect(response.record).toMatchObject({ stage: 'ai_processing', processing_status: 'QUEUED' });
      expect(response.history_has_start_event).toBe(true);
      expect(response.history).toEqual([expect.objectContaining({ action: 'QA_QUEUED', actor_email: fixture.actor.email, field_key: null })]);
    });
    it('finds real failed results, ages from the failure and retains a manual retry', async () => {
      const result = await fixture.evaluate(true);
      expect(result.stage).toBe('AI_REVIEW');
      const failed = await search('warehouse_id=13&stage=ai_failed');
      expect(failed.items).toHaveLength(1);
      expect(failed.items[0]).toMatchObject({ run_id: fixture.runId, processing_status: 'FAILED', wait_age_days: 0 });
      const history = await detail(13, `run_id=${fixture.runId}&section=history`);
      expect(failed.items[0].waiting_since).toBe(history.history.find(e => e.action === 'QA_EVALUATION_FAILED')?.occurred_at);
      expect(await summary('warehouse_id=13&stage=ai_failed')).toMatchObject({ totals: { records: 1, unknown_wait_records: 0 }, processing: { failed: 1 } });
      expect((await search('warehouse_id=13&stage=ai_pending')).items).toEqual([]);
      await fixture.service.mutate(fixture.runId, 13, 'retry', { request_id: randomUUID(), expected_version: result.version }, fixture.actor);
      const retried = await detail(13, `run_id=${fixture.runId}&section=history`);
      expect(retried.record).toMatchObject({ stage: 'ai_processing', processing_status: 'QUEUED', ai_status: 'RETRYING', waiting_since: null });
      expect(retried.history.map(e => e.action).sort()).toEqual(['QA_EVALUATION_FAILED', 'QA_QUEUED', 'RETRY']);
      expect(retried.history.find(e => e.action === 'RETRY')).toMatchObject({ actor_email: fixture.actor.email, field_key: null });
      expect((await search('warehouse_id=13&stage=ai_failed')).items).toEqual([]);
    });
    it('keeps superseded failed evaluations in history', async () => {
      const result = await fixture.evaluate(true);
      await fixture.repository.saveResult(fixture.runId, 13, { ...result, stage: 'SUPERSEDED' });
      expect((await search('warehouse_id=13')).items).toEqual([]);
      expect((await search('warehouse_id=13&stage=ai_failed')).items).toEqual([]);
      expect((await detail(13, `run_id=${fixture.runId}`)).record).toMatchObject({ stage: 'ai_history', ai_stage: 'SUPERSEDED', processing_status: 'FAILED', waiting_since: null });
    });
    it('returns real pending finding explanations when admin notes are empty', async () => {
      const result = await fixture.evaluate();
      const response = await detail(13, `run_id=${fixture.runId}`);
      expect(response.fields.length).toBeGreaterThan(0);
      for (const field of response.fields) {
        const candidate = result.candidates.find((c: { field_key: string }) => c.field_key === field.field_key);
        expect(candidate.admin_note).toBe('');
        expect(candidate.findings.length).toBeGreaterThan(0);
        expect(field.note.text).toBeTruthy();
        expect(field.note.text!.length).toBeLessThanOrEqual(500);
      }
    });
    it('deduplicates finding text, redacts before truncation and prefers an explicit admin note', async () => {
      const result = await fixture.evaluate();
      const field = (await detail(13, `run_id=${fixture.runId}`)).fields[0];
      const candidate = result.candidates.find((c: { field_key: string }) => c.field_key === field.field_key);
      const finding = { ...candidate.findings[0], explanation: 'Confirm the recorded measurement.' };
      candidate.findings = [finding, finding];
      candidate.admin_note = '   ';
      await fixture.repository.saveResult(fixture.runId, 13, result);
      const note = async () => (await detail(13, `run_id=${fixture.runId}`)).fields.find(f => f.field_key === field.field_key)!.note;
      expect((await note()).text).toBe(finding.explanation);
      candidate.findings = [{ ...finding, explanation: `${'Check '.repeat(96)}owner@example.test +919876543210 https://private.example.test/secret ${'More context. '.repeat(50)}`,
        evidence: [{ quote: 'private-evidence', source_ref: 'private-reference' }] }];
      candidate.value = 'private-value';
      await fixture.repository.saveResult(fixture.runId, 13, result);
      const protectedNote = await note();
      expect(protectedNote).toMatchObject({ redacted: true, truncated: true });
      expect(protectedNote.text!.length).toBeLessThanOrEqual(500);
      expect(JSON.stringify(await detail(13, `run_id=${fixture.runId}`))).not.toMatch(/owner@example|9876543210|private-/);
      candidate.admin_note = 'Explicit reviewer explanation.';
      await fixture.repository.saveResult(fixture.runId, 13, result);
      expect((await note()).text).toBe(candidate.admin_note);
    });
    it('keeps approval separate from handoff and records the affected field from a real action', async () => {
      const result = await fixture.evaluate();
      const field = result.candidates[0].field_key;
      await fixture.service.mutate(fixture.runId, 13, 'decision', { request_id: randomUUID(), expected_version: result.version,
        field_key: field, decision: 'APPROVED', note: 'Synthetic approval' }, fixture.actor);
      const history = await detail(13, `run_id=${fixture.runId}&section=history`);
      expect(history.history.find(e => e.action === 'DECISION')).toMatchObject({ field_key: field, actor_email: fixture.actor.email });
      expect(history.record).toMatchObject({ stage: 'ai_pending', ai_stage: 'AI_REVIEW', linked_review_id: null });
      const report = await summary(`report=ai_outcomes&warehouse_id=13&run_id=${fixture.runId}`);
      expect(report).toMatchObject({ outcomes: { approved: 1 } });
      expect(report.guidance).toContain('Approval alone leaves AI review pending');
      expect((await owner.query('SELECT count(*)::integer AS n FROM "WarehouseFieldReview" WHERE "warehouseId"=13')).rows[0].n).toBe(0);
    });
  });
  it('reports a larger queue within the existing read transaction budgets', async () => {
    // Exercise the correlated history lookups with thousands of records, not
    // just a tiny fixture that would hide a repeated whole-event-table scan.
    await owner.query(`INSERT INTO "Warehouse" (id,"warehouseType",address,city,state,zone,"contactPerson","contactNumber",compliances,"ratePerSqft","uploadedBy","totalSpaceSqft")
      SELECT n,'PEB','private-address','Load fixture','Maharashtra','West','private-owner','+919876543210','Test','22','Alice',ARRAY[50000] FROM generate_series(100001,102000) n;
      INSERT INTO "WarehouseFieldReview" (id,"warehouseId","assigneeId","createdBy")
      SELECT md5('load-review-'||n)::uuid::text,n,7,'admin@example.test' FROM generate_series(100001,102000) n;
      INSERT INTO "WarehouseFieldFlag" (id,"reviewId","warehouseId","fieldKey",comment,"originalValue",status,"respondedAt")
      SELECT md5('load-flag-'||n||'-'||f)::uuid::text,md5('load-review-'||n)::uuid::text,n,'field'||f,'Synthetic','null',
      CASE WHEN f=1 THEN 'AWAITING_ADMIN' ELSE 'NEEDS_RESPONSE' END,CASE WHEN f=1 THEN now()-interval '8 days' END
      FROM generate_series(100001,102000) n CROSS JOIN generate_series(1,4) f;
      INSERT INTO "WarehouseFieldReviewEvent" (id,"reviewId",action,"actorEmail","actorName",payload)
      SELECT md5('load-event-'||n)::uuid::text,md5('load-review-'||n)::uuid::text,'CREATED','admin@example.test','Admin',
        jsonb_build_object('fields',jsonb_build_array('field1','field2','field3','field4'),'fieldSnapshots',
          (SELECT jsonb_agg(jsonb_build_object('flagId',md5('load-flag-'||n||'-'||f)::uuid::text)) FROM generate_series(1,4) f))
      FROM generate_series(100001,102000) n;
      ANALYZE "Warehouse"; ANALYZE "WarehouseFieldReview"; ANALYZE "WarehouseFieldFlag"; ANALYZE "WarehouseFieldReviewEvent";`);
    const result=await summary('city=Load+fixture');
    if(result.report!=='backlog') throw new Error('Expected backlog');
    expect(result.totals).toMatchObject({records:2000,warehouses:2000,active_fields:8000,reviewer_fields:2000,employee_fields:6000});
    const page=await search('city=Load+fixture&limit=25');
    expect(page.items).toHaveLength(25);
    expect(page.pagination.has_more).toBe(true);
  },15000);
});

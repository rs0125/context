import type { PoolClient } from 'pg';
import { requireScope, type Principal } from './auth';
import { HttpError } from './errors';
import { buildPagination } from './query-pagination';
import { sanitizeLabel } from './privacy';
import { redactCrmText } from './crm-redaction';
import { REVIEW_GUIDANCE, REVIEW_SCOPE, reviewDates, reviewDetailOutput, reviewRecordOutput,
  reviewSearchOutput, reviewSummaryOutput, type ReviewFilters, type ReviewRequest } from './review-pipeline-query';

type Row = Record<string, unknown> & { id: string | number };
const activeStages = ['ai_processing','ai_pending','ai_failed','awaiting_employee','to_verify'];
const iso = (value: unknown): string | null => value == null ? null : new Date(value as string).toISOString();
const email = (value: unknown) => typeof value === 'string' && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value) && value.length <= 254 ? value.toLowerCase() : null;
function parameters() {
  const values: unknown[] = [];
  return { values, bind: (value: unknown) => { values.push(value); return `$${values.length}`; } };
}
function locationWhere(input: ReviewFilters, bind: (v: unknown) => string, alias = 'r') {
  const where: string[] = [];
  if (input.warehouse_id) where.push(`${alias}.warehouse_id=${bind(input.warehouse_id)}`);
  for (const key of ['city','state'] as const) if (input[key]) where.push(`lower(${alias}.${key})=lower(${bind(input[key])})`);
  return where;
}
function queueWhere(input: ReviewFilters, bind: (v: unknown) => string, now: Date) {
  const where = ['r.warehouse_exists', "(r.kind='field_review' OR (r.eligible AND r.source_mode='warehouse'))", ...locationWhere(input, bind)];
  const stage = input.stage ?? 'active';
  if (stage === 'active') where.push(`r.stage=ANY(${bind(activeStages)}::text[])`);
  else if (stage !== 'all') where.push(`r.stage=${bind(stage)}`);
  if (input.assignee_id) where.push(`r.assignee_id=${bind(input.assignee_id)}`);
  if (input.min_wait_days !== undefined) where.push(`r.waiting_since<=${bind(new Date(now.getTime()-input.min_wait_days*86400000).toISOString())}::timestamptz`);
  return where.join(' AND ');
}
function context(input: ReviewRequest['input'], basis: 'current_state' | 'event_time' | 'current_evaluation_decisions', now: Date) {
  const dates = reviewDates('date_from' in input ? input : {}, now);
  // Retrieval time already lives in the API envelope's meta.generatedAt.
  // Keep report data stable so a repeated read can verify unchanged facts.
  return { source: 'wag_review_pipeline' as const, read_only: true as const, timezone: 'Asia/Kolkata' as const,
    guidance: REVIEW_GUIDANCE, query_context: { date_basis: basis, start_at: dates.start_at, end_before: dates.end_before,
      filters: Object.fromEntries(Object.entries(input).filter(([key, value]) => value !== undefined && !['cursor','limit'].includes(key))) } };
}
function record(row: Row, now: Date) {
  const result = Object.fromEntries(Object.keys(reviewRecordOutput.shape).map(key => [key, row[key]]));
  for (const key of ['created_at','closed_at','waiting_since']) result[key] = iso(row[key]);
  for (const key of ['city','state','assignee_name','policy_version','ai_stage','processing_status','ai_status','source_mode']) result[key] = sanitizeLabel(row[key]);
  result.assignee_email = email(row.assignee_email);
  result.wait_age_days = row.waiting_since ? Math.max(0, Math.floor((now.getTime()-new Date(iso(row.waiting_since)!).getTime())/86400000)) : null;
  result.source_path = `/api/v1/reviews/warehouses/${row.warehouse_id}?${row.kind === 'field_review' ? 'review_id='+encodeURIComponent(String(row.review_id)) : 'run_id='+encodeURIComponent(String(row.run_id))}`;
  return reviewRecordOutput.parse(result);
}
function pagination(input: { limit?: number }, rows: Row[], cursorFor: (r: Row) => string) {
  const limit = input.limit ?? 25, hasMore = rows.length > limit;
  return { rows: rows.slice(0,limit), nextCursor: hasMore ? cursorFor(rows[limit-1]) : null,
    pagination: { limit, has_more: hasMore, snapshot: false as const } };
}
const count = (predicate: string) => `count(*) FILTER (WHERE ${predicate})::integer`;
const sum = (column: string) => `coalesce(sum(${column}),0)::integer`;
function backlogMetrics(now: string) {
  return `count(*)::integer AS records, count(DISTINCT warehouse_id)::integer AS warehouses,
    ${count("kind='field_review'")} AS native_reviews, ${count("kind='ai_evaluation'")} AS ai_evaluations,
    ${sum('employee_fields+reviewer_fields')} AS active_fields,
    ${['employee_fields','reviewer_fields','verified_fields','cancelled_fields'].map(key => `${sum(key)} AS ${key}`).join(',')},
    ${sum("CASE WHEN kind='field_review' THEN ai_fields ELSE 0 END")} AS ai_origin_fields,
    ${sum("CASE WHEN kind='field_review' THEN human_fields ELSE 0 END")} AS human_origin_fields,
    ${sum("CASE WHEN kind='field_review' THEN unknown_origin_fields ELSE 0 END")} AS unknown_origin_fields,
    ${count(`waiting_since<=${now}::timestamptz-interval '7 days'`)} AS waiting_7_days_plus,
    ${count(`waiting_since<=${now}::timestamptz-interval '30 days'`)} AS waiting_30_days_plus,
    ${count("stage IN ('ai_pending','ai_failed','awaiting_employee','to_verify') AND (waiting_since IS NULL OR unknown_wait_fields>0)")} AS unknown_wait_records`;
}
const activityMetrics = `${sum("CASE WHEN action='CREATED' THEN affected_fields ELSE 0 END")} AS fields_raised,
  ${count("action='SUBMITTED'")} AS submissions, ${count("action='VERIFIED'")} AS verifications,
  ${count("action='VERIFIED' AND value_changed")} AS values_changed,
  ${count("action='RETURNED'")} AS returns, ${count("action='REOPENED'")} AS reopens,
  ${count("action='CANCELLED'")} AS cancellations, ${count("action='REASSIGNED'")} AS reassignments,
  count(DISTINCT review_id)::integer AS reviews_acted, count(DISTINCT warehouse_id)::integer AS warehouses_acted`;

async function summary(client: PoolClient, request: Extract<ReviewRequest, { operation: 'summary' }>, now: Date) {
  const input = request.input, p = parameters();
  if (input.report === 'activity') {
    const dates = reviewDates(input, now);
    const where = ["e.kind='field_review'", 'r.warehouse_exists', ...locationWhere(input, p.bind),
      `e.occurred_at>=${p.bind(dates.start_at)}::timestamptz`, `e.occurred_at<${p.bind(dates.end_before)}::timestamptz`];
    if (input.actor_email) where.push(`lower(e.actor_email)=${p.bind(input.actor_email)}`);
    const selected = `WITH selected AS (SELECT e.* FROM context_review_reporting.events e
      JOIN context_review_reporting.reviews r ON r.review_id=e.review_id WHERE ${where.join(' AND ')})`;
    const totals = (await client.query(`${selected} SELECT ${activityMetrics} FROM selected`, p.values)).rows[0];
    const days = (await client.query(`${selected} SELECT to_char(occurred_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD') AS date,
      ${activityMetrics} FROM selected GROUP BY 1 ORDER BY 1`, p.values)).rows;
    const actors = (await client.query(`${selected} SELECT lower(actor_email) AS email, ${activityMetrics}
      FROM selected GROUP BY 1 ORDER BY count(*) DESC, lower(actor_email) NULLS LAST LIMIT 101`, p.values)).rows;
    return reviewSummaryOutput.parse({ ...context(input,'event_time',now), report: 'activity', totals,
      days: days.map(({date,...metrics}) => ({ date, metrics })),
      actors: actors.slice(0,100).map(({email: actor,...metrics}) => ({ email: email(actor), metrics })), actors_truncated: actors.length>100 });
  }
  if (input.report === 'ai_outcomes') {
    const where = ["r.kind='ai_evaluation'", 'r.warehouse_exists', 'r.eligible', "r.source_mode='warehouse'", ...locationWhere(input,p.bind)];
    if (input.run_id) where.push(`r.run_id=${p.bind(input.run_id)}`);
    else where.push("r.ai_stage IS DISTINCT FROM 'SUPERSEDED'");
    const selected = `WITH selected AS (SELECT r.* FROM context_review_reporting.reviews r WHERE ${where.join(' AND ')})`;
    const totals = (await client.query(`${selected} SELECT count(*)::integer AS evaluations, count(DISTINCT warehouse_id)::integer AS warehouses,
      ${sum('reviewed_clean_fields')} AS reviewed_clean_fields FROM selected`, p.values)).rows[0];
    const outcomes = (await client.query(`${selected} SELECT
      ${count("f.origin='AI'")} AS machine_fields,
      ${count("f.origin='AI' AND f.decision='PENDING'")} AS pending,
      ${count("f.origin='AI' AND f.decision='APPROVED'")} AS approved,
      ${count("f.origin='AI' AND f.decision='REJECTED' AND f.decision_reason='INCORRECT'")} AS rejected_incorrect,
      ${count("f.origin='AI' AND f.decision='REJECTED' AND f.decision_reason IS DISTINCT FROM 'INCORRECT'")} AS rejected_other,
      ${count("f.origin='HUMAN' AND f.evaluation_label='ADMIN_FOUND_MISS'")} AS human_found_misses,
      ${count("f.origin='HUMAN' AND f.evaluation_label='COVERAGE_GAP'")} AS coverage_gaps
      FROM selected r JOIN context_review_reporting.fields f ON f.run_id=r.run_id AND f.warehouse_id=r.warehouse_id`, p.values)).rows[0];
    return reviewSummaryOutput.parse({ ...context(input,'current_evaluation_decisions',now), report:'ai_outcomes',
      evaluations:totals.evaluations, warehouses:totals.warehouses, outcomes: { ...outcomes, reviewed_clean_fields:totals.reviewed_clean_fields },
      cohort:input.run_id ? 'explicit_run' : 'eligible_retained_excluding_superseded' });
  }
  const where = queueWhere(input,p.bind,now), stamp=p.bind(now.toISOString());
  const selected = `WITH selected AS (SELECT r.* FROM context_review_reporting.reviews r WHERE ${where})`;
  const metrics = backlogMetrics(stamp);
  const totals = (await client.query(`${selected} SELECT ${metrics} FROM selected`,p.values)).rows[0];
  const stages = (await client.query(`${selected} SELECT stage, count(*)::integer AS records, count(DISTINCT warehouse_id)::integer AS warehouses
    FROM selected GROUP BY stage ORDER BY stage`, p.values.slice(0,-1))).rows;
  const assignees = (await client.query(`${selected} SELECT assignee_id, max(assignee_name) AS name, bool_or(assignee_active) AS active,
    ${metrics} FROM selected WHERE assignee_id IS NOT NULL GROUP BY assignee_id ORDER BY count(*) DESC, assignee_id LIMIT 101`,p.values)).rows;
  const processing = (await client.query(`${selected} SELECT
    ${count("processing_status='QUEUED'")} AS queued, ${count("processing_status='RUNNING'")} AS running,
    ${count("processing_status='FAILED'")} AS failed, ${count("processing_status='SKIPPED'")} AS skipped FROM selected`,p.values.slice(0,-1))).rows[0];
  return reviewSummaryOutput.parse({ ...context(input,'current_state',now), report:'backlog', totals, stages,
    assignees:assignees.slice(0,100).map(({assignee_id,name,active,...metrics}) => ({ assignee_id,name:sanitizeLabel(name),active,metrics })),
    assignees_truncated:assignees.length>100, processing });
}

async function search(client: PoolClient, input: ReviewFilters, now: Date) {
  const p=parameters(), where=queueWhere(input,p.bind,now);
  // Bind stable filter values, not the moving clock used for age calculations.
  const query = new URLSearchParams(Object.entries(input).map(([key,value])=>[key,String(value)]));
  const paging=buildPagination(query,{ idColumn:'r.id', idType:'uuid', sortColumns:{}, filterContext:{ kind:'review_pipeline' } },p.bind);
  const rows=(await client.query(`SELECT r.* FROM context_review_reporting.reviews r
    WHERE ${[where,...paging.where].join(' AND ')} ORDER BY ${paging.orderBy} LIMIT ${p.bind((input.limit??25)+1)}`,p.values)).rows;
  const page=pagination(input,rows,paging.cursorFor);
  return reviewSearchOutput.parse({ ...context(input,'current_state',now), items:page.rows.map(row=>record(row,now)), nextCursor:page.nextCursor,pagination:page.pagination });
}

async function detail(client: PoolClient, input: Extract<ReviewRequest,{operation:'detail'}>['input'], now:Date) {
  const p=parameters(), where=[`r.warehouse_id=${p.bind(input.warehouse_id)}`];
  if(input.review_id) where.push(`r.review_id=${p.bind(input.review_id)}`);
  else if(input.run_id) where.push(`r.run_id=${p.bind(input.run_id)}`);
  else where.push("(r.kind='field_review' OR (r.eligible AND r.source_mode='warehouse'))");
  const row=(await client.query(`SELECT r.* FROM context_review_reporting.reviews r WHERE ${where.join(' AND ')}
    ORDER BY CASE WHEN stage IN ('to_verify','awaiting_employee') THEN 0 WHEN stage IN ('ai_pending','ai_processing','ai_failed') THEN 1 ELSE 2 END,
      created_at DESC, id LIMIT 1`,p.values)).rows[0];
  if(!row) throw new HttpError(404,'REVIEW_NOT_FOUND','No matching review is available for this warehouse.');
  const section=input.section??'fields', q=parameters();
  const clause=row.kind==='field_review' ? `r.review_id=${q.bind(row.review_id)}` : `r.run_id=${q.bind(row.run_id)} AND r.warehouse_id=${q.bind(row.warehouse_id)}`;
  const query=new URLSearchParams(Object.entries(input).map(([key,value])=>[key,String(value)]));
  // pg decodes timestamptz to millisecond Dates. Match that precision in SQL so
  // distinct microsecond AI events cannot disappear across a cursor boundary.
  const paging=buildPagination(query,{idColumn:'r.id',idType:'uuid',sortColumns: section==='history'?{occurred_desc:"date_trunc('milliseconds',r.occurred_at)"}:{},defaultSort:section==='history'?'occurred_desc':'id_asc',filterContext:{record:row.id,section}},q.bind);
  const rows=(await client.query(`SELECT r.*${section==='history'?',r.occurred_at AS sort_value':''} FROM context_review_reporting.${section==='history'?'events':'fields'} r
    WHERE ${[clause,...paging.where].join(' AND ')} ORDER BY ${paging.orderBy} LIMIT ${q.bind((input.limit??25)+1)}`,q.values)).rows;
  const page=pagination(input,rows,paging.cursorFor);
  const historyPresent=(await client.query(`SELECT EXISTS (SELECT 1 FROM context_review_reporting.events
    WHERE ${row.kind==='field_review'?'review_id=$1 AND action=\'CREATED\'':'run_id=$1 AND warehouse_id=$2 AND action=\'QA_QUEUED\''}) AS present`,
    row.kind==='field_review'?[row.review_id]:[row.run_id,row.warehouse_id])).rows[0].present;
  const linked=row.kind==='field_review'?(await client.query(`SELECT * FROM context_review_reporting.reviews WHERE kind='ai_evaluation'
    AND linked_review_id=$1 AND warehouse_id=$2 ORDER BY created_at DESC,id LIMIT 11`,[row.review_id,row.warehouse_id])).rows:[];
  return reviewDetailOutput.parse({ ...context(input,'current_state',now),record:record(row,now),section,
    fields:section==='fields'?page.rows.map(f=>({ id:f.id,field_key:sanitizeLabel(f.field_key),label:sanitizeLabel(f.label,200),
      status:f.status,origin:f.origin,created_at:iso(f.created_at),responded_at:iso(f.responded_at),decided_at:iso(f.decided_at),waiting_since:iso(f.waiting_since),
      raised_by:email(f.raised_by),responded_by:email(f.responded_by),decided_by:email(f.decided_by),
      note:redactCrmText(f.note,{maxCharacters:500}),response_note:redactCrmText(f.response_note,{maxCharacters:500}),reviewer_note:redactCrmText(f.reviewer_note,{maxCharacters:500}),
      decision:sanitizeLabel(f.decision),decision_reason:sanitizeLabel(f.decision_reason),evaluation_label:sanitizeLabel(f.evaluation_label),qa_run_id:f.qa_run_id,
    })):[],
    history:section==='history'?page.rows.map(e=>({id:e.id,action:e.action,occurred_at:iso(e.occurred_at),actor_email:email(e.actor_email),actor_name:sanitizeLabel(e.actor_name),field_key:sanitizeLabel(e.field_key),affected_fields:e.affected_fields,value_changed:e.value_changed})):[],
    linked_evaluations:linked.slice(0,10).map(r=>record(r,now)),linked_evaluations_truncated:linked.length>10,
    history_has_start_event:historyPresent,nextCursor:page.nextCursor,pagination:page.pagination,
  });
}

/** Runs on the API's existing read-only, repeatable-read transaction after live authorization. */
export async function readReviewPipeline(client:PoolClient,principal:Principal,request:ReviewRequest) {
  requireScope(principal,REVIEW_SCOPE);
  if(!principal.isAnalyst) throw new HttpError(403,'FORBIDDEN','Current admin or Analyst access is required.');
  try {
    const now=new Date((await client.query('SELECT transaction_timestamp() AS now')).rows[0].now);
    if(request.operation==='summary') return await summary(client,request,now);
    if(request.operation==='search') return await search(client,request.input,now);
    return await detail(client,request.input,now);
  } catch(error) {
    if(error instanceof HttpError) throw error;
    const code=typeof error==='object'&&error!==null&&'code' in error?error.code:null;
    if(['42P01','42501','42703'].includes(String(code))) throw new HttpError(503,'REVIEW_REPORTING_SETUP_REQUIRED','Review reporting projections or reader permissions are unavailable.');
    throw new HttpError(503,'REVIEW_SOURCE_UNAVAILABLE','Review reporting is temporarily unavailable.');
  }
}

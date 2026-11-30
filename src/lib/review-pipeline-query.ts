import { z } from 'zod';
import { HttpError } from './errors';
import { clockContext, resolveDateQuery } from './query-time';

export const REVIEW_SCOPE = 'reviews:read' as const;
export const REVIEW_STAGES = ['active', 'ai_processing', 'ai_pending', 'ai_failed', 'awaiting_employee', 'to_verify', 'closed', 'ai_history', 'all'] as const;
export const REVIEW_GUIDANCE = 'Read-only warehouse field-review reporting for admins and Analysts. Use summary for totals, search for requested examples, and read for one warehouse. Counts distinguish warehouses, review records, fields and events; source and historical groups can overlap. Candidate approval, confirmed handoff and native verification are separate steps. Approval alone leaves AI review pending; ASSIGNED_LOCAL is staged only, and linked_review_id identifies a created native review. To verify takes precedence when any field awaits a reviewer, even if others still await the employee. There is no assigned verifier; the flagger is not its owner. Activity dates select recorded events in IST, not current status or historical whole-review completions. Waiting age is oldest known current-stage wait, not effort or an SLA. Missing history is unknown. AI outcomes describe selected reviewed findings, not population accuracy. Never start, retry, assign, approve or reveal contacts through these tools.';
const warehouseId = z.number().int().positive().max(2147483647);
const runId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const filters = {
  warehouse_id: warehouseId.optional(),
  city: z.string().trim().min(1).max(100).optional(),
  state: z.string().trim().min(1).max(100).optional(),
};
const queueFilters = {
  ...filters,
  stage: z.enum(REVIEW_STAGES).describe('Default active. ai_failed selects current failed checks, including retained AI_REVIEW results. ai_pending selects AI review awaiting decisions or confirmation. closed and ai_history are retained outcomes.').optional(),
  assignee_id: warehouseId.describe('Employee ID returned in a report. Selects native employee reviews only.').optional(),
  min_wait_days: z.number().int().min(0).max(36500).describe('Oldest known current-stage wait in elapsed 24-hour days. Unknown ages cannot match.').optional(),
};
const date = z.string().regex(/^[1-9]\d{3}-\d{2}-\d{2}$/);
const page = {
  limit: z.number().int().min(1).max(25).optional(),
  cursor: z.string().min(1).max(1024).describe('Use nextCursor with unchanged filters and section. Each page is a fresh snapshot.').optional(),
};
export const reviewSummaryInput = z.object({
  report: z.enum(['backlog', 'activity', 'ai_outcomes']).describe('Default backlog. Activity requires paired dates. AI outcomes are current decisions on retained eligible warehouse evaluations; superseded evaluations require an explicit run_id.').optional(),
  ...queueFilters,
  date_from: date.describe('Activity only: inclusive event date in Asia/Kolkata.').optional(),
  date_to: date.describe('Activity only: inclusive final event date, no future dates; maximum 366 days.').optional(),
  actor_email: z.string().email().max(254).describe('Activity only: exact recorded actor, independent of the current assignee.').optional(),
  run_id: runId.describe('AI outcomes only: exact evaluation batch.').optional(),
}).strict();
export const reviewSearchInput = z.object({ ...queueFilters, ...page }).strict();
export const reviewDetailInput = z.object({
  warehouse_id: warehouseId,
  review_id: z.string().uuid().describe('Optional exact native review ID, including an older review.').optional(),
  run_id: runId.describe('Optional exact AI evaluation batch for this warehouse. Mutually exclusive with review_id.').optional(),
  section: z.enum(['fields', 'history']).describe('Default fields. Use history for bounded recorded actions.').optional(),
  ...page,
}).strict();
export type ReviewFilters = z.infer<typeof reviewSearchInput>;
export type ReviewRequest =
  | { operation: 'summary'; input: z.infer<typeof reviewSummaryInput> }
  | { operation: 'search'; input: z.infer<typeof reviewSearchInput> }
  | { operation: 'detail'; input: z.infer<typeof reviewDetailInput> };

export function reviewDates(input: { date_from?: string; date_to?: string }, now: Date) {
  const query = new URLSearchParams();
  if (input.date_from) query.set('date_from', input.date_from);
  if (input.date_to) query.set('date_to', input.date_to);
  if (input.date_from || input.date_to) query.set('date_field', 'event');
  return resolveDateQuery(query, ['created', 'event'], now);
}
export function validateReviewRequest(path: string[], query: URLSearchParams, now = new Date()): ReviewRequest {
  const operation = path.join('/') === 'reviews/summary' ? 'summary' : path.join('/') === 'reviews' ? 'search'
    : path.length === 3 && path[0] === 'reviews' && path[1] === 'warehouses' ? 'detail' : null;
  if (!operation) throw new HttpError(404, 'NOT_FOUND', 'Endpoint not found.');
  const schema = operation === 'summary' ? reviewSummaryInput : operation === 'search' ? reviewSearchInput : reviewDetailInput.omit({ warehouse_id: true });
  const invalid = (message: string): never => { throw new HttpError(422, 'INVALID_REVIEW_QUERY', message); };
  const values: Record<string, unknown> = {};
  for (const [key, value] of query) {
    if (Object.hasOwn(values, key) || !Object.hasOwn(schema.shape, key)) invalid('Unsupported or duplicate review report parameter.');
    values[key] = ['warehouse_id', 'assignee_id', 'min_wait_days', 'limit'].includes(key) ? (/^\d+$/.test(value) ? Number(value) : NaN) : value;
  }
  if (!schema.safeParse(values).success) invalid('Use the review report schema, valid identifiers and a page limit from 1 to 25.');
  if (operation === 'detail') {
    const detail = reviewDetailInput.safeParse({ ...values, warehouse_id: /^\d+$/.test(path[2]) ? Number(path[2]) : NaN });
    if (!detail.success) return invalid('warehouse_id must be a positive integer.');
    if (detail.data.review_id && detail.data.run_id) invalid('Choose review_id or run_id, not both.');
    return { operation, input: detail.data };
  }
  if (operation === 'search') {
    const input = reviewSearchInput.parse(values);
    if (input.min_wait_days !== undefined && input.stage && ['closed', 'ai_history', 'all'].includes(input.stage)) invalid('Waiting age applies only to current work.');
    return { operation, input };
  }
  const input = reviewSummaryInput.parse(values);
  input.report ??= 'backlog';
  if (input.actor_email) input.actor_email = input.actor_email.toLowerCase();
  if (input.report === 'activity') {
    if (!input.date_from || !input.date_to) invalid('Activity requires both date_from and date_to.');
    if (input.stage || input.assignee_id || input.min_wait_days !== undefined || input.run_id) invalid('Activity uses event dates and actor_email; current stage, age, assignee and QA batch filters do not apply.');
    const dates = reviewDates(input, now);
    if (dates.date_to! > clockContext(now).local_date || Date.parse(dates.end_before!) - Date.parse(dates.start_at!) > 366 * 86400000) invalid('Activity dates must span at most 366 days and cannot be in the future.');
  } else {
    if (input.date_from || input.date_to || input.actor_email) invalid('Event dates and actor_email apply only to activity.');
    if (input.report === 'backlog' && input.run_id) invalid('run_id applies only to AI outcomes.');
    if (input.report === 'ai_outcomes' && (input.stage || input.assignee_id || input.min_wait_days !== undefined)) invalid('AI outcomes use warehouse/location and optional run_id filters.');
    if (input.min_wait_days !== undefined && input.stage && ['closed', 'ai_history', 'all'].includes(input.stage)) invalid('Waiting age applies only to current work.');
  }
  return { operation, input };
}

const count = z.number().int().nonnegative();
const timestamp = z.string().datetime().nullable();
const base = {
  source: z.literal('wag_review_pipeline'), read_only: z.literal(true), snapshot_at: z.string().datetime(),
  timezone: z.literal('Asia/Kolkata'), guidance: z.string(),
  query_context: z.object({ filters: z.record(z.string(), z.union([z.string(), z.number()])), date_basis: z.enum(['current_state', 'event_time', 'current_evaluation_decisions']), start_at: timestamp, end_before: timestamp }),
};
export const reviewRecordOutput = z.object({
  id: z.string(), kind: z.enum(['field_review', 'ai_evaluation']), warehouse_id: warehouseId,
  review_id: z.string().nullable(), run_id: z.string().nullable(), warehouse_exists: z.boolean(),
  city: z.string().nullable(), state: z.string().nullable(),
  assignee_id: warehouseId.nullable(), assignee_name: z.string().nullable(), assignee_email: z.string().nullable(), assignee_active: z.boolean().nullable(),
  created_at: timestamp, closed_at: timestamp, stage: z.enum(REVIEW_STAGES),
  ai_stage: z.string().nullable(), processing_status: z.string().nullable(), ai_status: z.string().nullable(),
  source_mode: z.string().nullable(), eligible: z.boolean(), policy_version: z.string().nullable(), linked_review_id: z.string().nullable(),
  field_count: count, employee_fields: count, reviewer_fields: count, verified_fields: count, cancelled_fields: count,
  ai_fields: count, human_fields: count, unknown_origin_fields: count, unknown_wait_fields: count,
  waiting_since: timestamp, wait_age_days: count.nullable(), reviewed_clean_fields: count,
  source_path: z.string(),
}).strict();
const pagination = { nextCursor: z.string().nullable(), pagination: z.object({ limit: count, has_more: z.boolean(), snapshot: z.literal(false) }) };
export const reviewSearchOutput = z.object({ ...base, items: z.array(reviewRecordOutput).max(25), ...pagination });
const metrics = z.object({ records: count, warehouses: count, native_reviews: count, ai_evaluations: count,
  active_fields: count, employee_fields: count, reviewer_fields: count, verified_fields: count, cancelled_fields: count,
  ai_origin_fields: count, human_origin_fields: count, unknown_origin_fields: count,
  waiting_7_days_plus: count, waiting_30_days_plus: count, unknown_wait_records: count });
const activityCounts = z.object({ fields_raised: count, submissions: count, verifications: count, values_changed: count, returns: count, reopens: count, cancellations: count, reassignments: count, reviews_acted: count, warehouses_acted: count });
export const reviewSummaryOutput = z.discriminatedUnion('report', [
  z.object({ ...base, report: z.literal('backlog'), totals: metrics,
    stages: z.array(z.object({ stage: z.enum(REVIEW_STAGES), records: count, warehouses: count })),
    assignees: z.array(z.object({ assignee_id: warehouseId, name: z.string().nullable(), active: z.boolean().nullable(), metrics })).max(100),
    assignees_truncated: z.boolean(), processing: z.object({ queued: count, running: count, failed: count, skipped: count }),
  }),
  z.object({ ...base, report: z.literal('activity'), totals: activityCounts,
    days: z.array(z.object({ date: z.string(), metrics: activityCounts })).max(366),
    actors: z.array(z.object({ email: z.string().nullable(), metrics: activityCounts })).max(100), actors_truncated: z.boolean(),
  }),
  z.object({ ...base, report: z.literal('ai_outcomes'), evaluations: count, warehouses: count,
    outcomes: z.object({ machine_fields: count, pending: count, approved: count, rejected_incorrect: count, rejected_other: count, human_found_misses: count, coverage_gaps: count, reviewed_clean_fields: count }),
    cohort: z.enum(['eligible_retained_excluding_superseded', 'explicit_run']),
  }),
]);
const text = z.object({ state: z.string(), text: z.string().nullable(), redacted: z.boolean(), truncated: z.boolean() });
export const reviewDetailOutput = z.object({ ...base, record: reviewRecordOutput,
  section: z.enum(['fields', 'history']),
  fields: z.array(z.object({ id: z.string(), field_key: z.string().nullable(), label: z.string().nullable(), status: z.string(), origin: z.enum(['AI','HUMAN','UNKNOWN']),
    created_at: timestamp, responded_at: timestamp, decided_at: timestamp, waiting_since: timestamp,
    raised_by: z.string().nullable(), responded_by: z.string().nullable(), decided_by: z.string().nullable(),
    note: text, response_note: text, reviewer_note: text, decision: z.string().nullable(), decision_reason: z.string().nullable(), evaluation_label: z.string().nullable(), qa_run_id: z.string().nullable(),
  })).max(25),
  history: z.array(z.object({ id: z.string(), action: z.string(), occurred_at: timestamp, actor_email: z.string().nullable(), actor_name: z.string().nullable(), field_key: z.string().nullable(), affected_fields: count, value_changed: z.boolean().nullable() })).max(25),
  linked_evaluations: z.array(reviewRecordOutput).max(10), linked_evaluations_truncated: z.boolean(),
  history_has_start_event: z.boolean().describe('Native CREATED or AI QA_QUEUED is retained. This does not prove a complete history.'), ...pagination,
});

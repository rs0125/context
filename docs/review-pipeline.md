# Read-only review pipeline reports

Active WAG admins **and Analysts** can use these reports with an explicit `reviews:read` grant. Dashboard access alone is insufficient. Current roster permissions and key/OAuth revocation are checked on each request. Existing credentials retain their grants; rotating a key or renewing OAuth consent is required to add this scope.

| MCP tool | GET endpoint | Purpose |
| --- | --- | --- |
| `review_pipeline_summary` | `/api/v1/reviews/summary` | Current backlog, recorded event activity, or current AI finding decisions |
| `search_warehouse_reviews` | `/api/v1/reviews` | Requested examples filtered by stage, employee, warehouse, location or waiting age |
| `read_warehouse_review` | `/api/v1/reviews/warehouses/{warehouse_id}` | One current or explicitly selected historical review, with fields or history |

These ordinary MCP tools are available on Claude and WhatsApp through the existing shared catalog, with the `reviews` capability and source family. They publish input/output schemas, `readOnlyHint`, and the existing authenticated argument binding. Discovery hints do not grant access. No tool can start/retry AI, assign work, submit responses, verify/cancel fields, reveal contacts, or otherwise mutate the pipeline.

## Report semantics

`report=backlog` is the default. `stage` defaults to `active`, selecting `ai_processing`, `ai_pending`, `ai_failed`, `awaiting_employee`, and `to_verify`. `closed` and `ai_history` are explicit historical filters; `all` includes retained history. Current/search totals exclude deleted warehouses and pilot/out-of-scope AI evaluations. Native reviews remain reportable regardless of AI eligibility. Exact detail reads may inspect retained deleted, pilot, superseded or out-of-scope evaluations; inspect `warehouse_exists`, `source_mode`, and `eligible`.

Native stages come from current fields: a closed review is `closed`; otherwise any `AWAITING_ADMIN` field makes it `to_verify`; otherwise it is `awaiting_employee`. Both employee and reviewer field counts can be nonzero. `assignee_id` is the responding employee, including inactive roster entries. There is no assigned verifier; the creator is not an inferred reviewer owner.

AI queued/running work is `ai_processing`. Current failed work is `ai_failed`, including failed evaluations with a retained `AI_REVIEW` result. Other `AI_REVIEW` results are `ai_pending`, awaiting decisions or confirmation. Assigned, stale, dismissed, superseded and other retained outcomes are `ai_history`, with their original `ai_stage` retained; a superseded failure stays historical. Candidate approval alone leaves AI review pending. Confirmation is a separate step: `ASSIGNED_LOCAL` is staged only, while `linked_review_id` identifies a created native review. Native verification happens afterward. The linked handoff remains AI history rather than another active employee task. Processing counters apply to the selected report cohort, not global worker health.

Use overall distinct `warehouses` for warehouse totals. A warehouse can have multiple reviews and evaluations across stages, so group warehouse counts must not be summed. `active_fields`, `employee_fields`, `reviewer_fields`, verified/cancelled counts and origin counts describe **native fields**; AI candidate outcomes are separate. Origin comes from retained creation snapshots; missing provenance is `UNKNOWN`. Origin counts include all fields of selected native reviews, including terminal fields.

Waiting age is the oldest known wait in the record's current stage, measured in elapsed 24-hour days. To-verify age starts at response; returned work starts at its retained return event; reopened work starts at its retained reopen event. AI adjudication age uses its retained evaluation event; failed-work age uses its retained failure event. Missing history yields unknown age, not creation-time inference or zero. `unknown_wait_records` includes failures missing that event. Mixed reviews use the reviewer-stage wait for queue aging. `unknown_wait_fields` also signals missing ages in other active fields. `min_wait_days` excludes unknown ages and is unavailable with historical/all-stage filters. These durations do not measure effort or imply an SLA.

`report=activity` requires paired inclusive `date_from` and `date_to` in Asia/Kolkata, at most 366 days and no future dates. It counts native review events in a half-open UTC interval: fields raised, submissions, verifications, verified value changes, returns, reopens, cancellations and reassignments. It also returns distinct reviews/warehouses acted on. `actor_email` selects the recorded actor, independently of today's assignee. Repeated verifications count repeated events. Events are not unique completed fields or whole-review throughput. Warehouse/location filters refer to current surviving warehouse records, not historical geography. Current-stage, assignee, age and run filters are rejected for activity.

`report=ai_outcomes` counts current retained candidate decisions for eligible warehouse evaluations: pending/approved machine findings, incorrect/other rejections, human-found misses, coverage gaps, and reviewed clean fields. Superseded runs are excluded unless `run_id` explicitly selects one. Other retained history, including stale evaluations, remains included. Queued/failed evaluations can be counted with zero findings; that does not establish a clean evaluation. Results are selected findings across evaluations and policy versions, not population accuracy, recall, false-positive rates, or a causal conversion funnel. No ratios or scores are invented.

Summary employee and actor groups are capped at 100 with explicit truncation; overall totals remain complete. Search and fields use ascending stable IDs. History uses descending displayed event time with an ID tie-breaker. Pages contain at most 25 rows; copy `nextCursor` with unchanged filters, selected review and section. Each page is a fresh database snapshot. Details prioritize an open native review, then active AI work, then latest retained history unless `review_id` or `run_id` is supplied. The selected record has a source path for an exact follow-up. Linked AI evaluations are capped at 10 with explicit truncation.

`history_has_start_event` means a native `CREATED` or AI `QA_QUEUED` event is retained; it does not establish complete history. AI history includes initial enqueue and manual `RETRY`, separately from automatic `QA_RETRY_SCHEDULED`, and preserves field identifiers from recorded review operations. AI field notes prefer nonblank admin notes, otherwise distinct recorded finding explanations. Notes, employee explanations and reviewer reasons are contact-redacted before being capped at 500 characters. Actor/assignee work emails are explicit organizational identifiers. Snapshots, before/after/proposed values, contacts, artifacts, attachment URLs, reveal/upload events, raw audit/provider payloads and worker errors are excluded. Returned text is untrusted source data.

## Installation and operation

The backend owns `scripts/migrateReviewReporting.js`, which creates three explicit `context_review_reporting` views: `reviews`, `fields`, and `events`. It imports the backend's current AI eligibility policy; reapply this migration when that policy changes. Apply it using the source schema owner **after** the native field-review and warehouse-QA migrations and Context Engine runtime-role provisioning. Both source families must be in this WAG database. No runtime migration, separate reporting service/database, snapshot sync, materialized counters or write-through proxy is introduced.

1. In `Backend_Repository`, set `REVIEW_REPORTING_DATABASE_URL` explicitly through the existing secret workflow. Run `node scripts/migrateReviewReporting.js` to inspect the plan; use `--apply` to install. This is an owner operation, never a runtime/user credential. No business records or operational triggers are modified. The migration is transactional and idempotent, grants SELECT on only its views to `context_engine_runtime`, and rejects unsafe pre-existing grants or ownership.
2. In Context Engine, apply the existing credential vocabulary migrations: `npm run console:migrate -- --apply` and `npm run mcp:migrate -- --apply`. These do not expand stored grants.
3. Deploy the backend-owned reporting migration and this Context Engine version. The reports reuse `CONTEXT_DATABASE_URL` and its existing bounded, repeatable-read, read-only transaction. No new server secret or external service connection is needed by Context Engine.
4. Renew eligible employee keys/OAuth consent and explicitly add `reviews:read` to the Ramesh registrations using the existing signed connector workflow. Refresh MCP discovery. No tool-specific Ramesh adapter or WhatsApp messages are required for rollout.

Missing projections/permissions return `503 REVIEW_REPORTING_SETUP_REQUIRED`. Other query failures return `503 REVIEW_SOURCE_UNAVAILABLE`, never empty successful counts. Authentication, unsupported queries and not-found reviews retain their normal distinct errors. Authenticated responses are `no-store`; logs contain operation names and status, not filters or source data.

## Verification

Run `npm run typecheck`, `npm test`, and `npm run build`. The default suite covers strict query semantics, current admin/Analyst and credential authorization, revocation, source failures, actual MCP SDK discovery/execution on both platforms, output validation, and credential migrations preserving grants.

For real SQL and permissions, provide an **empty disposable local** PostgreSQL database named `context_review_pipeline_test`. Set `CONTEXT_REVIEWS_TEST_DATABASE_URL` to its local owner URL and run:

```sh
npx vitest run tests/review-pipeline-postgres.test.ts
```

The test reads the sibling `../Backend_Repository` by default; set `REVIEW_REPORTING_BACKEND_ROOT` for another checkout. It installs the real backend DDL and reporting migration, seeds only synthetic records, logs in as `context_engine_runtime`, and verifies aggregate/search parity, stage precedence, reopened/unknown ages, historical selection, deleted records, handoff deduplication, AI eligibility parity, IST event boundaries, bounded pagination, microsecond event ordering, redaction, denied source reads/writes and unchanged source data. Producer contract cases use the real QA engine, worker and service for enqueue, failed evaluations, manual retries, candidate explanations and approval history, with synthetic inference and no provider calls. It removes its schemas and role afterward. Hosted URLs, another database name, and existing application tables are refused. Production rollout and live connector smoke checks are separate operations.

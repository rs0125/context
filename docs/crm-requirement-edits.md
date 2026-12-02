# Confirmed deal edits

Employees and admins can ask Ramesh to change an existing deal (a Twenty opportunity), including deals created in the CRM UI, by imports or by the website. Every change is shown as an exact before → after diff, saved only after the employee confirms that diff, and recorded as a note on the deal written in plain sentences.

These tools are offered on WhatsApp (Ramesh) only. Claude connections keep their existing RFQ tools.

## Who can edit what

| Employee | Deals they can edit |
| --- | --- |
| Admin (`adminAccess` on the roster) | Any live deal |
| Everyone else, including Analysts | Deals where they are the owner, the creator, the primary assignee or the secondary assignee |

Access is checked against the live record when the change is previewed and again when it is confirmed, so a reassignment in between blocks the save. Deleted deals cannot be edited. The employee must be linked to a current CRM member.

A deal the employee cannot edit is a record-level refusal, not lost access: `read_crm_requirement` returns `editable: false` with the rule and no deal fields, and previews and saves refuse with 409 `CRM_REQUIREMENT_NOT_EDITABLE`. 401/403 stay reserved for credential problems, because Ramesh treats them as lost business access for the whole conversation.

The credential needs `crm:read` and `crm.requirements:write`. `crm.requirements:write` is a Ramesh-only grant: it is never advertised to OAuth clients or console keys. Context Engine also requires `CONTEXT_CRM_REQUIREMENT_EDITS_ENABLED=true` and `CONTEXT_CRM_NOTES_ENABLED=true` (no edit is possible without its log), plus the CRM write credential.

## Flow

1. `read_crm_requirement` returns the deal's current values, stage options, assignees and exact `updated_at`.
2. `preview_crm_requirement_update` (read-only) takes the deal ID, that `updated_at` and only the requested changes. It returns each changed field's before and after values, `confirmation_text` and a `preview_hash`. Values the deal already has are dropped; if nothing would change it says so and returns no hash.
3. `update_crm_requirement` declares `executionMode: confirmation` and a `preview` contract. Ramesh calls the preview tool itself when staging the proposal, shows `confirmation_text` verbatim and waits for `confirm CODE`. Only then does Context Engine save.

At save time Context Engine re-reads the deal, rechecks access, requires the same `updated_at`, rebuilds the patch and requires a matching `preview_hash`. The hash is an HMAC over the employee, deal, version and exact resolved patch, so a forged hash, a different change or an edit made in the CRM since the preview is refused before anything is sent. The PATCH itself is filtered on the same `updatedAt`, so a concurrent CRM edit makes it match nothing.

## Editable fields

Title, company, city, micromarket, requirement (sqft, with a title carrying ranges), budget, contact name, Indian contact phone, lead source, lease duration, repeat client, priority (1–5), stage (all 15 live options), reason deal lost, next follow-up, last contacted, primary assignee and secondary assignee.

Owner, creator, description, amount, linked company/person, supply lead and system fields are not editable. Ask for a note instead of a description change.

- **Dates** are India dates. `YYYY-MM-DD` is stored at 12:00 IST so every viewer sees the same day; `YYYY-MM-DDTHH:mm` keeps the given India time. A date-only request for the day already recorded is not a change.
- **Assignees** are given as a name or wareongo.com email and resolved against current CRM members: exact email, then exact full name, then a unique first name. Ambiguous or unknown people are refused with the candidates named. `null` removes an assignee. The same person cannot hold both roles.

## Change-log note

After a successful save, Context Engine adds a note to the deal, authored as the requesting employee. Code generates the note from the verified diff; the model never writes it.

> **Updated via Ramesh: budget, stage**
>
> [Employee name] made these changes through Ramesh (WhatsApp) on 2 Dec 2026, 2:05 pm IST:
>
> Budget changed from “20 rs/sqft per month” to “22 rs/sqft per month”.
> Stage moved from Proposal shared to Site visit.

Very long values are shortened so the note fits the CRM note limit; the encrypted receipt keeps the exact before and after values.

The edit and its note are separate CRM writes. The note is attempted twice. If the edit succeeds but the note still cannot be added, the edit stands and the result reports `change_log: pending`, and Ramesh asks the employee to add a short CRM note. Ramesh does not re-send completed operations, but any replay of the same operation (for example after an uncertain dispatch) checks for the note, whose ID is derived from the operation, and adds it if it is missing.

## Receipts and recovery

Receipts use the existing `context_crm_private.write_operations` table with action `update_crm_requirement`; apply `node scripts/migrate-crm-writes.mjs --apply` (schema v5) before enabling. The encrypted snapshot holds the exact native before-values, the applied patch, both versions and the log note. Outcomes follow the other CRM writes: `updated`, `replayed`, `not_dispatched`, `rejected` and `outcome_unknown`. An unknown outcome is recovered only with the same operation and arguments.

`update_crm_rfq` is not offered on a platform where `update_crm_requirement` is available, so every Ramesh edit is confirmed and logged. `create_crm_rfq`, note tools, `undo_crm_rfq` for earlier RFQ receipts and `delete_crm_rfq` are unchanged. There is no undo for requirement edits; ask for another confirmed edit.

## Known limits

- The version-pinned PATCH has been tested against mocked responses only, as with RFQ edits. Before broad rollout, confirm against a Twenty instance on the deployed version that a stale `updatedAt` filter updates nothing.
- CRM-Automations counts only `MANUAL` edits as sales activity. Ramesh edits appear as API edits, so they record stage transitions and assignment episodes but do not refresh "last meaningful activity".
- Stage changes apply only the stage (and optional reason lost). They do not set close dates or other stage-specific fields.

## Rollout

1. Deploy Ramesh support for the write contract's `preview` field first; older Ramesh workers reject tools carrying it.
2. Apply the v5 receipt migration, then deploy this Context Engine change with `CONTEXT_CRM_REQUIREMENT_EDITS_ENABLED=false`.
3. Add `crm.requirements:write` to the Ramesh entry in `CONTEXT_RAMESH_PUBLIC_KEYS_JSON` and to the worker's requested scopes.
4. Set `CONTEXT_CRM_REQUIREMENT_EDITS_ENABLED=true` (notes must already be enabled) and redeploy.

## Tests

`tests/crm-requirements.test.ts` covers access, dates, patch rules, assignee resolution, prose and preview binding. `tests/crm-requirement-execute.test.ts` covers preview/confirm, mismatched or stale previews, access rechecks, provider outcomes and note recovery. `tests/crm-requirement-client.test.ts` covers the exact PATCH and response checks, and `tests/crm-requirement-mcp.test.ts` covers discovery, gates and metadata. `tests/crm-rfq-storage.test.ts` checks the v4 → v5 migration on local PostgreSQL.

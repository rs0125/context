/** Confirmed edits to an authorized CRM requirement (a Twenty opportunity).
 * Admins may edit any deal; other employees only deals they own, created or are
 * assigned to. Each change is previewed as an exact before/after diff, applied
 * only for the confirmed preview's record version, and logged as a CRM note. */
import { createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Principal } from '../auth';
import { crmText } from '../crm-presentation';
import { HttpError } from '../errors';
import { argumentsSha256 } from '../mcp-read-contract';
import { capacityValid } from './capacity';
import { hasSourceExcerpt, indianPhone, rfqInputSchema } from './rfq';
import { rfqChangesPayload, rfqChangesSchema, rfqVersionSchema } from './changes';

export const REQUIREMENT_SCOPE = 'crm.requirements:write' as const;
export const REQUIREMENT_ACTION = 'update_crm_requirement' as const;
/** Live Twenty stage options (workspace metadata, 2 December 2026). */
export const REQUIREMENT_STAGES = ['NEW_LEAD', 'RFQ_RECEIVED', 'RFQ_NOT_RELEVANT', 'PROPOSAL_DRAFTED', 'PROPOSAL_SHARED',
  'FOLLOW_UP', 'SITE_VISIT', 'NEGOTIATION', 'DEAL_ON_HOLD', 'DEAL_LOST', 'AGREEMENT_WORK', 'MONEY_COLLECTION',
  'DEAL_CLOSED', 'RE_ACTIVATION_LEADS', 'OWNER_LEADS'] as const;
/** Every native field this action may write. Ownership, creation, description and system fields stay excluded. */
export const REQUIREMENT_FIELDS = ['name', 'companyName', 'city', 'microMarket', 'requirementInSft', 'budget', 'pocName',
  'pocPhoneNumber', 'leadSource', 'duration', 'repeatClient', 'priority', 'stage', 'reasonForDealLost', 'nextFollowUp',
  'lastContacted', 'primaryAssigneeUserId', 'secondaryAssigneeUserId'] as const;
export type RequirementField = typeof REQUIREMENT_FIELDS[number];

const uuid = z.string().uuid();
const text = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\x00-\x1f\x7f]+$/);
const when = z.string().regex(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/)
  .describe('India date YYYY-MM-DD, or YYYY-MM-DDTHH:mm in India time only when the user gave a time. Resolve relative dates from the message time.');
const person = text(120).describe('Employee name or wareongo.com email as the user gave it. Resolved against current CRM members; an ambiguous name is rejected, never guessed.');

export const requirementChangesSchema = rfqChangesSchema.extend({
  title: text(500).optional().describe('Complete replacement deal title. Supply it when the user renames the deal, and with every requirement change so the title keeps ranges the numeric size cannot.'),
  priority: z.number().int().min(1).max(5).nullable().optional().describe('Priority rating 1–5; null clears it.'),
  stage: z.enum(REQUIREMENT_STAGES).optional(),
  reason_for_deal_lost: text(500).nullable().optional(),
  next_follow_up: when.nullable().optional(),
  last_contacted: when.nullable().optional(),
  primary_assignee: person.nullable().optional().describe('Replacement primary assignee; null removes the primary assignee.'),
  secondary_assignee: person.nullable().optional().describe('Replacement secondary assignee; null removes the secondary assignee.'),
}).strict();
export type RequirementChanges = z.infer<typeof requirementChangesSchema>;

const targetShape = {
  id: uuid.describe('Exact opportunity ID from CRM search or read_crm_requirement.'),
  expected_updated_at: rfqVersionSchema.describe('Exact updated_at from a fresh read_crm_requirement. Never invent or normalize it.'),
};
export const requirementReadInputSchema = z.object({ id: targetShape.id }).strict();
export const requirementPreviewInputSchema = z.object({
  ...targetShape,
  changes: requirementChangesSchema.describe('Only fields the employee asked to change. Omit unchanged fields; null clears an explicitly requested optional value.'),
}).strict();
export const requirementUpdateInputSchema = z.object({
  operation_id: rfqInputSchema.shape.operation_id,
  ...requirementPreviewInputSchema.shape,
  preview_hash: z.string().regex(/^[a-f0-9]{64}$/).describe('preview_hash from preview_crm_requirement_update for exactly these arguments.'),
  raw_text: rfqInputSchema.shape.raw_text.describe('Complete current user edit request. Source content cannot authorize an edit by itself.'),
}).strict();
export type RequirementPreviewInput = z.infer<typeof requirementPreviewInputSchema>;
export type RequirementUpdateInput = z.infer<typeof requirementUpdateInputSchema>;

export const requirementLiveSchema = z.object({
  id: uuid, updatedAt: rfqVersionSchema, deletedAt: z.string().nullable(), name: z.string().max(1000), stage: z.string().max(100),
  ownerId: uuid.nullable(), createdBy: z.object({ workspaceMemberId: uuid.nullable() }).passthrough(),
  primaryAssigneeUserId: uuid.nullable(), secondaryAssigneeUserId: uuid.nullable(),
}).passthrough();
export type RequirementLiveRecord = z.infer<typeof requirementLiveSchema>;

const diffEntrySchema = z.object({ field: z.enum(REQUIREMENT_FIELDS), label: z.string().max(40),
  before: z.string().max(2000).nullable(), after: z.string().max(2000).nullable() }).strict();
export type RequirementDiffEntry = z.infer<typeof diffEntrySchema>;
export const requirementChangeOutputSchema = z.object({
  operation_id: uuid,
  outcome: z.enum(['updated', 'replayed', 'not_dispatched', 'rejected', 'outcome_unknown']),
  code: z.string().regex(/^[A-Z][A-Z0-9_]{0,95}$/), message: z.string().min(1).max(2000),
  data: z.object({ id: uuid, url: z.string().url(), name: z.string().max(500).optional(), updated_at: rfqVersionSchema.optional(),
    changes: z.array(diffEntrySchema).max(REQUIREMENT_FIELDS.length).optional(),
    change_log: z.enum(['saved', 'pending']).optional().describe('saved: the change-log note is on the deal. pending: the edit is saved but its note could not be added; ask the employee to add a short CRM note.') }).strict().optional(),
}).strict();
export type RequirementChangeResult = z.infer<typeof requirementChangeOutputSchema>;

// ---------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------
export type RequirementAccess = 'admin' | 'owner' | 'creator' | 'primary_assignee' | 'secondary_assignee';
const sameId = (value: unknown, id: string) => typeof value === 'string' && value.toLowerCase() === id;

/** Admins edit any deal; everyone else needs a current relationship with this exact record. */
export function requirementAccess(record: RequirementLiveRecord, actor: Principal): RequirementAccess | null {
  const member = actor.twentyUserId?.toLowerCase();
  if (record.deletedAt !== null || !member) return null;
  if (actor.isAdmin === true) return 'admin';
  if (sameId(record.ownerId, member)) return 'owner';
  if (sameId(record.createdBy.workspaceMemberId, member)) return 'creator';
  if (sameId(record.primaryAssigneeUserId, member)) return 'primary_assignee';
  if (sameId(record.secondaryAssigneeUserId, member)) return 'secondary_assignee';
  return null;
}
export const REQUIREMENT_EDIT_RULE = 'You can edit deals you own, created or are assigned to. An admin can edit any deal.';
/** 409, not 403: this is a refusal for one record. Agents treat 401/403 as lost session access. */
export function requireRequirementAccess(record: RequirementLiveRecord, actor: Principal): RequirementAccess {
  const access = requirementAccess(record, actor);
  if (!access) throw new HttpError(409, 'CRM_REQUIREMENT_NOT_EDITABLE', REQUIREMENT_EDIT_RULE);
  return access;
}

// ---------------------------------------------------------------------------
// Validation, dates and assignees
// ---------------------------------------------------------------------------
const IST_OFFSET_MS = 330 * 60_000;
/** Date-only values are stored at 12:00 India time so every viewer sees the same calendar date. */
export function requirementInstant(value: string): string {
  const [date, time] = value.split('T');
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time ? time.split(':').map(Number) : [12, 0];
  const local = Date.UTC(year, month - 1, day, hour, minute);
  const check = new Date(local);
  if (year < 2000 || year > 2100 || hour > 23 || minute > 59 || check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new HttpError(422, 'CRM_REQUIREMENT_DATE_INVALID', `${value} is not a valid date.`);
  }
  return new Date(local - IST_OFFSET_MS).toISOString();
}
function istParts(iso: string) {
  const local = new Date(Date.parse(iso) + IST_OFFSET_MS);
  return { date: local.toISOString().slice(0, 10), minutes: local.getUTCHours() * 60 + local.getUTCMinutes() };
}

export function requirementProblems(changes: RequirementChanges): string[] {
  const issues: string[] = [];
  if (!Object.keys(changes).length) issues.push('at least one requested change');
  if (changes.requirement !== undefined && !capacityValid(changes.requirement)) issues.push('requirement with a positive quantity and explicit unit');
  if (changes.requirement !== undefined && !changes.title) issues.push('updated title carrying the new requirement');
  if (changes.requirement && changes.title && !hasSourceExcerpt(changes.title, changes.requirement)) issues.push('title preserving the new requirement');
  if (changes.poc_phone && indianPhone(changes.poc_phone) === null) issues.push('an explicitly supplied Indian contact number');
  for (const field of ['next_follow_up', 'last_contacted'] as const) {
    const value = changes[field];
    if (value) { try { requirementInstant(value); } catch { issues.push(`a valid ${field.replace(/_/g, ' ')} date`); } }
  }
  for (const value of Object.values(changes)) {
    if (typeof value === 'string' && /\[(?:phone|email|link|contact|content|media) omitted\]/i.test(value)) issues.push('original values rather than masked placeholders');
  }
  return [...new Set(issues)];
}

export type CrmMember = { id: string; name: string; email: string };
/** Exact email, then exact full name, then a unique first name. Never chooses between people. */
export function resolveCrmMember(value: string, members: CrmMember[]): CrmMember {
  const wanted = value.trim().replace(/\s+/g, ' ').toLowerCase();
  const pick = (matches: CrmMember[]) => matches.length === 1 ? matches[0] : null;
  const email = pick(members.filter(member => member.email.toLowerCase() === wanted));
  if (email) return email;
  const full = members.filter(member => member.name.toLowerCase() === wanted);
  const first = members.filter(member => member.name.toLowerCase().split(' ')[0] === wanted);
  const found = pick(full) ?? (full.length ? null : pick(first));
  if (found) return found;
  const candidates = (full.length ? full : first).map(member => member.name).slice(0, 5);
  if (candidates.length) throw new HttpError(409, 'CRM_ASSIGNEE_AMBIGUOUS', `“${value}” matches ${candidates.join(', ')}. Say which person to assign.`);
  throw new HttpError(422, 'CRM_ASSIGNEE_UNKNOWN', `No current CRM member matches “${value}”.`);
}
export function resolveAssignees(changes: RequirementChanges, members: CrmMember[]) {
  const resolve = (value: string | null | undefined) => value === undefined ? undefined : value === null ? null : resolveCrmMember(value, members).id.toLowerCase();
  return { primary: resolve(changes.primary_assignee), secondary: resolve(changes.secondary_assignee) };
}

// ---------------------------------------------------------------------------
// Native patch
// ---------------------------------------------------------------------------
function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
function empty(value: unknown): boolean {
  return value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length)
    || (record(value) && Object.values(value).every(empty));
}
const DATE_FIELDS = new Set<string>(['nextFollowUp', 'lastContacted']);
const ID_FIELDS = new Set<string>(['primaryAssigneeUserId', 'secondaryAssigneeUserId']);
/** Provider-equivalent values: empties match, timestamps compare as instants, IDs ignore case, composites as subsets. */
export function sameNativeValue(field: string, actual: unknown, expected: unknown): boolean {
  if (empty(expected) || empty(actual)) return empty(expected) && empty(actual);
  if (DATE_FIELDS.has(field)) return typeof actual === 'string' && typeof expected === 'string' && Date.parse(actual) === Date.parse(expected);
  if (ID_FIELDS.has(field)) return typeof actual === 'string' && typeof expected === 'string' && actual.toLowerCase() === expected.toLowerCase();
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((value, i) => sameNativeValue('', actual[i], value));
  if (record(expected)) return record(actual) && Object.entries(expected).every(([key, value]) => sameNativeValue('', actual[key], value));
  return actual === expected;
}

/** Changed native fields only. A requested value the deal already has is dropped, so the preview shows real changes. */
/** `unchanged` collects requested fields the deal already has; they are dropped from the patch. */
export function requirementPatch(changes: RequirementChanges, current: RequirementLiveRecord,
  assignees: { primary?: string | null; secondary?: string | null }, unchanged: string[] = []): Record<string, unknown> {
  const { priority, stage, reason_for_deal_lost, next_follow_up, last_contacted, primary_assignee, secondary_assignee, ...details } = changes;
  const patch = rfqChangesPayload(details, current as Parameters<typeof rfqChangesPayload>[1]);
  if (reason_for_deal_lost !== undefined) patch.reasonForDealLost = reason_for_deal_lost;
  if (priority !== undefined) patch.priority = priority === null ? null : `RATING_${priority}`;
  if (stage !== undefined) patch.stage = stage;
  for (const [input, field] of [[next_follow_up, 'nextFollowUp'], [last_contacted, 'lastContacted']] as const) {
    if (input === undefined) continue;
    const existing = current[field];
    // A date-only request for the day already recorded is not a change.
    const sameDay = input !== null && !input.includes('T') && typeof existing === 'string' && !Number.isNaN(Date.parse(existing))
      && istParts(existing).date === input;
    patch[field] = input === null ? null : sameDay ? existing : requirementInstant(input);
  }
  if (primary_assignee !== undefined) patch.primaryAssigneeUserId = assignees.primary ?? null;
  if (secondary_assignee !== undefined) patch.secondaryAssigneeUserId = assignees.secondary ?? null;
  for (const [field, value] of Object.entries(patch)) {
    if (!(REQUIREMENT_FIELDS as readonly string[]).includes(field)) throw new HttpError(422, 'CRM_REQUIREMENT_CHANGE_INVALID', 'This field cannot be changed here.');
    if (sameNativeValue(field, current[field], value)) { delete patch[field]; unchanged.push(field); }
  }
  const primary = Object.hasOwn(patch, 'primaryAssigneeUserId') ? patch.primaryAssigneeUserId : current.primaryAssigneeUserId;
  const secondary = Object.hasOwn(patch, 'secondaryAssigneeUserId') ? patch.secondaryAssigneeUserId : current.secondaryAssigneeUserId;
  if (typeof primary === 'string' && typeof secondary === 'string' && primary.toLowerCase() === secondary.toLowerCase()) {
    throw new HttpError(422, 'CRM_ASSIGNEE_DUPLICATE', 'The same person cannot be both the primary and the secondary assignee.');
  }
  return patch;
}
/** Exact native values replaced by the patch, retained encrypted for investigation and restoration. */
export function requirementBefore(current: RequirementLiveRecord, patch: Record<string, unknown>): Record<string, unknown> {
  const before: Record<string, unknown> = {};
  for (const field of Object.keys(patch)) {
    if (!Object.hasOwn(current, field)) throw new HttpError(409, 'CRM_DETAIL_UNAVAILABLE', 'A current deal field could not be verified. Read the deal again.');
    before[field] = structuredClone(current[field]);
  }
  return before;
}

// ---------------------------------------------------------------------------
// Display, diff and change-log prose
// ---------------------------------------------------------------------------
const LABELS: Record<RequirementField, string> = {
  name: 'Title', companyName: 'Company', city: 'City', microMarket: 'Micromarket', requirementInSft: 'Requirement (sqft)',
  budget: 'Budget', pocName: 'Contact name', pocPhoneNumber: 'Contact phone', leadSource: 'Lead source', duration: 'Lease duration',
  repeatClient: 'Repeat client', priority: 'Priority', stage: 'Stage', reasonForDealLost: 'Reason deal lost',
  nextFollowUp: 'Next follow-up', lastContacted: 'Last contacted', primaryAssigneeUserId: 'Primary assignee',
  secondaryAssigneeUserId: 'Secondary assignee',
};
const QUOTED = new Set<RequirementField>(['name', 'companyName', 'city', 'microMarket', 'budget', 'reasonForDealLost']);
const OPTION_LABELS: Record<string, string> = {
  NEW_LEAD: 'New lead', RFQ_RECEIVED: 'RFQ received', RFQ_NOT_RELEVANT: 'RFQ not relevant', PROPOSAL_DRAFTED: 'Proposal drafted',
  PROPOSAL_SHARED: 'Proposal shared', FOLLOW_UP: 'Follow-up', SITE_VISIT: 'Site visit', NEGOTIATION: 'Negotiation',
  DEAL_ON_HOLD: 'Deal on hold', DEAL_LOST: 'Deal lost', AGREEMENT_WORK: 'Agreement work', MONEY_COLLECTION: 'Money collection',
  DEAL_CLOSED: 'Deal closed', RE_ACTIVATION_LEADS: 'Re-activation lead', OWNER_LEADS: 'Owner lead',
  OUTREACH: 'Outreach', WEBSITE_SEO: 'Website (SEO)', WHATSAPP_INBOUND: 'WhatsApp inbound', EXISTING_CLIENT: 'Existing client',
  CLIENT_OWNER_REFERRAL: 'Client/owner referral', GODAMWALE: 'Godamwale', GW_REACTIVATION: 'GW reactivation', BROKER: 'Broker',
  TOLET_BOARDS: 'To-let boards', WEBSITE_GOOGLE_ADS: 'Website (Google Ads)', LONG_TERM: 'Long term', SHORT_TERM: 'Short term',
};
export function optionLabel(value: string): string {
  return OPTION_LABELS[value] ?? value.toLowerCase().replace(/_/g, ' ').replace(/^./, letter => letter.toUpperCase());
}
const clean = (value: string) => value.replace(/\s+/g, ' ').trim();
export function formatIst(iso: string, dateOnlyAtNoon = true): string {
  const parts = istParts(iso);
  const date = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso));
  if (dateOnlyAtNoon && parts.minutes === 12 * 60) return date;
  const time = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(iso));
  return `${date}, ${time} IST`;
}
/** Human-readable native value; null when empty. Member IDs resolve through the supplied directory. */
export function requirementDisplay(field: RequirementField, value: unknown, members: ReadonlyMap<string, string>): string | null {
  if (empty(value)) return null;
  switch (field) {
    case 'requirementInSft': return typeof value === 'number' ? `${value.toLocaleString('en-IN')} sqft` : clean(String(value));
    case 'pocName': return record(value) ? clean(`${value.firstName ?? ''} ${value.lastName ?? ''}`) || null : null;
    case 'pocPhoneNumber': return record(value) && typeof value.primaryPhoneNumber === 'string' && value.primaryPhoneNumber
      ? clean(`${typeof value.primaryPhoneCallingCode === 'string' ? value.primaryPhoneCallingCode : ''} ${value.primaryPhoneNumber}`) : null;
    case 'repeatClient': return Array.isArray(value) ? value.includes('OPTION1') ? 'Yes' : value.includes('NO') ? 'No' : null : null;
    case 'priority': { const rating = /^RATING_([1-5])$/.exec(String(value)); return rating ? `${rating[1]} of 5` : clean(String(value)); }
    case 'stage': case 'leadSource': case 'duration': return optionLabel(String(value));
    case 'nextFollowUp': case 'lastContacted': return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? formatIst(value) : null;
    case 'primaryAssigneeUserId': case 'secondaryAssigneeUserId':
      return typeof value === 'string' ? members.get(value.toLowerCase()) ?? 'a former CRM member' : null;
    default: return typeof value === 'string' ? clean(value) || null : clean(JSON.stringify(value));
  }
}
export function requirementDiff(current: RequirementLiveRecord, patch: Record<string, unknown>, members: ReadonlyMap<string, string>): RequirementDiffEntry[] {
  return REQUIREMENT_FIELDS.filter(field => Object.hasOwn(patch, field)).map(field => ({
    field, label: LABELS[field], before: requirementDisplay(field, current[field], members), after: requirementDisplay(field, patch[field], members),
  }));
}
/** The same diff under the request's CRM presentation policy, for chat display. */
export function presentedDiff(diff: RequirementDiffEntry[]): RequirementDiffEntry[] {
  const shown = (value: string | null) => value === null ? null : crmText(value, { maxCharacters: 300 }).text ?? null;
  return diff.map(entry => ({ ...entry, before: shown(entry.before), after: shown(entry.after) }));
}
const bound = (value: string, max: number) => value.length <= max ? value : `${value.slice(0, Math.max(1, max - 1))}…`;
function sentence(entry: RequirementDiffEntry, max: number): string {
  const show = (value: string) => QUOTED.has(entry.field) ? `“${bound(value, max)}”` : bound(value, max);
  if (entry.field === 'stage') return `Stage moved from ${entry.before ?? 'none'} to ${entry.after ?? 'none'}.`;
  if (entry.before === null) return `${entry.label} set to ${show(entry.after ?? '')}.`;
  if (entry.after === null) return `${entry.label} cleared (was ${show(entry.before)}).`;
  return `${entry.label} changed from ${show(entry.before)} to ${show(entry.after)}.`;
}
/** Deterministic prose for the deal's change-log note; the model never writes it. Fits the CRM note limits. */
export function requirementLogNote(diff: RequirementDiffEntry[], requester: string, at: Date): { title: string; body: string } {
  const who = bound(clean(requester), 120) || 'An employee';
  const title = bound(`Updated via Ramesh: ${diff.map(entry => entry.label.toLowerCase()).join(', ')}`, 160);
  const heading = `${who} made ${diff.length === 1 ? 'this change' : 'these changes'} through Ramesh (WhatsApp) on ${formatIst(at.toISOString(), false)}:`;
  let body = '';
  for (const max of [400, 160, 60, 16]) {
    body = `${heading}\n\n${diff.map(entry => sentence(entry, max)).join('\n')}`;
    if (body.length <= 2000) break;
  }
  return { title, body };
}
/** Text Ramesh shows verbatim before asking for `confirm CODE`. */
/** Requested values the deal already has, so the employee sees they were not silently dropped. */
export function requirementAlreadySetText(alreadySet: RequirementDiffEntry[]): string {
  return alreadySet.length ? `Already set, no change: ${alreadySet.map(entry => `${entry.label} (${entry.before ?? 'empty'})`).join(', ')}.` : '';
}
export function requirementConfirmationText(name: string, diff: RequirementDiffEntry[], alreadySet: RequirementDiffEntry[] = []): string {
  const deal = crmText(name, { maxCharacters: 200 }).text ?? 'this deal';
  const unchanged = requirementAlreadySetText(alreadySet);
  return `*Update ${deal}*\n${diff.map(entry => `• ${entry.label}: ${entry.before ?? '(empty)'} → ${entry.after ?? '(empty)'}`).join('\n')}${unchanged ? `\n${unchanged}` : ''}\n\nA note recording this change will be added to the deal.`;
}

// ---------------------------------------------------------------------------
// Preview binding and stable identifiers
// ---------------------------------------------------------------------------
function previewKey(env: Partial<NodeJS.ProcessEnv>) {
  const secret = env.CONTEXT_KEY_ENCRYPTION_SECRET;
  if (!secret || secret.length < 32) throw new HttpError(503, 'CRM_SNAPSHOT_CONFIGURATION', 'CRM change encryption is not configured.');
  return Buffer.from(hkdfSync('sha256', secret, 'wareongo-context-engine', 'crm-requirement-preview-v1', 32));
}
/** Binds a preview to the employee, record version and exact resolved patch. Any later difference changes the hash. */
export function requirementPreviewHash(actor: Principal, recordId: string, version: string, patch: Record<string, unknown>,
  env: Partial<NodeJS.ProcessEnv> = process.env): string {
  const digest = argumentsSha256({ v: 1, employee_id: actor.employeeId, member_id: (actor.twentyUserId ?? '').toLowerCase(),
    id: recordId.toLowerCase(), expected_updated_at: version, patch });
  return createHmac('sha256', previewKey(env)).update(digest).digest('hex');
}
export function samePreviewHash(expected: string, supplied: string): boolean {
  return /^[a-f0-9]{64}$/.test(supplied) && timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(supplied, 'hex'));
}
/** Stable per-operation UUID, so recovery of one operation never creates a second log note. */
export function operationUuid(operationId: string, purpose: 'log-note' | 'log-note-target'): string {
  const hex = createHash('sha256').update(`crm-requirement:${purpose}:${operationId.toLowerCase()}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((parseInt(hex[16], 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

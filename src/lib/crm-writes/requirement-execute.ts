/** Read, preview and confirmed update of an authorized CRM requirement, with a change-log note per edit. */
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { requireScope, resolvePrincipal, type KeyRegistration, type Principal } from '../auth';
import { crmText } from '../crm-presentation';
import { withCrmWriteTransaction, withReadOnlyTransaction } from '../db';
import { HttpError } from '../errors';
import { argumentsSha256 } from '../mcp-read-contract';
import { rfqRecordUrl, rfqVersionSchema } from './changes';
import { sameActor } from './change-access';
import { CrmNoteClient } from './notes-client';
import { CrmRequirementClient, requirementConfiguration } from './requirement-client';
import {
  REQUIREMENT_ACTION, REQUIREMENT_EDIT_RULE, REQUIREMENT_FIELDS, REQUIREMENT_SCOPE, REQUIREMENT_STAGES, operationUuid, optionLabel, presentedDiff,
  requireRequirementAccess, requirementAccess, requirementAlreadySetText, requirementBefore, requirementConfirmationText, requirementDiff, requirementDisplay, requirementLogNote,
  requirementPatch, requirementPreviewHash, requirementPreviewInputSchema, requirementProblems, requirementReadInputSchema,
  requirementUpdateInputSchema, resolveAssignees, samePreviewHash,
  type CrmMember, type RequirementChangeResult, type RequirementDiffEntry, type RequirementLiveRecord,
} from './requirements';
import { crmSnapshotContext, decryptCrmSnapshot, encryptCrmSnapshot } from './snapshots';
import { claimCrmChange, findCrmChange, finishCrmChange, type CrmWriteReceipt } from './storage';
import type { CrmCreator } from './rfq';

type Revalidate = (client: PoolClient, key: KeyRegistration) => Promise<void>;
export type RequirementDependencies = {
  readTransaction: typeof withReadOnlyTransaction; writeTransaction: typeof withCrmWriteTransaction;
  principal: typeof resolvePrincipal; find: typeof findCrmChange; claim: typeof claimCrmChange; finish: typeof finishCrmChange;
  crm: Pick<CrmRequirementClient, 'creator' | 'read' | 'members' | 'update'>;
  notes: Pick<CrmNoteClient, 'create' | 'read'>;
  env: Partial<NodeJS.ProcessEnv>; now: () => Date;
};
export function requirementDependencies(overrides: Partial<RequirementDependencies> = {}): RequirementDependencies {
  const env = overrides.env ?? process.env;
  return { readTransaction: withReadOnlyTransaction, writeTransaction: withCrmWriteTransaction, principal: resolvePrincipal,
    find: findCrmChange, claim: claimCrmChange, finish: finishCrmChange, crm: new CrmRequirementClient(env), notes: new CrmNoteClient(env),
    env, now: () => new Date(), ...overrides };
}
function authorizer(deps: RequirementDependencies, key: KeyRegistration, signal: AbortSignal, revalidate: Revalidate) {
  return async (client: PoolClient): Promise<Principal> => {
    signal.throwIfAborted(); await revalidate(client, key);
    const actor = await deps.principal(client, key);
    requireScope(actor, 'crm:read'); requireScope(actor, REQUIREMENT_SCOPE);
    if (!actor.twentyUserId) throw new HttpError(403, 'CRM_IDENTITY_UNAVAILABLE', 'A linked CRM member is required.');
    return actor;
  };
}
const directory = (members: CrmMember[]) => new Map(members.map(member => [member.id.toLowerCase(), member.name]));
const shown = (value: string | null, max = 500) => value === null ? null : crmText(value, { maxCharacters: max }).text ?? null;

/** Live, access-checked view of one deal with the exact version a preview must use. */
export async function readCrmRequirement(id: string, key: KeyRegistration, signal: AbortSignal,
  revalidate: Revalidate = async () => {}, overrides: Partial<RequirementDependencies> = {}) {
  const deps = requirementDependencies(overrides), { origin } = requirementConfiguration(deps.env);
  const parsed = requirementReadInputSchema.safeParse({ id });
  if (!parsed.success) throw new HttpError(400, 'CRM_REQUIREMENT_ID_INVALID', 'A valid deal ID is required.');
  const authorize = authorizer(deps, key, signal, revalidate);
  const actor = await deps.readTransaction(authorize);
  const record = await deps.crm.read(parsed.data.id, signal);
  const access = requirementAccess(record, actor);
  // Answer "can I edit this deal?" without disclosing the fields of a deal the employee cannot edit.
  if (!access) return { id: record.id, editable: false as const, reason: REQUIREMENT_EDIT_RULE };
  const members = await deps.crm.members(signal), names = directory(members);
  sameActor(await deps.readTransaction(authorize), actor);
  const field = (name: typeof REQUIREMENT_FIELDS[number]) => shown(requirementDisplay(name, record[name], names));
  const code = (value: unknown) => typeof value === 'string' && value ? value : null;
  return {
    id: record.id, editable: true as const, updated_at: record.updatedAt, url: rfqRecordUrl(record.id, origin), your_access: access,
    fields: {
      title: field('name'), company_name: field('companyName'), city: field('city'), micro_market: field('microMarket'),
      requirement_sqft: typeof record.requirementInSft === 'number' && Number.isFinite(record.requirementInSft) ? record.requirementInSft : null,
      budget: field('budget'), contact_name: field('pocName'), contact_phone: field('pocPhoneNumber'),
      lead_source: code(record.leadSource), lease_duration: code(record.duration), repeat_client: field('repeatClient'),
      priority: field('priority'), stage: { value: record.stage, label: optionLabel(record.stage) },
      reason_for_deal_lost: field('reasonForDealLost'), next_follow_up: field('nextFollowUp'), last_contacted: field('lastContacted'),
      primary_assignee: field('primaryAssigneeUserId'), secondary_assignee: field('secondaryAssigneeUserId'),
      owner: typeof record.ownerId === 'string' ? names.get(record.ownerId.toLowerCase()) ?? 'a former CRM member' : null,
    },
    assignable_members: members.map(member => ({ name: member.name, email: member.email })),
    description: { ...crmText(record.description, { maxCharacters: 4000 }), representation: 'normalized_display' as const },
    stages: REQUIREMENT_STAGES.map(value => ({ value, label: optionLabel(value) })),
    guidance: 'Prepare a change with preview_crm_requirement_update using this exact updated_at. The employee confirms the previewed diff before update_crm_requirement saves it, and a note recording the change is added to the deal. The description is not editable here; add a note instead.',
  };
}

type Planned = { actor: Principal; current: RequirementLiveRecord; patch: Record<string, unknown>; members: CrmMember[]; access: string; unchanged: string[] };
/** Shared by preview and update so both compute the identical patch for the same version. */
async function plan(deps: RequirementDependencies, input: { id: string; expected_updated_at: string; changes: Parameters<typeof requirementPatch>[0] },
  authorize: (client: PoolClient) => Promise<Principal>, signal: AbortSignal): Promise<Planned> {
  const issues = requirementProblems(input.changes);
  if (issues.length) throw new HttpError(422, 'CRM_REQUIREMENT_INCOMPLETE', `Please supply or correct: ${issues.join(', ')}.`);
  const actor = await deps.readTransaction(authorize);
  const current = await deps.crm.read(input.id, signal);
  const access = requireRequirementAccess(current, actor);
  if (current.updatedAt !== input.expected_updated_at) {
    throw new HttpError(409, 'CRM_REQUIREMENT_VERSION_CONFLICT', 'The deal changed after it was read. Read it again and prepare the change from its current values.');
  }
  const members = await deps.crm.members(signal);
  const unchanged: string[] = [];
  const patch = requirementPatch(input.changes, current, resolveAssignees(input.changes, members), unchanged);
  return { actor, current, patch, members, access, unchanged };
}

export type RequirementPreview = {
  id: string; url: string; name: string | null; expected_updated_at: string; your_access: string;
  no_change: boolean; changes: RequirementDiffEntry[]; confirmation_text: string;
  /** Requested values the deal already has. */
  already_set: RequirementDiffEntry[];
  /** Present only when something would change. */
  preview_hash?: string;
};
/** Read-only: the exact diff the employee confirms. Its preview_hash binds update_crm_requirement to it. */
export async function previewCrmRequirementUpdate(raw: unknown, key: KeyRegistration, signal: AbortSignal,
  revalidate: Revalidate = async () => {}, overrides: Partial<RequirementDependencies> = {}): Promise<RequirementPreview> {
  const deps = requirementDependencies(overrides), { origin } = requirementConfiguration(deps.env);
  const parsed = requirementPreviewInputSchema.safeParse(raw);
  if (!parsed.success) throw new HttpError(422, 'CRM_REQUIREMENT_INVALID', 'Supply the deal ID, its exact updated_at and only the requested changes using the advertised fields.');
  const authorize = authorizer(deps, key, signal, revalidate);
  const { actor, current, patch, members, access, unchanged } = await plan(deps, parsed.data, authorize, signal);
  sameActor(await deps.readTransaction(authorize), actor);
  const alreadySet = presentedDiff(requirementDiff(current, Object.fromEntries(unchanged.map(field => [field, current[field]])), directory(members)));
  const base = { id: current.id, url: rfqRecordUrl(current.id, origin), name: shown(current.name, 200), expected_updated_at: current.updatedAt, your_access: access };
  if (!Object.keys(patch).length) {
    return { ...base, no_change: true, changes: [], already_set: alreadySet,
      confirmation_text: `Nothing would change: the deal already has these values.${alreadySet.length ? ` ${requirementAlreadySetText(alreadySet)}` : ''}` };
  }
  const diff = presentedDiff(requirementDiff(current, patch, directory(members)));
  return { ...base, no_change: false, changes: diff, already_set: alreadySet, confirmation_text: requirementConfirmationText(current.name, diff, alreadySet),
    preview_hash: requirementPreviewHash(actor, current.id, current.updatedAt, patch, deps.env) };
}

const snapshotSchema = z.object({
  kind: z.literal('requirement_update'), record_id: z.string().uuid(), before_updated_at: rfqVersionSchema,
  after_updated_at: rfqVersionSchema.optional(), before: z.record(z.string(), z.unknown()), after: z.record(z.string(), z.unknown()),
  log: z.object({ title: z.string(), body: z.string() }).strict(), note_id: z.string().uuid(), target_id: z.string().uuid(),
}).strict();
type Snapshot = z.infer<typeof snapshotSchema>;

/** The edit stands whatever happens here; a missing note is reported as pending and added on recovery. */
async function writeLog(deps: RequirementDependencies, creator: CrmCreator, snapshot: Snapshot, signal: AbortSignal, existingFirst: boolean): Promise<'saved' | 'pending'> {
  const exists = async () => {
    try { await deps.notes.read(snapshot.note_id, snapshot.record_id, snapshot.target_id, signal); return true; } catch { return false; }
  };
  if (existingFirst && await exists()) return 'saved';
  // Chat recovery never re-sends a completed edit, so retry a transient note failure here once.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const created = await deps.notes.create(snapshot.note_id, snapshot.target_id, snapshot.record_id, snapshot.log, creator, signal);
      if (created.outcome === 'created') return 'saved';
    } catch { /* verified below */ }
    if (await exists()) return 'saved';
  }
  return 'pending';
}

/** Applies exactly the confirmed preview, then adds the change-log note. Never retries a write under a new version. */
export async function executeCrmRequirementUpdate(raw: unknown, key: KeyRegistration, signal: AbortSignal,
  revalidate: Revalidate = async () => {}, overrides: Partial<RequirementDependencies> = {}): Promise<RequirementChangeResult> {
  const deps = requirementDependencies(overrides);
  const submitted = requirementUpdateInputSchema.shape.operation_id.safeParse(raw && typeof raw === 'object' && 'operation_id' in raw ? raw.operation_id : undefined);
  const operation = submitted.success ? submitted.data.toLowerCase() : '00000000-0000-4000-8000-000000000000';
  let origin = '', reserved = false;
  const result = (outcome: RequirementChangeResult['outcome'], code: string, message: string, data?: RequirementChangeResult['data']): RequirementChangeResult =>
    ({ operation_id: operation, outcome, code, message, ...(data ? { data } : {}) });
  const unknown = () => result('outcome_unknown', 'CRM_OUTCOME_UNKNOWN', 'The change may have been saved. Retry the same operation with unchanged arguments to check; do not prepare a replacement until it is reconciled.');
  const parsed = requirementUpdateInputSchema.safeParse(raw);
  if (!parsed.success) return result('not_dispatched', 'CRM_REQUIREMENT_INVALID', 'Supply the confirmed preview’s deal ID, version, changes and preview_hash with the original request.');
  const input = { ...parsed.data, operation_id: operation };
  const authorize = authorizer(deps, key, signal, revalidate);
  try {
    origin = requirementConfiguration(deps.env).origin;
    const hash = argumentsSha256(input);
    const stored = await deps.readTransaction(async client => deps.find(client, await authorize(client), operation, hash, REQUIREMENT_ACTION));
    if (stored) return await replay(stored);
    const { actor, current, patch, members } = await plan(deps, input, authorize, signal);
    if (!Object.keys(patch).length) return result('not_dispatched', 'CRM_REQUIREMENT_NO_CHANGE', 'Nothing was changed: the deal already has these values.');
    const creator = await deps.crm.creator(actor, signal);
    if (!samePreviewHash(requirementPreviewHash(actor, current.id, current.updatedAt, patch, deps.env), input.preview_hash)) {
      return result('not_dispatched', 'CRM_PREVIEW_MISMATCH', 'This change does not match a confirmed preview. Prepare a fresh preview and ask the employee to confirm it.');
    }
    const diff = requirementDiff(current, patch, directory(members));
    const snapshot: Snapshot = { kind: 'requirement_update', record_id: current.id.toLowerCase(), before_updated_at: current.updatedAt,
      before: requirementBefore(current, patch), after: patch, log: requirementLogNote(diff, creator.name, deps.now()),
      note_id: operationUuid(operation, 'log-note'), target_id: operationUuid(operation, 'log-note-target') };
    const context = { employeeId: actor.employeeId, email: actor.email, memberId: actor.twentyUserId!, operationId: operation, action: REQUIREMENT_ACTION, requestHash: hash };
    // Encrypt and reserve the exact before-image before any upstream mutation.
    const encrypted = encryptCrmSnapshot(snapshot, context, deps.env);
    const claim = await deps.writeTransaction(async client => {
      sameActor(await authorize(client), actor);
      return deps.claim(client, actor, operation, hash, REQUIREMENT_ACTION, encrypted);
    });
    reserved = true;
    if (!claim.fresh) return await replay(claim.receipt);
    signal.throwIfAborted();
    const changed = await deps.crm.update(current, patch, signal);
    if (changed.outcome !== 'updated') {
      await deps.writeTransaction(client => deps.finish(client, actor, operation, hash, REQUIREMENT_ACTION, { outcome: changed.outcome }));
      if (changed.outcome === 'rejected') return result('rejected', changed.code ?? 'CRM_REQUIREMENT_REJECTED',
        'Nothing was changed. The deal may have been edited in the meantime or CRM refused the change. Read it again before preparing another edit.');
      return unknown();
    }
    const saved = { ...snapshot, after_updated_at: changed.record.updatedAt };
    await deps.writeTransaction(client => deps.finish(client, actor, operation, hash, REQUIREMENT_ACTION,
      { outcome: 'updated', id: current.id.toLowerCase(), encryptedSnapshot: encryptCrmSnapshot(saved, context, deps.env) }));
    const changeLog = await writeLog(deps, creator, saved, signal, false);
    return result('updated', 'CRM_REQUIREMENT_UPDATED', changeLog === 'saved'
      ? 'Saved the confirmed changes and added a change-log note to the deal.'
      : 'Saved the confirmed changes, but the change-log note could not be added to the deal. Add a short note in CRM describing this change.', {
      id: changed.record.id, url: rfqRecordUrl(changed.record.id, origin), name: shown(changed.record.name, 500) ?? undefined,
      updated_at: changed.record.updatedAt, changes: presentedDiff(diff), change_log: changeLog });
  } catch (error) {
    if (reserved) return unknown();
    if (error instanceof HttpError) return result('not_dispatched', error.code, error.message);
    return result('not_dispatched', signal.aborted ? 'CRM_CANCELLED' : 'CRM_WRITE_UNAVAILABLE', 'No CRM change was sent by this attempt. Check access and try the same operation again.');
  }

  /** Recovery never re-sends the edit. A completed edit whose log note is missing gets that note now. */
  async function replay(receipt: CrmWriteReceipt): Promise<RequirementChangeResult> {
    if (receipt.state === 'rejected') return result('rejected', 'CRM_REQUIREMENT_REJECTED', 'The earlier change was rejected. Nothing further was sent.');
    if (receipt.state !== 'updated' || !receipt.resource_id || !receipt.encrypted_snapshot) return unknown();
    const data = { id: receipt.resource_id, url: rfqRecordUrl(receipt.resource_id, origin) };
    let snapshot: Snapshot;
    try { snapshot = snapshotSchema.parse(decryptCrmSnapshot(receipt.encrypted_snapshot, crmSnapshotContext(receipt), deps.env)); }
    catch { return result('replayed', 'CRM_REQUIREMENT_REPLAYED', 'This change was already saved earlier. Its change-log status could not be verified.', data); }
    const actor = await deps.readTransaction(authorize);
    const changeLog = await writeLog(deps, await deps.crm.creator(actor, signal), snapshot, signal, true);
    return result('replayed', 'CRM_REQUIREMENT_REPLAYED', changeLog === 'saved'
      ? 'This change was already saved earlier, and its change-log note is on the deal.'
      : 'This change was already saved earlier. Its change-log note is still missing; retry this same operation later.', { ...data, change_log: changeLog });
  }
}

/** Synthetic records and in-memory receipts only. No Twenty calls or production data. */
import { describe, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
import type { KeyRegistration, Principal } from '../src/lib/auth';
import { HttpError } from '../src/lib/errors';
import { withCrmTextPolicy } from '../src/lib/crm-presentation';
import {
  executeCrmRequirementUpdate, previewCrmRequirementUpdate, readCrmRequirement, type RequirementDependencies,
} from '../src/lib/crm-writes/requirement-execute';
import { operationUuid, requirementChangeOutputSchema, type RequirementLiveRecord } from '../src/lib/crm-writes/requirements';
import type { CrmWriteReceipt } from '../src/lib/crm-writes/storage';

const dealId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const operation = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const me = '11111111-1111-4111-8111-111111111111';
const colleague = '22222222-2222-4222-8222-222222222222';
const version = '2026-12-01T10:00:00.000Z';
const edited = '2026-12-02T08:35:00.000Z';
const signal = () => new AbortController().signal;
const key: KeyRegistration = { id: 'synthetic', hash: 'a'.repeat(64), employeeId: 7, employeeEmail: 'employee@wareongo.com',
  scopes: ['crm:read', 'crm.requirements:write'], expiresAt: '2099-01-01T00:00:00Z' };
const request = { id: dealId, expected_updated_at: version, changes: { budget: '22 rs/sqft per month', stage: 'SITE_VISIT' as const } };

function fixture(options: { actor?: Partial<Principal>; deal?: Partial<RequirementLiveRecord> } = {}) {
  const actor: Principal = { employeeId: 7, email: 'employee@wareongo.com', keyId: 'synthetic', scopes: ['crm:read', 'crm.requirements:write'],
    twentyUserId: me, isAnalyst: false, isAdmin: false, ...options.actor };
  const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', CONTEXT_CRM_REQUIREMENT_EDITS_ENABLED: 'true', CONTEXT_CRM_NOTES_ENABLED: 'true',
    TWENTY_CRM_BASE_URL: 'https://crm.example.test', CONTEXT_CRM_WRITE_API_KEY: 'synthetic',
    CONTEXT_KEY_ENCRYPTION_SECRET: 'synthetic-encryption-secret-at-least-32-bytes' };
  const live: RequirementLiveRecord = { id: dealId, updatedAt: version, deletedAt: null, name: 'Test Logistics - 50000 sqft - Hoskote',
    stage: 'PROPOSAL_SHARED', ownerId: colleague, createdBy: { workspaceMemberId: colleague }, primaryAssigneeUserId: me,
    secondaryAssigneeUserId: null, budget: '20 rs/sqft per month', city: 'Bangalore', description: 'Synthetic brief', ...options.deal };
  const receipts = new Map<string, CrmWriteReceipt>();
  const notes = new Map<string, { title: string; body: string; dealId: string }>();
  const client = {} as PoolClient;
  const transaction = async <T,>(work: (c: PoolClient) => Promise<T>) => work(client);
  const crm = {
    creator: vi.fn<RequirementDependencies['crm']['creator']>(async () => ({ id: me, name: 'Synthetic Employee' })),
    read: vi.fn<RequirementDependencies['crm']['read']>(async () => structuredClone(live)),
    members: vi.fn<RequirementDependencies['crm']['members']>(async () => [
      { id: me, name: 'Synthetic Employee', email: 'employee@wareongo.com' },
      { id: colleague, name: 'Robin Sample', email: 'robin.sample@wareongo.com' }]),
    update: vi.fn<RequirementDependencies['crm']['update']>(async (expected, patch) => {
      if (expected.updatedAt !== live.updatedAt) return { outcome: 'rejected', code: 'CRM_REQUIREMENT_VERSION_CONFLICT' };
      Object.assign(live, structuredClone(patch), { updatedAt: edited });
      return { outcome: 'updated', record: structuredClone(live) };
    }),
  };
  const noteClient = {
    create: vi.fn<RequirementDependencies['notes']['create']>(async (noteId, _target, deal, content) => {
      notes.set(noteId, { ...content, dealId: deal });
      return { outcome: 'created', record: {} as never };
    }),
    read: vi.fn<RequirementDependencies['notes']['read']>(async noteId => {
      if (!notes.has(noteId)) throw new HttpError(404, 'CRM_NOTE_NOT_FOUND', 'The note no longer exists.');
      return {} as never;
    }),
  };
  const deps: Partial<RequirementDependencies> = {
    readTransaction: transaction, writeTransaction: transaction, env, crm, notes: noteClient, now: () => new Date(edited),
    principal: vi.fn(async () => structuredClone(actor)),
    find: vi.fn(async (_client, _actor, id, hash) => {
      const stored = receipts.get(id);
      if (stored && stored.request_hash !== hash) throw new HttpError(409, 'CRM_OPERATION_CONFLICT', 'Operation belongs to different arguments.');
      return stored ? structuredClone(stored) : null;
    }),
    claim: vi.fn(async (_client, current, id, hash, action, encryptedSnapshot) => {
      const prior = receipts.get(id);
      if (prior) return { fresh: false, receipt: structuredClone(prior) };
      const stored: CrmWriteReceipt = { employee_id: current.employeeId, employee_email: current.email, member_id: current.twentyUserId!,
        operation_id: id, action, request_hash: hash, state: 'dispatching', resource_id: null, encrypted_snapshot: encryptedSnapshot ?? null };
      receipts.set(id, stored);
      return { fresh: true, receipt: structuredClone(stored) };
    }),
    finish: vi.fn(async (_client, _current, id, _hash, _action, result) => {
      const stored = receipts.get(id)!;
      stored.state = result.outcome === 'outcome_unknown' ? 'unknown' : result.outcome === 'rolled_back' ? 'undone' : result.outcome;
      stored.resource_id = 'id' in result ? result.id : null;
      if (result.encryptedSnapshot) stored.encrypted_snapshot = result.encryptedSnapshot;
    }),
  };
  const preview = () => previewCrmRequirementUpdate(request, key, signal(), async () => {}, deps);
  let confirmed: Record<string, unknown> = {};
  const confirm = async (overrides: Record<string, unknown> = {}) => {
    const shown = await preview();
    confirmed = { operation_id: operation, raw_text: 'Change the budget to 22 rs/sqft per month and move it to site visit',
      ...request, preview_hash: shown.preview_hash, ...overrides };
    return executeCrmRequirementUpdate(confirmed, key, signal(), async () => {}, deps);
  };
  /** Recovery resends the identical confirmed operation, as Ramesh does on `retry CODE`. */
  const retry = () => executeCrmRequirementUpdate(structuredClone(confirmed), key, signal(), async () => {}, deps);
  return { live, deps, crm, noteClient, notes, receipts, preview, confirm, retry };
}

describe('requirement preview', () => {
  it('returns the exact diff and a binding hash without writing anything', async () => {
    const { preview, crm, deps } = fixture();
    const shown = await withCrmTextPolicy('unredacted', preview);
    expect(shown).toMatchObject({ id: dealId, expected_updated_at: version, your_access: 'primary_assignee', no_change: false,
      changes: [
        { field: 'budget', label: 'Budget', before: '20 rs/sqft per month', after: '22 rs/sqft per month' },
        { field: 'stage', label: 'Stage', before: 'Proposal shared', after: 'Site visit' },
      ] });
    expect(shown.preview_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(shown.confirmation_text).toContain('• Budget: 20 rs/sqft per month → 22 rs/sqft per month');
    expect(crm.update).not.toHaveBeenCalled();
    expect(deps.claim).not.toHaveBeenCalled();
  });
  it('reports no change without a hash when the deal already matches', async () => {
    const { deps } = fixture({ deal: { budget: '22 rs/sqft per month', stage: 'SITE_VISIT' } });
    const shown = await previewCrmRequirementUpdate(request, key, signal(), async () => {}, deps);
    expect(shown).toMatchObject({ no_change: true, changes: [], already_set: [{ field: 'budget' }, { field: 'stage' }] });
    expect(shown.confirmation_text).toBe('Nothing would change: the deal already has these values. Already set, no change: Budget (22 rs/sqft per month), Stage (Site visit).');
    expect(shown).not.toHaveProperty('preview_hash');
  });
  it('names requested values the deal already has instead of dropping them silently', async () => {
    // A new RFQ already starts at RFQ received; asking for that stage alongside a budget must say so.
    const { deps } = fixture({ deal: { stage: 'RFQ_RECEIVED' } });
    const shown = await withCrmTextPolicy('unredacted', () => previewCrmRequirementUpdate({ ...request, changes: { budget: '67 rs per sqft', stage: 'RFQ_RECEIVED' } }, key, signal(), async () => {}, deps));
    expect(shown.changes.map(entry => entry.field)).toEqual(['budget']);
    expect(shown.already_set).toEqual([{ field: 'stage', label: 'Stage', before: 'RFQ received', after: 'RFQ received' }]);
    expect(shown.confirmation_text).toBe('*Update Test Logistics - 50000 sqft - Hoskote*\n• Budget: 20 rs/sqft per month → 67 rs per sqft\nAlready set, no change: Stage (RFQ received).\n\nA note recording this change will be added to the deal.');
  });
  it('refuses deals the employee neither owns, created nor is assigned to', async () => {
    const { deps } = fixture({ deal: { primaryAssigneeUserId: colleague } });
    await expect(previewCrmRequirementUpdate(request, key, signal(), async () => {}, deps))
      .rejects.toMatchObject({ code: 'CRM_REQUIREMENT_NOT_EDITABLE' });
    await expect(previewCrmRequirementUpdate(request, key, signal(), async () => {}, deps)).rejects.toMatchObject({ status: 409 });
    expect(await readCrmRequirement(dealId, key, signal(), async () => {}, deps)).toEqual({ id: dealId, editable: false,
      reason: 'You can edit deals you own, created or are assigned to. An admin can edit any deal.' });
  });
  it('lets admins prepare a change to any deal', async () => {
    const { deps } = fixture({ actor: { isAdmin: true }, deal: { primaryAssigneeUserId: colleague } });
    await expect(previewCrmRequirementUpdate(request, key, signal(), async () => {}, deps)).resolves.toMatchObject({ your_access: 'admin' });
  });
});

describe('confirmed requirement update', () => {
  it('applies exactly the confirmed patch once and adds a prose change-log note', async () => {
    const { confirm, crm, notes, receipts } = fixture();
    const result = await confirm();
    expect(requirementChangeOutputSchema.parse(result)).toMatchObject({ outcome: 'updated', code: 'CRM_REQUIREMENT_UPDATED',
      data: { id: dealId, updated_at: edited, change_log: 'saved' } });
    expect(crm.update).toHaveBeenCalledTimes(1);
    expect(crm.update.mock.calls[0][1]).toEqual({ budget: '22 rs/sqft per month', stage: 'SITE_VISIT' });
    expect(receipts.get(operation)).toMatchObject({ state: 'updated', resource_id: dealId, action: 'update_crm_requirement' });
    expect(notes.get(operationUuid(operation, 'log-note'))).toEqual({ dealId, title: 'Updated via Ramesh: budget, stage', body: [
      'Synthetic Employee made these changes through Ramesh (WhatsApp) on 2 Dec 2026, 2:05 pm IST:', '',
      'Budget changed from “20 rs/sqft per month” to “22 rs/sqft per month”.',
      'Stage moved from Proposal shared to Site visit.'].join('\n') });
  });
  it('never writes a change that differs from the confirmed preview', async () => {
    const { confirm, crm, deps } = fixture();
    const result = await confirm({ changes: { budget: '25 rs/sqft per month', stage: 'SITE_VISIT' } });
    expect(result).toMatchObject({ outcome: 'not_dispatched', code: 'CRM_PREVIEW_MISMATCH' });
    const forged = await executeCrmRequirementUpdate({ operation_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', raw_text: 'Change it',
      ...request, preview_hash: 'f'.repeat(64) }, key, signal(), async () => {}, deps);
    expect(forged).toMatchObject({ outcome: 'not_dispatched', code: 'CRM_PREVIEW_MISMATCH' });
    expect(crm.update).not.toHaveBeenCalled();
    expect(deps.claim).not.toHaveBeenCalled();
  });
  it('refuses to apply a preview after the deal changed, even for the same values', async () => {
    const { preview, live, deps, crm } = fixture();
    const shown = await preview();
    live.updatedAt = '2026-12-01T11:00:00.000Z';
    const result = await executeCrmRequirementUpdate({ operation_id: operation, raw_text: 'Change it', ...request, preview_hash: shown.preview_hash },
      key, signal(), async () => {}, deps);
    expect(result).toMatchObject({ outcome: 'not_dispatched', code: 'CRM_REQUIREMENT_VERSION_CONFLICT' });
    expect(crm.update).not.toHaveBeenCalled();
  });
  it('rechecks access at confirmation time', async () => {
    const { preview, live, deps, crm } = fixture();
    const shown = await preview();
    live.primaryAssigneeUserId = colleague;
    const result = await executeCrmRequirementUpdate({ operation_id: operation, raw_text: 'Change it', ...request, preview_hash: shown.preview_hash },
      key, signal(), async () => {}, deps);
    expect(result).toMatchObject({ outcome: 'not_dispatched', code: 'CRM_REQUIREMENT_NOT_EDITABLE' });
    expect(crm.update).not.toHaveBeenCalled();
  });
  it('requires the requirement-edit grant', async () => {
    const { deps, crm } = fixture({ actor: { scopes: ['crm:read'] } });
    const result = await executeCrmRequirementUpdate({ operation_id: operation, raw_text: 'Change it', ...request, preview_hash: 'a'.repeat(64) },
      key, signal(), async () => {}, deps);
    expect(result).toMatchObject({ outcome: 'not_dispatched', code: 'FORBIDDEN' });
    expect(crm.update).not.toHaveBeenCalled();
  });
  it('keeps a saved edit when its note fails, then adds the note on recovery without editing again', async () => {
    const { confirm, retry, crm, noteClient, notes } = fixture();
    noteClient.create.mockResolvedValueOnce({ outcome: 'outcome_unknown' }).mockResolvedValueOnce({ outcome: 'outcome_unknown' });
    const first = await confirm();
    expect(first).toMatchObject({ outcome: 'updated', data: { change_log: 'pending' } });
    expect(first.message).toContain('Add a short note in CRM');
    expect(await retry()).toMatchObject({ outcome: 'replayed', data: { change_log: 'saved' } });
    expect(crm.update).toHaveBeenCalledTimes(1);
    expect(notes.size).toBe(1);
    // A further retry finds the note and creates nothing.
    expect(await retry()).toMatchObject({ outcome: 'replayed', data: { change_log: 'saved' } });
    expect(noteClient.create).toHaveBeenCalledTimes(3);
  });
  it('retries a transient note failure within the same save', async () => {
    const { confirm, noteClient, notes } = fixture();
    noteClient.create.mockResolvedValueOnce({ outcome: 'outcome_unknown' });
    expect(await confirm()).toMatchObject({ outcome: 'updated', data: { change_log: 'saved' } });
    expect(noteClient.create).toHaveBeenCalledTimes(2);
    expect(notes.size).toBe(1);
  });
  it('lists assignable members on read so a name can be resolved to an exact email', async () => {
    const { deps } = fixture();
    const view = await withCrmTextPolicy('unredacted', () => readCrmRequirement(dealId, key, signal(), async () => {}, deps));
    expect(view).toMatchObject({ your_access: 'primary_assignee', updated_at: version,
      fields: { stage: { value: 'PROPOSAL_SHARED', label: 'Proposal shared' }, primary_assignee: 'Synthetic Employee', owner: 'Robin Sample' },
      assignable_members: [{ name: 'Synthetic Employee', email: 'employee@wareongo.com' }, { name: 'Robin Sample', email: 'robin.sample@wareongo.com' }] });
  });
  it('reports provider rejection and uncertainty without notes or second writes', async () => {
    const rejected = fixture();
    rejected.crm.update.mockResolvedValueOnce({ outcome: 'rejected', code: 'CRM_REQUIREMENT_VERSION_CONFLICT' });
    expect(await rejected.confirm()).toMatchObject({ outcome: 'rejected', code: 'CRM_REQUIREMENT_VERSION_CONFLICT' });
    expect(rejected.receipts.get(operation)?.state).toBe('rejected');
    expect(rejected.noteClient.create).not.toHaveBeenCalled();

    const uncertain = fixture();
    uncertain.crm.update.mockResolvedValueOnce({ outcome: 'outcome_unknown' });
    expect(await uncertain.confirm()).toMatchObject({ outcome: 'outcome_unknown' });
    expect(await uncertain.retry()).toMatchObject({ outcome: 'outcome_unknown' });
    expect(uncertain.crm.update).toHaveBeenCalledTimes(1);
    expect(uncertain.noteClient.create).not.toHaveBeenCalled();
  });
});


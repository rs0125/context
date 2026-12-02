/** Multi-turn edit conversations against a stateful in-memory Twenty and receipt store.
 * Each "turn" mirrors Ramesh: a request becomes a frozen proposal (read + preview, fixed operation ID and
 * arguments), and a later confirmation dispatches exactly that proposal. Synthetic data only. */
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { describe, expect, it } from 'vitest';
import type { KeyRegistration, Principal } from '../src/lib/auth';
import { HttpError } from '../src/lib/errors';
import { executeCrmRequirementUpdate, previewCrmRequirementUpdate, readCrmRequirement, type RequirementDependencies } from '../src/lib/crm-writes/requirement-execute';
import { operationUuid, type CrmMember, type RequirementChanges, type RequirementLiveRecord } from '../src/lib/crm-writes/requirements';
import type { CrmWriteReceipt } from '../src/lib/crm-writes/storage';

const DEAL = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER_DEAL = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const people = {
  primary: { employeeId: 11, member: '11111111-1111-4111-8111-111111111111', name: 'Synthetic Primary', email: 'primary@wareongo.com' },
  secondary: { employeeId: 12, member: '22222222-2222-4222-8222-222222222222', name: 'Robin Sample', email: 'robin.sample@wareongo.com' },
  admin: { employeeId: 13, member: '33333333-3333-4333-8333-333333333333', name: 'Admin Tester', email: 'admin.tester@wareongo.com', isAdmin: true },
  analyst: { employeeId: 14, member: '44444444-4444-4444-8444-444444444444', name: 'Casey Analyst', email: 'casey.analyst@wareongo.com', isAnalyst: true },
  newcomer: { employeeId: 15, member: '55555555-5555-4555-8555-555555555555', name: 'Jordan Newcomer', email: 'jordan.newcomer@wareongo.com' },
} as const;
type Person = keyof typeof people;
const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', CONTEXT_CRM_REQUIREMENT_EDITS_ENABLED: 'true', CONTEXT_CRM_NOTES_ENABLED: 'true',
  TWENTY_CRM_BASE_URL: 'https://crm.example.test', CONTEXT_CRM_WRITE_API_KEY: 'synthetic',
  CONTEXT_KEY_ENCRYPTION_SECRET: 'synthetic-encryption-secret-at-least-32-bytes' };
const noop = async () => {};
const signal = () => new AbortController().signal;

function world() {
  let clock = Date.parse('2026-12-02T08:00:00.000Z');
  const tick = () => new Date(clock += 60_000).toISOString();
  const deals = new Map<string, RequirementLiveRecord>([
    [DEAL, { id: DEAL, updatedAt: tick(), deletedAt: null, name: 'Test Logistics - 50000 sqft - Hoskote', stage: 'PROPOSAL_SHARED',
      ownerId: null, createdBy: { workspaceMemberId: null }, primaryAssigneeUserId: people.primary.member,
      secondaryAssigneeUserId: people.secondary.member, budget: '20 rs/sqft per month', city: 'Bangalore', microMarket: 'Hoskote',
      requirementInSft: 50000, priority: null, nextFollowUp: null, lastContacted: null, reasonForDealLost: null, description: 'Synthetic brief' }],
    [OTHER_DEAL, { id: OTHER_DEAL, updatedAt: tick(), deletedAt: null, name: 'Other Test Co - 20000 sqft', stage: 'NEW_LEAD',
      ownerId: people.admin.member, createdBy: { workspaceMemberId: people.admin.member }, primaryAssigneeUserId: null,
      secondaryAssigneeUserId: null, budget: null, city: 'Pune', microMarket: null, requirementInSft: 20000, priority: null,
      nextFollowUp: null, lastContacted: null, reasonForDealLost: null }],
  ]);
  const notes = new Map<string, { dealId: string; title: string; body: string; author: string }>();
  const receipts = new Map<string, CrmWriteReceipt>();
  const active = new Set<number>(Object.values(people).map(person => person.employeeId));
  const members: CrmMember[] = Object.values(people).map(person => ({ id: person.member, name: person.name, email: person.email }));
  const faults = { noteFailures: 0, loseNextPatchResponse: false };
  const patches: Array<{ dealId: string; patch: Record<string, unknown> }> = [];

  const crm: RequirementDependencies['crm'] = {
    creator: async actor => ({ id: actor.twentyUserId!, name: members.find(member => member.id === actor.twentyUserId)!.name }),
    read: async id => {
      const deal = deals.get(id.toLowerCase());
      if (!deal || deal.deletedAt) throw new HttpError(404, 'CRM_REQUIREMENT_NOT_FOUND', 'That deal is no longer available.');
      return structuredClone(deal);
    },
    members: async () => structuredClone(members),
    // Twenty's filtered PATCH: a stale updatedAt matches no row and changes nothing.
    update: async (expected, patch) => {
      const deal = deals.get(expected.id);
      if (!deal || deal.updatedAt !== expected.updatedAt) return { outcome: 'rejected', code: 'CRM_REQUIREMENT_VERSION_CONFLICT' };
      Object.assign(deal, structuredClone(patch), { updatedAt: tick() });
      patches.push({ dealId: deal.id, patch: structuredClone(patch) });
      if (faults.loseNextPatchResponse) { faults.loseNextPatchResponse = false; return { outcome: 'outcome_unknown' }; }
      return { outcome: 'updated', record: structuredClone(deal) };
    },
  };
  const noteClient: RequirementDependencies['notes'] = {
    create: async (noteId, _targetId, dealId, content, creator) => {
      if (faults.noteFailures > 0) { faults.noteFailures--; return { outcome: 'outcome_unknown' }; }
      if (notes.has(noteId)) return { outcome: 'rejected' };
      notes.set(noteId, { dealId, ...content, author: creator.name });
      return { outcome: 'created', record: {} as never };
    },
    read: async noteId => {
      if (!notes.has(noteId)) throw new HttpError(404, 'CRM_NOTE_NOT_FOUND', 'The note no longer exists.');
      return {} as never;
    },
  };
  const client = {} as PoolClient;
  const transaction = async <T,>(work: (c: PoolClient) => Promise<T>) => work(client);
  const receiptKey = (actor: Principal, operation: string) => `${actor.employeeId}:${operation}`;

  function as(who: Person) {
    const person = people[who];
    const principal: Principal = { employeeId: person.employeeId, email: person.email, keyId: `ramesh-${who}`,
      scopes: ['crm:read', 'crm.requirements:write'], twentyUserId: person.member,
      isAnalyst: 'isAnalyst' in person, isAdmin: 'isAdmin' in person };
    const key: KeyRegistration = { id: principal.keyId, hash: 'a'.repeat(64), employeeId: person.employeeId, employeeEmail: person.email,
      scopes: principal.scopes, expiresAt: '2099-01-01T00:00:00Z' };
    const deps: Partial<RequirementDependencies> = {
      readTransaction: transaction, writeTransaction: transaction, env, crm, notes: noteClient, now: () => new Date(clock),
      principal: async () => {
        if (!active.has(person.employeeId)) throw new HttpError(403, 'EMPLOYEE_INACTIVE', 'Employee access is unavailable.');
        return structuredClone(principal);
      },
      find: async (_c, actor, operation, hash) => {
        const stored = receipts.get(receiptKey(actor, operation));
        if (stored && stored.request_hash !== hash) throw new HttpError(409, 'CRM_OPERATION_CONFLICT', 'Operation is bound to other arguments.');
        return stored ? structuredClone(stored) : null;
      },
      claim: async (_c, actor, operation, hash, action, encryptedSnapshot) => {
        const prior = receipts.get(receiptKey(actor, operation));
        if (prior) return { fresh: false, receipt: structuredClone(prior) };
        const stored: CrmWriteReceipt = { employee_id: actor.employeeId, employee_email: actor.email, member_id: actor.twentyUserId!,
          operation_id: operation, action, request_hash: hash, state: 'dispatching', resource_id: null, encrypted_snapshot: encryptedSnapshot ?? null };
        receipts.set(receiptKey(actor, operation), stored);
        return { fresh: true, receipt: structuredClone(stored) };
      },
      finish: async (_c, actor, operation, _hash, _action, result) => {
        const stored = receipts.get(receiptKey(actor, operation))!;
        stored.state = result.outcome === 'outcome_unknown' ? 'unknown' : result.outcome === 'rolled_back' ? 'undone' : result.outcome;
        stored.resource_id = 'id' in result ? result.id : null;
        if (result.encryptedSnapshot) stored.encrypted_snapshot = result.encryptedSnapshot;
      },
    };
    return {
      read: (id = DEAL) => readCrmRequirement(id, key, signal(), noop, deps),
      /** One request turn: fresh read, server preview, then a frozen proposal awaiting confirmation. */
      async propose(changes: RequirementChanges, id = DEAL, request = 'Please update this deal') {
        const current = await readCrmRequirement(id, key, signal(), noop, deps);
        // An agent stops at editable=false and relays the reason; it has no version to preview against.
        if (!current.editable) throw new HttpError(409, 'CRM_REQUIREMENT_NOT_EDITABLE', current.reason);
        const preview = await previewCrmRequirementUpdate({ id, expected_updated_at: current.updated_at, changes }, key, signal(), noop, deps);
        const args = { operation_id: randomUUID(), raw_text: request, id, expected_updated_at: current.updated_at, changes, preview_hash: preview.preview_hash ?? '0'.repeat(64) };
        return { preview, args };
      },
      /** The confirmation turn dispatches the frozen proposal unchanged; a retry resends it unchanged too. */
      confirm: (proposal: { args: Record<string, unknown> }) => executeCrmRequirementUpdate(structuredClone(proposal.args), key, signal(), noop, deps),
      preview: (id: string, version: string, changes: RequirementChanges) =>
        previewCrmRequirementUpdate({ id, expected_updated_at: version, changes }, key, signal(), noop, deps),
    };
  }
  /** A person editing the deal directly in the CRM UI between chat turns. */
  const editInCrm = (id: string, patch: Partial<RequirementLiveRecord>) => Object.assign(deals.get(id)!, patch, { updatedAt: tick() });
  const later = (minutes: number) => { clock += minutes * 60_000; };
  const logFor = (proposal: { args: Record<string, unknown> }) => notes.get(operationUuid(String(proposal.args.operation_id), 'log-note'));
  return { deals, notes, patches, faults, active, as, editInCrm, later, logFor };
}

describe('single employee across several turns', () => {
  it('handles a change, then a follow-up change on the next turn, each with its own log note', async () => {
    const w = world(), me = w.as('primary');
    const first = await me.propose({ budget: '22 rs/sqft per month' }, DEAL, 'Change the budget to 22 per sqft');
    expect(first.preview.confirmation_text).toContain('• Budget: 20 rs/sqft per month → 22 rs/sqft per month');
    w.later(3);
    expect(await me.confirm(first)).toMatchObject({ outcome: 'updated', data: { change_log: 'saved' } });

    w.later(10);
    const second = await me.propose({ stage: 'SITE_VISIT', next_follow_up: '2026-12-05' }, DEAL, 'Site visit done, follow up Saturday');
    expect(second.preview.changes).toEqual([
      { field: 'stage', label: 'Stage', before: 'Proposal shared', after: 'Site visit' },
      { field: 'nextFollowUp', label: 'Next follow-up', before: null, after: '5 Dec 2026' },
    ]);
    expect(await me.confirm(second)).toMatchObject({ outcome: 'updated' });
    expect(w.deals.get(DEAL)).toMatchObject({ budget: '22 rs/sqft per month', stage: 'SITE_VISIT', nextFollowUp: '2026-12-05T06:30:00.000Z' });
    expect(w.notes.size).toBe(2);
    expect(w.logFor(first)?.body).toContain('Budget changed from “20 rs/sqft per month” to “22 rs/sqft per month”.');
    expect(w.logFor(second)?.body).toMatch(/Stage moved from Proposal shared to Site visit\.\nNext follow-up set to 5 Dec 2026\.$/);
    expect(w.logFor(second)?.author).toBe('Synthetic Primary');
  });

  it('refuses a proposal built on a version the employee already changed', async () => {
    const w = world(), me = w.as('primary');
    const before = await me.read();
    if (!before.editable) throw new Error('fixture deal must be editable');
    await me.confirm(await me.propose({ budget: '22 rs/sqft per month' }));
    // A later turn reuses the version read before the first save.
    await expect(me.preview(DEAL, before.updated_at, { city: 'Bengaluru' })).rejects.toMatchObject({ code: 'CRM_REQUIREMENT_VERSION_CONFLICT' });
    const fresh = await me.propose({ city: 'Bengaluru' });
    expect(await me.confirm(fresh)).toMatchObject({ outcome: 'updated' });
    expect(w.patches.map(entry => entry.patch)).toEqual([{ budget: '22 rs/sqft per month' }, { city: 'Bengaluru' }]);
  });

  it('applies only the revised request when the employee changes their mind before confirming', async () => {
    const w = world(), me = w.as('primary');
    const original = await me.propose({ budget: '22 rs/sqft per month' }, DEAL, 'Make the budget 22');
    const revised = await me.propose({ budget: '23 rs/sqft per month' }, DEAL, 'Actually make it 23');
    // The revised proposal shares the version, so the original's preview cannot be reused for it.
    expect(revised.preview.preview_hash).not.toBe(original.preview.preview_hash);
    expect(await me.confirm({ args: { ...revised.args, preview_hash: original.preview.preview_hash } }))
      .toMatchObject({ outcome: 'not_dispatched', code: 'CRM_PREVIEW_MISMATCH' });
    expect(await me.confirm(revised)).toMatchObject({ outcome: 'updated' });
    // A late confirmation of the abandoned proposal no longer matches the deal.
    expect(await me.confirm(original)).toMatchObject({ outcome: 'not_dispatched', code: 'CRM_REQUIREMENT_VERSION_CONFLICT' });
    expect(w.deals.get(DEAL)?.budget).toBe('23 rs/sqft per month');
    expect(w.patches).toHaveLength(1);
    expect(w.notes.size).toBe(1);
  });

  it('treats a repeated confirmation of the same proposal as one change', async () => {
    const w = world(), me = w.as('primary');
    const proposal = await me.propose({ priority: 4 });
    const results = [await me.confirm(proposal), await me.confirm(proposal), await me.confirm(proposal)];
    expect(results.map(result => result.outcome)).toEqual(['updated', 'replayed', 'replayed']);
    expect(results[1]).toMatchObject({ data: { change_log: 'saved' } });
    expect(w.patches).toEqual([{ dealId: DEAL, patch: { priority: 'RATING_4' } }]);
    expect(w.notes.size).toBe(1);
  });

  it('says nothing needs changing when a later turn repeats an already applied request', async () => {
    const w = world(), me = w.as('primary');
    await me.confirm(await me.propose({ next_follow_up: '2026-12-05' }));
    const repeat = await me.propose({ next_follow_up: '2026-12-05' });
    expect(repeat.preview).toMatchObject({ no_change: true, changes: [] });
    expect(await me.confirm(repeat)).toMatchObject({ outcome: 'not_dispatched', code: 'CRM_REQUIREMENT_NO_CHANGE' });
    expect(w.patches).toHaveLength(1);
  });

  it('asks again on an ambiguous assignee, then applies the clarified one', async () => {
    const w = world(), me = w.as('primary');
    w.deals.get(DEAL)!.secondaryAssigneeUserId = null;
    await expect(me.propose({ secondary_assignee: 'Jordan' })).resolves.toMatchObject({ preview: { changes: [{ after: 'Jordan Newcomer' }] } });
    await expect(me.propose({ secondary_assignee: 'Sam' })).rejects.toMatchObject({ code: 'CRM_ASSIGNEE_UNKNOWN' });
    await expect(me.propose({ secondary_assignee: 'Synthetic Primary' })).rejects.toMatchObject({ code: 'CRM_ASSIGNEE_DUPLICATE' });
    const clarified = await me.propose({ secondary_assignee: 'robin.sample@wareongo.com' });
    expect(await me.confirm(clarified)).toMatchObject({ outcome: 'updated' });
    expect(w.logFor(clarified)?.body).toContain('Secondary assignee set to Robin Sample.');
  });
});

describe('the deal changes between turns', () => {
  it('blocks a confirmation after someone edits the deal in the CRM, then previews against the new values', async () => {
    const w = world(), me = w.as('primary');
    const proposal = await me.propose({ budget: '22 rs/sqft per month' });
    w.later(30);
    w.editInCrm(DEAL, { budget: '21 rs/sqft per month' });
    expect(await me.confirm(proposal)).toMatchObject({ outcome: 'not_dispatched', code: 'CRM_REQUIREMENT_VERSION_CONFLICT' });
    expect(w.deals.get(DEAL)?.budget).toBe('21 rs/sqft per month');
    const again = await me.propose({ budget: '22 rs/sqft per month' });
    expect(again.preview.changes).toEqual([{ field: 'budget', label: 'Budget', before: '21 rs/sqft per month', after: '22 rs/sqft per month' }]);
    expect(await me.confirm(again)).toMatchObject({ outcome: 'updated' });
    expect(w.notes.size).toBe(1);
  });

  it('lets only the first of two assignees confirming against the same version save', async () => {
    const w = world(), primary = w.as('primary'), secondary = w.as('secondary');
    const mine = await primary.propose({ budget: '22 rs/sqft per month' });
    const theirs = await secondary.propose({ budget: '25 rs/sqft per month' });
    expect(await secondary.confirm(theirs)).toMatchObject({ outcome: 'updated' });
    expect(await primary.confirm(mine)).toMatchObject({ outcome: 'not_dispatched', code: 'CRM_REQUIREMENT_VERSION_CONFLICT' });
    const rebased = await primary.propose({ budget: '22 rs/sqft per month' });
    expect(rebased.preview.changes[0]).toMatchObject({ before: '25 rs/sqft per month', after: '22 rs/sqft per month' });
    expect(w.logFor(theirs)?.author).toBe('Robin Sample');
  });

  it('stops an employee whose assignment was removed while their proposal waited', async () => {
    const w = world(), secondary = w.as('secondary'), admin = w.as('admin');
    const waiting = await secondary.propose({ city: 'Bengaluru' });
    expect(await admin.confirm(await admin.propose({ secondary_assignee: null }))).toMatchObject({ outcome: 'updated' });
    expect(await secondary.confirm(waiting)).toMatchObject({ outcome: 'not_dispatched', code: 'CRM_REQUIREMENT_NOT_EDITABLE' });
    expect(await secondary.read()).toMatchObject({ editable: false });
    expect(w.deals.get(DEAL)?.city).toBe('Bangalore');
  });

  it('stops an employee deactivated before confirming', async () => {
    const w = world(), me = w.as('primary');
    const proposal = await me.propose({ priority: 2 });
    w.active.delete(people.primary.employeeId);
    expect(await me.confirm(proposal)).toMatchObject({ outcome: 'not_dispatched', code: 'EMPLOYEE_INACTIVE' });
    expect(w.patches).toHaveLength(0);
  });

  it('refuses a deal deleted while the proposal waited', async () => {
    const w = world(), me = w.as('primary');
    const proposal = await me.propose({ priority: 2 });
    w.editInCrm(DEAL, { deletedAt: '2026-12-02T09:00:00.000Z' });
    expect(await me.confirm(proposal)).toMatchObject({ outcome: 'not_dispatched', code: 'CRM_REQUIREMENT_NOT_FOUND' });
  });
});

describe('who may edit', () => {
  it('lets an admin reassign and move any deal, and the new assignee then edit it', async () => {
    const w = world(), admin = w.as('admin'), newcomer = w.as('newcomer');
    expect(await newcomer.read()).toMatchObject({ editable: false });
    const handover = await admin.propose({ primary_assignee: 'Jordan', stage: 'FOLLOW_UP' }, DEAL, 'Give this to Jordan and move it to follow-up');
    expect(handover.preview.your_access).toBe('admin');
    expect(await admin.confirm(handover)).toMatchObject({ outcome: 'updated' });
    expect(w.logFor(handover)?.body).toContain('Primary assignee changed from Synthetic Primary to Jordan Newcomer.');
    expect(w.logFor(handover)?.author).toBe('Admin Tester');
    const followUp = await newcomer.propose({ last_contacted: '2026-12-02T14:30' }, DEAL, 'Called the client at 2:30');
    expect(followUp.preview.your_access).toBe('primary_assignee');
    expect(await newcomer.confirm(followUp)).toMatchObject({ outcome: 'updated' });
    expect(w.deals.get(DEAL)?.lastContacted).toBe('2026-12-02T09:00:00.000Z');
    expect(await w.as('primary').read()).toEqual({ id: DEAL, editable: false, reason: expect.stringContaining('An admin can edit any deal') });
  });

  it('keeps Analysts to their own deals and lets owners and creators edit theirs', async () => {
    const w = world();
    await expect(w.as('analyst').propose({ priority: 1 })).rejects.toMatchObject({ code: 'CRM_REQUIREMENT_NOT_EDITABLE' });
    await expect(w.as('primary').propose({ priority: 1 }, OTHER_DEAL)).rejects.toMatchObject({ code: 'CRM_REQUIREMENT_NOT_EDITABLE' });
    w.editInCrm(OTHER_DEAL, { ownerId: people.analyst.member });
    await expect(w.as('analyst').propose({ priority: 1 }, OTHER_DEAL)).resolves.toMatchObject({ preview: { your_access: 'owner' } });
    w.editInCrm(OTHER_DEAL, { ownerId: null, createdBy: { workspaceMemberId: people.newcomer.member } });
    await expect(w.as('newcomer').propose({ priority: 1 }, OTHER_DEAL)).resolves.toMatchObject({ preview: { your_access: 'creator' } });
  });

  it('moves a deal to lost with its reason in one confirmed change', async () => {
    const w = world(), me = w.as('primary');
    const lost = await me.propose({ stage: 'DEAL_LOST', reason_for_deal_lost: 'Client chose another site' }, DEAL, 'Mark lost, they chose another site');
    expect(await me.confirm(lost)).toMatchObject({ outcome: 'updated' });
    expect(w.logFor(lost)?.body).toContain('Stage moved from Proposal shared to Deal lost.\nReason deal lost set to “Client chose another site”.');
  });
});

describe('failures and recovery across turns', () => {
  it('keeps the edit when the note fails, lets other work continue, and adds the note on retry', async () => {
    const w = world(), me = w.as('primary');
    w.faults.noteFailures = 2;
    const first = await me.propose({ budget: '22 rs/sqft per month' });
    expect(await me.confirm(first)).toMatchObject({ outcome: 'updated', data: { change_log: 'pending' } });
    // The employee moves on to another change before retrying.
    const next = await me.propose({ priority: 5 });
    expect(await me.confirm(next)).toMatchObject({ outcome: 'updated', data: { change_log: 'saved' } });
    expect(await me.confirm(first)).toMatchObject({ outcome: 'replayed', data: { change_log: 'saved' } });
    expect(w.patches).toHaveLength(2);
    expect(w.logFor(first)?.body).toContain('Budget changed');
    expect(w.logFor(next)?.body).toContain('Priority set to 5 of 5.');
  });

  it('never re-sends an edit whose response was lost, even when the employee retries', async () => {
    const w = world(), me = w.as('primary');
    w.faults.loseNextPatchResponse = true;
    const proposal = await me.propose({ stage: 'NEGOTIATION' });
    expect(await me.confirm(proposal)).toMatchObject({ outcome: 'outcome_unknown' });
    expect(await me.confirm(proposal)).toMatchObject({ outcome: 'outcome_unknown' });
    expect(w.patches).toHaveLength(1);
    // A fresh request sees the applied stage and proposes nothing new.
    expect((await me.propose({ stage: 'NEGOTIATION' })).preview).toMatchObject({ no_change: true });
  });

  it('refuses to reuse an operation for different arguments', async () => {
    const w = world(), me = w.as('primary');
    const proposal = await me.propose({ priority: 3 });
    await me.confirm(proposal);
    const tampered = { args: { ...proposal.args, raw_text: 'A different request' } };
    expect(await me.confirm(tampered)).toMatchObject({ outcome: 'not_dispatched', code: 'CRM_OPERATION_CONFLICT' });
    expect(w.patches).toHaveLength(1);
  });
});

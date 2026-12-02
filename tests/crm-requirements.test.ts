/** Synthetic records only. No Twenty calls or production data. */
import { describe, expect, it } from 'vitest';
import type { Principal } from '../src/lib/auth';
import {
  operationUuid, presentedDiff, requirementAccess, requirementConfirmationText, requirementDiff, requirementInstant,
  requirementLogNote, requirementPatch, requirementPreviewHash, requirementProblems, resolveAssignees, resolveCrmMember,
  samePreviewHash, type CrmMember, type RequirementLiveRecord,
} from '../src/lib/crm-writes/requirements';

const dealId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const me = '11111111-1111-4111-8111-111111111111';
const alexTest = '22222222-2222-4222-8222-222222222222';
const alexOther = '33333333-3333-4333-8333-333333333333';
const robin = '44444444-4444-4444-8444-444444444444';
const version = '2026-12-01T10:00:00.000Z';
const env = { CONTEXT_KEY_ENCRYPTION_SECRET: 'synthetic-encryption-secret-at-least-32-bytes' };
const members: CrmMember[] = [
  { id: me, name: 'Synthetic Employee', email: 'employee@wareongo.com' },
  { id: alexTest, name: 'Alex Test', email: 'alex.test@wareongo.com' },
  { id: alexOther, name: 'Alex Other', email: 'alex.other@wareongo.com' },
  { id: robin, name: 'Robin Sample', email: 'robin.sample@wareongo.com' },
];
const names = new Map(members.map(member => [member.id, member.name]));
function deal(overrides: Partial<RequirementLiveRecord> = {}): RequirementLiveRecord {
  return { id: dealId, updatedAt: version, deletedAt: null, name: 'Test Logistics - 50000 sqft - Hoskote', stage: 'PROPOSAL_SHARED',
    ownerId: null, createdBy: { workspaceMemberId: null }, primaryAssigneeUserId: null, secondaryAssigneeUserId: null,
    companyName: 'Test Logistics', city: 'Bangalore', microMarket: null, budget: '20 rs/sqft per month', requirementInSft: 50000,
    pocName: { firstName: 'Synthetic', lastName: 'Contact' },
    pocPhoneNumber: { primaryPhoneNumber: '9876543210', primaryPhoneCallingCode: '+91', primaryPhoneCountryCode: 'IN', additionalPhones: [] },
    leadSource: 'BROKER', duration: null, repeatClient: [], priority: null, reasonForDealLost: null, nextFollowUp: null, lastContacted: null,
    ...overrides };
}
const actor = (overrides: Partial<Principal> = {}): Principal => ({ employeeId: 7, email: 'employee@wareongo.com', keyId: 'synthetic',
  scopes: ['crm:read', 'crm.requirements:write'], twentyUserId: me, isAnalyst: false, isAdmin: false, ...overrides });

describe('requirement edit access', () => {
  it.each([
    ['owner', { ownerId: me }],
    ['creator', { createdBy: { workspaceMemberId: me.toUpperCase() } }],
    ['primary_assignee', { primaryAssigneeUserId: me }],
    ['secondary_assignee', { secondaryAssigneeUserId: me }],
  ] as const)('lets an employee edit a deal where they are %s', (access, relation) => {
    expect(requirementAccess(deal(relation), actor())).toBe(access);
  });
  it('refuses unrelated deals, even to Analysts, and allows admins every live deal', () => {
    const unrelated = deal({ ownerId: alexTest, primaryAssigneeUserId: robin });
    expect(requirementAccess(unrelated, actor())).toBeNull();
    expect(requirementAccess(unrelated, actor({ isAnalyst: true }))).toBeNull();
    expect(requirementAccess(unrelated, actor({ isAdmin: true }))).toBe('admin');
    expect(requirementAccess(deal({ ownerId: me, deletedAt: version }), actor({ isAdmin: true }))).toBeNull();
    expect(requirementAccess(deal({ ownerId: me }), actor({ twentyUserId: null }))).toBeNull();
  });
});

describe('requirement dates', () => {
  it('stores date-only values at noon India time and explicit times as given in India time', () => {
    expect(requirementInstant('2026-12-04')).toBe('2026-12-04T06:30:00.000Z');
    expect(requirementInstant('2026-12-04T15:00')).toBe('2026-12-04T09:30:00.000Z');
    expect(requirementInstant('2026-12-04T00:15')).toBe('2026-12-03T18:45:00.000Z');
    expect(() => requirementInstant('2026-02-30')).toThrow();
    expect(requirementProblems({ next_follow_up: '2026-13-01' })).toEqual(['a valid next follow up date']);
  });
  it('treats a date-only request for the already recorded India day as no change', () => {
    const current = deal({ nextFollowUp: '2026-12-04T09:15:00.000Z' }); // 14:45 IST
    expect(requirementPatch({ next_follow_up: '2026-12-04' }, current, {})).toEqual({});
    expect(requirementPatch({ next_follow_up: '2026-12-05' }, current, {})).toEqual({ nextFollowUp: '2026-12-05T06:30:00.000Z' });
    expect(requirementPatch({ next_follow_up: null }, current, {})).toEqual({ nextFollowUp: null });
  });
});

describe('requirement patch', () => {
  it('maps requested fields to native values and drops values the deal already has', () => {
    expect(requirementPatch({ budget: '22 rs/sqft per month', stage: 'SITE_VISIT', priority: 3, city: 'Bangalore', micro_market: null }, deal(), {}))
      .toEqual({ budget: '22 rs/sqft per month', stage: 'SITE_VISIT', priority: 'RATING_3' });
    expect(requirementPatch({ reason_for_deal_lost: 'Chose another site', stage: 'DEAL_LOST' }, deal(), {}))
      .toEqual({ reasonForDealLost: 'Chose another site', stage: 'DEAL_LOST' });
  });
  it('needs a title carrying a changed requirement, because the numeric field cannot hold ranges', () => {
    expect(requirementProblems({ requirement: '40000-50000 sqft' })).toContain('updated title carrying the new requirement');
    const changes = { requirement: '40000-50000 sqft', title: 'Test Logistics - 40000-50000 sqft - Hoskote' };
    expect(requirementProblems(changes)).toEqual([]);
    expect(requirementPatch(changes, deal(), {})).toEqual({ name: changes.title, requirementInSft: null });
    expect(requirementProblems({})).toEqual(['at least one requested change']);
    expect(requirementProblems({ poc_phone: '+1 415 555 0100' })).toEqual(['an explicitly supplied Indian contact number']);
  });
  it('resolves assignees by exact email, full name or unique first name and never guesses', () => {
    expect(resolveCrmMember('robin', members).id).toBe(robin);
    expect(resolveCrmMember('Alex Test', members).id).toBe(alexTest);
    expect(resolveCrmMember('ALEX.OTHER@wareongo.com', members).id).toBe(alexOther);
    expect(() => resolveCrmMember('Alex', members)).toThrow(expect.objectContaining({ code: 'CRM_ASSIGNEE_AMBIGUOUS' }));
    expect(() => resolveCrmMember('Jordan', members)).toThrow(expect.objectContaining({ code: 'CRM_ASSIGNEE_UNKNOWN' }));
    const changes = { primary_assignee: 'Robin', secondary_assignee: null };
    expect(requirementPatch(changes, deal({ secondaryAssigneeUserId: alexTest }), resolveAssignees(changes, members)))
      .toEqual({ primaryAssigneeUserId: robin, secondaryAssigneeUserId: null });
  });
  it('refuses the same person as primary and secondary assignee', () => {
    const changes = { primary_assignee: 'robin.sample@wareongo.com' };
    expect(() => requirementPatch(changes, deal({ secondaryAssigneeUserId: robin }), resolveAssignees(changes, members)))
      .toThrow(expect.objectContaining({ code: 'CRM_ASSIGNEE_DUPLICATE' }));
  });
});

describe('requirement diff and change log', () => {
  const current = deal({ primaryAssigneeUserId: alexTest });
  const patch = { budget: '22 rs/sqft per month', stage: 'SITE_VISIT', microMarket: 'Hoskote', primaryAssigneeUserId: robin,
    nextFollowUp: '2026-12-05T06:30:00.000Z', pocName: { firstName: '', lastName: '' } };
  const diff = requirementDiff(current, patch, names);
  it('describes each change as a plain sentence, attributed and timed in India time', () => {
    const note = requirementLogNote(diff, 'Synthetic Employee', new Date('2026-12-02T08:35:00.000Z'));
    expect(note.title).toBe('Updated via Ramesh: micromarket, budget, contact name, stage, next follow-up, primary assignee');
    expect(note.body).toBe([
      'Synthetic Employee made these changes through Ramesh (WhatsApp) on 2 Dec 2026, 2:05 pm IST:', '',
      'Micromarket set to “Hoskote”.',
      'Budget changed from “20 rs/sqft per month” to “22 rs/sqft per month”.',
      'Contact name cleared (was Synthetic Contact).',
      'Stage moved from Proposal shared to Site visit.',
      'Next follow-up set to 5 Dec 2026.',
      'Primary assignee changed from Alex Test to Robin Sample.',
    ].join('\n'));
  });
  it('keeps very long values within the CRM note limit', () => {
    const long = 'x'.repeat(500);
    const wide = requirementDiff(deal({ name: long, budget: long, companyName: long, city: long }),
      { name: `${long}y`, budget: `${long}y`, companyName: `${long}y`, city: `${long}y`, microMarket: long, reasonForDealLost: long }, names);
    const note = requirementLogNote(wide, 'Synthetic Employee', new Date());
    expect(note.body.length).toBeLessThanOrEqual(2000);
    expect(note.title.length).toBeLessThanOrEqual(160);
  });
  it('shows the confirmation diff with explicit empty values', () => {
    const text = requirementConfirmationText(current.name, presentedDiff(diff));
    expect(text).toContain('*Update Test Logistics - 50000 sqft - Hoskote*');
    expect(text).toContain('• Micromarket: (empty) → Hoskote');
    expect(text).toContain('• Stage: Proposal shared → Site visit');
    expect(text).toContain('A note recording this change will be added to the deal.');
  });
});

describe('preview binding', () => {
  const patch = { budget: '22 rs/sqft per month' };
  const hash = requirementPreviewHash(actor(), dealId, version, patch, env);
  it('binds the employee, record version and exact patch', () => {
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(requirementPreviewHash(actor(), dealId.toUpperCase(), version, { budget: '22 rs/sqft per month' }, env)).toBe(hash);
    for (const changed of [
      requirementPreviewHash(actor(), dealId, '2026-12-01T10:00:01.000Z', patch, env),
      requirementPreviewHash(actor(), dealId, version, { budget: '23 rs/sqft per month' }, env),
      requirementPreviewHash(actor({ employeeId: 8 }), dealId, version, patch, env),
      requirementPreviewHash(actor(), dealId, version, patch, { CONTEXT_KEY_ENCRYPTION_SECRET: 'another-synthetic-secret-of-32-bytes-ok' }),
    ]) expect(changed).not.toBe(hash);
    expect(samePreviewHash(hash, hash)).toBe(true);
    expect(samePreviewHash(hash, 'f'.repeat(64))).toBe(false);
    expect(samePreviewHash(hash, 'not-a-hash')).toBe(false);
  });
  it('derives stable, distinct per-operation note identifiers', () => {
    const operation = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const note = operationUuid(operation, 'log-note');
    expect(note).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(operationUuid(operation.toUpperCase(), 'log-note')).toBe(note);
    expect(operationUuid(operation, 'log-note-target')).not.toBe(note);
  });
});

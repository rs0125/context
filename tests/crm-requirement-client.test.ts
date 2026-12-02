/** Synthetic HTTP responses only. No Twenty calls. */
import { describe, expect, it, vi } from 'vitest';
import { CrmRequirementClient, requirementAvailability } from '../src/lib/crm-writes/requirement-client';
import type { RequirementLiveRecord } from '../src/lib/crm-writes/requirements';

const dealId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const member = '11111111-1111-4111-8111-111111111111';
const version = '2026-12-01T10:00:00.000Z';
const env = { CONTEXT_CRM_REQUIREMENT_EDITS_ENABLED: 'true', CONTEXT_CRM_NOTES_ENABLED: 'true',
  TWENTY_CRM_BASE_URL: 'https://crm.example.test', CONTEXT_CRM_WRITE_API_KEY: 'synthetic' };
const current: RequirementLiveRecord = { id: dealId, updatedAt: version, deletedAt: null, name: 'Test deal', stage: 'PROPOSAL_SHARED',
  ownerId: null, createdBy: { workspaceMemberId: null }, primaryAssigneeUserId: member, secondaryAssigneeUserId: null, budget: '20 rs/sqft per month' };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const signal = () => new AbortController().signal;

describe('requirement client', () => {
  it('requires both the edit flag and note writing', () => {
    expect(requirementAvailability(env)).toEqual({ available: true });
    expect(requirementAvailability({ ...env, CONTEXT_CRM_NOTES_ENABLED: 'false' })).toEqual({ available: false });
    expect(requirementAvailability({ ...env, CONTEXT_CRM_REQUIREMENT_EDITS_ENABLED: undefined })).toEqual({ available: false });
  });
  it('sends one version-pinned PATCH of only the patched fields and verifies the saved values', async () => {
    const patch = { budget: '22 rs/sqft per month', nextFollowUp: '2026-12-05T06:30:00.000Z', primaryAssigneeUserId: null };
    const fetcher = vi.fn(async () => reply(200, { data: { updateOpportunities: [{ ...current, ...patch,
      nextFollowUp: '2026-12-05T06:30:00Z', updatedAt: '2026-12-02T08:35:00.000Z' }] } }));
    const result = await new CrmRequirementClient(env, fetcher as typeof fetch).update(current, patch, signal());
    expect(result).toMatchObject({ outcome: 'updated', record: { budget: '22 rs/sqft per month' } });
    const [url, init] = fetcher.mock.calls[0] as unknown as [URL, RequestInit];
    expect(init.method).toBe('PATCH');
    expect(url.origin + url.pathname).toBe('https://crm.example.test/rest/opportunities');
    expect(url.searchParams.get('filter')).toBe(`id[eq]:"${dealId}",updatedAt[eq]:"${version}",deletedAt[is]:NULL`);
    expect(JSON.parse(String(init.body))).toEqual(patch);
  });
  it('treats an empty match as a version conflict and an unverifiable save as uncertain', async () => {
    const empty = vi.fn(async () => reply(200, { data: { updateOpportunities: [] } }));
    expect(await new CrmRequirementClient(env, empty as typeof fetch).update(current, { budget: 'x' }, signal()))
      .toEqual({ outcome: 'rejected', code: 'CRM_REQUIREMENT_VERSION_CONFLICT' });
    const different = vi.fn(async () => reply(200, { data: { updateOpportunities: [{ ...current, budget: 'y', updatedAt: '2026-12-02T08:35:00.000Z' }] } }));
    expect(await new CrmRequirementClient(env, different as typeof fetch).update(current, { budget: 'x' }, signal())).toEqual({ outcome: 'outcome_unknown' });
    const stale = vi.fn(async () => reply(200, { data: { updateOpportunities: [{ ...current, budget: 'x' }] } }));
    expect(await new CrmRequirementClient(env, stale as typeof fetch).update(current, { budget: 'x' }, signal())).toEqual({ outcome: 'outcome_unknown' });
    const failed = vi.fn(async () => reply(502, {}));
    expect(await new CrmRequirementClient(env, failed as typeof fetch).update(current, { budget: 'x' }, signal())).toEqual({ outcome: 'outcome_unknown' });
    const refused = vi.fn(async () => reply(403, {}));
    expect(await new CrmRequirementClient(env, refused as typeof fetch).update(current, { budget: 'x' }, signal())).toEqual({ outcome: 'rejected' });
  });
  it('never sends fields outside the editable set', async () => {
    const fetcher = vi.fn();
    expect(await new CrmRequirementClient(env, fetcher as typeof fetch).update(current, { ownerId: member }, signal()))
      .toEqual({ outcome: 'rejected', code: 'CRM_REQUIREMENT_CHANGE_INVALID' });
    expect(await new CrmRequirementClient(env, fetcher as typeof fetch).update(current, { description: 'rewritten' }, signal()))
      .toEqual({ outcome: 'rejected', code: 'CRM_REQUIREMENT_CHANGE_INVALID' });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('reads one live deal and the current members', async () => {
    const fetcher = vi.fn(async (url: URL) => url.pathname.endsWith('/workspaceMembers')
      ? reply(200, { data: { workspaceMembers: [{ id: member.toUpperCase(), userEmail: 'Employee@wareongo.com', deletedAt: null,
        name: { firstName: 'Synthetic', lastName: 'Employee' } }] }, pageInfo: { hasNextPage: false } })
      : reply(200, { data: { opportunity: current } }));
    const client = new CrmRequirementClient(env, fetcher as unknown as typeof fetch);
    expect(await client.read(dealId, signal())).toMatchObject({ id: dealId, updatedAt: version });
    expect(await client.members(signal())).toEqual([{ id: member, email: 'employee@wareongo.com', name: 'Synthetic Employee' }]);
    const missing = new CrmRequirementClient(env, vi.fn(async () => reply(404, {})) as typeof fetch);
    await expect(missing.read(dealId, signal())).rejects.toMatchObject({ code: 'CRM_REQUIREMENT_NOT_FOUND' });
    const deleted = new CrmRequirementClient(env, vi.fn(async () => reply(200, { data: { opportunity: { ...current, deletedAt: version } } })) as typeof fetch);
    await expect(deleted.read(dealId, signal())).rejects.toMatchObject({ code: 'CRM_REQUIREMENT_NOT_FOUND' });
  });
});

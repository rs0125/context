/** Fixed-purpose Twenty adapter for confirmed requirement edits. No model-controlled URL, method, filter or field. */
import { z } from 'zod';
import type { Principal } from '../auth';
import { HttpError } from '../errors';
import { boundedCrmJson, crmWriteConnectionConfiguration, MAX_RFQ_RESPONSE_BYTES, verifyCrmCreator } from './client';
import { crmNotesConfiguration } from './notes-client';
import type { CrmCreator } from './rfq';
import { REQUIREMENT_FIELDS, requirementLiveSchema, sameNativeValue, type CrmMember, type RequirementLiveRecord } from './requirements';

export function requirementConfiguration(env: Partial<NodeJS.ProcessEnv> = process.env) {
  if (env.CONTEXT_CRM_REQUIREMENT_EDITS_ENABLED !== 'true') throw new HttpError(503, 'CRM_REQUIREMENT_EDITS_DISABLED', 'Deal editing is not enabled.');
  // Every applied edit is logged as a deal note, so note writing must be available too.
  crmNotesConfiguration(env);
  return crmWriteConnectionConfiguration(env);
}
export function requirementAvailability(env: Partial<NodeJS.ProcessEnv> = process.env) {
  try { requirementConfiguration(env); return { available: true }; } catch { return { available: false }; }
}

const memberSchema = z.object({ id: z.string().uuid(), userEmail: z.string().max(320), deletedAt: z.null(),
  name: z.object({ firstName: z.string().max(200), lastName: z.string().max(200) }) }).passthrough();
export type RequirementUpdateOutcome = { outcome: 'updated'; record: RequirementLiveRecord }
  | { outcome: 'rejected' | 'outcome_unknown'; code?: string };
const unknown = (): RequirementUpdateOutcome => ({ outcome: 'outcome_unknown' });

export class CrmRequirementClient {
  constructor(private readonly env: Partial<NodeJS.ProcessEnv> = process.env, private readonly fetcher: typeof fetch = fetch) {}
  private request(path: string, method: 'GET' | 'PATCH', signal: AbortSignal, body?: unknown) {
    const { origin, key } = requirementConfiguration(this.env);
    signal.throwIfAborted();
    return this.fetcher(new URL(path, origin), { method, redirect: 'error', cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  async creator(actor: Principal, signal: AbortSignal): Promise<CrmCreator> {
    requirementConfiguration(this.env);
    return verifyCrmCreator(actor, signal, this.env, this.fetcher);
  }
  /** Callers authorize the returned record against the current employee before using or disclosing it. */
  async read(id: string, signal: AbortSignal): Promise<RequirementLiveRecord> {
    const parsed = z.string().uuid().safeParse(id);
    if (!parsed.success) throw new HttpError(400, 'CRM_REQUIREMENT_ID_INVALID', 'A valid deal ID is required.');
    const target = parsed.data.toLowerCase();
    try {
      const response = await this.request(`/rest/opportunities/${target}?depth=0`, 'GET', signal);
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404 && !response.redirected) throw new HttpError(404, 'CRM_REQUIREMENT_NOT_FOUND', 'That deal is no longer available.');
        throw new Error();
      }
      const result = z.object({ data: z.object({ opportunity: requirementLiveSchema }) }).parse(await boundedCrmJson(response, MAX_RFQ_RESPONSE_BYTES));
      const record = result.data.opportunity;
      if (record.id.toLowerCase() !== target) throw new Error();
      if (record.deletedAt !== null) throw new HttpError(404, 'CRM_REQUIREMENT_NOT_FOUND', 'That deal is no longer available.');
      return record;
    } catch (error) {
      if (error instanceof HttpError && error.code === 'CRM_REQUIREMENT_NOT_FOUND') throw error;
      throw new HttpError(503, 'CRM_REQUIREMENT_UNAVAILABLE', 'The current deal could not be verified. Nothing was changed.');
    }
  }
  /** Current workspace members: assignment targets and display names for recorded member IDs. */
  async members(signal: AbortSignal): Promise<CrmMember[]> {
    try {
      const query = new URLSearchParams({ limit: '200', depth: '0', filter: 'deletedAt[is]:NULL' });
      const response = await this.request(`/rest/workspaceMembers?${query}`, 'GET', signal);
      if (!response.ok) { await response.body?.cancel(); throw new Error(); }
      const page = z.object({ data: z.object({ workspaceMembers: z.array(memberSchema).max(200) }), pageInfo: z.object({ hasNextPage: z.literal(false) }) })
        .parse(await boundedCrmJson(response, 512_000));
      return page.data.workspaceMembers.map(member => ({ id: member.id.toLowerCase(), email: member.userEmail.toLowerCase(),
        name: `${member.name.firstName} ${member.name.lastName}`.replace(/\s+/g, ' ').trim() || member.userEmail }));
    } catch {
      throw new HttpError(503, 'CRM_MEMBERS_UNAVAILABLE', 'CRM members could not be verified. Nothing was changed.');
    }
  }
  /** One version-pinned PATCH. Any intervening CRM edit changes updatedAt, so the filter then matches nothing. */
  async update(current: RequirementLiveRecord, patch: Record<string, unknown>, signal: AbortSignal): Promise<RequirementUpdateOutcome> {
    const fields = Object.keys(patch);
    if (!fields.length || fields.some(field => !(REQUIREMENT_FIELDS as readonly string[]).includes(field)) || current.deletedAt !== null
      || !requirementLiveSchema.safeParse(current).success) return { outcome: 'rejected', code: 'CRM_REQUIREMENT_CHANGE_INVALID' };
    try {
      const filter = `id[eq]:"${current.id.toLowerCase()}",updatedAt[eq]:"${current.updatedAt}",deletedAt[is]:NULL`;
      const response = await this.request(`/rest/opportunities?${new URLSearchParams({ depth: '0', filter })}`, 'PATCH', signal, patch);
      if (!response.ok) {
        await response.body?.cancel();
        // Only explicit validation/access rejections establish that nothing changed.
        return { outcome: [400, 401, 403, 404, 409, 412, 422].includes(response.status) && !response.redirected ? 'rejected' : 'outcome_unknown' };
      }
      const result = z.object({ data: z.object({ updateOpportunities: z.array(requirementLiveSchema).max(1) }) })
        .parse(await boundedCrmJson(response, MAX_RFQ_RESPONSE_BYTES));
      if (response.status !== 200) return unknown();
      const record = result.data.updateOpportunities[0];
      if (!record) return { outcome: 'rejected', code: 'CRM_REQUIREMENT_VERSION_CONFLICT' };
      if (record.id.toLowerCase() !== current.id.toLowerCase() || record.deletedAt !== null
        || Date.parse(record.updatedAt) <= Date.parse(current.updatedAt)
        || fields.some(field => !sameNativeValue(field, record[field], patch[field]))) return unknown();
      return { outcome: 'updated', record };
    } catch { return unknown(); }
  }
}

/** Discovery, gates, confirmation metadata and request binding for requirement edits. No provider calls. */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KeyRegistration } from '../src/lib/auth';
import { HttpError } from '../src/lib/errors';
import { handleMcpRequest } from '../src/lib/mcp';
import { argumentsSha256, MCP_READ_CONTRACTS } from '../src/lib/mcp-read-contract';
import type { PromptValues } from '../src/lib/prompt-definitions';
vi.mock('../src/lib/prompts', () => ({ loadPromptValues: async () => ({}) }));
const origin = 'https://context.example.test';
const dealId = randomUUID();
const grants: KeyRegistration['scopes'] = ['crm:read', 'crm.requirements:write', 'crm.rfq:write', 'crm.notes:write'];
const tools = ['read_crm_requirement', 'preview_crm_requirement_update', 'update_crm_requirement'] as const;
function key(scopes = grants): KeyRegistration { return { id: randomUUID(), hash: 'a'.repeat(64), employeeId: 7, employeeEmail: 'test@wareongo.com', scopes, expiresAt: '2099-01-01T00:00:00Z' }; }
function rpc(method: string, params: object = {}) { return new Request(`${origin}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }); }
async function wire(response: Response) { const body = await response.text(); return response.headers.get('content-type')?.includes('text/event-stream') ? JSON.parse(body.split('\n').filter(line => line.startsWith('data:')).at(-1)!.slice(5)) : JSON.parse(body); }
const names = async (overrides: Parameters<typeof handleMcpRequest>[1]) => (await wire(await handleMcpRequest(rpc('tools/list'), overrides))).result.tools.map((tool: { name: string }) => tool.name) as string[];
const update = () => ({ operation_id: randomUUID(), id: dealId, expected_updated_at: '2026-12-01T10:00:00.000Z',
  changes: { budget: '22 rs/sqft per month' }, preview_hash: 'b'.repeat(64), raw_text: 'Change the budget to 22 rs/sqft per month' });
beforeEach(() => {
  vi.stubEnv('CONTEXT_CONSOLE_ORIGIN', origin); vi.stubEnv('CONTEXT_CRM_REQUIREMENT_EDITS_ENABLED', 'true');
  vi.stubEnv('CONTEXT_CRM_NOTES_ENABLED', 'true'); vi.stubEnv('CONTEXT_CRM_RFQ_WRITES_ENABLED', 'true'); vi.stubEnv('CONTEXT_CRM_RFQ_EDITS_ENABLED', 'true');
  vi.stubEnv('TWENTY_CRM_BASE_URL', 'https://crm.example.test'); vi.stubEnv('CONTEXT_CRM_WRITE_API_KEY', 'synthetic');
});
afterEach(() => vi.unstubAllEnvs());

describe('requirement edit discovery', () => {
  it('offers the confirmed edit on WhatsApp in place of the direct RFQ edit', async () => {
    const { result } = await wire(await handleMcpRequest(rpc('tools/list'), { authenticate: async () => key(), platform: 'whatsapp' }));
    const listed = result.tools.map((tool: { name: string }) => tool.name);
    expect(listed).toEqual(expect.arrayContaining([...tools, 'undo_crm_rfq', 'create_crm_rfq']));
    expect(listed).not.toContain('update_crm_rfq');
    const save = result.tools.find((tool: { name: string }) => tool.name === 'update_crm_requirement');
    expect(save._meta['wareongo/context-write-v1']).toEqual({ executionMode: 'confirmation', requiredScopes: ['crm:read', 'crm.requirements:write'],
      sourceFamily: 'crm', effect: 'update', idempotencyArgument: 'operation_id', sourceTextArgument: 'raw_text',
      preview: { tool: 'preview_crm_requirement_update', hashArgument: 'preview_hash', textField: 'confirmation_text' } });
    expect(save.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(save.inputSchema.required).toEqual(expect.arrayContaining(['operation_id', 'id', 'expected_updated_at', 'changes', 'preview_hash', 'raw_text']));
    for (const name of ['read_crm_requirement', 'preview_crm_requirement_update'] as const) {
      expect(MCP_READ_CONTRACTS[name]).toEqual({ requiredScopes: ['crm:read', 'crm.requirements:write'], sourceFamily: 'crm' });
      expect(result.tools.find((tool: { name: string }) => tool.name === name).annotations.readOnlyHint).toBe(true);
    }
  });
  it('is not offered to Claude, which keeps its existing RFQ tools', async () => {
    const listed = await names({ authenticate: async () => key(), platform: 'claude' });
    for (const name of tools) expect(listed).not.toContain(name);
    expect(listed).toContain('update_crm_rfq');
  });
  it.each(['disabled', 'notes-disabled', 'no-grant', 'no-crm-read', 'no-credential'] as const)('hides and rejects requirement edits when %s', async reason => {
    if (reason === 'disabled') vi.stubEnv('CONTEXT_CRM_REQUIREMENT_EDITS_ENABLED', 'false');
    if (reason === 'notes-disabled') vi.stubEnv('CONTEXT_CRM_NOTES_ENABLED', 'false');
    if (reason === 'no-credential') vi.stubEnv('CONTEXT_CRM_WRITE_API_KEY', '');
    const scopes = reason === 'no-grant' ? grants.filter(scope => scope !== 'crm.requirements:write')
      : reason === 'no-crm-read' ? grants.filter(scope => scope !== 'crm:read') : grants;
    const requirementUpdate = vi.fn();
    const overrides = { authenticate: async () => key(scopes), platform: 'whatsapp' as const, requirementUpdate };
    const listed = await names(overrides);
    for (const name of tools) expect(listed).not.toContain(name);
    const denied = await wire(await handleMcpRequest(rpc('tools/call', { name: 'update_crm_requirement', arguments: update() }), overrides));
    expect(denied.error || denied.result?.isError).toBeTruthy();
    expect(requirementUpdate).not.toHaveBeenCalled();
  });
  it('honours an administrator removing WhatsApp from the tool platforms', async () => {
    const prompts = async () => ({ toolPlatforms: { update_crm_requirement: ['claude'] } }) as PromptValues;
    const listed = await names({ authenticate: async () => key(), platform: 'whatsapp', prompts });
    expect(listed).not.toContain('update_crm_requirement');
    expect(listed).toContain('update_crm_rfq');
  });
});

describe('requirement edit calls', () => {
  it('binds the saved change receipt to the exact request', async () => {
    const args = update();
    const requirementUpdate = vi.fn(async () => ({ operation_id: args.operation_id, outcome: 'updated' as const, code: 'CRM_REQUIREMENT_UPDATED', message: 'Saved.' }));
    const { result } = await wire(await handleMcpRequest(rpc('tools/call', { name: 'update_crm_requirement', arguments: args }),
      { authenticate: async () => key(), platform: 'whatsapp', requirementUpdate }));
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent.meta).toEqual({ toolName: 'update_crm_requirement', employeeId: 7, argumentsSha256: argumentsSha256(args) });
    expect(requirementUpdate).toHaveBeenCalledWith(args, expect.objectContaining({ employeeId: 7 }), expect.any(AbortSignal), expect.any(Function));
  });
  it('returns previews as cited reads and access refusals as read errors', async () => {
    const args = { id: dealId, expected_updated_at: '2026-12-01T10:00:00.000Z', changes: { stage: 'SITE_VISIT' } };
    const requirementPreview = vi.fn(async () => ({ id: dealId, no_change: false, preview_hash: 'c'.repeat(64) })) as never;
    const ok = await wire(await handleMcpRequest(rpc('tools/call', { name: 'preview_crm_requirement_update', arguments: args }),
      { authenticate: async () => key(), platform: 'whatsapp', requirementPreview }));
    expect(ok.result.structuredContent).toMatchObject({ source_path: `/api/v1/crm/requirements/${dealId}/preview`, status: 200,
      data: { preview_hash: 'c'.repeat(64) }, meta: { toolName: 'preview_crm_requirement_update', argumentsSha256: argumentsSha256(args) } });
    const refused = await wire(await handleMcpRequest(rpc('tools/call', { name: 'preview_crm_requirement_update', arguments: args }),
      { authenticate: async () => key(), platform: 'whatsapp', requirementPreview: vi.fn(async () => {
        throw new HttpError(409, 'CRM_REQUIREMENT_NOT_EDITABLE', 'You can edit deals you own, created or are assigned to.'); }) }));
    expect(refused.result.isError).toBe(true);
    // A record-level refusal must not look like lost session access (401/403) to the agent.
    expect(refused.result.structuredContent).toMatchObject({ status: 409, error: { code: 'CRM_REQUIREMENT_NOT_EDITABLE',
      recovery: { retryable: false, action: 'correct_query' } } });
  });
  it('lists the confirmed edit as a WhatsApp write capability', async () => {
    const read = vi.fn(async () => Response.json({ data: { employee_id: 7, scopes: grants,
      read_only: true, knowledge_discovery: { permitted: false, status: 'not_permitted', index_path: '/wiki', search_path: '/wiki/search' },
      server_clock: { as_of: '2026-12-02T10:00:00.000Z', timezone: 'Asia/Kolkata', local_date: '2026-12-02' },
    }, meta: { requestId: 'capabilities', generatedAt: '2026-12-02T10:00:00.000Z' } }));
    const { result } = await wire(await handleMcpRequest(rpc('tools/call', { name: 'get_context', arguments: {} }),
      { authenticate: async () => key(), platform: 'whatsapp', read }));
    expect(result.structuredContent.data.write_capabilities).toContain('update_crm_requirement');
    expect(result.structuredContent.data.write_capabilities).not.toContain('update_crm_rfq');
  });
});

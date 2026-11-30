import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { handleMcpRequest } from '../src/lib/mcp';
import type { handleApiRequest } from '../src/lib/api';
import { getOpenApiDocument } from '../src/lib/openapi';
import type { KeyRegistration } from '../src/lib/auth';
vi.mock('../src/lib/prompts', () => ({ loadPromptValues: async () => ({}) }));

const origin = 'https://context.example.test';
const names = ['review_pipeline_summary', 'search_warehouse_reviews', 'read_warehouse_review'];
const now = '2026-11-05T12:00:00.000Z';
const base = { source: 'wag_review_pipeline', read_only: true, snapshot_at: now, timezone: 'Asia/Kolkata', guidance: 'Missing history is unknown.',
  query_context: { filters: {}, date_basis: 'current_state', start_at: null, end_before: null } };
const counts = { records: 1, warehouses: 1, native_reviews: 1, ai_evaluations: 0, active_fields: 1, employee_fields: 1, reviewer_fields: 0,
  verified_fields: 0, cancelled_fields: 0, ai_origin_fields: 0, human_origin_fields: 1, unknown_origin_fields: 0,
  waiting_7_days_plus: 0, waiting_30_days_plus: 0, unknown_wait_records: 0 };
const record = { id: '00000000-0000-4000-8000-000000000001', kind: 'field_review', warehouse_id: 42,
  review_id: '00000000-0000-4000-8000-000000000001', run_id: null, warehouse_exists: true, city: 'Pune', state: 'Maharashtra',
  assignee_id: 7, assignee_name: 'Employee', assignee_email: 'employee@example.test', assignee_active: true,
  created_at: now, closed_at: null, stage: 'awaiting_employee', ai_stage: null, processing_status: null, ai_status: null,
  source_mode: 'warehouse', eligible: true, policy_version: null, linked_review_id: null,
  field_count: 1, employee_fields: 1, reviewer_fields: 0, verified_fields: 0, cancelled_fields: 0,
  ai_fields: 0, human_fields: 1, unknown_origin_fields: 0, unknown_wait_fields: 0, waiting_since: now, wait_age_days: 0, reviewed_clean_fields: 0,
  source_path: '/api/v1/reviews/warehouses/42?review_id=00000000-0000-4000-8000-000000000001' };
const page = { nextCursor: null, pagination: { limit: 25, has_more: false, snapshot: false } };
const results = {
  summary: { ...base, report: 'backlog', totals: counts, stages: [{ stage: 'awaiting_employee', records: 1, warehouses: 1 }],
    assignees: [{ assignee_id: 7, name: 'Employee', active: true, metrics: counts }], assignees_truncated: false, processing: { queued: 0, running: 0, failed: 0, skipped: 0 } },
  search: { ...base, items: [record], ...page },
  detail: { ...base, record, section: 'fields', fields: [], history: [], linked_evaluations: [], linked_evaluations_truncated: false, history_has_start_event: false, ...page },
};
async function clientFor(granted: boolean, read: typeof handleApiRequest, platform: 'claude' | 'whatsapp' = 'claude') {
  const key: KeyRegistration = { id: randomUUID(), employeeId: 7, hash: 'a'.repeat(64), employeeEmail: 'analyst@example.test',
    scopes: granted ? ['reviews:read'] : ['analytics:read'], expiresAt: '2099-01-01T00:00:00Z' };
  const client = new Client({ name: 'review-report-contract', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
    fetch: (url, init) => handleMcpRequest(new Request(url, init), { authenticate: async () => key, read, platform }),
  }));
  return client;
}
beforeEach(() => vi.stubEnv('CONTEXT_CONSOLE_ORIGIN', origin));
afterEach(() => vi.unstubAllEnvs());
describe('review pipeline MCP and OpenAPI contract', () => {
  it.each(['claude', 'whatsapp'] as const)('discovers exactly three bounded read tools on %s and validates real MCP responses', async platform => {
    const read = vi.fn(async (_request: Request, path: string[]) => Response.json({
      data: path.length === 3 ? results.detail : path.length === 1 ? results.search : results.summary,
      meta: { requestId: 'synthetic', generatedAt: now },
    }));
    const client = await clientFor(true, read, platform);
    try {
      const { tools } = await client.listTools();
      expect(tools.find(t => t.name === 'review_pipeline_summary')?.description).toContain('Approval alone leaves AI review pending');
      expect(tools.filter(t => t._meta?.['wareongo/context-read-v1'] && (t._meta['wareongo/context-read-v1'] as { sourceFamily: string }).sourceFamily === 'reviews').map(t => t.name).sort()).toEqual([...names].sort());
      for (const name of names) {
        const tool = tools.find(t => t.name === name)!;
        expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
        expect(tool.inputSchema.additionalProperties).toBe(false);
        expect(tool.outputSchema).toBeDefined();
        expect(tool._meta?.['wareongo/context-read-v1']).toEqual({ requiredScopes: ['reviews:read'], sourceFamily: 'reviews' });
      }
      const cases = [
        { name: names[0], arguments: { assignee_id: 7 }, path: ['reviews', 'summary'] },
        { name: names[1], arguments: { stage: 'to_verify', limit: 3 }, path: ['reviews'] },
        { name: names[2], arguments: { warehouse_id: 42, review_id: record.review_id }, path: ['reviews', 'warehouses', '42'] },
      ];
      for (const entry of cases) {
        const result = await client.callTool({ name: entry.name, arguments: entry.arguments });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({ status: 200, data: { read_only: true, guidance: base.guidance },
          meta: { toolName: entry.name, argumentsSha256: expect.stringMatching(/^[a-f0-9]{64}$/) } });
        expect((result.structuredContent as { source_path: string }).source_path).not.toContain('?');
        expect(result.content).toContainEqual({ type: 'text', text: JSON.stringify(result.structuredContent) });
        expect(read.mock.calls.at(-1)?.[1]).toEqual(entry.path);
      }
      expect(new URL(read.mock.calls[0][0].url).searchParams.get('assignee_id')).toBe('7');
      expect(new URL(read.mock.calls[2][0].url).searchParams.has('warehouse_id')).toBe(false);
      read.mockClear();
      for (const args of [{ limit: 26 }, { sql: 'select 1' }, { stage: 'assigned' }, { retry: true }]) {
        expect((await client.callTool({ name: names[1], arguments: args })).isError).toBe(true);
      }
      expect(read).not.toHaveBeenCalled();
      read.mockImplementation(async () => Response.json({ error: { code: 'REVIEW_SOURCE_UNAVAILABLE', message: 'Unavailable.' }, meta: {} }, { status: 503 }));
      expect((await client.callTool({ name: names[0], arguments: {} })).isError).toBe(true);
    } finally { await client.close(); }
  });
  it('does not advertise or execute reports with analytics permission alone', async () => {
    const read = vi.fn();
    const client = await clientFor(false, read);
    try {
      expect((await client.listTools()).tools.some(tool => names.includes(tool.name))).toBe(false);
      await expect(client.callTool({ name: names[0], arguments: {} })).rejects.toThrow('not found');
      expect(read).not.toHaveBeenCalled();
    } finally { await client.close(); }
  });
  it('publishes only GET routes with matching identifiers and bounds', () => {
    const paths = getOpenApiDocument().paths;
    expect(paths['/reviews/summary'].get.operationId).toBe(names[0]);
    expect(paths['/reviews/summary'].get.parameters.map(p => p.name)).not.toContain('limit');
    expect(paths['/reviews'].get.parameters.find(p => p.name === 'limit')).toMatchObject({ schema: { maximum: 25 } });
    expect(paths['/reviews/warehouses/{warehouse_id}'].get.parameters.find(p => p.name === 'warehouse_id')).toMatchObject({ in: 'path', required: true });
    for (const [path, operations] of Object.entries(paths)) if (path.startsWith('/reviews')) expect(Object.keys(operations)).toEqual(['get']);
  });
});

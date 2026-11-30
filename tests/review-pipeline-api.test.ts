import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { handleApiRequest } from '../src/lib/api';
import type { KeyRegistration } from '../src/lib/auth';
import { HttpError } from '../src/lib/errors';

function harness(options: { admin?: boolean; analyst?: boolean; granted?: boolean } = {}) {
  let active = true, permitted = true;
  const key: KeyRegistration = { id: randomUUID(), employeeId: 7, hash: 'a'.repeat(64), employeeEmail: 'reporter@example.test',
    scopes: options.granted === false ? ['knowledge:read'] : ['reviews:read'], expiresAt: '2099-01-01T00:00:00Z' };
  const source = vi.fn(async () => ({ rows: [] }));
  const client = { query: vi.fn(async (sql: string) => {
    if (sql.includes('VerifiedNumber')) return { rows: [{ id: 7, email: key.employeeEmail, is_active: active,
      adminAccess: permitted && (options.admin ?? false), analystAccess: permitted && (options.analyst ?? true),
      dashboardAccess: true, twenty_user_id: null }] };
    if (sql.includes('transaction_timestamp')) return { rows: [{ now: new Date() }] };
    return source();
  }) } as unknown as PoolClient;
  return { source, revoke: () => { permitted = false; }, deactivate: () => { active = false; },
    deps: { authenticate: () => key, transaction: async <T>(work: (c: PoolClient) => Promise<T>) => work(client),
      revalidateKey: vi.fn(async () => {}), audit: vi.fn() } };
}
const read = (path: string, deps: Parameters<typeof handleApiRequest>[2], method = 'GET') =>
  handleApiRequest(new Request(`https://context.example.test/api/v1/${path}`, { method }), path.split('?')[0].split('/'), deps);
describe('review pipeline live REST permissions', () => {
  it('keeps unchanged report data stable while the envelope retrieval time advances', async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
      const first = await (await read('reviews', h.deps)).json();
      vi.setSystemTime(new Date('2026-12-01T00:00:10Z'));
      const next = await (await read('reviews', h.deps)).json();
      expect(first.data).toBeDefined();
      expect(next.data).toEqual(first.data);
      expect(next.meta.generatedAt).not.toBe(first.meta.generatedAt);
    } finally { vi.useRealTimers(); }
  });
  it.each([{ analyst: true, admin: false }, { analyst: false, admin: true }])('allows current admin or Analyst with an explicit scope: %j', async access => {
    const h = harness(access);
    const response = await read('reviews', h.deps);
    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({ read_only: true, items: [] });
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(h.deps.revalidateKey).toHaveBeenCalledOnce();
    expect(h.source).toHaveBeenCalledOnce();
  });
  it.each([{ admin: true, granted: false }, { admin: false, analyst: false }])('denies missing credential or live eligibility: %j', async access => {
    const h = harness(access);
    expect((await read('reviews', h.deps)).status).toBe(403);
    expect(h.source).not.toHaveBeenCalled();
  });
  it.each(['revoke', 'deactivate'] as const)('rechecks %s on every request, even with the same credential', async action => {
    const h = harness();
    expect((await read('reviews', h.deps)).status).toBe(200);
    h[action](); h.source.mockClear();
    expect((await read('reviews', h.deps)).status).toBe(403);
    expect(h.source).not.toHaveBeenCalled();
  });
  it('denies a revoked OAuth grant before any source access', async () => {
    const h = harness();
    h.deps.revalidateKey.mockRejectedValueOnce(new HttpError(401, 'UNAUTHORIZED', 'Revoked.'));
    expect((await read('reviews', h.deps)).status).toBe(401);
    expect(h.source).not.toHaveBeenCalled();
  });
  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('rejects %s without accessing records', async method => {
    const h = harness();
    expect((await read('reviews/warehouses/42', h.deps, method)).status).toBe(405);
    expect(h.source).not.toHaveBeenCalled();
  });
  it.each(['reviews?sql=select+1', 'reviews?limit=26', 'reviews/summary?report=activity', 'reviews/warehouses/42?warehouse_id=43'])('validates %s before source access', async path => {
    const h = harness();
    expect((await read(path, h.deps)).status).toBe(422);
    expect(h.source).not.toHaveBeenCalled();
  });
  it.each([['42P01', 'REVIEW_REPORTING_SETUP_REQUIRED'], ['42501', 'REVIEW_REPORTING_SETUP_REQUIRED'], ['57014', 'REVIEW_SOURCE_UNAVAILABLE']])('reports %s as unavailable without raw SQL or zero counts', async (code, expected) => {
    const h = harness();
    h.source.mockRejectedValueOnce(Object.assign(new Error('private SQL details'), { code }));
    const response = await read('reviews?city=PrivateCity', h.deps);
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({ error: { code: expected } });
    expect(JSON.stringify(body)).not.toContain('private SQL');
    expect(body.data).toBeUndefined();
    expect(JSON.stringify(h.deps.audit.mock.calls)).not.toContain('PrivateCity');
  });
  it('advertises access without touching review tables', async () => {
    const h = harness();
    const response = await read('context', h.deps);
    expect((await response.json()).data.review_pipeline_discovery).toEqual({ permitted: true, status: 'not_checked', summary_path: '/api/v1/reviews/summary' });
    expect(h.source).not.toHaveBeenCalled();
  });
});

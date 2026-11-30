import { describe, expect, it } from 'vitest';
import { reviewDates, validateReviewRequest } from '../src/lib/review-pipeline-query';

const now = new Date('2026-11-05T12:00:00Z');
const parse = (path: string, query = '') => validateReviewRequest(path.split('/'), new URLSearchParams(query), now);
describe('review report query contract', () => {
  it('defaults to current backlog and trims bounded filters', () => {
    expect(parse('reviews/summary').input).toEqual({ report: 'backlog' });
    expect(parse('reviews', 'city=+Pune+&limit=25&assignee_id=7').input).toEqual({ city: 'Pune', limit: 25, assignee_id: 7 });
    expect(parse('reviews/warehouses/42', 'section=history&run_id=batch_1').input).toEqual({ warehouse_id: 42, section: 'history', run_id: 'batch_1' });
  });
  it('resolves inclusive IST event dates to an exclusive UTC end', () => {
    const request = parse('reviews/summary', 'report=activity&date_from=2026-10-02&date_to=2026-10-02&actor_email=Alice%40example.test');
    if (request.operation !== 'summary') throw new Error('Expected summary');
    expect(request.input).toMatchObject({ actor_email: 'alice@example.test' });
    expect(reviewDates(request.input, now)).toMatchObject({ start_at: '2026-10-01T18:30:00.000Z', end_before: '2026-10-02T18:30:00.000Z' });
  });
  it.each([
    ['reviews', 'sql=select+1'], ['reviews', 'limit=26'], ['reviews', 'limit=0'], ['reviews', 'limit=1.5'],
    ['reviews', 'limit=1&limit=2'], ['reviews', 'stage=pending'], ['reviews', 'warehouse_id=0'],
    ['reviews', 'city='], ['reviews', 'min_wait_days=-1'], ['reviews', 'assignee_id=1e2'],
    ['reviews', 'min_wait_days=1&stage=closed'], ['reviews', 'min_wait_days=1&stage=all'],
    ['reviews', 'date_from=2026-10-02'], ['reviews', 'sort=created_desc'],
    ['reviews/summary', 'report=activity'], ['reviews/summary', 'report=activity&date_from=2026-10-02'],
    ['reviews/summary', 'date_from=2026-10-02&date_to=2026-10-02'],
    ['reviews/summary', 'report=activity&date_from=2026-02-30&date_to=2026-03-01'],
    ['reviews/summary', 'report=activity&date_from=2026-10-03&date_to=2026-10-02'],
    ['reviews/summary', 'report=activity&date_from=2026-11-05&date_to=2026-11-06'],
    ['reviews/summary', 'report=activity&date_from=2024-01-01&date_to=2026-10-02'],
    ['reviews/summary', 'report=activity&date_from=2026-10-02&date_to=2026-10-02&assignee_id=7'],
    ['reviews/summary', 'report=ai_outcomes&stage=active'], ['reviews/summary', 'run_id=batch_1'],
    ['reviews/summary', 'limit=1'], ['reviews/summary', 'actor_email=alice%40example.test'],
    ['reviews/warehouses/42', 'warehouse_id=43'], ['reviews/warehouses/0', ''], ['reviews/warehouses/2147483648', ''],
    ['reviews/warehouses/42', 'review_id=00000000-0000-4000-8000-000000000001&run_id=batch_1'],
    ['reviews/warehouses/42', 'run_id=bad/path'], ['reviews/warehouses/42', 'section=values'],
  ])('rejects ambiguous or unsupported %s?%s', (path, query) => expect(() => parse(path, query)).toThrow());
  it('rejects action paths instead of treating them as a read', () => {
    expect(() => parse('reviews/retry')).toThrow('Endpoint not found');
  });
});

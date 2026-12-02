import { createHash, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { HttpError } from './errors';
import { checkFailedCredential, noteFailedCredential } from './rate-limit';
import { hasAnalystAccess, readRosterEmployees } from './employee-access';

export const READ_SCOPES = ['knowledge:read', 'warehouses:read', 'crm:read', 'analytics:read', 'cms:read', 'calls.performance:read', 'reviews:read'] as const;
/** Supported permissions are not defaults: writes always need an explicit credential grant. */
export const SCOPES = [...READ_SCOPES, 'gis:write', 'mail:drafts', 'crm.rfq:write', 'crm.notes:write', 'cms:write'] as const;
/** Grants only Ramesh's signed key registration can carry. Never advertised to OAuth clients or
 * console keys: their stored grants are constrained to SCOPES. */
export const RAMESH_ONLY_SCOPES = ['crm.requirements:write'] as const;
export type Scope = typeof SCOPES[number] | typeof RAMESH_ONLY_SCOPES[number];
export type Principal = { employeeId: number; email: string; scopes: Scope[]; keyId: string; twentyUserId?: string | null; isAnalyst: boolean;
  /** Current roster adminAccess. Only CRM requirement edits use it to reach every deal. */
  isAdmin?: boolean };
const registration = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  employeeEmail: z.string().email().transform(v => v.toLowerCase()),
  employeeId: z.number().int().positive().safe().optional(),
  scopes: z.array(z.enum(SCOPES)).min(1).max(SCOPES.length).refine(scopes => new Set(scopes).size === scopes.length),
  expiresAt: z.string().datetime(),
}).strict();
export type KeyRegistration = Omit<z.infer<typeof registration>, 'scopes'> & { scopes: Scope[]; source?: 'database'; employeeId?: number };

type RosterAccess = { email?: string; dashboardAccess: unknown; adminAccess: unknown; analystAccess?: unknown; twenty_user_id: unknown };
export function rosterTwentyUserId(employee: RosterAccess): string | null {
  return typeof employee.twenty_user_id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(employee.twenty_user_id)
    ? employee.twenty_user_id : null;
}
/** Shared by browser sessions and agent credentials. Current roster and
 * application permissions are authoritative; credentials can only narrow them. */
export function rosterReadScopes(employee: RosterAccess): Scope[] {
  const scopes: Scope[] = ['knowledge:read'];
  if (employee.dashboardAccess === true || employee.adminAccess === true) scopes.push('warehouses:read');
  if (hasAnalystAccess(employee) || rosterTwentyUserId(employee)) scopes.push('crm:read');
  if (hasAnalystAccess(employee)) scopes.push('analytics:read');
  if (hasAnalystAccess(employee)) scopes.push('cms:read');
  if (hasAnalystAccess(employee)) scopes.push('calls.performance:read');
  if (hasAnalystAccess(employee)) scopes.push('reviews:read');
  return scopes;
}

/** Current application eligibility; intersect with the credential's explicit scopes before use. */
export function rosterScopes(employee: RosterAccess): Scope[] {
  const scopes = rosterReadScopes(employee);
  if (employee.dashboardAccess === true || employee.adminAccess === true) scopes.push('gis:write');
  // Callers establish current active employee identity before intersecting explicit grants.
  scopes.push('mail:drafts');
  if (rosterTwentyUserId(employee)) scopes.push('crm.rfq:write', 'crm.notes:write', 'crm.requirements:write');
  if (hasAnalystAccess(employee)) scopes.push('cms:write');
  return scopes;
}

export function bearerKeyToken(request: Request) {
  const token = /^Bearer (wog_ctx_[A-Za-z0-9_-]{43})$/.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!token) throw new HttpError(401, 'UNAUTHORIZED', 'A valid employee API key is required.');
  return token;
}

export function parseKeyRegistry(raw = process.env.CONTEXT_API_KEYS_JSON ?? '[]'): KeyRegistration[] {
  try {
    const keys = z.array(registration).max(1000).parse(JSON.parse(raw));
    if (new Set(keys.map(k => k.id)).size !== keys.length || new Set(keys.map(k => k.hash)).size !== keys.length) throw new Error('duplicates');
    return keys;
  } catch { throw new HttpError(503, 'AUTH_CONFIGURATION', 'API authentication is not configured correctly.'); }
}

export function authenticateKey(request: Request, keys = parseKeyRegistry(), now = Date.now()): KeyRegistration {
  const token = bearerKeyToken(request);
  const digest = createHash('sha256').update(token).digest();
  let match: KeyRegistration | undefined;
  for (const key of keys) {
    if (timingSafeEqual(digest, Buffer.from(key.hash, 'hex'))) match = key;
  }
  if (!match || Date.parse(match.expiresAt) <= now) {
    throw new HttpError(401, 'UNAUTHORIZED', 'A valid employee API key is required.');
  }
  return match;
}

export async function findDatabaseKey(client: PoolClient, hash: string, now = Date.now()): Promise<KeyRegistration | null> {
  if (process.env.CONTEXT_CONSOLE_WRITES_ENABLED !== 'true') return null;
  const { rows } = await client.query<{ id: string; token_hash: string; employee_id: number; employee_email: string; scopes: unknown; expires_at: Date | string }>(
    `SELECT id, token_hash, employee_id, employee_email, scopes, expires_at
      FROM context_auth_private.employee_api_keys WHERE token_hash = $1 AND expires_at > CURRENT_TIMESTAMP LIMIT 2`, [hash]);
  if (!rows.length) return null;
  const row = rows[0];
  try {
    const key = registration.parse({ id: row.id, hash: row.token_hash, employeeEmail: row.employee_email,
      scopes: row.scopes, expiresAt: row.expires_at instanceof Date ? row.expires_at.toISOString() : row.expires_at });
    if (rows.length !== 1 || !Number.isSafeInteger(row.employee_id) || row.employee_id <= 0 || key.hash !== hash || Date.parse(key.expiresAt) <= now) throw new Error();
    return { ...key, source: 'database', employeeId: row.employee_id };
  } catch { throw new HttpError(401, 'UNAUTHORIZED', 'A valid employee API key is required.'); }
}

export async function authenticateRequestKey(request: Request, lookup: (hash: string) => Promise<KeyRegistration | null>): Promise<KeyRegistration> {
  const token = bearerKeyToken(request);
  const keys = parseKeyRegistry();
  try { return authenticateKey(request, keys); }
  catch (error) {
    if (!(error instanceof HttpError) || error.status !== 401 || process.env.CONTEXT_CONSOLE_WRITES_ENABLED !== 'true') throw error;
  }
  // Throttle repeated proven failures independently of valid employee keys.
  // There is no shared/IP pre-auth quota that anonymous traffic can exhaust for
  // everyone. Rotating random tokens still need bounded DB lookups and edge WAF.
  checkFailedCredential('rest-key', token);
  let match: KeyRegistration | null;
  try { match = await lookup(createHash('sha256').update(token).digest('hex')); }
  catch (error) {
    if (error instanceof HttpError && error.status === 401) noteFailedCredential('rest-key', token);
    throw error;
  }
  if (!match) { noteFailedCredential('rest-key', token); throw new HttpError(401, 'UNAUTHORIZED', 'A valid employee API key is required.'); }
  return match;
}

export async function resolvePrincipal(client: PoolClient, key: KeyRegistration): Promise<Principal> {
  // Recheck for every source transaction, including after an upstream read.
  // Environment credentials have no database expiry predicate to enforce this.
  const expiresAt = Date.parse(key.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new HttpError(401, 'UNAUTHORIZED', 'A valid employee API key is required.');
  let credentialScopes = key.scopes;
  if (key.source === 'database') {
    if (process.env.CONTEXT_CONSOLE_WRITES_ENABLED !== 'true' || !key.employeeId) throw new HttpError(401, 'UNAUTHORIZED', 'A valid employee API key is required.');
    // Recheck inside each source transaction: rotation invalidates the key,
    // while an in-place scope removal narrows this already authenticated request.
    const current = await client.query<{ id: string; scopes: unknown }>(`SELECT id, scopes FROM context_auth_private.employee_api_keys
      WHERE id = $1 AND token_hash = $2 AND employee_id = $3 AND employee_email = $4
        AND expires_at > CURRENT_TIMESTAMP LIMIT 1`, [key.id, key.hash, key.employeeId, key.employeeEmail]);
    if (current.rows.length !== 1) throw new HttpError(401, 'UNAUTHORIZED', 'A valid employee API key is required.');
    const storedScopes = registration.shape.scopes.safeParse(current.rows[0].scopes);
    if (!storedScopes.success) throw new HttpError(401, 'UNAUTHORIZED', 'A valid employee API key is required.');
    credentialScopes = key.scopes.filter(scope => (storedScopes.data as readonly Scope[]).includes(scope));
  }
  // Old environment registrations are pinned once by the security migration.
  // Never bind at request time: a reused email must not inherit an old token.
  let employeeId = key.employeeId;
  if (employeeId === undefined) {
    const binding = await client.query<{ employee_id: number }>(`SELECT employee_id
      FROM context_security_private.legacy_key_bindings
      WHERE key_id = $1 AND token_hash = $2 AND employee_email = $3 LIMIT 2`, [key.id, key.hash, key.employeeEmail]);
    if (binding.rows.length !== 1 || !Number.isSafeInteger(binding.rows[0].employee_id) || binding.rows[0].employee_id <= 0) {
      throw new HttpError(401, 'UNAUTHORIZED', 'A valid employee API key is required.');
    }
    employeeId = binding.rows[0].employee_id;
  }
  const { rows } = await readRosterEmployees(client, key.employeeEmail);
  const employee = rows[0];
  if (rows.length !== 1 || !employee || employee.is_active !== true || !Number.isSafeInteger(employee.id) || employee.id <= 0
    || typeof employee.email !== 'string' || employee.email.toLowerCase() !== key.employeeEmail
    || employee.id !== employeeId) throw new HttpError(403, 'EMPLOYEE_INACTIVE', 'Employee access is unavailable.');
  const currentScopes = rosterScopes(employee);
  const scopes = credentialScopes.filter(scope => currentScopes.includes(scope));
  return { employeeId: employee.id, email: employee.email.toLowerCase(), scopes, keyId: key.id,
    twentyUserId: rosterTwentyUserId(employee), isAnalyst: hasAnalystAccess(employee), isAdmin: employee.adminAccess === true };
}

export function requireScope(principal: Principal, scope: Scope) {
  if (!principal.scopes.includes(scope)) throw new HttpError(403, 'FORBIDDEN', 'This API key does not have access to this resource.');
}

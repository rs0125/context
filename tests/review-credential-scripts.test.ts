import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function issue(kind: 'api' | 'ramesh', scope?: string) {
  const directory = mkdtempSync(join(tmpdir(), 'review-credential-test-'));
  directories.push(directory);
  const script = resolve('scripts', kind === 'api' ? 'create-key.mjs' : 'create-ramesh-key.mjs');
  const args = kind === 'api'
    ? ['--employee-id', '7', '--email', 'fixture@wareongo.com', '--label', 'review-fixture']
    : ['--directory', join(directory, 'service'), '--kid', 'review-fixture'];
  if (scope) args.push('--scopes', scope);
  const result = spawnSync(process.execPath, [script, ...args], { cwd: directory, encoding: 'utf8', timeout: 10000 });
  const credentials = () => kind === 'api'
    ? [JSON.parse(readFileSync(join(directory, '.local/keys/review-fixture.json'), 'utf8')),
      ...JSON.parse(parseEnv(readFileSync(join(directory, '.env.local'), 'utf8')).CONTEXT_API_KEYS_JSON!)]
    : [JSON.parse(readFileSync(join(directory, 'service/worker-signing.json'), 'utf8')),
      ...JSON.parse(readFileSync(join(directory, 'service/context-public-keys.json'), 'utf8'))];
  return { result, credentials };
}

describe.each(['api', 'ramesh'] as const)('%s credential provisioning', kind => {
  it('accepts an explicit review read grant on the credential and its registration', () => {
    const issued = issue(kind, 'knowledge:read,reviews:read');
    expect(issued.result.status).toBe(0);
    for (const credential of issued.credentials()) expect(credential.scopes).toEqual(['knowledge:read', 'reviews:read']);
  });
  it('keeps review grants opt-in for offline key issuance', () => {
    const issued = issue(kind);
    expect(issued.result.status).toBe(0);
    for (const credential of issued.credentials()) expect(credential.scopes).not.toContain('reviews:read');
  });
  it('rejects unsupported review writes', () => {
    expect(issue(kind, 'reviews:write').result.status).toBe(1);
  });
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// TAB-P0-15: guards the blocking production dependency audit and the CI
// backup/restore rehearsal against silent removal or downgrade to advisory.
// The checks are pure functions over the workflow text so the negative
// controls below prove they can fail.
const WORKFLOW = join(__dirname, '..', '..', '.github', 'workflows', 'ci.yml');

function step(source: string, name: string): string | undefined {
  const marker = `- name: ${name}`;
  const start = source.indexOf(marker);
  if (start === -1) return undefined;
  const rest = source.slice(start + marker.length);
  const next = rest.search(/\n\s*(?:#[^\n]*\n\s*)*- name:/);
  return next === -1 ? rest : rest.slice(0, next);
}

function productionAuditProblems(source: string): string[] {
  const body = step(source, 'Production dependency audit');
  if (body === undefined) return ['production audit step missing'];
  const problems: string[] = [];
  if (!/run:\s*npm audit --omit=dev --audit-level=high\s*$/.test(body))
    problems.push('not a high-level production audit');
  if (/continue-on-error:\s*true/.test(body)) problems.push('non-blocking');
  if (/\|\|\s*true/.test(body)) problems.push('failure swallowed');
  return problems;
}

function rehearsalProblems(source: string): string[] {
  const body = step(source, 'Rehearse PostgreSQL backup and restore');
  if (body === undefined) return ['rehearsal step missing'];
  const problems: string[] = [];
  if (!/run:\s*npm run db:rehearse-recovery/.test(body))
    problems.push('does not run the rehearsal');
  if (!body.includes("TABIBI_ALLOW_DB_RECOVERY_REHEARSAL: '1'"))
    problems.push('opt-in missing');
  if (/continue-on-error:\s*true/.test(body)) problems.push('non-blocking');
  return problems;
}

describe('CI release gates (TAB-P0-15)', () => {
  const source = readFileSync(WORKFLOW, 'utf8');

  it('keeps the production dependency audit blocking at high severity', () => {
    expect(productionAuditProblems(source)).toEqual([]);
  });

  it('keeps only the development audit advisory', () => {
    const dev = step(source, 'Development dependency audit (advisory)');
    expect(dev).toBeDefined();
    expect(dev).toMatch(/continue-on-error:\s*true/);
  });

  it('keeps the PostgreSQL backup and restore rehearsal blocking', () => {
    expect(rehearsalProblems(source)).toEqual([]);
  });

  it('negative control: a downgraded or removed gate is detected', () => {
    const advisory = source.replace(
      'run: npm audit --omit=dev --audit-level=high',
      'continue-on-error: true\n        run: npm audit --omit=dev --audit-level=high',
    );
    expect(productionAuditProblems(advisory)).toContain('non-blocking');
    const weakened = source.replace(
      'npm audit --omit=dev --audit-level=high',
      'npm audit --omit=dev --audit-level=critical',
    );
    expect(productionAuditProblems(weakened)).toContain(
      'not a high-level production audit',
    );
    expect(
      productionAuditProblems(
        source.replace('Production dependency audit', 'Renamed'),
      ),
    ).toContain('production audit step missing');
    expect(
      rehearsalProblems(
        source.replace('npm run db:rehearse-recovery', 'echo skipped'),
      ),
    ).toContain('does not run the rehearsal');
  });
});

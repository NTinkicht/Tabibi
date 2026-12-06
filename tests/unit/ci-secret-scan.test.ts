import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// TAB-P0-15: CI must keep scanning both the working tree and the full git
// history for secrets, failing the job on any finding and never printing a
// secret value. This guards the step added in #999 against silent removal.
const ROOT = join(__dirname, '..', '..');
const WORKFLOW = '.github/workflows/ci.yml';
const CONFIG = '.github/gitleaks.toml';

function quality(): string {
  const source = readFileSync(join(ROOT, WORKFLOW), 'utf8');
  const start = source.indexOf('\n  quality:\n');
  expect(start, 'quality job present').toBeGreaterThan(-1);
  const rest = source.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

describe('CI secret scan (TAB-P0-15)', () => {
  it('runs gitleaks over the working tree and the full git history, failing on findings with redacted output', () => {
    const job = quality();
    expect(job).toMatch(
      /go install github\.com\/zricethezav\/gitleaks\/v8@v\d+\.\d+\.\d+/,
    );
    for (const mode of ['dir .', 'git .']) {
      const line = job
        .split('\n')
        .find((l) => l.includes(`gitleaks" ${mode} `));
      expect(line, `gitleaks ${mode} step`).toBeDefined();
      expect(line).toContain(`--config ${CONFIG}`);
      expect(line).toContain('--redact');
      expect(line).toContain('--exit-code 1');
    }
    const stepStart = job.indexOf('- name: Secret scan');
    expect(stepStart, 'secret scan step').toBeGreaterThan(-1);
    const afterStep = job.slice(stepStart + 1);
    const nextStep = afterStep.indexOf('- name:');
    const step = nextStep === -1 ? afterStep : afterStep.slice(0, nextStep);
    expect(step).not.toMatch(/continue-on-error:\s*true/);
    expect(step).not.toMatch(/\|\|\s*true/);
  });

  it('checks out the full history so the git-mode scan sees every commit', () => {
    expect(quality()).toMatch(/fetch-depth:\s*0/);
  });

  it('keeps the scanner configuration committed', () => {
    expect(existsSync(join(ROOT, CONFIG))).toBe(true);
  });
});

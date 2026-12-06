import { describe, expect, it } from 'vitest';
import { accountStrings } from '@/app/account/strings';
import { staffPasswordStrings } from '@/app/operations/password/strings';
import { findCopy } from '@/app/find/find-copy';
import { inviteStrings } from '@/app/staff/invite/strings';
import { staffResetStrings } from '@/app/staff/reset/strings';
import { signInStrings } from '@/app/staff/sign-in/strings';
import { doctorCopy } from '@/modules/localization/doctor';
import { guestHelpCopy } from '@/modules/localization/guest-help';
import { receptionistCopy } from '@/modules/localization/receptionist';
import { clinicSetupCopy } from '@/modules/localization/clinic-setup';

// TAB-P0-14 (#1101): the French and Arabic trees of a copy catalogue must
// expose the same keys, value kinds and function arity, with no empty value.
const ARABIC_SCRIPT = /[؀-ۿ]/;

type Problem = string;

function kind(value: unknown): string {
  return value === null
    ? 'null'
    : Array.isArray(value)
      ? 'array'
      : typeof value;
}

function compareCopyTrees(fr: unknown, ar: unknown, path = ''): Problem[] {
  const problems: Problem[] = [];
  const frKind = kind(fr);
  if (frKind !== kind(ar)) {
    return [`${path || '<root>'}: kind ${frKind} (fr) vs ${kind(ar)} (ar)`];
  }
  if (frKind === 'string') {
    if ((fr as string).trim() === '') problems.push(`${path}: empty fr`);
    if ((ar as string).trim() === '') problems.push(`${path}: empty ar`);
  } else if (frKind === 'function') {
    const a = fr as (...args: never[]) => unknown;
    const b = ar as (...args: never[]) => unknown;
    if (a.length !== b.length) problems.push(`${path}: arity differs`);
  } else if (frKind === 'object') {
    const frObj = fr as Record<string, unknown>;
    const arObj = ar as Record<string, unknown>;
    for (const key of Object.keys(frObj))
      if (!(key in arObj)) problems.push(`${path}.${key}: missing in ar`);
    for (const key of Object.keys(arObj))
      if (!(key in frObj)) problems.push(`${path}.${key}: missing in fr`);
    for (const key of Object.keys(frObj))
      if (key in arObj)
        problems.push(
          ...compareCopyTrees(frObj[key], arObj[key], `${path}.${key}`),
        );
  }
  return problems;
}

function frenchLeaksArabic(fr: unknown, path = ''): Problem[] {
  if (typeof fr === 'string')
    return ARABIC_SCRIPT.test(fr) ? [`${path}: Arabic script in fr`] : [];
  if (typeof fr === 'object' && fr !== null)
    return Object.entries(fr).flatMap(([k, v]) =>
      frenchLeaksArabic(v, `${path}.${k}`),
    );
  return [];
}

describe('compareCopyTrees positive control', () => {
  it('reports a key missing from one locale', () => {
    expect(compareCopyTrees({ a: 'x', b: 'y' }, { a: 'x' })).toEqual([
      '.b: missing in ar',
    ]);
    expect(compareCopyTrees({ a: 'x' }, { a: 'x', c: 'z' })).toEqual([
      '.c: missing in fr',
    ]);
  });

  it('reports empty values, kind mismatches and arity differences', () => {
    expect(compareCopyTrees({ a: 'x' }, { a: ' ' })).toEqual(['.a: empty ar']);
    expect(compareCopyTrees({ a: 'x' }, { a: () => 'x' })).toEqual([
      '.a: kind string (fr) vs function (ar)',
    ]);
    expect(
      compareCopyTrees({ a: (n: number) => `${n}` }, { a: () => 'x' }),
    ).toEqual(['.a: arity differs']);
  });

  it('reports Arabic script inside the French tree', () => {
    expect(frenchLeaksArabic({ a: { b: 'عربي' } })).toEqual([
      '.a.b: Arabic script in fr',
    ]);
  });
});

describe.each([
  ['findCopy', findCopy],
  ['clinicSetupCopy', clinicSetupCopy],
  ['accountStrings', accountStrings],
  ['signInStrings', signInStrings],
  ['inviteStrings', inviteStrings],
  ['staffResetStrings', staffResetStrings],
  ['staffPasswordStrings', staffPasswordStrings],
  ['doctorCopy', doctorCopy],
  ['guestHelpCopy', guestHelpCopy],
  ['receptionistCopy', receptionistCopy],
] as const)('%s locale parity', (_name, copy) => {
  it('has identical keys, kinds and arity in fr and ar with no empty value', () => {
    expect(compareCopyTrees(copy.fr, copy.ar)).toEqual([]);
  });

  it('keeps Arabic script out of the French tree', () => {
    // Language endonyms (for example the Arabic name of Arabic) are the only
    // legitimate exceptions and live under keys named in this allow-list.
    const allowed = new Set(['.languageAr', '.otherLanguage']);
    expect(
      frenchLeaksArabic(copy.fr).filter(
        (p) => !allowed.has(p.split(':')[0] as string),
      ),
    ).toEqual([]);
  });
});

describe('findCopy count formatter', () => {
  it('returns a non-empty string carrying the number in both locales', () => {
    for (const n of [0, 1, 7]) {
      for (const locale of ['fr', 'ar'] as const) {
        const text = findCopy[locale].count(n);
        expect(text).toContain(String(n));
      }
    }
  });
});

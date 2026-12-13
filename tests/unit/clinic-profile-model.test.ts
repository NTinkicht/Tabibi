import { describe, expect, it } from 'vitest';
import {
  buildProfilePatch,
  formFromProfile,
  timezoneOptions,
  type ClinicProfile,
} from '@/app/operations/[clinicId]/settings/clinic-profile-model';
import { updateClinicSchema } from '@/platform/http/clinic-input';

// TAB-UI-15 (#829): the profile form only ever sends bodies the server schema
// accepts, and only the groups that changed.
const initial: ClinicProfile = {
  name: 'Clinique Ibn Sina',
  timezone: 'Africa/Algiers',
  defaultLocale: 'ar',
  enabledLocales: ['ar', 'fr'],
  wilayaCode: '16',
  commune: 'Bab El Oued',
  addressLine: '12 rue Didouche',
  queueDeferEnabled: false,
  virtualQueueJoinEnabled: false,
  virtualQueueJoinCapacity: null,
};

function patch(changes: Partial<ReturnType<typeof formFromProfile>>) {
  return buildProfilePatch(initial, {
    ...formFromProfile(initial),
    ...changes,
  });
}

describe('buildProfilePatch', () => {
  it('refuses an unchanged form', () => {
    expect(patch({})).toEqual({ ok: false, error: 'unchanged' });
  });

  it('sends only the changed name, trimmed', () => {
    expect(patch({ name: '  Clinique Nour ' })).toEqual({
      ok: true,
      body: { name: 'Clinique Nour' },
    });
  });

  it('refuses a blank name and an empty language set', () => {
    expect(patch({ name: '   ' })).toEqual({
      ok: false,
      error: 'name_required',
    });
    expect(patch({ enabledLocales: [] })).toEqual({
      ok: false,
      error: 'locale_required',
    });
  });

  it('refuses a default language that is not offered', () => {
    expect(patch({ enabledLocales: ['fr'], defaultLocale: 'ar' })).toEqual({
      ok: false,
      error: 'default_locale_not_offered',
    });
  });

  it('sends the location whole when any part changes', () => {
    const r = patch({ commune: ' Kouba ' });
    expect(r).toEqual({
      ok: true,
      body: {
        wilayaCode: '16',
        commune: 'Kouba',
        addressLine: '12 rue Didouche',
      },
    });
  });

  it('clears the whole location with the wilaya, never a partial one', () => {
    const r = patch({ wilayaCode: '' });
    expect(r).toEqual({
      ok: true,
      body: { wilayaCode: null, commune: null, addressLine: null },
    });
  });

  it('sends the locale pair together', () => {
    const r = patch({ enabledLocales: ['fr'], defaultLocale: 'fr' });
    expect(r).toEqual({
      ok: true,
      body: { defaultLocale: 'fr', enabledLocales: ['fr'] },
    });
  });

  it('only produces bodies the server schema accepts', () => {
    const forms = [
      { name: 'Autre' },
      { wilayaCode: '' },
      { wilayaCode: '31', commune: '', addressLine: '' },
      { enabledLocales: ['fr' as const], defaultLocale: 'fr' as const },
      { timezone: 'Africa/Tunis' },
      { queueDeferEnabled: true },
    ];
    for (const f of forms) {
      const r = patch(f);
      expect(r.ok).toBe(true);
      if (r.ok) expect(updateClinicSchema.safeParse(r.body).success).toBe(true);
    }
  });
});

describe('buildProfilePatch defer policy (TAB-P1-09)', () => {
  it('sends the flag alone when only it changed', () => {
    expect(patch({ queueDeferEnabled: true })).toEqual({
      ok: true,
      body: { queueDeferEnabled: true },
    });
  });

  it('sends false to switch the policy off again', () => {
    const on = { ...initial, queueDeferEnabled: true };
    expect(
      buildProfilePatch(on, {
        ...formFromProfile(on),
        queueDeferEnabled: false,
      }),
    ).toEqual({ ok: true, body: { queueDeferEnabled: false } });
  });

  it('omits the flag when unchanged and travels with other changes', () => {
    expect(patch({ name: 'Autre' })).toEqual({
      ok: true,
      body: { name: 'Autre' },
    });
    expect(patch({ name: 'Autre', queueDeferEnabled: true })).toEqual({
      ok: true,
      body: { name: 'Autre', queueDeferEnabled: true },
    });
    expect(patch({})).toEqual({ ok: false, error: 'unchanged' });
  });
});

describe('timezoneOptions', () => {
  it('offers alternatives for the default zone and keeps the stored value', () => {
    const opts = timezoneOptions('Africa/Algiers');
    expect(opts.length).toBeGreaterThan(1);
    expect(opts).toContain('Africa/Tunis');
  });

  it('keeps an unlisted stored zone selectable, once', () => {
    const opts = timezoneOptions('Asia/Dubai');
    expect(opts[0]).toBe('Asia/Dubai');
    expect(opts.filter((z) => z === 'Asia/Dubai')).toHaveLength(1);
    expect(opts).toContain('Africa/Algiers');
  });
});

describe('updateClinicSchema queueDeferEnabled (TAB-P1-09)', () => {
  it('accepts a boolean as the only setting', () => {
    expect(
      updateClinicSchema.safeParse({ queueDeferEnabled: true }).success,
    ).toBe(true);
    expect(
      updateClinicSchema.safeParse({ queueDeferEnabled: false }).success,
    ).toBe(true);
  });
  it('rejects non-boolean values and unknown keys', () => {
    expect(
      updateClinicSchema.safeParse({ queueDeferEnabled: 'yes' }).success,
    ).toBe(false);
    expect(
      updateClinicSchema.safeParse({ queueDeferEnabled: true, extra: 1 })
        .success,
    ).toBe(false);
  });
});

describe('buildProfilePatch virtual queue join policy (TAB-P1-02)', () => {
  it('is off with no limit by default and sends nothing when untouched', () => {
    expect(formFromProfile(initial).virtualQueueJoinEnabled).toBe(false);
    expect(formFromProfile(initial).virtualQueueJoinCapacity).toBe('');
    expect(patch({})).toEqual({ ok: false, error: 'unchanged' });
  });

  it('sends the switch alone when only it changed', () => {
    expect(patch({ virtualQueueJoinEnabled: true })).toEqual({
      ok: true,
      body: { virtualQueueJoinEnabled: true },
    });
  });

  it('sends a whole-number capacity and null when emptied', () => {
    expect(patch({ virtualQueueJoinCapacity: ' 25 ' })).toEqual({
      ok: true,
      body: { virtualQueueJoinCapacity: 25 },
    });
    const limited = { ...initial, virtualQueueJoinCapacity: 25 };
    const form = formFromProfile(limited);
    expect(form.virtualQueueJoinCapacity).toBe('25');
    expect(buildProfilePatch(limited, form)).toEqual({
      ok: false,
      error: 'unchanged',
    });
    expect(
      buildProfilePatch(limited, { ...form, virtualQueueJoinCapacity: '' }),
    ).toEqual({ ok: true, body: { virtualQueueJoinCapacity: null } });
  });

  it('refuses capacities the server would refuse, with 1 and 1000 as positive controls', () => {
    for (const bad of ['0', '-3', '1.5', '1001', 'abc', '1e2', '٣']) {
      expect(patch({ virtualQueueJoinCapacity: bad })).toEqual({
        ok: false,
        error: 'capacity_invalid',
      });
    }
    for (const good of ['1', '1000']) {
      const result = patch({ virtualQueueJoinCapacity: good });
      expect(result.ok).toBe(true);
      if (result.ok)
        expect(updateClinicSchema.safeParse(result.body).success).toBe(true);
    }
  });

  it('only builds bodies the server schema accepts', () => {
    const result = patch({
      virtualQueueJoinEnabled: true,
      virtualQueueJoinCapacity: '40',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(updateClinicSchema.safeParse(result.body).success).toBe(true);
    }
  });
});

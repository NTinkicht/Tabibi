import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { PublicDiscoveryService } from '@/modules/clinic';

// TAB-P0-03 (#1137): the discovery read may touch only clinic, association,
// doctor-profile and session rows, and may select only the public columns.
// A join to patients, queue entries, users or contact columns fails here.
async function capturedSql(filters: object): Promise<string> {
  let text = '';
  const pool = {
    query: async (config: { text: string }) => {
      text = config.text;
      return { rows: [] };
    },
  } as unknown as Pool;
  await new PublicDiscoveryService(pool).listClinicsPage(
    undefined,
    undefined,
    filters as never,
    1,
  );
  return text;
}

const ALLOWED_TABLES = [
  'clinics',
  'doctor_clinics',
  'doctor_profiles',
  'consultation_sessions',
];

describe('public discovery SQL surface', () => {
  it('reads only the public tables and selects only public columns', async () => {
    const text = await capturedSql({ availableOnly: true });
    expect(text.length).toBeGreaterThan(0);

    const tables = [...text.matchAll(/\b(?:FROM|JOIN)\s+([a-z_]+)/g)]
      .map((m) => m[1])
      .filter((name) => name !== 'page_clinics');
    expect(tables.length).toBeGreaterThanOrEqual(3);
    for (const table of tables) expect(ALLOWED_TABLES).toContain(table);

    const selected = text
      .slice(text.lastIndexOf('SELECT clinic.id AS clinic_id'))
      .split('FROM page_clinics')[0];
    expect(selected).toContain('clinic.address_line');
    for (const column of [
      'clinic.name AS clinic_name',
      'clinic.default_locale',
      'clinic.enabled_locales',
      'clinic.wilaya_code',
      'clinic.commune',
      'doctor.display_name AS doctor_display_name',
      'association.specialty_codes AS doctor_specialty_codes',
    ]) {
      expect(selected).toContain(column);
    }
  });

  it('never references patient, queue, user, contact or tenant columns', async () => {
    const text = await capturedSql({ availableOnly: true });
    expect(text).not.toMatch(
      /patient|queue|users\b|phone|email|contact|tenant_key|user_id|notes|password/i,
    );
  });
});

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { QueueRows } from '@/app/operations/[clinicId]/sessions/[sessionId]/queue/console-regions';
import {
  buildConsoleView,
  type ConsoleEntry,
} from '@/modules/receptionist-dashboard/console-view';
import { receptionistCopy } from '@/modules/localization/receptionist';

const entry: ConsoleEntry = {
  id: 'e1',
  state: 'checked_in',
  registrationOrder: 1,
  eligibilityOrder: 1,
  priorityOrder: null,
  publicDisplayLabel: 'A-1',
  privateDisplayName: 'Patient 1',
  preferredLocale: 'fr',
  hasContact: false,
  origin: 'appointment',
  appointmentStartsAt: '2026-03-10T09:00:00.000Z',
  activeConsultationRemainingMinutes: null,
  eta: null,
};

function render(
  timezone: string,
  shown: ConsoleEntry = entry,
  locale: 'fr' | 'ar' = 'fr',
): string {
  const view = buildConsoleView([shown], 'open');
  return renderToStaticMarkup(
    createElement(QueueRows, {
      rows: view.queue,
      arrived: 1,
      notArrived: 0,
      h: {
        t: receptionistCopy[locale],
        locale,
        timezone,
        busy: false,
        pendingEntryId: null,
        onPrimary: () => undefined,
        onPanel: () => undefined,
        transferTargets: [],
        onTransfer: () => undefined,
      },
    }),
  );
}

describe('console appointment time uses the clinic timezone', () => {
  it('shows 10:00 for 09:00Z at Africa/Algiers and 09:00 at UTC', () => {
    expect(render('Africa/Algiers')).toMatch(/Rendez-vous 10:00/);
    expect(render('UTC')).toMatch(/Rendez-vous 09:00/);
  });
});

describe('console origin meta (TAB-P1-02)', () => {
  const virtual: ConsoleEntry = {
    ...entry,
    origin: 'virtual',
    appointmentStartsAt: null,
  };
  const walkIn: ConsoleEntry = { ...virtual, origin: 'walk_in' };

  it('labels a virtual join as remote, never as a walk-in, in fr and ar', () => {
    const fr = render('UTC', virtual, 'fr');
    expect(fr).toContain('Rejoint à distance');
    expect(fr).not.toContain('Sans rendez-vous');
    const ar = render('UTC', virtual, 'ar');
    expect(ar).toContain('انضم عن بُعد');
    expect(ar).not.toContain('بدون موعد');
  });

  it('keeps the walk-in label for walk-in entries', () => {
    expect(render('UTC', walkIn, 'fr')).toContain('Sans rendez-vous');
    expect(render('UTC', walkIn, 'fr')).not.toContain('Rejoint à distance');
  });
});

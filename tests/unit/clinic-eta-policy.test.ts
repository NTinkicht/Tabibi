import { describe, expect, it } from 'vitest';
import {
  ClinicEtaPolicyValidationError,
  ETA_POLICY_BOUNDS,
  assertValidEtaPolicy,
  type ClinicEtaPolicyStore,
} from '@/modules/notification-domain/clinic-eta-policy';
import type { EtaNotificationBaselineStore } from '@/modules/notification-domain/eta-notification-baseline';
import { EtaNotificationCoordinator } from '@/modules/notification-domain/eta-notification-coordinator';
import {
  EtaNotificationGate,
  type EtaNotificationSnapshot,
} from '@/modules/notification-domain/eta-notification-gate';
import { QueueNotificationProducer } from '@/modules/notification-domain/queue-notification-producer';
import type { MaterialEstimateChangeThresholds } from '@/modules/queue-eta-estimator/material-change';

const ok = { midpointMinutes: 10, uncertaintyMinutes: 15, queuePlaces: 2 };
const snap = (
  o: Partial<EtaNotificationSnapshot>,
): EtaNotificationSnapshot => ({
  queueEntryId: 'e1',
  revision: 1,
  estimatorVersion: 'eta/v1',
  sessionEpoch: 3,
  priorEpoch: 1,
  minWaitMinutes: 20,
  maxWaitMinutes: 40,
  queuePosition: 5,
  ...o,
});
const cur = { sessionEpoch: 3, priorEpoch: 1 };
// Midpoint moves by 8 minutes: below the default 10, above a strict 5.
const smallMove = (revision: number) =>
  snap({ revision, minWaitMinutes: 28, maxWaitMinutes: 48 });

function setup(policy: MaterialEstimateChangeThresholds | null) {
  const enqueued: unknown[] = [];
  const rows = new Map<string, EtaNotificationSnapshot>();
  const baselines: EtaNotificationBaselineStore = {
    load: async (_c, id) => rows.get(id) ?? null,
    recordInitial: async (_c, s) => {
      if (rows.has(s.queueEntryId)) return false;
      rows.set(s.queueEntryId, s);
      return true;
    },
    advance: async (_c, s) => {
      const e = rows.get(s.queueEntryId);
      if (!e || e.revision >= s.revision) return false;
      rows.set(s.queueEntryId, s);
      return true;
    },
  };
  const policies: ClinicEtaPolicyStore = {
    load: async () => policy ?? { ...ok },
  };
  const gate = new EtaNotificationGate(
    new QueueNotificationProducer({
      enqueue: async (i) => {
        enqueued.push(i);
        return { id: 'i' } as never;
      },
    }),
  );
  return {
    enqueued,
    withPolicy: new EtaNotificationCoordinator(gate, baselines, policies),
    withoutPolicy: new EtaNotificationCoordinator(gate, baselines),
  };
}

describe('clinic ETA material-change policy', () => {
  it('accepts the bounds and rejects every value just outside them', () => {
    expect(() => assertValidEtaPolicy(ok)).not.toThrow();
    for (const key of Object.keys(ETA_POLICY_BOUNDS) as (keyof typeof ok)[]) {
      const { min, max } = ETA_POLICY_BOUNDS[key];
      expect(() => assertValidEtaPolicy({ ...ok, [key]: min })).not.toThrow();
      expect(() => assertValidEtaPolicy({ ...ok, [key]: max })).not.toThrow();
      for (const bad of [min - 1, max + 1, 2.5, Number.NaN]) {
        expect(() => assertValidEtaPolicy({ ...ok, [key]: bad })).toThrow(
          ClinicEtaPolicyValidationError,
        );
      }
    }
  });

  it('a stricter clinic policy makes a default-immaterial change material', async () => {
    const t = setup({ ...ok, midpointMinutes: 5 });
    await t.withPolicy.process({
      clinicId: 'c',
      latest: snap({}),
      currentEpochs: cur,
    });
    const r = await t.withPolicy.process({
      clinicId: 'c',
      latest: smallMove(2),
      currentEpochs: cur,
    });
    expect(r).toEqual({ status: 'enqueued', baselineAdvanced: true });
    expect(t.enqueued).toHaveLength(1);
  });

  it('positive control: without a policy store the same change stays immaterial', async () => {
    const t = setup(null);
    await t.withoutPolicy.process({
      clinicId: 'c',
      latest: snap({}),
      currentEpochs: cur,
    });
    const r = await t.withoutPolicy.process({
      clinicId: 'c',
      latest: smallMove(2),
      currentEpochs: cur,
    });
    expect(r).toEqual({ enqueued: false, reason: 'not_material' });
    expect(t.enqueued).toHaveLength(0);
  });

  it('a looser clinic policy suppresses a change that is material by default', async () => {
    const t = setup({ ...ok, midpointMinutes: 60 });
    await t.withPolicy.process({
      clinicId: 'c',
      latest: snap({}),
      currentEpochs: cur,
    });
    const r = await t.withPolicy.process({
      clinicId: 'c',
      latest: snap({ revision: 2, minWaitMinutes: 40, maxWaitMinutes: 60 }),
      currentEpochs: cur,
    });
    expect(r).toEqual({ enqueued: false, reason: 'not_material' });
  });
});

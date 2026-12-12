import { describe, expect, it } from 'vitest';

import {
  isMaterialEstimateChange,
  type QueueEstimateSnapshot,
} from '@/modules/queue-eta-estimator/material-change';

const baseline: QueueEstimateSnapshot = {
  minWaitMinutes: 10,
  maxWaitMinutes: 20,
  queuePosition: 5,
  sessionStatus: 'active',
  declaredDelayMinutes: 0,
  approachingTurn: false,
};

describe('material estimate change policy', () => {
  it('stays quiet below every default threshold', () => {
    expect(
      isMaterialEstimateChange(baseline, {
        minWaitMinutes: 18,
        maxWaitMinutes: 30,
        queuePosition: 4,
        sessionStatus: 'active',
        declaredDelayMinutes: 0,
        approachingTurn: false,
      }),
    ).toBe(false);
  });

  it('marks a midpoint change at the default threshold as material', () => {
    expect(
      isMaterialEstimateChange(baseline, {
        ...baseline,
        minWaitMinutes: 20,
        maxWaitMinutes: 30,
      }),
    ).toBe(true);
  });

  it('marks an uncertainty change at the default threshold as material', () => {
    expect(
      isMaterialEstimateChange(baseline, {
        ...baseline,
        minWaitMinutes: 5,
        maxWaitMinutes: 30,
      }),
    ).toBe(true);
  });

  it('marks a queue-position change at the default threshold as material', () => {
    expect(
      isMaterialEstimateChange(baseline, {
        ...baseline,
        queuePosition: 3,
      }),
    ).toBe(true);
  });

  it('marks a declared doctor delay as material without numeric ETA movement', () => {
    expect(
      isMaterialEstimateChange(baseline, {
        ...baseline,
        declaredDelayMinutes: 15,
      }),
    ).toBe(true);
  });

  it('marks a newly delayed session as material', () => {
    expect(
      isMaterialEstimateChange(baseline, {
        ...baseline,
        sessionStatus: 'delayed',
      }),
    ).toBe(true);
  });

  it('marks a newly cancelled session as material', () => {
    expect(
      isMaterialEstimateChange(baseline, {
        ...baseline,
        sessionStatus: 'cancelled',
      }),
    ).toBe(true);
  });

  it('marks a newly approaching turn as material', () => {
    expect(
      isMaterialEstimateChange(baseline, {
        ...baseline,
        approachingTurn: true,
      }),
    ).toBe(true);
  });

  describe('default threshold boundaries, one dimension at a time', () => {
    const quiet = (patch: Partial<QueueEstimateSnapshot>) =>
      isMaterialEstimateChange(baseline, { ...baseline, ...patch });

    it('midpoint: 9 minutes in either direction is quiet, 10 is material', () => {
      expect(quiet({ minWaitMinutes: 19, maxWaitMinutes: 29 })).toBe(false);
      expect(quiet({ minWaitMinutes: 1, maxWaitMinutes: 11 })).toBe(false);
      expect(quiet({ minWaitMinutes: 20, maxWaitMinutes: 30 })).toBe(true);
      expect(quiet({ minWaitMinutes: 0, maxWaitMinutes: 10 })).toBe(true);
    });

    it('uncertainty: 14 minutes wider or narrower is quiet, 15 is material', () => {
      // baseline width is 10, midpoint stays at 15 where possible.
      expect(quiet({ minWaitMinutes: 10, maxWaitMinutes: 34 })).toBe(false);
      expect(quiet({ minWaitMinutes: 3, maxWaitMinutes: 27 })).toBe(false);
      expect(quiet({ minWaitMinutes: 10, maxWaitMinutes: 35 })).toBe(true);
      expect(quiet({ minWaitMinutes: 2.5, maxWaitMinutes: 27.5 })).toBe(true);
      const wide: QueueEstimateSnapshot = {
        ...baseline,
        minWaitMinutes: 0,
        maxWaitMinutes: 30,
      };
      const narrow = (min: number, max: number) =>
        isMaterialEstimateChange(wide, {
          ...wide,
          minWaitMinutes: min,
          maxWaitMinutes: max,
        });
      expect(narrow(7, 23)).toBe(false);
      expect(narrow(7.5, 22.5)).toBe(true);
    });

    it('queue position: 1 place either way is quiet, 2 is material', () => {
      expect(quiet({ queuePosition: 4 })).toBe(false);
      expect(quiet({ queuePosition: 6 })).toBe(false);
      expect(quiet({ queuePosition: 3 })).toBe(true);
      expect(quiet({ queuePosition: 7 })).toBe(true);
    });

    it('honours custom thresholds instead of the defaults', () => {
      const strict = {
        midpointMinutes: 5,
        uncertaintyMinutes: 15,
        queuePlaces: 2,
      };
      const shifted = { ...baseline, minWaitMinutes: 15, maxWaitMinutes: 25 };
      expect(isMaterialEstimateChange(baseline, shifted)).toBe(false);
      expect(isMaterialEstimateChange(baseline, shifted, strict)).toBe(true);
    });

    it('an unchanged estimate is never material', () => {
      expect(isMaterialEstimateChange(baseline, { ...baseline })).toBe(false);
    });
  });
});

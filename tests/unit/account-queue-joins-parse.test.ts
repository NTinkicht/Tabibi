import { describe, expect, it } from 'vitest';
import { parseQueueJoins } from '@/app/account/queue-joins-section';

const valid = {
  entryId: 'e1',
  clinicId: 'c1',
  sessionId: 's1',
  serviceDate: '2026-12-14',
  state: 'waiting',
  publicDisplayLabel: 'Patient 12',
  subjectKind: 'self',
  dependentId: null,
  withdrawable: true,
};

describe('parseQueueJoins', () => {
  it('keeps only the displayed fields of a valid list', () => {
    expect(parseQueueJoins({ queueJoins: [valid] })).toEqual([
      {
        entryId: 'e1',
        serviceDate: '2026-12-14',
        state: 'waiting',
        publicDisplayLabel: 'Patient 12',
        subjectKind: 'self',
        withdrawable: true,
      },
    ]);
    expect(parseQueueJoins({ queueJoins: [] })).toEqual([]);
  });

  it.each([
    ['missing list', {}],
    ['not an array', { queueJoins: 'x' }],
    ['unknown state', { queueJoins: [{ ...valid, state: 'no_show' }] }],
    ['bad subject', { queueJoins: [{ ...valid, subjectKind: 'other' }] }],
    [
      'non boolean withdrawable',
      { queueJoins: [{ ...valid, withdrawable: 1 }] },
    ],
    ['null item', { queueJoins: [null] }],
    [
      'one bad item rejects all',
      { queueJoins: [valid, { ...valid, entryId: 3 }] },
    ],
  ])('rejects %s', (_name, body) => {
    expect(parseQueueJoins(body)).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import {
  applyQueueCommand,
  QUEUE_COMMANDS,
  QUEUE_ENTRY_STATES,
  queueCommandSessionGate,
} from '@/modules/queue/lifecycle-contract';
import {
  applySessionCommand,
  isTerminalSessionStatus,
  SESSION_COMMANDS,
  SESSION_STATUSES,
  type SessionCommand,
  type SessionStatus,
} from '@/modules/session/lifecycle-contract';

// TAB-P0-04 verification (#1138): composed paths and eligibility that the
// per-cell matrices in queue-lifecycle-contract / session-lifecycle-contract
// tests do not name as scenarios.
function walk(
  start: SessionStatus,
  commands: SessionCommand[],
): (SessionStatus | null)[] {
  const trace: (SessionStatus | null)[] = [];
  let current: SessionStatus | null = start;
  for (const command of commands) {
    current = current === null ? null : applySessionCommand(command, current);
    trace.push(current);
  }
  return trace;
}

describe('session lifecycle composed paths (TAB-P0-04)', () => {
  it('walks planned -> open -> paused -> resume -> closed', () => {
    expect(walk('planned', ['open', 'pause', 'resume', 'close'])).toEqual([
      'open',
      'paused',
      'open',
      'closed',
    ]);
  });

  it('walks planned -> open -> paused -> resume -> cancelled and planned -> cancelled', () => {
    expect(walk('planned', ['open', 'pause', 'resume', 'cancel'])).toEqual([
      'open',
      'paused',
      'open',
      'cancelled',
    ]);
    expect(walk('planned', ['cancel'])).toEqual(['cancelled']);
  });

  it('refuses a repeated command, so a replay never advances state twice', () => {
    for (const command of SESSION_COMMANDS) {
      const first = SESSION_STATUSES.find(
        (status) => applySessionCommand(command, status) !== null,
      ) as SessionStatus;
      const after = applySessionCommand(command, first) as SessionStatus;
      if (command === 'close' || command === 'cancel')
        expect(isTerminalSessionStatus(after)).toBe(true);
      expect(
        applySessionCommand(command, after),
        `${command} twice`,
      ).toBeNull();
    }
  });

  it('keeps closed and cancelled terminal for every command, and no path leaves them', () => {
    for (const terminal of ['closed', 'cancelled'] as const)
      for (const command of SESSION_COMMANDS)
        expect(applySessionCommand(command, terminal)).toBeNull();
    expect(walk('closed', ['open', 'resume', 'cancel'])).toEqual([
      null,
      null,
      null,
    ]);
  });
});

describe('queue eligibility scenarios (TAB-P0-04)', () => {
  it('permits no_show only from checked_in or called, in an open or paused session', () => {
    const sources = QUEUE_ENTRY_STATES.filter(
      (state) => applyQueueCommand('no_show', state) === 'no_show',
    );
    expect(sources).toEqual(['checked_in', 'called']);
    for (const status of SESSION_STATUSES)
      expect(queueCommandSessionGate(status, 'no_show')).toBe(
        status === 'open' || status === 'paused'
          ? 'allowed'
          : 'session_not_active',
      );
  });

  it('starts a consultation only from called and only in an open session', () => {
    const sources = QUEUE_ENTRY_STATES.filter(
      (state) => applyQueueCommand('start_consultation', state) !== null,
    );
    expect(sources).toEqual(['called']);
    for (const status of SESSION_STATUSES)
      expect(queueCommandSessionGate(status, 'start_consultation')).toBe(
        status === 'open'
          ? 'allowed'
          : status === 'paused'
            ? 'session_paused'
            : 'session_not_active',
      );
  });

  it('refuses start with no consultation target in any terminal queue state', () => {
    for (const state of ['completed', 'cancelled', 'no_show'] as const)
      for (const command of QUEUE_COMMANDS)
        expect(applyQueueCommand(command, state)).toBeNull();
  });

  it('refuses a repeated queue command, so a replay never advances state twice', () => {
    for (const command of QUEUE_COMMANDS) {
      const from = QUEUE_ENTRY_STATES.find(
        (state) => applyQueueCommand(command, state) !== null,
      )!;
      const after = applyQueueCommand(command, from)!;
      expect(applyQueueCommand(command, after), `${command} twice`).toBeNull();
    }
  });
});

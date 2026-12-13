'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/app/ui';
import { accountStrings, type AccountLocale } from './strings';

type JoinState = 'waiting' | 'checked_in' | 'called' | 'in_consultation';
const STATES: readonly JoinState[] = [
  'waiting',
  'checked_in',
  'called',
  'in_consultation',
];

interface QueueJoin {
  entryId: string;
  serviceDate: string;
  state: JoinState;
  publicDisplayLabel: string;
  subjectKind: 'self' | 'dependent';
  withdrawable: boolean;
}
type Failure = 'rateLimited' | 'unavailable' | 'queueJoinConflict';

// Strict parse of the documented GET /api/patient/queue-joins shape; anything
// else is a load failure rather than a partial list. Only the fields shown are
// kept, so no clinic or session identifier is held by the page.
export function parseQueueJoins(body: unknown): QueueJoin[] | null {
  const list = (body as { queueJoins?: unknown })?.queueJoins;
  if (!Array.isArray(list)) return null;
  const parsed: QueueJoin[] = [];
  for (const item of list) {
    const o = (item ?? {}) as Record<string, unknown>;
    if (
      typeof o.entryId !== 'string' ||
      typeof o.serviceDate !== 'string' ||
      typeof o.state !== 'string' ||
      !STATES.includes(o.state as JoinState) ||
      typeof o.publicDisplayLabel !== 'string' ||
      (o.subjectKind !== 'self' && o.subjectKind !== 'dependent') ||
      typeof o.withdrawable !== 'boolean'
    )
      return null;
    parsed.push({
      entryId: o.entryId,
      serviceDate: o.serviceDate,
      state: o.state as JoinState,
      publicDisplayLabel: o.publicDisplayLabel,
      subjectKind: o.subjectKind,
      withdrawable: o.withdrawable,
    });
  }
  return parsed;
}

// TAB-P1-02: the signed-in patient's remote queue entries over the owner-scoped
// /api/patient/queue-joins routes. The owner is always the session; the client
// sends no identity. A 401 returns the page to the signed-out state.
export function QueueJoinsSection({
  locale,
  onSignedOut,
}: {
  locale: AccountLocale;
  onSignedOut: () => void;
}) {
  const t = accountStrings[locale];
  const [items, setItems] = useState<QueueJoin[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const summaryRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    fetch('/api/patient/queue-joins')
      .then(async (response) => {
        if (!live) return;
        if (response.status === 401) return onSignedOut();
        const parsed = response.ok
          ? parseQueueJoins(await response.json())
          : null;
        if (!parsed) throw new Error('queue-joins-load-failed');
        if (!live) return;
        setItems(parsed);
        setLoadFailed(false);
      })
      .catch(() => {
        if (live) setLoadFailed(true);
      });
    return () => {
      live = false;
    };
  }, [attempt, onSignedOut]);

  useEffect(() => {
    if (failure) summaryRef.current?.focus();
  }, [failure]);

  async function withdraw(join: QueueJoin) {
    if (pending) return;
    setPending(true);
    setFailure(null);
    try {
      const response = await fetch(
        `/api/patient/queue-joins/${encodeURIComponent(join.entryId)}/withdraw`,
        { method: 'POST' },
      );
      if (response.status === 401) return onSignedOut();
      if (!response.ok) {
        // 409: staff already checked in or called the patient, so the state
        // change is permanent. Refresh the list to show the real state.
        setFailure(
          response.status === 429
            ? 'rateLimited'
            : response.status === 409
              ? 'queueJoinConflict'
              : 'unavailable',
        );
        if (response.status === 409) setAttempt((n) => n + 1);
        return;
      }
      setAttempt((n) => n + 1);
    } catch {
      setFailure('unavailable');
    } finally {
      setPending(false);
    }
  }

  return (
    <section
      aria-labelledby="account-queue-joins-title"
      data-testid="queue-joins"
    >
      <h2 id="account-queue-joins-title">{t.queueJoinsTitle}</h2>
      <p className="si-subtitle">{t.queueJoinsHint}</p>
      {failure ? (
        <div
          ref={summaryRef}
          className="si-error"
          tabIndex={-1}
          role="alert"
          data-testid="queue-joins-error"
        >
          <strong>{t.errorSummary}</strong>
          <p>{t[failure]}</p>
        </div>
      ) : null}
      {loadFailed ? (
        <div role="alert" data-testid="queue-joins-load-error">
          <p>{t.unavailable}</p>
          <Button
            variant="secondary"
            className="si-submit"
            onClick={() => setAttempt((n) => n + 1)}
          >
            {t.retry}
          </Button>
        </div>
      ) : items && items.length === 0 ? (
        <p data-testid="queue-joins-empty">{t.queueJoinsEmpty}</p>
      ) : items ? (
        <ul className="ac-dependents">
          {items.map((join) => (
            <li key={join.entryId} data-testid="queue-join-row">
              <span className="ac-dependent-name">
                {join.publicDisplayLabel}
                <small className="ac-saved-clinic">
                  {join.serviceDate} · {t.queueJoinState[join.state]}
                  {join.subjectKind === 'dependent'
                    ? ` · ${t.queueJoinDependent}`
                    : ''}
                </small>
              </span>
              {join.withdrawable ? (
                <Button
                  variant="secondary"
                  disabled={pending}
                  aria-label={`${t.queueJoinWithdraw} ${join.publicDisplayLabel}`}
                  onClick={() => void withdraw(join)}
                >
                  {t.queueJoinWithdraw}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

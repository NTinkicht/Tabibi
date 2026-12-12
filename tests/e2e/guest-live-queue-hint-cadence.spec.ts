import { expect, test, type Page } from '@playwright/test';

// TAB-P0-12 verification (#1159): WU95/WU119 header-only change hints are
// advisory. Hints that arrive while a canonical read is in flight coalesce
// into exactly one follow-up read, status reads never overlap, a successful
// hint refresh resets the 30-second timer, and the stream URL never carries
// the bearer.

const BOOKING_URL = '**/api/public/bookings';
const STATUS_URL = '**/api/public/bookings/live-queue-status';
const STREAM_URL = '**/api/public/bookings/live-queue-stream';
const BEARER = 'test-selection.test-guest-bearer-secret.signature';
const CHANGE = 'event: change\ndata: {}\n\n';

async function mockBooking(page: Page) {
  await page.route(BOOKING_URL, async (route) => {
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({
        serviceDate: '2099-05-15',
        startsAt: '2099-05-15T08:00:00.000Z',
        endsAt: '2099-05-15T09:00:00.000Z',
        queueLabel: 'G-042',
        guestBearer: BEARER,
        guestAccessExpiresAt: '2099-05-16T08:00:00.000Z',
      }),
    });
  });
}

async function submitBookingForm(page: Page) {
  await page.goto('/guest/live-queue/test-selection-ref');
  await page.getByLabel(/Votre nom|اسمك/).fill('Test Guest');
  await page.locator('input[type="email"]').fill('guest@example.test');
  await page.getByRole('button', { name: /Confirmer|تأكيد/ }).click();
}

function snapshotBody(n: number) {
  return JSON.stringify({
    bookingState: 'confirmed',
    queueState: 'checked_in',
    activeConsultationRemainingMinutes: null,
    eta: {
      patientsAhead: 2,
      minWaitMinutes: 10,
      maxWaitMinutes: 20,
      estimateSource: 'fallback',
      revision: `revision-${n}`,
    },
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('hints during an in-flight read coalesce into one follow-up read and reads never overlap', async ({
  page,
}) => {
  await page.clock.install();
  await mockBooking(page);
  let snapshots = 0;
  let concurrent = 0;
  let maxConcurrent = 0;
  let firstDone: () => void = () => {};
  const firstReadDone = new Promise<void>((r) => (firstDone = r));
  await page.route(STATUS_URL, async (route) => {
    snapshots += 1;
    const n = snapshots;
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    // Hold each canonical read so later hints land while it is in flight.
    await sleep(400);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: snapshotBody(n),
    });
    concurrent -= 1;
    if (n === 1) firstDone();
  });
  let streamConnections = 0;
  const streamUrls: string[] = [];
  await page.route(STREAM_URL, async (route) => {
    streamConnections += 1;
    streamUrls.push(route.request().url());
    if (streamConnections !== 1) {
      await route.fulfill({ status: 400, body: '{"status":"rejected"}' });
      return;
    }
    await firstReadDone;
    await sleep(100);
    // Three hints in one chunk: the first starts a read, the other two arrive
    // while it is in flight and must collapse into one follow-up read.
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: CHANGE + CHANGE + CHANGE,
    });
  });

  await submitBookingForm(page);
  await expect.poll(() => snapshots).toBe(3);
  await expect.poll(() => concurrent).toBe(0);
  await sleep(600);
  // Not dropped (3, not 2) and not one read per hint (3, not 4).
  expect(snapshots).toBe(3);
  expect(maxConcurrent).toBe(1);
  // Ordinary timer reads stay >= 30 s apart: one more read after 30 s, none before.
  await page.clock.fastForward(25_000);
  expect(snapshots).toBe(3);
  await page.clock.fastForward(6_000);
  await expect.poll(() => snapshots).toBe(4);
  expect(maxConcurrent).toBe(1);
  for (const url of streamUrls) {
    expect(new URL(url).search).toBe('');
    expect(url).not.toContain(BEARER);
  }
});

test('a mid-interval hint refresh resets the 30-second timer and the stream URL carries no token', async ({
  page,
}) => {
  await page.clock.install();
  await mockBooking(page);
  let snapshots = 0;
  await page.route(STATUS_URL, async (route) => {
    snapshots += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: snapshotBody(snapshots),
    });
  });
  let streamConnections = 0;
  const streamRequests: { url: string; authorization: string }[] = [];
  await page.route(STREAM_URL, async (route) => {
    streamConnections += 1;
    streamRequests.push({
      url: route.request().url(),
      authorization: route.request().headers()['authorization'] ?? '',
    });
    // Connections 1-4 fail (reconnects at +1s, +2s, +4s, +8s); the fifth,
    // about 15 seconds after the initial read, delivers one genuine hint.
    if (streamConnections !== 5) {
      await route.fulfill({ status: 400, body: '{"status":"rejected"}' });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: CHANGE,
    });
  });

  await submitBookingForm(page);
  await expect.poll(() => snapshots).toBe(1);
  await expect.poll(() => streamConnections).toBe(1);
  for (const [step, expected] of [
    [1_000, 2],
    [2_000, 3],
    [4_000, 4],
  ] as const) {
    await page.clock.fastForward(step);
    await expect.poll(() => streamConnections).toBe(expected);
  }
  // Failed stream connections never trigger status reads.
  expect(snapshots).toBe(1);
  await page.clock.fastForward(8_000); // about T+15s
  await expect.poll(() => streamConnections).toBe(5);
  await expect.poll(() => snapshots).toBe(2); // hint refresh before 30 s

  // The original tick (T+30s) is gone: nothing by hint + 28 s (about T+43s).
  await page.clock.fastForward(28_000);
  expect(snapshots).toBe(2);
  // The reset timer fires 30 s after the hint refresh.
  await page.clock.fastForward(3_000);
  await expect.poll(() => snapshots).toBe(3);

  expect(streamRequests.length).toBeGreaterThanOrEqual(5);
  for (const request of streamRequests) {
    expect(new URL(request.url).search).toBe('');
    expect(request.url).not.toContain(BEARER);
    expect(request.authorization).toBe(`Bearer ${BEARER}`);
  }
});

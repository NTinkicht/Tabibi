import { Pool } from 'pg';
import { getEnvironment } from '@/platform/config/env';

let pool: Pool | undefined;
let publicDiscoveryPool: Pool | undefined;

/**
 * node-postgres emits 'error' on the Pool when an idle pooled client loses its
 * connection (database restart, failover). Without a listener Node treats that
 * as an unhandled error and terminates the process, so a database outage would
 * kill the service instead of degrading to /api/ready 503 and recovering. The
 * pool discards the broken client itself; log only the error, never the
 * connection string.
 */
function withIdleErrorHandler(candidate: Pool, scope: string): Pool {
  candidate.on('error', (error) => {
    // pg attaches the live client (connection parameters, including the
    // password when one is configured) to this error, so never log the error
    // object itself: log the scope, SQLSTATE and message only.
    getLogger().error(
      {
        pool: scope,
        code: (error as { code?: unknown }).code,
        reason: error.message,
      },
      'idle database client lost its connection',
    );
  });
  return candidate;
}

export function getPool(scope?: 'public-discovery'): Pool {
  if (scope === 'public-discovery') {
    publicDiscoveryPool ??= withIdleErrorHandler(
      new Pool({
        connectionString: getEnvironment().DATABASE_URL,
        max: 10,
        // Public discovery is intentionally fail-fast under saturation so an
        // unauthenticated landing-page request cannot outlive its SSR/API budget.
        connectionTimeoutMillis: 400,
      }),
      'public-discovery',
    );
    return publicDiscoveryPool;
  }

  // Operational booking, guest, staff, and readiness paths retain the shared
  // pool's established checkout behavior. Public-page latency policy must not
  // silently tighten these higher-value workflows.
  pool ??= withIdleErrorHandler(
    new Pool({
      connectionString: getEnvironment().DATABASE_URL,
      max: 10,
    }),
    'shared',
  );
  return pool;
}

export async function closePool(): Promise<void> {
  const pools = [pool, publicDiscoveryPool].filter(
    (candidate): candidate is Pool => candidate !== undefined,
  );
  await Promise.all(pools.map((candidate) => candidate.end()));
  pool = undefined;
  publicDiscoveryPool = undefined;
}

export async function databaseIsReady(): Promise<boolean> {
  try {
    const result = await getPool().query<{ ready: number }>(
      'SELECT 1 AS ready',
    );
    return result.rows[0]?.ready === 1;
  } catch (error) {
    getLogger().error({ err: error }, 'database readiness check failed');
    return false;
  }
}

import { getLogger } from '@/platform/observability/logger';

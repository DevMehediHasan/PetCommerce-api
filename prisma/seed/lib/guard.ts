/** Hosts treated as a developer's own database. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'postgres']);

/** seed:demo must never run in production: it creates known passwords and fake orders. */
export function assertNotProduction(nodeEnv: string | undefined): void {
  if (nodeEnv === 'production') {
    throw new Error('seed:demo refuses to run with NODE_ENV=production (demo users and orders).');
  }
}

/**
 * Second guard for seed:demo: only a local database (docker compose / localhost) unless
 * `--force` is passed, so a mis-set DATABASE_URL cannot fill a shared database with demo data.
 */
export function assertLocalDatabase(databaseUrl: string, force: boolean): void {
  if (force) return;
  const host = new URL(databaseUrl).hostname;
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(
      `seed:demo refuses to write to database host "${host}" (not local). Pass --force to override.`,
    );
  }
}

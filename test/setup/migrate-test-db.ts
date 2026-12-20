import { prismaCli } from '../helpers/db.js';

/** Vitest globalSetup (e2e): bring the test database up to the latest migration once per run. */
export default function setup(): void {
  prismaCli('migrate deploy');
}

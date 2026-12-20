import { describe, expect, it } from 'vitest';

import { assertTestDatabase, prismaCli } from '../helpers/db.js';

describe('Schema drift guard', () => {
  it('the migrated database matches prisma/schema.prisma exactly', () => {
    // Fails when a migration is missing, or when the schema declares something Prisma would
    // recreate on the next `migrate dev` (e.g. a partial index predicate written differently from
    // how Postgres stores it). CHECK constraints, triggers and the order number sequence live in
    // migration SQL only; Prisma does not diff those. The tsvector column (Unsupported) and its
    // GIN index are declared in the schema, so they are compared too.
    let output: string;
    let exitCode = 0;
    try {
      output = prismaCli(
        'migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code',
      );
    } catch (error) {
      const failure = error as { status?: number; stdout?: string; stderr?: string };
      exitCode = failure.status ?? 1;
      output = `${failure.stdout ?? ''}${failure.stderr ?? ''}`;
    }
    expect(output).toContain('No difference detected');
    expect(exitCode).toBe(0);
  });

  it('refuses a database whose name does not end in _test', () => {
    expect(() => assertTestDatabase('postgresql://u:p@127.0.0.1:5433/petshop')).toThrow(/_test/);
    expect(assertTestDatabase('postgresql://u:p@127.0.0.1:5433/petshop_test')).toContain('_test');
  });
});

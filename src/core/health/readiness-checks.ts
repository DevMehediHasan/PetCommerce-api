import { Injectable } from '@nestjs/common';

/** One informational readiness problem list (empty = fine). */
export type ReadinessCheck = () => Promise<string[]>;

/**
 * Checks other modules register for /health/ready, e.g. settings rows that no longer parse.
 * Informational: a problem is reported (and logged by its owner), it never makes the instance
 * unready or stops the app — the rest of the shop keeps working while staff fix it.
 */
@Injectable()
export class ReadinessChecks {
  private readonly checks = new Map<string, ReadinessCheck>();

  register(name: string, check: ReadinessCheck): void {
    this.checks.set(name, check);
  }

  /** name → problems; a check that throws reports its error message. */
  async run(): Promise<Record<string, string[]>> {
    const entries = await Promise.all(
      [...this.checks].map(async ([name, check]) => {
        try {
          return [name, await check()] as const;
        } catch (error) {
          return [name, [`check failed: ${(error as Error).message}`]] as const;
        }
      }),
    );
    return Object.fromEntries(entries) as Record<string, string[]>;
  }
}

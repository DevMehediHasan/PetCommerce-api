import { describe, expect, it } from 'vitest';

import { jobsDisabledWarning } from './job-heartbeat.js';

describe('jobsDisabledWarning', () => {
  it('warns only in production with JOBS_ENABLED=false', () => {
    expect(jobsDisabledWarning({ NODE_ENV: 'production', JOBS_ENABLED: false })).toMatch(
      /JOBS_ENABLED=false: this process runs no background jobs/,
    );
    expect(jobsDisabledWarning({ NODE_ENV: 'production', JOBS_ENABLED: true })).toBeNull();
    expect(jobsDisabledWarning({ NODE_ENV: 'development', JOBS_ENABLED: false })).toBeNull();
    expect(jobsDisabledWarning({ NODE_ENV: 'test', JOBS_ENABLED: false })).toBeNull();
  });
});

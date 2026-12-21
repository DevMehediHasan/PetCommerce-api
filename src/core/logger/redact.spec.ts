import { Writable } from 'node:stream';

import pino from 'pino';
import { describe, expect, it } from 'vitest';

import { REDACT_PATHS } from './redact.js';

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString());
      done();
    },
  });
  const logger = pino({ redact: { paths: REDACT_PATHS, censor: '[redacted]' } }, stream);
  return { logger, output: () => lines.join('') };
}

describe('log redaction', () => {
  it('never logs secret request headers (X-Internal-Key, cookies, CSRF, revalidate)', () => {
    const { logger, output } = capture();
    logger.info({
      req: {
        headers: {
          'x-internal-key': 'S3cr3t-internal-value',
          cookie: 'ps_session=S3cr3t-session',
          'x-csrf-token': 'S3cr3t-csrf',
          'x-revalidate-secret': 'S3cr3t-revalidate',
          accept: 'application/json',
        },
      },
    });
    const text = output();
    for (const secret of [
      'S3cr3t-internal-value',
      'S3cr3t-session',
      'S3cr3t-csrf',
      'S3cr3t-revalidate',
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('[redacted]');
    expect(text).toContain('application/json');
  });

  it('redacts personal data in logged objects', () => {
    const { logger, output } = capture();
    logger.info({ order: { phone: '01712345678', email: 'a@b.test', note: 'kept' } });
    expect(output()).not.toContain('01712345678');
    expect(output()).not.toContain('a@b.test');
    expect(output()).toContain('kept');
  });
});

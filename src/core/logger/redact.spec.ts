import { Writable } from 'node:stream';

import pino from 'pino';
import { describe, expect, it } from 'vitest';

import { HTTP_SERIALIZERS, REDACT_PATHS } from './redact.js';

function capture(options: pino.LoggerOptions = {}) {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString());
      done();
    },
  });
  const logger = pino(
    { redact: { paths: REDACT_PATHS, censor: '[redacted]' }, ...options },
    stream,
  );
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

  it('redacts order secrets: access token, phone verification token, Idempotency-Key', () => {
    const { logger, output } = capture();
    logger.warn({
      idempotencyKey: 'S3cr3t-idem-1',
      accessToken: 'S3cr3t-access-1',
      body: { phoneVerificationToken: 'S3cr3t-pv-1', captchaToken: 'S3cr3t-cap-1' },
      result: { order: { accessToken: 'S3cr3t-access-2' } },
      claim: { claimId: 'S3cr3t-claim-1', token: 'S3cr3t-pv-2' },
      orderNumber: 'PS-KEPT',
    });
    const text = output();
    for (const secret of [
      'S3cr3t-idem-1',
      'S3cr3t-access-1',
      'S3cr3t-access-2',
      'S3cr3t-pv-1',
      'S3cr3t-pv-2',
      'S3cr3t-cap-1',
      'S3cr3t-claim-1',
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('PS-KEPT');
  });

  it('redacts admin login secrets: password, TOTP code, recovery codes, temp password', () => {
    const { logger, output } = capture();
    logger.warn({
      body: { email: 'S3cr3t-mail@x.test', password: 'S3cr3t-pw-1', code: '918273' },
      reauth: { password: 'S3cr3t-pw-2', recoveryCode: 'S3CR-ETRC-0001-AAAA' },
      result: { recoveryCodes: ['S3CR-ETRC-0002-BBBB'], temporaryPassword: 'S3cr3t-tmp-1' },
      enroll: { secret: 'S3CR3TBASE32', otpauthUri: 'otpauth://totp/x?secret=S3CR3TBASE33' },
      action: 'admin.login',
    });
    const text = output();
    for (const secret of [
      'S3cr3t-mail',
      'S3cr3t-pw-1',
      'S3cr3t-pw-2',
      '918273',
      'S3CR-ETRC-0001-AAAA',
      'S3CR-ETRC-0002-BBBB',
      'S3cr3t-tmp-1',
      'S3CR3TBASE32',
      'S3CR3TBASE33',
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('admin.login');
  });

  it('HTTP request lines carry no headers or body (Idempotency-Key, tokens)', () => {
    const { logger, output } = capture({ serializers: HTTP_SERIALIZERS });
    logger.info({
      req: {
        id: 'req-1',
        method: 'POST',
        url: '/api/v1/orders',
        headers: { 'idempotency-key': 'S3cr3t-idem-2', 'x-csrf-token': 'S3cr3t-csrf-2' },
        body: { accessToken: 'S3cr3t-access-3', phoneVerificationToken: 'S3cr3t-pv-3' },
      },
      res: { statusCode: 201, headers: { 'set-cookie': 'ps_session=S3cr3t-cookie' } },
    });
    const text = output();
    for (const secret of [
      'S3cr3t-idem-2',
      'S3cr3t-csrf-2',
      'S3cr3t-access-3',
      'S3cr3t-pv-3',
      'S3cr3t-cookie',
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('/api/v1/orders');
    expect(text).toContain('201');
  });

  it('redacts the Idempotency-Key header even where headers do get logged', () => {
    const { logger, output } = capture(); // no serializers: the redact paths alone must hide it
    logger.info({ req: { headers: { 'idempotency-key': 'S3cr3t-idem-3', accept: 'json' } } });
    expect(output()).not.toContain('S3cr3t-idem-3');
    expect(output()).toContain('[redacted]');
  });
});

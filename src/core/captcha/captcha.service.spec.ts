import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../config/env.js';
import { CaptchaService } from './captcha.service.js';

const service = (provider: 'none' | 'turnstile') =>
  new CaptchaService({ CAPTCHA_PROVIDER: provider, TURNSTILE_SECRET_KEY: 'secret' } as Env);

const reply = (body: unknown) =>
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body)));

describe('CaptchaService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('requires a token with every provider', async () => {
    await expect(service('none').verify(undefined, '1.2.3.4')).rejects.toMatchObject({
      code: 'CAPTCHA_REQUIRED',
      message: 'Please complete the human verification.',
    });
    await expect(service('none').verify('  ', '1.2.3.4')).rejects.toMatchObject({
      code: 'CAPTCHA_REQUIRED',
    });
    await expect(service('none').verify('anything', '1.2.3.4')).resolves.toBeUndefined();
  });

  it('turnstile: success passes; a rejection or an outage fails closed', async () => {
    const fetch = reply({ success: true });
    await expect(service('turnstile').verify('token', '1.2.3.4')).resolves.toBeUndefined();
    const body = fetch.mock.calls[0]![1]!.body as URLSearchParams;
    expect(body.get('secret')).toBe('secret');
    expect(body.get('remoteip')).toBe('1.2.3.4');

    vi.restoreAllMocks();
    reply({ success: false, 'error-codes': ['timeout-or-duplicate'] });
    await expect(service('turnstile').verify('token', '1.2.3.4')).rejects.toMatchObject({
      status: 400,
      code: 'CAPTCHA_REQUIRED',
      message: 'Verification failed, try again',
    });

    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));
    await expect(service('turnstile').verify('token', '1.2.3.4')).rejects.toMatchObject({
      message: 'Verification failed, try again',
    });
  });

  it('verifyWhenEnforced: skipped with none (token optional), full check with turnstile', async () => {
    const fetch = reply({ success: true });
    await expect(service('none').verifyWhenEnforced(undefined, '1.2.3.4')).resolves.toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    await expect(
      service('turnstile').verifyWhenEnforced(undefined, '1.2.3.4'),
    ).rejects.toMatchObject({
      code: 'CAPTCHA_REQUIRED',
      message: 'Please complete the human verification.',
    });
    await expect(
      service('turnstile').verifyWhenEnforced('token', '1.2.3.4'),
    ).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

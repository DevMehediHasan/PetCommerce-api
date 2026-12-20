import type { Request } from 'express';
import { describe, expect, it } from 'vitest';

import { isTrustedInternalRequest } from './internal-request.js';

const KEY = 'k'.repeat(40);

function fakeRequest(header: string | undefined, peer: string, trusted: string[]): Request {
  return {
    headers: header === undefined ? {} : { 'x-internal-key': header },
    socket: { remoteAddress: peer },
    app: { get: () => (address: string) => trusted.includes(address) },
  } as unknown as Request;
}

describe('isTrustedInternalRequest', () => {
  it('needs both the key and a trusted peer', () => {
    expect(isTrustedInternalRequest(fakeRequest(KEY, '127.0.0.1', ['127.0.0.1']), KEY)).toBe(true);
    expect(isTrustedInternalRequest(fakeRequest(KEY, '203.0.113.9', ['127.0.0.1']), KEY)).toBe(
      false,
    );
    expect(isTrustedInternalRequest(fakeRequest(`${KEY}x`, '127.0.0.1', ['127.0.0.1']), KEY)).toBe(
      false,
    );
    expect(isTrustedInternalRequest(fakeRequest(undefined, '127.0.0.1', ['127.0.0.1']), KEY)).toBe(
      false,
    );
  });
});

import { describe, expect, it } from 'vitest';

import { canonicalJson, fingerprintOf } from './idempotency.service.js';

describe('canonicalJson / fingerprintOf', () => {
  it('ignores key order and undefined values, keeps array order', () => {
    const a = { b: 1, a: { y: [2, 1], x: 'z' }, skip: undefined };
    const b = { a: { x: 'z', y: [2, 1] }, b: 1 };
    expect(canonicalJson(a)).toBe('{"a":{"x":"z","y":[2,1]},"b":1}');
    expect(fingerprintOf(a)).toBe(fingerprintOf(b));
    expect(fingerprintOf({ y: [1, 2] })).not.toBe(fingerprintOf({ y: [2, 1] }));
  });
});

import { describe, expect, it } from 'vitest';

import { pageRequest } from './pagination.js';

describe('pageRequest (the mock paginate rules)', () => {
  const defaults = { pageSize: 24, maxPageSize: 60 };
  it('defaults, clamps, never rejects', () => {
    expect(pageRequest(undefined, undefined, defaults)).toEqual({
      page: 1,
      pageSize: 24,
      offset: 0,
    });
    expect(pageRequest(0, 500, defaults)).toEqual({ page: 1, pageSize: 60, offset: 0 });
    expect(pageRequest(3, 0, defaults)).toEqual({ page: 3, pageSize: 1, offset: 2 });
    expect(pageRequest(2, 10, defaults)).toEqual({ page: 2, pageSize: 10, offset: 10 });
  });
});

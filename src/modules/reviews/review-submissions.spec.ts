import { describe, expect, it } from 'vitest';

import { reviewAuthorName } from './review-submissions.service.js';

describe('reviewAuthorName', () => {
  it('first name + last initial; single names as they are', () => {
    expect(reviewAuthorName('Rakib Hasan')).toBe('Rakib H.');
    expect(reviewAuthorName('  Md  Nusrat   jahan ')).toBe('Md J.');
    expect(reviewAuthorName('Tanvir')).toBe('Tanvir');
    expect(reviewAuthorName('রাকিব হাসান')).toBe('রাকিব হ.');
  });
});

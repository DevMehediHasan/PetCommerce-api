// Copied from the frontend repo (src/types/support.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

/** POST /contact */
export interface ContactMessageRequest {
  name: string;
  /** Normalized BD mobile number, or omitted when the customer prefers email. */
  phone?: string;
  email?: string;
  subject: ContactSubject;
  message: string;
  captchaToken?: string;
}

export type ContactSubject = 'order' | 'product' | 'delivery' | 'return' | 'partnership' | 'other';

export interface ContactMessageResult {
  /** Reference the customer can quote, e.g. "CS-4F7K2Q". */
  ticketId: string;
}

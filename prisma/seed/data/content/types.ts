// Copied from the frontend repo (src/content/types.ts) for the pages/FAQ seed.
// Keep in sync by hand when the frontend content changes. Seed data only.

/**
 * Structured page content. Lives in src/content/ (not in components) so text changes don't touch
 * UI code, and so the same shape can later come from the admin panel / a CMS.
 *
 * Inline text supports two tiny markers, rendered by <ContentBlocks>:
 *   **bold**  and  [label](/internal-path | https://… | mailto:… | tel:…)
 * No HTML: content is plain text, so nothing needs sanitizing.
 */
export type ContentBlock =
  | { type: 'p'; text: string }
  | { type: 'h2'; text: string }
  | { type: 'h3'; text: string }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | { type: 'note'; text: string };

export interface StaticPage {
  /** URL path, e.g. "/shipping-policy". */
  path: string;
  title: string;
  /** Meta description. */
  description: string;
  /** Short intro under the title. */
  intro?: string;
  /** Legal template text: shows the "review before launch" banner in development. */
  isLegalTemplate?: boolean;
  /** yyyy-mm-dd, shown as "Last updated". */
  updatedAt?: string;
  blocks: ContentBlock[];
}

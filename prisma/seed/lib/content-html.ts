import type { ContentBlock } from '../data/content/types.js';

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);
}

/** Same link targets the frontend's <ContentBlocks> allows. */
const SAFE_HREF = /^(\/(?!\/)|https:\/\/|mailto:|tel:)/;

/**
 * The frontend's inline markers (**bold**, [label](href)) → HTML. Text is escaped first, so the
 * output contains no HTML except the tags produced here.
 */
export function inlineToHtml(text: string): string {
  return escapeHtml(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, label: string, href: string) => {
      const raw = href.replace(/&amp;/g, '&');
      return SAFE_HREF.test(raw) ? `<a href="${href}">${label}</a>` : label;
    });
}

/** Static page blocks (frontend src/content) → sanitized HTML for pages.content_html. */
export function blocksToHtml(blocks: readonly ContentBlock[], intro?: string): string {
  const parts = intro ? [`<p class="intro">${inlineToHtml(intro)}</p>`] : [];
  for (const block of blocks) {
    switch (block.type) {
      case 'p':
      case 'h2':
      case 'h3':
        parts.push(`<${block.type}>${inlineToHtml(block.text)}</${block.type}>`);
        break;
      case 'note':
        parts.push(`<aside class="note">${inlineToHtml(block.text)}</aside>`);
        break;
      case 'ul':
      case 'ol':
        parts.push(
          `<${block.type}>${block.items.map((item) => `<li>${inlineToHtml(item)}</li>`).join('')}</${block.type}>`,
        );
        break;
    }
  }
  return parts.join('\n');
}

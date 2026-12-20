import { Injectable } from '@nestjs/common';

import { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

/**
 * How a search term restricts and ranks products, as SQL over `products p`. The catalog module
 * builds listings, facets and suggestions on top of it; a later Meilisearch implementation can
 * return an id-list predicate instead.
 */
export interface SearchPlan {
  /** Boolean predicate on `p`. */
  where: Prisma.Sql;
  /** Relevance (higher first) for sort=relevance. */
  score: Prisma.Sql;
  mode: 'prefix' | 'fuzzy';
}

export abstract class SearchService {
  /** null when the term has no searchable words. */
  abstract plan(term: string): Promise<SearchPlan | null>;
}

/** Lowercased whitespace-separated words (the frontend mock's searchTerms()). */
export function searchTerms(term: string | undefined): string[] {
  return (term ?? '').toLowerCase().split(/\s+/).filter(Boolean);
}

/** Typo fallback only for terms at least this long. */
export const FUZZY_MIN_LENGTH = 3;
/** pg_trgm word_similarity() needed for a fuzzy match ("royl" → "Royal" 0.6; 0.3 let "rope" in). */
export const FUZZY_THRESHOLD = 0.5;

/**
 * PostgreSQL full-text search on products.search_vector ('simple' config, so Bangla and English
 * are matched as written; name + brand + category names + tags). Every word of the term must
 * match as a word prefix ("roy can" finds "Royal Canin"). When nothing in the shop matches and
 * the term is long enough, it falls back to trigram similarity on the name (typos: "royl").
 */
@Injectable()
export class PgSearchService extends SearchService {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async plan(term: string): Promise<SearchPlan | null> {
    const terms = searchTerms(term);
    if (!terms.length) return null;
    const text = terms.join(' ');

    // The term goes through the same parser as the documents; each lexeme becomes a prefix.
    const tsquery = Prisma.sql`(SELECT to_tsquery('simple',
        string_agg(quote_literal(lexeme) || ':*', ' & '))
      FROM unnest(to_tsvector('simple', ${text})))`;

    const [{ hit }] = await this.prisma.$queryRaw<[{ hit: boolean }]>`
      SELECT EXISTS (
        SELECT 1 FROM products p
        WHERE p.status = 'active' AND p.deleted_at IS NULL AND p.search_vector @@ ${tsquery}
      ) AS hit`;

    if (hit || text.length < FUZZY_MIN_LENGTH) {
      return {
        mode: 'prefix',
        where: Prisma.sql`(p.search_vector @@ ${tsquery})`,
        // The mock's score per word: name starts with it 3, name contains it 2, else 1.
        score: Prisma.sql`(SELECT sum(CASE
            WHEN starts_with(lower(p.name), t) THEN 3
            WHEN strpos(lower(p.name), t) > 0 THEN 2
            ELSE 1 END)
          FROM unnest(${terms}::text[]) AS t)`,
      };
    }
    return {
      mode: 'fuzzy',
      where: Prisma.sql`(word_similarity(${text}, p.name) > ${FUZZY_THRESHOLD})`,
      score: Prisma.sql`word_similarity(${text}, p.name)`,
    };
  }
}

import type { Paginated } from '../../contract/types/index.js';

export interface PageRequest {
  page: number;
  pageSize: number;
  offset: number;
}

/**
 * Page/pageSize like the frontend mock's paginate(): page < 1 becomes 1, pageSize is clamped to
 * [1, maxPageSize] (never rejected), missing values use the endpoint's defaults.
 */
export function pageRequest(
  page: number | undefined,
  pageSize: number | undefined,
  defaults: { pageSize: number; maxPageSize: number },
): PageRequest {
  const size = Math.min(
    Math.max(1, Math.floor(pageSize ?? defaults.pageSize)),
    defaults.maxPageSize,
  );
  const current = Math.max(1, Math.floor(page ?? 1));
  return { page: current, pageSize: size, offset: (current - 1) * size };
}

export function paginated<T>(items: T[], total: number, request: PageRequest): Paginated<T> {
  return { items, page: request.page, pageSize: request.pageSize, total };
}

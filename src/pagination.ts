import * as z from "zod";

/** One page of a list endpoint's answer. */
export type Page<T> = { items: T[]; total: number; page: number; pageCount: number };

export type PaginateInput = {
  /** How many rows match, from the count query that runs first. */
  total: number;
  /** The page asked for (`page` from {@link pageQuery}). */
  page: number;
  pageSize: number;
};

/** The page to answer with, and the `OFFSET` and `LIMIT` that fetch it. */
export type Pagination = { page: number; pageCount: number; offset: number; limit: number };

/**
 * The `page` and `pageSize` query fields of a list endpoint, to spread into its `z.strictObject` query schema:
 * `validate({ query: z.strictObject({ ...pageQuery(48), q: … }) })`. Both arrive as strings and are coerced. `page`
 * defaults to 1 and `pageSize` to 12; a `pageSize` above `maxPageSize` (48 for shoppers, 200 for admin lists), like
 * any value that isn't a positive integer, is a 400 `validation_failed`.
 */
export const pageQuery = (maxPageSize: 48 | 200) => ({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(maxPageSize).default(12),
});

/**
 * `pageCount` is `max(1, ceil(total / pageSize))`, so an empty list still has its one (empty) page, and `page` is
 * clamped to it: a page past the end answers the last page and says so, rather than an empty one.
 */
export function paginate({ total, page, pageSize }: PaginateInput): Pagination {
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const clamped = Math.min(page, pageCount);
  return { page: clamped, pageCount, offset: (clamped - 1) * pageSize, limit: pageSize };
}

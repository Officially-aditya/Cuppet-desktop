/**
 * Paginate an array. `page` is 1-based.
 * Returns { items, page, pageSize, totalPages, hasNext }.
 * An empty array has exactly one (empty) page.
 */
export function paginate(items, page = 1, pageSize = 10) {
  if (!Number.isInteger(page) || page < 1) throw new RangeError('page must be a positive integer');
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new RangeError('pageSize must be a positive integer');
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const start = (page - 1) * pageSize;
  const slice = items.slice(start, start + pageSize);
  return { items: slice, page, pageSize, totalPages, hasNext: page < totalPages };
}

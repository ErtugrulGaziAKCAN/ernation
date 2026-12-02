import { MAX_PAGE_SIZE } from '@ernation/shared';
import { ApiError, type QueryBody } from '../src/api';

/**
 * The server's page cap in a test server (worker query.ts `pagingOf`, round 4 C1): a page over
 * MAX_PAGE_SIZE rows is refused with 400 invalid_request, as the Worker does, unless it is a
 * calendar's `range` or an `ids` read.
 */
export function enforcePageCap(body: QueryBody): void {
  if (body.ids || body.range) return;
  if ((body.page_size ?? MAX_PAGE_SIZE) > MAX_PAGE_SIZE) throw new ApiError(400, 'Geçersiz istek.', 'invalid_request');
}

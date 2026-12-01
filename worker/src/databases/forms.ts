import { checkFormAnswers, defaultForm, isObj, normalizeStoredViews, randomId } from '@ernation/shared';
import { rankOf } from '../acl/acl';
import type { DbCache } from './cache';
import { refuse, type DbResult } from './result';
import { createRows, EDIT_CONTENT, stop, type Refs, type RowInput, type RowsCtx } from './rows';
import type { Caller } from './stub';

// Form submissions (spec §7, Plan 5 Task 8, F11), inside the Workspace DO's lock: one new row from
// a form view's answers, through createRows' value path. Anyone who can see the database may answer
// (Notion's internal forms): `view` is enough, checked when read and again by the write's SQL guard.
// Below `edit_content` an answer picks existing options only; a person must be one the submitter
// may list (P4-R65/66); a relation target they cannot see reads as an unknown one (P5-R49). The
// answer holds the new row's id alone, so a submission shows nothing of other rows. The DO counts
// each person's submissions (FORMS_PER_MINUTE, FORMS_PER_HOUR) with the D1 rows each wrote
// (FORM_ROWS_PER_HOUR, P5-R69); one submission changes at most FORM_MAX_LINKED_ROWS other rows
// (two-way relation partners), and adds options to a locked database never.

const VIEW = rankOf('view');
/** Submissions one person may make in a minute, and in an hour (429 form_rate_limited, F11). */
export const FORMS_PER_MINUTE = 20;
export const FORMS_PER_HOUR = 200;
/** D1 rows one person's submissions may write in an hour (P5-R69): 200 ordinary ones write ~2,200. */
export const FORM_ROWS_PER_HOUR = 2_500;
/** Other rows one submission may change (two-way relation partners, P5-R69): ~11 + 25 × 7 rows written at most. */
export const FORM_MAX_LINKED_ROWS = 25;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/**
 * When someone whose submissions of the last hour (`log`, ascending, with the D1 rows each wrote)
 * may submit again: null now; else the moment enough of them have left the minute, and the hour
 * holds fewer than FORMS_PER_HOUR of them writing fewer than `rowsPerHour` rows (as the duplicate
 * budget counts, P5-R69).
 */
export function formFreeAt(log: { at: number; rows: number }[], now: number, rowsPerHour = FORM_ROWS_PER_HOUR): number | null {
  const lastMinute = log.filter((e) => e.at > now - MINUTE_MS);
  const waits: number[] = [];
  if (lastMinute.length >= FORMS_PER_MINUTE) waits.push(lastMinute[lastMinute.length - FORMS_PER_MINUTE]!.at + MINUTE_MS);
  let rows = log.reduce((n, e) => n + e.rows, 0);
  if (log.length >= FORMS_PER_HOUR || rows >= rowsPerHour) {
    // The first entry whose leaving brings both under their limits.
    let free = now + HOUR_MS;
    for (let i = 0; i < log.length; i++) {
      rows -= log[i]!.rows;
      if (log.length - i - 1 < FORMS_PER_HOUR && rows < rowsPerHour) {
        free = log[i]!.at + HOUR_MS;
        break;
      }
    }
    waits.push(free);
  }
  return waits.length ? Math.max(...waits) : null;
}

/** The row a form view's answers make: the view must be a form of the database, the answers pass its check. */
function formRow(ctx: RowsCtx, db: DbCache, viewId: string, answers: Record<string, unknown>, refs: Refs, rank: number): RowInput {
  const found = db.views.find((v) => isObj(v) && v.id === viewId);
  // A stored view reads as the current schema has it (a question on a property gone since leaves the form).
  const view = found === undefined ? undefined : normalizeStoredViews(db.schema, [found], ctx.computer.formulaTypes(db.id))[0];
  if (!view) return stop(refuse(404, 'view_not_found'));
  if (view.type !== 'form') return stop(refuse(400, 'not_a_form'));
  const checked = checkFormAnswers(view.form ?? defaultForm(db.schema), db.schema, answers, {
    newId: randomId,
    isUser: (id) => refs.users.has(id),
    canAddOptions: rank >= EDIT_CONTENT,
  });
  if (!checked.ok) return stop(refuse(400, checked.code, checked.params));
  return { title: checked.title, values: checked.values };
}

/**
 * POST /api/databases/:id/forms/:viewId/responses: `answers` (property id → value; 'title' is the
 * title) of form view `viewId` as a new row of `dbId` at the end, `created_by` the submitter →
 * `{ row: { id } }`. 404 page_not_found when the database is hidden, gone or in the trash (before
 * anything about the view), 404 view_not_found, 400 not_a_form, then the answers' refusals.
 */
export function submitForm(ctx: RowsCtx, by: Caller, dbId: string, viewId: string, answers: unknown): Promise<DbResult<string>> {
  if (!isObj(answers)) return Promise.resolve(refuse(400, 'invalid_request'));
  return createRows(ctx, by, dbId, [{ values: answers }], {
    form: { minRank: VIEW, maxLinked: FORM_MAX_LINKED_ROWS, row: (db, refs, rank) => formRow(ctx, db, viewId, answers, refs, rank) },
  });
}

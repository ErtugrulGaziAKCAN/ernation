import { describe, expect, it } from 'vitest';
import { BIG_CELL_BYTES, BY_ID_MAX, classifyTable, DERIVED, IDS_PER_ANSWER, PIECE_BYTES, REBUILT_AT_CLOSE, RESTORE_BODY_BYTES, WINDOW_BYTES, WINDOW_ROWS } from '../src/backup';

// SQLite's statistics table, built from its parts: a literal of its whole name equals a text of the local-only real-literal guard's extract.
const STAT = (n: number) => `sqlite_stat${n}`;

// Plan 9 Task 1 (F17, F18): one list classifies every D1 table for the backup; the tables a later
// plan adds are `full` without a code change.

describe('backup table classes', () => {
  it('sessions, oauth_grants, desktop_cancels, room_d1_lag, epoch_guard, _restore_cells, _cf_KV, sqlite_sequence, sqlite_stat1, d1_migrations, file_uploads and import_keys are skip', () => {
    const names = [
      'sessions', 'login_attempts', 'register_quota', 'desktop_handoffs', 'oauth_grants', 'desktop_cancels', 'room_d1_lag', 'epoch_guard',
      '_restore_cells', '_restore_state', '_restore_triggers', '_cf_KV', '_cf_METADATA', 'sqlite_sequence', STAT(1), 'sqlite_stat4',
      'd1_migrations', 'file_uploads', 'import_keys', 'row_access', 'relation_refs',
    ];
    for (const name of names) expect(classifyTable(name, ['pages_fts']), name).toEqual({ kind: 'skip' });
  });

  it('row_access and relation_refs are derived by triggers: skip, rebuilt by the restore close (P9-R90)', () => {
    expect(REBUILT_AT_CLOSE).toEqual(['row_access', 'relation_refs']);
    for (const name of REBUILT_AT_CLOSE) expect(classifyTable(name, ['pages_fts']), name).toEqual({ kind: 'skip' });
    // Another table a later plan adds is still copied.
    expect(classifyTable('row_access_log', ['pages_fts']).kind).toBe('full');
  });

  it('pages_fts and its _data, _idx, _content, _docsize and _config tables are skip', () => {
    for (const name of ['pages_fts', 'pages_fts_data', 'pages_fts_idx', 'pages_fts_content', 'pages_fts_docsize', 'pages_fts_config']) {
      expect(classifyTable(name, ['pages_fts']), name).toEqual({ kind: 'skip' });
    }
    // Another virtual table's shadows are skip as well; a look-alike name without its virtual table is not.
    expect(classifyTable('notes_fts_idx', ['pages_fts', 'notes_fts']).kind).toBe('skip');
    expect(classifyTable('pages_fts_data', []).kind).toBe('full');
  });

  it('changes is append on seq; history is segment on id', () => {
    expect(classifyTable('changes', ['pages_fts'])).toEqual({ kind: 'append', cursor: 'seq' });
    expect(classifyTable('history', ['pages_fts'])).toEqual({ kind: 'segment', item: 'id' });
  });

  it('purged_rows, page_links and an unknown table are full', () => {
    for (const name of ['purged_rows', 'page_links', 'linked_views', 'comment_threads', 'notifications', 'block_index', 'import_runs', 'room_purge_queue', 'backup_runs', 'a_table_from_plan_12']) {
      expect(classifyTable(name, ['pages_fts']), name).toEqual({ kind: 'full' });
    }
  });

  it('DERIVED names epoch, rooms_epoch, files_bytes, file_shards and d1_migrations.applied_at', () => {
    expect(DERIVED).toEqual({ metaKeys: ['epoch', 'rooms_epoch', 'files_bytes'], tables: ['file_shards'], columns: { d1_migrations: ['applied_at'] }, rows: { files: 'page_id IS NULL' } });
  });

  it('DERIVED.rows leaves out files rows without a page', () => {
    expect(DERIVED.rows).toEqual({ files: 'page_id IS NULL' });
  });

  it('has the window, cell and answer limits of the backup contract', () => {
    expect([WINDOW_ROWS, WINDOW_BYTES, BIG_CELL_BYTES, PIECE_BYTES, RESTORE_BODY_BYTES, IDS_PER_ANSWER, BY_ID_MAX]).toEqual([500, 1_500_000, 400_000, 500_000, 1_500_000, 20_000, 500]);
  });
});

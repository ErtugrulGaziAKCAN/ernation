import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Manifest, SegmentItem } from '@ernation/shared/backup';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compactPlan } from '../src/compact';
import { nightly, type NightlyContext } from '../src/nightly';
import { keptManifests, prunePlan } from '../src/retention';
import { GitHubReleaseStore } from '../src/store/github';
import { Target } from '../src/target';
import { describeAge, testKeyPair } from './helpers/age';
import { manifestOf, night, nightly as nights, part, writeNight } from './helpers/nights';
import { FAKE_REPO, FAKE_TOKEN, FakeGitHub } from './fake-github';
import { FAKE_KEY, FAKE_ORIGIN, FakeTarget } from './fake-target';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (date: string, time = '03:47') => Date.parse(`${date}T${time}:00Z`);
const sorted = (xs: Iterable<string>) => [...xs].sort();

describe('keptManifests', () => {
  it('90 nightly manifests keep 7 + 4 weekly + 6 monthly = at most 17, the newest always', () => {
    const { manifests } = nights('2026-09-05', 90);
    expect(manifests.at(-1)!.id).toBe('gece-2026-12-03');
    const kept = keptManifests(manifests, at('2026-12-03', '09:00'));
    expect(sorted(kept)).toEqual(
      sorted([
        // the 7 newest (Thursday 3 December back to Friday 27 November)
        ...['11-27', '11-28', '11-29', '11-30', '12-01', '12-02', '12-03'].map((d) => `gece-2026-${d}`),
        // the newest of each of the 4 newest ISO weeks (3 Dec and Sunday 29 Nov are already kept)
        'gece-2026-11-22',
        'gece-2026-11-15',
        // the newest of each month (Dec and Nov already kept); the 90 days span 4 months
        'gece-2026-10-31',
        'gece-2026-09-30',
      ]),
    );
    const long = nights('2025-11-01', 400).manifests;
    const keptLong = keptManifests(long, long.at(-1)!.created_at);
    expect(keptLong.size).toBeLessThanOrEqual(17);
    expect(keptLong.has(long.at(-1)!.id)).toBe(true);
    // Six months back: the newest night of the sixth-newest month is kept, the seventh's is not.
    expect(keptLong.has('gece-2026-07-31')).toBe(true);
    expect(keptLong.has('gece-2026-06-30')).toBe(false);
    expect(keptManifests([], Date.now()).size).toBe(0);
  });

  it('ISO weeks cross the year: Thursday 31 Dec 2026 and Sunday 3 Jan 2027 are the same week (2026-W53)', () => {
    const ms = ['2026-12-27', '2026-12-31', '2027-01-03', '2027-01-04', '2027-01-11'].map((d) => manifestOf(d, at(d), []));
    // Fill the 7 newest with later nights so only the weekly rule can keep these.
    const later = nights('2027-02-01', 7).manifests;
    const kept = keptManifests([...ms, ...later], at('2027-02-08'));
    expect(kept.has('gece-2027-01-03')).toBe(true); // newest of 2026-W53
    expect(kept.has('gece-2026-12-31')).toBe(true); // newest of December (monthly), not of its week
    expect(kept.has('gece-2026-12-27')).toBe(false); // 2026-W52, the 5th newest week (W05, W02, W01, W53 before it)
    expect(kept.has('gece-2027-01-04')).toBe(true); // newest of 2027-W01
    expect(kept.has('gece-2027-01-11')).toBe(true); // newest of 2027-W02 and of January
  });
});

describe('prunePlan', () => {
  const tags = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `2026-11-${String(from + i).padStart(2, '0')}`);

  it('a parca set referenced only by a dropped manifest is deleted', () => {
    // 16–25 November: the first night's part is carried by every later night.
    const first = night('2026-11-16', at('2026-11-16'));
    const rest = tags(17, 25).map((t) => night(t, at(t), { carried: first.parts }));
    const sets = [first, ...rest].flatMap((n) => n.sets);
    const manifests = [first, ...rest].map((n) => n.manifest!);
    const plan = prunePlan(sets, manifests, at('2026-11-25', '05:00'), manifests.at(-1)!);
    expect(plan.refused).toBeNull();
    // Kept: 19–25 (7 newest; Sunday the 22nd is its week's newest, the 25th the month's). Dropped: 16–18.
    // parca-16 is still named by every kept night; parca-17 and -18 only by their dropped nights.
    expect(sorted(plan.deleteSets)).toEqual(sorted(['gece-2026-11-16', 'gece-2026-11-17', 'gece-2026-11-18', 'parca-2026-11-17', 'parca-2026-11-18']));
    expect(plan.deleteAssets).toEqual([]);
    // gece sets go first, oldest first, then the parca sets.
    expect(plan.deleteSets.slice(0, 3)).toEqual(['gece-2026-11-16', 'gece-2026-11-17', 'gece-2026-11-18']);
  });

  it('a parca set without a manifest is kept for 48 h then deleted', () => {
    const n = tags(20, 25).map((t) => night(t, at(t)));
    // A night killed after its parts were uploaded: a parca set, no gece set. Its upload time is the one
    // the tool wrote into its name (the end of 25 November at the latest), so the grace ends 28 November.
    const orphan = { name: 'parca-2026-11-25-2', created_at: at('2026-11-25', '04:10'), assets: [{ name: 'files-2026-11-25-2-1.tar.age', bytes: 5 }] };
    const sets = [...n.flatMap((x) => x.sets), orphan];
    const manifests = n.map((x) => x.manifest!);
    expect(prunePlan(sets, manifests, at('2026-11-27', '23:59'), null).deleteSets).toEqual([]);
    expect(prunePlan(sets, manifests, at('2026-11-28', '00:01'), null).deleteSets).toEqual(['parca-2026-11-25-2']);
  });

  it("the grace counts from the date in the set's name, never from the store's created_at", () => {
    const n = tags(20, 25).map((t) => night(t, at(t)));
    // GitHub's release created_at is the target commit's date: weeks old for a set made an hour ago.
    const orphan = { name: 'parca-2026-11-25-2', created_at: at('2026-10-01'), assets: [{ name: 'x.age', bytes: 5 }] };
    const sets = [...n.flatMap((x) => x.sets.map((s) => ({ ...s, created_at: at('2026-10-01') }))), orphan];
    expect(prunePlan(sets, n.map((x) => x.manifest!), at('2026-11-25', '05:00'), null)).toMatchObject({ deleteSets: [], deleteAssets: [], refused: null });
    // A parca set whose name carries no date is never deleted.
    const odd = { name: 'parca-yerel', created_at: 0, assets: [{ name: 'x.age', bytes: 5 }] };
    expect(prunePlan([...sets, odd], n.map((x) => x.manifest!), at('2027-01-01'), null).deleteSets).not.toContain('parca-yerel');
  });

  it('an unreferenced part inside a parca set that is still referenced is deleted after 48 h; the set stays', () => {
    // The 20th's parca set holds its changes part (carried by every later night) and a files part that
    // compaction moved: once the 20th's own manifest is dropped, nothing names the files part.
    const first = night('2026-11-20', at('2026-11-20'), { own: ['changes-1.ndjson.gz.age', 'files-1.tar.age'] });
    const rest = tags(21, 27).map((t) => night(t, at(t), { own: [], carried: [first.parts[0]!] }));
    const sets = [first, ...rest].flatMap((n) => n.sets);
    const manifests = [first, ...rest].map((n) => n.manifest!);
    const plan = prunePlan(sets, manifests, at('2026-11-27', '05:00'), null);
    expect(plan).toMatchObject({ deleteSets: ['gece-2026-11-20'], deleteAssets: [{ set: 'parca-2026-11-20', name: 'files-1.tar.age' }], refused: null });
    // Within 48 h of the set's creation nothing inside it is deleted.
    expect(prunePlan(sets, manifests, at('2026-11-20') + 47 * HOUR, null).deleteAssets).toEqual([]);
  });

  it('prune never deletes any of the newest 7 gece sets', () => {
    // Nine failed nights: gece sets with d1 but no manifest, and no parca sets.
    const n = tags(1, 9).map((t) => night(t, at(t), { own: [], manifest: false }));
    const sets = n.flatMap((x) => x.sets);
    const plan = prunePlan(sets, [], at('2026-11-30'), null);
    expect(plan.deleteSets).toEqual(['gece-2026-11-01', 'gece-2026-11-02']);
    // A gece set whose manifest could not be read hides which parca sets it needs: nothing is deleted.
    const ok = tags(1, 9).map((t) => night(t, at(t)));
    const plan2 = prunePlan(
      ok.flatMap((x) => x.sets),
      ok.slice(0, 2).map((x) => x.manifest!),
      at('2026-11-30'),
      null,
    );
    expect(plan2).toMatchObject({ deleteSets: [], deleteAssets: [], refused: 'prune_manifest_unreadable' });
  });

  it('more than 10 sets to delete are paced: at most 10 a night, oldest gece first, never refused', () => {
    // 1–25 November, kept on the 25th: 19–25, 15 and 8 → 16 gece sets and their 16 parca sets to go.
    let { sets } = nights('2026-11-01', 25);
    const { manifests } = nights('2026-11-01', 25);
    const keptNames = (ss: typeof sets) => sorted(ss.map((s) => s.name));
    const nightsDeleted: string[][] = [];
    for (let night = 0; night < 6; night++) {
      const live = manifests.filter((m) => sets.some((s) => s.name === m.id));
      const plan = prunePlan(sets, live, at('2026-11-25', '05:00') + night * DAY, { ...manifests.at(-1)!, store_nights: live.map((m) => m.id) });
      expect(plan.refused).toBeNull();
      expect(plan.deleteSets.length).toBeLessThanOrEqual(10);
      // A set is deleted only once no remaining night names it: never a part a gece set left tonight still needs.
      const staying = live.filter((m) => !plan.deleteSets.includes(m.id));
      for (const set of plan.deleteSets) for (const m of staying) expect(m.file_parts.map((p) => p.set)).not.toContain(set);
      nightsDeleted.push(plan.deleteSets);
      sets = sets.filter((s) => !plan.deleteSets.includes(s.name));
    }
    expect(nightsDeleted.map((d) => d.length)).toEqual([10, 10, 10, 2, 0, 0]);
    expect(nightsDeleted[0]).toEqual(tags(1, 14).filter((t) => t !== '2026-11-08').slice(0, 10).map((t) => `gece-${t}`));
    expect(keptNames(sets)).toEqual(sorted(['08', '15', '19', '20', '21', '22', '23', '24', '25'].flatMap((d) => [`gece-2026-11-${d}`, `parca-2026-11-${d}`])));
  });

  it('a set a remaining night still names is never deleted: the plan is refused prune_still_referenced', () => {
    // A (malformed) night that names a part inside a dropped gece set.
    const first = night('2026-11-16', at('2026-11-16'));
    const rest = tags(17, 25).map((t, i) => night(t, at(t), { carried: i === 8 ? [part('gece-2026-11-16', 'd1.tar.gz.age')] : [] }));
    const all = [first, ...rest];
    const plan = prunePlan(all.flatMap((n) => n.sets), all.map((n) => n.manifest!), at('2026-11-25', '05:00'), null);
    expect(plan).toMatchObject({ deleteSets: [], deleteAssets: [], refused: 'prune_still_referenced' });
  });

  describe('a listing that misses something (P9-R82)', () => {
    // 16–25 November; the 16th's part is carried by every later night. On the 25th, 19–25 are kept.
    const build = () => {
      const first = night('2026-11-16', at('2026-11-16'));
      const rest = tags(17, 25).map((t) => night(t, at(t), { carried: first.parts }));
      const all = [first, ...rest];
      const manifests = all.map((n) => n.manifest!);
      // The previous run (the 25th) recorded every night it saw.
      const previous: Manifest = { ...manifests.at(-1)!, store_nights: manifests.slice(0, -1).map((m) => m.id) };
      return { sets: all.flatMap((n) => n.sets), manifests: [...manifests.slice(0, -1), previous], previous };
    };
    const NOW = at('2026-11-26', '03:50');

    it('a kept night missing from the listing refuses every delete and is carried in the nights recorded', () => {
      const { sets, manifests, previous } = build();
      const listing = sets.filter((s) => s.name !== 'gece-2026-11-22');
      const plan = prunePlan(listing, manifests.filter((m) => m.id !== 'gece-2026-11-22'), NOW, previous);
      expect(plan).toMatchObject({ deleteSets: [], deleteAssets: [], refused: 'prune_listing_incomplete' });
      expect(plan.nights).toContain('gece-2026-11-22');
      // Without the refusal its parca set would have looked unnamed: it is now named by nobody listed.
      expect(prunePlan(listing, manifests.filter((m) => m.id !== 'gece-2026-11-22'), NOW, null).deleteSets).toContain('parca-2026-11-22');
    });

    it("a part a kept night names that is missing from the listing refuses every delete", () => {
      const { sets, manifests, previous } = build();
      expect(prunePlan(sets.filter((s) => s.name !== 'parca-2026-11-16'), manifests, NOW, previous)).toMatchObject({ refused: 'prune_listing_incomplete', deleteSets: [] });
      // One asset left out of a listed set is enough.
      const partial = sets.map((s) => (s.name === 'gece-2026-11-24' ? { ...s, assets: s.assets.filter((a) => a.name !== 'd1.tar.gz.age') } : s));
      expect(prunePlan(partial, manifests, NOW, previous).refused).toBe('prune_listing_incomplete');
    });

    it('a missing night retention drops anyway (an owner prune, a night that crashed after pruning) does not refuse', () => {
      const { sets, manifests, previous } = build();
      // The 16th–18th are not kept; an owner prune deleted the 17th and its parca set before tonight.
      const listing = sets.filter((s) => s.name !== 'gece-2026-11-17' && s.name !== 'parca-2026-11-17');
      const plan = prunePlan(listing, manifests.filter((m) => m.id !== 'gece-2026-11-17'), NOW, previous);
      expect(plan.refused).toBeNull();
      // 19–25 are the 7 newest; the 16th's parca set is still carried by them.
      expect(plan.deleteSets).toEqual(['gece-2026-11-16', 'gece-2026-11-18', 'parca-2026-11-18']);
      expect(plan.nights).not.toContain('gece-2026-11-17');
      expect(plan.nights).not.toContain('gece-2026-11-16');
      expect(plan.nights).toContain('gece-2026-11-20');
    });

    it('a night a direct lookup found that the listing missed refuses every delete', () => {
      const { sets, manifests, previous } = build();
      const plan = prunePlan(sets, manifests, NOW, previous, { unlisted: ['gece-2026-11-26'] });
      expect(plan).toMatchObject({ refused: 'prune_listing_incomplete', deleteSets: [], deleteAssets: [] });
      expect(plan.nights).toContain('gece-2026-11-26');
    });
  });
});

describe('compactPlan', () => {
  const NOW = at('2026-12-02');
  const fileParts = (m: Manifest, files: [string, number, string][]) => ({ ...m, files: files.map(([id, size, p]) => ({ id, page_id: 'p', size, sha256: '0'.repeat(64), part: p })) });

  it('names a files part older than 30 days with less than half its bytes still referenced', () => {
    const old = { ...part('parca-2026-10-23', 'files-2026-10-23-1.tar.age', 900), total_bytes: 1_000 };
    const young = { ...part('parca-2026-11-10', 'files-2026-11-10-1.tar.age', 900), total_bytes: 1_000 };
    const half = { ...part('parca-2026-10-20', 'files-2026-10-20-1.tar.age', 900), total_bytes: 1_000 };
    const m = fileParts(manifestOf('2026-12-01', at('2026-12-01'), [old, young, half]), [
      ['a', 300, old.name],
      ['b', 100, young.name],
      ['c', 500, half.name],
    ]);
    expect(compactPlan(m, NOW)).toEqual([old.name]);
    // Tonight's live files decide when known: a file deleted since the manifest no longer counts.
    expect(compactPlan(m, NOW, { files: new Set(['a', 'b']), items: new Map() })).toEqual([old.name, half.name]);
  });

  it('a segment part compares live item bytes with its items, not with its NDJSON size', () => {
    const items: SegmentItem[] = [
      ['h1', 1, 100],
      ['h2', 2, 100],
      ['h3', 3, 100],
      ['h4', 4, 100],
    ];
    // NDJSON carries blobs as hex: total_bytes is about twice the items' bytes.
    const p = { ...part('parca-2026-10-01', 'history-2026-10-01-1.ndjson.gz.age'), items, total_bytes: 850 };
    const m: Manifest = { ...manifestOf('2026-12-01', at('2026-12-01'), []), segments: [{ table: 'history', parts: [p] }] };
    const key = (i: SegmentItem) => `${i[0]}\u0000${i[1]}\u0000${i[2]}`;
    const live = (ids: SegmentItem[]) => ({ files: new Set<string>(), items: new Map([['history', new Set(ids.map(key))]]) });
    expect(compactPlan(m, NOW, live(items))).toEqual([]);
    expect(compactPlan(m, NOW, live(items.slice(0, 2)))).toEqual([]);
    expect(compactPlan(m, NOW, live(items.slice(0, 1)))).toEqual([p.name]);
    // Without tonight's ids nothing is known dead.
    expect(compactPlan(m, NOW)).toEqual([]);
  });
});

const TMP_ROOT = fileURLToPath(new URL('../.tmp/', import.meta.url));
const MIGRATIONS = { '0001_init.sql': 'CREATE TABLE pages (rid INTEGER PRIMARY KEY);\n', '0002_pages.sql': 'ALTER TABLE pages ADD COLUMN title TEXT;\n' };

describeAge('retention in the nightly', () => {
  let dir: string;
  let fake: FakeTarget;
  let gh: FakeGitHub;
  let store: GitHubReleaseStore;
  let keys: { identity: string; recipient: string };
  let log: string[];

  const addFile = () => {
    const id = randomUUID();
    const bytes = randomBytes(5_000);
    fake.db.prepare('INSERT INTO files (id, page_id, name, mime, size) VALUES (?, ?, ?, ?, ?)').run(id, 'page-0001', 'x.png', 'image/png', bytes.length);
    fake.files.set(id, bytes);
    return id;
  };

  const ctx = (previous: Manifest | null, now: number, extra: Partial<NightlyContext> = {}): NightlyContext => {
    gh.clock = now;
    return {
      target: new Target(FAKE_ORIGIN, FAKE_KEY, fake.fetch, { sleep: async () => undefined }),
      store,
      recipients: [keys.recipient],
      previous,
      now,
      tmp: join(dir, 'night'),
      repoDir: join(dir, 'repo'),
      log: (line) => void log.push(line),
      ...extra,
    };
  };

  /** Hand-made nights in the fake GitHub, one per day from `first`. */
  const seedNights = async (first: string, days: number) => {
    for (let i = 0; i < days; i++) {
      const t = at(first) + i * DAY;
      gh.clock = t - 6 * 60_000;
      await writeNight(store, dir, new Date(t).toISOString().slice(0, 10), t);
    }
    gh.events.length = 0;
  };

  beforeEach(async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    dir = await mkdtemp(join(TMP_ROOT, 'retention-'));
    keys = await testKeyPair(dir);
    await mkdir(join(dir, 'repo', 'worker', 'migrations'), { recursive: true });
    for (const [name, sql] of Object.entries(MIGRATIONS)) await writeFile(join(dir, 'repo', 'worker', 'migrations', name), sql);
    fake = new FakeTarget();
    for (let i = 1; i <= 3; i++) {
      fake.db.prepare('INSERT INTO pages (rid, id, title, content_md, edited_at) VALUES (?, ?, ?, ?, ?)').run(i, `page-000${i}`, 't', 'b', i);
      fake.db.prepare('INSERT INTO changes (page_id, kind, at) VALUES (?, ?, ?)').run(`page-000${i}`, 'create', i);
    }
    fake.db.prepare('INSERT INTO history (id, page_id, at, snapshot, bytes) VALUES (?, ?, ?, ?, ?)').run('h-001', 'page-0001', 10, randomBytes(100), 100);
    gh = new FakeGitHub();
    store = new GitHubReleaseStore(FAKE_REPO, FAKE_TOKEN, gh.fetch, { sleep: async () => undefined });
    log = [];
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('the manifest is uploaded last', async () => {
    addFile();
    const m = await nightly(ctx(null, at('2026-12-02')));
    const ev = gh.events;
    const lastPart = Math.max(...ev.map((e, i) => (e.startsWith('upload parca-') ? i : -1)));
    expect(lastPart).toBeGreaterThan(0);
    // The gece set (a release) does not exist until every parca asset is up; the manifest is the last upload.
    expect(ev.indexOf(`create ${m.id}`)).toBeGreaterThan(lastPart);
    expect(ev.slice(ev.indexOf(`create ${m.id}`))).toEqual([`create ${m.id}`, `upload ${m.id}/d1.tar.gz.age`, `upload ${m.id}/manifest.json.gz`]);
  });

  it('the nightly prunes before it dumps and records the sets left', async () => {
    // 1–12 November; on 2 December the 6th–12th (7 newest), the 1st (newest of its week) and none else are kept.
    await seedNights('2026-11-01', 12);
    const m = await nightly(ctx(null, at('2026-12-02')));
    const deleted = gh.events.filter((e) => e.startsWith('delete-release ')).map((e) => e.slice('delete-release '.length));
    expect(sorted(deleted)).toEqual(sorted(['02', '03', '04', '05'].flatMap((d) => [`gece-2026-11-${d}`, `parca-2026-11-${d}`])));
    const lastDelete = gh.events.map((e, i) => (e.startsWith('delete-') ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    expect(gh.events.findIndex((e) => e.startsWith('create '))).toBeGreaterThan(lastDelete);
    expect(m.store_sets).toBe(24 - 8);
    // The nights left are recorded: the next run expects them.
    expect(m.store_nights).toEqual(['01', '06', '07', '08', '09', '10', '11', '12'].map((d) => `gece-2026-11-${d}`));
    expect(log).toContain('budandı: gece-2026-11-02');
    expect(fake.reports).toEqual([expect.objectContaining({ ok: true })]);
  });

  it('a prune refusal is logged, the night is still stored, then the run fails and is reported ok false', async () => {
    await seedNights('2026-11-01', 12);
    // An unreadable manifest hides which parts its night needs: nothing is deleted.
    gh.release('gece-2026-11-03')!.assets.find((a) => a.name === 'manifest.json.gz')!.bytes = new TextEncoder().encode('bozuk');
    await expect(nightly(ctx(null, at('2026-12-02')))).rejects.toMatchObject({ code: 'prune_manifest_unreadable', manifest: 'gece-2026-12-02' });
    expect(gh.events.filter((e) => e.startsWith('delete-'))).toEqual([]);
    expect(gh.events.at(-1)).toBe('upload gece-2026-12-02/manifest.json.gz');
    expect(log).toContain('yedek listesi okunamadı: gece-2026-11-03');
    expect(log).toContain('budama reddedildi: prune_manifest_unreadable');
    expect(fake.reports).toEqual([{ kind: 'nightly', ok: false, started_at: at('2026-12-02'), finished_at: expect.any(Number), code: 'prune_manifest_unreadable' }]);
  });

  it('a chain restart that frees 40 sets drains over 4 nights with no refusal', async () => {
    // The parca sets of 40 nights before a changes-chain restart: once the last night naming the old chain
    // is gone, nothing names them.
    for (let i = 0; i < 40; i++) {
      const t = at('2026-09-01') + i * DAY;
      gh.seed(`parca-${new Date(t).toISOString().slice(0, 10)}`, { [`changes-aaaaaaaa-${i + 1}.ndjson.gz.age`]: randomBytes(20) }, t);
    }
    let previous: Manifest | null = null;
    const deletedPerNight: number[] = [];
    for (let n = 0; n < 5; n++) {
      gh.events.length = 0;
      fake.reports.length = 0;
      const m: Manifest = await nightly(ctx(previous, at('2026-12-02') + n * DAY));
      deletedPerNight.push(gh.events.filter((e) => e.startsWith('delete-release parca-2026-')).length);
      expect(fake.reports).toEqual([expect.objectContaining({ ok: true, manifest: m.id })]);
      expect(log).not.toContainEqual(expect.stringContaining('budama reddedildi'));
      previous = m;
    }
    expect(deletedPerNight).toEqual([10, 10, 10, 10, 0]);
    // Only the five new nights are left.
    expect((await store.listSets()).filter((s) => s.name < 'gece-2026-12' || (s.name.startsWith('parca-') && s.name < 'parca-2026-12'))).toEqual([]);
  });

  it('a files part 40 days old with 30 % live bytes is compacted: its live files go to tonight\'s part and the old part is pruned once unreferenced', async () => {
    const ids = Array.from({ length: 10 }, () => addFile());
    const a = await nightly(ctx(null, at('2026-10-23')));
    const oldPart = a.file_parts[0]!;
    expect(oldPart).toMatchObject({ set: 'parca-2026-10-23', name: 'files-2026-10-23-1.tar.age', total_bytes: 50_000 });
    const live = ids.slice(0, 3);
    for (const id of ids.slice(3)) fake.db.prepare('DELETE FROM files WHERE id = ?').run(id);
    fake.asked.length = 0;

    const B = at('2026-12-02');
    const b = await nightly(ctx(a, B, { compact: (m, items) => compactPlan(m, B, items) }));
    expect(b.file_parts.map((p) => `${p.set}/${p.name}`)).toEqual(['parca-2026-12-02/files-2026-12-02-1.tar.age']);
    expect(b.file_parts[0]!.total_bytes).toBe(15_000);
    expect(sorted(b.files.map((f) => f.id))).toEqual(sorted(live));
    expect(new Set(b.files.map((f) => f.part))).toEqual(new Set(['files-2026-12-02-1.tar.age']));
    expect(sorted(fake.asked.filter((p) => p.startsWith('/files/')))).toEqual(sorted(live.map((id) => `/files/${id}`)));
    // The history part (all live) and the changes chain stay where they are.
    expect(b.segments[0]!.parts).toEqual(a.segments[0]!.parts);
    expect(b.appends[0]!.parts).toEqual(a.appends[0]!.parts);

    // While the 23 October night is kept, its files part stays; once it is dropped nothing names that part,
    // and it is deleted from the set, which stays for the parts later nights still carry.
    const sets = await store.listSets();
    const now = B + 3 * DAY;
    expect(prunePlan(sets, [a, b], now, b)).toMatchObject({ deleteSets: [], deleteAssets: [], refused: null });
    const later = sets.filter((s) => s.name !== a.id);
    const plan = prunePlan(later, [b], now, null);
    expect(plan).toMatchObject({ deleteSets: [], deleteAssets: [{ set: oldPart.set, name: oldPart.name }], refused: null });
    await store.deleteAsset(oldPart.set, oldPart.name);
    expect((await store.listSets()).find((s) => s.name === oldPart.set)!.assets.map((x) => x.name).sort()).toEqual(
      [a.appends[0]!.parts[0]!.name, a.segments[0]!.parts[0]!.name].sort(),
    );
  });
});

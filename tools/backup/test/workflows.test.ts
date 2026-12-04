import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const DIR = fileURLToPath(new URL('../workflows/', import.meta.url));
const PUBLIC_REPO = 'ErtugrulGaziAKCAN/ernation';
const ORIGIN = 'https://ernation.chairman-atlas.workers.dev';

type Step = { name?: string; uses?: string; with?: Record<string, unknown>; run?: string; env?: Record<string, string>; 'working-directory'?: string; if?: string };
type Workflow = {
  on: Record<string, unknown>;
  concurrency?: { group: string; 'cancel-in-progress': boolean };
  permissions: Record<string, string>;
  jobs: Record<string, { 'runs-on': string; 'timeout-minutes': number; steps: Step[] }>;
};

const load = async (name: string) => {
  const text = await readFile(`${DIR}${name}`, 'utf8');
  return { text, wf: parse(text) as Workflow };
};
const onlyJob = (wf: Workflow) => {
  const jobs = Object.values(wf.jobs);
  expect(jobs).toHaveLength(1);
  return jobs[0]!;
};

/** The checkout every template shares: the public repo at the pinned SHA, no stored credentials. */
const expectPinnedCheckout = (steps: Step[]) => {
  const guard = steps[0]!;
  expect(guard.env).toEqual({ ERNATION_REF: '${{ vars.ERNATION_REF }}' });
  expect(guard.run).toMatch(/\[0-9a-f\]\{40\}/);
  expect(guard.run).toContain('exit 1');
  const checkout = steps[1]!;
  expect(checkout.uses).toMatch(/^actions\/checkout@/);
  expect(checkout.with).toEqual({ repository: PUBLIC_REPO, ref: '${{ vars.ERNATION_REF }}', path: 'ernation', 'persist-credentials': false });
  expect(steps.filter((s) => s.uses?.startsWith('actions/checkout@'))).toHaveLength(1);
  const node = steps.find((s) => s.uses?.startsWith('actions/setup-node@'))!;
  expect(node.with).toEqual({ 'node-version-file': 'ernation/.nvmrc' });
  const install = steps.find((s) => s.run?.includes('npm ci'))!;
  expect(install.run!.trim()).toBe('npm ci --ignore-scripts');
  expect(install['working-directory']).toBe('ernation');
};

/**
 * Every repository a template names: `uses:` actions, `repository:` checkouts, github.com URLs and
 * `github:` store specs (only `github.repository`, the private repo the template runs in, may be one).
 */
const repositories = (text: string) => {
  const found = new Set<string>();
  for (const m of text.matchAll(/uses:\s*([\w.-]+\/[\w.-]+)@/g)) found.add(m[1]!);
  for (const m of text.matchAll(/repository:\s*(\S+)/g)) found.add(m[1]!);
  for (const m of text.matchAll(/github\.com\/([\w.-]+\/[\w.-]+)/g)) found.add(m[1]!);
  for (const m of text.matchAll(/github:(\$\{\{[^}]*\}\}|\S+)/g)) found.add(m[1]!);
  for (const m of text.matchAll(/--repo[= ](\S+)/g)) found.add(m[1]!);
  return found;
};

/** Actions are pinned by full commit SHA (P9-R81), the release tag in a comment on the same line. */
const PINS = {
  'actions/checkout': ['11d5960a326750d5838078e36cf38b85af677262', 'v4.4.0'],
  'actions/setup-node': ['49933ea5288caeca8642d1e84afbd3f7d6820020', 'v4.4.0'],
} as const;
const expectPinnedActions = (text: string) => {
  const uses = [...text.matchAll(/^\s*-?\s*uses:\s*(.+)$/gm)].map((m) => m[1]!.trim());
  expect(uses.length).toBeGreaterThan(0);
  for (const line of uses) {
    const m = /^([\w.-]+\/[\w.-]+)@([0-9a-f]{40}) # (v\d+\.\d+\.\d+)$/.exec(line);
    expect(m, line).not.toBeNull();
    expect([m![2], m![3]]).toEqual([...PINS[m![1] as keyof typeof PINS]]);
  }
};

describe('workflow templates', () => {
  it('are the only files there (the public repo never runs them)', async () => {
    expect((await readdir(DIR)).sort()).toEqual(['izle.yml', 'yedek.yml']);
  });

  it('yedek.yml pins vars.ERNATION_REF, sets persist-credentials false, runs npm ci --ignore-scripts and names no repository but the public ernation repo and github.repository', async () => {
    const { text, wf } = await load('yedek.yml');
    expect(wf.on).toEqual({ schedule: [{ cron: '47 3 * * *' }], workflow_dispatch: null });
    expect(wf.concurrency).toEqual({ group: 'yedek', 'cancel-in-progress': false });
    expect(wf.permissions).toEqual({ contents: 'write' });
    const job = onlyJob(wf);
    expect(job['runs-on']).toBe('ubuntu-24.04');
    expect(job['timeout-minutes']).toBe(90);
    const steps = job.steps;
    expectPinnedCheckout(steps);
    // main is fetched for migration hashes only; nothing checks it out.
    const fetch = steps.find((s) => s.run?.includes('fetch'))!;
    expect(fetch.run!.trim()).toBe('git -C ernation fetch --depth 1 origin main');
    expect(text).not.toMatch(/checkout (origin\/)?main|switch main|FETCH_HEAD\s*$/m);
    // age: a pinned version checked against its SHA-256 before it is unpacked.
    const age = steps.find((s) => s.run?.includes('FiloSottile/age'))!;
    expect(age.run).toMatch(/V=\d+\.\d+\.\d+/);
    expect(age.run).toMatch(/[0-9a-f]{64} {2}age\.tgz" \| sha256sum -c -/);
    const nightly = steps.at(-1)!;
    expect(nightly['working-directory']).toBe('ernation');
    expect(nightly.run!.trim()).toBe(`npx tsx tools/backup/src/cli.ts nightly --target ${ORIGIN} --store github:\${{ github.repository }} --repo-dir .`);
    expect(nightly.env).toEqual({
      ERNATION_BACKUP_KEY: '${{ secrets.ERNATION_BACKUP_KEY }}',
      GITHUB_TOKEN: '${{ github.token }}',
      AGE_RECIPIENTS: '${{ vars.AGE_RECIPIENTS }}',
    });
    // Order: guard, checkout, fetch main, node, age, install, nightly.
    expect(steps.indexOf(fetch)).toBe(2);
    expect(steps.indexOf(age)).toBeLessThan(steps.length - 2);
    // Nothing leaves the run but the releases: no artifacts, no tracing, no secret outside the nightly step.
    expect(text).not.toMatch(/upload-artifact|set -x|ACTIONS_STEP_DEBUG/);
    expect(text.match(/secrets\./g)).toHaveLength(1);
    expect([...repositories(text)].sort()).toEqual(['${{ github.repository }}', 'ErtugrulGaziAKCAN/ernation', 'actions/checkout', 'actions/setup-node', 'FiloSottile/age'].sort());
    expect(text.match(/github:/g)).toHaveLength(1);
    expect(text).toContain('github:${{ github.repository }}');
    expectPinnedActions(text);
  });

  it('izle.yml checks out the same pinned ref', async () => {
    const { text, wf } = await load('izle.yml');
    expect(wf.on).toEqual({ schedule: [{ cron: '15 9 * * *' }], workflow_dispatch: null });
    expect(wf.permissions).toEqual({ contents: 'read' });
    const job = onlyJob(wf);
    expect(job['runs-on']).toBe('ubuntu-24.04');
    expectPinnedCheckout(job.steps);
    const watch = job.steps.at(-1)!;
    expect(watch['working-directory']).toBe('ernation');
    expect(watch.env).toEqual({ GITHUB_TOKEN: '${{ github.token }}' });
    expect(watch.run).toContain('date -u +%u');
    expect(watch.run).toContain('--deep');
    expect(watch.run).toContain('npx tsx tools/backup/src/cli.ts watch --store github:${{ github.repository }}');
    // The watchdog needs no backup key and no age.
    expect(text).not.toMatch(/secrets\.|ERNATION_BACKUP_KEY|AGE_RECIPIENTS|upload-artifact|set -x/);
    expect([...repositories(text)].sort()).toEqual(['${{ github.repository }}', 'ErtugrulGaziAKCAN/ernation', 'actions/checkout', 'actions/setup-node'].sort());
    expect(text.match(/github:/g)).toHaveLength(1);
    expectPinnedActions(text);
  });
});

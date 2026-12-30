#!/usr/bin/env node
// scripts/verify-published.mjs
//
// After a publish: wait until npm serves the version AND its proof of origin (provenance), then judge both.
// npm serves them one after the other. On 2026-12-30 the version was there and the proof still answered 404, and the
// run failed although the package was fine. So "not there yet" is waited for; only a proof that is there is judged.
//
// It checks what the proof SAYS: the package, the packed file, the repository, the workflow, the commit and the run.
// It does not check the signature: `npm audit signatures`, the next step in publish.yml, does that.
//
// Input (environment): NAME, VERSION, SHA512 (hex, of the packed file), WORKFLOW (path of the workflow file), and
// GitHub's own GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_RUN_ID. Optional: WAIT_MINUTES (default 15).
// Exit: 0 the proof fits · 1 something does not fit · 3 cannot measure (no answer in time, or an input is missing).
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const REGISTRY = 'https://registry.npmjs.org';
const SLSA = 'https://slsa.dev/provenance/v1';

/** Every reason why this answer of npm does not prove what we published. An empty list means it fits. */
export function judge(meta, attestations, want) {
  const wrong = [];
  const same = (what, got, expected) => {
    if (got !== expected) wrong.push(`${what}: got ${got ?? '(nothing)'}, expected ${expected}`);
  };
  const integrity = `sha512-${Buffer.from(want.sha512, 'hex').toString('base64')}`;
  same('file on the registry', meta?.dist?.integrity, integrity);

  const found = (attestations?.attestations ?? []).filter((a) => a.predicateType === SLSA);
  if (found.length !== 1) return [...wrong, `expected one proof of type ${SLSA}, found ${found.length}`];

  let statement;
  try {
    statement = JSON.parse(Buffer.from(found[0].bundle.dsseEnvelope.payload, 'base64').toString('utf8'));
  } catch {
    return [...wrong, 'the proof cannot be read'];
  }
  const subject = statement.subject?.[0];
  const build = statement.predicate?.buildDefinition;
  const workflow = build?.externalParameters?.workflow;
  const run = statement.predicate?.runDetails?.metadata?.invocationId;
  same('number of subjects', statement.subject?.length, 1);
  same('package', subject?.name, `pkg:npm/${want.name.replace('@', '%40')}@${want.version}`);
  same('packed file', subject?.digest?.sha512, want.sha512);
  same('repository', workflow?.repository, want.repository);
  same('workflow', workflow?.path, want.workflow);
  same('commit', build?.resolvedDependencies?.[0]?.digest?.gitCommit, want.commit);
  same('run', run?.replace(/\/attempts\/\d+$/, ''), want.run);
  return wrong;
}

/** The two answers of npm, or null when one of them did not come before the deadline. */
export async function waitForBoth({ name, version, fetch, deadline, pause = 15_000, say = console.log }) {
  const path = `${name.replace('/', '%2f')}`;
  const urls = {
    version: `${REGISTRY}/${path}/${version}`,
    'proof of origin': `${REGISTRY}/-/npm/v1/attestations/${path}@${version}`,
  };
  const got = {};
  for (;;) {
    for (const [what, url] of Object.entries(urls)) {
      if (got[what]) continue;
      try {
        const r = await fetch(url, {
          headers: { 'cache-control': 'no-cache' },
          signal: AbortSignal.timeout(20_000),
        });
        if (r.ok) got[what] = await r.json();
        else say(`waiting for the ${what}: HTTP ${r.status}`);
      } catch (e) {
        say(`waiting for the ${what}: ${e.message}`);
      }
    }
    if (got.version && got['proof of origin']) return [got.version, got['proof of origin']];
    if (Date.now() + pause > deadline) return null;
    await sleep(pause);
  }
}

export async function main(env, { fetch = globalThis.fetch, pause, say = console.log } = {}) {
  const needed = ['NAME', 'VERSION', 'SHA512', 'WORKFLOW', 'GITHUB_SERVER_URL', 'GITHUB_REPOSITORY', 'GITHUB_SHA', 'GITHUB_RUN_ID'];
  const missing = needed.filter((k) => !env[k]);
  if (!missing.includes('SHA512') && !/^[0-9a-f]{128}$/.test(env.SHA512)) missing.push('SHA512 (128 hex digits)');
  const minutes = Number(env.WAIT_MINUTES ?? 15);
  if (!Number.isFinite(minutes)) missing.push('WAIT_MINUTES (a number)');
  if (missing.length) {
    say(`::error::CANNOT MEASURE: missing input: ${missing.join(', ')}`);
    return 3;
  }
  const id = `${env.NAME}@${env.VERSION}`;
  const repository = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}`;
  const both = await waitForBoth({
    name: env.NAME,
    version: env.VERSION,
    fetch,
    pause,
    say,
    deadline: Date.now() + minutes * 60_000,
  });
  if (!both) {
    say(`::error::CANNOT MEASURE: npm did not serve ${id} and its proof within ${minutes} minutes. It may be published all the same: look at npm, then re-run only this job.`);
    return 3;
  }
  const wrong = judge(...both, {
    name: env.NAME,
    version: env.VERSION,
    sha512: env.SHA512,
    repository,
    workflow: env.WORKFLOW,
    commit: env.GITHUB_SHA,
    run: `${repository}/actions/runs/${env.GITHUB_RUN_ID}`,
  });
  for (const w of wrong) say(`::error::${id}: ${w}`);
  if (!wrong.length) say(`${id}: the proof names ${repository}, ${env.WORKFLOW}, commit ${env.GITHUB_SHA} and this run`);
  return wrong.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.env);
}

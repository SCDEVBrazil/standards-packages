// node --test scripts/verify-published.test.mjs   (no network, no packages)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { main } from './verify-published.mjs';

const SHA512 = 'ab'.repeat(64);
const ENV = {
  NAME: '@example/thing',
  VERSION: '1.2.3',
  SHA512,
  WORKFLOW: '.github/workflows/publish.yml',
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_REPOSITORY: 'example/packages',
  GITHUB_SHA: 'c'.repeat(40),
  GITHUB_RUN_ID: '42',
  WAIT_MINUTES: '1',
};
const statement = () => ({
  subject: [{ name: 'pkg:npm/%40example/thing@1.2.3', digest: { sha512: SHA512 } }],
  predicate: {
    buildDefinition: {
      externalParameters: {
        workflow: { repository: 'https://github.com/example/packages', path: '.github/workflows/publish.yml', ref: 'refs/heads/main' },
      },
      resolvedDependencies: [{ digest: { gitCommit: 'c'.repeat(40) } }],
    },
    runDetails: { metadata: { invocationId: 'https://github.com/example/packages/actions/runs/42/attempts/2' } },
  },
});
const proof = (s, predicateType = 'https://slsa.dev/provenance/v1') => ({
  attestations: [{ predicateType, bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(s)).toString('base64') } } }],
});
const META = { dist: { integrity: `sha512-${Buffer.from(SHA512, 'hex').toString('base64')}` } };

/** A registry that answers 404 `late` times for the proof before it serves it. */
async function run({ env = {}, meta = META, answer = proof(statement()), late = 0, status = 404 } = {}) {
  const lines = [];
  let asked = 0;
  const fetch = async (url) => {
    if (!url.includes('/attestations/')) return Response.json(meta);
    assert.equal(url, 'https://registry.npmjs.org/-/npm/v1/attestations/@example%2fthing@1.2.3');
    return asked++ < late ? new Response('Not found', { status }) : Response.json(answer);
  };
  const code = await main({ ...ENV, ...env }, { fetch, pause: 1, say: (l) => lines.push(l) });
  return { code, asked, text: lines.join('\n') };
}
const changed = (change) => {
  const s = statement();
  change(s);
  return { answer: proof(s) };
};

test('a proof that fits passes', async () => assert.equal((await run()).code, 0));

test('a proof that comes late is waited for, not judged', async () => {
  const r = await run({ late: 3 });
  assert.equal(r.code, 0);
  assert.equal(r.asked, 4);
  assert.match(r.text, /waiting for the proof of origin: HTTP 404/);
});

test('a registry that is down for a moment is waited for', async () => {
  assert.equal((await run({ late: 2, status: 503 })).code, 0);
});

test('a proof that never comes is "cannot measure", not a failure', async () => {
  const r = await run({ late: Infinity, env: { WAIT_MINUTES: '0.001' } });
  assert.equal(r.code, 3);
  assert.match(r.text, /CANNOT MEASURE/);
});

test('a missing or unreadable input is "cannot measure"', async () => {
  assert.equal((await run({ env: { SHA512: '' } })).code, 3);
  assert.equal((await run({ env: { SHA512: 'abc' } })).code, 3);
  assert.equal((await run({ env: { WAIT_MINUTES: 'soon' } })).code, 3);
});

const WRONG = {
  repository: (s) => (s.predicate.buildDefinition.externalParameters.workflow.repository = 'https://github.com/someone/else'),
  workflow: (s) => (s.predicate.buildDefinition.externalParameters.workflow.path = '.github/workflows/other.yml'),
  commit: (s) => (s.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit = 'd'.repeat(40)),
  run: (s) => (s.predicate.runDetails.metadata.invocationId = 'https://github.com/example/packages/actions/runs/421/attempts/1'),
  package: (s) => (s.subject[0].name = 'pkg:npm/%40example/thing@1.2.4'),
  'packed file': (s) => (s.subject[0].digest.sha512 = 'cd'.repeat(64)),
};
for (const [what, change] of Object.entries(WRONG)) {
  test(`a proof that names another ${what} fails, and only for that reason`, async () => {
    const r = await run(changed(change));
    assert.equal(r.code, 1);
    assert.equal(r.text.split('\n').length, 1);
    assert.ok(r.text.includes(`: ${what}: got`), r.text);
  });
}

test('another file on the registry fails', async () => {
  const r = await run({ meta: { dist: { integrity: 'sha512-AAAA' } } });
  assert.equal(r.code, 1);
  assert.match(r.text, /file on the registry/);
});

test('an answer without a proof of origin, or an unreadable one, fails', async () => {
  assert.equal((await run({ answer: proof(statement(), 'https://example.com/other') })).code, 1);
  assert.equal((await run({ answer: { attestations: [{ predicateType: 'https://slsa.dev/provenance/v1' }] } })).code, 1);
});

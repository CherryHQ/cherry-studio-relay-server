const assert = require('node:assert/strict')
const { test } = require('node:test')
const { replaceImage, resolveRegistry, updateGitOps } = require('./relay-gitops.cjs')

const name = 'cherry-studio-relay-server'
const repository = `pull.example.net/cherry/${name}`
const digest = `sha256:${'a'.repeat(64)}`
const sha = '1'.repeat(40)
const bootstrap = `resources:
- ../../base
- ingress.yaml
replicas:
- name: ${name}
  count: 0
images:
- name: ${name}
  newName: initial.example.net/cherry/${name}
`

test('resolves separate ACR addresses and rejects missing pull configuration', () => {
  const env = {
    REGISTRY_HOST: 'push.example.net',
    REGISTRY_PULL_HOST: 'pull.example.net',
    REGISTRY_NAMESPACE: 'cherry',
  }
  assert.deepEqual(resolveRegistry(env, name), {
    pushImage: `push.example.net/cherry/${name}`,
    pullImage: repository,
  })
  assert.throws(() => resolveRegistry({ ...env, REGISTRY_PULL_HOST: '' }, name), /PULL_HOST/)
})

test('first release starts one replica; later writes preserve manual pauses', () => {
  const first = replaceImage(bootstrap, repository, digest)
  assert.match(first, /count: 1/)
  assert.match(first, /newName: pull\.example\.net/)
  assert.ok(first.endsWith(`  digest: ${digest}\n`))
  assert.equal(replaceImage(first, repository, digest), first)
  const paused = first.replace('count: 1', 'count: 0')
  const next = replaceImage(paused, repository.replace('pull.', 'another.'), digest)
  assert.match(next, /count: 0/)
  assert.match(next, /newName: another\.example\.net/)
})

test('refuses unsafe image references and unexpected overlay structure', () => {
  assert.throws(() => replaceImage(bootstrap, `${repository}:latest`, digest), /without a tag/)
  assert.throws(() => replaceImage(bootstrap, repository, 'invalid'), /sha256/)
  assert.throws(() => replaceImage(bootstrap, repository, `${digest}\n`), /sha256/)
  assert.throws(() => replaceImage(`${bootstrap}- name: other\n`, repository, digest), /overlay/)
  assert.throws(() => replaceImage(`images: []\n${bootstrap}`, repository, digest), /overlay/)
  assert.throws(() => replaceImage(bootstrap.replace('count: 0', 'count: 1'), repository, digest), /overlay/)
})

function mockUpdate(t, { content = bootstrap, heads = [sha], failure } = {}) {
  const writes = []
  const reads = []
  let headIndex = 0
  const initialFetch = t.mock.method(globalThis, 'fetch', async () => {
    const head = heads[Math.min(headIndex++, heads.length - 1)]
    return Response.json({ object: { sha: head } })
  })
  const args = {
    context: {
      ref: 'refs/heads/main',
      eventName: 'push',
      sha,
      repo: { owner: 'CherryHQ', repo: name },
      apiUrl: 'https://api.github.com',
      serverUrl: 'https://github.com',
      runId: 123,
    },
    core: { info() {}, notice() {}, warning() {} },
    github: {
      rest: {
        repos: {
          async getContent(request) {
            reads.push(request)
            return {
              data: {
                type: 'file',
                encoding: 'base64',
                content: Buffer.from(content).toString('base64'),
                sha: `blob-${reads.length}`,
              },
            }
          },
          async createOrUpdateFileContents(request) {
            writes.push(request)
            if (failure && writes.length === 1) throw failure
            return { data: { commit: { html_url: 'https://github.com/commit' } } }
          },
        },
      },
    },
    digest,
    imageRepository: repository,
    sourceToken: 'test-source-token',
  }
  return { args, reads, writes, initialFetch }
}

test('writeback retries an outdated blob and records the source, digest and bot authorship', async (t) => {
  const conflict = Object.assign(new Error('sha does not match'), { status: 409 })
  const { args, reads, writes, initialFetch } = mockUpdate(t, { failure: conflict })
  await updateGitOps(args)
  assert.equal(initialFetch.mock.callCount(), 2)
  assert.equal(reads.length, 2)
  assert.deepEqual(reads[0], {
    owner: 'CherryInternal',
    repo: 'cherry-gitops',
    path: `${name}/overlays/prod/kustomization.yaml`,
    ref: 'main',
  })
  const [, write] = writes
  assert.equal(write.branch, 'main')
  assert.equal(write.sha, 'blob-2')
  assert.deepEqual(write.author, write.committer)
  assert.equal(write.author.name, 'github-actions[bot]')
  assert.match(write.message, new RegExp(`deploy\\(${name}\\): ${sha.slice(0, 12)}`))
  assert.ok(write.message.includes(`/commit/${sha}`))
  assert.ok(write.message.includes(`${repository}@${digest}`))
  assert.ok(write.message.includes('/actions/runs/123'))
  assert.ok(write.message.includes(`Signed-off-by: ${write.author.name} <${write.author.email}>`))
})

test('writeback skips an older build even when it becomes outdated during a retry', async (t) => {
  const conflict = Object.assign(new Error('sha does not match'), { status: 409 })
  const { args, reads, writes } = mockUpdate(t, { failure: conflict, heads: [sha, '2'.repeat(40)] })
  await updateGitOps(args)
  assert.equal(reads.length, 2)
  assert.equal(writes.length, 1)
})

test('writeback skips an unchanged digest and address', async (t) => {
  const { args, writes } = mockUpdate(t, { content: replaceImage(bootstrap, repository, digest) })
  await updateGitOps(args)
  assert.equal(writes.length, 0)
})

test('writeback fails immediately on an unrelated HTTP 409', async (t) => {
  const failure = Object.assign(new Error('Protected branch'), { status: 409 })
  const { args, reads, writes } = mockUpdate(t, { failure })
  await assert.rejects(updateGitOps(args), failure)
  assert.equal(reads.length, 1)
  assert.equal(writes.length, 1)
})

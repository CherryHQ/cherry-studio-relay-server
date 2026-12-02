const gitops = {
  owner: 'CherryInternal',
  repo: 'cherry-gitops',
  path: 'cherry-studio-relay-server/overlays/prod/kustomization.yaml',
}
const productionBranch = 'main'
const bot = {
  name: 'github-actions[bot]',
  email: '41898282+github-actions[bot]@users.noreply.github.com',
}
const hostname = /^[a-z0-9]+(?:[.-][a-z0-9]+)*(?::[0-9]{1,5})?$/
const imageComponent = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/
const imageDigest = /^sha256:[a-f0-9]{64}$/

function resolveRegistry({ REGISTRY_HOST, REGISTRY_PULL_HOST, REGISTRY_NAMESPACE }, repo) {
  const name = repo.toLowerCase()
  if (!hostname.test(REGISTRY_HOST || '') || !hostname.test(REGISTRY_PULL_HOST || '')) {
    throw new Error('Set CONTAINER_REGISTRY_HOST and CONTAINER_REGISTRY_PULL_HOST to the ACR hostnames')
  }
  if (!imageComponent.test(REGISTRY_NAMESPACE || '') || !imageComponent.test(name)) {
    throw new Error('Invalid registry namespace or image name')
  }
  return {
    pushImage: `${REGISTRY_HOST}/${REGISTRY_NAMESPACE}/${name}`,
    pullImage: `${REGISTRY_PULL_HOST}/${REGISTRY_NAMESPACE}/${name}`,
  }
}

function replaceImage(content, repository, digest) {
  if (!/^[a-z0-9.-]+(?::[0-9]{1,5})?\/[a-z0-9._-]+\/cherry-studio-relay-server$/.test(repository || '')) {
    throw new Error('Expected a registry repository for cherry-studio-relay-server, without a tag')
  }
  if (!imageDigest.test(digest || '')) {
    throw new Error('Expected a sha256 digest from the published container')
  }
  // This overlay owns a single image. The first publication also starts its
  // single replica. Later releases preserve the replica count, including a pause.
  const entry =
    /^replicas:\n- name: cherry-studio-relay-server\n {2}count: ([01])\nimages:\n- name: cherry-studio-relay-server\n {2}newName: [^\n]+\n(?: {2}digest: (sha256:[a-f0-9]{64})\n)?(?![\s\S])/m
  const current = content.match(entry)
  const sections = content.match(/^(?:replicas|images):/gm)
  if (!current || sections.length !== 2 || (!current[2] && current[1] !== '0')) {
    throw new Error('Expected the Shanghai Relay replica and image entries in the production overlay')
  }
  const replicas = current[2] ? current[1] : '1'
  return content.replace(
    entry,
    `replicas:\n- name: cherry-studio-relay-server\n  count: ${replicas}\nimages:\n- name: cherry-studio-relay-server\n  newName: ${repository}\n  digest: ${digest}\n`,
  )
}

async function updateGitOps({ github, context, core, digest, imageRepository, sourceToken }) {
  if (context.ref !== 'refs/heads/main' || !['push', 'workflow_dispatch'].includes(context.eventName)) {
    throw new Error('Only main pushes and manual main runs can update Shanghai Relay')
  }
  if (!/^[a-f0-9]{40}$/.test(context.sha) || !sourceToken) {
    throw new Error('Missing source commit or source repository token')
  }
  const sourcePath = `${context.repo.owner}/${context.repo.repo}`
  for (let attempt = 1; attempt <= 5; attempt++) {
    const { data: file } = await github.rest.repos.getContent({ ...gitops, ref: productionBranch })
    if (file.type !== 'file' || file.encoding !== 'base64') {
      throw new Error('Expected a base64-encoded Relay production overlay')
    }
    const content = Buffer.from(file.content, 'base64').toString('utf8')
    const updated = replaceImage(content, imageRepository, digest)
    const response = await fetch(`${context.apiUrl}/repos/${sourcePath}/git/ref/heads/main`, {
      headers: { authorization: `Bearer ${sourceToken}`, accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) throw new Error(`Cannot read source main ref: HTTP ${response.status}`)
    const head = await response.json()
    if (head.object.sha !== context.sha) {
      core.notice('A newer source main commit exists, skipping GitOps writeback')
      return
    }
    if (updated === content) {
      core.info('GitOps already uses this image address and digest')
      return
    }
    try {
      const { data } = await github.rest.repos.createOrUpdateFileContents({
        ...gitops,
        branch: productionBranch,
        sha: file.sha,
        content: Buffer.from(updated).toString('base64'),
        author: bot,
        committer: bot,
        message: [
          `deploy(${context.repo.repo}): ${context.sha.slice(0, 12)}`,
          '',
          `Source: ${context.serverUrl}/${sourcePath}/commit/${context.sha}`,
          `Image: ${imageRepository}@${digest}`,
          `Workflow: ${context.serverUrl}/${sourcePath}/actions/runs/${context.runId}`,
          '',
          `Signed-off-by: ${bot.name} <${bot.email}>`,
        ].join('\n'),
      })
      core.info(`Updated GitOps: ${data.commit.html_url}`)
      return
    } catch (error) {
      const message = error.response?.data?.message || error.message || ''
      const conflict =
        error.status === 409 &&
        /does not match|is at [a-f0-9]+ but expected|reference update failed/i.test(message)
      if (!conflict || attempt === 5) throw error
      core.warning('GitOps changed concurrently, retrying against the current file')
    }
  }
}

module.exports = { replaceImage, resolveRegistry, updateGitOps }

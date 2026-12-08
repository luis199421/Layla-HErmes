// Finds the repository and branch being built: HERMES_REPO (owner/name, or none) / HERMES_BRANCH, else GitHub
// Actions' GITHUB_REPOSITORY / GITHUB_REF_NAME, else the local git checkout's origin.
import { execFileSync } from 'node:child_process'
import { repoUrls } from './repo-urls.mjs'

const git = (...args) => {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}

export function repoConfig() {
  // HERMES_REPO=none builds a copy without update locations (for sharing a file).
  if (process.env.HERMES_REPO === 'none') return { repo: '', branches: [] }
  let repo = process.env.HERMES_REPO || process.env.GITHUB_REPOSITORY || ''
  if (!repo) {
    const m = /([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(git('config', '--get', 'remote.origin.url'))
    if (m) repo = `${m[1]}/${m[2]}`
  }
  const branch = process.env.HERMES_BRANCH || process.env.GITHUB_REF_NAME || git('rev-parse', '--abbrev-ref', 'HEAD')
  const branches = [...new Set(['main', branch].filter((b) => b && b !== 'HEAD'))]
  return { repo, branches }
}

export const buildRepoUrls = () => {
  const { repo, branches } = repoConfig()
  return repoUrls(repo, branches)
}

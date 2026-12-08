// This build's update locations (see scripts/repo-urls.mjs), filled in at build time.
import { repoUrls, taskSources } from '../../scripts/repo-urls.mjs'

declare const __HERMES_REPO__: { repo: string; branches: string[] }

const config = typeof __HERMES_REPO__ === 'object' ? __HERMES_REPO__ : { repo: '', branches: [] }

export const REPO = repoUrls(config.repo, config.branches)
export const TASK_SOURCES = taskSources(REPO)

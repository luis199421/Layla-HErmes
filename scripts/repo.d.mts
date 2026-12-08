import type { RepoUrls } from './repo-urls.mjs'
export function repoConfig(): { repo: string; branches: string[] }
export function buildRepoUrls(): RepoUrls

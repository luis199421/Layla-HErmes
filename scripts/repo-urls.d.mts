export interface RepoUrls {
  repo: string
  site: string
  rawBases: string[]
  source: string
}
export function repoUrls(repo: string, branches: string[]): RepoUrls
export function taskSources(urls: RepoUrls): string[]

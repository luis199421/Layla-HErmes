// Where this copy of Hermes publishes its updates, derived from the GitHub repository it is
// built from (owner/name), so the source code names no particular account. Used by the
// build scripts (Node) and, through Vite's `define`, by the app and the background task.

/** @param {string} repo "owner/name", or "" when unknown (updates are then turned off). */
export function repoUrls(repo, branches) {
  const [owner, name] = (repo || '').split('/')
  const ok = !!owner && !!name
  return {
    repo: ok ? `${owner}/${name}` : '',
    /** GitHub Pages site (owner names are lowercase in Pages hostnames). */
    site: ok ? `https://${owner.toLowerCase()}.github.io/${name}/` : '',
    /** The repository's downloads/ folder on each published branch. */
    rawBases: ok ? branches.map((b) => `https://raw.githubusercontent.com/${owner}/${name}/${b}/downloads/`) : [],
    source: ok ? `https://github.com/${owner}/${name}` : '',
  }
}

/** Where task.js looks for newer background-task code. */
export function taskSources(urls) {
  return [...(urls.site ? [`${urls.site}task-core.js`] : []), ...urls.rawBases.map((b) => `${b}task-core.js`)]
}

// Port of agent/curator.py's deterministic pass (apply_automatic_transitions + should_run_now)
// from Hermes Agent (MIT, Copyright (c) 2025 Nous Research).
// Agent-created skills that go unused turn stale after 14 days and are archived after 30
// (archived skills stay recoverable from the Skills screen). Pinned skills and skills a
// cron job uses are never touched. The opt-in LLM consolidation pass is not ported.
import { exec, getSetting, logActivity, setSetting, sql, type Api } from './db.ts'
import { listJobs } from './cron.ts'
import type { SkillMeta } from './skills.ts'

const DAY = 86_400_000
export const DEFAULT_INTERVAL_HOURS = 24 * 7
export const DEFAULT_STALE_AFTER_DAYS = 14
export const DEFAULT_ARCHIVE_AFTER_DAYS = 30

/** First observation seeds last_run_at and defers one interval, like Hermes. */
export async function shouldRunCurator(api: Api, now = Date.now()): Promise<boolean> {
  if ((await getSetting(api, 'curator.enabled')) === 'false') return false
  const last = Number(await getSetting(api, 'curator.last_run_at'))
  if (!last) {
    await setSetting(api, 'curator.last_run_at', String(now))
    return false
  }
  return now - last >= DEFAULT_INTERVAL_HOURS * 3_600_000
}

export async function applyAutomaticTransitions(api: Api, now = Date.now()) {
  const staleCutoff = now - DEFAULT_STALE_AFTER_DAYS * DAY
  const archiveCutoff = now - DEFAULT_ARCHIVE_AFTER_DAYS * DAY
  const protectedNames = new Set((await listJobs(api)).flatMap((j) => j.skills))
  const counts = { checked: 0, marked_stale: 0, archived: 0, reactivated: 0 }
  const rows = (await sql(api, "SELECT * FROM skill_meta WHERE created_by = 'agent' OR pinned = 1")) as unknown as SkillMeta[]

  const set = async (name: string, state: string, key: keyof typeof counts) => {
    await exec(api, 'UPDATE skill_meta SET state = ? WHERE name = ?', [state, name])
    counts[key]++
  }

  for (const row of rows) {
    counts.checked++
    if (row.pinned || protectedNames.has(row.name)) continue
    const anchor = Math.max(row.last_used_at ?? 0, row.last_viewed_at ?? 0) || row.created_at || now
    if (!row.use_count && anchor > staleCutoff) {
      if (row.state === 'stale') await set(row.name, 'active', 'reactivated')
      continue
    }
    if (anchor <= archiveCutoff && row.state !== 'archived') await set(row.name, 'archived', 'archived')
    else if (anchor <= staleCutoff && row.state === 'active') await set(row.name, 'stale', 'marked_stale')
    else if (anchor > staleCutoff && row.state === 'stale') await set(row.name, 'active', 'reactivated')
  }

  await setSetting(api, 'curator.last_run_at', String(now))
  if (counts.marked_stale || counts.archived || counts.reactivated) {
    await logActivity(
      api,
      'curator',
      `Curator: ${counts.marked_stale} stale, ${counts.archived} archived, ${counts.reactivated} reactivated (of ${counts.checked})`,
    )
  }
  return counts
}

// @ts-ignore Node built-in provided by the trusted worker
import { readFileSync, statSync } from 'node:fs'
import type { CanvasProject } from './protocol'
import { sessionBindings, type SessionSource } from './token-sessions.ts'
import type { Row } from './queue-core'
import { agentBindings, day, summarize, type Binding, type Limits, type RequestUsage, type Usage } from './token-usage.ts'

const cap = 20000
type Options = Limits & { bindings?: Binding[] }
type RecordRow = RequestUsage & { seq: number }

export function tokenReader(file: string, optionsFile: string, source?: SessionSource) {
  let last = -Infinity, reset = -Infinity, cursor = 0, partial = false
  let events: RecordRow[] = []
  let cached: Usage | undefined
  return async (projects: CanvasProject[], trees: Row[], now: number, dispatches?: Map<string, Set<string>>, repos: Row[] = [], force = false) => {
    if (!force && now >= last && now - last < 60000 && new Date(now).getDate() === new Date(last).getDate()) return cached
    last = now
    try {
      let options: Options = {}
      try {
        if (statSync(optionsFile).size > 262144) throw Error()
        options = JSON.parse(readFileSync(optionsFile, 'utf8'))
      } catch (e) {
        if ((e as { code?: string }).code !== 'ENOENT') throw e
      }
      // @ts-ignore Node built-in
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(file, { readOnly: true })
      try {
        const max = Number(db.prepare('SELECT max(rowid) AS n FROM proxy_request_logs').get().n)
        const floor = Math.min(now - day, new Date(now).setHours(0, 0, 0, 0))
        const full = now < reset || now - reset >= 900000 || max < cursor || max - cursor > cap
        if (full || max > cursor) {
          const tier = db.prepare("SELECT 1 FROM pragma_table_info('proxy_request_logs') WHERE name='pricing_tier'").get()
          // Bound even a mixed-source table without a data_source index.
          const batch: RecordRow[] = db.prepare(`
            SELECT rowid AS seq, request_id AS id, session_id AS session, created_at * 1000 AS at,
              input_tokens AS input, output_tokens AS output, cache_read_tokens AS cached,
              ${tier ? 'pricing_tier' : 'NULL'} AS tier
            FROM proxy_request_logs WHERE rowid > ? AND rowid <= ? AND data_source='codex_session'
              AND created_at >= ? ORDER BY rowid DESC LIMIT 20001
          `).all(full ? max - 100000 : cursor, max, Math.floor(floor / 1000))
          if (full) {
            reset = now
            partial = max > 100000 && !!db.prepare(
              'SELECT 1 FROM proxy_request_logs WHERE rowid <= ? LIMIT 1').get(max - 100000)
          }
          events = full ? batch : batch.concat(events)
          cursor = max
        }
        events = events.filter(r => r.at >= floor)
        if (events.length > cap) { partial = true; events.length = cap }
      } finally { db.close() }
      const bindings = agentBindings(trees)
      let degraded = false
      if (source) {
        if (events.length && !repos.length && source.repos) {
          repos = await source.repos().catch(() => { degraded = true; return [] })
        }
        const workers = events.length
          ? await source.workers().catch(() => { degraded = true; return [] }) : []
        try { if (events.length) bindings.push(...await sessionBindings(source.file, trees, workers, events.map(e => e.session), repos)) }
        catch { degraded = true }
      }
      cached = summarize(projects, [...bindings, ...(options.bindings ?? [])], events, now, options, partial, dispatches, repos)
      // Never serialize session, path or dispatch keys to the panel.
      for (const group of cached.projects) group.tasks.forEach((t, i) => { t.id = String(i) })
      if (degraded) cached.mappingLimited = true
    } catch {
      cached = undefined
      reset = -Infinity
    }
    return cached
  }
}

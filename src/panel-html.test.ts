// @ts-ignore Node built-in
import { readFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { join } from 'node:path'
// @ts-ignore Node built-in
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'

const htmlPath = join(fileURLToPath(new URL('.', import.meta.url)), 'panel.html')

test('Orca 原生无框极简 HTML 面板无页签、无常驻派活栏且无外链', () => {
  const html = readFileSync(htmlPath, 'utf8')
  assert.ok(html.startsWith('<!doctype html>'))
  assert.match(html, /--orca-background/)
  assert.match(html, /--orca-card/)
  assert.match(html, /--orca-border/)
  assert.match(html, /--orca-foreground/)
  assert.match(html, /html\.dark/)
  assert.match(html, /html\.light/)
  assert.doesNotMatch(html, /data-tab=/)
  assert.doesNotMatch(html, /<select\b/i)
  assert.doesNotMatch(html, /quick-box/)
  assert.doesNotMatch(html, /group-box/)
  assert.match(html, /data-act="toggle-filter"/)
  assert.match(html, /data-act="start-task"/)
  assert.doesNotMatch(html, /queue\.snooze/)
  assert.doesNotMatch(html, /queue\.setViewMode/)
  assert.doesNotMatch(html, /https?:\/\//i)
  assert.doesNotMatch(html, /<script[^>]+src=/i)
  assert.doesNotMatch(html, /<link[^>]+href=/i)
})

test('HTML 面板接入强制队列、卡内 Grill me、多行输入与结项归档', () => {
  const html = readFileSync(htmlPath, 'utf8')
  assert.match(html, /function esc\(/)
  assert.match(html, /res\.activeCount > 0 \? 'queue' : 'projects'/)
  assert.match(html, /window\.orca\.plugin\.request\('queue\.getState'/)
  assert.match(html, /window\.orca\.plugin\.request\('queue\.grillItem'/)
  assert.match(html, /window\.orca\.plugin\.request\('queue\.cancelGrill'/)
  assert.match(html, /window\.orca\.plugin\.request\('queue\.setArchived'/)
  assert.match(html, /window\.orca\.plugin\.request\('queue\.setStage'/)
  assert.match(html, /window\.orca\.plugin\.request\('queue\.addTask'/)
  assert.match(html, /window\.orca\.plugin\.request\('queue\.defer'/)
  assert.match(html, /isNotDone:\s*true/)
  assert.match(html, /拿不准？Grill me 帮我想清楚/)
  assert.match(html, /已结项归档/)
  assert.match(html, /<textarea class="composer-inp"/)
  assert.match(html, /e\.isComposing/)
  assert.match(html, /function submitDraft\(/)
  assert.match(html, /window\.orca\.on\('theme'/)
})

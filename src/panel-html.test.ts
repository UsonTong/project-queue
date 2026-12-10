// @ts-ignore Node built-in
import { readFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { join } from 'node:path'
// @ts-ignore Node built-in
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'

const htmlPath = join(fileURLToPath(new URL('.', import.meta.url)), 'panel.html')

test('Linear/Raycast HTML 面板复用 Orca 主题变量、2 页签结构且无外链', () => {
  const html = readFileSync(htmlPath, 'utf8')
  assert.ok(html.startsWith('<!doctype html>'))
  assert.match(html, /--orca-background/)
  assert.match(html, /--orca-card/)
  assert.match(html, /--orca-border/)
  assert.match(html, /--orca-foreground/)
  assert.match(html, /html\.dark/)
  assert.match(html, /html\.light/)
  assert.match(html, /data-tab="queue"/)
  assert.match(html, /data-tab="projects"/)
  assert.doesNotMatch(html, /data-tab="add"/)
  assert.doesNotMatch(html, /queue\.snooze/)
  assert.doesNotMatch(html, /queue\.setViewMode/)
  assert.doesNotMatch(html, /https?:\/\//i)
  assert.doesNotMatch(html, /<script[^>]+src=/i)
  assert.doesNotMatch(html, /<link[^>]+href=/i)
})

test('HTML 面板接入卡内 Grill me、键盘快捷键、结项归档与 XSS 转义', () => {
  const html = readFileSync(htmlPath, 'utf8')
  assert.match(html, /function esc\(/)
  assert.match(html, /window\.orca\.plugin\.request\('queue\.getState'/)
  assert.match(html, /window\.orca\.plugin\.request\('queue\.grillItem'/)
  assert.match(html, /window\.orca\.plugin\.request\('queue\.cancelGrill'/)
  assert.match(html, /window\.orca\.plugin\.request\('queue\.setArchived'/)
  assert.match(html, /window\.orca\.plugin\.request\('queue\.setStage'/)
  assert.match(html, /window\.orca\.plugin\.request\('queue\.defer'/)
  assert.match(html, /isNotDone:\s*true/)
  assert.match(html, /拿不准？Grill me 帮我想清楚/)
  assert.match(html, /已结项归档/)
  assert.match(html, /<textarea class="composer-inp"/)
  assert.match(html, /e\.isComposing/)
  assert.match(html, /function submitDraft\(/)
  assert.match(html, /window\.orca\.on\('theme'/)
})

// @ts-ignore Node built-in
import { readFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { join } from 'node:path'
// @ts-ignore Node built-in
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'

const htmlPath = join(fileURLToPath(new URL('.', import.meta.url)), 'panel.html')

test('HTML 面板使用 Orca 原生主题变量、等宽 4 列 KPI 栏且无外链', () => {
  const html = readFileSync(htmlPath, 'utf8')
  assert.ok(html.startsWith('<!doctype html>'))
  assert.match(html, /--orca-background/)
  assert.match(html, /--orca-card/)
  assert.match(html, /--orca-border/)
  assert.match(html, /--orca-foreground/)
  assert.match(html, /html\.dark/)
  assert.match(html, /html\.light/)
  assert.match(html, /grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/)
  assert.doesNotMatch(html, /https?:\/\//i)
  assert.doesNotMatch(html, /<script[^>]+src=/i)
  assert.doesNotMatch(html, /<link[^>]+href=/i)
})

test('HTML 面板接入全部 v0.2.0 交互与 XSS 转义', () => {
  const html = readFileSync(htmlPath, 'utf8')
  assert.match(html, /function esc\(/)
  assert.match(html, /window\.orca\.plugin\.request\('queue\.getState'/)
  assert.match(html, /window\.orca\.plugin\.request\('queue\.grill'/)
  assert.match(html, /window\.orca\.plugin\.request\('queue\.reviewStatus'/)
  assert.match(html, /window\.orca\.plugin\.request\('queue\.setStage'/)
  assert.match(html, /window\.orca\.plugin\.request\('queue\.defer'/)
  assert.match(html, /window\.orca\.plugin\.request\('queue\.snooze'/)
  assert.match(html, /isNotDone:\s*true/)
  assert.match(html, /其实没做完，继续跟进/)
  assert.match(html, /盘一盘/)
  assert.match(html, /复盘/)
  assert.match(html, /window\.orca\.on\('theme'/)
})

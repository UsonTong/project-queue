// @ts-ignore Node built-in
import assert from 'node:assert/strict'
// @ts-ignore Node built-in
import test from 'node:test'
// @ts-ignore Node built-in
import { win32 } from 'node:path'
import {
  classifySpawnError,
  execOrcaCli,
  OrcaSpawnError,
  preflightOrcaSpawn,
  resolveOrcaBin,
  type ExecOrcaCliOptions
} from './orca-bin.ts'

test('resolveOrcaBin 在 PATH 为空时按优先级定位绝对路径 orca.exe / orca.cmd，并支持环境变量覆盖', () => {
  const localAppData = 'D:\\Env\\LocalAppData'
  const expectedExe = win32.join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
  const expectedCmd = win32.join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.cmd')

  // 1. Empty PATH on Windows -> resolves LOCALAPPDATA orca.exe directly
  assert.equal(
    resolveOrcaBin({
      env: { PATH: '', LOCALAPPDATA: localAppData },
      platform: 'win32',
      execPath: 'D:\\node\\node.exe',
      existsSync: file => file === expectedExe
    }),
    expectedExe
  )

  // 2. Empty PATH when only orca.cmd exists -> resolves orca.cmd
  assert.equal(
    resolveOrcaBin({
      env: { PATH: '', LOCALAPPDATA: localAppData },
      platform: 'win32',
      execPath: 'D:\\node\\node.exe',
      existsSync: file => file === expectedCmd
    }),
    expectedCmd
  )

  // 3. Precedence: ORCA_BIN > KERNEL_ORCA_BIN > LOCALAPPDATA > fallback 'orca'
  assert.equal(
    resolveOrcaBin({
      env: { ORCA_BIN: 'D:\\custom\\orca.exe', KERNEL_ORCA_BIN: 'D:\\kernel\\orca.exe', PATH: '', LOCALAPPDATA: localAppData },
      platform: 'win32',
      existsSync: () => true
    }),
    'D:\\custom\\orca.exe'
  )
  assert.equal(
    resolveOrcaBin({
      env: { KERNEL_ORCA_BIN: 'D:\\kernel\\orca.exe', PATH: '', LOCALAPPDATA: localAppData },
      platform: 'win32',
      existsSync: () => true
    }),
    'D:\\kernel\\orca.exe'
  )

  // 4. Fallback to 'orca' when nothing exists
  assert.equal(
    resolveOrcaBin({
      env: { PATH: '', LOCALAPPDATA: localAppData },
      platform: 'win32',
      execPath: 'D:\\node\\node.exe',
      existsSync: () => false
    }),
    'orca'
  )
})

test('preflightOrcaSpawn 与 execOrcaCli 精确区分 ENOENT_BINARY 与 ENOENT_CWD，并输出 error 级日志', async () => {
  const existingDir = 'D:\\safe-cwd'
  const existingBin = 'D:\\Env\\LocalAppData\\Programs\\orca\\resources\\bin\\orca.exe'
  const missingBin = 'D:\\missing\\orca.exe'
  const missingCwd = 'D:\\missing-cwd'

  // Path-form missing binary -> ENOENT_BINARY before spawn
  assert.throws(
    () => preflightOrcaSpawn({
      bin: missingBin,
      cwd: existingDir,
      existsSync: p => p === existingDir
    }),
    (err: unknown) => err instanceof OrcaSpawnError && err.code === 'ENOENT_BINARY'
  )

  // Missing cwd -> ENOENT_CWD before spawn
  assert.throws(
    () => preflightOrcaSpawn({
      bin: existingBin,
      cwd: missingCwd,
      existsSync: p => p === existingBin
    }),
    (err: unknown) => err instanceof OrcaSpawnError && err.code === 'ENOENT_CWD'
  )

  // Raw ENOENT during spawn distinguishes cwd vs binary
  const rawEnoent = Object.assign(new Error('spawn orca ENOENT'), { code: 'ENOENT' })
  const classifiedBinary = classifySpawnError(rawEnoent, {
    bin: 'orca',
    cwd: existingDir,
    existsSync: p => p === existingDir
  })
  assert.ok(classifiedBinary instanceof OrcaSpawnError && classifiedBinary.code === 'ENOENT_BINARY')

  const classifiedCwd = classifySpawnError(rawEnoent, {
    bin: 'orca',
    cwd: missingCwd,
    existsSync: () => false
  })
  assert.ok(classifiedCwd instanceof OrcaSpawnError && classifiedCwd.code === 'ENOENT_CWD')

  // execOrcaCli logs at error level (console.error) and never invokes execFile when preflight fails
  const logged: string[] = []
  const origError = console.error
  console.error = (...parts: unknown[]) => { logged.push(parts.map(String).join(' ')) }
  let spawned = false
  try {
    await assert.rejects(
      execOrcaCli(['bot', 'list', '--json'], {
        bin: missingBin,
        cwd: existingDir,
        existsSync: p => p === existingDir,
        execFileFn: (() => { spawned = true }) as unknown as ExecOrcaCliOptions['execFileFn']
      }),
      (err: unknown) => err instanceof OrcaSpawnError && err.code === 'ENOENT_BINARY'
    )
    assert.equal(spawned, false)
    assert.ok(logged.some(line => line.includes('[error]') && line.includes('ENOENT_BINARY')))

    // Runtime ENOENT from bare 'orca' with valid cwd -> ENOENT_BINARY + error log
    logged.length = 0
    await assert.rejects(
      execOrcaCli(['bot', 'list', '--json'], {
        bin: 'orca',
        cwd: existingDir,
        existsSync: p => p === existingDir,
        execFileFn: ((_file: string, _args: string[], _opts: unknown, cb: (e: Error | null, stdout: string) => void) => {
          spawned = true
          cb(Object.assign(new Error('spawn orca ENOENT'), { code: 'ENOENT' }), '')
        }) as unknown as ExecOrcaCliOptions['execFileFn']
      }),
      (err: unknown) => err instanceof OrcaSpawnError && err.code === 'ENOENT_BINARY'
    )
    assert.equal(spawned, true)
    assert.ok(logged.some(line => line.includes('[error]') && line.includes('ENOENT_BINARY')))
  } finally {
    console.error = origError
  }
})

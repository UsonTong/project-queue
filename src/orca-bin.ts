// @ts-ignore Node built-in
import { execFile } from 'node:child_process'
// @ts-ignore Node built-in
import { existsSync } from 'node:fs'
// @ts-ignore Node built-in
import { homedir, tmpdir } from 'node:os'
// @ts-ignore Node built-in
import { dirname, isAbsolute, join, win32 } from 'node:path'
// @ts-ignore Node built-in
import { cwd as processCwd, env as processEnv, execPath as processExecPath, platform as processPlatform } from 'node:process'

export type OrcaSpawnErrorCode = 'ENOENT_BINARY' | 'ENOENT_CWD'

export class OrcaSpawnError extends Error {
  readonly code: OrcaSpawnErrorCode
  readonly binary?: string
  readonly cwd?: string

  constructor(code: OrcaSpawnErrorCode, message: string, details: { binary?: string; cwd?: string } = {}) {
    super(message)
    this.name = 'OrcaSpawnError'
    this.code = code
    this.binary = details.binary
    this.cwd = details.cwd
  }
}

export type ResolveOrcaBinOptions = {
  env?: Record<string, string | undefined>
  platform?: string
  existsSync?: (filePath: string) => boolean
  execPath?: string
}

function trimEnv(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function isPathLikeBinary(bin: string): boolean {
  return bin.includes('/') || bin.includes('\\') || isAbsolute(bin) || /^[a-zA-Z]:/.test(bin)
}

/**
 * Resolve the `orca` CLI executable path with explicit Windows fallback so
 * daemon/worker restarts with an empty or minimal `PATH` still locate `orca.exe`.
 *
 * Precedence:
 * 1. `ORCA_BIN`
 * 2. `KERNEL_ORCA_BIN`
 * 3. `ORCA_CLI_COMMAND` (legacy override)
 * 4. Windows: `%LOCALAPPDATA%\Programs\orca\resources\bin\orca.exe` then `orca.cmd`
 * 5. Windows: host `execPath`-adjacent `resources\bin\orca.exe` then `orca.cmd`
 * 6. Windows: `PATH` scan for `orca.exe` / `orca.cmd` (skipping GUI Electron dir)
 * 7. Fallback `'orca'`
 */
export function resolveOrcaBin(options: ResolveOrcaBinOptions = {}): string {
  const env = options.env ?? processEnv
  const osPlatform = options.platform ?? processPlatform
  const hasFile = options.existsSync ?? existsSync
  const hostExecPath = options.execPath ?? processExecPath

  const explicit = trimEnv(env.ORCA_BIN) || trimEnv(env.KERNEL_ORCA_BIN) || trimEnv(env.ORCA_CLI_COMMAND)
  if (explicit) return explicit

  if (osPlatform === 'win32') {
    const localAppData = trimEnv(env.LOCALAPPDATA)
    if (localAppData) {
      const binDir = win32.join(localAppData, 'Programs', 'orca', 'resources', 'bin')
      const exe = win32.join(binDir, 'orca.exe')
      if (hasFile(exe)) return exe
      const cmd = win32.join(binDir, 'orca.cmd')
      if (hasFile(cmd)) return cmd
    }
    if (hostExecPath) {
      const bundledDir = win32.join(win32.dirname(hostExecPath), 'resources', 'bin')
      const bundledExe = win32.join(bundledDir, 'orca.exe')
      if (hasFile(bundledExe)) return bundledExe
      const bundledCmd = win32.join(bundledDir, 'orca.cmd')
      if (hasFile(bundledCmd)) return bundledCmd
    }
    const entries = (env.PATH || env.Path || '').split(';').map((item: string) => item.trim()).filter(Boolean)
    for (const dir of entries) {
      if (hasFile(win32.join(dir, 'resources', 'bin', 'orca.exe'))) continue
      const candidateExe = win32.join(dir, 'orca.exe')
      if (hasFile(candidateExe)) return candidateExe
      const candidateCmd = win32.join(dir, 'orca.cmd')
      if (hasFile(candidateCmd)) return candidateCmd
    }
  }

  return 'orca'
}

export type PreflightSpawnOptions = {
  bin: string
  cwd?: string
  existsSync?: (filePath: string) => boolean
  fallbackCwds?: string[]
}

export function preflightOrcaSpawn(options: PreflightSpawnOptions): { bin: string; cwd: string } {
  const hasFile = options.existsSync ?? existsSync
  const bin = options.bin.trim()
  if (!bin) {
    throw new OrcaSpawnError('ENOENT_BINARY', '未配置可用的 Orca CLI 可执行文件路径', { binary: bin })
  }
  if (isPathLikeBinary(bin) && !hasFile(bin)) {
    throw new OrcaSpawnError('ENOENT_BINARY', `找不到 Orca CLI 可执行文件：${bin}`, { binary: bin })
  }

  if (options.cwd !== undefined) {
    const targetCwd = options.cwd.trim()
    if (!targetCwd || !hasFile(targetCwd)) {
      throw new OrcaSpawnError('ENOENT_CWD', `Orca CLI 工作目录不存在：${targetCwd || '(empty)'}`, {
        binary: bin,
        cwd: targetCwd
      })
    }
    return { bin, cwd: targetCwd }
  }

  const candidates = options.fallbackCwds ?? [tmpdir(), homedir(), safeProcessCwd()]
  for (const dir of candidates) {
    if (dir && hasFile(dir)) return { bin, cwd: dir }
  }
  const fallback = candidates.find(Boolean) || ''
  throw new OrcaSpawnError('ENOENT_CWD', `未找到可用的安全工作目录：${fallback || '(none)'}`, {
    binary: bin,
    cwd: fallback
  })
}

function safeProcessCwd(): string {
  try { return processCwd() } catch { return '' }
}

export function classifySpawnError(
  error: unknown,
  target: { bin: string; cwd: string; existsSync?: (filePath: string) => boolean }
): Error {
  if (error instanceof OrcaSpawnError) return error
  const err = error instanceof Error ? error : new Error(String(error))
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'ENOENT') {
    const hasFile = target.existsSync ?? existsSync
    if (!target.cwd || !hasFile(target.cwd)) {
      return new OrcaSpawnError('ENOENT_CWD', `Orca CLI 启动失败（工作目录不存在）：${target.cwd}`, {
        binary: target.bin,
        cwd: target.cwd
      })
    }
    return new OrcaSpawnError('ENOENT_BINARY', `Orca CLI 启动失败（找不到可执行文件）：${target.bin}`, {
      binary: target.bin,
      cwd: target.cwd
    })
  }
  return err
}

export type ExecOrcaCliOptions = {
  timeoutMs?: number
  cwd?: string
  bin?: string
  env?: Record<string, string | undefined>
  platform?: string
  maxBuffer?: number
  existsSync?: (filePath: string) => boolean
  execFileFn?: typeof execFile
  onError?: (error: Error, meta: { bin: string; cwd: string; subcommand: string }) => void
}

export function execOrcaCli(
  args: string[],
  options: ExecOrcaCliOptions = {}
): Promise<Record<string, unknown>> {
  const env = options.env ?? processEnv
  const osPlatform = options.platform ?? processPlatform
  const hasFile = options.existsSync ?? existsSync
  const bin = options.bin ?? resolveOrcaBin({ env, platform: osPlatform, existsSync: hasFile })
  const subcommand = args.slice(0, 2).join(' ')
  const reportError = (err: Error, cwd: string) => {
    const code = (err as { code?: string }).code || 'cli_error'
    console.error(`[error] orca CLI (${subcommand || 'unknown'}) failed [${code}]: ${err.message}`)
    options.onError?.(err, { bin, cwd, subcommand })
  }

  let target: { bin: string; cwd: string }
  try {
    target = preflightOrcaSpawn({ bin, cwd: options.cwd, existsSync: hasFile })
  } catch (err) {
    const classified = err instanceof Error ? err : new Error(String(err))
    reportError(classified, options.cwd ?? '')
    return Promise.reject(classified)
  }

  const childEnv = { ...env }
  delete childEnv.ELECTRON_RUN_AS_NODE
  const runExecFile = options.execFileFn ?? execFile
  const timeout = options.timeoutMs ?? 30_000
  const maxBuffer = options.maxBuffer ?? 12 * 1024 * 1024

  return new Promise((resolve, reject) => {
    runExecFile(
      target.bin,
      args,
      {
        cwd: target.cwd,
        env: childEnv,
        windowsHide: true,
        shell: false,
        encoding: 'utf8',
        timeout,
        maxBuffer
      },
      (failure: Error | null, stdout: string) => {
        if (failure && (failure as { code?: unknown }).code === 'ENOENT') {
          const classified = classifySpawnError(failure, { bin: target.bin, cwd: target.cwd, existsSync: hasFile })
          reportError(classified, target.cwd)
          return reject(classified)
        }
        let raw: unknown
        try {
          raw = JSON.parse(stdout)
        } catch {
          const base = failure ? classifySpawnError(failure, { bin: target.bin, cwd: target.cwd, existsSync: hasFile }) : new Error('Orca 没有返回有效数据')
          const err = Object.assign(base, { uncertain: true })
          reportError(err, target.cwd)
          return reject(err)
        }
        const obj = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
        if (failure || obj.ok !== true) {
          const detail = obj.error && typeof obj.error === 'object' ? obj.error as Record<string, unknown> : {}
          const msg = typeof detail.message === 'string' && detail.message.trim()
            ? detail.message.trim()
            : (failure?.message || 'Orca 未能完成请求')
          const code = typeof detail.code === 'string' ? detail.code : ''
          const err = Object.assign(new Error(msg), code ? { code } : {})
          reportError(err, target.cwd)
          return reject(err)
        }
        const result = obj.result && typeof obj.result === 'object' && !Array.isArray(obj.result)
          ? obj.result as Record<string, unknown>
          : {}
        resolve(result)
      }
    )
  })
}

// Keep unused imports tree-shaken cleanly if platform-specific paths are used.
export const _internal = { dirname, join }

// @ts-ignore Node built-in
import { Buffer } from 'node:buffer'
// @ts-ignore Node built-in
import { randomBytes } from 'node:crypto'
// @ts-ignore Node built-in
import { appendFileSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path'
import type { AttachmentChunkRequest, AttachmentInput, AttachmentSaveRequest, AttachmentSaveResult } from './protocol'

export const DEFAULT_ATTACHMENTS_ROOT = 'C:\\Users\\SC990785\\.orca\\bots\\bot-3\\attachments'
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024
export const MAX_ATTACHMENTS_PER_MESSAGE = 20

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.log': 'text/plain',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
}

const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
  'image/avif': '.avif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'application/pdf': '.pdf',
  'application/json': '.json',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv'
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico', '.avif'])
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

export type SaveAttachmentOptions = {
  rootDir?: string
  maxBytes?: number
  now?: () => number
  randomHex?: () => string
}

export function formatAttachmentSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function inferMimeType(fileName: string, fallback = 'application/octet-stream'): string {
  const ext = extname(fileName).toLowerCase()
  return MIME_BY_EXT[ext] || fallback
}

export function isImageAttachment(mimeType: string | undefined, fileName: string): boolean {
  if (mimeType && mimeType.toLowerCase().startsWith('image/')) return true
  return IMAGE_EXTS.has(extname(fileName).toLowerCase())
}

export function sanitizeAttachmentName(rawName: unknown, mimeType?: string): string {
  const input = typeof rawName === 'string' ? rawName : ''
  // Take only the final path segment across both POSIX and Windows separators.
  const withoutNulls = input.replace(/[\0\r\n]/g, '')
  const segments = withoutNulls.split(/[\\/]+/).filter(Boolean)
  let leaf = segments.at(-1) ?? ''
  // Strip Windows drive prefix if passed alone like "C:file.png".
  leaf = leaf.replace(/^[A-Za-z]:/, '')
  // Replace forbidden filesystem & control characters with underscores.
  leaf = leaf.replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').trim()
  // Eliminate leading/trailing dots and spaces to block "." / ".." / hidden dotfile tricks.
  leaf = leaf.replace(/^\.+/, '').replace(/[. ]+$/, '').trim()
  // Collapse consecutive dots and whitespace.
  leaf = leaf.replace(/\.{2,}/g, '.').replace(/\s+/g, ' ')

  const inferredExt = mimeType ? (EXT_BY_MIME[mimeType.toLowerCase()] || '') : ''
  if (!leaf) {
    return mimeType?.toLowerCase().startsWith('image/')
      ? `screenshot${inferredExt || '.png'}`
      : `attachment${inferredExt}`
  }

  let ext = extname(leaf)
  let stem = ext ? leaf.slice(0, -ext.length) : leaf
  if (ext.length > 16 || !/^\.[A-Za-z0-9_-]+$/.test(ext)) {
    stem = leaf
    ext = ''
  }
  if (!ext && inferredExt) ext = inferredExt
  stem = stem.replace(/[. ]+$/, '').trim() || 'attachment'
  if (stem.length > 80) stem = stem.slice(0, 80).trimEnd() || 'attachment'
  let safe = `${stem}${ext.toLowerCase()}`
  if (WINDOWS_RESERVED_RE.test(safe)) safe = `_${safe}`
  return safe
}

function formatDateFolder(timestampMs: number): string {
  const d = new Date(timestampMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function parseBase64Payload(raw: string, providedMime?: string): { data: string; mimeType: string } {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('附件内容为空，无法保存')
  let mimeType = (providedMime || '').trim().toLowerCase()
  let payload = trimmed
  const dataUrlMatch = /^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,([\s\S]*)$/i.exec(trimmed)
  if (dataUrlMatch) {
    if (!mimeType && dataUrlMatch[1]) mimeType = dataUrlMatch[1].trim().toLowerCase()
    payload = dataUrlMatch[2]
  }
  const clean = payload.replace(/\s+/g, '')
  if (!clean) throw new Error('附件内容为空，无法保存')
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw new Error('附件数据编码无效，无法保存')
  }
  return { data: clean, mimeType }
}

function estimateBase64Bytes(clean: string): number {
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding)
}

export function saveAttachment(
  input: AttachmentSaveRequest | null | undefined,
  opts: SaveAttachmentOptions = {}
): AttachmentSaveResult {
  if (!input || typeof input !== 'object') {
    throw new Error('缺少附件参数，无法保存')
  }
  const maxBytes = typeof opts.maxBytes === 'number' && opts.maxBytes > 0 ? opts.maxBytes : MAX_ATTACHMENT_BYTES

  const rawLocalPath = typeof input.localPath === 'string' ? input.localPath.trim() : ''
  if (rawLocalPath) {
    if (rawLocalPath.includes('\0')) {
      throw new Error('附件路径包含非法字符')
    }
    if (!isAbsolute(rawLocalPath)) {
      throw new Error('本地附件路径必须是完整绝对路径')
    }
    const resolvedPath = resolve(rawLocalPath)
    let st
    try {
      st = statSync(resolvedPath)
    } catch {
      throw new Error(`找不到本地附件文件：${basename(resolvedPath)}`)
    }
    if (!st.isFile()) {
      throw new Error(`本地路径不是常规文件：${basename(resolvedPath)}`)
    }
    const displayName = sanitizeAttachmentName(
      typeof input.name === 'string' && input.name.trim() ? input.name : basename(resolvedPath),
      typeof input.mimeType === 'string' ? input.mimeType : undefined
    )
    const mimeType = (typeof input.mimeType === 'string' && input.mimeType.trim())
      ? input.mimeType.trim().toLowerCase()
      : inferMimeType(resolvedPath)
    return {
      name: displayName,
      path: resolvedPath,
      mimeType,
      size: st.size,
      isImage: isImageAttachment(mimeType, resolvedPath)
    }
  }

  if (typeof input.dataBase64 !== 'string') {
    throw new Error('缺少附件内容（请提供本地文件路径或文件数据）')
  }
  const { data: cleanBase64, mimeType: parsedMime } = parseBase64Payload(input.dataBase64, input.mimeType)
  const estimated = estimateBase64Bytes(cleanBase64)
  if (estimated === 0) {
    throw new Error('附件内容为空，无法保存')
  }
  if (estimated > maxBytes) {
    const limitMb = (maxBytes / (1024 * 1024)).toFixed(0)
    const actualMb = (estimated / (1024 * 1024)).toFixed(1)
    throw new Error(`附件超过 ${limitMb} MB 上限（当前约 ${actualMb} MB），请改用本地路径或压缩后重试`)
  }
  const buf = Buffer.from(cleanBase64, 'base64')
  if (buf.length === 0) {
    throw new Error('附件内容为空，无法保存')
  }
  if (buf.length > maxBytes) {
    const limitMb = (maxBytes / (1024 * 1024)).toFixed(0)
    const actualMb = (buf.length / (1024 * 1024)).toFixed(1)
    throw new Error(`附件超过 ${limitMb} MB 上限（当前 ${actualMb} MB），请改用本地路径或压缩后重试`)
  }

  const attachment = attachmentDestination(input.name, parsedMime, buf.length, opts)
  writeFileSync(attachment.path, buf)
  return attachment
}

function attachmentDestination(name: unknown, parsedMime: string, size: number, opts: SaveAttachmentOptions): AttachmentSaveResult {
  const rootDir = resolve(opts.rootDir || DEFAULT_ATTACHMENTS_ROOT)
  const now = opts.now ?? Date.now
  const randomHex = opts.randomHex ?? (() => randomBytes(4).toString('hex'))
  const safeName = sanitizeAttachmentName(name, parsedMime || undefined)
  const finalMime = parsedMime || inferMimeType(safeName)
  const ts = now()
  const rand = randomHex().replace(/[^a-z0-9]/gi, '').slice(0, 12) || '0000'
  const dayDir = join(rootDir, formatDateFolder(ts))
  const fileName = `${ts}-${rand}-${safeName}`
  const dest = resolve(dayDir, fileName)
  const rel = relative(dayDir, dest)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('附件目标路径校验失败，已拒绝写入')
  }
  mkdirSync(dayDir, { recursive: true })
  return {
    name: safeName,
    path: dest,
    mimeType: finalMime,
    size,
    isImage: isImageAttachment(finalMime, safeName)
  }
}

const UPLOAD_IDLE_MS = 10 * 60_000
const UPLOAD_ID_RE = /^[a-f0-9]{32}$/
const STAGED_NAME_RE = /^[a-f0-9]{32}\.part$/

export function createAttachmentUploads(opts: Pick<SaveAttachmentOptions, 'rootDir'> = {}) {
  const stageDir = join(resolve(opts.rootDir || DEFAULT_ATTACHMENTS_ROOT), '.pending-attachments')
  const uploads = new Map<string, {
    path: string
    name?: string
    mimeType: string
    sizeBytes: number
    totalChunks: number
    nextIndex: number
    bytesWritten: number
    timer?: ReturnType<typeof setTimeout>
  }>()

  function cancel(uploadId: string): boolean {
    const upload = uploads.get(uploadId)
    if (!upload) return false
    clearTimeout(upload.timer)
    uploads.delete(uploadId)
    rmSync(upload.path, { force: true })
    return true
  }

  function sweepExpired() {
    const cutoff = Date.now() - UPLOAD_IDLE_MS
    for (const entry of readdirSync(stageDir, { withFileTypes: true })) {
      if (!entry.isFile() || !STAGED_NAME_RE.test(entry.name)) continue
      const path = join(stageDir, entry.name)
      const stat = statSync(path, { throwIfNoEntry: false })
      if (stat && stat.mtimeMs < cutoff) rmSync(path, { force: true })
    }
  }

  function saveChunk(input: AttachmentChunkRequest): { attachment?: AttachmentSaveResult } {
    const uploadId = input?.uploadId
    if (typeof uploadId !== 'string' || !UPLOAD_ID_RE.test(uploadId)) throw new Error('附件上传编号无效')
    try {
      const { chunkIndex, totalChunks, sizeBytes, dataBase64, name, mimeType } = input
      if (sizeBytes > MAX_ATTACHMENT_BYTES) throw new Error('附件超过 25 MB 上限，请压缩后重试')
      if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 ||
          !Number.isSafeInteger(totalChunks) || totalChunks < 1 || totalChunks > sizeBytes ||
          !Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
        throw new Error('附件分片大小或顺序无效，请重新上传')
      }
      let upload = uploads.get(uploadId)
      if (upload ? upload.nextIndex !== chunkIndex || upload.totalChunks !== totalChunks || upload.sizeBytes !== sizeBytes
        : chunkIndex !== 0) {
        throw new Error('附件分片顺序无效或上传已过期，请重新上传')
      }
      const remainingBytes = sizeBytes - (upload?.bytesWritten ?? 0)
      if (typeof dataBase64 !== 'string' || !dataBase64 || dataBase64.length > Math.ceil(remainingBytes / 3) * 4) {
        throw new Error('附件分片长度无效，请重新上传')
      }
      const bytes = Buffer.from(dataBase64, 'base64')
      if (!bytes.length || bytes.toString('base64') !== dataBase64) {
        throw new Error('附件分片编码无效，请重新上传')
      }
      const remainingChunks = totalChunks - chunkIndex - 1
      const bytesLeft = remainingBytes - bytes.length
      if (bytesLeft < remainingChunks || (remainingChunks === 0 && bytesLeft !== 0)) {
        throw new Error('附件总大小校验失败，请重新上传')
      }

      if (!upload) {
        if (uploads.size >= MAX_ATTACHMENTS_PER_MESSAGE) throw new Error('正在上传的附件过多，请稍后重试')
        mkdirSync(stageDir, { recursive: true })
        sweepExpired()
        const path = join(stageDir, randomBytes(16).toString('hex') + '.part')
        writeFileSync(path, '', { flag: 'wx' })
        upload = {
          path, name, mimeType: typeof mimeType === 'string' ? mimeType.trim().toLowerCase() : '',
          sizeBytes, totalChunks, nextIndex: 0, bytesWritten: 0
        }
        uploads.set(uploadId, upload)
      }
      appendFileSync(upload.path, bytes)
      upload.bytesWritten += bytes.length
      clearTimeout(upload.timer)
      if (remainingChunks === 0) {
        if (statSync(upload.path).size !== sizeBytes) throw new Error('附件总大小校验失败，请重新上传')
        const attachment = attachmentDestination(upload.name, upload.mimeType, sizeBytes, opts)
        renameSync(upload.path, attachment.path)
        uploads.delete(uploadId)
        return { attachment }
      }
      upload.nextIndex++
      upload.timer = setTimeout(() => {
        try { cancel(uploadId) } catch { /* Retry stale-file cleanup on the next upload. */ }
      }, UPLOAD_IDLE_MS)
      return {}
    } catch (error) {
      cancel(uploadId)
      throw error
    }
  }

  return {
    saveChunk,
    cancel,
    dispose() {
      for (const id of uploads.keys()) {
        try { cancel(id) } catch { /* Stale files are swept on the next upload. */ }
      }
    }
  }
}

export function normalizeAttachments(raw: unknown): AttachmentInput[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error('附件列表格式无效')
  if (raw.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error(`单次最多支持附带 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`)
  }
  const result: AttachmentInput[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw new Error('附件项格式无效')
    const rec = item as Record<string, unknown>
    const rawPath = typeof rec.path === 'string' ? rec.path.trim() : ''
    if (!rawPath || rawPath.includes('\0')) throw new Error('附件缺少有效的文件路径')
    const mimeType = typeof rec.mimeType === 'string' && rec.mimeType.trim() ? rec.mimeType.trim() : undefined
    const name = sanitizeAttachmentName(
      typeof rec.name === 'string' && rec.name.trim() ? rec.name : basename(rawPath),
      mimeType
    )
    const size = typeof rec.size === 'number' && Number.isFinite(rec.size) && rec.size >= 0
      ? Math.floor(rec.size)
      : undefined
    result.push({
      name,
      path: rawPath,
      ...(mimeType ? { mimeType } : {}),
      ...(size !== undefined ? { size } : {})
    })
  }
  return result
}

export function formatAttachmentManifest(attachments?: AttachmentInput[]): string {
  if (!attachments || attachments.length === 0) return ''
  const lines = [
    `【附件绝对路径清单（共 ${attachments.length} 个，请直接按完整路径读取查看图片/视频/文件）】`,
    ...attachments.map((att, idx) => {
      const meta = [att.mimeType, formatAttachmentSize(att.size)].filter(Boolean).join(', ')
      return `- ${idx + 1}. ${att.name}${meta ? ` (${meta})` : ''}：${att.path}`
    })
  ]
  return lines.join('\n')
}

export function appendAttachments(text: string, attachments?: AttachmentInput[]): string {
  const trimmed = text.trim()
  const manifest = formatAttachmentManifest(attachments)
  if (!manifest) return trimmed
  if (!trimmed) {
    return `（主人仅发送了附件，未附带额外文字说明，请直接查看以下附件）\n\n${manifest}`
  }
  return `${trimmed}\n\n${manifest}`
}

export function defaultTitleFromAttachments(attachments: AttachmentInput[]): string {
  if (!attachments.length) return ''
  if (attachments.length === 1) return `查看附件：${attachments[0].name}`
  return `查看 ${attachments.length} 个附件：${attachments[0].name} 等`
}

export function resolveTextOrAttachments(rawText: unknown, rawAttachments: unknown): {
  text: string
  attachments: AttachmentInput[]
  combined: string
} {
  const attachments = normalizeAttachments(rawAttachments)
  const text = typeof rawText === 'string' ? rawText.trim() : ''
  if (!text && attachments.length === 0) {
    throw new Error('请先填写内容或添加附件')
  }
  return {
    text,
    attachments,
    combined: appendAttachments(text, attachments)
  }
}

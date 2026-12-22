import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, ClipboardEvent, DragEvent } from 'react'
import {
  extractClipboardFiles, fileLocalPath, fileTypeLabel, formatBytesLabel,
  isLikelyImage, MAX_ATTACHMENT_UPLOAD_BYTES
} from './attachment-helpers'
import { ATTACHMENT_CHUNK_BASE64_CHARS, MIN_ATTACHMENT_CHUNK_BASE64_CHARS } from './protocol'
import type { AttachmentInput, AttachmentSaveRequest, AttachmentSaveResult } from './protocol'

export { extractClipboardFiles, fileLocalPath, fileTypeLabel, formatBytesLabel, isLikelyImage }

const MAX_UPLOAD_BYTES = MAX_ATTACHMENT_UPLOAD_BYTES

export type PendingAttachment = {
  id: string
  name: string
  path: string
  mimeType: string
  size: number
  isImage: boolean
  previewUrl?: string
  uploading?: boolean
  error?: string
}

let nextLocalId = 1

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.onerror = () => reject(new Error('读取本地文件失败，请重试'))
    reader.readAsDataURL(file)
  })
}

let safeChunkChars = ATTACHMENT_CHUNK_BASE64_CHARS

function attachmentErrorMessage(error: unknown): string {
  return error && typeof error === 'object' && 'message' in error
    ? String(error.message || '') : String(error || '')
}

function isAttachmentFrameTooLarge(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  return /message too large|too_large/i.test(attachmentErrorMessage(error) + ' ' + code)
}

async function saveFile(payload: AttachmentSaveRequest, sizeBytes: number): Promise<AttachmentSaveResult> {
  const data = payload.dataBase64
  if (payload.localPath || !data) return window.orca.plugin.request('attachments.save', payload)

  let limit = safeChunkChars
  if (data.length < limit) {
    try {
      return await window.orca.plugin.request('attachments.save', payload)
    } catch (error) {
      if (!isAttachmentFrameTooLarge(error)) throw error
      limit = Math.max(MIN_ATTACHMENT_CHUNK_BASE64_CHARS, limit / 2)
    }
  }

  for (;;) {
    const uploadId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
    const totalChunks = Math.ceil(data.length / limit)
    try {
      for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
        const start = chunkIndex * limit
        const { attachment } = await window.orca.plugin.request('attachments.saveChunk', {
          uploadId, chunkIndex, totalChunks, sizeBytes,
          dataBase64: data.slice(start, start + limit),
          ...(chunkIndex === 0 ? { name: payload.name?.slice(0, 256), mimeType: payload.mimeType?.slice(0, 256) } : {})
        })
        if (attachment) {
          safeChunkChars = Math.min(safeChunkChars, limit)
          return attachment
        }
      }
      throw new Error('附件上传未完成，请重试')
    } catch (error) {
      await window.orca.plugin.request('attachments.cancelUpload', { uploadId }).catch(() => {})
      if (!isAttachmentFrameTooLarge(error) || limit <= MIN_ATTACHMENT_CHUNK_BASE64_CHARS) throw error
      limit = Math.max(MIN_ATTACHMENT_CHUNK_BASE64_CHARS, limit / 2)
    }
  }
}

function fallbackAttachmentName(file: File): string {
  if (file.name && file.name.trim()) return file.name.trim()
  const mime = (file.type || '').toLowerCase()
  const ext = mime === 'image/jpeg' ? '.jpg'
    : mime === 'image/webp' ? '.webp'
    : mime === 'image/gif' ? '.gif'
    : mime === 'video/mp4' ? '.mp4'
    : mime === 'application/pdf' ? '.pdf'
    : mime.startsWith('image/') ? '.png'
    : ''
  return `${mime.startsWith('image/') ? 'screenshot' : 'attachment'}${ext}`
}

function revokeUrl(url?: string) {
  if (url && url.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    try { URL.revokeObjectURL(url) } catch { /* ignore */ }
  }
}

export function useAttachments(onError?: (msg: string) => void) {
  const [items, setItems] = useState<PendingAttachment[]>([])
  const [error, setError] = useState('')
  const [dragging, setDragging] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const mountedRef = useRef(true)
  const urlsRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      for (const url of urlsRef.current) revokeUrl(url)
      urlsRef.current.clear()
    }
  }, [])

  const reportError = useCallback((msg: string) => {
    if (!mountedRef.current) return
    setError(msg)
    onError?.(msg)
  }, [onError])

  const remove = useCallback((id: string) => {
    setItems(prev => {
      const target = prev.find(item => item.id === id)
      if (target?.previewUrl) {
        revokeUrl(target.previewUrl)
        urlsRef.current.delete(target.previewUrl)
      }
      return prev.filter(item => item.id !== id)
    })
  }, [])

  const clear = useCallback(() => {
    setItems(prev => {
      for (const item of prev) {
        if (item.previewUrl) {
          revokeUrl(item.previewUrl)
          urlsRef.current.delete(item.previewUrl)
        }
      }
      return []
    })
    setError('')
  }, [])

  const addFiles = useCallback(async (input: File[] | FileList) => {
    const files = Array.from(input || [])
    if (!files.length) return
    setError('')
    for (const file of files) {
      const id = `att-${nextLocalId++}`
      const localPath = fileLocalPath(file as File & { path?: unknown })
      const name = fallbackAttachmentName(file)
      const mimeType = file.type || ''
      const isImage = isLikelyImage({ type: mimeType, name })

      if (!localPath && file.size > MAX_UPLOAD_BYTES) {
        const mb = (file.size / (1024 * 1024)).toFixed(1)
        reportError(`${name} 超过 25 MB 上限（当前 ${mb} MB），请改用本地文件路径或压缩后重试`)
        continue
      }

      let previewUrl: string | undefined
      if (isImage && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        try {
          previewUrl = URL.createObjectURL(file)
          urlsRef.current.add(previewUrl)
        } catch { /* ignore preview error */ }
      }

      const placeholder: PendingAttachment = {
        id,
        name,
        path: '',
        mimeType,
        size: file.size || 0,
        isImage,
        previewUrl,
        uploading: true
      }
      if (mountedRef.current) setItems(prev => [...prev, placeholder])

      try {
        const payload = localPath
          ? { localPath, name, ...(mimeType ? { mimeType } : {}) }
          : { dataBase64: await readFileAsBase64(file), name, ...(mimeType ? { mimeType } : {}) }
        const saved = await saveFile(payload, file.size)
        if (!mountedRef.current) {
          if (previewUrl) {
            revokeUrl(previewUrl)
            urlsRef.current.delete(previewUrl)
          }
          continue
        }
        setItems(prev => prev.map(entry => entry.id === id ? {
          id,
          name: saved.name,
          path: saved.path,
          mimeType: saved.mimeType,
          size: saved.size,
          isImage: saved.isImage,
          previewUrl: entry.previewUrl,
          uploading: false
        } : entry))
      } catch (err) {
        const message = isAttachmentFrameTooLarge(err)
          ? '附件上传数据超出传输限制，请重试或改用本地文件路径'
          : attachmentErrorMessage(err) || '附件保存失败，请重试'
        if (previewUrl) {
          revokeUrl(previewUrl)
          urlsRef.current.delete(previewUrl)
        }
        if (mountedRef.current) {
          setItems(prev => prev.filter(entry => entry.id !== id))
          reportError(message)
        }
      }
    }
  }, [reportError])

  const handlePaste = useCallback((e: ClipboardEvent<HTMLElement>) => {
    const files = extractClipboardFiles(e.clipboardData)
    if (!files.length) return
    e.preventDefault()
    void addFiles(files)
  }, [addFiles])

  const handleDragOver = useCallback((e: DragEvent<HTMLElement>) => {
    if (!e.dataTransfer) return
    const types = Array.from(e.dataTransfer.types || [])
    if (types.length && !types.includes('Files')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    if (!dragging) setDragging(true)
  }, [dragging])

  const handleDragLeave = useCallback((e: DragEvent<HTMLElement>) => {
    const related = e.relatedTarget as Node | null
    if (related && e.currentTarget.contains(related)) return
    setDragging(false)
  }, [])

  const handleDrop = useCallback((e: DragEvent<HTMLElement>) => {
    setDragging(false)
    const files = Array.from(e.dataTransfer?.files || [])
    if (!files.length) return
    e.preventDefault()
    e.stopPropagation()
    void addFiles(files)
  }, [addFiles])

  const openPicker = useCallback(() => {
    fileInputRef.current?.click()
  }, [])

  const handleFileChange = useCallback((e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : []
    e.target.value = ''
    if (files.length) void addFiles(files)
  }, [addFiles])

  const uploading = useMemo(() => items.some(item => item.uploading), [items])
  const readyAttachments = useMemo<AttachmentInput[]>(() =>
    items
      .filter(item => !item.uploading && !item.error && item.path)
      .map(item => ({
        name: item.name,
        path: item.path,
        ...(item.mimeType ? { mimeType: item.mimeType } : {}),
        ...(item.size >= 0 ? { size: item.size } : {})
      })),
  [items])

  return {
    items,
    uploading,
    error,
    clearError: useCallback(() => setError(''), []),
    dragging,
    readyAttachments,
    addFiles,
    remove,
    clear,
    handlePaste,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    openPicker,
    fileInputProps: {
      ref: fileInputRef,
      type: 'file' as const,
      multiple: true,
      style: { display: 'none' },
      onChange: handleFileChange
    }
  }
}

export function AttachButton({
  disabled,
  onClick,
  title = '添加附件（支持粘贴截图或拖入文件）'
}: {
  disabled?: boolean
  onClick: () => void
  title?: string
}) {
  return (
    <button
      type="button"
      className="attBtn"
      disabled={disabled}
      onClick={onClick}
      title={title}
      aria-label="添加附件"
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
    </button>
  )
}

export function AttachmentPreview({
  items,
  error,
  onRemove,
  onDismissError
}: {
  items: PendingAttachment[]
  error?: string
  onRemove: (id: string) => void
  onDismissError?: () => void
}) {
  if (!items.length && !error) return null
  return (
    <div className="attArea">
      {items.length > 0 && (
        <div className="attStrip" role="list" aria-label="已添加附件">
          {items.map(item => (
            <div
              key={item.id}
              role="listitem"
              className={'attChip' + (item.uploading ? ' isUploading' : '') + (item.error ? ' isError' : '')}
              title={item.error || item.path || item.name}
            >
              {item.isImage && item.previewUrl ? (
                <img className="attThumb" src={item.previewUrl} alt={item.name} />
              ) : (
                <span className="attKind">{fileTypeLabel(item.name, item.mimeType)}</span>
              )}
              <span className="attMeta">
                <span className="attName">{item.name}</span>
                {item.uploading ? (
                  <small className="attStatus">上传中…</small>
                ) : !item.isImage && item.size > 0 ? (
                  <small className="attSize">{formatBytesLabel(item.size)}</small>
                ) : null}
              </span>
              <button
                type="button"
                className="attRemove"
                onClick={() => onRemove(item.id)}
                aria-label={`移除附件 ${item.name}`}
                title="移除附件"
              >×</button>
            </div>
          ))}
        </div>
      )}
      {error && (
        <div className="attError" role="alert">
          <span>{error}</span>
          {onDismissError && (
            <button type="button" className="attErrorClose" onClick={onDismissError} aria-label="关闭提示">×</button>
          )}
        </div>
      )}
    </div>
  )
}

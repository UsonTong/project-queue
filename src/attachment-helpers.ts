export const MAX_ATTACHMENT_UPLOAD_BYTES = 25 * 1024 * 1024
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|avif)$/i

export function fileLocalPath(file: { path?: unknown }): string {
  return typeof file.path === 'string' && file.path.trim() ? file.path.trim() : ''
}

export function isLikelyImage(file: { type?: string; name?: string }): boolean {
  if (file.type && file.type.toLowerCase().startsWith('image/')) return true
  return Boolean(file.name && IMAGE_EXT_RE.test(file.name))
}

export function fileTypeLabel(name: string, mimeType?: string): string {
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(name || '')
  if (match) return match[1].toUpperCase()
  const mime = (mimeType || '').toLowerCase()
  if (mime.startsWith('video/')) return '视频'
  if (mime.startsWith('audio/')) return '音频'
  if (mime.startsWith('image/')) return '图片'
  if (mime === 'application/pdf') return 'PDF'
  if (mime.startsWith('text/')) return '文本'
  return '文件'
}

export function formatBytesLabel(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function extractClipboardFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return []
  const collected: File[] = []
  if (data.items && data.items.length > 0) {
    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i]
      if (item.kind === 'file') {
        const file = item.getAsFile()
        if (file) collected.push(file)
      }
    }
  }
  if (!collected.length && data.files && data.files.length > 0) {
    for (let i = 0; i < data.files.length; i++) {
      collected.push(data.files[i])
    }
  }
  return collected
}

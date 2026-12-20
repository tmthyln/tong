// Shared by webpage import (server Content-Type) and file upload (browser File.type).

// Content-Types servers use when they don't know (or won't say) what a file is.
export const GENERIC_BINARY_MIMETYPES = new Set([
  'application/octet-stream',
  'binary/octet-stream',
  'application/download',
  'application/x-download',
  'application/force-download',
])

export const EXTENSION_MIMETYPES: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xlsm: 'application/vnd.ms-excel.sheet.macroenabled.12',
  xlsb: 'application/vnd.ms-excel.sheet.binary.macroenabled.12',
  xls: 'application/vnd.ms-excel',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odt: 'application/vnd.oasis.opendocument.text',
  numbers: 'application/vnd.apple.numbers',
  csv: 'text/csv',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  html: 'text/html',
  htm: 'text/html',
  xml: 'application/xml',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  gif: 'image/gif',
  bmp: 'image/bmp',
}

/**
 * Keep a specific mimetype; infer a missing or generic binary one from the
 * file's magic bytes, then the extension of `path` (a URL path or filename).
 */
export function inferGenericMimetype(contentType: string, path: string, data: ArrayBuffer): string {
  // Some platforms label Markdown with the pre-RFC 7763 name.
  if (contentType === 'text/x-markdown') return 'text/markdown'
  if (contentType && !GENERIC_BINARY_MIMETYPES.has(contentType)) return contentType
  const head = new Uint8Array(data, 0, Math.min(5, data.byteLength))
  if (String.fromCharCode(...head) === '%PDF-') return 'application/pdf'
  const ext = path.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase()
  return (ext && EXTENSION_MIMETYPES[ext]) || contentType || 'application/octet-stream'
}

import { readPortalVideo, UUID, type PortalVideo } from './subtitles/settings.ts'
import { MAX_UPLOAD_BYTES } from './upload.ts'

/**
 * A video handed over from somewhere else — a client portal built on Frame.io —
 * as a Frame.io link that only lasts a while.
 *
 * It arrives in the address's fragment,
 * `/importar#importar=<link>&nombre=<name>&portal=<project>&frameio=<file>`,
 * which the browser never sends to any server: while it lasts the link is a key
 * to the video, and a query string ends up in logs. From there it waits in this
 * tab until the editor of the project picked downloads it — in the browser, the
 * way a dropped file arrives, so it takes the same road to the viewer, the wave,
 * storage and Transcribir.
 */
export interface PortalImport {
  url: string
  name: string
  /** Which video in the portal it is, when the portal says: what «Enviar al portal» sends back to. */
  video?: PortalVideo
  /**
   * The sequence picked for it at /importar, one already worked on — the
   * earlier cut of the same piece, say. That one is offered the video even
   * though it is tied to another of the portal's, and taking it ties it here.
   */
  sequence?: string
}

const KEY = 'captio:importar'
const MAX_NAME = 200

/**
 * Only Frame.io's own hosts, over https. Anyone can send a link to /importar;
 * one that names somewhere else is not followed, and the download is checked
 * again where its redirects end.
 */
export function isFrameioUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' && (u.hostname === 'frame.io' || u.hostname.endsWith('.frame.io'))
  } catch {
    return false
  }
}

/**
 * A link pasted into the viewer, as an import: Frame.io's own download link, or
 * the one the portal hands over. Null when it is not Frame.io's. The name is the
 * file's, when the link's path ends in one.
 */
export function linkedImport(raw: string): PortalImport | null {
  const url = raw.trim()
  if (!isFrameioUrl(url)) return null
  let name = ''
  try { name = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '') } catch { /* a malformed escape: no name */ }
  return { url, name: /\.[a-z0-9]{2,4}$/i.test(name) ? name.slice(0, MAX_NAME) : 'Vídeo de Frame.io' }
}

/** What an /importar address carries, or null when it carries nothing that may be fetched. */
export function readImportHash(hash: string): PortalImport | null {
  const p = new URLSearchParams(hash.replace(/^#/, ''))
  const url = p.get('importar') ?? ''
  if (!isFrameioUrl(url)) return null
  const name = (p.get('nombre') ?? '').trim().slice(0, MAX_NAME) || 'Vídeo de Frame.io'
  const video = readPortalVideo({ project: p.get('portal'), file: p.get('frameio'), name })
  return { url, name, ...(video ? { video } : {}) }
}

/*
 * Kept for this tab only, from /importar to the editor of the project picked,
 * and read through useSyncExternalStore: the server has no tab, so its render
 * and the first client one agree on nothing waiting, and what waits follows.
 * The snapshot is the stored text — equal from one read to the next, which a
 * freshly parsed object would never be.
 */
const listeners = new Set<() => void>()

export function subscribeImport(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function readStoredImport(): string {
  try {
    return sessionStorage.getItem(KEY) ?? ''
  } catch {
    return ''
  }
}

/** What was stored, checked again: storage is not where it was checked. */
export function parseStoredImport(raw: string): PortalImport | null {
  try {
    const item = JSON.parse(raw || 'null') as Partial<PortalImport> | null
    if (!item || typeof item.url !== 'string' || !isFrameioUrl(item.url) || typeof item.name !== 'string') return null
    const video = readPortalVideo(item.video)
    const sequence = typeof item.sequence === 'string' && UUID.test(item.sequence) ? item.sequence : undefined
    return { url: item.url, name: item.name.slice(0, MAX_NAME), ...(video ? { video } : {}), ...(sequence ? { sequence } : {}) }
  } catch {
    return null
  }
}

export function keepImport(item: PortalImport): void {
  try { sessionStorage.setItem(KEY, JSON.stringify(item)) } catch { /* storage refused: it lasts this page only */ }
  listeners.forEach(l => l())
}

export function dropImport(): void {
  try { sessionStorage.removeItem(KEY) } catch { /* nothing kept to drop */ }
  listeners.forEach(l => l())
}

const GB = 1024 ** 3

/**
 * The video as a file, the way one dropped on the page would be.
 *
 * Frame.io answers cross-origin requests for both its light copy and the
 * original (checked 2026-12-05), so this needs nothing of a server. `onProgress`
 * gets whole percents, or null when the size is not announced.
 */
export async function fetchImport(
  item: PortalImport,
  onProgress: (percent: number | null) => void,
  signal?: AbortSignal,
): Promise<File> {
  let res: Response
  try {
    res = await fetch(item.url, { signal })
  } catch (err) {
    if (signal?.aborted) throw err
    // A page of Frame.io's (a share or review link) does not let another site read it: only the file does.
    throw new Error('Frame.io no deja descargar ese enlace desde aquí: usa «Subtitular en captio» en el portal o el enlace de descarga del archivo.')
  }
  // Signed links that have run out answer 403; a deleted file 404.
  if (res.status === 403 || res.status === 404 || res.status === 410) {
    throw new Error('El enlace ha caducado: vuelve a abrir el vídeo desde el portal.')
  }
  if (!res.ok || !res.body) throw new Error(`Frame.io no ha dado el vídeo (${res.status}).`)
  if (!isFrameioUrl(res.url)) throw new Error('El enlace no lleva a Frame.io: no lo descargo.')
  // A share or review link answers with Frame.io's page, not the file.
  if (/^text\//.test(res.headers.get('content-type') ?? '')) {
    await res.body.cancel()
    throw new Error('Ese enlace abre la página de Frame.io, no el archivo: usa «Subtitular en captio» en el portal o el enlace de descarga.')
  }

  const total = Number(res.headers.get('content-length')) || 0
  if (total > MAX_UPLOAD_BYTES) {
    throw new Error(`Pesa más de ${MAX_UPLOAD_BYTES / GB} GB: ábrelo desde el portal en calidad ligera.`)
  }

  const reader = res.body.getReader()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let got = 0
  onProgress(total ? 0 : null)
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value as Uint8Array<ArrayBuffer>)
    got += value.byteLength
    // Without an announced size the cap is checked as the bytes arrive.
    if (got > MAX_UPLOAD_BYTES) {
      await reader.cancel()
      throw new Error(`Pesa más de ${MAX_UPLOAD_BYTES / GB} GB: ábrelo desde el portal en calidad ligera.`)
    }
    if (total) onProgress(Math.min(100, Math.floor((got / total) * 100)))
  }
  return new File(chunks, item.name, { type: res.headers.get('content-type') ?? '' })
}

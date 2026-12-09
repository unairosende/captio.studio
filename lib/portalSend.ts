import { readPortalVideo } from './subtitles/settings.ts'

/**
 * «Enviar al portal»: one language of a sequence opened from Keweke's client
 * portal, sent back to the same video there.
 *
 * The browser builds the file, the same one Entregar would download, so what
 * goes is what is on screen, saved or not. This server only adds the key the
 * portal knows captio by: it never reaches the browser, and with it the portal
 * treats the request as Keweke's team saving subtitles. Every subtitle sent
 * lands the way an upload in the portal does — a new language hidden until
 * someone publishes it there.
 */
export interface PortalSend {
  project: string
  file: string
  /** As the portal stores it: 'es', 'en', 'pt-br'. */
  idioma: string
  /** WebVTT. */
  texto: string
  /** The sequence's name, for the portal to say where it came from. */
  nombre: string
  /**
   * The language's name, for one the portal cannot name from its code: the
   * tab's own («Vlaams» for a code typed by hand, vla). Null for the rest.
   */
  etiqueta: string | null
  /**
   * The sequence, for the client's review link the portal shows beside the
   * video. Unchecked here: linkForSequence refuses anything that is not one of
   * this organisation's sequences. Null for one never saved.
   */
  sequence: string | null
}

/** The portal's own ceiling for one subtitle file. */
export const MAX_PORTAL_TEXT = 1024 * 1024
/** The portal's own ceiling for a language's name. */
export const MAX_PORTAL_ETIQUETA = 40

/** A language code as the portal stores it (BCP-47 in lower case: 'es', 'nl-be'). The portal's own pattern. */
export const PORTAL_IDIOMA = /^[a-z]{2,3}(-[a-z0-9]{2,8}){0,3}$/

/** A request body, checked: the browser's to write, so nothing in it is taken on trust. */
export function readPortalSend(raw: unknown): PortalSend | null {
  const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const video = readPortalVideo(v)
  const idioma = typeof v.idioma === 'string' ? v.idioma.trim().toLowerCase() : ''
  const texto = typeof v.texto === 'string' ? v.texto : ''
  if (!video || !PORTAL_IDIOMA.test(idioma) || !texto.startsWith('WEBVTT') || texto.length > MAX_PORTAL_TEXT) return null
  const nombre = typeof v.nombre === 'string' ? v.nombre.trim().slice(0, 200) : ''
  const sequence = typeof v.sequence === 'string' ? v.sequence : null
  const etiqueta = typeof v.etiqueta === 'string' ? v.etiqueta.replace(/\s+/g, ' ').trim().slice(0, MAX_PORTAL_ETIQUETA) || null : null
  return { project: video.project, file: video.file, idioma, texto, nombre, etiqueta, sequence }
}

/** What captio tells the person who pressed the button, from the portal's answer. */
export interface PortalReply {
  /** Whether the client already sees that language; null when the portal does not say. */
  publicado: boolean | null
  /** The video in the portal, for the team to open; only ever on the portal's own origin. */
  url: string | null
}

/**
 * The portal's success body, checked: a link from it lands in a team member's
 * browser, so it has to point at the portal and nowhere else.
 */
export function readPortalReply(raw: unknown, portalUrl: string): PortalReply {
  const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const origin = new URL(portalUrl).origin
  return {
    publicado: typeof v.publicado === 'boolean' ? v.publicado : null,
    url: typeof v.url === 'string' && v.url.startsWith(origin + '/') ? v.url : null,
  }
}

export interface PortalConfig {
  /** The portal's API endpoint, https://…/api/frameio. */
  url: string
  key: string
  /** The one organisation whose team the portal is for. */
  orgId: string
}

/*
 * shortcut: one portal and one organisation, from the environment. captio has
 * a single customer with a portal of its own; a second one would want these in
 * a table, per organisation.
 */
export function portalConfig(env: Record<string, string | undefined> = process.env): PortalConfig | null {
  const url = env.PORTAL_SUBTITLES_URL ?? ''
  const key = env.PORTAL_KEY ?? ''
  const orgId = env.PORTAL_ORG_ID ?? ''
  // http only to a portal running on this machine, to try the two together.
  const reachable = url.startsWith('https://') || /^http:\/\/localhost[:/]/.test(url)
  return reachable && key.length >= 32 && orgId ? { url, key, orgId } : null
}

/**
 * Where the team picks a video in the portal (portal.html, opened from
 * «Sustituir»), and whose messages bring it back: the portal's origin, for its
 * own organisation only. Null for everybody else, who have no portal.
 */
export function portalOrigin(orgId: string, env: Record<string, string | undefined> = process.env): string | null {
  const config = portalConfig(env)
  return config && config.orgId === orgId && URL.canParse(config.url) ? new URL(config.url).origin : null
}

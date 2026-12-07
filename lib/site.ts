/**
 * Where this deployment lives, for the files that have to print absolute URLs.
 *
 * A sitemap with relative paths is not a sitemap, and a crawler given the wrong
 * host indexes the preview deployment instead of the product. The fallback is
 * the real domain rather than localhost for the same reason: if the variable is
 * missing in production, being wrong about the path is recoverable and being
 * wrong about the host is not.
 */
export const SITE_URL = (process.env.NEXT_PUBLIC_APP_URL ?? 'https://captio.studio').replace(/\/+$/, '')

/**
 * `raw` as a path on this site, or `fallback` when it would leave it.
 *
 * Read by the browser's own URL parser, not by a prefix test: `/\evil.com` and
 * `/<tab>/evil.com` both start with one slash and both land on evil.com.
 */
export function sameSitePath(raw: string, fallback: string): string {
  const base = 'https://captio.invalid'
  try {
    const url = new URL(raw, base)
    return raw.startsWith('/') && url.origin === base ? url.pathname + url.search + url.hash : fallback
  } catch {
    return fallback
  }
}

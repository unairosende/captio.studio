/**
 * A window of our own, for the picture to live in apart from the page.
 *
 * Blank and from this origin, so React can render into it through a portal
 * and every handler stays this page's: the sheet seeks the video in the other
 * window exactly as it seeks the one beside it. It has none of the page's
 * styles until they are copied over, and the html element's attributes with
 * them — the font and the theme hang there. Opened on the click itself: a
 * browser lets a page open a window only while the person is pressing
 * something, and Safari counts nothing that happens after an await.
 *
 * Null when the browser refuses (a popup blocker).
 */
export function openPopout(title: string): Window | null {
  const win = window.open('', '_blank', 'popup,width=960,height=600')
  if (!win) return null

  const doc = win.document
  doc.title = title
  for (const a of document.documentElement.attributes) doc.documentElement.setAttribute(a.name, a.value)
  for (const a of document.body.attributes) doc.body.setAttribute(a.name, a.value)
  for (const node of document.head.querySelectorAll('link[rel="stylesheet"], style')) {
    const copy = doc.importNode(node, true) as HTMLElement
    // A blank window's relative URLs are not reliably this page's: the sheet goes by its full address.
    if (node instanceof HTMLLinkElement) copy.setAttribute('href', node.href)
    doc.head.appendChild(copy)
  }
  return win
}

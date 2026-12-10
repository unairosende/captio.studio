/**
 * What review left on a project or a sequence, said from outside the editor.
 *
 * In the cells' own colours (ui.css, .review-tag): orange while a comment —
 * the team's or the client's — or a client's proposal is still open, green
 * once everything is closed, nothing before anyone has reviewed. Discarded
 * proposals are deleted, so they count neither way. The counts come from the summaries in lib/db, so
 * a card says it without opening anything.
 */
export default function ReviewTag({ open, done }: { open: number; done: number }) {
  if (open > 0) {
    return (
      <span className="review-tag" data-review="open" title="Comentarios sin resolver, del equipo o del cliente, y propuestas del cliente sin aplicar">
        {open} nota{open === 1 ? '' : 's'} pendiente{open === 1 ? '' : 's'}
      </span>
    )
  }
  if (done > 0) {
    return (
      <span className="review-tag" data-review="done" title="Todos los comentarios están resueltos y las propuestas del cliente, aplicadas">
        Revisión cerrada
      </span>
    )
  }
  return null
}

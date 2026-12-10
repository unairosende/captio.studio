/**
 * What review left on a project or a sequence, said from outside the editor.
 *
 * In the cells' own colours (ui.css, .review-tag): orange while a comment or a
 * client's proposal is still open, green once everything is closed, nothing
 * before anyone has reviewed. The counts come from the summaries in lib/db, so
 * a card says it without opening anything.
 */
export default function ReviewTag({ open, done }: { open: number; done: number }) {
  if (open > 0) {
    return (
      <span className="review-tag" data-review="open" title="Comentarios y propuestas del cliente sin cerrar">
        {open} nota{open === 1 ? '' : 's'} pendiente{open === 1 ? '' : 's'}
      </span>
    )
  }
  if (done > 0) return <span className="review-tag" data-review="done">Revisión cerrada</span>
  return null
}

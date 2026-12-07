'use client'

import Dialog from '@/components/Dialog'

import CommentThread from './CommentThread'

/**
 * The thread on one cue, in a dialog: how the client's review view shows it.
 * The editor shows the same thread in its Comentarios panel instead.
 */

type Props = Omit<Parameters<typeof CommentThread>[0], 'framed'> & { onClose: () => void }

export default function CommentsPanel({ onClose, ...thread }: Props) {
  return (
    <Dialog label={`Comentarios del cue ${thread.cueIndex}`} width="420px" height="64vh" onClose={onClose}>
      <div className="panel-head">
        <span className="panel-title">Comentarios del #{thread.cueIndex}</span>
        <button className="btn btn-quiet btn-icon panel-close" onClick={onClose} aria-label="Cerrar los comentarios">×</button>
      </div>
      <CommentThread {...thread} framed />
    </Dialog>
  )
}

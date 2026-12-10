/**
 * The keyboard, written down once.
 *
 * The dialog in the editor prints this, and the design guide prints the same
 * list: a shortcut that is not written here does not exist, the same way a
 * piece that is not in the style guide does not. ⌘ stands for Ctrl on
 * Windows and Linux, and the dialog says so.
 */

export interface Shortcut {
  keys: string
  does: string
}

export interface ShortcutGroup {
  title: string
  items: Shortcut[]
}

export const SHORTCUTS: ShortcutGroup[] = [
  {
    title: 'En todas partes',
    items: [
      { keys: '⌘K', does: 'Buscar o ejecutar cualquier acción' },
      { keys: '⌘/', does: 'Ver estos atajos' },
      { keys: 'Esc', does: 'Cerrar el diálogo, el menú o la corrección' },
    ],
  },
  {
    title: 'La secuencia',
    items: [
      { keys: '⌘S', does: 'Guardar' },
      { keys: '⌘E', does: 'Exportar la pestaña en pantalla' },
      { keys: '⌘Z', does: 'Deshacer' },
      { keys: '⇧⌘Z', does: 'Rehacer' },
      { keys: '⌘F', does: 'Buscar en los cues' },
      { keys: '⏎ · ⇧⏎', does: 'Siguiente y anterior resultado de la búsqueda' },
    ],
  },
  {
    title: 'La revisión del cliente',
    items: [
      { keys: '⌘Z', does: 'Deshacer la última línea corregida' },
      { keys: '⇧⌘Z', does: 'Rehacerla' },
      { keys: '⌘⏎', does: 'Confirmar la corrección' },
      { keys: 'Esc', does: 'Descartar la corrección' },
    ],
  },
  {
    title: 'La tabla',
    items: [
      { keys: '↑ ↓', does: 'Cue anterior y siguiente' },
      { keys: '← →', does: 'Idioma anterior y siguiente' },
      { keys: '⌥← ⌥→', does: 'Mover el idioma abierto un sitio; también arrastrando su pestaña' },
      { keys: '⏎', does: 'Corregir el cue seleccionado' },
      { keys: 'Tab · ⇧Tab', does: 'Corrigiendo: la celda siguiente y la anterior, idioma a idioma y luego cue a cue' },
      { keys: '⌘⏎', does: 'Confirmar la corrección' },
      { keys: 'Esc', does: 'Descartar la corrección' },
      { keys: '⇧F10', does: 'Menú del cue: comentar, partir, borrar' },
    ],
  },
  {
    title: 'El vídeo',
    items: [
      { keys: 'Espacio', does: 'Reproducir o parar' },
      { keys: 'J', does: 'Atrás; otra vez, más rápido' },
      { keys: 'K', does: 'Parar; parado, reproducir' },
      { keys: 'L', does: 'Adelante; otra vez, más rápido' },
      { keys: 'K + J · K + L', does: 'Un fotograma atrás o adelante; sin soltar, a cámara lenta' },
      { keys: '⌥J ⌥K ⌥L', does: 'Lo mismo mientras escribes en un cue' },
    ],
  },
  {
    title: 'El visor flotante',
    items: [
      { keys: 'Arrastrar la barra', does: 'Llevarlo a cualquier sitio' },
      { keys: 'Arrastrar la esquina', does: 'Agrandarlo o reducirlo' },
      { keys: '← ↑ → ↓', does: 'En el asa de la barra, moverlo; con ⇧, a saltos' },
      { keys: '← ↑ · → ↓', does: 'En la esquina, agrandarlo o reducirlo; con ⇧, a saltos' },
    ],
  },
  {
    title: 'El visor maximizado',
    items: [
      { keys: 'Arrastrar el borde', does: 'Repartir el ancho entre la tabla y la imagen' },
      { keys: '← →', does: 'En el borde, lo mismo; con ⇧, a saltos' },
      { keys: 'Doble clic · ⏎', does: 'En el borde, volver al ancho automático' },
    ],
  },
  {
    title: 'La onda',
    items: [
      { keys: 'Clic', does: 'Llevar el cabezal ahí; sobre un cue, además, seleccionarlo' },
      { keys: 'Arrastrar', does: 'Desplazar la onda, o mover el cue o su borde' },
      { keys: 'Arrastrar la regla', does: 'Arrastrar el cabezal' },
      { keys: 'Rueda · dos dedos', does: 'Desplazar' },
      { keys: '⌘ rueda · pellizco', does: 'Acercar o alejar donde está el puntero' },
    ],
  },
]

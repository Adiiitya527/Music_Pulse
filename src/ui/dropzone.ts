/**
 * Accepts an audio file by drag-and-drop anywhere on the page, or through a file input.
 * Returns a cleanup function.
 */
export function setupDropzone(zone: HTMLElement, input: HTMLInputElement, onFile: (file: File) => void): () => void {
  let depth = 0 // dragenter/dragleave fire for every child element, so count them
  const isFileDrag = (e: DragEvent) => e.dataTransfer?.types.includes('Files') ?? false

  const onEnter = (e: DragEvent) => {
    if (!isFileDrag(e)) return
    e.preventDefault()
    depth++
    document.body.classList.add('dragging')
  }
  const onLeave = (e: DragEvent) => {
    if (!isFileDrag(e)) return
    depth = Math.max(0, depth - 1)
    if (depth === 0) document.body.classList.remove('dragging')
  }
  const onOver = (e: DragEvent) => {
    if (!isFileDrag(e)) return
    e.preventDefault() // required, or the browser won't fire `drop`
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  }
  const onDrop = (e: DragEvent) => {
    if (!isFileDrag(e)) return
    e.preventDefault()
    depth = 0
    document.body.classList.remove('dragging')
    const file = e.dataTransfer?.files[0]
    if (file) onFile(file)
  }
  const onChange = () => {
    const file = input.files?.[0]
    if (file) onFile(file)
    input.value = '' // so choosing the same file again still fires `change`
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      input.click()
    }
  }

  window.addEventListener('dragenter', onEnter)
  window.addEventListener('dragleave', onLeave)
  window.addEventListener('dragover', onOver)
  window.addEventListener('drop', onDrop)
  input.addEventListener('change', onChange)
  zone.addEventListener('keydown', onKey)
  return () => {
    window.removeEventListener('dragenter', onEnter)
    window.removeEventListener('dragleave', onLeave)
    window.removeEventListener('dragover', onOver)
    window.removeEventListener('drop', onDrop)
    input.removeEventListener('change', onChange)
    zone.removeEventListener('keydown', onKey)
  }
}

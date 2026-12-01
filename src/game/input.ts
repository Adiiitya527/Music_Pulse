/**
 * Jump input from keyboard (Space / ↑ / W), mouse, and touch, reported with the event's own
 * timestamp (`event.timeStamp`, on the performance.now() clock). The game converts that to song
 * time, so a press counts at the moment it happened, not at the next animation frame.
 *
 * Several sources can be down at once (e.g. Space while also touching), so the button counts as
 * held while *any* source is down; only the first press and the last release are reported.
 * Key auto-repeat is ignored.
 */
export interface JumpInputHandlers {
  onPress: (perfMs: number) => void
  onRelease: (perfMs: number) => void
}

const JUMP_KEYS = new Set(['Space', 'ArrowUp', 'KeyW'])

export function attachJumpInput(target: HTMLElement, handlers: JumpInputHandlers): () => void {
  const down = new Set<string>()
  const press = (id: string, t: number) => {
    if (down.has(id)) return
    down.add(id)
    if (down.size === 1) handlers.onPress(t)
  }
  const release = (id: string, t: number) => {
    if (!down.delete(id)) return
    if (down.size === 0) handlers.onRelease(t)
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (!JUMP_KEYS.has(e.code)) return
    e.preventDefault() // no page scroll on Space/↑
    if (!e.repeat) press(`key:${e.code}`, e.timeStamp)
  }
  const onKeyUp = (e: KeyboardEvent) => {
    if (JUMP_KEYS.has(e.code)) release(`key:${e.code}`, e.timeStamp)
  }
  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return
    e.preventDefault()
    target.setPointerCapture?.(e.pointerId)
    press(`ptr:${e.pointerId}`, e.timeStamp)
  }
  const onPointerUp = (e: PointerEvent) => release(`ptr:${e.pointerId}`, e.timeStamp)
  // Losing focus while holding a key would otherwise leave the button stuck down.
  const onBlur = () => {
    if (down.size) {
      down.clear()
      handlers.onRelease(performance.now())
    }
  }

  window.addEventListener('keydown', onKeyDown)
  window.addEventListener('keyup', onKeyUp)
  target.addEventListener('pointerdown', onPointerDown)
  target.addEventListener('pointerup', onPointerUp)
  target.addEventListener('pointercancel', onPointerUp)
  window.addEventListener('blur', onBlur)
  return () => {
    window.removeEventListener('keydown', onKeyDown)
    window.removeEventListener('keyup', onKeyUp)
    target.removeEventListener('pointerdown', onPointerDown)
    target.removeEventListener('pointerup', onPointerUp)
    target.removeEventListener('pointercancel', onPointerUp)
    window.removeEventListener('blur', onBlur)
  }
}

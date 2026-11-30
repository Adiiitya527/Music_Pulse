/** A labelled progress bar. `fraction = null` shows an indeterminate (animated) bar. */
export class ProgressBar {
  private readonly root: HTMLElement
  private readonly label: HTMLElement
  private readonly fill: HTMLElement

  constructor(root: HTMLElement) {
    this.root = root
    root.classList.add('progress')
    root.innerHTML = `<div class="progress-label"></div><div class="progress-track"><div class="progress-fill"></div></div>`
    this.label = root.querySelector('.progress-label')!
    this.fill = root.querySelector('.progress-fill')!
    root.setAttribute('role', 'progressbar')
  }

  show(stage: string, fraction: number | null): void {
    this.root.hidden = false
    const indeterminate = fraction === null
    this.root.classList.toggle('indeterminate', indeterminate)
    const pct = indeterminate ? 0 : Math.round(Math.max(0, Math.min(1, fraction)) * 100)
    this.label.textContent = indeterminate ? stage : `${stage} — ${pct}%`
    this.fill.style.width = indeterminate ? '' : `${pct}%`
    if (indeterminate) this.root.removeAttribute('aria-valuenow')
    else this.root.setAttribute('aria-valuenow', String(pct))
  }

  hide(): void {
    this.root.hidden = true
  }
}

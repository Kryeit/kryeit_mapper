/* Lightweight non-blocking toast notifications for Kryeit Spectrum UI. */

export class ToastManager {
  constructor(rootEl) {
    this.el = document.createElement('div');
    this.el.className = 'bm-toast-stack';
    this.el.setAttribute('aria-live', 'polite');
    rootEl.appendChild(this.el);
  }

  show(message, level = 'info', durationMs = 2600) {
    const item = document.createElement('div');
    item.className = `bm-toast ${level}`;
    item.textContent = String(message);
    this.el.appendChild(item);

    const remove = () => {
      if (!item.parentNode) return;
      item.classList.add('leaving');
      setTimeout(() => item.remove(), 220);
    };
    item.addEventListener('click', remove);
    if (durationMs > 0) {
      setTimeout(remove, durationMs);
    }
    return remove;
  }

  destroy() {
    this.el.remove();
  }
}

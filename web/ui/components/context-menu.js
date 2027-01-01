/* Right-click Map Context Menu — dynamically populated by core + extension actions. */

import { resolveIcon } from '../icons.js';

export class ContextMenu {
  constructor({ rootEl, engine, host }) {
    this.engine = engine;
    this.host = host;
    this._lastHit = null;
    this._rightTrack = { active: false, x: 0, y: 0, dragged: false, draggedAt: 0, pendingMenu: null };

    this.el = document.createElement('div');
    this.el.className = 'bm-context-menu hidden';
    this.el.dataset.bmRole = 'context-menu';
    this.el.setAttribute('role', 'menu');
    rootEl.appendChild(this.el);

    this._onDocClick = e => {
      if (!this.el.contains(e.target)) this.hide();
    };
    this._onKeyDown = e => {
      if (e.key === 'Escape') this.hide();
    };
    this._onCanvasPointerDown = e => {
      if (e.button === 2) {
        this._rightTrack = {
          active: true,
          x: e.clientX,
          y: e.clientY,
          dragged: false,
          draggedAt: 0,
          pendingMenu: null,
        };
      }
    };
    this._onWinPointerMove = e => {
      const rt = this._rightTrack;
      if (!rt.active) return;
      if (Math.hypot(e.clientX - rt.x, e.clientY - rt.y) >= 5) {
        rt.dragged = true;
        rt.draggedAt = performance.now();
        rt.pendingMenu = null;
      }
    };
    this._onWinPointerUp = e => {
      const rt = this._rightTrack;
      if (!rt.active) return;
      if (e.button === 2 || !(e.buttons & 2)) {
        const pending = rt.pendingMenu;
        const dragged = rt.dragged;
        rt.active = false;
        rt.pendingMenu = null;
        if (dragged) {
          rt.draggedAt = performance.now();
        } else if (pending) {
          this._openForPoint(pending.clientX, pending.clientY);
        }
      }
    };
    this._onContextMenu = e => this._handleContextMenu(e);

    document.addEventListener('pointerdown', this._onDocClick);
    document.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('pointermove', this._onWinPointerMove);
    window.addEventListener('pointerup', this._onWinPointerUp);
    window.addEventListener('pointercancel', this._onWinPointerUp);

    const canvas = this.engine.getCanvas();
    if (canvas) {
      canvas.addEventListener('pointerdown', this._onCanvasPointerDown);
      canvas.addEventListener('contextmenu', this._onContextMenu);
      this._canvas = canvas;
    }
  }

  _handleContextMenu(e) {
    e.preventDefault();
    const rt = this._rightTrack;
    // Suppress context menu if the user dragged with right-click to rotate/tilt
    if (rt.dragged && (rt.active || performance.now() - rt.draggedAt < 400)) {
      rt.pendingMenu = null;
      return;
    }
    if (this.engine.renderer?.wasRightDrag?.()) {
      return;
    }
    // On Linux/macOS, contextmenu fires on mousedown before drag starts: defer until pointerup
    if (rt.active) {
      rt.pendingMenu = { clientX: e.clientX, clientY: e.clientY };
      return;
    }
    this._openForPoint(e.clientX, e.clientY);
  }

  _openForPoint(clientX, clientY) {
    const picked = this.engine.pickAtScreen(clientX, clientY);
    const cam = this.engine.getCamera();
    const hit = picked || {
      x: Math.floor(cam.x),
      y: Math.floor(cam.y),
      z: Math.floor(cam.z),
      approximate: true,
    };
    this.openAt(clientX, clientY, hit);
  }

  openAt(clientX, clientY, hit) {
    this._lastHit = hit;
    const actions = this.host.getContextActions(hit);
    if (!actions.length) {
      this.hide();
      return;
    }

    const frag = document.createDocumentFragment();
    const head = document.createElement('div');
    head.className = 'bm-context-header';
    head.textContent = `X ${Math.floor(hit.x)} · Y ${Math.floor(hit.y)} · Z ${Math.floor(hit.z)}`;
    frag.appendChild(head);

    let lastGroup = null;
    for (const act of actions) {
      if (lastGroup !== null && act.group !== lastGroup) {
        const sep = document.createElement('div');
        sep.className = 'bm-context-sep';
        frag.appendChild(sep);
      }
      lastGroup = act.group;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'bm-context-item';
      btn.dataset.actionId = act.id;
      btn.setAttribute('role', 'menuitem');

      if (act.icon) {
        const ic = document.createElement('span');
        ic.innerHTML = resolveIcon(act.icon);
        btn.appendChild(ic);
      }
      const lbl = document.createElement('span');
      lbl.textContent = act.label;
      btn.appendChild(lbl);

      btn.addEventListener('click', () => {
        this.hide();
        this.host.runIsolated(act.pluginId, `contextAction:${act.id}`, act.run, hit, this.host);
      });
      frag.appendChild(btn);
    }

    this.el.replaceChildren(frag);
    this.el.classList.remove('hidden');

    // Clamp inside viewport
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rect = this.el.getBoundingClientRect();
    const left = Math.min(Math.max(6, clientX), Math.max(6, vw - rect.width - 8));
    const top = Math.min(Math.max(6, clientY), Math.max(6, vh - rect.height - 8));
    this.el.style.left = `${left}px`;
    this.el.style.top = `${top}px`;
  }

  hide() {
    this.el.classList.add('hidden');
  }

  destroy() {
    document.removeEventListener('pointerdown', this._onDocClick);
    document.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('pointermove', this._onWinPointerMove);
    window.removeEventListener('pointerup', this._onWinPointerUp);
    window.removeEventListener('pointercancel', this._onWinPointerUp);
    if (this._canvas) {
      this._canvas.removeEventListener('pointerdown', this._onCanvasPointerDown);
      this._canvas.removeEventListener('contextmenu', this._onContextMenu);
    }
    this.el.remove();
  }
}

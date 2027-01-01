/* Built-In Extension: Kryeit Quick Actions
   Registers right-click context actions (Copy /tp, Copy Coords, Copy Share Link),
   quick Spawn/Center jumps in the control bar, and keyboard shortcuts. */

async function copyToClipboard(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_err) {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    return true;
  } catch (_err) {
    return false;
  }
}

export const KryeitQuickActionsExtension = {
  id: 'kryeit.quick-actions',
  name: 'Kryeit Quick Actions',
  version: '1.0.0',
  author: 'Kryeit Spectrum',
  description: 'Context menu Copy /tp, Copy Coords, Share Link, and quick Spawn/Center jumps.',

  setup(ctx) {
    /* ── Right-click Context Actions ── */
    ctx.registerContextAction({
      id: 'kryeit.copy-tp',
      label: 'Copy /tp x y z',
      icon: 'target',
      group: 'copy',
      order: 10,
      run: async hit => {
        const cmd = `/tp ${Math.floor(hit.x)} ${Math.floor(hit.y)} ${Math.floor(hit.z)}`;
        await copyToClipboard(cmd);
        ctx.notify(`Copied: ${cmd}`, 'ok');
      },
    });

    ctx.registerContextAction({
      id: 'kryeit.copy-coords',
      label: 'Copy Coords',
      icon: 'copy',
      group: 'copy',
      order: 20,
      run: async hit => {
        const txt = `${Math.floor(hit.x)} ${Math.floor(hit.y)} ${Math.floor(hit.z)}`;
        await copyToClipboard(txt);
        ctx.notify(`Copied coordinates: ${txt}`, 'ok');
      },
    });

    ctx.registerContextAction({
      id: 'kryeit.copy-share-link',
      label: 'Copy Share Link',
      icon: 'link',
      group: 'copy',
      order: 30,
      run: async hit => {
        const url = typeof ctx.services.buildShareUrl === 'function'
          ? ctx.services.buildShareUrl({ x: hit.x, y: hit.y, z: hit.z })
          : window.location.href;
        await copyToClipboard(url);
        ctx.notify('Copied shareable map link', 'ok');
      },
    });

    ctx.registerContextAction({
      id: 'kryeit.jump-spawn',
      label: 'Jump to Spawn (0, 80, 0)',
      icon: 'flag',
      group: 'nav',
      order: 40,
      run: () => {
        ctx.engine.flyTo({ x: 0, y: 80, z: 0, distance: 260 });
        ctx.notify('Jumped to Spawn (0, 80, 0)', 'info');
      },
    });

    ctx.registerContextAction({
      id: 'kryeit.jump-center',
      label: 'Jump to Center (-256, 80, 256)',
      icon: 'compass',
      group: 'nav',
      order: 50,
      run: () => {
        ctx.engine.flyTo({ x: -256, y: 80, z: 256, distance: 280 });
        ctx.notify('Jumped to Center (-256, 80, 256)', 'info');
      },
    });

    /* ── Quick Spawn Jump Control Bar Button ── */
    ctx.registerControlBarItem({
      id: 'kryeit.spawn-btn',
      order: 10,
      title: 'Jump to Spawn (0, 80, 0)',
      icon: 'flag',
      onClick: () => {
        ctx.engine.flyTo({ x: 0, y: 80, z: 0, distance: 260 });
        ctx.notify('Jumped to Spawn', 'info');
      },
    });

    /* ── Keyboard Shortcuts (auto-listed in Controls page) ── */
    ctx.registerShortcut('KeyH', {
      description: 'Jump to Spawn (0, 80, 0)',
      category: 'Navigation',
      handler: () => ctx.engine.flyTo({ x: 0, y: 80, z: 0, distance: 260 }),
    });

    ctx.registerShortcut('KeyF', {
      description: 'Fit all loaded regions',
      category: 'Navigation',
      handler: () => ctx.engine.fitRegions(),
    });
  },
};

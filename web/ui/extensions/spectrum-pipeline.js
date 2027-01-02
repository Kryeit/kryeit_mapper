/* Built-In Extension: Kryeit Spectrum Pipeline & Rendering Controls
   Demonstrates how Kryeit-specific engine features (SSE live stream,
   region list, Repack trigger, Connected Blocks, EDL Outlines, LOD radius,
   Quality presets) plug cleanly into ExtensionHost with zero core UI edits. */

function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(2)} MB`;
}

export const SpectrumPipelineExtension = {
  id: 'kryeit.spectrum-pipeline',
  name: 'Spectrum Pipeline',
  version: '1.0.0',
  author: 'Kryeit Spectrum',
  description: 'Live SSE region streaming status, Repack trigger, and WebGL2 rendering controls.',

  setup(ctx) {
    /* ── 1. HUD Status Chip (SSE Live + FPS + Quads + Regions) ── */
    const updateChip = el => {
      const m = ctx.engine.getMetrics();
      const dot = el.querySelector('.status-dot');
      const txt = el.querySelector('[data-role="pipeline-hud-text"]');
      if (dot) {
        dot.className = `status-dot ${m.sseConnected ? 'ok' : 'warn'}`;
      }
      if (txt) {
        const quadsK = m.quads >= 1000 ? `${(m.quads / 1000).toFixed(1)}k` : String(m.quads || 0);
        txt.textContent = `${m.sseConnected ? 'SSE Live' : 'SSE Off'} · ${m.fps || 0} fps · ${quadsK}q · ${m.regionsLoaded || 0}/${m.regionsTotal || 0}r`;
      }
    };

    ctx.registerStatusWidget({
      id: 'spectrum-hud',
      order: 10,
      render(container) {
        container.style.cursor = 'pointer';
        container.title = 'Open Spectrum Pipeline panel';
        const dot = document.createElement('span');
        dot.className = 'status-dot ok';
        const txt = document.createElement('span');
        txt.dataset.role = 'pipeline-hud-text';
        txt.style.fontFamily = 'var(--bm-mono)';
        container.append(dot, txt);
        container.addEventListener('click', () => ctx.openMenu('spectrum-pipeline'));
        updateChip(container);
      },
      update(container) {
        updateChip(container);
      },
    });

    /* ── 2. Spectrum Rendering Settings (auto-persisted to localStorage) ── */
    ctx.registerSetting('spectrum', {
      id: 'renderQuality',
      sectionTitle: 'Spectrum Renderer',
      sectionOrder: 20,
      order: 10,
      label: 'Render Quality',
      type: 'select',
      defaultValue: 'medium',
      engineKey: 'renderQuality',
      options: [
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
        { value: 'ultra', label: 'Ultra' },
      ],
    });

    ctx.registerSetting('spectrum', {
      id: 'connectedBlocks',
      sectionTitle: 'Spectrum Renderer',
      order: 20,
      label: 'Connected Blocks',
      type: 'toggle',
      defaultValue: true,
      engineKey: 'connectedBlocks',
    });

    ctx.registerSetting('spectrum', {
      id: 'edlOutlines',
      sectionTitle: 'Spectrum Renderer',
      order: 30,
      label: 'EDL Outlines',
      type: 'toggle',
      defaultValue: true,
      engineKey: 'edlOutlines',
    });

    ctx.registerSetting('spectrum', {
      id: 'showBorder',
      sectionTitle: 'Spectrum Renderer',
      order: 35,
      label: 'World Border',
      type: 'toggle',
      defaultValue: true,
      engineKey: 'showBorder',
    });

    ctx.registerSetting('spectrum', {
      id: 'nearLodRadius',
      sectionTitle: 'Spectrum Renderer',
      order: 40,
      label: 'Near LOD Radius',
      type: 'slider',
      min: 64,
      max: 1024,
      step: 32,
      unit: 'm',
      defaultValue: 256,
      engineKey: 'nearLodRadius',
    });

    ctx.registerSetting('spectrum', {
      id: 'farLodRadius',
      sectionTitle: 'Spectrum Renderer',
      order: 50,
      label: 'Far LOD Radius',
      type: 'slider',
      min: 512,
      max: 8192,
      step: 256,
      unit: 'm',
      defaultValue: 2048,
      engineKey: 'farLodRadius',
    });

    /* ── 3. Spectrum Pipeline Slide-Out Menu Page ── */
    ctx.registerMenuPage({
      id: 'spectrum-pipeline',
      parentId: 'main',
      label: 'Spectrum Pipeline',
      icon: 'pipeline',
      order: 20,
      badge: () => {
        const m = ctx.engine.getMetrics();
        return `${m.regionsLoaded || 0}/${m.regionsTotal || 0}`;
      },
      render(container) {
        container.replaceChildren();

        const summary = document.createElement('div');
        summary.className = 'info-content';
        summary.innerHTML = `
          <table>
            <tr><th>SSE Stream</th><td data-cell="sse">—</td></tr>
            <tr><th>Regions</th><td data-cell="regions">—</td></tr>
            <tr><th>Frame</th><td data-cell="frame">—</td></tr>
          </table>
        `;
        const cellSse = summary.querySelector('[data-cell="sse"]');
        const cellRegions = summary.querySelector('[data-cell="regions"]');
        const cellFrame = summary.querySelector('[data-cell="frame"]');
        container.appendChild(summary);

        const actions = document.createElement('div');
        actions.style.display = 'flex';
        actions.style.gap = '0.4em';
        actions.style.margin = '0.6em 0';

        const repackBtn = document.createElement('button');
        repackBtn.id = 'btnRepack';
        repackBtn.type = 'button';
        repackBtn.className = 'bm-action-btn primary';
        repackBtn.style.flex = '1';
        repackBtn.textContent = 'Repack Region';
        const syncRepackCapability = () => {
          const caps = ctx.engine.getCapabilities?.();
          const canRepack = !caps || caps.repack !== false;
          repackBtn.hidden = !canRepack;
          repackBtn.disabled = !canRepack;
          repackBtn.style.display = canRepack ? '' : 'none';
        };
        syncRepackCapability();
        repackBtn.addEventListener('click', async () => {
          repackBtn.disabled = true;
          repackBtn.textContent = 'Repacking...';
          try {
            const regions = ctx.engine.getRegions();
            const target = regions[0] || { rx: -1, rz: 0 };
            const res = await ctx.engine.repackRegion(target.rx, target.rz);
            ctx.notify(`Repacked r.${res?.rx ?? target.rx}.${res?.rz ?? target.rz} (v${res?.version ?? '?'})`, 'ok');
          } catch (err) {
            ctx.notify(`Repack failed: ${err.message}`, 'err');
          } finally {
            repackBtn.disabled = false;
            repackBtn.textContent = 'Repack Region';
            updateSummary();
          }
        });

        const fitBtn = document.createElement('button');
        fitBtn.type = 'button';
        fitBtn.className = 'bm-action-btn';
        fitBtn.textContent = 'Fit All';
        fitBtn.addEventListener('click', () => ctx.engine.fitRegions());

        actions.append(repackBtn, fitBtn);
        container.appendChild(actions);

        const head = document.createElement('div');
        head.style.fontSize = '0.82em';
        head.style.color = 'var(--theme-fg-light)';
        head.style.margin = '0.6em 0 0.35em';
        container.appendChild(head);

        const listEl = document.createElement('div');
        container.appendChild(listEl);

        let lastSummaryKey = '';
        const updateSummary = () => {
          const metrics = ctx.engine.getMetrics();
          const sseTxt = `${metrics.sseConnected ? 'Connected' : 'Reconnecting'} (${metrics.sseUpdates || 0} updates)`;
          const regTxt = `${(metrics.regionsLoaded || 0).toLocaleString()} / ${(metrics.regionsTotal || 0).toLocaleString()}`;
          const frmTxt = `${metrics.fps || 0} fps · ${(metrics.quads || 0).toLocaleString()} quads`;
          const key = `${sseTxt}|${regTxt}|${frmTxt}`;
          if (key === lastSummaryKey) return;
          lastSummaryKey = key;
          if (cellSse) cellSse.textContent = sseTxt;
          if (cellRegions) cellRegions.textContent = regTxt;
          if (cellFrame) cellFrame.textContent = frmTxt;
        };

        const renderRegions = () => {
          const regions = ctx.engine.getRegions();
          const cam = ctx.engine.getCamera();
          let shown = regions;
          if (regions.length > 64) {
            head.textContent = `Indexed Regions (${regions.length.toLocaleString()} total · nearest 40)`;
            shown = regions
              .map(r => [Math.hypot(r.rx * 512 + 256 - cam.x, r.rz * 512 + 256 - cam.z), r])
              .sort((a, b) => a[0] - b[0])
              .slice(0, 40)
              .map(x => x[1]);
          } else {
            head.textContent = `Loaded Regions (${regions.length})`;
          }

          const frag = document.createDocumentFragment();
          for (const r of shown) {
            const row = document.createElement('div');
            row.className = 'marker-item';
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'marker-button';

            const info = document.createElement('div');
            info.className = 'info';
            const lbl = document.createElement('div');
            lbl.className = 'label';
            lbl.textContent = `r.${r.rx}.${r.rz} (v${r.version ?? 1})`;
            const stats = document.createElement('div');
            stats.className = 'stats';
            const parts = [];
            if (r.chunks) parts.push(`${r.chunks}c`);
            if (r.kt1rBytes) parts.push(`R:${formatBytes(r.kt1rBytes)}`);
            if (r.kt1fBytes) parts.push(`F:${formatBytes(r.kt1fBytes)}`);
            stats.textContent = parts.join(' · ') || 'ready';

            info.append(lbl, stats);
            btn.appendChild(info);
            btn.addEventListener('click', () => {
              ctx.engine.flyTo({ x: r.rx * 512 + 256, y: 80, z: r.rz * 512 + 256, distance: 320 });
            });
            row.appendChild(btn);
            frag.appendChild(row);
          }
          listEl.replaceChildren(frag);
        };

        updateSummary();
        renderRegions();
        const unsubRegions = ctx.onEngine('regions', renderRegions);
        const unsubMetrics = ctx.onEngine('metrics', updateSummary);
        const unsubConfig = ctx.onEngine('config', syncRepackCapability);
        return () => {
          unsubRegions();
          unsubMetrics();
          unsubConfig();
        };
      },
    });
  },
};

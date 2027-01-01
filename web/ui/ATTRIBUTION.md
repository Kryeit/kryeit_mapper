# Attribution & Third-Party Licenses

The Kryeit Spectrum 3D Overworld Map UI (`web/ui/`) is directly based on the
user interface, CSS design system, localization keys, URL hash format, and SVG
iconography of **BlueMap** by **BlueColored**, adapted for our zero-bundler
native ES module architecture and extensible plugin host.

---

## 1. BlueMap WebApp UI & Assets (MIT License)

- **Project:** [BlueMap](https://github.com/BlueMap-Minecraft/BlueMap) (reference version 5.7)
- **Author:** BlueColored (`https://bluecolo.red/bluemap`)
- **License:** MIT License
- **Derived / Included Elements:**
  - Color palette, CSS custom properties (`--theme-bg`, `--theme-bg-hover`,
    `--theme-bg-light`, `--theme-fg`, `--theme-fg-light`,
    `--theme-switch-button-on`), dark/light/contrast themes, control bar layout,
    hierarchical slide-out side menu, compass, coordinate inputs, and marker
    popup styling (`bluemap-ui.css`, derived from BlueMap's webapp stylesheet).
  - Control bar & menu SVG iconography (`icons.js`) and `assets/poi.svg`.
  - English localization keys and labels (`i18n.js`, derived from BlueMap's `lang/en.conf`).
  - Hash URL coordinate format (`#map:x:y:z:distance:yaw:pitch:tilt:mode` in
    `extensions/url-hash-sync.js`).

```text
The MIT License (MIT)

Copyright (c) Blue (Lukas Rieger) <https://bluecolored.de>
Copyright (c) contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

---

## 2. Quicksand Font (SIL Open Font License 1.1)

- **File:** `assets/Quicksand-06927fae.ttf` (bundled with BlueMap 5.7)
- **Designer:** Andrew Paglinawan & Thomas Jockin
- **License:** SIL Open Font License (OFL) 1.1

---

## 3. Kryeit Spectrum Engine & Extension Layer

- **Project:** Kryeit Spectrum — Custom WebGL2 3D Overworld Renderer & Extensible Map UI
- **Components:** `engine-adapter.js`, `extension-api.js`, modular native ES
  components (`components/*.js`), and built-in Kryeit extensions
  (`extensions/*.js`).

/*
Background themes: solid colors and gradients for the page, derived from a few
base colors so every one stays readable.

Invariants / Rules:
  - A background is only a list of one or more colors (more than one = a
    gradient). Everything else (sidebar, cards, lines, text) is derived from it
    by derive(), never typed in by hand.
  - Text and muted text are searched, not guessed: they must reach WCAG
    contrast against EVERY gradient stop and against the sidebar and cards.
  - Light or dark is decided from the colors, then forced with color-scheme,
    so the rest of style.css (light-dark() everywhere) follows.
  - Cards, menus and dialogs stay solid (--bg is the middle color); only the
    page itself shows the gradient, so text on top is never over a gradient.
  - The user's own gradient is stored in the setting itself (ownGradient), so
    no second field is needed and it passes the same strict check in main.js.
  - '' means the default look: no variable is set and style.css wins.

Dependencies / Integration:
  Loaded by index.html after accent.js (uses its helpers) and by node for tests.
  renderer.js calls applyBackground(); the window controls strip is matched
  through tally.set_titlebar.
*/

const BACKGROUNDS = [
  { id: '', name: 'Default', colors: [] },
  { id: 'paper', name: 'Paper', colors: ['#fbf6ec'] },
  { id: 'snow', name: 'Snow', colors: ['#f4f7fb'] },
  { id: 'mist', name: 'Mist', colors: ['#eaf1ee'] },
  { id: 'blush', name: 'Blush', colors: ['#fbeff1'] },
  { id: 'graphite', name: 'Graphite', colors: ['#202124'] },
  { id: 'midnight', name: 'Midnight', colors: ['#0f1524'] },
  { id: 'forest', name: 'Forest', colors: ['#112019'] },
  { id: 'plum', name: 'Plum', colors: ['#1f1428'] },
  { id: 'black', name: 'Black', colors: ['#000000'] },
  { id: 'sunrise', name: 'Sunrise', colors: ['#fde7d6', '#f6dcec', '#dfe3fb'] },
  { id: 'cotton', name: 'Cotton', colors: ['#fbe4ee', '#e4ecfb'] },
  { id: 'lagoon', name: 'Lagoon', colors: ['#dff3f0', '#dbe8fa'] },
  { id: 'ocean', name: 'Ocean', colors: ['#0b1a33', '#0b3b4a'] },
  { id: 'aurora', name: 'Aurora', colors: ['#150f33', '#0d3a45', '#103d2c'] },
  { id: 'dusk', name: 'Dusk', colors: ['#1a1238', '#4a1d4f'] },
  { id: 'ember', name: 'Ember', colors: ['#1d1214', '#47201a'] },
];

const clamp = (value, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, value));
const HEX = /^#[0-9a-f]{6}$/i;

// A saved setting is '', a preset id, '#rrggbb' (one color), or 'g-rrggbb-rrggbb-deg'
// (the user's own two-color gradient and its angle, 0 to 360).
const OWN_GRADIENT = /^g-([0-9a-f]{6})-([0-9a-f]{6})-(\d{1,3})$/i;

function ownGradient(first, second, angle) {
  return `g-${first.replace('#', '')}-${second.replace('#', '')}-${Math.round(clamp(Number(angle) || 0, 0, 360))}`.toLowerCase();
}

// { colors, angle } for a setting; no colors means the default look.
function backgroundSpec(value) {
  const preset = BACKGROUNDS.find((entry) => entry.id === value);
  if (preset) return { colors: preset.colors, angle: 135 };
  const own = OWN_GRADIENT.exec(value || '');
  if (own) return { colors: ['#' + own[1].toLowerCase(), '#' + own[2].toLowerCase()], angle: Math.min(360, Number(own[3])) };
  return { colors: HEX.test(value || '') ? [value.toLowerCase()] : [], angle: 135 };
}

// Variables for a list of colors. hexToHsl, hslToHex and ratio come from accent.js.
function derive(picked, angle = 135) {
  // A mid-tone page cannot hold readable text of either color, so every stop is
  // pulled into a dark band or a light band (hue kept), whichever is nearer.
  const mean = picked.reduce((sum, hex) => sum + luminance(hex), 0) / picked.length;
  const dark = mean < 0.18;
  const stops = picked.map((hex) => { const [h, s, l] = hexToHsl(hex); return [h, s, dark ? Math.min(l, 0.15) : Math.max(l, 0.88)]; });
  const colors = stops.map((stop) => hslToHex(...stop));
  const [h, s0, l0] = stops[Math.floor((stops.length - 1) / 2)];
  const s = Math.min(s0, 0.5);
  const at = (l, sat = s) => hslToHex(h, sat, clamp(l));
  const bg = at(l0);
  const side = at(dark ? l0 - 0.03 : l0 - 0.065);
  const raised = at(dark ? l0 + 0.04 : l0 - 0.03);
  const line = at(dark ? l0 + 0.12 : l0 - 0.14);
  const surfaces = [...colors, bg, side, raised];
  const text = at(dark ? 0.92 : 0.12, Math.min(s, 0.2));
  let muted = at(dark ? 0.65 : 0.4, Math.min(s, 0.15));
  for (let l = dark ? 0.65 : 0.4; l > 0 && l < 1 && surfaces.some((back) => ratio(muted, back) < 4.6); l += dark ? 0.01 : -0.01) muted = at(l, Math.min(s, 0.15));
  const image = colors.length > 1 ? `linear-gradient(${angle}deg, ${colors.join(', ')})` : '';
  return { dark, colors, bg, side, raised, line, text, muted, image, surfaces };
}

function applyBackground(value) {
  const root = document.documentElement.style;
  for (const name of ['--bg', '--side', '--raised', '--line', '--text', '--muted', '--bg-image']) root.removeProperty(name);
  root.removeProperty('color-scheme');
  try { localStorage.setItem('background', value || ''); } catch { /* private mode */ }
  const { colors, angle } = backgroundSpec(value);
  if (!colors.length) return null;
  const theme = derive(colors, angle);
  root.setProperty('color-scheme', theme.dark ? 'dark' : 'light');
  for (const name of ['bg', 'side', 'raised', 'line', 'text', 'muted']) root.setProperty('--' + name, theme[name]);
  if (theme.image) root.setProperty('--bg-image', theme.image);
  return theme;
}

if (typeof module !== 'undefined') module.exports = { BACKGROUNDS, backgroundSpec, ownGradient, derive };

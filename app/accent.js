/*
Accent colors: turns one chosen color into the three variables the window
themes with (--accent, --on-accent, --wash) for both light and dark mode.

Invariants / Rules:
  - Lightness is searched, not copied: the accent must stay readable as text
    and as a button color whatever hue is picked. Contrast targets are WCAG
    ratios against the page background and the wash (see ratio()).
  - Page and sidebar colors are never touched, only the accent family.
  - The default green is not generated: no override means style.css wins.

Dependencies / Integration:
  Loaded by index.html before renderer.js (globals), and by node for tests.
*/

const LIGHT_BG = '#ffffff';
const DARK_BG = '#1b2125';
const ACCENTS = [
  { id: 'green', name: 'Green', hex: '' },
  { id: 'blue', name: 'Blue', hex: '#2f6fdb' },
  { id: 'violet', name: 'Violet', hex: '#7a4fd6' },
  { id: 'rose', name: 'Rose', hex: '#d6457a' },
  { id: 'orange', name: 'Orange', hex: '#d9701c' },
  { id: 'gold', name: 'Gold', hex: '#c79a14' },
  { id: 'teal', name: 'Teal', hex: '#138d8d' },
  { id: 'slate', name: 'Slate', hex: '#5b6f82' },
];

function hexToHsl(hex) {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  const l = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (d) h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h * 60 + 360) % 360, s, l];
}

function hslToHex(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return '#' + [r, g, b].map((value) => Math.round((value + m) * 255).toString(16).padStart(2, '0')).join('');
}

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// WCAG contrast ratio, 1 to 21.
function ratio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function paletteFor(hex, lightBg = LIGHT_BG, darkBg = DARK_BG) {
  const [h, s0] = hexToHsl(hex);
  const s = Math.min(0.8, Math.max(s0, 0));
  const washLight = hslToHex(h, Math.min(s, 0.4), 0.9);
  const washDark = hslToHex(h, Math.min(s, 0.3), 0.18);
  let accentLight = hslToHex(h, s, 0.5);
  for (let l = 0.5; l > 0.1 && (ratio(accentLight, lightBg) < 5 || ratio(accentLight, washLight) < 4.5); l -= 0.01) accentLight = hslToHex(h, s, l);
  let accentDark = hslToHex(h, Math.min(s, 0.65), 0.5);
  for (let l = 0.5; l < 0.9 && (ratio(accentDark, darkBg) < 6 || ratio(accentDark, washDark) < 5); l += 0.01) accentDark = hslToHex(h, Math.min(s, 0.65), l);
  const onDark = hslToHex(h, Math.min(s, 0.5), 0.1);
  return { light: { accent: accentLight, onAccent: '#ffffff', wash: washLight }, dark: { accent: accentDark, onAccent: onDark, wash: washDark } };
}

// The base color for a saved setting: '' (default green), a preset id, or '#rrggbb'.
function accentHex(value) {
  const preset = ACCENTS.find((accent) => accent.id === value);
  if (preset) return preset.hex;
  return /^#[0-9a-f]{6}$/i.test(value || '') ? value.toLowerCase() : '';
}

// page: the background theme's page color, or null for the default look. The accent is
// then checked against that color, so it stays readable on any background.
function applyAccent(value, page = null) {
  const style = document.documentElement.style;
  for (const name of ['--accent', '--on-accent', '--wash']) style.removeProperty(name);
  const hex = accentHex(value) || (page ? '#17694c' : '');
  try { localStorage.setItem('accent', value || ''); } catch { /* private mode */ }
  if (!hex) return;
  const { light, dark } = page ? paletteFor(hex, page, page) : paletteFor(hex);
  style.setProperty('--accent', `light-dark(${light.accent}, ${dark.accent})`);
  style.setProperty('--on-accent', `light-dark(${light.onAccent}, ${dark.onAccent})`);
  style.setProperty('--wash', `light-dark(${light.wash}, ${dark.wash})`);
}

if (typeof module !== 'undefined') module.exports = { ACCENTS, paletteFor, accentHex, ratio, hexToHsl };

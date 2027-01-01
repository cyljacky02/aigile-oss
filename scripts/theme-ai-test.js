import assert from 'node:assert/strict';
import { checkAndAdjustTheme, sanitizeStoredCustomStyles } from '../src/themes/theme-check.ts';
import { COLOR_VARS, contrastRatio, normalizeHex, normalizeRadius } from '../src/themes/theme-colors.ts';

// 1. Hex & radius normalization
assert.equal(normalizeHex('#ABC'), '#aabbcc');
assert.equal(normalizeHex(' #1A2b3C '), '#1a2b3c');
assert.equal(normalizeHex('javascript:alert(1)'), null);
assert.equal(normalizeHex('#12345'), null);

assert.equal(normalizeRadius('2px'), '6px');
assert.equal(normalizeRadius('40px'), '16px');
assert.equal(normalizeRadius('10px'), '10px');
assert.equal(normalizeRadius('bad'), '12px');

// 2. Contrast calculation
assert.ok(contrastRatio('#000000', '#ffffff') > 20);
assert.equal(Number(contrastRatio('#ffffff', '#ffffff').toFixed(2)), 1);

// 3. Auto-adjust low-contrast foregrounds & strip non-whitelist keys
const res = checkAndAdjustTheme({
  light: {
    '--bg': '#ffffff',
    '--surface': '#ffffff',
    '--text': '#cccccc', // too light on #ffffff -> should auto-adjust
    '--muted': '#bbbbbb', // too light on #ffffff -> should auto-adjust
    '--primary': '#2563eb',
    '--primary-text': '#3b82f6', // low contrast on #2563eb -> should auto-adjust
    '--mention': '#93c5fd', // too light on #ffffff -> should auto-adjust
    '--evil': 'expression(alert(1))',
  },
  dark: {
    '--bg': '#0f172a',
    '--surface': '#1e293b',
    '--text': '#334155', // too dark on #1e293b -> should auto-adjust
    '--muted': '#475569',
    '--primary': '#60a5fa',
    '--primary-text': '#93c5fd',
    '--mention': '#1d4ed8',
  },
  radius: '14px',
});

assert.equal(res.adjusted, true);
assert.equal(res.passed, true);
assert.equal(res.radius, '14px');
assert.equal(Object.keys(res.light).length, COLOR_VARS.length);
assert.equal(res.light['--evil'], undefined);
assert.ok(res.contrast.text >= 4.5);
assert.ok(res.contrast.muted >= 4.5);
assert.ok(res.contrast.primary >= 4.5);
assert.ok(res.contrast.mention >= 4.5);

// 4. Stored custom styles sanitization (caps at 3, rejects bad ids/empty names)
const stored = sanitizeStoredCustomStyles([
  { id: 'custom:abcd1234', name: '森林晨霧12345', description: '護眼綠', light: res.light, dark: res.dark, radius: '12px' },
  { id: 'bad-id', name: '無效', light: {}, dark: {} },
  { id: 'custom:efgh5678', name: '深夜藍', light: res.light, dark: res.dark },
  { id: 'custom:ijkl9012', name: '暖秋茶', light: res.light, dark: res.dark },
  { id: 'custom:mnop3456', name: '超過上限', light: res.light, dark: res.dark },
]);
assert.equal(stored.length, 3);
assert.equal(stored[0].name, '森林晨霧1234'); // max 8 chars

console.log('theme-ai-test: all assertions passed');

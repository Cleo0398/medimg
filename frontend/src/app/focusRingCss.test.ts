import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { contrastRatio } from '@/test/contrast';

// Vitest runs with CSS off, so the rules are read from the stylesheet itself.
const source = readFileSync(path.resolve(import.meta.dirname, 'global.css'), 'utf8');

/** The stylesheet on one line per whitespace run, so a selector the formatter wrapped reads whole. */
const css = source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\s+/g, ' ')
  .replace(/\( /g, '(')
  .replace(/ \)/g, ')');

interface Rule {
  selector: string;
  declarations: string[];
}

const rules: Rule[] = Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g), (m) => ({
  selector: (m[1] ?? '').trim(),
  declarations: (m[2] ?? '')
    .split(';')
    .map((d) => d.trim())
    .filter(Boolean),
}));

/** The rules whose selector starts with `start`. */
const startingWith = (start: string) => rules.filter((r) => r.selector.startsWith(start));

/** What the two light rules leave out: the viewer, the side menu and the phone menu, whole. */
const LIGHT_ONLY =
  ':not(.viewer-theme, .viewer-theme *, .app-sider, .app-sider *, .app-nav-drawer, .app-nav-drawer *)';

const LIGHT_RING = ['outline-color: var(--teal-500) !important', 'outline-width: 2px !important'];

/** What the viewer rules apply to: the viewer's own provider root and everything under it. */
const VIEWER_ONLY = ':is(.viewer-theme, .viewer-theme *)';

const VIEWER_RING = ['outline-color: var(--teal-300) !important', 'outline-width: 2px !important'];

const FILLED_BUTTON = '.ant-btn.ant-btn-variant-solid:not(:disabled):focus-visible';

const LIGHT_FILLED =
  FILLED_BUTTON + ':not(.viewer-theme, .viewer-theme *, .app-sider *, .app-nav-drawer *)';

const EVERYTHING = ':is(:focus-visible, :focus-visible *)';

const WRAPPERS =
  ':is(.ant-checkbox, .ant-radio, .ant-radio-button-wrapper, .ant-tabs-tab, .ant-segmented-item, ' +
  '.ant-pagination-jump-prev, .ant-pagination-jump-next):has(:focus-visible)';

describe('focus rings on light surfaces', () => {
  it.each([
    ['the focused control and what is inside it', EVERYTHING],
    ['the parts that draw a ring around the focused control', WRAPPERS],
  ])('recolours %s with exactly the colour and width, both important', (_name, start) => {
    // The dark areas are left out whole, the area itself and everything under it.
    const found = rules.filter((r) => r.selector === start + LIGHT_ONLY);
    expect(found).toHaveLength(1);
    expect(found[0]?.declarations).toEqual(LIGHT_RING);
    // Only a ring the keyboard shows: no bare `:focus`, which a click would also match.
    expect(found[0]?.selector).toContain(':focus-visible');
    expect(found[0]?.selector).not.toMatch(/:focus(?!-visible)/);
  });

  it('gives a filled button a 2 px gap, with nothing important', () => {
    const found = rules.filter((r) => r.selector === LIGHT_FILLED);
    expect(found).toHaveLength(1);
    expect(found[0]?.declarations).toEqual(['outline-offset: 2px']);
  });

  it('makes no other rule important about an outline', () => {
    const important = rules.filter((r) =>
      r.declarations.some((d) => /^outline[a-z-]*:.*!important/.test(d)),
    );
    expect(important.map((r) => r.selector).sort()).toEqual(
      [
        EVERYTHING + LIGHT_ONLY,
        WRAPPERS + LIGHT_ONLY,
        EVERYTHING + VIEWER_ONLY,
        WRAPPERS + VIEWER_ONLY,
      ].sort(),
    );
  });

  it('keeps at least 4.3:1 (4.39 at the lowest) on every light surface and tint', () => {
    const teal = /--teal-500:\s*(#[0-9a-f]{6})/i.exec(css)?.[1];
    expect(teal).toBe('#0e7c86');
    const surfaces = [
      '#ffffff', // cards, header, modals, dropdowns
      '#f3f6f8', // page
      '#eef2f5', // table head, tags
      '#f5fafb', // row hover
      '#f0fafa', // demo account tile
      '#f5f5f5', // segmented track
      '#e6f4f5', // info alert
      '#fff1f0', // error alert
      '#fffbe6', // warning alert
      '#f6ffed', // success alert
    ];
    for (const surface of surfaces) {
      expect(contrastRatio(teal ?? '', surface), surface).toBeGreaterThanOrEqual(4.3);
    }
  });

  it('leaves the rings on the dark areas as they are', () => {
    for (const selector of [
      '.app-sider__brand:focus-visible',
      '.app-sider__trigger:focus-visible',
      '.app-nav-drawer__close:focus-visible',
      '.app-nav-drawer .ant-menu-dark .ant-menu-item:not(.ant-menu-item-disabled):focus-visible',
    ]) {
      const found = startingWith(selector);
      expect(found, selector).toHaveLength(1);
      expect(found[0]?.declarations.join(';'), selector).toMatch(
        /outline: 2px solid (var\(--teal-300\)|#5cc8cf)/,
      );
    }
  });
});

describe('slider handles on the viewer', () => {
  const SELECTOR = ":root[data-input='keyboard'] .ant-slider-handle:focus-visible" + VIEWER_ONLY;
  const HANDLE_PROPERTY = '--ant-slider-handle-active';
  const FORCED_HANDLE =
    ":root[data-input='keyboard'] .ant-slider-handle:focus-visible" + VIEWER_ONLY + '::after';
  const STATUSES = ['input', 'input-number', 'select'].flatMap((name) => [
    `.ant-${name}-status-error`,
    `.ant-${name}-status-warning`,
  ]);
  // A focused field in an error or a warning state is left alone.
  const FORCED_FIELD =
    ':is(.ant-input-outlined:focus-within, .ant-input-number-outlined:focus-within, ' +
    '.ant-select-outlined.ant-select-focused)' +
    `:not(${STATUSES.join(', ')})` +
    VIEWER_ONLY;

  it('recolours the ring and halo of a handle the keyboard focuses, by antd properties only', () => {
    const found = rules.filter((r) => r.selector === SELECTOR);
    expect(found).toHaveLength(1);
    expect(found[0]?.declarations).toEqual([
      '--ant-slider-handle-active-color: var(--teal-300)',
      '--ant-slider-handle-active-outline-color: rgba(92, 200, 207, 0.2)',
    ]);
    // Nothing else sets them, so hover, press and drag keep antd's colour.
    const setting = rules.filter((r) => r.declarations.some((d) => d.startsWith(HANDLE_PROPERTY)));
    expect(setting.map((r) => r.selector)).toEqual([SELECTOR]);
  });

  it('asks for keyboard focus only: no bare focus, hover or press, and nothing important', () => {
    const selector = rules.find((r) => r.selector === SELECTOR)?.selector ?? '';
    expect(selector).toContain(':focus-visible');
    expect(selector).not.toMatch(/:focus(?!-visible)/);
    expect(selector).not.toContain(':hover');
    expect(selector).not.toContain(':active');
    expect(rules.find((r) => r.selector === SELECTOR)?.declarations.join(';')).not.toContain(
      '!important',
    );
  });

  it('reads the input attribute in no other rule than its forced-colours twin', () => {
    expect(
      rules
        .filter((r) => r.selector.includes('data-input'))
        .map((r) => r.selector)
        .sort(),
    ).toEqual([SELECTOR, FORCED_HANDLE].sort());
  });

  it('under forced colours draws a 2 px system outline on the handle and on a focused field', () => {
    const handle = rules.filter((r) => r.selector === FORCED_HANDLE);
    expect(handle).toHaveLength(1);
    expect(handle[0]?.declarations).toEqual(['outline: 2px solid Highlight']);

    const field = rules.filter((r) => r.selector === FORCED_FIELD);
    expect(field).toHaveLength(1);
    expect(field[0]?.declarations).toEqual(['border-color: Highlight']);

    // Both sit inside a forced-colours media block, and nowhere else.
    const start = css.indexOf('@media (forced-colors: active)', css.indexOf(FORCED_HANDLE) - 400);
    const media = css.slice(start, css.indexOf('} }', start) + 3);
    expect(media).toContain(FORCED_HANDLE);
    expect(media).toContain(FORCED_FIELD);
    expect(css.split(FORCED_HANDLE)).toHaveLength(2);
    expect(css.split(FORCED_FIELD)).toHaveLength(2);
  });

  it('keeps at least 5.5:1 (5.54 at the lowest) on every surface a handle ring meets', () => {
    const teal = /--teal-300:\s*(#[0-9a-f]{6})/i.exec(css)?.[1];
    const surfaces = [
      '#0d1620', // toolbar, panels, header
      '#142231', // dialogs, popups, the handle's own fill
      '#171f29', // table header tint
      '#05080b', // viewer page
      '#123336', // track
      '#114347', // track under the pointer
      '#202932', // rail
      '#2a3a48', // field border at rest
    ];
    for (const surface of surfaces) {
      expect(contrastRatio(teal ?? '', surface), surface).toBeGreaterThanOrEqual(5.5);
    }
  });
});

describe('focus rings on the viewer', () => {
  it.each([
    ['the focused control and what is inside it', EVERYTHING],
    ['the parts that draw a ring around the focused control', WRAPPERS],
  ])('recolours %s with exactly the colour and width, both important', (_name, start) => {
    // Every rule with this start is accounted for: one for light surfaces, one for the viewer.
    expect(
      startingWith(start)
        .map((r) => r.selector)
        .sort(),
    ).toEqual([start + LIGHT_ONLY, start + VIEWER_ONLY].sort());
    const found = rules.filter((r) => r.selector === start + VIEWER_ONLY);
    expect(found).toHaveLength(1);
    expect(found[0]?.declarations).toEqual(VIEWER_RING);
    expect(found[0]?.selector).toContain(':focus-visible');
    expect(found[0]?.selector).not.toMatch(/:focus(?!-visible)/);
  });

  it('gives a filled button in the viewer a 2 px gap, with nothing important', () => {
    expect(
      startingWith(FILLED_BUTTON)
        .map((r) => r.selector)
        .sort(),
    ).toEqual([LIGHT_FILLED, FILLED_BUTTON + VIEWER_ONLY].sort());
    const found = rules.filter((r) => r.selector === FILLED_BUTTON + VIEWER_ONLY);
    expect(found).toHaveLength(1);
    expect(found[0]?.declarations).toEqual(['outline-offset: 2px']);
  });

  it('draws the ring of the AI panel inside the panel, where its scroll area cannot cut it', () => {
    const selector = '.viewer-page__ai .ant-tabs .ant-tabs-content:focus-visible';
    const found = rules.filter((r) => r.selector === selector);
    expect(found).toHaveLength(1);
    expect(found[0]?.declarations).toEqual(['outline-offset: -2px']);
  });

  it('keeps at least 7.4:1 (7.45 at the lowest) on every surface of the viewer', () => {
    const teal = /--teal-300:\s*(#[0-9a-f]{6})/i.exec(css)?.[1];
    expect(teal).toBe('#5cc8cf');
    const surfaces = [
      '#0d1620', // toolbar, panels, header
      '#05080b', // viewer page
      '#142231', // dialogs, popups, popovers
      '#171f29', // structures table header and hover
      '#202932', // tag fill
    ];
    for (const surface of surfaces) {
      expect(contrastRatio(teal ?? '', surface), surface).toBeGreaterThanOrEqual(7.4);
    }
  });
});

describe('focused fields under forced colours', () => {
  const FORCED = '@media (forced-colors: active)';
  const FORCED_HANDLE =
    ":root[data-input='keyboard'] .ant-slider-handle:focus-visible" + VIEWER_ONLY + '::after';
  const OUTSIDE_MENUS = ':not(.app-sider, .app-sider *, .app-nav-drawer, .app-nav-drawer *)';
  const FOCUSED_FIELDS = [
    '.ant-input-outlined:focus-within',
    '.ant-input-number-outlined:focus-within',
    '.ant-select-outlined.ant-select-focused',
    '.ant-picker-outlined:focus-within',
  ];
  const FOCUSED = `:is(${FOCUSED_FIELDS.join(', ')})`;
  const STATES = ['input', 'input-number', 'picker'].map(
    (name) =>
      `.ant-${name}-outlined:is(.ant-${name}-status-error, .ant-${name}-status-warning)` +
      `:not(.ant-${name}-disabled)`,
  );
  const IN_A_STATE = `:is(${STATES.join(', ')}):focus-within`;
  const SELECTOR = `${FOCUSED}${OUTSIDE_MENUS}, ${IN_A_STATE}${OUTSIDE_MENUS}`;

  /** The at-rules around the rule whose selector is `selector`, outermost first. */
  function enclosing(selector: string): string[] {
    const at = css.indexOf(`${selector} {`);
    const open: string[] = [];
    let start = 0;
    for (let i = 0; i < at; i += 1) {
      if (css[i] === '{') open.push(css.slice(start, i).trim());
      if (css[i] === '{' || css[i] === '}' || css[i] === ';') start = i + 1;
      if (css[i] === '}') open.pop();
    }
    return open.filter((prelude) => prelude.startsWith('@'));
  }

  const found = () => rules.filter((r) => r.selector === SELECTOR);

  it('outlines a focused field in the system highlight colour, 2 px wide and 1 px off', () => {
    expect(found()).toHaveLength(1);
    expect(found()[0]?.declarations).toEqual([
      'outline: 2px solid Highlight',
      'outline-offset: 1px',
    ]);
    expect(css.split(SELECTOR)).toHaveLength(2);
  });

  it('sits in a forced-colours block and nowhere else', () => {
    expect(found()).toHaveLength(1);
    expect(enclosing(SELECTOR)).toEqual([FORCED]);
    expect(
      rules
        .filter((r) => r.declarations.includes('outline: 2px solid Highlight'))
        .map((r) => r.selector),
    ).toEqual([FORCED_HANDLE, SELECTOR]);
  });

  it('reaches a focused field in an error or a warning state, for the kinds antd resets', () => {
    expect(found()).toHaveLength(1);
    expect(FOCUSED).not.toContain('-status-');
    const [focused = '', inAState = ''] = SELECTOR.split(`${OUTSIDE_MENUS}, `);
    expect(focused).not.toContain('-status-');
    expect(inAState.match(/-status-(error|warning)/g)).toHaveLength(6);
    expect(STATES.map((s) => /\.ant-([a-z-]+)-outlined/.exec(s)?.[1])).toEqual([
      'input',
      'input-number',
      'picker',
    ]);
    for (const state of STATES) {
      expect(state).toContain('status-error');
      expect(state).toContain('status-warning');
    }
  });

  it('leaves out the dark side menu and the phone menu, and names no viewer class', () => {
    expect(found()).toHaveLength(1);
    const parts = SELECTOR.split(`${OUTSIDE_MENUS}, `);
    expect(parts).toHaveLength(2);
    expect(SELECTOR.endsWith(OUTSIDE_MENUS)).toBe(true);
    expect(SELECTOR).not.toContain('.viewer-theme');
  });

  it('asks for a focus that a click also gives, and nothing is important', () => {
    expect(found()).toHaveLength(1);
    for (const field of FOCUSED_FIELDS) {
      expect(field.includes(':focus-within') || field.includes('.ant-select-focused'), field).toBe(
        true,
      );
    }
    expect(IN_A_STATE.endsWith(':focus-within')).toBe(true);
    expect(SELECTOR).not.toContain(':focus-visible');
    expect(found()[0]?.declarations.join(';')).not.toContain('!important');
  });
});

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http as mock, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ModelDto, PredictionDto } from '@/api/types';
import { queryKeys } from '@/api/queryKeys';
import { useAuthStore } from '@/features/auth/authStore';
import { useWorkspaceStore } from '@/features/layout/workspaceStore';
import { createFakeBackends, type FakeMprEngine } from '@/test/fakeVolumeBackends';
import { ctStudy, SEG_JOB_ID, SEG_LABELS, segModel, segPrediction, tokens } from '@/test/fixtures';
import i18n, { setLanguage } from '@/i18n';
import { ANATOMY } from '@/i18n/glossary';
import { renderWithProviders } from '@/test/render';
import { windowOf } from '@/test/viewport';
import { stubToolbarSize } from '@/test/toolbarSize';
import { API, server } from '@/test/server';
import ViewerPage from '../ViewerPage';
import { VolumeBackendsContext, type VolumeBackends } from './backends';
import { MeshView } from './mesh/MeshView';

const VOLUME_URL = ctStudy.series[0]?.volumeUrl ?? '';

function serve({
  models = [segModel],
  prediction = segPrediction,
}: { models?: ModelDto[]; prediction?: PredictionDto } = {}) {
  server.use(
    mock.get(`${API}/studies/${ctStudy.id}`, () => HttpResponse.json(ctStudy)),
    mock.get(`${API}/studies/${ctStudy.id}/predictions`, () => HttpResponse.json([prediction])),
    mock.get(`${API}/predictions/${SEG_JOB_ID}`, () => HttpResponse.json(prediction)),
    mock.get(`${API}/models`, () => HttpResponse.json(models)),
  );
}

async function renderVolumeViewer() {
  const fake = createFakeBackends();
  const view = renderWithProviders(
    <VolumeBackendsContext.Provider value={fake.backends}>
      <ViewerPage />
    </VolumeBackendsContext.Provider>,
    { route: `/studies/${ctStudy.id}`, path: '/studies/:studyId' },
  );
  await waitFor(() => expect(fake.engines).toHaveLength(1));
  const engine = fake.engines[0] as FakeMprEngine;
  await waitFor(() => expect(engine.labelmaps.length).toBeGreaterThan(0));
  return { ...view, engine, fake };
}

/** Labelmaps actually loaded (`null` only clears, e.g. while the run is still loading). */
const loadedLabelmaps = (engine: FakeMprEngine) => engine.labelmaps.filter((l) => l !== null);

const RIGHT_KEY = { key: 'ArrowRight', keyCode: 39, which: 39 };

const lastStyle = (engine: FakeMprEngine) => engine.styles[engine.styles.length - 1];

function renderWith(fake: ReturnType<typeof createFakeBackends>) {
  return renderWithProviders(
    <VolumeBackendsContext.Provider value={fake.backends}>
      <ViewerPage />
    </VolumeBackendsContext.Provider>,
    { route: `/studies/${ctStudy.id}`, path: '/studies/:studyId' },
  );
}

/** Makes every media query match, so the viewer lays out as on a wide screen. */
function useWideScreen() {
  const original = Object.getOwnPropertyDescriptor(window, 'matchMedia');
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: true,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
    }),
  });
  return () => {
    if (original) Object.defineProperty(window, 'matchMedia', original);
  };
}

describe('VolumeStudyView viewer bar', () => {
  let restore: () => void = () => undefined;
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    useWorkspaceStore.getState().resetWorkspace();
    restore = useWideScreen();
  });
  afterEach(async () => {
    restore();
    await i18n.changeLanguage('en');
  });

  const follows = (a: Element, b: Element) =>
    Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

  it('puts the back link and the tags before the tabs and the report actions after them', async () => {
    serve();
    await renderVolumeViewer();

    const bar = document.querySelector<HTMLElement>('.volume-tabs > .viewer-bar')!;
    const back = within(bar).getByRole('link', { name: /Back to case/ });
    const tags = within(bar).getByText('CT');
    const mpr = within(bar).getByRole('tab', { name: 'MPR' });
    const mesh = within(bar).getByRole('tab', { name: '3D' });
    const add = await within(bar).findByRole('button', { name: /Add to report/ });
    const open = within(bar).getByRole('button', { name: 'Open report' });

    expect(follows(back, tags)).toBe(true);
    expect(follows(tags, mpr)).toBe(true);
    expect(follows(mpr, mesh)).toBe(true);
    expect(follows(mesh, add)).toBe(true);
    expect(follows(add, open)).toBe(true);
    // The tab bar is sized to its two tabs inside the wrapping bar, so it never folds them into
    // its own overflow menu.
    expect(
      bar.querySelector('.ant-tabs-nav-operations:not(.ant-tabs-nav-operations-hidden)'),
    ).toBeNull();
  });

  const dimsTag = (bar: HTMLElement) =>
    within(bar).getByText('512×512×220').closest<HTMLElement>('.ant-tag')!;
  const describedBy = (tag: HTMLElement) =>
    document.getElementById(tag.getAttribute('aria-describedby') ?? '');

  it('keeps the spacing out of the bar: the dims tag carries it as a focusable description', async () => {
    const user = userEvent.setup();
    serve();
    await renderVolumeViewer();

    const bar = document.querySelector<HTMLElement>('.volume-tabs > .viewer-bar')!;
    const tag = dimsTag(bar);
    expect(tag).toHaveAttribute('tabindex', '0');
    expect(describedBy(tag)).toHaveTextContent('0.78 × 0.78 × 1.50 mm');
    for (const other of Array.from(bar.querySelectorAll('.ant-tag'))) {
      expect(other.textContent).not.toMatch(/0\.78/);
    }
    expect(tag.querySelector('.anticon-info-circle')).not.toBeNull();
    expect(within(bar).getByText('ABDOMEN')).toBeVisible();

    await user.hover(tag);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('0.78 × 0.78 × 1.50 mm');
  });

  it('writes the spacing with a comma in Vietnamese', async () => {
    await i18n.changeLanguage('vi');
    serve();
    await renderVolumeViewer();

    const bar = document.querySelector<HTMLElement>('.volume-tabs > .viewer-bar')!;
    expect(describedBy(dimsTag(bar))).toHaveTextContent('0,78 × 0,78 × 1,50 mm');
  });

  it('describes the tag by its spacing and keeps the icon out of the accessibility tree', async () => {
    await i18n.changeLanguage('vi');
    serve();
    await renderVolumeViewer();

    const bar = document.querySelector<HTMLElement>('.volume-tabs > .viewer-bar')!;
    const tag = dimsTag(bar);
    expect(tag).toHaveAccessibleDescription(/0,78 × 0,78 × 1,50 mm/);
    const icon = tag.querySelector('.anticon-info-circle')!;
    expect(icon).toHaveAttribute('aria-hidden', 'true');
    expect(icon).not.toHaveAttribute('aria-label');
    expect(within(bar).queryByLabelText('info-circle')).toBeNull();
  });

  it('keeps the body part tag on the bar', async () => {
    serve();
    await renderVolumeViewer();

    const bar = document.querySelector<HTMLElement>('.volume-tabs > .viewer-bar')!;
    expect(within(bar).getByText('ABDOMEN').closest('.ant-tag')).not.toBeNull();
  });

  it('shows the spacing as a tag of its own when the series has no dims', async () => {
    const [first] = ctStudy.series;
    if (!first) throw new Error('fixture without a series');
    const { dims: _dims, ...noDims } = first;
    const study = { ...ctStudy, series: [{ ...noDims, spacingAssumed: true }] };
    serve();
    server.use(mock.get(`${API}/studies/${ctStudy.id}`, () => HttpResponse.json(study)));
    await renderVolumeViewer();

    const bar = document.querySelector<HTMLElement>('.volume-tabs > .viewer-bar')!;
    const tag = within(bar).getByText('0.78 × 0.78 × 1.50 mm').closest('.ant-tag')!;
    expect(tag).toHaveClass('ant-tag-warning');
  });

  it('shows an assumed spacing as a warning without hovering', async () => {
    const [first] = ctStudy.series;
    if (!first) throw new Error('fixture without a series');
    const assumed = { ...ctStudy, series: [{ ...first, spacingAssumed: true }] };
    serve();
    server.use(mock.get(`${API}/studies/${ctStudy.id}`, () => HttpResponse.json(assumed)));
    await renderVolumeViewer();

    const bar = document.querySelector<HTMLElement>('.volume-tabs > .viewer-bar')!;
    const tag = dimsTag(bar);
    expect(tag).toHaveClass('ant-tag-warning');
    expect(tag.querySelector('.anticon-warning')).not.toBeNull();
    expect(tag.querySelector('.anticon-info-circle')).toBeNull();
    expect(describedBy(tag)).toHaveTextContent('0.78 × 0.78 × 1.50 mm');
    expect(describedBy(tag)).toHaveTextContent('Slice spacing assumed to be 1 mm');
  });

  it('draws the report actions as small buttons with a file-add and a file-text icon', async () => {
    serve();
    await renderVolumeViewer();

    const bar = document.querySelector<HTMLElement>('.volume-tabs > .viewer-bar')!;
    const add = await within(bar).findByRole('button', { name: /Add to report/ });
    const open = within(bar).getByRole('button', { name: 'Open report' });
    expect(add).toHaveClass('ant-btn-sm');
    expect(open).toHaveClass('ant-btn-sm');
    expect(add.querySelector('.anticon-file-add')).not.toBeNull();
    expect(open.querySelector('.anticon-file-text')).not.toBeNull();
  });

  it('turns the report actions into icons before the bar wraps', async () => {
    const size = stubToolbarSize(600, {}, { inline: 700, compact: 500 });
    try {
      serve();
      await renderVolumeViewer();

      const bar = document.querySelector<HTMLElement>('.volume-tabs > .viewer-bar')!;
      const add = await within(bar).findByRole('button', { name: 'Add to report' });
      expect(bar).toHaveClass('viewer-bar--compact');
      expect(add).toHaveTextContent('');
    } finally {
      size.restore();
    }
  });

  it('shows no empty tag for a study without a body part', async () => {
    const bare = { ...ctStudy, bodyPart: '' };
    serve();
    server.use(mock.get(`${API}/studies/${ctStudy.id}`, () => HttpResponse.json(bare)));
    await renderVolumeViewer();

    const bar = document.querySelector<HTMLElement>('.volume-tabs > .viewer-bar')!;
    for (const tag of Array.from(bar.querySelectorAll('.ant-tag'))) {
      expect(tag.textContent?.trim()).not.toBe('');
    }
  });

  it('shows the report actions on the MPR tab only, and keeps the back link and tags on 3D', async () => {
    const user = userEvent.setup();
    serve();
    await renderVolumeViewer();

    await screen.findByRole('button', { name: /Add to report/ });
    await user.click(screen.getByRole('tab', { name: '3D' }));

    expect(screen.queryByRole('button', { name: /Add to report/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open report' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Back to case/ })).toBeInTheDocument();
    expect(screen.getByText('CT')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'MPR' }));
    expect(await screen.findByRole('button', { name: /Add to report/ })).toBeInTheDocument();
  });

  it('keeps the report actions out of the MPR toolbar', async () => {
    serve();
    await renderVolumeViewer();

    const toolbar = screen.getByRole('toolbar');
    expect(within(toolbar).queryByRole('button', { name: /Add to report/ })).toBeNull();
    expect(within(toolbar).queryByRole('button', { name: 'Open report' })).toBeNull();
  });

  it('keeps the actions with the back link and tags above the tabs on a narrow screen', async () => {
    restore();
    restore = () => undefined;
    serve();
    await renderVolumeViewer();

    const bar = document.querySelector<HTMLElement>('.viewer-bar')!;
    expect(bar.closest('.volume-tabs')).toBeNull();
    expect(within(bar).getByRole('link', { name: /Back to case/ })).toBeInTheDocument();
    expect(await within(bar).findByRole('button', { name: /Add to report/ })).toBeInTheDocument();
  });
});

describe('VolumeStudyView readouts and pane names', () => {
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    useWorkspaceStore.getState().resetWorkspace();
  });

  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('shows the window and crosshair readouts in a corner of the axial pane, not the toolbar', async () => {
    serve();
    await renderVolumeViewer();

    const axialCell = screen.getByTestId('mpr-axial').closest('.mpr-view__cell');
    expect(axialCell).not.toBeNull();
    const window = screen.getByTestId('mpr-window');
    const crosshair = screen.getByTestId('mpr-crosshair');
    expect(axialCell).toContainElement(window);
    expect(axialCell).toContainElement(crosshair);
    const toolbar = screen.getByRole('toolbar');
    expect(toolbar).not.toContainElement(window);
    expect(toolbar).not.toContainElement(crosshair);
    expect(crosshair).toHaveAttribute('aria-live', 'polite');
    // Clicks and drags go through the readouts to the pane under them.
    expect(window.closest('.mpr-view__hud')).toBe(crosshair.closest('.mpr-view__hud'));
  });

  it('gives each pane chip a full name and a short one for a narrow pane', async () => {
    serve();
    await renderVolumeViewer();

    for (const [orientation, long, short] of [
      ['axial', 'Axial view', 'Axial'],
      ['coronal', 'Coronal view', 'Coronal'],
      ['sagittal', 'Sagittal view', 'Sagittal'],
    ] as const) {
      const chip = screen
        .getByTestId(`mpr-${orientation}`)
        .closest('.mpr-view__cell')
        ?.querySelector('.mpr-view__label');
      expect(chip).toHaveAttribute('aria-hidden', 'true');
      expect(chip?.querySelector('.mpr-view__label-long')).toHaveTextContent(long);
      expect(chip?.querySelector('.mpr-view__label-short')).toHaveTextContent(short);
    }
  });

  it.each(['ja', 'ko'] as const)(
    'names the planes in %s as the glossary does, with the English name in brackets',
    async (language) => {
      await setLanguage(language);
      serve();
      await renderVolumeViewer();

      for (const orientation of ['axial', 'coronal', 'sagittal'] as const) {
        const term = (key: string) =>
          ANATOMY.find((entry) => entry.key === `viewer.mpr.${key}.${orientation}`)?.[language];
        const chip = screen
          .getByTestId(`mpr-${orientation}`)
          .closest('.mpr-view__cell')
          ?.querySelector('.mpr-view__label');
        expect(term('views'), orientation).toMatch(/\(/);
        expect(chip?.querySelector('.mpr-view__label-long')).toHaveTextContent(
          term('views') ?? 'missing',
        );
        expect(chip?.querySelector('.mpr-view__label-short')).toHaveTextContent(
          term('viewsShort') ?? 'missing',
        );
      }
    },
  );

  it('keeps the plane term first in the short Vietnamese names', async () => {
    await i18n.changeLanguage('vi');
    serve();
    await renderVolumeViewer();

    const short = (orientation: string) =>
      screen
        .getByTestId(`mpr-${orientation}`)
        .closest('.mpr-view__cell')
        ?.querySelector('.mpr-view__label-short');
    expect(short('axial')).toHaveTextContent('Axial – ngang');
    expect(short('coronal')).toHaveTextContent('Coronal – đứng ngang');
    expect(short('sagittal')).toHaveTextContent('Sagittal – đứng dọc');
  });
});

describe('VolumeStudyView compact opacity slider', () => {
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    useWorkspaceStore.getState().resetWorkspace();
  });
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it.each([
    ['en', 'Segmentation opacity'],
    ['vi', 'Độ mờ phân đoạn'],
  ])('is named by its aria-label, with no visible label (%s)', async (language, name) => {
    await i18n.changeLanguage(language);
    serve();
    await renderVolumeViewer();

    const toolbar = screen.getByRole('toolbar');
    expect(within(toolbar).queryByText(name)).not.toBeInTheDocument();
    expect(within(toolbar).getByRole('slider', { name })).toBeInTheDocument();
  });
});

describe('VolumeStudyView toolbar', () => {
  let size: ReturnType<typeof stubToolbarSize> | null = null;
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    useWorkspaceStore.getState().resetWorkspace();
  });
  afterEach(() => {
    size?.restore();
    size = null;
  });

  it('groups the controls: navigate, measure and view', async () => {
    serve();
    await renderVolumeViewer();

    const toolbar = screen.getByRole('toolbar');
    expect(within(toolbar).getByRole('group', { name: 'Navigate' })).toBeInTheDocument();
    expect(within(toolbar).getByRole('group', { name: 'Annotation tools' })).toBeInTheDocument();
    const view = within(toolbar).getByRole('group', { name: 'View' });
    expect(within(view).getByRole('radio', { name: 'Bone' })).toBeInTheDocument();
    expect(within(view).getByRole('button', { name: 'Reset' })).toBeInTheDocument();
  });

  it('shows the window presets as a compact Select when the switch does not fit', async () => {
    const user = userEvent.setup();
    size = stubToolbarSize(700, { inline: 760, compact: 650, more: 400 });
    serve();
    const { engine } = await renderVolumeViewer();

    expect(screen.queryByRole('radio', { name: 'Bone' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('combobox', { name: 'CT window presets' }));
    await user.click(await screen.findByTitle('Bone'));

    expect(engine.windows.at(-1)).toEqual({ width: 1800, center: 400 });
    expect(screen.getByTestId('mpr-window')).toHaveTextContent('W 1800 / L 400');
  });

  it('shows the window presets as a segmented switch where it fits', async () => {
    size = stubToolbarSize(900, { inline: 760, compact: 650, more: 400 });
    serve();
    await renderVolumeViewer();

    expect(screen.getByRole('radio', { name: 'Bone' })).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'CT window presets' })).not.toBeInTheDocument();
  });

  it('keeps focus on the toolbar when the More menu gives way to the compact presets', async () => {
    size = stubToolbarSize(500, { inline: 760, compact: 650, more: 400 });
    serve();
    await renderVolumeViewer();
    const toolbar = screen.getByRole('toolbar');
    const more = within(toolbar).getByRole('button', { name: 'More tools' });
    act(() => more.focus());
    expect(more).toHaveFocus();

    size.resize(700);

    expect(toolbar).toHaveClass('viewer-toolbar--compact');
    expect(toolbar).toContainElement(document.activeElement as HTMLElement);
    expect(document.activeElement).not.toBe(document.body);
  });

  it('keeps the presets in the Select when the toolbar wraps, never the wide switch', async () => {
    size = stubToolbarSize(300, { inline: 760, compact: 650, more: 400 });
    serve();
    await renderVolumeViewer();

    const toolbar = screen.getByRole('toolbar');
    expect(toolbar).toHaveClass('viewer-toolbar--wrap');
    expect(within(toolbar).getByRole('combobox', { name: 'CT window presets' })).toBeVisible();
    expect(within(toolbar).queryByRole('radio', { name: 'Bone' })).not.toBeInTheDocument();
  });

  it('draws reset as an undo arrow, in the toolbar and in the More menu', async () => {
    const user = userEvent.setup();
    size = stubToolbarSize(900, { inline: 760, compact: 650, more: 400 });
    serve();
    await renderVolumeViewer();

    const toolbar = screen.getByRole('toolbar');
    expect(
      within(toolbar).getByRole('button', { name: 'Reset' }).querySelector('.anticon-undo'),
    ).not.toBeNull();

    size.resize(500);
    await user.click(within(toolbar).getByRole('button', { name: 'More tools' }));
    const menu = await screen.findByRole('menu');
    expect(
      within(menu)
        .getByRole('menuitem', { name: /Reset$/ })
        .querySelector('.anticon-undo'),
    ).not.toBeNull();
  });

  it('moves the presets and reset into a More tools menu when the row is narrow', async () => {
    const user = userEvent.setup();
    size = stubToolbarSize(500, { inline: 760, compact: 650, more: 400 });
    serve();
    const { engine } = await renderVolumeViewer();

    const toolbar = screen.getByRole('toolbar');
    expect(within(toolbar).queryByRole('group', { name: 'View' })).not.toBeInTheDocument();
    // The overlay opacity stays on the row, named.
    expect(
      within(toolbar).getByRole('slider', { name: 'Segmentation opacity' }),
    ).toBeInTheDocument();

    await user.click(within(toolbar).getByRole('button', { name: 'More tools' }));
    const menu = await screen.findByRole('menu');
    await user.click(within(menu).getByRole('menuitem', { name: /Lung$/ }));
    expect(engine.windows.at(-1)).toEqual({ width: 1500, center: -600 });

    await user.click(within(toolbar).getByRole('button', { name: 'More tools' }));
    const again = await screen.findByRole('menu');
    // The active preset is marked with a check, not only by colour.
    expect(
      within(within(again).getByRole('menuitem', { name: /Lung$/ })).getByRole('img', {
        name: 'check',
      }),
    ).toBeInTheDocument();
    await user.click(within(again).getByRole('menuitem', { name: /Reset$/ }));
    expect(engine.resets).toBe(1);
  });
});

describe('VolumeStudyView', () => {
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    useWorkspaceStore.getState().resetWorkspace();
  });

  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('loads the volume, then overlays the labelmap with colours in model label order', async () => {
    serve();
    const { engine } = await renderVolumeViewer();

    expect(engine.loads).toEqual([VOLUME_URL]);
    await waitFor(() => expect(loadedLabelmaps(engine)).toHaveLength(1));
    const labelmap = loadedLabelmaps(engine)[0];
    expect(labelmap?.url).toBe(segPrediction.artifacts?.segmentation);
    const lut = labelmap?.colorLut ?? [];
    expect(lut).toHaveLength(SEG_LABELS.length + 1);
    // Voxel value = index in segModel.labels + 1, whatever the order of `meshes[]`.
    expect(lut[1]).toEqual([0xdc, 0x5a, 0x3c, 255]); // liver
    expect(lut[2]).toEqual([0x9e, 0x4f, 0xc0, 255]); // spleen
    expect(lut[3]).toEqual([0xb4, 0xa0, 0x3c, 255]); // kidney_left
    expect(lut[4]?.[3]).toBe(0);
    expect(labelmap?.hidden).toEqual([]);
  });

  it('hides and shows the AI panel from its handle', async () => {
    const user = userEvent.setup();
    serve();
    await renderVolumeViewer();

    const hide = await screen.findByRole('button', { name: 'Hide AI panel' });
    const aside = document.querySelector('.viewer-page__ai');
    expect(hide).toHaveAttribute('aria-controls', aside?.id);

    await user.click(hide);

    expect(aside).toHaveAttribute('hidden');
    await user.click(screen.getByRole('button', { name: 'Show AI panel' }));
    expect(aside).not.toHaveAttribute('hidden');
  });

  it('names each tool switch with a tooltip, so a narrow screen can show only the icon', async () => {
    const user = userEvent.setup();
    serve();
    await renderVolumeViewer();

    // The icon adds its own name in front of the label, so match the end.
    for (const name of [/Crosshairs$/, /Window\/Level$/, /Pan$/, /Zoom$/]) {
      expect(screen.getByRole('radio', { name })).toBeInTheDocument();
    }
    await user.hover(screen.getByText('Crosshairs'));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Crosshairs');
  });

  it('puts the series tags on their own line above the tabs on a narrow screen', async () => {
    serve();
    await renderVolumeViewer();

    const info = await screen.findByText('CT');
    const tags = info.closest('.volume-tabs__info');
    expect(tags).toBeInTheDocument();
    expect(tags?.closest('.ant-tabs-nav')).toBeNull();
    expect(tags?.closest('.volume-tabs')).toBeNull();
  });

  it('keeps the series tags in the tab bar on a wide screen', async () => {
    const original = Object.getOwnPropertyDescriptor(window, 'matchMedia');
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: (query: string) => ({
        matches: true,
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
      }),
    });
    try {
      serve();
      await renderVolumeViewer();

      const info = await screen.findByText('CT');
      expect(info.closest('.volume-tabs__info')?.closest('.viewer-bar')).not.toBeNull();
    } finally {
      if (original) Object.defineProperty(window, 'matchMedia', original);
    }
  });

  it('applies W/L presets, the tool choice and the overlay opacity', async () => {
    const user = userEvent.setup();
    serve();
    const { engine } = await renderVolumeViewer();

    expect(screen.getByTestId('mpr-window')).toHaveTextContent('W 400 / L 40');
    await user.click(screen.getByText('Lung'));
    expect(engine.windows.at(-1)).toEqual({ width: 1500, center: -600 });
    expect(screen.getByTestId('mpr-window')).toHaveTextContent('W 1500 / L -600');
    await user.click(screen.getByText('Bone'));
    expect(engine.windows.at(-1)).toEqual({ width: 1800, center: 400 });

    // Dragging W/L in the engine updates the readout and leaves the presets.
    act(() => engine.events.onWindowChange?.({ width: 321, center: 12 }));
    expect(screen.getByTestId('mpr-window')).toHaveTextContent('W 321 / L 12');
    expect(screen.getByRole('radio', { name: 'Bone' })).not.toBeChecked();

    await user.click(screen.getByText('Pan'));
    expect(engine.tools.at(-1)).toBe('pan');

    await user.click(screen.getByRole('button', { name: 'Reset' }));
    expect(engine.resets).toBe(1);
    expect(screen.getByTestId('mpr-window')).toHaveTextContent('W 400 / L 40');

    const opacity = screen.getByRole('slider', { name: 'Segmentation opacity' });
    fireEvent.keyDown(opacity, RIGHT_KEY);
    expect(engine.opacities.at(-1)).toBeCloseTo(0.55);
  });

  it('scrolls a view with the keyboard', async () => {
    serve();
    const { engine } = await renderVolumeViewer();
    const axial = screen.getByRole('img', { name: 'Axial view' });
    fireEvent.keyDown(axial, { key: 'ArrowDown' });
    fireEvent.keyDown(axial, { key: 'PageUp' });
    expect(engine.scrolls).toEqual([
      ['axial', 1],
      ['axial', -10],
    ]);
  });

  it('shares visibility and colour between the structure list, MPR and 3D', async () => {
    const user = userEvent.setup();
    serve();
    const { engine } = await renderVolumeViewer();

    await waitFor(() => expect(loadedLabelmaps(engine)).toHaveLength(1));
    const spleen = await screen.findByRole('button', { name: 'Show/hide Spleen' });
    expect(spleen).toHaveAttribute('aria-pressed', 'true');
    await user.click(spleen);
    expect(spleen).toHaveAttribute('aria-pressed', 'false');
    await waitFor(() => expect(lastStyle(engine)?.hidden).toEqual([2]));
    expect(lastStyle(engine)?.colorLut[2]?.[3]).toBe(0);

    fireEvent.change(screen.getByLabelText('Colour of Liver'), { target: { value: '#00ff00' } });
    await waitFor(() => expect(lastStyle(engine)?.colorLut[1]).toEqual([0, 255, 0, 255]));
    // A restyle never reloads the labelmap.
    expect(loadedLabelmaps(engine)).toHaveLength(1);

    await user.click(screen.getByRole('tab', { name: '3D' }));
    const scene = await screen.findByTestId('fake-scene');
    expect(within(scene).getByText('mesh spleen')).toHaveAttribute('data-visible', 'false');
    expect(within(scene).getByText('mesh liver')).toHaveAttribute('data-color', '#00ff00');

    await user.click(screen.getByRole('button', { name: 'Hide all' }));
    expect(within(scene).getByText('mesh liver')).toHaveAttribute('data-visible', 'false');
    await waitFor(() => expect(lastStyle(engine)?.hidden).toEqual([1, 2, 3]));
  });

  it('clicking a structure in 3D switches to MPR and moves the crosshair to its centroid', async () => {
    const user = userEvent.setup();
    serve();
    const { engine } = await renderVolumeViewer();

    await user.click(screen.getByRole('tab', { name: '3D' }));
    await user.click(await screen.findByText('mesh kidney_left'));

    expect(screen.getByRole('tab', { name: 'MPR' })).toHaveAttribute('aria-selected', 'true');
    // LPS mm from the contract, passed through unchanged.
    expect(engine.jumps).toEqual([[71.0, 52.5, -455.75]]);
    expect(screen.getByTestId('mpr-crosshair')).toHaveTextContent(
      'Crosshair (LPS, mm): 71.0, 52.5, -455.8',
    );

    // The same structure again is a new jump; the list's locate button does the same.
    await user.click(screen.getByRole('button', { name: 'Show Liver on MPR' }));
    expect(engine.jumps.at(-1)).toEqual([-62.5, 18.25, -410.0]);
  });

  it('keeps one engine across tab switches and destroys it on unmount', async () => {
    const user = userEvent.setup();
    serve();
    const { engine, fake, unmount } = await renderVolumeViewer();

    await user.click(screen.getByRole('tab', { name: '3D' }));
    await screen.findByTestId('fake-scene');
    await user.click(screen.getByRole('tab', { name: 'MPR' }));
    await user.click(screen.getByRole('tab', { name: '3D' }));

    expect(fake.engines).toHaveLength(1);
    expect(engine.destroyed).toBe(0);
    expect(engine.loads).toHaveLength(1);

    unmount();
    expect(engine.destroyed).toBe(1);
  });

  it('does not reload the volume or the labelmap when presigned URLs are refreshed', async () => {
    serve();
    const { engine, queryClient } = await renderVolumeViewer();
    await waitFor(() => expect(loadedLabelmaps(engine)).toHaveLength(1));
    const styled = engine.styles.length;

    const resigned = (url: string | null | undefined) =>
      `${url?.split('?')[0]}?X-Amz-Signature=new`;
    act(() => {
      queryClient.setQueryData(queryKeys.studies.detail(ctStudy.id), {
        ...ctStudy,
        series: ctStudy.series.map((s) => ({ ...s, volumeUrl: resigned(s.volumeUrl) })),
      });
      queryClient.setQueryData(queryKeys.predictions.detail(SEG_JOB_ID), {
        ...segPrediction,
        artifacts: {
          ...segPrediction.artifacts,
          segmentation: resigned(segPrediction.artifacts?.segmentation),
        },
      });
    });

    // The new URLs re-render (restyle) but load nothing again.
    await waitFor(() => expect(engine.styles.length).toBeGreaterThan(styled));
    expect(engine.loads).toHaveLength(1);
    expect(loadedLabelmaps(engine)).toHaveLength(1);
  });

  it('refuses to overlay a labelmap whose label order is unknown', async () => {
    serve({ models: [{ ...segModel, version: '9.9.9' }] });
    const { engine } = await renderVolumeViewer();

    expect(
      await screen.findByText(
        'The segmentation cannot be overlaid on the MPR: the label order of model ct-totalseg is unknown.',
      ),
    ).toBeInTheDocument();
    expect(loadedLabelmaps(engine)).toEqual([]);
    // Structures are still listed (and flagged as 3D only).
    expect(screen.getByRole('button', { name: 'Show/hide Liver' })).toBeInTheDocument();
  });

  it('shows the full name of a structure in a tooltip, while the row cuts it', async () => {
    const user = userEvent.setup();
    serve();
    await renderVolumeViewer();

    const row = await screen.findByTestId('structure-liver');
    const label = within(row).getByText('Liver');
    expect(label).toHaveClass('structure-row__label');
    await user.hover(label);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Liver');
    // The row's buttons keep their names.
    expect(within(row).getByLabelText('Colour of Liver')).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Show/hide Liver' })).toBeInTheDocument();
  });

  it('shows clipping sliders over the mesh bounds and passes the planes to the scene', async () => {
    const user = userEvent.setup();
    serve();
    await renderVolumeViewer();

    await user.click(screen.getByRole('tab', { name: '3D' }));
    const scene = await screen.findByTestId('fake-scene');
    expect(JSON.parse(scene.dataset.planes ?? 'null')).toEqual([]);

    const clipX = await screen.findByTestId('clip-x');
    expect(clipX).toHaveTextContent('-121 … 111 mm');
    const from = within(clipX).getByRole('slider', { name: 'Right → Left (x): from' });
    fireEvent.keyDown(from, RIGHT_KEY);
    await waitFor(() =>
      expect(JSON.parse(screen.getByTestId('fake-scene').dataset.planes ?? '[]')).toEqual([
        { normal: [1, 0, 0], constant: 120 },
      ]),
    );

    await user.click(screen.getByRole('button', { name: /Clear clipping/ }));
    expect(JSON.parse(screen.getByTestId('fake-scene').dataset.planes ?? 'null')).toEqual([]);
  });

  it('refreshes the presigned URL after a failed volume load and retries with the new one', async () => {
    const user = userEvent.setup();
    let studyCalls = 0;
    server.use(
      mock.get(`${API}/studies/${ctStudy.id}`, () => {
        studyCalls += 1;
        const series = ctStudy.series.map((s) => ({
          ...s,
          volumeUrl: `${s.volumeUrl?.split('?')[0]}?X-Amz-Signature=${studyCalls}`,
        }));
        return HttpResponse.json({ ...ctStudy, series });
      }),
      mock.get(`${API}/studies/${ctStudy.id}/predictions`, () => HttpResponse.json([])),
      mock.get(`${API}/models`, () => HttpResponse.json([segModel])),
    );
    const fake = createFakeBackends({ failFirstLoad: true });
    renderWithProviders(
      <VolumeBackendsContext.Provider value={fake.backends}>
        <ViewerPage />
      </VolumeBackendsContext.Provider>,
      { route: `/studies/${ctStudy.id}`, path: '/studies/:studyId' },
    );

    expect(await screen.findByText('Could not load the CT volume')).toBeInTheDocument();
    await waitFor(() => expect(studyCalls).toBe(2));
    await user.click(screen.getByRole('button', { name: /Retry/ }));

    await waitFor(() => expect(screen.queryByText('Could not load the CT volume')).toBeNull());
    const engine = fake.engines[0] as FakeMprEngine;
    expect(fake.engines).toHaveLength(1);
    expect(engine.loads.map((u) => u.split('?')[1])).toEqual([
      'X-Amz-Signature=1',
      'X-Amz-Signature=3',
    ]);
  });

  it('asks to run a segmentation when the study has none', async () => {
    const user = userEvent.setup();
    server.use(
      mock.get(`${API}/studies/${ctStudy.id}`, () => HttpResponse.json(ctStudy)),
      mock.get(`${API}/studies/${ctStudy.id}/predictions`, () => HttpResponse.json([])),
      mock.get(`${API}/models`, () => HttpResponse.json([segModel])),
    );
    const fake = createFakeBackends();
    renderWithProviders(
      <VolumeBackendsContext.Provider value={fake.backends}>
        <ViewerPage />
      </VolumeBackendsContext.Provider>,
      { route: `/studies/${ctStudy.id}`, path: '/studies/:studyId' },
    );

    await user.click(await screen.findByRole('tab', { name: '3D' }));
    expect(
      await screen.findByText('Run organ segmentation to see the 3D structures'),
    ).toBeInTheDocument();
    await waitFor(() => expect(fake.engines[0]?.labelmaps).toEqual([null]));
  });
  describe('crosshair readout', () => {
    it('shows the crosshair centre once the volume has loaded', async () => {
      serve();
      await renderVolumeViewer();
      await waitFor(() =>
        expect(screen.getByTestId('mpr-crosshair')).toHaveTextContent(
          'Crosshair (LPS, mm): 1.5, -2.0, -320.3',
        ),
      );
      // A polite live region: a screen reader announces the first value and later changes.
      expect(screen.getByTestId('mpr-crosshair')).toHaveAttribute('aria-live', 'polite');
    });

    it('shows no position of the previous study while the next one loads', async () => {
      const second = { ...ctStudy, id: '66666666-6666-4666-8666-666666666666' };
      const secondSeries = ctStudy.series[0];
      if (!secondSeries) throw new Error('fixture without a series');
      second.series = [{ ...secondSeries, id: '55555555-5555-4555-8555-555555555555' }];
      serve();
      server.use(
        mock.get(`${API}/studies/${second.id}`, () => HttpResponse.json(second)),
        mock.get(`${API}/studies/${second.id}/predictions`, () => HttpResponse.json([])),
      );
      const { engine, fake, router } = await renderVolumeViewer();
      await waitFor(() => expect(screen.getByTestId('mpr-crosshair')).toHaveTextContent('1.5'));
      act(() => engine.emitCrosshair([10.25, -3, 40]));
      expect(screen.getByTestId('mpr-crosshair')).toHaveTextContent('10.3, -3.0, 40.0');

      fake.holdNext([7, 8, 9]);
      await act(() => router.navigate(`/studies/${second.id}`));
      await waitFor(() => expect(fake.engines).toHaveLength(2));
      const next = fake.engines[1] as FakeMprEngine;
      await waitFor(() => expect(next.loads).toHaveLength(1));
      // The new engine has reported its centre, but its volume is not shown yet.
      expect(screen.getByTestId('mpr-crosshair')).toBeEmptyDOMElement();

      act(() => next.releaseLoad());
      await waitFor(() =>
        expect(screen.getByTestId('mpr-crosshair')).toHaveTextContent(
          'Crosshair (LPS, mm): 7.0, 8.0, 9.0',
        ),
      );
      expect(engine.destroyed).toBe(1);
      expect(document.body).not.toHaveTextContent('10.3');
      expect(document.body).not.toHaveTextContent('-320.3');
    });

    it('keeps the crosshair readout empty while the volume loads and after it fails', async () => {
      serve();
      const held = createFakeBackends({ holdLoad: true });
      renderWith(held);
      await waitFor(() => expect(held.engines).toHaveLength(1));
      const first = held.engines[0] as FakeMprEngine;
      await waitFor(() => expect(first.loads).toHaveLength(1));
      // The engine has reported its centre, but the volume is not shown yet.
      expect(screen.getByTestId('mpr-crosshair')).toBeEmptyDOMElement();
      act(() => first.releaseLoad());
      await waitFor(() =>
        expect(screen.getByTestId('mpr-crosshair')).toHaveTextContent('Crosshair (LPS, mm)'),
      );

      // A failed load shows no position, even when a stale one was reported.
      cleanup();
      const failing = createFakeBackends({ failFirstLoad: true });
      renderWith(failing);
      expect(await screen.findByText('Could not load the CT volume')).toBeInTheDocument();
      act(() => (failing.engines[0] as FakeMprEngine).emitCrosshair([9, 9, 9]));
      expect(screen.getByTestId('mpr-crosshair')).toBeEmptyDOMElement();
    });

    it('clears the crosshair readout on retry and shows the new centre', async () => {
      const user = userEvent.setup();
      serve();
      const fake = createFakeBackends({ failFirstLoad: true });
      renderWith(fake);
      expect(await screen.findByText('Could not load the CT volume')).toBeInTheDocument();
      const engine = fake.engines[0] as FakeMprEngine;
      act(() => engine.emitCrosshair([9, 9, 9]));
      engine.center = [5, 6, 7];
      await user.click(screen.getByRole('button', { name: /Retry/ }));
      await waitFor(() =>
        expect(screen.getByTestId('mpr-crosshair')).toHaveTextContent(
          'Crosshair (LPS, mm): 5.0, 6.0, 7.0',
        ),
      );
      expect(screen.getByTestId('mpr-crosshair')).not.toHaveTextContent('9.0');
    });

    it('updates the readout when the engine reports a move', async () => {
      serve();
      const { engine } = await renderVolumeViewer();
      await waitFor(() => expect(screen.getByTestId('mpr-crosshair')).toHaveTextContent('1.5'));
      act(() => engine.emitCrosshair([10.25, -3, 40]));
      expect(screen.getByTestId('mpr-crosshair')).toHaveTextContent(
        'Crosshair (LPS, mm): 10.3, -3.0, 40.0',
      );
      await act(() => i18n.changeLanguage('vi'));
      expect(screen.getByTestId('mpr-crosshair')).toHaveTextContent('10,3; -3,0; 40,0');
    });
  });
});

describe('VolumeStudyView clipping panel on a phone', () => {
  let win: ReturnType<typeof windowOf>;

  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    useWorkspaceStore.getState().resetWorkspace();
  });
  afterEach(() => {
    win.restore();
  });

  async function openMesh(width: number) {
    win = windowOf(width);
    const user = userEvent.setup();
    serve();
    await renderVolumeViewer();
    await user.click(screen.getByRole('tab', { name: '3D' }));
    await screen.findByTestId('clip-x');
    return user;
  }

  const panel = () => {
    const found = document.querySelector<HTMLElement>('fieldset.mesh-view__clip');
    if (!found) throw new Error('the clipping panel is not on the page');
    return found;
  };

  it('folds the panel behind a bar that names it and says whether it is open', async () => {
    await openMesh(375);

    const bar = screen.getByRole('button', { name: 'Clipping (LPS, mm)' });
    expect(bar).toHaveAttribute('aria-expanded', 'false');
    expect(bar).toHaveAttribute('aria-controls', panel().id);
    expect(panel()).toHaveAttribute('hidden');
    expect(within(panel()).queryByRole('slider')).not.toBeInTheDocument();
  });

  it('opens and closes the panel with the bar, and Escape closes it and returns to the bar', async () => {
    const user = await openMesh(375);
    const bar = screen.getByRole('button', { name: 'Clipping (LPS, mm)' });

    await user.click(bar);
    expect(bar).toHaveAttribute('aria-expanded', 'true');
    expect(panel()).not.toHaveAttribute('hidden');
    expect(within(panel()).getAllByRole('slider')).toHaveLength(6);

    await user.click(bar);
    expect(bar).toHaveAttribute('aria-expanded', 'false');
    expect(panel()).toHaveAttribute('hidden');

    await user.click(bar);
    await user.keyboard('{Tab}{Escape}');
    expect(panel()).toHaveAttribute('hidden');
    expect(bar).toHaveFocus();
  });

  it('tags the bar while a clip is set, and Clear clipping removes the tag', async () => {
    const user = await openMesh(375);
    const bar = screen.getByRole('button', { name: 'Clipping (LPS, mm)' });
    expect(bar).not.toHaveAccessibleDescription();

    await user.click(bar);
    const from = within(screen.getByTestId('clip-x')).getByRole('slider', {
      name: 'Right → Left (x): from',
    });
    fireEvent.keyDown(from, RIGHT_KEY);
    await user.click(bar);
    expect(bar).toHaveAttribute('aria-expanded', 'false');
    await waitFor(() => expect(bar).toHaveAccessibleDescription('Clipped'));
    expect(bar).toHaveAccessibleName('Clipping (LPS, mm)');

    await user.click(screen.getByRole('button', { name: /Clear clipping/ }));
    expect(bar).not.toHaveAccessibleDescription();
  });

  it.each([
    [800, true],
    [375, false],
  ])(
    'shows the tag in the legend while a clip is set, unless the panel is folded (%i px)',
    async (width, shown) => {
      const user = await openMesh(width);
      if (width < 576) await user.click(screen.getByRole('button', { name: 'Clipping (LPS, mm)' }));
      const z = within(screen.getByTestId('clip-z')).getByRole('slider', {
        name: 'Inferior → Superior (z): from',
      });
      fireEvent.keyDown(z, RIGHT_KEY);

      const legendTag = () => panel().querySelector('legend .mesh-view__clip-tag');
      await waitFor(() =>
        expect(screen.getByRole('button', { name: /Clear clipping/ })).toBeEnabled(),
      );
      expect(legendTag() !== null).toBe(shown);
      if (!shown) return;
      const group = screen.getByRole('group', { name: 'Clipping (LPS, mm)' });
      expect(group).toHaveAccessibleDescription(/^Clipped/);
      const [first] = (group.getAttribute('aria-describedby') ?? '').split(' ');
      expect(document.getElementById(first ?? '')?.querySelector('[role="img"]')).toBeNull();

      await user.click(screen.getByRole('button', { name: /Clear clipping/ }));
      expect(legendTag()).toBeNull();
      expect(
        screen.getByRole('group', { name: 'Clipping (LPS, mm)' }),
      ).not.toHaveAccessibleDescription(/Clipped/);
    },
  );

  it.each([
    [576, false],
    [575, true],
  ])('folds the panel at the bound: %i px wide gives a bar %s', async (width, folded) => {
    await openMesh(width);

    expect(screen.queryByRole('button', { name: 'Clipping (LPS, mm)' }) !== null).toBe(folded);
    expect(within(panel()).queryAllByRole('slider').length > 0).toBe(!folded);
  });

  it('keeps focus when the window turns: the bar in the narrow layout, a slider in the wide one', async () => {
    const user = await openMesh(800);
    const first = within(panel()).getAllByRole('slider')[0] as HTMLElement;
    await user.click(first);
    first.focus();
    expect(first).toHaveFocus();

    win.resize(375);
    const bar = await screen.findByRole('button', { name: 'Clipping (LPS, mm)' });
    await waitFor(() => expect(bar).toHaveFocus());

    win.resize(800);
    await waitFor(() => expect(within(panel()).getAllByRole('slider')[0]).toHaveFocus());
  });

  it('puts focus on the scene when the bar goes away before any slider exists', async () => {
    win = windowOf(375);
    const fake = createFakeBackends();
    const silent: VolumeBackends = { ...fake.backends, MeshScene: () => <div /> };
    renderWithProviders(
      <VolumeBackendsContext.Provider value={silent}>
        <MeshView
          structures={[]}
          styles={{}}
          onPick={() => undefined}
          onLoadError={() => undefined}
        />
      </VolumeBackendsContext.Provider>,
    );
    const bar = screen.getByRole('button', { name: 'Clipping (LPS, mm)' });
    act(() => bar.focus());
    expect(bar).toHaveFocus();

    win.resize(800);
    await waitFor(() => expect(screen.getByTestId('mesh-canvas')).toHaveFocus());
  });
});

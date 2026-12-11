import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http as mock, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { InputType, StudyDto } from '@/api/types';
import { useAuthStore } from '@/features/auth/authStore';
import { useWorkspaceStore } from '@/features/layout/workspaceStore';
import i18n from '@/i18n';
import { createFakeBackends } from '@/test/fakeVolumeBackends';
import {
  ctStudy,
  dicomXrayStudy,
  model,
  segModel,
  stackStudy,
  study,
  tokens,
} from '@/test/fixtures';
import { renderWithProviders } from '@/test/render';
import { API, server } from '@/test/server';
import { stubToolbarSize } from '@/test/toolbarSize';
import { VolumeBackendsContext } from './volume/backends';
import ViewerPage from './ViewerPage';

function serve(s: StudyDto) {
  const models: string[] = [];
  server.use(
    mock.get(`${API}/studies/${s.id}`, () => HttpResponse.json(s)),
    mock.get(`${API}/studies/${s.id}/predictions`, () => HttpResponse.json([])),
    mock.get(`${API}/models`, ({ request }) => {
      const inputType = new URL(request.url).searchParams.get('inputType') ?? '';
      models.push(inputType);
      if (inputType === 'IMAGE_STACK') return HttpResponse.json([]);
      return HttpResponse.json(inputType.endsWith('_2D') ? [model] : [segModel]);
    }),
  );
  return models;
}

function renderViewer(s: StudyDto) {
  const fake = createFakeBackends();
  renderWithProviders(
    <VolumeBackendsContext.Provider value={fake.backends}>
      <ViewerPage />
    </VolumeBackendsContext.Provider>,
    { route: `/studies/${s.id}`, path: '/studies/:studyId' },
  );
  return fake;
}

describe('ViewerPage routing by input type', () => {
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
  });

  it('keeps the 2D canvas viewer for an IMAGE_2D study', async () => {
    const models = serve(study);
    const fake = renderViewer(study);

    expect(await screen.findByRole('img', { name: 'CR CHEST' })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'MPR' })).not.toBeInTheDocument();
    expect(fake.engines).toHaveLength(0);
    await screen.findByRole('button', { name: /Run AI/ });
    expect(models).toEqual(['IMAGE_2D']);
  });

  it('names each tool switch with a tooltip, so a narrow screen can show only the icon', async () => {
    const user = userEvent.setup();
    serve(study);
    renderViewer(study);

    await screen.findByRole('img', { name: 'CR CHEST' });
    // The icon adds its own name in front of the label, so match the end.
    for (const name of [/Pan$/, /Zoom$/, /Window\/Level$/]) {
      expect(screen.getByRole('radio', { name })).toBeInTheDocument();
    }
    await user.hover(screen.getByText('Pan'));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Pan');
  });

  it.each<InputType>(['NIFTI', 'DICOM_SERIES'])(
    'opens MPR | 3D tabs for a %s volume and lists models for that input type',
    async (inputType) => {
      const volume: StudyDto = { ...ctStudy, inputType };
      const models = serve(volume);
      const fake = renderViewer(volume);

      expect(await screen.findByRole('tab', { name: 'MPR' })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      expect(screen.getByRole('tab', { name: '3D' })).toBeInTheDocument();
      expect(await screen.findByRole('img', { name: 'Axial view' })).toBeInTheDocument();
      await screen.findByRole('button', { name: /Run segmentation/ });
      await waitFor(() => expect(fake.engines[0]?.loads).toEqual([ctStudy.series[0]?.volumeUrl]));
      expect(models).toContain(inputType);
    },
  );

  it('shows a DICOM X-ray in the 2D canvas viewer with the X-ray models', async () => {
    const models = serve(dicomXrayStudy);
    const fake = renderViewer(dicomXrayStudy);

    expect(await screen.findByRole('img', { name: 'DX CHEST' })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'MPR' })).not.toBeInTheDocument();
    expect(fake.engines).toHaveLength(0);
    await screen.findByRole('button', { name: /Run AI/ });
    expect(models).toEqual(['DICOM_2D']);
  });

  it('opens an image stack in MPR', async () => {
    const models = serve(stackStudy);
    const fake = renderViewer(stackStudy);

    expect(await screen.findByRole('tab', { name: 'MPR' })).toBeInTheDocument();
    await waitFor(() => expect(fake.engines[0]?.loads).toEqual([stackStudy.series[0]?.volumeUrl]));
    expect(models).toContain('IMAGE_STACK');
  });
});

describe('AI panel handle', () => {
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    useWorkspaceStore.getState().resetWorkspace();
  });

  it('hides and shows the panel from a button that names the panel it controls', async () => {
    const user = userEvent.setup();
    serve(study);
    renderViewer(study);

    const hide = await screen.findByRole('button', { name: 'Hide AI panel' });
    const aside = document.querySelector('.viewer-page__ai');
    expect(aside).not.toBeNull();
    expect(hide).toHaveAttribute('aria-expanded', 'true');
    expect(hide).toHaveAttribute('aria-controls', aside?.id);
    expect(aside).not.toHaveAttribute('hidden');

    await user.click(hide);

    expect(aside).toHaveAttribute('hidden');
    const show = screen.getByRole('button', { name: 'Show AI panel' });
    expect(show).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: /Run AI/ })).not.toBeInTheDocument();

    await user.click(show);

    expect(aside).not.toHaveAttribute('hidden');
    expect(screen.getByRole('button', { name: 'Hide AI panel' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('moves focus to the handle when the panel hides with focus inside it', async () => {
    serve(study);
    renderViewer(study);

    await screen.findByRole('button', { name: /Run AI/ });
    const panelTab = within(document.querySelector<HTMLElement>('.viewer-page__ai')!).getAllByRole(
      'tab',
    )[0]!;
    act(() => panelTab.focus());
    expect(panelTab).toHaveFocus();

    act(() => useWorkspaceStore.getState().setAiPanelHidden(true));

    expect(screen.getByRole('button', { name: 'Show AI panel' })).toHaveFocus();
  });

  it('keeps focus where it is when the panel hides with focus outside it', async () => {
    serve(study);
    renderViewer(study);

    const toolbar = await screen.findByRole('toolbar');
    const reset = within(toolbar).getByRole('button', { name: 'Reset' });
    act(() => reset.focus());

    act(() => useWorkspaceStore.getState().setAiPanelHidden(true));

    expect(reset).toHaveFocus();
  });

  it('puts the handle right before the panel in the page order', async () => {
    serve(study);
    renderViewer(study);

    const hide = await screen.findByRole('button', { name: 'Hide AI panel' });
    expect(hide.nextElementSibling).toBe(document.querySelector('.viewer-page__ai'));
  });
});

describe('X-ray viewer bar', () => {
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    useWorkspaceStore.getState().resetWorkspace();
  });

  it('holds the back link, the study tags and the report actions, in that order', async () => {
    serve(study);
    renderViewer(study);

    await screen.findByRole('img', { name: 'CR CHEST' });
    const bar = document.querySelector<HTMLElement>('.viewer-bar');
    expect(bar).not.toBeNull();
    const inBar = within(bar!);
    const back = inBar.getByRole('link', { name: /Back to case/ });
    const tags = inBar.getByTestId('pixel-spacing');
    const add = inBar.getByRole('button', { name: /Add to report/ });
    const open = inBar.getByRole('button', { name: 'Open report' });

    expect(back).toHaveAttribute('href', `/cases/${study.patientId}`);
    const follows = (a: Element, b: Element) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(back, tags)).toBe(true);
    expect(follows(tags, add)).toBe(true);
    expect(follows(add, open)).toBe(true);
  });

  it('keeps the report actions and the study tags out of the toolbar', async () => {
    serve(study);
    renderViewer(study);

    const toolbar = await screen.findByRole('toolbar');
    const inToolbar = within(toolbar);
    expect(inToolbar.queryByRole('button', { name: /Add to report/ })).not.toBeInTheDocument();
    expect(inToolbar.queryByRole('button', { name: 'Open report' })).not.toBeInTheDocument();
    expect(inToolbar.queryByTestId('pixel-spacing')).not.toBeInTheDocument();
  });
});

describe('X-ray viewer bar fit', () => {
  let size: ReturnType<typeof stubToolbarSize> | null = null;
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    useWorkspaceStore.getState().resetWorkspace();
  });
  afterEach(() => {
    size?.restore();
    size = null;
  });

  const bar = () => document.querySelector<HTMLElement>('.viewer-bar')!;

  it('shows the report actions with their names while the row has room', async () => {
    size = stubToolbarSize(900, {}, { inline: 700, compact: 500 });
    serve(study);
    renderViewer(study);

    const add = await screen.findByRole('button', { name: /Add to report/ });
    expect(bar()).toHaveClass('viewer-bar--inline');
    expect(add).toHaveTextContent('Add to report');
  });

  it('turns the report actions into icons, with the same names, before the bar wraps', async () => {
    size = stubToolbarSize(600, {}, { inline: 700, compact: 500 });
    serve(study);
    renderViewer(study);

    const add = await screen.findByRole('button', { name: 'Add to report' });
    const open = screen.getByRole('button', { name: 'Open report' });
    expect(bar()).toHaveClass('viewer-bar--compact');
    expect(add).toHaveTextContent('');
    expect(open).toHaveTextContent('');
  });

  it('wraps, with the names back, only when even the icons do not fit', async () => {
    size = stubToolbarSize(400, {}, { inline: 700, compact: 500 });
    serve(study);
    renderViewer(study);

    const add = await screen.findByRole('button', { name: /Add to report/ });
    expect(bar()).toHaveClass('viewer-bar--wrap');
    expect(add).toHaveTextContent('Add to report');
  });

  it('keeps focus on the same button when its name turns into an icon', async () => {
    size = stubToolbarSize(900, {}, { inline: 700, compact: 500 });
    serve(study);
    renderViewer(study);
    const add = await screen.findByRole('button', { name: /Add to report/ });
    act(() => add.focus());

    size.resize(600);

    expect(bar()).toHaveClass('viewer-bar--compact');
    expect(screen.getByRole('button', { name: 'Add to report' })).toBe(add);
    expect(add).toHaveFocus();
  });

  it('shows no empty tag for a study without a body part', async () => {
    const bare = { ...study, bodyPart: '' };
    serve(bare);
    renderViewer(bare);

    await screen.findByRole('button', { name: /Add to report/ });
    const tags = Array.from(bar().querySelectorAll('.ant-tag'));
    expect(tags.length).toBeGreaterThan(0);
    for (const tag of tags) expect(tag.textContent?.trim()).not.toBe('');
  });
});

describe('X-ray compact opacity slider', () => {
  let size: ReturnType<typeof stubToolbarSize> | null = null;
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    useWorkspaceStore.getState().resetWorkspace();
  });
  afterEach(async () => {
    size?.restore();
    size = null;
    await i18n.changeLanguage('en');
  });

  it.each([
    ['en', 'Heatmap opacity'],
    ['vi', 'Độ mờ bản đồ nhiệt'],
  ])('keeps its name when the label is hidden (%s)', async (language, name) => {
    await i18n.changeLanguage(language);
    size = stubToolbarSize(500, { inline: 700, more: 400 });
    serve(study);
    renderViewer(study);

    const toolbar = await screen.findByRole('toolbar');
    expect(toolbar).toHaveClass('viewer-toolbar--more');
    expect(within(toolbar).queryByText(name)).not.toBeInTheDocument();
    expect(within(toolbar).getByRole('slider', { name })).toBeInTheDocument();
  });
});

describe('X-ray toolbar', () => {
  let size: ReturnType<typeof stubToolbarSize> | null = null;
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    useWorkspaceStore.getState().resetWorkspace();
  });
  afterEach(() => {
    size?.restore();
    size = null;
  });

  it('groups the controls: navigate, annotation tools and view', async () => {
    serve(study);
    renderViewer(study);

    const toolbar = await screen.findByRole('toolbar');
    const navigate = within(toolbar).getByRole('group', { name: 'Navigate' });
    expect(within(navigate).getAllByRole('radio')).toHaveLength(3);
    const tools = within(toolbar).getByRole('group', { name: 'Annotation tools' });
    expect(within(tools).getAllByRole('button')).toHaveLength(4);
    const view = within(toolbar).getByRole('group', { name: 'View' });
    for (const name of ['Show annotations', 'Reset', 'Screenshot']) {
      expect(within(view).getByRole('button', { name })).toBeInTheDocument();
    }
    expect(within(toolbar).queryByRole('button', { name: 'More tools' })).not.toBeInTheDocument();
  });

  it('draws reset as an undo arrow, in the toolbar and in the More menu', async () => {
    size = stubToolbarSize(800, { inline: 700, more: 400 });
    const user = userEvent.setup();
    serve(study);
    renderViewer(study);

    const toolbar = await screen.findByRole('toolbar');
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

  it('moves the view actions into a More tools menu when the row overflows', async () => {
    size = stubToolbarSize(500, { inline: 700, more: 400 });
    const user = userEvent.setup();
    serve(study);
    renderViewer(study);

    const toolbar = await screen.findByRole('toolbar');
    expect(within(toolbar).queryByRole('group', { name: 'View' })).not.toBeInTheDocument();
    const more = within(toolbar).getByRole('button', { name: 'More tools' });
    expect(more).toHaveAttribute('aria-haspopup', 'menu');
    expect(more).toHaveAttribute('aria-expanded', 'false');
    // The opacity slider stays on the row, with its name.
    expect(within(toolbar).getByRole('slider', { name: 'Heatmap opacity' })).toBeInTheDocument();

    await user.click(more);

    expect(more).toHaveAttribute('aria-expanded', 'true');
    const menu = await screen.findByRole('menu');
    // Each item's icon adds its own name in front of the label.
    for (const name of [/Hide annotations$/, /Reset$/, /Screenshot$/]) {
      expect(within(menu).getByRole('menuitem', { name })).toBeInTheDocument();
    }

    await user.click(within(menu).getByRole('menuitem', { name: /Hide annotations$/ }));

    await waitFor(() => expect(more).toHaveAttribute('aria-expanded', 'false'));
    await user.click(more);
    expect(
      await within(await screen.findByRole('menu')).findByRole('menuitem', {
        name: /Show annotations$/,
      }),
    ).toBeInTheDocument();
  });

  it('wraps when even the More layout overflows', async () => {
    size = stubToolbarSize(300, { inline: 700, more: 400 });
    serve(study);
    renderViewer(study);

    const toolbar = await screen.findByRole('toolbar');
    expect(toolbar).toHaveClass('viewer-toolbar--wrap');
    expect(within(toolbar).queryByRole('button', { name: 'More tools' })).not.toBeInTheDocument();
  });

  it('keeps every control inline while the row has no measured width', async () => {
    size = stubToolbarSize(0, { inline: 700 });
    serve(study);
    renderViewer(study);

    const toolbar = await screen.findByRole('toolbar');
    expect(within(toolbar).getByRole('group', { name: 'View' })).toBeInTheDocument();
    expect(within(toolbar).queryByRole('button', { name: 'More tools' })).not.toBeInTheDocument();
  });

  it('stays in the More layout until the row is HYSTERESIS wider than the inline one needs', async () => {
    size = stubToolbarSize(690, { inline: 700, more: 400 });
    serve(study);
    renderViewer(study);
    const toolbar = await screen.findByRole('toolbar');
    expect(toolbar).toHaveClass('viewer-toolbar--more');

    size.resize(710);
    expect(toolbar).toHaveClass('viewer-toolbar--more');
    size.resize(716);
    expect(toolbar).toHaveClass('viewer-toolbar--inline');
  });

  it('moves focus to the More tools button when the focused control goes into the menu', async () => {
    size = stubToolbarSize(800, { inline: 700, more: 400 });
    serve(study);
    renderViewer(study);

    const toolbar = await screen.findByRole('toolbar');
    const reset = within(toolbar).getByRole('button', { name: 'Reset' });
    act(() => reset.focus());
    expect(reset).toHaveFocus();

    size.resize(500);

    expect(within(toolbar).getByRole('button', { name: 'More tools' })).toHaveFocus();
  });

  it('does not mistake the layout it has not drawn yet for an overflow', async () => {
    size = stubToolbarSize(800, { inline: 700, more: 400 });
    serve(study);
    renderViewer(study);
    const toolbar = await screen.findByRole('toolbar');
    expect(toolbar).toHaveClass('viewer-toolbar--inline');

    // Two notifications before the first change is drawn: the second must not read the old,
    // still inline row as the More layout overflowing.
    size.resize(500, 2);

    expect(toolbar).toHaveClass('viewer-toolbar--more');
    expect(within(toolbar).getByRole('button', { name: 'More tools' })).toBeInTheDocument();
  });

  it('steps down after a language change that made the copy wider, with no resize', async () => {
    size = stubToolbarSize(690, { inline: 650, more: 400 });
    serve(study);
    renderViewer(study);
    const toolbar = await screen.findByRole('toolbar');
    expect(toolbar).toHaveClass('viewer-toolbar--inline');

    // The other language needs more room inline; the box does not change size.
    size.setNeeds({ inline: 750, more: 400 });
    await act(() => i18n.changeLanguage('vi'));
    try {
      expect(toolbar).toHaveClass('viewer-toolbar--more');
    } finally {
      await act(() => i18n.changeLanguage('en'));
    }
  });

  it('keeps focus on the toolbar when the More menu gives way to wrapping', async () => {
    size = stubToolbarSize(500, { inline: 700, more: 400 });
    serve(study);
    renderViewer(study);
    const toolbar = await screen.findByRole('toolbar');
    const more = within(toolbar).getByRole('button', { name: 'More tools' });
    act(() => more.focus());
    expect(more).toHaveFocus();

    size.resize(300);

    expect(toolbar).toHaveClass('viewer-toolbar--wrap');
    expect(within(toolbar).getByRole('button', { name: 'Show annotations' })).toHaveFocus();
  });

  it('measures again when the language changes, because the copy has another width', async () => {
    size = stubToolbarSize(690, { inline: 700, more: 400 });
    serve(study);
    renderViewer(study);
    const toolbar = await screen.findByRole('toolbar');
    expect(toolbar).toHaveClass('viewer-toolbar--more');

    // Another language needs less room inline; the old measurement must not hold it back.
    size.setNeeds({ inline: 650, more: 400 });
    await act(() => i18n.changeLanguage('vi'));
    try {
      expect(toolbar).toHaveClass('viewer-toolbar--inline');
    } finally {
      await act(() => i18n.changeLanguage('en'));
    }
  });
});

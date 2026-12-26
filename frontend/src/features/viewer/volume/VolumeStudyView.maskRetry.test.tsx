import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http as mock, HttpResponse } from 'msw';
import { useEffect, useMemo } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { studiesApi } from '@/api/endpoints';
import { queryKeys } from '@/api/queryKeys';
import { useAuthStore } from '@/features/auth/authStore';
import { useWorkspaceStore } from '@/features/layout/workspaceStore';
import i18n, { setLanguage } from '@/i18n';
import { createFakeBackends, type FakeMprEngine } from '@/test/fakeVolumeBackends';
import { ctStudy, SEG_JOB_ID, segModel, segPrediction, tokens } from '@/test/fixtures';
import { renderWithProviders } from '@/test/render';
import { API, server } from '@/test/server';
import { useRefreshBudget, type RefreshBudget } from '../lib/useRefreshBudget';
import { VolumeStudyView } from './VolumeStudyView';
import { VolumeBackendsContext, type VolumeBackends } from './backends';

const MASK_BASE = `/medimg/predictions/${SEG_JOB_ID}/1/segmentation.nii.gz?X-Amz-Signature=`;
const VOLUME_BASE = '/medimg/studies/ct/series/v/volume.nii.gz?X-Amz-Signature=';
const MASK_ERROR = 'Could not load the segmentation mask';

interface Deferred {
  promise: Promise<void>;
  release: () => void;
}

function deferred(): Deferred {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** What the mocked API did, and what the fake engine is told to refuse. */
interface Run {
  /** `GET /predictions/{job}` requests so far. */
  predictionCalls: number;
  holdPrediction: Deferred | null;
  brokenPrediction: boolean;
  /** The signature of the segmentation link in the n-th prediction answer. */
  maskSignature: (n: number) => string;
  /** `GET /studies/{id}` requests so far. */
  studyCalls: number;
  holdStudy: Deferred | null;
  /** The engine refuses these mask links. */
  badMask: (url: string) => boolean;
  /** The engine refuses these volume links. */
  badVolume: (url: string) => boolean;
  /** The engine's factory waits for this before it makes the engine. */
  engineGate: Promise<void> | null;
}

function prepare(): Run {
  const state: Run = {
    predictionCalls: 0,
    holdPrediction: null,
    brokenPrediction: false,
    maskSignature: (n) => String(n),
    studyCalls: 0,
    holdStudy: null,
    badMask: () => false,
    badVolume: () => false,
    engineGate: null,
  };
  server.use(
    mock.get(`${API}/studies/${ctStudy.id}`, async () => {
      state.studyCalls += 1;
      const n = state.studyCalls;
      if (state.holdStudy) await state.holdStudy.promise;
      return HttpResponse.json({
        ...ctStudy,
        series: ctStudy.series.map((s) => ({ ...s, volumeUrl: `${VOLUME_BASE}${n}` })),
      });
    }),
    mock.get(`${API}/studies/${ctStudy.id}/predictions`, () => HttpResponse.json([segPrediction])),
    mock.get(`${API}/models`, () => HttpResponse.json([segModel])),
    mock.get(`${API}/predictions/${SEG_JOB_ID}`, async () => {
      state.predictionCalls += 1;
      const n = state.predictionCalls;
      if (state.holdPrediction) await state.holdPrediction.promise;
      if (state.brokenPrediction)
        return HttpResponse.json({ status: 500, title: 'Error' }, { status: 500 });
      const artifacts = segPrediction.artifacts;
      return HttpResponse.json({
        ...segPrediction,
        artifacts: artifacts && {
          ...artifacts,
          segmentation: `${MASK_BASE}${state.maskSignature(n)}`,
        },
      });
    }),
  );
  return state;
}

/** The page's refresh budget with what went through it, and the client the page uses. */
const page: {
  budget: RefreshBudget | null;
  spends: number;
  resets: number;
  client: QueryClient | null;
} = { budget: null, spends: 0, resets: 0, client: null };

function Host() {
  const real = useRefreshBudget();
  const counting = useMemo<RefreshBudget>(
    () => ({
      spend: <T,>(refetch: () => T) =>
        real.spend(() => {
          page.spends += 1;
          return refetch();
        }),
      reset: () => {
        page.resets += 1;
        real.reset();
      },
    }),
    [real],
  );
  const client = useQueryClient();
  useEffect(() => {
    page.budget = counting;
    page.client = client;
  }, [counting, client]);
  const study = useQuery({
    queryKey: queryKeys.studies.detail(ctStudy.id),
    queryFn: () => studiesApi.get(ctStudy.id),
  });
  if (!study.data) return null;
  return (
    <VolumeStudyView study={study.data} refetchStudy={study.refetch} refreshBudget={counting} />
  );
}

async function open(state: Run) {
  await setLanguage('en');
  page.spends = 0;
  page.resets = 0;
  const fake = createFakeBackends({
    refuses: (url) => state.badVolume(url),
    refusesLabelmap: (url) => state.badMask(url),
  });
  const backends: VolumeBackends = {
    ...fake.backends,
    loadMprEngine: () =>
      (state.engineGate ?? Promise.resolve()).then(() => fake.backends.loadMprEngine()),
  };
  renderWithProviders(
    <VolumeBackendsContext.Provider value={backends}>
      <Host />
    </VolumeBackendsContext.Provider>,
    { route: `/studies/${ctStudy.id}`, path: '/studies/:studyId' },
  );
  const user = userEvent.setup();
  await screen.findByRole('tab', { name: '3D' });
  return { user, fake };
}

/** Lets the requests and the renders that follow a step finish. */
async function settle() {
  for (let n = 0; n < 3; n += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

const maskText = () => screen.queryByText(MASK_ERROR);
const maskAlert = () => maskText()?.closest<HTMLElement>('.ant-alert') ?? null;
const maskWrap = () => maskAlert()?.closest<HTMLElement>('.mpr-view__notice-wrap') ?? null;
const maskButton = () => within(maskWrap() ?? document.body).getByRole('button', { name: /Retry/ });
const badge = () => screen.queryByText('Loading segmentation…');
const volumeBlock = () => document.querySelector<HTMLElement>('.mpr-view__status--error');
const volumeButton = () =>
  within(volumeBlock() ?? document.body).getByRole('button', { name: /Retry/ });
/** The labelmaps the engine was given, without the empty one it gets while there is none. */
const masksOf = (engine: FakeMprEngine) => engine.labelmaps.filter((l) => l !== null);
const axial = () => screen.getByTestId('mpr-axial');
const engineOf = (fake: ReturnType<typeof createFakeBackends>) =>
  fake.engines[fake.engines.length - 1] as FakeMprEngine;

/** Counts the alerts added to the mask's strip, as a screen reader would announce them. */
function watchMaskAlerts() {
  let added = 0;
  const count = (nodes: NodeList) => {
    for (const node of nodes) {
      if (!(node instanceof Element)) continue;
      if (node.matches('.ant-alert') || node.querySelector('.ant-alert')) added += 1;
    }
  };
  const observer = new MutationObserver((records) => {
    for (const record of records) count(record.addedNodes);
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return {
    get count() {
      for (const record of observer.takeRecords()) count(record.addedNodes);
      return added;
    },
    stop: () => observer.disconnect(),
  };
}

/** The mask's first link is refused, so its error shows. */
async function openFailedMask() {
  const state = prepare();
  state.badMask = (url) => url.endsWith('Signature=1');
  const view = await open(state);
  await waitFor(() => expect(maskAlert()).not.toBeNull());
  await settle();
  const engine = engineOf(view.fake);
  return { state, ...view, engine };
}

/** Uses the page's budget up, as three failures in a row would. */
function exhaustBudget() {
  const current = page.budget;
  if (!current) throw new Error('the page has no budget');
  for (let n = 0; n < 3; n += 1) current.spend(() => undefined);
}

describe('the MPR segmentation mask and its Retry', () => {
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    useWorkspaceStore.getState().resetWorkspace();
  });
  afterEach(async () => {
    cleanup();
    await i18n.changeLanguage('en');
  });

  describe('Retry on the mask error', () => {
    it('loads the link of its own request, and keeps the volume and the views as they were', async () => {
      const { state, user, engine } = await openFailedMask();
      const calls = state.predictionCalls;
      const volumeLoads = engine.loads.length;
      const windows = engine.windows.length;
      const crosshair = screen.getByTestId('mpr-crosshair').textContent;
      state.badMask = (url) => !url.endsWith(`Signature=${calls + 1}`);
      const { spends, resets } = page;

      await user.click(maskButton());
      await waitFor(() => expect(maskAlert()).toBeNull());
      await settle();
      expect(state.predictionCalls).toBe(calls + 1);
      const loaded = masksOf(engine)[masksOf(engine).length - 1];
      expect(loaded?.url).toBe(`${MASK_BASE}${calls + 1}`);
      expect(badge()).toBeNull();
      expect(engine.loads.length, 'the volume was not loaded again').toBe(volumeLoads);
      expect(engine.windows.length).toBe(windows);
      expect(screen.getByTestId('mpr-crosshair').textContent).toBe(crosshair);
      expect(page.spends).toBe(spends);
      expect(page.resets).toBe(resets);
    });

    it('loads the link of its Retry with the colours, the hidden labels and the opacity the view has', async () => {
      const { state, user, engine } = await openFailedMask();
      const calls = state.predictionCalls;
      await user.click(await screen.findByRole('button', { name: 'Show/hide Spleen' }));
      fireEvent.change(screen.getByLabelText('Colour of Liver'), { target: { value: '#00ff00' } });
      fireEvent.keyDown(screen.getByRole('slider', { name: 'Segmentation opacity' }), {
        key: 'ArrowRight',
        keyCode: 39,
        which: 39,
      });
      await settle();
      const failed = masksOf(engine)[masksOf(engine).length - 1];
      expect(failed?.hidden, 'the failed load was made before the restyle').toEqual([]);
      state.badMask = (url) => !url.endsWith(`Signature=${calls + 1}`);

      await user.click(maskButton());
      await waitFor(() => expect(maskAlert()).toBeNull());
      await settle();
      const loaded = masksOf(engine)[masksOf(engine).length - 1];
      expect(loaded?.url).toBe(`${MASK_BASE}${calls + 1}`);
      expect(loaded?.hidden).toEqual([2]);
      expect(loaded?.colorLut[2]?.[3]).toBe(0);
      expect(loaded?.colorLut[1]).toEqual([0, 255, 0, 255]);
      expect(engine.opacities[engine.opacities.length - 1]).toBeCloseTo(0.55);
    });

    it('comes back with the error and Retry when the request fails, announced once', async () => {
      const { state, user, engine } = await openFailedMask();
      const calls = state.predictionCalls;
      const loads = masksOf(engine).length;
      state.brokenPrediction = true;
      const alerts = watchMaskAlerts();
      const { spends } = page;

      await user.click(maskButton());
      await waitFor(() => expect(state.predictionCalls).toBe(calls + 1));
      await waitFor(() => expect(alerts.count).toBe(1));
      await settle();
      expect(maskAlert()).toHaveTextContent(MASK_ERROR);
      expect(maskButton()).toBeEnabled();
      expect(maskButton()).not.toHaveClass('ant-btn-loading');
      expect(masksOf(engine).length, 'no mask load without a link').toBe(loads);
      expect(state.predictionCalls).toBe(calls + 1);
      expect(page.spends).toBe(spends);
      alerts.stop();
    });

    it('comes back with the error and Retry when the fresh link fails too, on every press', async () => {
      const { state, user, engine } = await openFailedMask();
      const calls = state.predictionCalls;
      const loads = masksOf(engine).length;
      state.badMask = () => true;
      const alerts = watchMaskAlerts();
      const { spends } = page;

      for (let press = 1; press <= 2; press += 1) {
        await user.click(maskButton());
        await waitFor(() => expect(state.predictionCalls).toBe(calls + press));
        await waitFor(() => expect(alerts.count).toBe(press));
        await settle();
        expect(masksOf(engine).length, 'one load for the press').toBe(loads + press);
        expect(maskButton()).toBeEnabled();
        expect(maskButton()).not.toHaveClass('ant-btn-loading');
      }
      expect(state.predictionCalls, 'one request for each press and none of their own').toBe(
        calls + 2,
      );
      expect(page.spends).toBe(spends);
      alerts.stop();
    });

    it('sends one request for two presses before a render', async () => {
      const { state, engine } = await openFailedMask();
      const calls = state.predictionCalls;
      const loads = masksOf(engine).length;
      state.holdPrediction = deferred();
      const button = maskButton();
      act(() => {
        button.click();
        button.click();
      });
      await settle();
      expect(state.predictionCalls, 'two presses send one request').toBe(calls + 1);
      state.holdPrediction.release();
      await settle();
      expect(masksOf(engine).length, 'one load for the two presses').toBe(loads + 1);
    });

    it('works when the budget is used up, and spends nothing', async () => {
      const { state, user, engine } = await openFailedMask();
      exhaustBudget();
      const { spends } = page;
      const calls = state.predictionCalls;
      state.badMask = (url) => !url.endsWith(`Signature=${calls + 1}`);

      await user.click(maskButton());
      await waitFor(() => expect(maskAlert()).toBeNull());
      expect(state.predictionCalls).toBe(calls + 1);
      expect(masksOf(engine)[masksOf(engine).length - 1]?.url).toBe(`${MASK_BASE}${calls + 1}`);
      expect(page.spends).toBe(spends);
    });

    it('keeps the error with a loading button while it asks and loads, and never shows the badge with it', async () => {
      const { state, user, engine } = await openFailedMask();
      const calls = state.predictionCalls;
      state.badMask = (url) => !url.endsWith(`Signature=${calls + 1}`);
      state.holdPrediction = deferred();
      engine.holdLabelmap = true;

      await user.click(maskButton());
      await waitFor(() => expect(state.predictionCalls).toBe(calls + 1));
      expect(maskAlert()).toHaveTextContent(MASK_ERROR);
      expect(maskButton()).toHaveClass('ant-btn-loading');
      expect(maskAlert()).toHaveAttribute('aria-busy', 'true');
      expect(badge()).toBeNull();

      state.holdPrediction.release();
      const loads = masksOf(engine).length;
      await waitFor(() => expect(masksOf(engine).length).toBe(loads + 1));
      await settle();
      expect(maskAlert()).toHaveTextContent(MASK_ERROR);
      expect(maskButton()).toHaveClass('ant-btn-loading');
      expect(badge()).toBeNull();

      act(() => engine.releaseLabelmap());
      await waitFor(() => expect(maskAlert()).toBeNull());
      expect(badge()).toBeNull();
    });

    it('keeps the focus on the button through a press, and puts it on the active view after a success', async () => {
      const { state, user, engine } = await openFailedMask();
      const calls = state.predictionCalls;
      state.badMask = () => true;
      state.holdPrediction = deferred();
      act(() => maskButton().focus());

      await user.keyboard('{Enter}');
      await waitFor(() => expect(state.predictionCalls).toBe(calls + 1));
      expect(maskButton()).toHaveFocus();
      state.holdPrediction.release();
      await waitFor(() => expect(maskButton()).not.toHaveClass('ant-btn-loading'));
      expect(maskButton(), 'after a failed press').toHaveFocus();

      state.badMask = (url) => url.endsWith('Signature=never');
      state.holdPrediction = null;
      await user.keyboard('{Enter}');
      await waitFor(() => expect(maskAlert()).toBeNull());
      await waitFor(() => expect(axial()).toHaveFocus());
      expect(masksOf(engine).length).toBeGreaterThan(1);
    });

    it('leaves the focus where the user moved it during a press', async () => {
      const { state, user } = await openFailedMask();
      const calls = state.predictionCalls;
      state.badMask = (url) => url.endsWith('Signature=never');
      state.holdPrediction = deferred();
      act(() => maskButton().focus());
      await user.keyboard('{Enter}');
      await waitFor(() => expect(state.predictionCalls).toBe(calls + 1));
      await user.click(document.body);
      state.holdPrediction.release();
      await waitFor(() => expect(maskAlert()).toBeNull());
      await settle();
      expect(axial()).not.toHaveFocus();
    });

    it('names its button Retry and describes it with the error', async () => {
      await openFailedMask();
      expect(maskButton()).toHaveAccessibleName('Retry');
      expect(maskButton()).toHaveAccessibleDescription(MASK_ERROR);
    });
  });

  describe('a fresh link for the mask', () => {
    it('tries a failed mask once with a link it has not tried, and shows the badge meanwhile', async () => {
      const { state, engine } = await openFailedMask();
      const loads = masksOf(engine).length;
      const calls = state.predictionCalls;
      engine.holdLabelmap = true;
      state.badMask = () => true;
      const alerts = watchMaskAlerts();

      await act(async () => {
        await page.client?.refetchQueries({ queryKey: queryKeys.predictions.detail(SEG_JOB_ID) });
      });
      await waitFor(() => expect(masksOf(engine).length).toBe(loads + 1));
      expect(state.predictionCalls).toBe(calls + 1);
      expect(masksOf(engine)[loads]?.url).toBe(`${MASK_BASE}${calls + 1}`);
      expect(badge()).toBeInTheDocument();
      expect(maskAlert()).toBeNull();

      act(() => engine.releaseLabelmap());
      await waitFor(() => expect(maskAlert()).not.toBeNull());
      await settle();
      expect(badge()).toBeNull();
      expect(alerts.count, 'the error is announced once').toBe(1);
      expect(masksOf(engine).length).toBe(loads + 1);
      alerts.stop();
    });

    it('does not reload a mask that is shown when its link changes', async () => {
      const state = prepare();
      const { fake } = await open(state);
      await waitFor(() => expect(masksOf(engineOf(fake)).length).toBe(1));
      await settle();
      const engine = engineOf(fake);
      await act(async () => {
        await page.client?.refetchQueries({ queryKey: queryKeys.predictions.detail(SEG_JOB_ID) });
      });
      await settle();
      expect(state.predictionCalls).toBeGreaterThan(1);
      expect(masksOf(engine).length).toBe(1);
    });

    it('does not try a failed mask again with no new link, whatever else changes', async () => {
      const { state, user, engine } = await openFailedMask();
      const loads = masksOf(engine).length;
      expect(loads, 'the failed link was tried once').toBe(1);
      const calls = state.predictionCalls;
      await user.click(screen.getByRole('tab', { name: '3D' }));
      await settle();
      await user.click(screen.getByRole('tab', { name: 'MPR' }));
      await settle();
      expect(masksOf(engine).length).toBe(loads);
      expect(state.predictionCalls).toBe(calls);
      expect(maskAlert()).not.toBeNull();
    });

    it('does not try a link again that was already tried', async () => {
      const { state, engine } = await openFailedMask();
      state.maskSignature = () => 'same';
      state.badMask = () => true;
      const refetch = () =>
        act(async () => {
          await page.client?.refetchQueries({
            queryKey: queryKeys.predictions.detail(SEG_JOB_ID),
          });
        });
      await refetch();
      await waitFor(() => expect(maskAlert()).not.toBeNull());
      await settle();
      const loads = masksOf(engine).length;
      await refetch();
      await refetch();
      await settle();
      expect(masksOf(engine).length, 'the same link is not loaded twice').toBe(loads);
    });

    it('does not go back to a link it tried before the last one', async () => {
      const { state, user, engine } = await openFailedMask();
      const calls = state.predictionCalls;
      state.badMask = () => true;
      await user.click(maskButton());
      await waitFor(() => expect(state.predictionCalls).toBe(calls + 1));
      await settle();
      const loads = masksOf(engine).length;
      expect(loads).toBe(2);

      state.maskSignature = () => '1';
      await act(async () => {
        await page.client?.refetchQueries({ queryKey: queryKeys.predictions.detail(SEG_JOB_ID) });
      });
      await settle();
      expect(state.predictionCalls).toBe(calls + 2);
      expect(masksOf(engine).length, 'the first link was tried already').toBe(loads);
    });
  });

  describe('the volume Retry', () => {
    async function openFailedVolume() {
      const state = prepare();
      state.badVolume = () => true;
      const view = await open(state);
      await waitFor(() => expect(volumeBlock()).not.toBeNull());
      await settle();
      return { state, ...view };
    }

    it('stays the same button through a press, keeps its focus, and hands it to the active view', async () => {
      const { state, user, fake } = await openFailedVolume();
      const calls = state.studyCalls;
      const button = volumeButton();
      state.holdStudy = deferred();
      act(() => button.focus());

      await user.keyboard('{Enter}');
      await waitFor(() => expect(state.studyCalls).toBe(calls + 1));
      expect(button.isConnected).toBe(true);
      expect(button).toHaveClass('ant-btn-loading');
      expect(button).toHaveFocus();

      state.holdStudy.release();
      await waitFor(() => expect(button).not.toHaveClass('ant-btn-loading'));
      await settle();
      expect(volumeBlock()).not.toBeNull();
      expect(button.isConnected).toBe(true);
      expect(button, 'after a failed press').toHaveFocus();

      state.holdStudy = null;
      state.badVolume = () => false;
      await user.keyboard('{Enter}');
      await waitFor(() => expect(volumeBlock()).toBeNull());
      await waitFor(() => expect(axial()).toHaveFocus());
      expect(engineOf(fake).loads.length).toBeGreaterThan(1);
    });

    it('moves no focus when the error first appears', async () => {
      const state = prepare();
      state.badVolume = () => true;
      const gate = deferred();
      state.engineGate = gate.promise;
      await open(state);
      const thumb = document.querySelector<HTMLElement>('.series-thumb');
      act(() => thumb?.focus());
      expect(thumb).toHaveFocus();
      gate.release();
      await waitFor(() => expect(volumeBlock()).not.toBeNull());
      await settle();
      expect(thumb).toHaveFocus();
    });

    it('is one alert block through two failed presses, with a new message at each change', async () => {
      const { state, user } = await openFailedVolume();
      const block = volumeBlock() as HTMLElement;
      let message: Element | null = screen.getByText('Could not load the CT volume');
      expect(block).toHaveAttribute('role', 'alert');
      expect(block.querySelector('[role="status"]')).toBeNull();

      for (let press = 1; press <= 2; press += 1) {
        state.holdStudy = deferred();
        await user.click(volumeButton());
        await waitFor(() => expect(block).not.toHaveClass('mpr-view__status--error'));
        expect(block.isConnected).toBe(true);
        expect(block).toHaveAttribute('role', 'alert');
        expect(block.querySelector('[role="status"]')).toBeNull();
        const loading = screen.getByText('Loading CT volume…');
        expect(block).toContainElement(loading);
        expect(loading, `press ${press}: a new node for the loading message`).not.toBe(message);

        state.holdStudy.release();
        await waitFor(() => expect(block).toHaveClass('mpr-view__status--error'));
        await settle();
        expect(block.isConnected).toBe(true);
        expect(block).toHaveAttribute('role', 'alert');
        const again = screen.getByText('Could not load the CT volume');
        expect(again, `press ${press}: a new node for the error`).not.toBe(message);
        expect(again).not.toBe(loading);
        expect(loading.isConnected).toBe(false);
        message = again;
      }
    });

    it('shows the badge and then the error, never both, when the first mask load after the Retry is refused', async () => {
      const { state, user, fake } = await openFailedVolume();
      state.badMask = () => true;
      state.badVolume = () => false;
      const calls = state.predictionCalls;
      const engine = engineOf(fake);
      engine.holdLabelmap = true;
      await user.click(volumeButton());
      await waitFor(() => expect(badge()).toBeInTheDocument());
      expect(maskAlert()).toBeNull();
      act(() => engine.releaseLabelmap());
      await waitFor(() => expect(maskAlert()).not.toBeNull());
      await settle();
      expect(badge()).toBeNull();
      expect(state.predictionCalls, 'no prediction request for the volume Retry').toBe(calls);
      expect(masksOf(engine).length).toBe(1);
    });
  });
});

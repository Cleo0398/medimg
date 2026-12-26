import { useQuery } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { http as mock, HttpResponse } from 'msw';
import { useEffect, useMemo, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { studiesApi } from '@/api/endpoints';
import { queryKeys } from '@/api/queryKeys';
import type { PredictionArtifacts, PredictionDto, StudyDto } from '@/api/types';
import { useAuthStore } from '@/features/auth/authStore';
import { useWorkspaceStore } from '@/features/layout/workspaceStore';
import i18n, { setLanguage } from '@/i18n';
import { createFakeBackends, FAKE_BOUNDS, type FakeMprEngine } from '@/test/fakeVolumeBackends';
import { ctStudy, SEG_JOB_ID, segModel, segPrediction, tokens } from '@/test/fixtures';
import { renderWithProviders } from '@/test/render';
import { API, server } from '@/test/server';
import { useRefreshBudget, type RefreshBudget } from '../lib/useRefreshBudget';
import { VolumeStudyView } from './VolumeStudyView';
import { VolumeBackendsContext, type VolumeBackends } from './backends';
import { shouldRequest } from './mesh/meshLoads';
import type { MeshSceneProps } from './mesh/MeshScene.types';
import { artifactKey } from './structures';

const BASE: PredictionArtifacts = segPrediction.artifacts ?? {
  heatmaps: {},
  segmentation: null,
  meshes: [],
};

/** The series that always loads, and four that never do. */
const GOOD = 'sg';
const BAD = ['s1', 's2', 's3', 's4', 's5'];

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

/** What the mocked API and the fake backends did. */
interface Run {
  /** `GET /studies/{id}` requests so far. */
  studyCalls: number;
  /** Holds the answer of the study request until released. */
  hold: Deferred | null;
  /** Answers the study request with a server error. */
  broken: boolean;
  /** The signature of the links in the n-th study answer. */
  signature: (n: number) => string;
  /** The series, in the order the viewer lists them. */
  order: string[];
  /** The fake engine refuses these volume links. */
  bad: (url: string) => boolean;
  /** The scene refuses these labels (every link). */
  failing: Set<string>;
  /** The meshes the scene was asked for, in order. */
  asked: string[];
  /** The scene reports nothing until released. */
  gate: Deferred;
  /** Reports every mesh as loaded once more, as a duplicate load in flight would. */
  again: () => void;
}

const idOf = (url: string) => /\/series\/([^/]+)\//.exec(url)?.[1] ?? '';

function studyAt(state: Run, n: number): StudyDto {
  const [first] = ctStudy.series;
  if (!first) throw new Error('fixture without a series');
  const sig = state.signature(n);
  return {
    ...ctStudy,
    series: state.order.map((id) => ({
      ...first,
      id,
      volumeUrl: `/medimg/studies/ct/series/${id}/volume.nii.gz?X-Amz-Signature=${sig}`,
    })),
  };
}

function prepare(): Run {
  const state: Run = {
    studyCalls: 0,
    hold: null,
    broken: false,
    signature: (n) => String(n),
    order: [GOOD, ...BAD],
    bad: (url) => BAD.includes(idOf(url)),
    failing: new Set(),
    asked: [],
    gate: deferred(),
    again: () => undefined,
  };
  const run: PredictionDto = {
    ...segPrediction,
    seriesId: BAD[0] as string,
    artifacts: { ...BASE },
  };
  server.use(
    mock.get(`${API}/studies/${ctStudy.id}`, async () => {
      state.studyCalls += 1;
      const n = state.studyCalls;
      if (state.hold) await state.hold.promise;
      if (state.broken) return HttpResponse.json({ status: 500, title: 'Error' }, { status: 500 });
      return HttpResponse.json(studyAt(state, n));
    }),
    mock.get(`${API}/studies/${ctStudy.id}/predictions`, () => HttpResponse.json([run])),
    mock.get(`${API}/models`, () => HttpResponse.json([segModel])),
    mock.get(`${API}/predictions/${SEG_JOB_ID}`, () => HttpResponse.json(run)),
  );
  return state;
}

/** A scene that asks as the real one does, and reports a load or a failure for each mesh. */
function sceneFor(state: Run) {
  return function ReportingScene({
    structures,
    onBoundsChange,
    onLoad,
    onLoadError,
    retrySignal,
  }: MeshSceneProps) {
    const requested = useRef(new Set<string>());
    const failedAt = useRef(new Map<string, { url: string; signal: number }>());
    const latest = useRef({ onBoundsChange, onLoad, onLoadError, retrySignal, structures });
    useEffect(() => {
      latest.current = { onBoundsChange, onLoad, onLoadError, retrySignal, structures };
    });
    useEffect(() => {
      state.again = () => {
        for (const s of latest.current.structures) latest.current.onLoad(s.label);
      };
    }, []);
    useEffect(() => {
      for (const s of structures) {
        const key = artifactKey(s.url);
        if (!shouldRequest(s.url, key, requested.current, failedAt.current, retrySignal)) continue;
        requested.current.add(key);
        state.asked.push(s.url);
        void state.gate.promise.then(() => {
          if (state.failing.has(s.label)) {
            requested.current.delete(key);
            failedAt.current.set(key, { url: s.url, signal: latest.current.retrySignal });
            latest.current.onLoadError(s.label, s.url);
          } else {
            latest.current.onLoad(s.label);
            latest.current.onBoundsChange(FAKE_BOUNDS);
          }
        });
      }
    }, [structures, retrySignal]);
    return (
      <div data-testid="fake-scene">
        {structures.map((s) => (
          <span key={s.label}>{`mesh ${s.label}`}</span>
        ))}
      </div>
    );
  };
}

/** The page's refresh budget, with the refetches it let through. */
const budget: { current: RefreshBudget | null; refetches: number } = {
  current: null,
  refetches: 0,
};

/** The volume view over the real study query, as the viewer page makes it. */
function Host() {
  const real = useRefreshBudget();
  const counting = useMemo<RefreshBudget>(
    () => ({
      ...real,
      spend: <T,>(refetch: () => T) =>
        real.spend(() => {
          budget.refetches += 1;
          return refetch();
        }),
    }),
    [real],
  );
  useEffect(() => {
    budget.current = counting;
  }, [counting]);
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
  budget.refetches = 0;
  const fake = createFakeBackends({ refuses: (url) => state.bad(url) });
  const backends: VolumeBackends = { ...fake.backends, MeshScene: sceneFor(state) };
  renderWithProviders(
    <VolumeBackendsContext.Provider value={backends}>
      <Host />
    </VolumeBackendsContext.Provider>,
    { route: `/studies/${ctStudy.id}`, path: '/studies/:studyId' },
  );
  const user = userEvent.setup();
  await screen.findByRole('tab', { name: '3D' });
  await settle();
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

/** Picks a series in the column, by its place in the listed order. */
async function pick(user: UserEvent, state: Run, id: string) {
  const thumbs = document.querySelectorAll<HTMLElement>('.series-thumb');
  const thumb = thumbs[state.order.indexOf(id)];
  if (!thumb) throw new Error(`no thumbnail for ${id}`);
  await user.click(thumb);
  await settle();
}

const mprError = () => document.querySelector<HTMLElement>('.mpr-view__status--error');
const retryOf = () => within(mprError() ?? document.body).getByRole('button', { name: /Retry/ });
const loadingShown = () => screen.queryByText('Loading CT volume…');

/** The newest engine, the one of the series on show. */
const engineOf = (fake: ReturnType<typeof createFakeBackends>) =>
  fake.engines[fake.engines.length - 1] as FakeMprEngine;

/** Uses the page's refresh budget up, as three failures in a row would. */
function exhaustBudget() {
  const current = budget.current;
  if (!current) throw new Error('the page has no budget');
  for (let n = 0; n < 3; n += 1) current.spend(() => undefined);
}

async function toTab(user: UserEvent, name: 'MPR' | '3D') {
  await user.click(screen.getByRole('tab', { name }));
  if (name === '3D') await screen.findByTestId('fake-scene');
  await settle();
}

describe('the volume view and its fresh links', () => {
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    useWorkspaceStore.getState().resetWorkspace();
  });
  afterEach(async () => {
    cleanup();
    await i18n.changeLanguage('en');
  });

  it('refetches the fourth failure too when a volume loads between the failures', async () => {
    const state = prepare();
    const { user } = await open(state);
    for (let n = 1; n <= 4; n += 1) {
      await pick(user, state, BAD[n - 1] as string);
      await waitFor(() => expect(state.studyCalls).toBe(1 + n));
      await pick(user, state, GOOD);
      expect(mprError()).toBeNull();
    }
    expect(budget.refetches).toBe(4);
  });

  it('gives nothing back for a refetch, a series that fails, a tab change or a failed Retry', async () => {
    const state = prepare();
    state.order = ['s1', GOOD, 's2'];
    state.failing.add('spleen');
    const { user } = await open(state);
    await waitFor(() => expect(mprError()).not.toBeNull());
    exhaustBudget();
    const spent = budget.refetches;
    const calls = state.studyCalls;

    await toTab(user, '3D');
    state.gate.release();
    await settle();
    await toTab(user, 'MPR');
    await user.click(retryOf());
    await waitFor(() => expect(state.studyCalls).toBe(calls + 1));
    await waitFor(() => expect(mprError()).not.toBeNull());
    await pick(user, state, 's2');
    expect(state.studyCalls, 'a later failure asks for nothing').toBe(calls + 1);
    expect(budget.refetches).toBe(spent);
  });

  it('gives the budget back once every mesh has loaded, once per scene, and not before', async () => {
    const state = prepare();
    state.order = ['s1', 's2', 's3', GOOD];
    state.failing.add('spleen');
    const { user } = await open(state);
    await waitFor(() => expect(mprError()).not.toBeNull());
    exhaustBudget();
    const spent = budget.refetches;
    const calls = state.studyCalls;

    await toTab(user, '3D');
    state.gate.release();
    await settle();
    await pick(user, state, 's2');
    expect(state.studyCalls, 'one mesh still fails: nothing was given back').toBe(calls);

    state.failing.clear();
    state.gate = deferred();
    await pick(user, state, 's1');
    expect(state.studyCalls).toBe(calls);
    state.gate.release();
    await settle();
    await pick(user, state, 's2');
    await waitFor(() => expect(state.studyCalls, 'every mesh loaded').toBe(calls + 1));
    expect(budget.refetches).toBe(spent + 1);

    exhaustBudget();
    state.gate = deferred();
    await pick(user, state, 's1');
    state.gate.release();
    await settle();
    exhaustBudget();
    await user.click(screen.getByRole('button', { name: 'Show/hide Liver' }));
    act(() => state.again());
    await toTab(user, 'MPR');
    await toTab(user, '3D');
    await pick(user, state, 's3');
    await settle();
    expect(
      state.studyCalls,
      'a repeated report, a style change and a tab change gave nothing back',
    ).toBe(calls + 1);
  });

  it('asks only three times when nothing loads, and then stops', async () => {
    const state = prepare();
    const { user } = await open(state);
    for (let n = 1; n <= 3; n += 1) {
      await pick(user, state, BAD[n - 1] as string);
      await waitFor(() => expect(state.studyCalls).toBe(1 + n));
    }
    await pick(user, state, 's4');
    await settle();
    expect(state.studyCalls).toBe(4);
    expect(budget.refetches).toBe(3);
  });

  it('asks three times between loads, and a refresh reloads no volume and no loaded mesh', async () => {
    const state = prepare();
    state.order = ['s1', 's2', 's3', 's4', 's5', GOOD];
    const { user, fake } = await open(state);
    await waitFor(() => expect(mprError()).not.toBeNull());
    await toTab(user, '3D');
    state.gate.release();
    await settle();
    await toTab(user, 'MPR');
    const meshes = state.asked.length;
    const loads = fake.engines[0]?.loads.length;
    await user.click(retryOf());
    await settle();
    expect(state.asked.length, 'the refetch of the Retry reloaded no mesh').toBe(meshes);
    expect(fake.engines[0]?.loads.length, 'one load for the press').toBe((loads ?? 0) + 1);

    const before = state.studyCalls;
    for (const id of ['s2', 's3', GOOD, 's2', 's3', 's4', 's5']) await pick(user, state, id);
    await settle();
    expect(state.studyCalls - before, 'two, then three refreshes between loads').toBe(2 + 3);
    expect(
      fake.engines.slice(1).map((engine) => engine.loads.length),
      'each volume loaded once, whatever was refetched',
    ).toEqual(Array.from({ length: fake.engines.length - 1 }, () => 1));
  });

  describe('Retry on the MPR error', () => {
    /** Opens on a series that fails, with the budget used up and the next study answer fresh. */
    async function usedUp() {
      const state = prepare();
      state.order = ['s1', GOOD, 's2'];
      const view = await open(state);
      await waitFor(() => expect(mprError()).not.toBeNull());
      exhaustBudget();
      const spent = budget.refetches;
      const calls = state.studyCalls;
      return { state, ...view, spent, calls };
    }

    it('loads the fresh link, spends nothing, and gives the budget back on the load', async () => {
      const { state, user, fake, spent, calls } = await usedUp();
      state.bad = (url) => idOf(url) === 's2' || !url.endsWith(`Signature=${calls + 1}`);
      await user.click(retryOf());
      await waitFor(() => expect(mprError()).toBeNull());
      await settle();
      expect(state.studyCalls).toBe(calls + 1);
      const loads = engineOf(fake).loads;
      expect(loads[loads.length - 1]).toBe(
        `/medimg/studies/ct/series/s1/volume.nii.gz?X-Amz-Signature=${calls + 1}`,
      );
      expect(loadingShown()).toBeNull();
      expect(budget.refetches).toBe(spent);

      await pick(user, state, 's2');
      await waitFor(() => expect(state.studyCalls).toBe(calls + 2));
    });

    it('shows the loading state while the study is fetched, and sends one request for two presses', async () => {
      const { state, calls } = await usedUp();
      state.bad = (url) => !url.endsWith(`Signature=${calls + 1}`);
      state.hold = deferred();
      const button = retryOf();
      act(() => {
        button.click();
        button.click();
      });
      await waitFor(() => expect(state.studyCalls).toBe(calls + 1));
      await settle();
      expect(state.studyCalls, 'two presses before a render send one request').toBe(calls + 1);
      expect(loadingShown()).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Retry/ })).toHaveClass('ant-btn-loading');
      expect(mprError()).toBeNull();

      state.hold.release();
      await waitFor(() => expect(loadingShown()).toBeNull());
      expect(mprError()).toBeNull();
      expect(state.studyCalls).toBe(calls + 1);
    });

    it('comes back with the error and Retry when the study request fails', async () => {
      const { state, user, spent, calls } = await usedUp();
      state.broken = true;
      await user.click(retryOf());
      await waitFor(() => expect(state.studyCalls).toBe(calls + 1));
      await waitFor(() => expect(mprError()).not.toBeNull());
      expect(retryOf()).toBeEnabled();
      await settle();
      expect(state.studyCalls, 'no automatic request follows').toBe(calls + 1);
      expect(budget.refetches).toBe(spent);
    });

    it('starts no automatic refresh when the fresh link fails and the budget is not used up', async () => {
      const state = prepare();
      state.order = ['s1', GOOD];
      const { user } = await open(state);
      await waitFor(() => expect(mprError()).not.toBeNull());
      const spent = budget.refetches;
      const calls = state.studyCalls;
      await user.click(retryOf());
      await waitFor(() => expect(state.studyCalls).toBe(calls + 1));
      await waitFor(() => expect(mprError()).not.toBeNull());
      await settle();
      expect(state.studyCalls, 'one request for the press and none after it').toBe(calls + 1);
      expect(budget.refetches).toBe(spent);
    });

    it('comes back with the error and Retry when the fresh link fails too, on every press', async () => {
      const { state, user, fake, spent, calls } = await usedUp();
      const before = engineOf(fake).loads.length;
      for (let press = 1; press <= 2; press += 1) {
        await user.click(retryOf());
        await waitFor(() => expect(state.studyCalls).toBe(calls + press));
        await waitFor(() => expect(mprError()).not.toBeNull());
        await settle();
        expect(engineOf(fake).loads.length, 'one load for the press').toBe(before + press);
        expect(retryOf()).toBeEnabled();
        expect(budget.refetches).toBe(spent);
      }
      expect(state.studyCalls, 'one request for each press, none of their own').toBe(calls + 2);
    });
  });
});

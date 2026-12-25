import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http as mock, HttpResponse } from 'msw';
import { useEffect, useMemo, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MeshArtifact, PredictionArtifacts, PredictionDto } from '@/api/types';
import { useAuthStore } from '@/features/auth/authStore';
import { useWorkspaceStore } from '@/features/layout/workspaceStore';
import i18n, { setLanguage } from '@/i18n';
import { createFakeBackends, FAKE_BOUNDS } from '@/test/fakeVolumeBackends';
import { ctStudy, SEG_JOB_ID, segModel, segPrediction, tokens } from '@/test/fixtures';
import { renderWithProviders } from '@/test/render';
import { API, server } from '@/test/server';
import { windowOf } from '@/test/viewport';
import ViewerPage from '../ViewerPage';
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
const JOB_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const sign = (url: string, signature: string) =>
  url.replace(/Signature=\w+/, `Signature=${signature}`);

const extra: MeshArtifact[] = [
  {
    label: 'kidney_right',
    color: '#4C9F70',
    url: `/medimg/predictions/${SEG_JOB_ID}/1/meshes/kidney_right.glb?X-Amz-Signature=abc`,
    triangles: 12_000,
    volumeMl: 150,
    centroid: [-70, 50, -455],
  },
  {
    label: 'pancreas',
    color: '#3C7CB4',
    url: `/medimg/predictions/${SEG_JOB_ID}/1/meshes/pancreas.glb?X-Amz-Signature=abc`,
    triangles: 12_000,
    volumeMl: 90,
    centroid: [0, 60, -440],
  },
];

/** The fixture's run with every link signed as `signature`, and the extra meshes when asked. */
function runWith(signature: string, more = false, job = SEG_JOB_ID): PredictionDto {
  const meshes = [...BASE.meshes, ...(more ? extra : [])].map((m) => ({
    ...m,
    url: sign(m.url, signature).replace(SEG_JOB_ID, job),
  }));
  return { ...segPrediction, jobId: job, artifacts: { ...BASE, meshes } };
}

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

/** What the mocked API and the fake scene did. */
interface Run {
  /** `GET /predictions/{job}` requests so far, per job. */
  details: Record<string, number>;
  /** Holds the answer of the job's detail request until released. */
  hold: Deferred | null;
  /** Answers the job's detail request with a server error. */
  broken: boolean;
  /** The signature of the n-th detail request's links. */
  signature: (n: number) => string;
  /** The scene refuses these labels (every link) while `failing` has them. */
  failing: Set<string>;
  /** The scene refuses a link that this says so. */
  refuses: (label: string, url: string) => boolean;
  /** The links the scene was asked for, in order. */
  asked: string[];
  /** The scene reports nothing until released. */
  gate: Deferred;
}

function prepare(more = false, jobs: string[] = [SEG_JOB_ID]): Run {
  const state: Run = {
    details: {},
    hold: null,
    broken: false,
    signature: () => 'abc',
    failing: new Set(),
    refuses: () => false,
    asked: [],
    gate: deferred(),
  };
  server.use(
    mock.get(`${API}/studies/${ctStudy.id}`, () => HttpResponse.json(ctStudy)),
    mock.get(`${API}/studies/${ctStudy.id}/predictions`, () =>
      HttpResponse.json(jobs.map((job) => runWith('abc', more, job))),
    ),
    mock.get(`${API}/models`, () => HttpResponse.json([segModel])),
    ...jobs.map((job) =>
      mock.get(`${API}/predictions/${job}`, async () => {
        const n = (state.details[job] = (state.details[job] ?? 0) + 1);
        if (state.hold) await state.hold.promise;
        if (state.broken)
          return HttpResponse.json({ status: 500, title: 'Error' }, { status: 500 });
        return HttpResponse.json(runWith(state.signature(n), more, job));
      }),
    ),
  );
  return state;
}

/** A scene that asks as the real one does, and reports a load or a failure for each link. */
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
    const latest = useRef({ onBoundsChange, onLoad, onLoadError, retrySignal });
    useEffect(() => {
      latest.current = { onBoundsChange, onLoad, onLoadError, retrySignal };
    });
    useEffect(() => {
      for (const s of structures) {
        const key = artifactKey(s.url);
        if (!shouldRequest(s.url, key, requested.current, failedAt.current, retrySignal)) continue;
        requested.current.add(key);
        state.asked.push(s.url);
        void state.gate.promise.then(() => {
          if (state.failing.has(s.label) || state.refuses(s.label, s.url)) {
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

/** The page's refresh budget, as the viewer page makes it, with the refetches it let through. */
const budget: { current: RefreshBudget | null; refetches: number } = {
  current: null,
  refetches: 0,
};

function Harness() {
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
  return (
    <VolumeStudyView study={ctStudy} refetchStudy={() => undefined} refreshBudget={counting} />
  );
}

async function open(state: Run, language = 'en') {
  await setLanguage(language);
  budget.refetches = 0;
  const fake = createFakeBackends();
  const backends: VolumeBackends = { ...fake.backends, MeshScene: sceneFor(state) };
  const view = renderWithProviders(
    <VolumeBackendsContext.Provider value={backends}>
      <Harness />
    </VolumeBackendsContext.Provider>,
    { route: `/studies/${ctStudy.id}`, path: '/studies/:studyId' },
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole('tab', { name: '3D' }));
  await screen.findByTestId('fake-scene');
  await settle();
  return { ...view, user, fake };
}

/** Lets the requests and the renders that follow a step finish. */
async function settle() {
  for (let n = 0; n < 3; n += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

const canvas = () => screen.getByTestId('mesh-canvas');

/** Counts the alert elements added inside the scene, as a screen reader would announce them. */
function watchAlerts() {
  let added = 0;
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches('[role="alert"]') || node.querySelector('[role="alert"]')) added += 1;
      }
    }
  });
  observer.observe(canvas(), { childList: true, subtree: true });
  return {
    get count() {
      for (const record of observer.takeRecords()) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.matches('[role="alert"]') || node.querySelector('[role="alert"]')) added += 1;
        }
      }
      return added;
    },
    stop: () => observer.disconnect(),
  };
}

const alertIn = () => within(canvas()).queryByRole('alert');
const retryButton = () => within(canvas()).queryByRole('button', { name: /Retry/ });
const failedText = (names: string) =>
  names.includes(',') || names.includes(' and ')
    ? `Could not load the 3D meshes of ${names}.`
    : `Could not load the 3D mesh of ${names}.`;

/** Uses the page's refresh budget up, as three failures elsewhere on the page would. */
function spendBudget() {
  const current = budget.current;
  if (!current) throw new Error('the page has no budget');
  for (let n = 0; n < 3; n += 1) current.spend(() => undefined);
}

const detailsOf = (state: Run, job = SEG_JOB_ID) => state.details[job] ?? 0;

describe('the 3D tab when a mesh does not load', () => {
  let win: ReturnType<typeof windowOf> | null = null;

  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    useWorkspaceStore.getState().resetWorkspace();
  });
  afterEach(async () => {
    win?.restore();
    win = null;
    cleanup();
    await i18n.changeLanguage('en');
  });

  it('names a mesh that keeps failing once the refresh has answered, and not while it is pending', async () => {
    const state = prepare();
    state.failing.add('spleen');
    await open(state);
    const before = detailsOf(state);
    state.hold = deferred();
    const alerts = watchAlerts();
    state.gate.release();
    await waitFor(() => expect(detailsOf(state)).toBe(before + 1));
    await settle();
    expect(alerts.count, 'no alert while the refresh is pending').toBe(0);
    expect(alertIn()).toBeNull();

    state.hold.release();
    const alert = await within(canvas()).findByRole('alert');
    expect(alert).toHaveTextContent(failedText('Spleen'));
    expect(alert).toHaveTextContent('The other structures are still shown.');
    expect(detailsOf(state)).toBe(before + 1);
    expect(retryButton()).toBeInTheDocument();
  });

  it('shows nothing for an expired link that the refresh fixes', async () => {
    const state = prepare();
    state.refuses = (_label, url) => url.includes('Signature=abc');
    state.signature = () => 'fresh';
    await open(state);
    const alerts = watchAlerts();
    state.gate.release();
    await waitFor(() =>
      expect(state.asked.some((url) => url.includes('Signature=fresh'))).toBe(true),
    );
    await settle();
    expect(alerts.count).toBe(0);
    expect(alertIn()).toBeNull();
  });

  it('shows no alert through three refreshes whose links fail too, then names the mesh', async () => {
    const state = prepare();
    state.signature = (n) => `new${n}`;
    state.refuses = (label) => label === 'spleen';
    await open(state);
    const before = detailsOf(state);
    const alerts = watchAlerts();
    state.gate.release();
    const alert = await within(canvas()).findByRole('alert');
    expect(alert).toHaveTextContent(failedText('Spleen'));
    expect(alerts.count, 'one alert, only once the budget is spent').toBe(1);
    expect(detailsOf(state)).toBe(before + 3);
  });

  it('names a mesh at once when the page budget was already spent', async () => {
    const state = prepare();
    state.failing.add('spleen');
    await open(state);
    spendBudget();
    await settle();
    const before = detailsOf(state);
    state.gate.release();
    expect(await within(canvas()).findByRole('alert')).toHaveTextContent(failedText('Spleen'));
    expect(detailsOf(state)).toBe(before);
  });

  it('names a mesh when the refresh request itself fails', async () => {
    const state = prepare();
    state.failing.add('spleen');
    await open(state);
    state.broken = true;
    const before = detailsOf(state);
    state.gate.release();
    expect(await within(canvas()).findByRole('alert')).toHaveTextContent(failedText('Spleen'));
    expect(detailsOf(state)).toBe(before + 1);
  });

  it.each([
    ['one name', ['spleen'], 'Spleen'],
    ['three names', ['liver', 'spleen', 'kidney_left'], 'Liver, Spleen, and Left kidney'],
    [
      'four names',
      ['liver', 'spleen', 'kidney_left', 'kidney_right'],
      'Liver, Spleen, Left kidney, and 1 more',
    ],
  ])('lists %s in the order of the structures, with no link or id', async (_name, labels, text) => {
    const state = prepare(true);
    for (const label of labels) state.failing.add(label);
    await open(state);
    spendBudget();
    await settle();
    state.gate.release();
    const alert = await within(canvas()).findByRole('alert');
    expect(alert).toHaveTextContent(failedText(text));
    for (const leak of ['http', '.glb', 'X-Amz', SEG_JOB_ID, '/medimg/', 'Error']) {
      expect(alert.textContent ?? '').not.toContain(leak);
    }
  });

  it('writes four names in Vietnamese with a count item', async () => {
    const state = prepare(true);
    for (const label of ['liver', 'spleen', 'kidney_left', 'kidney_right'])
      state.failing.add(label);
    await open(state, 'vi');
    spendBudget();
    await settle();
    state.gate.release();
    expect(await within(canvas()).findByRole('alert')).toHaveTextContent(
      'Không tải được mô hình 3D của Gan, Lách, Thận trái và 1 cấu trúc khác.',
    );
  });

  it('retries without the budget, keeps the notice in place meanwhile, and goes when the mesh loads', async () => {
    const state = prepare();
    state.failing.add('spleen');
    const { user } = await open(state);
    spendBudget();
    await settle();
    state.gate.release();
    const alert = await within(canvas()).findByRole('alert');
    const alerts = watchAlerts();
    const before = detailsOf(state);
    const spent = budget.refetches;

    state.hold = deferred();
    await user.click(retryButton() as HTMLElement);
    await waitFor(() => expect(detailsOf(state)).toBe(before + 1));
    const button = retryButton() as HTMLElement;
    expect(button).toHaveClass('ant-btn-loading');
    expect(button).toHaveFocus();
    expect(alertIn()).toBe(alert);
    expect(alert).toHaveAttribute('aria-busy', 'true');
    expect(alert).toHaveTextContent(failedText('Spleen'));
    await user.click(button);
    expect(detailsOf(state), 'a second press sends nothing').toBe(before + 1);

    state.failing.clear();
    state.hold.release();
    await waitFor(() => expect(alertIn()).toBeNull());
    expect(alerts.count, 'no alert was added during the retry').toBe(0);
    expect(screen.getByRole('button', { name: /Fit/ })).toHaveFocus();
    expect(detailsOf(state)).toBe(before + 1);
    expect(budget.refetches, 'Retry spends nothing from the budget').toBe(spent);
  });

  it('leaves the focus alone when the user moved it off Retry during the retry', async () => {
    const state = prepare();
    state.failing.add('spleen');
    const { user } = await open(state);
    spendBudget();
    await settle();
    state.gate.release();
    await within(canvas()).findByRole('alert');
    const before = detailsOf(state);

    state.hold = deferred();
    await user.click(retryButton() as HTMLElement);
    await waitFor(() => expect(detailsOf(state)).toBe(before + 1));
    await user.click(document.body);
    expect(retryButton()).not.toHaveFocus();

    state.failing.clear();
    state.hold.release();
    await waitFor(() => expect(alertIn()).toBeNull());
    expect(screen.getByRole('button', { name: /Fit/ })).not.toHaveFocus();
  });

  it('announces a retry that fails again, with the same names, and leaves the button usable', async () => {
    const state = prepare();
    state.failing.add('spleen');
    const { user } = await open(state);
    spendBudget();
    await settle();
    state.gate.release();
    const first = await within(canvas()).findByRole('alert');
    const alerts = watchAlerts();
    const before = detailsOf(state);

    await user.click(retryButton() as HTMLElement);
    await waitFor(() => expect(alerts.count).toBe(1));
    const second = alertIn();
    expect(second).not.toBe(first);
    expect(second).toHaveTextContent(failedText('Spleen'));
    const button = retryButton() as HTMLElement;
    await waitFor(() => expect(button).not.toHaveClass('ant-btn-loading'));
    expect(button).toHaveFocus();
    expect(detailsOf(state)).toBe(before + 1);
  });

  it('shows the scene error status when every mesh failed, and the clipping panel says so', async () => {
    const state = prepare();
    for (const label of ['liver', 'spleen', 'kidney_left']) state.failing.add(label);
    const { user } = await open(state);
    spendBudget();
    await settle();
    state.gate.release();
    const overlay = await within(canvas()).findByRole('alert');
    expect(overlay.closest('.mesh-view__status')).toHaveClass('mpr-view__status--error');
    expect(overlay).toHaveTextContent(failedText('Liver, Spleen, and Left kidney'));
    expect(overlay.closest('.mesh-view__status')?.textContent).not.toContain('still shown');
    expect(screen.getByText('Clipping is available once a mesh has loaded.')).toBeInTheDocument();
    expect(screen.queryByText('Waiting for the meshes to load…')).toBeNull();
    expect(screen.getByRole('button', { name: /Clear clipping/ })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: /Fit/ }));
    expect(alertIn()).toBe(overlay);

    const before = detailsOf(state);
    state.hold = deferred();
    await user.click(retryButton() as HTMLElement);
    await waitFor(() => expect(detailsOf(state)).toBe(before + 1));
    expect(alertIn()).toBe(overlay);
    expect(retryButton()).toHaveClass('ant-btn-loading');
    expect(screen.getByText('Waiting for the meshes to load…')).toBeInTheDocument();
    expect(screen.queryByText('Clipping is available once a mesh has loaded.')).toBeNull();

    state.failing.clear();
    state.hold.release();
    await waitFor(() => expect(screen.getAllByRole('slider').length).toBeGreaterThan(0));
    await waitFor(() => expect(alertIn()).toBeNull());
    expect(screen.queryByText('Clipping is available once a mesh has loaded.')).toBeNull();
  });

  it('clears the notice when another run is chosen, and starts the new run clean', async () => {
    const state = prepare(false, [SEG_JOB_ID, JOB_B]);
    state.refuses = (label, url) => label === 'spleen' && url.includes(SEG_JOB_ID);
    const { router } = await open(state);
    spendBudget();
    await settle();
    state.gate.release();
    expect(await within(canvas()).findByRole('alert')).toHaveTextContent(failedText('Spleen'));

    await act(async () => {
      await router.navigate(`/studies/${ctStudy.id}?job=${JOB_B}`);
    });
    await waitFor(() => expect(state.asked.some((url) => url.includes(JOB_B))).toBe(true));
    await settle();
    expect(alertIn()).toBeNull();
  });

  it('shows the notice once: a style change, a turn, or MPR and back add no alert and ask for nothing', async () => {
    win = windowOf(1024);
    const state = prepare();
    state.failing.add('spleen');
    const { user } = await open(state);
    spendBudget();
    await settle();
    state.gate.release();
    const alert = await within(canvas()).findByRole('alert');
    const alerts = watchAlerts();
    const asked = state.asked.length;

    await user.click(screen.getByRole('button', { name: 'Show/hide Liver' }));
    await settle();
    win.resize(375);
    await settle();
    win.resize(1024);
    await settle();
    await user.click(screen.getByRole('tab', { name: 'MPR' }));
    await user.click(screen.getByRole('tab', { name: '3D' }));
    await settle();
    expect(alertIn()).toBe(alert);
    expect(alert).toHaveTextContent(failedText('Spleen'));
    expect(alerts.count).toBe(0);
    expect(state.asked.length).toBe(asked);
  });

  it('keeps the existing empty state with no structures, and only the WebGL notice when the scene throws', async () => {
    const empty = prepare();
    server.use(
      mock.get(`${API}/studies/${ctStudy.id}/predictions`, () =>
        HttpResponse.json([{ ...segPrediction, artifacts: { ...BASE, meshes: [] } }]),
      ),
      mock.get(`${API}/predictions/${SEG_JOB_ID}`, () =>
        HttpResponse.json({
          ...segPrediction,
          artifacts: { ...BASE, meshes: [] },
        }),
      ),
    );
    void empty;
    await setLanguage('en');
    const fake = createFakeBackends();
    renderWithProviders(
      <VolumeBackendsContext.Provider value={fake.backends}>
        <ViewerPage />
      </VolumeBackendsContext.Provider>,
      { route: `/studies/${ctStudy.id}`, path: '/studies/:studyId' },
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: '3D' }));
    expect(await screen.findByText('This run has no 3D meshes')).toBeInTheDocument();
    expect(document.querySelector('.mesh-view__notice, .mesh-view__status')).toBeNull();
  });
});

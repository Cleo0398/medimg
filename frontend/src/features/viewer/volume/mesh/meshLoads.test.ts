import { describe, expect, it } from 'vitest';
import {
  emptyLoads,
  failureMode,
  meshLinks,
  nameList,
  reduceLoads,
  shouldRequest,
  shownLabels,
  type LoadEvent,
  type LoadState,
} from './meshLoads';

const run = (events: LoadEvent[], from: LoadState = emptyLoads): LoadState =>
  events.reduce(reduceLoads, from);

const statusOf = (state: LoadState, label: string) => state.loads.get(label);

const structures = [
  { label: 'liver', meshUrl: '/liver.glb?sig=1' },
  { label: 'spleen', meshUrl: '/spleen.glb?sig=1' },
];

describe('shouldRequest', () => {
  const key = '/liver.glb';

  it('asks for a new path', () => {
    expect(shouldRequest('/liver.glb?sig=1', key, new Set(), new Map(), 0)).toBe(true);
  });

  it('does not ask while the path is in flight or loaded', () => {
    expect(shouldRequest('/liver.glb?sig=1', key, new Set([key]), new Map(), 0)).toBe(false);
  });

  it('does not ask again for a failure at the same link and signal', () => {
    const failedAt = new Map([[key, { url: '/liver.glb?sig=1', signal: 0 }]]);
    expect(shouldRequest('/liver.glb?sig=1', key, new Set(), failedAt, 0)).toBe(false);
  });

  it('asks again when the link changes', () => {
    const failedAt = new Map([[key, { url: '/liver.glb?sig=1', signal: 0 }]]);
    expect(shouldRequest('/liver.glb?sig=2', key, new Set(), failedAt, 0)).toBe(true);
  });

  it('asks again when the retry signal goes up, with the same link', () => {
    const failedAt = new Map([[key, { url: '/liver.glb?sig=1', signal: 0 }]]);
    expect(shouldRequest('/liver.glb?sig=1', key, new Set(), failedAt, 1)).toBe(true);
  });
});

describe('meshLinks', () => {
  it('maps each label to its link, and an absent list to an empty map', () => {
    expect(
      meshLinks([
        { label: 'liver', url: '/a' },
        { label: 'spleen', url: '/b' },
      ]),
    ).toEqual(
      new Map([
        ['liver', '/a'],
        ['spleen', '/b'],
      ]),
    );
    expect(meshLinks(undefined).size).toBe(0);
  });
});

describe('the load state', () => {
  it('removes the record of a mesh that loads', () => {
    const state = run([
      { type: 'failed', label: 'liver', url: '/liver.glb?sig=1', how: 'spent' },
      { type: 'loaded', label: 'liver' },
    ]);
    expect(state.loads.size).toBe(0);
  });

  it('keeps a mesh that failed with no refresh to ask for as failed, at its link', () => {
    const state = run([{ type: 'failed', label: 'liver', url: '/liver.glb?sig=1', how: 'spent' }]);
    expect(statusOf(state, 'liver')).toEqual({
      status: 'failed',
      url: '/liver.glb?sig=1',
      byUser: false,
    });
    expect(state.refreshing).toBe(false);
  });

  it('starts one refresh for a failure with nothing in flight, and every failed record joins it', () => {
    const state = run([
      { type: 'failed', label: 'liver', url: '/liver.glb?sig=1', how: 'spent' },
      { type: 'failed', label: 'spleen', url: '/spleen.glb?sig=1', how: 'started' },
    ]);
    expect(state.refreshing).toBe(true);
    expect(statusOf(state, 'liver')?.status).toBe('retrying');
    expect(statusOf(state, 'spleen')?.status).toBe('retrying');
  });

  it('lets a failure during a refresh join it, and spends nothing more', () => {
    const joined = run([
      { type: 'failed', label: 'liver', url: '/liver.glb?sig=1', how: 'started' },
      { type: 'failed', label: 'spleen', url: '/spleen.glb?sig=1', how: 'joined' },
    ]);
    expect(statusOf(joined, 'spleen')?.status).toBe('retrying');
    expect(failureMode(joined, 'spleen', '/spleen.glb?sig=1')).toBe('joined');
  });

  it('decides what a failure is: ask, join, user, or ignore', () => {
    expect(failureMode(emptyLoads, 'liver', '/l?1')).toBe('ask');
    const refreshing = run([{ type: 'failed', label: 'liver', url: '/l?1', how: 'started' }]);
    expect(failureMode(refreshing, 'spleen', '/s?1')).toBe('joined');
    const user = run([
      { type: 'failed', label: 'liver', url: '/l?1', how: 'spent' },
      { type: 'userRetry' },
      { type: 'settled', links: new Map([['liver', '/l?1']]) },
    ]);
    expect(failureMode(user, 'liver', '/l?1')).toBe('user');
    const during = run([
      { type: 'failed', label: 'liver', url: '/l?1', how: 'spent' },
      { type: 'userRetry' },
    ]);
    expect(failureMode(during, 'liver', '/l?1')).toBe('joined');
  });

  it('settles a refresh whose links did not change into failed, at the same link', () => {
    const state = run([
      { type: 'failed', label: 'liver', url: '/liver.glb?sig=1', how: 'started' },
      { type: 'settled', links: new Map([['liver', '/liver.glb?sig=1']]) },
    ]);
    expect(statusOf(state, 'liver')).toEqual({
      status: 'failed',
      url: '/liver.glb?sig=1',
      byUser: false,
    });
    expect(state.refreshing).toBe(false);
    expect(state.signal).toBe(0);
  });

  it('settles a failed refresh request into failed', () => {
    const state = run([
      { type: 'failed', label: 'liver', url: '/liver.glb?sig=1', how: 'started' },
      { type: 'settled', links: null },
    ]);
    expect(statusOf(state, 'liver')?.status).toBe('failed');
  });

  it('keeps a record retrying, at the new link, when the refresh changed it', () => {
    const state = run([
      { type: 'failed', label: 'liver', url: '/liver.glb?sig=1', how: 'started' },
      { type: 'settled', links: new Map([['liver', '/liver.glb?sig=2']]) },
    ]);
    expect(statusOf(state, 'liver')).toEqual({
      status: 'retrying',
      url: '/liver.glb?sig=2',
      byUser: false,
    });
  });

  it('ignores a failure of an old link once a newer one is pending', () => {
    const state = run([
      { type: 'failed', label: 'liver', url: '/liver.glb?sig=1', how: 'started' },
      { type: 'settled', links: new Map([['liver', '/liver.glb?sig=2']]) },
    ]);
    expect(failureMode(state, 'liver', '/liver.glb?sig=1')).toBe('ignore');
  });

  it('turns every failed record into a user retry, and raises the signal when the links did not change', () => {
    const started = run([
      { type: 'failed', label: 'liver', url: '/liver.glb?sig=1', how: 'spent' },
      { type: 'userRetry' },
    ]);
    expect(statusOf(started, 'liver')).toEqual({
      status: 'retrying',
      url: '/liver.glb?sig=1',
      byUser: true,
    });
    expect(started.refreshing).toBe(true);
    const settled = reduceLoads(started, {
      type: 'settled',
      links: new Map([['liver', '/liver.glb?sig=1']]),
    });
    expect(statusOf(settled, 'liver')?.status).toBe('retrying');
    expect(settled.signal).toBe(1);
    expect(settled.refreshing).toBe(false);
  });

  it('does not raise the signal when a user retry gets a new link', () => {
    const settled = run([
      { type: 'failed', label: 'liver', url: '/liver.glb?sig=1', how: 'spent' },
      { type: 'userRetry' },
      { type: 'settled', links: new Map([['liver', '/liver.glb?sig=2']]) },
    ]);
    expect(settled.signal).toBe(0);
    expect(statusOf(settled, 'liver')?.url).toBe('/liver.glb?sig=2');
  });

  it('shows the failure of a user retry, announces it once, and spends nothing', () => {
    const state = run([
      { type: 'failed', label: 'liver', url: '/liver.glb?sig=1', how: 'spent' },
      { type: 'userRetry' },
      { type: 'settled', links: new Map([['liver', '/liver.glb?sig=1']]) },
      { type: 'failed', label: 'liver', url: '/liver.glb?sig=1', how: 'user' },
    ]);
    expect(statusOf(state, 'liver')?.status).toBe('failed');
    expect(state.announce).toBe(1);
  });

  it('does not name a user retry that fails while an automatic refresh is in flight', () => {
    const during = run([
      { type: 'failed', label: 'liver', url: '/liver.glb?sig=1', how: 'spent' },
      { type: 'userRetry' },
      { type: 'settled', links: new Map([['liver', '/liver.glb?sig=1']]) },
      { type: 'failed', label: 'spleen', url: '/spleen.glb?sig=1', how: 'started' },
    ]);
    expect(during.refreshing).toBe(true);
    expect(failureMode(during, 'liver', '/liver.glb?sig=1')).toBe('joined');
    const failed = reduceLoads(during, {
      type: 'failed',
      label: 'liver',
      url: '/liver.glb?sig=1',
      how: 'joined',
    });
    expect(statusOf(failed, 'liver')).toEqual({
      status: 'retrying',
      url: '/liver.glb?sig=1',
      byUser: true,
    });
    expect(shownLabels(failed.loads, structures)).toEqual(['liver']);
  });

  it('keeps the state when a mesh with no record loads', () => {
    const state = run([{ type: 'failed', label: 'liver', url: '/l?1', how: 'spent' }]);
    expect(reduceLoads(state, { type: 'loaded', label: 'spleen' })).toBe(state);
  });

  it('does not announce a user retry that loads everything', () => {
    const state = run([
      { type: 'failed', label: 'liver', url: '/liver.glb?sig=1', how: 'spent' },
      { type: 'userRetry' },
      { type: 'settled', links: null },
      { type: 'loaded', label: 'liver' },
    ]);
    expect(state.loads.size).toBe(0);
    expect(state.announce).toBe(0);
  });
});

describe('the structures the notice names', () => {
  it('names a failed record at the structure current link', () => {
    const state = run([
      { type: 'failed', label: 'spleen', url: '/spleen.glb?sig=1', how: 'spent' },
    ]);
    expect(shownLabels(state.loads, structures)).toEqual(['spleen']);
  });

  it('does not name a failed record at an old link', () => {
    const state = run([
      { type: 'failed', label: 'spleen', url: '/spleen.glb?sig=0', how: 'spent' },
    ]);
    expect(shownLabels(state.loads, structures)).toEqual([]);
  });

  it('does not name an automatic retry', () => {
    const state = run([
      { type: 'failed', label: 'spleen', url: '/spleen.glb?sig=1', how: 'started' },
    ]);
    expect(shownLabels(state.loads, structures)).toEqual([]);
  });

  it('names a user retry, even at a link the view has not rendered yet', () => {
    const state = run([
      { type: 'failed', label: 'spleen', url: '/spleen.glb?sig=1', how: 'spent' },
      { type: 'userRetry' },
      { type: 'settled', links: new Map([['spleen', '/spleen.glb?sig=2']]) },
    ]);
    expect(shownLabels(state.loads, structures)).toEqual(['spleen']);
  });

  it('keeps the order of the structures list', () => {
    const state = run([
      { type: 'failed', label: 'spleen', url: '/spleen.glb?sig=1', how: 'spent' },
      { type: 'failed', label: 'liver', url: '/liver.glb?sig=1', how: 'spent' },
    ]);
    expect(shownLabels(state.loads, structures)).toEqual(['liver', 'spleen']);
  });
});

describe('nameList', () => {
  const more: Record<string, (count: number) => string> = {
    vi: (n) => `${n} cấu trúc khác`,
    en: (n) => `${n} more`,
    ja: (n) => `ほか${n}件`,
    ko: (n) => `그 외 ${n}개`,
  };
  const names = {
    vi: ['Gan', 'Lách', 'Thận trái', 'Thận phải'],
    en: ['Liver', 'Spleen', 'Left kidney', 'Right kidney'],
    ja: ['肝臓', '脾臓', '左腎', '右腎'],
    ko: ['간', '비장', '좌측 신장', '우측 신장'],
  };
  /** Node's `Intl.ListFormat` (conjunction, long): one, three and four names. */
  const expected = {
    vi: ['Gan', 'Gan, Lách và Thận trái', 'Gan, Lách, Thận trái và 1 cấu trúc khác'],
    en: ['Liver', 'Liver, Spleen, and Left kidney', 'Liver, Spleen, Left kidney, and 1 more'],
    ja: ['肝臓', '肝臓、脾臓、左腎', '肝臓、脾臓、左腎、ほか1件'],
    ko: ['간', '간, 비장 및 좌측 신장', '간, 비장, 좌측 신장 및 그 외 1개'],
  };

  for (const lang of ['vi', 'en', 'ja', 'ko'] as const) {
    it(`writes one, three and four names in ${lang}`, () => {
      const all = names[lang];
      const write = (list: string[]) => nameList(list, lang, more[lang] as (n: number) => string);
      expect(write(all.slice(0, 1))).toBe(expected[lang][0]);
      expect(write(all.slice(0, 3))).toBe(expected[lang][1]);
      expect(write(all)).toBe(expected[lang][2]);
    });
  }

  it('counts the names past three in the last item', () => {
    const five = ['A', 'B', 'C', 'D', 'E'];
    expect(nameList(five, 'en', (n) => `${n} more`)).toBe('A, B, C, and 2 more');
  });
});

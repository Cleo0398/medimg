import { useCallback, useEffect, useRef, useState } from 'react';

/** The fresh link of each structure's mesh, by label. */
export type MeshLinks = ReadonlyMap<string, string>;

export function meshLinks(
  meshes: readonly { label: string; url: string }[] | undefined,
): MeshLinks {
  return new Map((meshes ?? []).map((m) => [m.label, m.url]));
}

/**
 * Whether the scene should ask for a mesh now: not while its path is in flight or loaded, and
 * not again after a failure unless its link changed or the retry signal went up. So a change of
 * colour or visibility never asks again for a mesh that failed.
 */
export function shouldRequest(
  url: string,
  key: string,
  requested: ReadonlySet<string>,
  failedAt: ReadonlyMap<string, { url: string; signal: number }>,
  signal: number,
): boolean {
  if (requested.has(key)) return false;
  const failed = failedAt.get(key);
  return !failed || failed.url !== url || failed.signal !== signal;
}

/** One record for each mesh that failed or is being asked for again. */
export interface MeshLoad {
  status: 'retrying' | 'failed';
  /** The link the mesh failed with, or the fresh link it is being asked for with. */
  url: string;
  /** The user pressed Retry: its failure is shown, and nothing is spent on it. */
  byUser: boolean;
}

export interface LoadState {
  loads: ReadonlyMap<string, MeshLoad>;
  /** A link refresh started by this view is in flight. */
  refreshing: boolean;
  /** Goes up when a user retry ends with names still failing. */
  announce: number;
  /** Goes up when a user retry should ask again with the same links. */
  signal: number;
}

export const emptyLoads: LoadState = {
  loads: new Map(),
  refreshing: false,
  announce: 0,
  signal: 0,
};

export type LoadEvent =
  | { type: 'loaded'; label: string }
  | {
      type: 'failed';
      label: string;
      url: string;
      /**
       * `spent`: no refresh could be started. `started`: a refresh was started for it. `joined`: a
       * refresh was already in flight. `user`: the failure of a user retry.
       */
      how: 'spent' | 'started' | 'joined' | 'user';
    }
  | { type: 'userRetry' }
  | { type: 'settled'; links: MeshLinks | null };

const userRetrying = (loads: ReadonlyMap<string, MeshLoad>) =>
  [...loads.values()].some((l) => l.status === 'retrying' && l.byUser);

export function reduceLoads(state: LoadState, event: LoadEvent): LoadState {
  const loads = new Map(state.loads);
  switch (event.type) {
    case 'loaded': {
      if (!loads.delete(event.label)) return state;
      return { ...state, loads, announce: settleAnnounce(state, loads) };
    }
    case 'failed': {
      if (event.how === 'spent') {
        loads.set(event.label, { status: 'failed', url: event.url, byUser: false });
        return { ...state, loads };
      }
      if (event.how === 'user') {
        loads.set(event.label, { status: 'failed', url: event.url, byUser: false });
        return { ...state, loads, announce: settleAnnounce(state, loads) };
      }
      if (event.how === 'started') {
        for (const [label, load] of loads) {
          if (load.status === 'failed') loads.set(label, { ...load, status: 'retrying' });
        }
        loads.set(event.label, { status: 'retrying', url: event.url, byUser: false });
        return { ...state, loads, refreshing: true };
      }
      loads.set(event.label, {
        status: 'retrying',
        url: event.url,
        byUser: loads.get(event.label)?.byUser ?? false,
      });
      return { ...state, loads };
    }
    case 'userRetry': {
      for (const [label, load] of loads) {
        if (load.status === 'failed')
          loads.set(label, { ...load, status: 'retrying', byUser: true });
      }
      return { ...state, loads, refreshing: true };
    }
    case 'settled': {
      let askAgain = false;
      for (const [label, load] of loads) {
        if (load.status !== 'retrying') continue;
        const link = event.links?.get(label);
        if (link && link !== load.url) loads.set(label, { ...load, url: link });
        else if (load.byUser) askAgain = true;
        else loads.set(label, { ...load, status: 'failed' });
      }
      return {
        ...state,
        loads,
        refreshing: false,
        signal: askAgain ? state.signal + 1 : state.signal,
      };
    }
  }
}

/** A user retry that has just ended with names still failing is announced once. */
function settleAnnounce(state: LoadState, after: ReadonlyMap<string, MeshLoad>): number {
  const was = userRetrying(state.loads);
  const failedNow = [...after.values()].some((l) => l.status === 'failed');
  return was && !userRetrying(after) && failedNow ? state.announce + 1 : state.announce;
}

/**
 * What a failure of `label`'s link is: `ignore` (a newer link is already pending), `user` (the
 * failure of the user's retry), `joined` (a refresh is in flight), or `ask` (nothing is: ask for a
 * refresh).
 */
export function failureMode(
  state: LoadState,
  label: string,
  url: string,
): 'ignore' | 'user' | 'joined' | 'ask' {
  const load = state.loads.get(label);
  if (load?.status === 'retrying' && load.url !== url) return 'ignore';
  if (state.refreshing) return 'joined';
  if (load?.status === 'retrying' && load.byUser) return 'user';
  return 'ask';
}

/**
 * The labels the notice names, in the order of the structures: a failed record at the
 * structure's current link, or a record of the user's retry. A refresh in flight names nothing.
 */
export function shownLabels(
  loads: ReadonlyMap<string, MeshLoad>,
  structures: readonly { label: string; meshUrl: string }[],
): string[] {
  return structures
    .filter((s) => {
      const load = loads.get(s.label);
      if (!load) return false;
      return load.status === 'failed' ? load.url === s.meshUrl : load.byUser;
    })
    .map((s) => s.label);
}

/**
 * The names as the language writes a list: all of them up to three, then the first three and an
 * item that counts the rest.
 */
export function nameList(
  names: readonly string[],
  language: string,
  more: (count: number) => string,
): string {
  const items = names.length > 3 ? [...names.slice(0, 3), more(names.length - 3)] : [...names];
  return new Intl.ListFormat(language, { type: 'conjunction', style: 'long' }).format(items);
}

export interface MeshLoadsApi {
  /** The labels the notice names, in the structures' order. */
  shown: string[];
  /** The user's retry is running. */
  retrying: boolean;
  /** Changes when the notice should be announced again. */
  announceKey: string;
  retrySignal: number;
  onLoad: (label: string) => void;
  onLoadError: (label: string, url: string) => void;
  retry: () => void;
}

/**
 * The load state of the 3D tab's meshes, kept from request state alone (no timer): a mesh is
 * named only once nothing is asking for a fresh link for it.
 */
export function useMeshLoads(
  structures: readonly { label: string; meshUrl: string }[],
  requestRefresh: (label: string) => Promise<MeshLinks | null> | undefined,
  refreshLinks: (() => Promise<MeshLinks | null>) | undefined,
): MeshLoadsApi {
  const stateRef = useRef<LoadState>(emptyLoads);
  const [state, setState] = useState<LoadState>(emptyLoads);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const apply = useCallback((event: LoadEvent) => {
    stateRef.current = reduceLoads(stateRef.current, event);
    if (mounted.current) setState(stateRef.current);
  }, []);

  const onLoad = useCallback((label: string) => apply({ type: 'loaded', label }), [apply]);

  const onLoadError = useCallback(
    (label: string, url: string) => {
      const mode = failureMode(stateRef.current, label, url);
      if (mode === 'ignore') return;
      if (mode === 'user' || mode === 'joined') {
        apply({ type: 'failed', label, url, how: mode });
        return;
      }
      const refresh = requestRefresh(label);
      if (!refresh) {
        apply({ type: 'failed', label, url, how: 'spent' });
        return;
      }
      apply({ type: 'failed', label, url, how: 'started' });
      void refresh.then((links) => apply({ type: 'settled', links }));
    },
    [apply, requestRefresh],
  );

  const retry = useCallback(() => {
    // No second refresh while one is in flight.
    if (userRetrying(stateRef.current.loads) || stateRef.current.refreshing) return;
    apply({ type: 'userRetry' });
    const links = refreshLinks ? refreshLinks() : Promise.resolve(null);
    void links.then((result) => apply({ type: 'settled', links: result }));
  }, [apply, refreshLinks]);

  const shown = shownLabels(state.loads, structures);
  return {
    shown,
    retrying: userRetrying(state.loads),
    announceKey: `${state.announce}:${shown.join(',')}`,
    retrySignal: state.signal,
    onLoad,
    onLoadError,
    retry,
  };
}

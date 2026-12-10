import { beforeEach, describe, expect, it } from 'vitest';
import { useWorkspaceStore } from './workspaceStore';

describe('workspace store', () => {
  beforeEach(() => {
    useWorkspaceStore.getState().resetWorkspace();
  });

  it('starts with the navigation folded', () => {
    expect(useWorkspaceStore.getState().viewerNavOpen).toBe(false);
  });

  it('opens the navigation', () => {
    useWorkspaceStore.getState().setViewerNavOpen(true);
    expect(useWorkspaceStore.getState().viewerNavOpen).toBe(true);
  });

  it('folds the navigation again on reset', () => {
    useWorkspaceStore.getState().setViewerNavOpen(true);
    useWorkspaceStore.getState().resetWorkspace();
    expect(useWorkspaceStore.getState().viewerNavOpen).toBe(false);
  });
});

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

  it('starts with the AI panel showing', () => {
    expect(useWorkspaceStore.getState().aiPanelHidden).toBe(false);
  });

  it('hides and shows the AI panel', () => {
    useWorkspaceStore.getState().setAiPanelHidden(true);
    expect(useWorkspaceStore.getState().aiPanelHidden).toBe(true);
    useWorkspaceStore.getState().setAiPanelHidden(false);
    expect(useWorkspaceStore.getState().aiPanelHidden).toBe(false);
  });

  it('shows the AI panel again on reset', () => {
    useWorkspaceStore.getState().setAiPanelHidden(true);
    useWorkspaceStore.getState().resetWorkspace();
    expect(useWorkspaceStore.getState().aiPanelHidden).toBe(false);
  });
});

import { create } from 'zustand';

/**
 * State of the viewer workspace that outlives one viewer page but not the viewer itself: it is
 * kept in memory only, and reset when the user leaves the viewer.
 */
interface WorkspaceState {
  /** The app navigation is open on a viewer route (folded by default). */
  viewerNavOpen: boolean;
  setViewerNavOpen: (open: boolean) => void;
  /** The AI panel beside the image is hidden. */
  aiPanelHidden: boolean;
  setAiPanelHidden: (hidden: boolean) => void;
  resetWorkspace: () => void;
}

export const useWorkspaceStore = create<WorkspaceState>()((set) => ({
  viewerNavOpen: false,
  setViewerNavOpen: (viewerNavOpen) => set({ viewerNavOpen }),
  aiPanelHidden: false,
  setAiPanelHidden: (aiPanelHidden) => set({ aiPanelHidden }),
  resetWorkspace: () => set({ viewerNavOpen: false, aiPanelHidden: false }),
}));

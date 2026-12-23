import { createContext, useContext } from 'react';

/**
 * How a screen with unsaved work leaves it without a page change (choosing another version of the
 * same report): `go` runs once the work is saved, or once the user has chosen to leave anyway.
 * The layout provides it; without one `go` runs at once.
 */
export const LeaveGuardContext = createContext<((go: () => void) => void) | null>(null);

export function useLeaveGuard(): (go: () => void) => void {
  const guard = useContext(LeaveGuardContext);
  return guard ?? ((go) => go());
}

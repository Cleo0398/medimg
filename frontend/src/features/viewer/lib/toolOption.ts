import type { ReactNode } from 'react';

/**
 * One option of a tool switch. The tooltip repeats the label, so the name stays
 * readable where the text is hidden and only the icon shows.
 */
export function toolOption<T extends string>(value: T, icon: ReactNode, label: string) {
  return { value, icon, label, tooltip: label };
}

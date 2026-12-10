import type { ReactNode, Ref } from 'react';

/** A named set of related toolbar controls; the CSS draws a divider between neighbouring groups. */
export function ToolbarGroup({
  label,
  children,
  groupRef,
}: {
  label: string;
  children: ReactNode;
  groupRef?: Ref<HTMLDivElement>;
}) {
  return (
    <div ref={groupRef} role="group" aria-label={label} className="toolbar-group">
      {children}
    </div>
  );
}

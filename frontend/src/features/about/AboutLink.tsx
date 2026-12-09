import { InfoCircleOutlined } from '@ant-design/icons';
import type { ReactNode } from 'react';
import { Link } from 'react-router';

/** A same-tab link into the About page, with an info icon (hidden from screen readers). */
export function AboutLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="about-link">
      <InfoCircleOutlined aria-hidden /> {children}
    </Link>
  );
}

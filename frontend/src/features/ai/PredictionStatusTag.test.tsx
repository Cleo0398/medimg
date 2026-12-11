import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { PredictionStatus } from '@/api/types';
import { renderWithProviders } from '@/test/render';
import { PredictionStatusTag } from './PredictionStatusTag';

const CASES: Array<[PredictionStatus, string, string, string]> = [
  ['QUEUED', 'Queued', 'ant-tag-default', 'clock-circle'],
  ['RUNNING', 'Running', 'ant-tag-processing', 'sync'],
  ['DONE', 'Done', 'ant-tag-success', 'check-circle'],
  ['FAILED', 'Failed', 'ant-tag-error', 'close-circle'],
  ['CANCELLED', 'Cancelled', 'ant-tag-warning', 'stop'],
];

describe('PredictionStatusTag', () => {
  it.each(CASES)(
    'shows %s with its word, its icon and its status colour',
    (status, word, cls, icon) => {
      renderWithProviders(<PredictionStatusTag status={status} />);

      const tag = screen.getByText(word).closest<HTMLElement>('.ant-tag')!;
      expect(tag).toHaveAttribute('data-status', status);
      expect(tag.querySelector(`.anticon-${icon}`)).not.toBeNull();
      if (cls !== 'ant-tag-default') expect(tag).toHaveClass(cls);
    },
  );
});

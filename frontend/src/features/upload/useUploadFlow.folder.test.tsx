import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { http as mock, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { readDicomFolder, type DicomFolder } from '@/features/upload/dicomFolder';
import { dicomSeries } from '@/test/dicomSeries';
import { patient } from '@/test/fixtures';
import { createTestQueryClient } from '@/test/render';
import { API, server } from '@/test/server';
import { useUploadFlow } from './useUploadFlow';

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={createTestQueryClient()}>{children}</QueryClientProvider>;
}

async function folderOf(files: File[]): Promise<DicomFolder> {
  const read = await readDicomFolder(files);
  if (!read.ok) throw new Error('fixture is not a folder');
  return read.folder;
}

describe('useUploadFlow with a folder', () => {
  it('packs the folder first, counts as a transfer, and only then starts the session', async () => {
    const order: string[] = [];
    server.use(
      mock.post(`${API}/uploads/init`, () => {
        order.push('init');
        return HttpResponse.json({ error: 'stop' }, { status: 500 });
      }),
    );
    const folder = await folderOf(dicomSeries(25));
    const { result } = renderHook(() => useUploadFlow(), { wrapper });
    act(() => {
      void result.current.start({ patientId: patient.id, folder });
    });
    await waitFor(() => expect(result.current.phase).toBe('preparing'));
    const leave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(true);
    expect(result.current.kind).toBe('volume');

    await waitFor(() => expect(result.current.phase).toBe('failed'));
    expect(order).toEqual(['init']);
    expect(result.current.prepared).toEqual({ done: 25, total: 25 });
    expect(result.current.source).toBe('folder');
  });

  it('fails with a folder failure when a file cannot be read', async () => {
    const files = dicomSeries(25);
    const broken = files[5];
    if (!broken) throw new Error('fixture');
    const folder = await folderOf(files);
    const slice = broken.slice.bind(broken);
    broken.slice = (start?: number, end?: number, type?: string) => {
      const piece = slice(start, end, type);
      if (start === 0) {
        piece.arrayBuffer = () => Promise.reject(new DOMException('gone', 'NotReadableError'));
      }
      return piece;
    };
    const { result } = renderHook(() => useUploadFlow(), { wrapper });
    act(() => {
      void result.current.start({ patientId: patient.id, folder });
    });
    await waitFor(() => expect(result.current.phase).toBe('failed'));
    expect(result.current.failure).toEqual({ kind: 'folder' });
  });

  it('stops packing when it is cancelled and never starts a session', async () => {
    let initCalls = 0;
    server.use(
      mock.post(`${API}/uploads/init`, () => {
        initCalls += 1;
        return HttpResponse.json({}, { status: 500 });
      }),
    );
    const folder = await folderOf(dicomSeries(25));
    const { result } = renderHook(() => useUploadFlow(), { wrapper });
    act(() => {
      void result.current.start({ patientId: patient.id, folder });
      result.current.cancel();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(initCalls).toBe(0);
    expect(result.current.phase).toBe('idle');
  });
});

import { describe, expect, it, vi } from 'vitest';
import { keepOneLabelmapLayer, repeatedLabelmapActors, type ViewActor } from './labelmapLayers';

const PREFIX = 'seg-Labelmap';
const EVENT = 'segmentation-rendered';

const ct: ViewActor = { uid: 'ct' };
const labelmap = (uid: string, layer = 'seg-Labelmap-vol'): ViewActor => ({
  uid,
  representationUID: layer,
});

describe('repeatedLabelmapActors', () => {
  it('keeps a view that has one labelmap actor', () => {
    expect(repeatedLabelmapActors([ct, labelmap('a')], PREFIX)).toEqual([]);
  });

  it('names every labelmap actor after the first of the same layer', () => {
    const actors = [ct, labelmap('a'), labelmap('b'), labelmap('c')];
    expect(repeatedLabelmapActors(actors, PREFIX)).toEqual(['b', 'c']);
  });

  it('leaves the volume, other layers, other segmentations and other representations alone', () => {
    const actors: ViewActor[] = [
      ct,
      labelmap('a'),
      labelmap('d', 'seg-Labelmap-other'),
      labelmap('e', 'other-Labelmap-vol'),
      { uid: 'f', representationUID: 42 },
      labelmap('e2', 'other-Labelmap-vol'),
      { uid: 's1', representationUID: 'seg-Surface-1' },
      { uid: 's2', representationUID: 'seg-Surface-1' },
    ];
    expect(repeatedLabelmapActors(actors, PREFIX)).toEqual([]);
  });
});

function setup(views: Record<string, ViewActor[]>) {
  const target = new EventTarget();
  const viewports = Object.fromEntries(
    Object.entries(views).map(([id, actors]) => [
      id,
      { getActors: () => actors, removeActors: vi.fn(), render: vi.fn() },
    ]),
  );
  const lookup = vi.fn((id: string) => viewports[id]);
  const detach = keepOneLabelmapLayer({
    target,
    eventName: EVENT,
    segmentationId: 'seg',
    prefix: PREFIX,
    viewportIds: ['v1', 'v2'],
    viewport: lookup,
  });
  const rendered = (viewportId: string, segmentationId: string) =>
    target.dispatchEvent(new CustomEvent(EVENT, { detail: { viewportId, segmentationId } }));
  return { viewports, lookup, detach, rendered };
}

describe('keepOneLabelmapLayer', () => {
  it('removes a repeated labelmap actor of a rendered view and draws it again', () => {
    const { viewports, rendered } = setup({ v1: [ct, labelmap('a'), labelmap('b')] });
    rendered('v1', 'seg');
    expect(viewports.v1?.removeActors).toHaveBeenCalledTimes(1);
    expect(viewports.v1?.removeActors).toHaveBeenCalledWith(['b']);
    expect(viewports.v1?.render).toHaveBeenCalledTimes(1);
  });

  it('ignores other segmentations, other views and views without a repeat', () => {
    const { viewports, lookup, rendered } = setup({
      v1: [ct, labelmap('a'), labelmap('b')],
      v2: [ct, labelmap('a')],
    });
    rendered('v1', 'other');
    rendered('v9', 'seg');
    rendered('v2', 'seg');
    for (const view of Object.values(viewports)) {
      expect(view.removeActors).not.toHaveBeenCalled();
      expect(view.render).not.toHaveBeenCalled();
    }
    expect(lookup).not.toHaveBeenCalledWith('v9');
  });

  it('does nothing for a view the engine does not hold', () => {
    const { viewports, lookup, rendered } = setup({ v1: [ct, labelmap('a'), labelmap('b')] });
    expect(() => rendered('v2', 'seg')).not.toThrow();
    expect(lookup).toHaveBeenCalledWith('v2');
    expect(viewports.v1?.removeActors).not.toHaveBeenCalled();
    expect(viewports.v1?.render).not.toHaveBeenCalled();
  });

  it('stops once detached', () => {
    const { viewports, detach, rendered } = setup({ v1: [ct, labelmap('a'), labelmap('b')] });
    detach();
    rendered('v1', 'seg');
    expect(viewports.v1?.removeActors).not.toHaveBeenCalled();
    expect(viewports.v1?.render).not.toHaveBeenCalled();
  });
});

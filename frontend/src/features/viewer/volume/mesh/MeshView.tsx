import {
  CompressOutlined,
  DownOutlined,
  ScissorOutlined,
  UpOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import { Button, Slider, Spin, Tooltip, Typography } from 'antd';
import {
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useStructureName } from '@/features/ai/structureNames';
import { ErrorBoundary } from '@/shared/components/ErrorBoundary';
import { useMediaQuery } from '@/shared/lib/useMediaQuery';
import {
  AXES,
  clipPlanes,
  fitClipBox,
  fullClipBox,
  sliderRange,
  type Axis,
  type Bounds,
  type ClipBox,
} from '../../lib/clipping';
import { useVolumeBackends } from '../backends';
import type { Structure, StructureStyle } from '../structures';
import { MeshLoadNotice } from './MeshLoadNotice';
import { useMeshLoads, type MeshLinks } from './meshLoads';
import type { SceneStructure } from './MeshScene.types';

export interface MeshViewProps {
  structures: readonly Structure[];
  styles: Readonly<Record<string, StructureStyle>>;
  /** A structure was clicked in the scene. */
  onPick: (label: string) => void;
  /**
   * A mesh failed to load (its presigned URL may have expired). Returns the refresh of the links
   * when one was started, and `undefined` when none was.
   */
  onLoadError: (label: string) => Promise<MeshLinks | null> | undefined;
  /** The user's Retry: fetches fresh links, whatever the budget for automatic refreshes says. */
  onRetry?: () => Promise<MeshLinks | null>;
  /** Every mesh of the scene has loaded; called once per scene. */
  onAllLoaded?: () => void;
}

interface ClipState {
  bounds: Bounds | null;
  box: ClipBox | null;
}

const AXIS_KEY: Record<Axis, 'x' | 'y' | 'z'> = { 0: 'x', 1: 'y', 2: 'z' };

/**
 * 3D tab: the segmented structures as meshes (lazy react-three-fiber scene) with a clipping box.
 * Everything here is in LPS millimetres, the world space of the MPR viewer and of the GLB files.
 */
export function MeshView({
  structures,
  styles,
  onPick,
  onLoadError,
  onRetry,
  onAllLoaded,
}: MeshViewProps) {
  const { t } = useTranslation();
  const structureName = useStructureName();
  const { MeshScene } = useVolumeBackends();
  const [clip, setClip] = useState<ClipState>({ bounds: null, box: null });
  const [fitSignal, setFitSignal] = useState(0);
  const fold = useMediaQuery('(max-width: 575px)');
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const labelId = useId();
  const tagId = useId();
  const legendTagId = useId();
  const barRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLFieldSetElement>(null);
  const sceneRef = useRef<HTMLDivElement>(null);
  const focusAt = useRef<'bar' | 'panel' | null>(null);
  const wasFolded = useRef(fold);
  const fitRef = useRef<HTMLButtonElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const retryHadFocus = useRef(false);
  const loads = useMeshLoads(structures, onLoadError, onRetry);
  const drawn = useRef(new Set<string>());
  const allReported = useRef(false);
  // The scene can report a mesh again (a duplicate load in flight): the signal goes out once.
  const handleLoad = (label: string) => {
    loads.onLoad(label);
    drawn.current.add(label);
    if (allReported.current || structures.some((s) => !drawn.current.has(s.label))) return;
    allReported.current = true;
    onAllLoaded?.();
  };
  const hasNotice = loads.shown.length > 0;
  const allFailed = hasNotice && loads.shown.length === structures.length && clip.bounds === null;

  const sceneStructures = useMemo<SceneStructure[]>(
    () =>
      structures.map((s) => {
        const style = styles[s.label];
        return {
          label: s.label,
          url: s.meshUrl,
          color: style?.color ?? s.color,
          opacity: style?.opacity ?? 1,
          visible: style?.visible ?? true,
        };
      }),
    [structures, styles],
  );

  const planes = useMemo(
    () => (clip.bounds && clip.box ? clipPlanes(clip.box, clip.bounds) : []),
    [clip],
  );

  const onBoundsChange = useCallback(
    (bounds: Bounds | null) =>
      setClip((prev) => ({
        bounds,
        box: bounds ? fitClipBox(prev.box, prev.bounds, bounds) : null,
      })),
    [],
  );

  const showLegendTag = !fold && planes.length > 0;

  // The notice or its button can go away under the focus: the overlay gives way to the strip (its
  // Retry follows), or the notice goes (Fit takes the focus), and never the page's body.
  useEffect(() => {
    if (!retryHadFocus.current) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    retryHadFocus.current = false;
    (retryRef.current ?? fitRef.current)?.focus();
  }, [hasNotice, allFailed]);

  const setAxis = (axis: Axis, range: [number, number]) =>
    setClip((prev) => {
      if (!prev.box) return prev;
      const box = [...prev.box] as ClipBox;
      box[axis] = range;
      return { ...prev, box };
    });

  // When the window turns, the control that held focus is hidden or gone: focus follows to its
  // counterpart, the bar for the panel and the first slider for the bar.
  useEffect(() => {
    if (wasFolded.current === fold) return;
    wasFolded.current = fold;
    setOpen(false);
    const active = document.activeElement;
    const lost = !active || active === document.body;
    if (fold && (focusAt.current === 'panel' || panelRef.current?.contains(active))) {
      barRef.current?.focus();
    } else if (!fold && focusAt.current === 'bar' && lost) {
      const slider = panelRef.current?.querySelector<HTMLElement>('[role="slider"]');
      (slider ?? sceneRef.current)?.focus();
    }
  }, [fold]);

  const onPanelKeyDown = (event: KeyboardEvent<HTMLFieldSetElement>) => {
    if (event.key !== 'Escape' || !fold || !open) return;
    event.stopPropagation();
    setOpen(false);
    barRef.current?.focus();
  };

  const forget = (event: FocusEvent) => {
    if (event.relatedTarget) focusAt.current = null;
  };

  const resetClip = () =>
    setClip((prev) => (prev.bounds ? { ...prev, box: fullClipBox(prev.bounds) } : prev));

  return (
    <div className="mesh-view">
      <div className="viewer-toolbar" role="toolbar" aria-label={t('viewer.mesh.toolbar')}>
        <Tooltip title={t('viewer.mesh.fitHint')}>
          <Button
            ref={fitRef}
            icon={<CompressOutlined />}
            onClick={() => setFitSignal((n) => n + 1)}
          >
            {t('viewer.mesh.fit')}
          </Button>
        </Tooltip>
        <Button icon={<ScissorOutlined />} disabled={planes.length === 0} onClick={resetClip}>
          {t('viewer.mesh.resetClip')}
        </Button>
        <span className="viewer-toolbar__info">
          {t('viewer.mesh.count', { count: structures.length })}
        </span>
      </div>

      <div className={fold ? 'mesh-view__body mesh-view__body--fold' : 'mesh-view__body'}>
        <div
          ref={sceneRef}
          className="mesh-view__canvas"
          data-testid="mesh-canvas"
          tabIndex={clip.bounds ? undefined : -1}
        >
          <ErrorBoundary
            fallback={
              <div className="mpr-view__status mpr-view__status--error" role="alert">
                <WarningOutlined />
                <span>{t('viewer.webglRequired')}</span>
              </div>
            }
          >
            <Suspense
              fallback={
                <div className="mpr-view__status" role="status">
                  <Spin />
                  <span>{t('viewer.mesh.loading')}</span>
                </div>
              }
            >
              <MeshScene
                structures={sceneStructures}
                clipPlanes={planes}
                onBoundsChange={onBoundsChange}
                onPick={onPick}
                onLoad={handleLoad}
                onLoadError={loads.onLoadError}
                retrySignal={loads.retrySignal}
                fitSignal={fitSignal}
                ariaLabel={t('viewer.mesh.sceneLabel')}
              />
            </Suspense>
          </ErrorBoundary>
          {hasNotice && (
            <MeshLoadNotice
              names={loads.shown.map(structureName)}
              othersShown={clip.bounds !== null && loads.shown.length < structures.length}
              all={allFailed}
              retrying={loads.retrying}
              announceKey={loads.announceKey}
              onRetry={loads.retry}
              retryRef={retryRef}
              onRetryFocus={() => {
                retryHadFocus.current = true;
              }}
              onRetryBlur={(event) => {
                if (event.relatedTarget || event.currentTarget.isConnected)
                  retryHadFocus.current = false;
              }}
            />
          )}
        </div>

        {fold && (
          <button
            ref={barRef}
            type="button"
            className="mesh-view__fold"
            aria-expanded={open}
            aria-controls={panelId}
            aria-labelledby={labelId}
            aria-describedby={planes.length > 0 ? tagId : undefined}
            onClick={() => setOpen((v) => !v)}
            onFocus={() => {
              focusAt.current = 'bar';
            }}
            onBlur={forget}
          >
            <ScissorOutlined aria-hidden="true" />
            <span id={labelId} className="mesh-view__fold-label">
              {t('viewer.mesh.clipping')}
            </span>
            {planes.length > 0 && (
              <span id={tagId} className="mesh-view__clip-tag">
                <ScissorOutlined aria-hidden="true" />
                {t('viewer.mesh.clipActive')}
              </span>
            )}
            {open ? <DownOutlined aria-hidden="true" /> : <UpOutlined aria-hidden="true" />}
          </button>
        )}

        <fieldset
          ref={panelRef}
          id={panelId}
          className="mesh-view__clip"
          aria-describedby={showLegendTag ? `${legendTagId} clip-hint` : 'clip-hint'}
          hidden={fold && !open}
          onKeyDown={onPanelKeyDown}
          onFocus={() => {
            focusAt.current = 'panel';
          }}
          onBlur={forget}
        >
          <legend>
            {t('viewer.mesh.clipping')}
            {showLegendTag && (
              <span className="mesh-view__clip-tag" aria-hidden="true">
                <ScissorOutlined />
                <span id={legendTagId}>{t('viewer.mesh.clipActive')}</span>
              </span>
            )}
          </legend>
          {clip.bounds && clip.box ? (
            AXES.map((axis) => {
              const bounds = clip.bounds;
              const box = clip.box;
              if (!bounds || !box) return null;
              const [min, max] = sliderRange(bounds, axis);
              const key = AXIS_KEY[axis];
              const label = t(`viewer.mesh.axis.${key}`);
              return (
                <div key={key} className="mesh-view__axis" data-testid={`clip-${key}`}>
                  <span className="mesh-view__axis-label">
                    {label}
                    <span className="mesh-view__axis-range">
                      {box[axis][0]} … {box[axis][1]} mm
                    </span>
                  </span>
                  <Slider
                    range
                    min={min}
                    max={max}
                    step={1}
                    value={box[axis]}
                    onChange={(v) => setAxis(axis, [v[0] ?? min, v[1] ?? max])}
                    ariaLabelForHandle={[
                      t('viewer.mesh.clipFrom', { axis: label }),
                      t('viewer.mesh.clipTo', { axis: label }),
                    ]}
                  />
                </div>
              );
            })
          ) : (
            <Typography.Text type="secondary">
              {t(
                allFailed && !loads.retrying
                  ? 'viewer.mesh.clipUnavailable'
                  : 'viewer.mesh.clipWaiting',
              )}
            </Typography.Text>
          )}
          <Typography.Paragraph id="clip-hint" type="secondary" className="mesh-view__hint">
            {t('viewer.mesh.hint')}
          </Typography.Paragraph>
        </fieldset>
      </div>
    </div>
  );
}

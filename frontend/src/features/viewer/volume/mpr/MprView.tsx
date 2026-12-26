import {
  AimOutlined,
  BorderOutlined,
  BulbOutlined,
  CheckOutlined,
  ColumnWidthOutlined,
  DragOutlined,
  UndoOutlined,
  ReloadOutlined,
  WarningOutlined,
  ZoomInOutlined,
} from '@ant-design/icons';
import { Alert, Button, Segmented, Select, Spin, Tooltip, Typography } from 'antd';
import {
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { Vec3 } from '@/api/types';
import { formatPoint } from '@/shared/lib/format';
import {
  CT_WINDOW_PRESETS,
  DEFAULT_CT_WINDOW,
  matchPreset,
  windowFromRange,
  type CtPresetId,
  type CtWindow,
} from '../../lib/ctWindow';
import { MoreToolsButton } from '../../components/MoreToolsButton';
import { OpacityControl } from '../../components/OpacityControl';
import { ToolbarGroup } from '../../components/ToolbarGroup';
import { toolOption } from '../../lib/toolOption';
import { useToolbarMode } from '../../useToolbarMode';
import { useVolumeBackends } from '../backends';
import { artifactKey } from '../structures';
import {
  MPR_ANNOTATION_TOOLS,
  MPR_ORIENTATIONS,
  type MprAnnotationChange,
  type MprAnnotationInput,
  type MprAnnotationTool,
  type MprEngine,
  type MprLabelmap,
  type MprOrientation,
  type MprTool,
} from './MprEngine';

/** A request to move the crosshair; `seq` makes repeated jumps to the same point distinct. */
export interface FocusRequest {
  point: Vec3;
  seq: number;
}

export interface MprViewProps {
  /** Presigned URL of the normalised volume. Only its object path is tracked (see below). */
  volumeUrl: string;
  /**
   * The volume is a CT in Hounsfield units: CT window presets, soft tissue by default. Otherwise
   * (an image stack, MR) there are no presets and the default window spans the data range.
   */
  hounsfield?: boolean;
  /** Memoised by the caller; a new object with the same object path only restyles. */
  labelmap: MprLabelmap | null;
  /** Shown above the views (e.g. why the labelmap cannot be overlaid). */
  notice?: string | null;
  focus: FocusRequest | null;
  /** The volume failed to load: the caller should fetch a fresh presigned URL. */
  onVolumeError: () => void;
  /** The volume loaded. */
  onVolumeLoad?: () => void;
  /**
   * The user's Retry: fetches a fresh link for the volume, whatever the budget for automatic
   * refreshes says; `null` when it could not.
   */
  onRetry?: () => Promise<string | null>;
  /**
   * The user's Retry on the segmentation: fetches a fresh link for it, whatever the budget for
   * automatic refreshes says; `null` when it could not. Without it the error has no button.
   */
  onMaskRetry?: () => Promise<string | null>;
  /** Offers the measurement tools (rectangle / ellipse ROI, length). */
  canAnnotate?: boolean;
  /** Measurements to show (memoised by the caller). */
  annotations?: readonly MprAnnotationInput[];
  /** Engine uid of the highlighted measurement. */
  selectedAnnotation?: string | null;
  onAnnotationChange?: (change: MprAnnotationChange) => void;
  onAnnotationRemove?: (uid: string) => void;
  onAnnotationSelect?: (uid: string | null) => void;
  /** Delete / Backspace in a view: delete the highlighted measurement (when allowed). */
  onDeleteSelected?: () => void;
  /**
   * Report actions (e.g. "Add to report"), given a capture of the active view. They are drawn
   * into `reportSlot`, an element of the viewer bar outside this component, so they need the
   * engine's capture but not the toolbar's room.
   */
  reportActions?: (context: MprToolbarContext) => ReactNode;
  reportSlot?: HTMLElement | null;
}

export interface MprToolbarContext {
  /** View last clicked or focused. */
  active: MprOrientation;
  /** PNG of the active view as displayed (image, labelmap, measurements). */
  capture: () => Promise<Blob | null>;
  ready: boolean;
}

const NO_ANNOTATIONS: readonly MprAnnotationInput[] = [];

const ANNOTATION_TOOL_ICONS: Record<MprAnnotationTool, ReactNode> = {
  rectangleRoi: <BorderOutlined />,
  ellipseRoi: <span className="tool-glyph tool-glyph--ellipse" aria-hidden />,
  length: <ColumnWidthOutlined />,
};

type Status = 'loading' | 'ready' | 'error' | 'unsupported';
/** The link a labelmap load uses: `url` is a fresh link of the user's Retry, `null` the view's own. */
type MaskAttempt = { url: string | null; key: string | null; press: boolean };
type OverlayState = {
  /** The attempt this outcome belongs to. */
  attempt: MaskAttempt | null;
  key: string | null;
  state: 'ready' | 'error';
  /** The links tried for `key`. */
  tried: readonly string[];
};
const NO_MASK_ATTEMPT: MaskAttempt = { url: null, key: null, press: false };

const SCROLL_KEYS: Record<string, number> = {
  ArrowUp: -1,
  ArrowLeft: -1,
  PageUp: -10,
  ArrowDown: 1,
  ArrowRight: 1,
  PageDown: 10,
};

/**
 * Axial, coronal and sagittal views of one volume in one rendering engine, with crosshairs,
 * window/level (CT presets for a CT) and the segmentation labelmap. The rendering library sits behind
 * `MprEngine`, created once per mount and destroyed on unmount.
 *
 * Presigned URLs change on every refetch (new signature) for the same object, so loads are keyed
 * by the object path: a refetch neither reloads the volume nor a labelmap that is shown. A labelmap
 * that failed is tried once more with each link it has not tried yet, and the user's Retry loads the
 * link its own request returned.
 */
export function MprView({
  volumeUrl,
  hounsfield = true,
  labelmap,
  notice,
  focus,
  onVolumeError,
  onVolumeLoad,
  onRetry,
  onMaskRetry,
  canAnnotate = false,
  annotations = NO_ANNOTATIONS,
  selectedAnnotation = null,
  onAnnotationChange,
  onAnnotationRemove,
  onAnnotationSelect,
  onDeleteSelected,
  reportActions,
  reportSlot = null,
}: MprViewProps) {
  const { t, i18n } = useTranslation();
  const toolOptions = [
    toolOption<MprTool>('crosshairs', <AimOutlined />, t('viewer.mpr.crosshairs')),
    toolOption<MprTool>('windowLevel', <BulbOutlined />, t('viewer.tools.windowLevel')),
    toolOption<MprTool>('pan', <DragOutlined />, t('viewer.tools.pan')),
    toolOption<MprTool>('zoom', <ZoomInOutlined />, t('viewer.tools.zoom')),
  ];
  const { loadMprEngine } = useVolumeBackends();
  const containerRef = useRef<HTMLDivElement>(null);
  const axialRef = useRef<HTMLDivElement>(null);
  const coronalRef = useRef<HTMLDivElement>(null);
  const sagittalRef = useRef<HTMLDivElement>(null);
  const volumeUrlRef = useRef(volumeUrl);
  const labelmapRef = useRef(labelmap);

  const [engine, setEngine] = useState<MprEngine | null>(null);
  const [status, setStatus] = useState<Status>('loading');
  // The link of the user's Retry; `null` loads the link the view was given.
  const [attempt, setAttempt] = useState<{ url: string | null }>({ url: null });
  const retrying = useRef(false);
  // The user pressed Retry on the volume at least once.
  const [retried, setRetried] = useState(false);
  const volumeMessageId = useId();
  const [overlay, setOverlay] = useState<OverlayState>({
    attempt: null,
    key: null,
    state: 'ready',
    tried: [],
  });
  const [maskAttempt, setMaskAttempt] = useState<MaskAttempt>(NO_MASK_ATTEMPT);
  // The user's Retry is asking for a link.
  const [maskAsking, setMaskAsking] = useState(false);
  // Counts the failed Retry presses, so that each one is announced.
  const [maskFailures, setMaskFailures] = useState(0);
  const maskBusy = useRef(false);
  const maskMessageId = useId();
  const retryHadFocus = useRef(false);
  const [tool, setTool] = useState<MprTool>('crosshairs');
  // A CT starts on soft tissue; other data waits for its range, then shows all of it.
  const [dataWindow, setDataWindow] = useState<CtWindow | null>(null);
  const [ctWindow, setCtWindow] = useState<CtWindow | null>(hounsfield ? DEFAULT_CT_WINDOW : null);
  const defaultWindow = hounsfield ? DEFAULT_CT_WINDOW : dataWindow;
  const [opacity, setOpacity] = useState(0.5);
  const [crosshair, setCrosshair] = useState<Vec3 | null>(null);
  const [active, setActive] = useState<MprOrientation>('axial');
  const toolbarRef = useRef<HTMLDivElement>(null);
  const { level, mode, presetsSelect, groupRef, moreRef } = useToolbarMode(toolbarRef, {
    hasPresets: hounsfield,
    resetKey: i18n.language,
  });

  const ready = status === 'ready';
  const labelmapKey = labelmap ? artifactKey(labelmap.url) : null;
  const labelmapKeyRef = useRef(labelmapKey);

  useEffect(() => {
    volumeUrlRef.current = volumeUrl;
    labelmapRef.current = labelmap;
    labelmapKeyRef.current = labelmapKey;
  });

  const handleCrosshair = useEffectEvent((point: Vec3) => setCrosshair(point));
  const handleWindow = useEffectEvent((next: CtWindow) => setCtWindow(next));
  const handleVolumeError = useEffectEvent(() => onVolumeError());
  const handleVolumeLoad = useEffectEvent(() => onVolumeLoad?.());
  const handleAnnotationChange = useEffectEvent((change: MprAnnotationChange) =>
    onAnnotationChange?.(change),
  );
  const handleAnnotationRemove = useEffectEvent((uid: string) => onAnnotationRemove?.(uid));
  const handleAnnotationSelect = useEffectEvent((uid: string | null) => onAnnotationSelect?.(uid));

  // One engine per mount.
  useEffect(() => {
    const axial = axialRef.current;
    const coronal = coronalRef.current;
    const sagittal = sagittalRef.current;
    if (!axial || !coronal || !sagittal) return;
    let disposed = false;
    let created: MprEngine | null = null;
    loadMprEngine()
      .then((factory) => {
        if (disposed) return;
        created = factory(
          { axial, coronal, sagittal },
          {
            onCrosshairChange: (point) => handleCrosshair(point),
            onWindowChange: (next) => handleWindow(next),
            onAnnotationChange: (change) => handleAnnotationChange(change),
            onAnnotationRemove: (uid) => handleAnnotationRemove(uid),
            onAnnotationSelect: (uid) => handleAnnotationSelect(uid),
          },
        );
        setEngine(created);
      })
      .catch((error: unknown) => {
        console.error('[MPR] cannot initialise the viewer', error);
        if (!disposed) setStatus('unsupported');
      });
    return () => {
      disposed = true;
      created?.destroy();
    };
  }, [loadMprEngine]);

  useEffect(() => {
    if (!engine) return;
    let current = true;
    engine.loadVolume(attempt.url ?? volumeUrlRef.current).then(
      ({ range }) => {
        if (!current) return;
        setStatus('ready');
        handleVolumeLoad();
        if (!hounsfield) {
          const initial = windowFromRange(range);
          setDataWindow(initial);
          setCtWindow((w) => w ?? initial);
        }
      },
      (error: unknown) => {
        console.error('[MPR] cannot load the volume', error);
        if (!current) return;
        setStatus('error');
        if (attempt.url === null) handleVolumeError();
      },
    );
    return () => {
      current = false;
    };
  }, [engine, attempt, hounsfield]);

  useEffect(() => {
    if (!engine || !ready) return;
    let current = true;
    let settled = false;
    const base = labelmapRef.current;
    const own = maskAttempt.key === labelmapKey ? maskAttempt.url : null;
    const given = base && own !== null ? { ...base, url: own } : base;
    const link = given?.url ?? null;
    const settle = (state: OverlayState['state']) => {
      if (!current) return;
      settled = true;
      setOverlay((previous) => ({
        attempt: maskAttempt,
        key: labelmapKey,
        state,
        tried: [...(previous.key === labelmapKey ? previous.tried : []), ...(link ? [link] : [])],
      }));
      if (!maskAttempt.press) return;
      maskBusy.current = false;
      if (state === 'error') setMaskFailures((n) => n + 1);
    };
    engine.setLabelmap(given).then(
      () => settle('ready'),
      (error: unknown) => {
        console.error('[MPR] cannot load the segmentation', error);
        settle('error');
      },
    );
    return () => {
      current = false;
      if (maskAttempt.press && !settled) maskBusy.current = false;
    };
  }, [engine, ready, labelmapKey, maskAttempt]);

  useEffect(() => {
    if (engine && labelmap) engine.styleLabelmap(labelmap.colorLut, labelmap.hidden);
  }, [engine, labelmap]);

  useEffect(() => {
    engine?.setLabelmapOpacity(opacity);
  }, [engine, opacity]);

  useEffect(() => {
    if (ctWindow) engine?.setWindow(ctWindow);
  }, [engine, ctWindow]);

  useEffect(() => {
    if (engine && ready && focus) engine.jumpTo(focus.point);
  }, [engine, ready, focus]);

  useEffect(() => {
    engine?.setAnnotations(annotations);
  }, [engine, annotations]);

  useEffect(() => {
    if (engine && ready) engine.selectAnnotation(selectedAnnotation);
  }, [engine, ready, selectedAnnotation]);

  // A measurement tool without the right to annotate (e.g. after the role changed) falls back.
  const effectiveTool: MprTool =
    !canAnnotate && (MPR_ANNOTATION_TOOLS as readonly string[]).includes(tool)
      ? 'crosshairs'
      : tool;
  useEffect(() => {
    engine?.setTool(effectiveTool);
  }, [engine, effectiveTool]);

  useEffect(() => {
    const container = containerRef.current;
    if (!engine || !container) return;
    const observer = new ResizeObserver(() => engine.resize());
    observer.observe(container);
    return () => observer.disconnect();
  }, [engine]);

  const retry = () => {
    if (retrying.current) return;
    setRetried(true);
    setStatus('loading');
    setCrosshair(null);
    if (!onRetry) {
      setAttempt({ url: null });
      return;
    }
    retrying.current = true;
    const done = (url: string | null) => {
      retrying.current = false;
      if (url === null) setStatus('error');
      else setAttempt({ url });
    };
    onRetry().then(done, () => done(null));
  };

  const retryMask = () => {
    if (maskBusy.current || !onMaskRetry) return;
    maskBusy.current = true;
    setMaskAsking(true);
    const done = (url: string | null) => {
      setMaskAsking(false);
      const key = url === null ? null : artifactKey(url);
      if (url !== null && key === labelmapKeyRef.current) {
        setMaskAttempt({ url, key, press: true });
        return;
      }
      maskBusy.current = false;
      setMaskFailures((n) => n + 1);
    };
    onMaskRetry().then(done, () => done(null));
  };

  const onViewportKey = (orientation: MprOrientation) => (e: ReactKeyboardEvent) => {
    if ((e.key === 'Delete' || e.key === 'Backspace') && onDeleteSelected && selectedAnnotation) {
      e.preventDefault();
      onDeleteSelected();
      return;
    }
    const delta = SCROLL_KEYS[e.key];
    if (delta === undefined || !engine || !ready) return;
    e.preventDefault();
    engine.scroll(orientation, delta);
  };

  const maskSettled = overlay.attempt === maskAttempt && overlay.key === labelmapKey;
  const maskPressing =
    labelmapKey !== null &&
    (maskAsking || (maskAttempt.press && maskAttempt.key === labelmapKey && !maskSettled));
  const overlayLoading = labelmapKey !== null && !maskSettled && !maskPressing;
  const overlayFailed =
    labelmapKey !== null && (maskPressing || (maskSettled && overlay.state === 'error'));
  // A labelmap that failed is tried again with a link it has not tried; the user's Retry loads
  // the link of its own request instead.
  if (
    maskSettled &&
    overlay.state === 'error' &&
    !maskAsking &&
    labelmap &&
    !overlay.tried.includes(labelmap.url)
  ) {
    setMaskAttempt({ url: null, key: labelmapKey, press: false });
  }
  const preset: CtPresetId | 'custom' = (ctWindow && matchPreset(ctWindow)) ?? 'custom';
  const applyPreset = (id: CtPresetId | 'custom') => {
    const next = CT_WINDOW_PRESETS.find((p) => p.id === id);
    if (next) setCtWindow({ width: next.width, center: next.center });
  };
  const reset = () => {
    if (defaultWindow) setCtWindow(defaultWindow);
    engine?.reset();
  };
  const refs: Record<MprOrientation, typeof axialRef> = {
    axial: axialRef,
    coronal: coronalRef,
    sagittal: sagittalRef,
  };

  // After the user's Retry the volume keeps one block, with the same button, through the wait.
  const volumeFailed = status === 'error';
  const volumeBlockShown = volumeFailed || (status === 'loading' && retried);
  const focusActiveView = useEffectEvent(() => refs[active].current?.focus());
  // A Retry that had the focus is gone once its error is: the focus goes to the view.
  useEffect(() => {
    if (!retryHadFocus.current) return;
    const held = document.activeElement;
    if (held && held !== document.body) return;
    retryHadFocus.current = false;
    focusActiveView();
  }, [overlayFailed, volumeBlockShown]);

  return (
    <div className="mpr-view">
      <div
        ref={toolbarRef}
        className={`viewer-toolbar viewer-toolbar--${level}`}
        role="toolbar"
        aria-label={t('viewer.mpr.toolbar')}
      >
        <ToolbarGroup label={t('viewer.groups.navigate')}>
          <Segmented<MprTool>
            className="viewer-tools"
            value={effectiveTool}
            onChange={setTool}
            options={toolOptions}
          />
        </ToolbarGroup>
        {canAnnotate && (
          <ToolbarGroup label={t('annotations.tools')}>
            {MPR_ANNOTATION_TOOLS.map((id) => (
              <Tooltip key={id} title={t(`viewer.mpr.measureHints.${id}`)}>
                <Button
                  icon={ANNOTATION_TOOL_ICONS[id]}
                  type={effectiveTool === id ? 'primary' : 'default'}
                  aria-pressed={effectiveTool === id}
                  aria-label={t(`viewer.mpr.measure.${id}`)}
                  onClick={() => setTool(effectiveTool === id ? 'crosshairs' : id)}
                />
              </Tooltip>
            ))}
          </ToolbarGroup>
        )}
        {mode === 'more' ? (
          <MoreToolsButton
            buttonRef={moreRef}
            items={[
              ...(hounsfield
                ? [
                    {
                      type: 'group' as const,
                      key: 'presets',
                      label: t('viewer.mpr.presets'),
                      children: CT_WINDOW_PRESETS.map((p) => ({
                        key: `preset-${p.id}`,
                        icon: preset === p.id ? <CheckOutlined /> : undefined,
                        label: t(`viewer.mpr.preset.${p.id}`),
                        onClick: () => applyPreset(p.id),
                      })),
                    },
                  ]
                : []),
              {
                key: 'reset',
                icon: <UndoOutlined />,
                label: t('viewer.reset'),
                disabled: !ready,
                onClick: reset,
              },
            ]}
          />
        ) : (
          <ToolbarGroup label={t('viewer.groups.view')} groupRef={groupRef}>
            {hounsfield &&
              (presetsSelect ? (
                <Select<CtPresetId>
                  aria-label={t('viewer.mpr.presets')}
                  className="viewer-toolbar__presets"
                  value={preset === 'custom' ? undefined : preset}
                  placeholder={
                    ctWindow
                      ? t('viewer.mpr.window', {
                          width: Math.round(ctWindow.width),
                          center: Math.round(ctWindow.center),
                        })
                      : undefined
                  }
                  onChange={applyPreset}
                  options={CT_WINDOW_PRESETS.map((p) => ({
                    value: p.id,
                    label: t(`viewer.mpr.preset.${p.id}`),
                  }))}
                />
              ) : (
                <Segmented<CtPresetId | 'custom'>
                  aria-label={t('viewer.mpr.presets')}
                  value={preset}
                  onChange={applyPreset}
                  options={CT_WINDOW_PRESETS.map((p) => ({
                    value: p.id,
                    label: t(`viewer.mpr.preset.${p.id}`),
                  }))}
                />
              ))}
            <Tooltip title={t('viewer.reset')}>
              <Button
                icon={<UndoOutlined />}
                aria-label={t('viewer.reset')}
                disabled={!ready}
                onClick={reset}
              />
            </Tooltip>
          </ToolbarGroup>
        )}
        {labelmap && (
          <OpacityControl
            label={t('viewer.mpr.overlayOpacity')}
            value={opacity}
            onChange={setOpacity}
            showLabel={false}
          />
        )}
      </div>

      {reportSlot &&
        reportActions &&
        createPortal(
          reportActions({
            active,
            ready,
            capture: () => engine?.capture(active) ?? Promise.resolve(null),
          }),
          reportSlot,
        )}

      {notice && <Alert className="mpr-view__notice" type="warning" showIcon title={notice} />}
      {overlayFailed && (
        <div className="mpr-view__notice mpr-view__notice-wrap">
          <Alert
            key={maskFailures}
            type="error"
            showIcon
            aria-busy={maskPressing || undefined}
            title={<span id={maskMessageId}>{t('viewer.mpr.overlayError')}</span>}
          />
          {onMaskRetry && (
            <Button
              size="small"
              className="mpr-view__notice-retry"
              icon={<ReloadOutlined aria-hidden />}
              loading={maskPressing}
              aria-describedby={maskMessageId}
              onClick={retryMask}
              onFocus={() => {
                retryHadFocus.current = true;
              }}
              onBlur={(event) => {
                if (event.relatedTarget || event.currentTarget.isConnected) {
                  retryHadFocus.current = false;
                }
              }}
            >
              {t('common.retry')}
            </Button>
          )}
        </div>
      )}

      <div className="mpr-view__grid" ref={containerRef}>
        {MPR_ORIENTATIONS.map((o) => (
          <div
            key={o}
            className={`mpr-view__cell mpr-view__cell--${o}${active === o ? ' mpr-view__cell--active' : ''}`}
            onPointerDownCapture={() => setActive(o)}
            onFocusCapture={() => setActive(o)}
          >
            <div
              ref={refs[o]}
              className="mpr-view__viewport"
              data-testid={`mpr-${o}`}
              data-active={active === o}
              role="img"
              tabIndex={0}
              aria-label={t(`viewer.mpr.views.${o}`)}
              onKeyDown={onViewportKey(o)}
              onContextMenu={(e) => e.preventDefault()}
            />
            <span className={`mpr-view__label mpr-view__label--${o}`} aria-hidden>
              <span className="mpr-view__label-long">{t(`viewer.mpr.views.${o}`)}</span>
              <span className="mpr-view__label-short">{t(`viewer.mpr.viewsShort.${o}`)}</span>
            </span>
            {o === 'axial' && (
              <div className="mpr-view__hud">
                <span className="mpr-view__hud-line" data-testid="mpr-window">
                  {ctWindow &&
                    t('viewer.mpr.window', {
                      width: Math.round(ctWindow.width),
                      center: Math.round(ctWindow.center),
                    })}
                </span>
                <span className="mpr-view__hud-line" data-testid="mpr-crosshair" aria-live="polite">
                  {ready &&
                    crosshair &&
                    t('viewer.mpr.crosshairAt', {
                      point: formatPoint(crosshair, i18n.language),
                    })}
                </span>
              </div>
            )}
          </div>
        ))}

        {status === 'loading' && !retried && (
          <div className="mpr-view__status" role="status">
            <Spin />
            <span>{t(hounsfield ? 'viewer.mpr.loading' : 'viewer.mpr.loadingVolume')}</span>
          </div>
        )}
        {ready && overlayLoading && (
          <div className="mpr-view__badge" role="status">
            <Spin size="small" /> {t('viewer.mpr.overlayLoading')}
          </div>
        )}
        {volumeBlockShown && (
          <div
            className={`mpr-view__status${volumeFailed ? ' mpr-view__status--error' : ''}`}
            role="alert"
          >
            {volumeFailed ? <WarningOutlined /> : <Spin />}
            <span key={volumeFailed ? 'error' : 'loading'} id={volumeMessageId}>
              {volumeFailed
                ? t(hounsfield ? 'viewer.mpr.loadError' : 'viewer.mpr.loadErrorVolume')
                : t(hounsfield ? 'viewer.mpr.loading' : 'viewer.mpr.loadingVolume')}
            </span>
            <Button
              size="small"
              icon={<ReloadOutlined aria-hidden />}
              loading={!volumeFailed}
              aria-describedby={volumeMessageId}
              onClick={retry}
              onFocus={() => {
                retryHadFocus.current = true;
              }}
              onBlur={(event) => {
                if (event.relatedTarget || event.currentTarget.isConnected) {
                  retryHadFocus.current = false;
                }
              }}
            >
              {t('common.retry')}
            </Button>
          </div>
        )}
        {status === 'unsupported' && (
          <div className="mpr-view__status mpr-view__status--error" role="alert">
            <WarningOutlined />
            <span>{t('viewer.webglRequired')}</span>
          </div>
        )}
      </div>
      <Typography.Text className="viewer-page__hint">
        {(MPR_ANNOTATION_TOOLS as readonly string[]).includes(effectiveTool)
          ? t('viewer.mpr.measureHint')
          : t('viewer.mpr.hint')}
      </Typography.Text>
    </div>
  );
}

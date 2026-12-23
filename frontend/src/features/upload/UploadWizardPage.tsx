import {
  BlockOutlined,
  CloudUploadOutlined,
  DeleteOutlined,
  ExperimentOutlined,
  EyeOutlined,
  FileImageOutlined,
  FolderOpenOutlined,
  InboxOutlined,
} from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import {
  Alert,
  App,
  Button,
  Card,
  Form,
  Grid,
  Progress,
  Result,
  Segmented,
  Select,
  Space,
  Spin,
  Steps,
  Tag,
  Typography,
  Upload,
} from 'antd';
import { useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router';
import { patientsApi, studiesApi } from '@/api/endpoints';
import { queryKeys } from '@/api/queryKeys';
import { isVolumeInput, type InputType, type PatientDto, type Uuid } from '@/api/types';
import { useModels, useRunPrediction } from '@/features/ai/hooks';
import { sameUserSignal } from '@/features/auth/sameUser';
import { DEFAULT_THRESHOLD, isSegmentationModel } from '@/features/ai/findings';
import { PausedNote } from '@/features/workers/PausedNote';
import { ProblemBody } from '@/shared/components/ProblemBody';
import { ProblemAlert } from '@/shared/components/ProblemAlert';
import { formatBytes as formatSize, formatNumber } from '@/shared/lib/format';
import { useProblemToast } from '@/shared/lib/useProblemToast';
import { CasePicker } from './CasePicker';
import {
  MAX_FOLDER_FILES,
  MIN_FOLDER_SLICES,
  readDicomFolder,
  sizeComparedWith,
  type DicomFolder,
  type FolderProblem,
} from './dicomFolder';
import { uploadFailureParts } from './uploadFailure';
import {
  ACCEPT_ATTRIBUTE,
  checkSliceSpacing,
  checkUploadFile,
  formatBytes,
  isZipFile,
  MAX_UPLOAD_BYTES,
  type SpacingValues,
  type UploadFileSpec,
  type UploadKind,
  type ZipContent,
} from './fileValidation';
import {
  useUploadFlow,
  type StartUploadInput,
  type UploadFailure,
  type UploadPhase,
} from './useUploadFlow';
import { StepCaseCode, StepFileName, StepFolderName } from './StepTexts';
import { ZipContentFields } from './ZipContentFields';

/**
 * Modality hints offered per kind of file. The worker reads the real modality from DICOM headers;
 * an image stack is always stored as `OT` (other), so that is its only option.
 */
function modalityOptions(kind: UploadKind, zip: ZipContent | null): readonly string[] {
  if (kind === 'volume') return zip === 'imageStack' ? ['OT'] : ['CT', 'MR'];
  return ['CR', 'DX'];
}
/** The alert under the drop zone, which the drop zone's button points to. */
const NOTICE_ID = 'upload-folder-notice';
const BODY_PARTS = ['CHEST', 'ABDOMEN', 'SKULL', 'EXTREMITY', 'OTHER'];

const PHASE_PERCENT: Record<UploadPhase, number> = {
  idle: 0,
  preparing: 0, // real progress
  initializing: 5,
  uploading: 0, // real progress
  completing: 100,
  processing: 0, // real progress
  done: 100,
  failed: 100,
};

interface PickedFile {
  file: File;
  spec: UploadFileSpec;
  zip: boolean;
}

type UploadMode = 'file' | 'folder';

/** What sits under the drop zone: why a pick was refused, or where a dropped folder belongs. */
type FolderNotice =
  | { type: 'error'; problem: FolderProblem | 'readFailed'; count?: number; bytes?: number }
  | { type: 'info' };

/** Whether a drop holds a folder, which a drop zone for one file cannot take. */
function dropHasFolder(dataTransfer: DataTransfer | null): boolean {
  const items = Array.from(dataTransfer?.items ?? []);
  return items.some((item) => item.webkitGetAsEntry?.()?.isDirectory === true);
}

function noticeText(notice: FolderNotice, t: TFunction, language: string): string {
  if (notice.type === 'info') return t('upload.folder.useFolderMode');
  const key = `upload.folder.errors.${notice.problem}` as const;
  switch (notice.problem) {
    case 'tooFewSlices':
      return t(key, {
        files: formatNumber(notice.count ?? 0, language),
        min: formatNumber(MIN_FOLDER_SLICES, language),
      });
    case 'tooMany':
      return t(key, {
        files: formatNumber(notice.count ?? 0, language),
        max: formatNumber(MAX_FOLDER_FILES, language),
      });
    case 'tooLarge':
      return t(key, {
        size: sizeComparedWith(notice.bytes ?? 0, MAX_UPLOAD_BYTES.volume, language),
        max: formatSize(MAX_UPLOAD_BYTES.volume, language),
      });
    default:
      return t(key);
  }
}

export default function UploadWizardPage() {
  const { t, i18n } = useTranslation();
  const { message } = App.useApp();
  const [params] = useSearchParams();
  const preselectedId = params.get('caseId');
  // The steps lie side by side only where the side menu is open; below that they stack.
  const breakpoints = Grid.useBreakpoint();
  const wide = breakpoints.lg === true;
  // Below 576 px the switch fills the card.
  const narrow = breakpoints.sm === false;

  const [step, setStep] = useState(0);
  const [picked, setPicked] = useState<PatientDto | null>(null);
  const [file, setFile] = useState<PickedFile | null>(null);
  const [mode, setMode] = useState<UploadMode>('file');
  const [folder, setFolder] = useState<DicomFolder | null>(null);
  const [notice, setNotice] = useState<FolderNotice | null>(null);
  const [reading, setReading] = useState(false);
  const [zipContent, setZipContent] = useState<ZipContent>('dicomSeries');
  const [modality, setModality] = useState('CR');
  const [bodyPart, setBodyPart] = useState('CHEST');
  const [request, setRequest] = useState<StartUploadInput | null>(null);
  const [spacingForm] = Form.useForm<SpacingValues>();
  const flow = useUploadFlow();

  // `?caseId=` preselects a case (e.g. coming from the case page).
  const preselected = useQuery({
    queryKey: queryKeys.patients.detail(preselectedId ?? ''),
    queryFn: () => patientsApi.get(preselectedId ?? ''),
    enabled: !!preselectedId,
  });
  const patient = picked ?? preselected.data ?? null;

  const zip = file?.zip ? zipContent : null;
  const modalities = modalityOptions(file || folder ? (file?.spec.kind ?? 'volume') : 'image', zip);

  const applyModalities = (kind: UploadKind, zipChoice: ZipContent | null) => {
    const options = modalityOptions(kind, zipChoice);
    if (!options.includes(modality)) setModality(options[0] ?? modality);
  };

  // A reading that is no longer wanted (the mode changed, the page closed) is stopped and its
  // result is dropped.
  const readAbort = useRef<AbortController | null>(null);
  const stopReading = () => {
    readAbort.current?.abort();
    readAbort.current = null;
    setReading(false);
  };
  useEffect(() => () => readAbort.current?.abort(), []);

  const beforeUpload = (candidate: File) => {
    setNotice(null);
    const check = checkUploadFile(candidate);
    if (check.ok) {
      const isZip = isZipFile(candidate.name);
      setFile({ file: candidate, spec: check.spec, zip: isZip });
      applyModalities(check.spec.kind, isZip ? zipContent : null);
      if (check.spec.kind === 'volume' && bodyPart === 'CHEST') setBodyPart('ABDOMEN');
    } else if (check.problem === 'type') {
      void message.error(t('upload.invalidType'));
    } else if (check.problem === 'size') {
      void message.error(t(check.kind === 'volume' ? 'upload.tooLargeVolume' : 'upload.tooLarge'));
    } else {
      void message.error(t('upload.empty'));
    }
    return Upload.LIST_IGNORE; // never let antd upload by itself
  };

  // Only the first file of a batch starts the reading, and a pick made while one is running is
  // ignored; the component calls this once per file.
  const beforeFolderUpload = (candidate: File, batch: File[]) => {
    if (candidate === batch[0] && !readAbort.current) void readFolder(batch);
    return Upload.LIST_IGNORE;
  };

  const readFolder = async (batch: File[]) => {
    const reader = new AbortController();
    readAbort.current = reader;
    setNotice(null);
    setFolder(null);
    setReading(true);
    try {
      const read = await readDicomFolder(batch, reader.signal);
      if (reader.signal.aborted) return;
      if (read.ok) {
        setFolder(read.folder);
        applyModalities('volume', null);
        if (bodyPart === 'CHEST') setBodyPart('ABDOMEN');
      } else {
        setNotice({ type: 'error', ...read });
      }
    } catch {
      if (reader.signal.aborted) return;
      setNotice({ type: 'error', problem: 'readFailed' });
    } finally {
      if (readAbort.current === reader) {
        readAbort.current = null;
        setReading(false);
      }
    }
  };

  const changeMode = (next: UploadMode) => {
    stopReading();
    setMode(next);
    setFile(null);
    setFolder(null);
    setNotice(null);
  };

  const changeZipContent = (next: ZipContent) => {
    setZipContent(next);
    applyModalities('volume', next);
  };

  const run = (input: StartUploadInput) => {
    setRequest(input);
    setStep(2);
    void flow.start(input);
  };

  const startUpload = async () => {
    if (!patient) return;
    if (folder) {
      run({ patientId: patient.id, folder, modalityHint: modality, bodyPartHint: bodyPart });
      return;
    }
    if (!file) return;
    let sliceSpacingMm: StartUploadInput['sliceSpacingMm'];
    if (zip === 'imageStack') {
      const values = await spacingForm.validateFields().catch(() => null);
      if (!values) return;
      const check = checkSliceSpacing([values.x ?? null, values.y ?? null, values.z ?? null]);
      if (!check.ok) return; // the field validators already show why
      sliceSpacingMm = check.spacing ?? undefined;
    }
    run({
      patientId: patient.id,
      file: file.file,
      modalityHint: modality,
      bodyPartHint: bodyPart,
      ...(zip ? { zipContent: zip } : {}),
      ...(sliceSpacingMm ? { sliceSpacingMm } : {}),
    });
  };

  const retry = () => {
    if (request) run(request);
  };

  const dropZone = useRef<HTMLDivElement>(null);
  const focusDropZone = useRef(false);
  const restart = () => {
    stopReading();
    flow.reset();
    setFile(null);
    setFolder(null);
    setNotice(null);
    setStep(1);
    focusDropZone.current = true;
  };
  // Starting again from the failed or finished step: the keyboard continues at the file choice.
  useEffect(() => {
    if (step !== 1 || !focusDropZone.current) return;
    focusDropZone.current = false;
    dropZone.current?.querySelector<HTMLElement>('.ant-upload-btn')?.focus();
  }, [step]);

  // The drop zone's button points to the message under it, so that the next focus repeats it.
  useEffect(() => {
    const button = dropZone.current?.querySelector<HTMLElement>('.ant-upload-btn');
    if (!button) return;
    if (notice) button.setAttribute('aria-describedby', NOTICE_ID);
    else button.removeAttribute('aria-describedby');
  }, [notice, mode, step]);

  const cancel = () => {
    flow.cancel();
    setStep(1);
  };

  return (
    <div className="page page--narrow">
      <Typography.Title level={3}>{t('upload.title')}</Typography.Title>
      <Steps
        className="upload-steps"
        current={step}
        responsive={false}
        orientation={wide ? 'horizontal' : 'vertical'}
        style={{ marginBottom: 24 }}
        items={[
          {
            title: t('upload.steps.case'),
            content: patient && <StepCaseCode code={patient.code} />,
          },
          {
            title: t('upload.steps.file'),
            content: folder ? (
              <StepFolderName name={folder.name} />
            ) : (
              file && <StepFileName name={file.file.name} />
            ),
          },
          { title: t('upload.steps.process') },
        ]}
      />

      <Card>
        {step === 0 && (
          <>
            <CasePicker value={patient} onChange={setPicked} />
            {patient && (
              <Alert
                style={{ marginTop: 16 }}
                type="info"
                showIcon
                title={`${t('upload.selectedCase')}: ${patient.code}`}
              />
            )}
            <div className="wizard-actions">
              <Button type="primary" disabled={!patient} onClick={() => setStep(1)}>
                {t('common.next')}
              </Button>
            </div>
          </>
        )}

        {step === 1 && (
          <>
            <Segmented<UploadMode>
              className="upload-mode"
              aria-label={t('upload.folder.mode.label')}
              block={narrow}
              size={narrow ? 'large' : 'middle'}
              value={mode}
              onChange={changeMode}
              options={[
                { value: 'file', label: t('upload.folder.mode.file') },
                { value: 'folder', label: t('upload.folder.mode.folder') },
              ]}
            />
            <div
              ref={dropZone}
              onDropCapture={(event) => {
                if (mode !== 'file' || !dropHasFolder(event.dataTransfer)) return;
                event.preventDefault();
                event.stopPropagation();
                setNotice({ type: 'info' });
              }}
            >
              {mode === 'folder' ? (
                <Upload.Dragger
                  className="upload-folder-drop"
                  directory
                  multiple
                  showUploadList={false}
                  beforeUpload={beforeFolderUpload}
                >
                  <p className="ant-upload-drag-icon">
                    <InboxOutlined />
                  </p>
                  <p className="ant-upload-text">{t('upload.folder.dropTitle')}</p>
                  {reading ? (
                    <div className="ant-upload-hint" role="status">
                      <Spin size="small" /> {t('upload.folder.reading')}
                    </div>
                  ) : (
                    <p className="ant-upload-hint">
                      {t('upload.folder.dropHint', {
                        maxFiles: formatNumber(MAX_FOLDER_FILES, i18n.language),
                        maxSize: formatSize(MAX_UPLOAD_BYTES.volume, i18n.language),
                      })}
                    </p>
                  )}
                </Upload.Dragger>
              ) : (
                <Upload.Dragger
                  accept={ACCEPT_ATTRIBUTE}
                  multiple={false}
                  maxCount={1}
                  showUploadList={false}
                  beforeUpload={beforeUpload}
                >
                  <p className="ant-upload-drag-icon">
                    <InboxOutlined />
                  </p>
                  <p className="ant-upload-text">{t('upload.dropTitle')}</p>
                  <p className="ant-upload-hint">{t('upload.dropHint')}</p>
                </Upload.Dragger>
              )}
            </div>

            {notice && (
              <Alert
                id={NOTICE_ID}
                className="upload-folder-alert"
                type={notice.type === 'info' ? 'info' : 'error'}
                showIcon
                title={noticeText(notice, t, i18n.language)}
              />
            )}

            {file && (
              <div className="picked-file" data-testid="picked-file">
                {file.spec.kind === 'volume' ? <BlockOutlined /> : <FileImageOutlined />}
                <span className="picked-file__name">{file.file.name}</span>
                <Tag color={file.spec.kind === 'volume' ? 'geekblue' : undefined}>
                  {t(
                    zip === 'imageStack' ? 'upload.kinds.stack' : `upload.kinds.${file.spec.kind}`,
                  )}
                </Tag>
                <Tag>{formatBytes(file.file.size)}</Tag>
                <Button
                  size="small"
                  type="text"
                  icon={<DeleteOutlined />}
                  aria-label={t('upload.removeFile')}
                  onClick={() => setFile(null)}
                />
              </div>
            )}

            {folder && (
              <div aria-live="polite">
                <div className="picked-file" data-testid="picked-folder">
                  <FolderOpenOutlined />
                  <span className="picked-file__name">{folder.name}</span>
                  <Tag color="geekblue">{t('upload.folder.kind')}</Tag>
                  <Tag>
                    {t('upload.folder.files', {
                      files: formatNumber(folder.dicom.length, i18n.language),
                    })}
                  </Tag>
                  <Tag>{formatBytes(folder.zipBytes)}</Tag>
                  <Button
                    size="small"
                    type="text"
                    icon={<DeleteOutlined />}
                    aria-label={t('upload.removeFile')}
                    onClick={() => {
                      setFolder(null);
                      dropZone.current?.querySelector<HTMLElement>('.ant-upload-btn')?.focus();
                    }}
                  />
                </div>
                {folder.other > 0 && (
                  <Typography.Text type="secondary" className="upload-folder-left-out">
                    {t('upload.folder.leftOut', {
                      others: formatNumber(folder.other, i18n.language),
                    })}
                  </Typography.Text>
                )}
              </div>
            )}

            {file?.zip && (
              <ZipContentFields value={zipContent} onChange={changeZipContent} form={spacingForm} />
            )}

            <Form layout="inline" className="stack-form" style={{ marginTop: 16 }}>
              <Form.Item label={t('upload.modality')}>
                <Select
                  aria-label={t('upload.modality')}
                  value={modality}
                  onChange={setModality}
                  options={modalities.map((m) => ({ value: m, label: m }))}
                  style={{ width: 100 }}
                />
              </Form.Item>
              <Form.Item label={t('upload.bodyPart')}>
                <Select
                  aria-label={t('upload.bodyPart')}
                  value={bodyPart}
                  onChange={setBodyPart}
                  options={BODY_PARTS.map((b) => ({ value: b, label: b }))}
                  style={{ width: 140 }}
                />
              </Form.Item>
            </Form>

            <div className="wizard-actions">
              <Button onClick={() => setStep(0)}>{t('common.back')}</Button>
              <Button
                type="primary"
                icon={<CloudUploadOutlined />}
                disabled={(!file && !folder) || !patient}
                onClick={() => void startUpload()}
              >
                {t('upload.start')}
              </Button>
            </div>
          </>
        )}

        {step === 2 && (
          <ProcessStep
            flow={flow}
            patientId={patient?.id ?? null}
            onRestart={restart}
            onRetry={retry}
            onCancel={cancel}
          />
        )}
      </Card>
    </div>
  );
}

type Flow = ReturnType<typeof useUploadFlow>;

interface ProcessStepProps {
  flow: Flow;
  patientId: Uuid | null;
  onRestart: () => void;
  onRetry: () => void;
  onCancel: () => void;
}

/** Message key of the processing phase: what the server does depends on what was sent. */
function processingKey(flow: Flow) {
  if (flow.kind === 'dicom') return 'processingDicom' as const;
  if (flow.kind === 'volume') {
    return flow.zipContent === 'imageStack'
      ? ('processingStack' as const)
      : ('processingVolume' as const);
  }
  return 'processing' as const;
}

function doneKey(inputType: InputType | null, kind: UploadKind) {
  if (inputType === 'IMAGE_STACK') return 'doneStack' as const;
  if (isVolumeInput(inputType) || (!inputType && kind === 'volume')) return 'doneVolume' as const;
  return 'done' as const;
}

function ProcessStep({ flow, patientId, onRestart, onRetry, onCancel }: ProcessStepProps) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();

  if (flow.phase === 'done' && flow.studyId) {
    return (
      <Result
        status="success"
        title={t(`upload.phases.${doneKey(flow.inputType, flow.kind)}`)}
        subTitle={t('upload.doneSubtitle')}
        extra={
          <div className="inline-column">
            <div className="inline-row inline-row--center">
              <Button
                type="primary"
                icon={<EyeOutlined />}
                onClick={() => void navigate(`/studies/${flow.studyId}`)}
              >
                {t('upload.openViewer')}
              </Button>
              <RunAiButton studyId={flow.studyId} inputType={flow.inputType} />
            </div>
            <div className="inline-row inline-row--center">
              <Button type="link" onClick={onRestart}>
                {t('upload.another')}
              </Button>
              {patientId && (
                <Button type="link" onClick={() => void navigate(`/cases/${patientId}`)}>
                  {t('caseDetail.backToList')}
                </Button>
              )}
            </div>
          </div>
        }
      />
    );
  }

  if (flow.phase === 'failed') {
    const parts =
      flow.failure?.kind === 'processing'
        ? uploadFailureParts(t, i18n.language, {
            error: flow.failure.detail,
            errorReason: flow.failure.reason,
          })
        : null;
    // A known reason is read before the button that does what it says. The same file would fail
    // again, so the only way on is another file. A file of a folder that cannot be read fails
    // the same way until the folder is chosen again.
    if (flow.failure && (parts?.text || flow.failure.kind === 'folder')) {
      return (
        <Result
          status="error"
          title={t('upload.phases.failed')}
          extra={
            <div className="inline-column upload-failure">
              <FailureAlert failure={flow.failure} kind={flow.kind} parts={parts} />
              <Button type="primary" className="upload-failure__choose" onClick={onRestart}>
                {t(
                  flow.source === 'folder' ? 'upload.chooseAnotherFolder' : 'upload.chooseAnother',
                )}
              </Button>
            </div>
          }
        />
      );
    }
    return (
      <Result
        status="error"
        title={t('upload.phases.failed')}
        extra={[
          <Button key="retry" type="primary" onClick={onRetry}>
            {t('upload.tryAgain')}
          </Button>,
          <Button key="back" onClick={onRestart}>
            {t('common.back')}
          </Button>,
        ]}
      >
        {flow.failure && <FailureAlert failure={flow.failure} kind={flow.kind} parts={parts} />}
      </Result>
    );
  }

  const processing = flow.phase === 'processing';
  const preparing = flow.phase === 'preparing';
  const percent =
    flow.phase === 'uploading'
      ? flow.percent
      : preparing
        ? Math.floor(((flow.prepared?.done ?? 0) / Math.max(flow.prepared?.total ?? 1, 1)) * 100)
        : processing
          ? Math.round(flow.processingPercent)
          : PHASE_PERCENT[flow.phase];
  const phaseKey =
    flow.phase === 'idle' ? 'initializing' : processing ? processingKey(flow) : flow.phase;
  const cancellable = preparing || flow.phase === 'initializing' || flow.phase === 'uploading';

  return (
    <div className="process-step" data-testid="process-step">
      <Spin />
      <Typography.Paragraph style={{ marginTop: 12 }}>
        {t(`upload.phases.${phaseKey}`)}
      </Typography.Paragraph>
      <Progress
        percent={percent}
        status={processing ? 'active' : 'normal'}
        aria-label={t(
          processing
            ? 'upload.processingLabel'
            : preparing
              ? 'upload.folder.packingLabel'
              : 'upload.progressLabel',
        )}
      />
      {preparing && flow.prepared && (
        <Typography.Text type="secondary" data-testid="packed-progress">
          {t('upload.folder.packed', {
            done: formatNumber(flow.prepared.done, i18n.language),
            total: formatNumber(flow.prepared.total, i18n.language),
          })}
        </Typography.Text>
      )}
      {flow.phase === 'uploading' && flow.parts && (
        <Typography.Text type="secondary" aria-live="polite" data-testid="parts-progress">
          {t('upload.partsProgress', { done: flow.parts.done, total: flow.parts.total })}
        </Typography.Text>
      )}
      <PausedNote
        queue="ingest"
        waiting={processing && flow.uploadStatus === 'UPLOADED' && flow.kind !== 'image'}
      />
      {flow.uploadStatus && <Tag>{t(`upload.status.${flow.uploadStatus}`)}</Tag>}
      {cancellable && (
        <div className="process-step__actions">
          <Button onClick={onCancel}>{t('upload.cancel')}</Button>
        </div>
      )}
    </div>
  );
}

const TIMEOUT_KEYS = {
  image: 'upload.errors.timeout',
  dicom: 'upload.errors.timeoutDicom',
  volume: 'upload.errors.timeoutVolume',
} as const satisfies Record<UploadKind, string>;

/** The alert sits under the title of the result: as wide as the card, up to a readable line. */
const FAILURE_STYLE = {
  marginTop: 16,
  marginInline: 'auto',
  width: '100%',
  maxWidth: 560,
  textAlign: 'start',
} as const;

function FailureAlert({
  failure,
  kind,
  parts,
}: {
  failure: UploadFailure;
  kind: UploadKind;
  /** What to say for a refused file; null for every other failure. */
  parts: { text: string | null; detail: string | null } | null;
}) {
  const { t } = useTranslation();
  switch (failure.kind) {
    case 'request':
      return <ProblemAlert error={failure.error} style={FAILURE_STYLE} />;
    case 'part':
      return (
        <Alert
          type="error"
          showIcon
          style={FAILURE_STYLE}
          title={
            failure.status === null
              ? t('upload.errors.partNetwork', { part: failure.partNumber })
              : t('upload.errors.partStatus', { part: failure.partNumber, status: failure.status })
          }
        />
      );
    case 'processing': {
      const text = parts?.text ?? null;
      const detail = parts ? parts.detail : failure.detail;
      return (
        <Alert
          type="error"
          showIcon
          style={FAILURE_STYLE}
          title={text ?? t('upload.errors.processing')}
          description={detail ? <ProblemBody detail={detail} fields={[]} /> : undefined}
        />
      );
    }
    case 'timeout':
      return <Alert type="error" showIcon style={FAILURE_STYLE} title={t(TIMEOUT_KEYS[kind])} />;
    case 'folder':
      return (
        <Alert
          type="error"
          showIcon
          style={FAILURE_STYLE}
          title={t('upload.folder.errors.readFailed')}
        />
      );
    case 'invalidResponse':
      return (
        <Alert
          type="error"
          showIcon
          style={FAILURE_STYLE}
          title={t('upload.errors.invalidResponse')}
        />
      );
  }
}

/** Starts an AI run on the first series of the new study, then opens the viewer on it. */
function RunAiButton({ studyId, inputType }: { studyId: Uuid; inputType: InputType | null }) {
  const { t } = useTranslation();
  const { message } = App.useApp();
  const showProblem = useProblemToast();
  const navigate = useNavigate();
  const models = useModels(inputType ?? 'IMAGE_2D');
  const run = useRunPrediction();
  const [modelCode, setModelCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const effectiveModel = modelCode ?? models.data?.[0]?.code ?? null;
  const selected = models.data?.find((m) => m.code === effectiveModel);

  if (models.data?.length === 0) {
    return <Typography.Text type="secondary">{t('ai.noModels')}</Typography.Text>;
  }

  const onRun = async () => {
    if (!effectiveModel) return;
    // The run is made for the user who clicked: once the tab holds someone else, it stops
    // quietly.
    const { signal, release } = sameUserSignal();
    setBusy(true);
    try {
      const study = await studiesApi.get(studyId);
      signal.throwIfAborted();
      const seriesId = study.series[0]?.id;
      if (!seriesId) {
        void message.error(t('viewer.noSeries'));
        setBusy(false);
        return;
      }
      const res = await run.mutateAsync({
        studyId,
        seriesId,
        modelCode: effectiveModel,
        params: isSegmentationModel(selected) ? {} : { threshold: DEFAULT_THRESHOLD },
      });
      signal.throwIfAborted();
      await navigate(`/studies/${studyId}?job=${res.jobId}`);
    } catch (e) {
      if (!signal.aborted) showProblem(e);
      setBusy(false);
    } finally {
      release();
    }
  };

  return (
    <Space.Compact className="run-ai">
      <Select
        aria-label={t('upload.chooseModel')}
        className="run-ai__model"
        loading={models.isPending}
        value={effectiveModel ?? undefined}
        onChange={setModelCode}
        options={(models.data ?? []).map((m) => ({ value: m.code, label: m.name }))}
      />
      <Button
        icon={<ExperimentOutlined />}
        loading={busy}
        disabled={!effectiveModel}
        onClick={() => void onRun()}
      >
        {t('upload.runAi')}
      </Button>
    </Space.Compact>
  );
}

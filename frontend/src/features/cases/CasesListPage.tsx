import { PlusOutlined } from '@ant-design/icons';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { App, Button, Input, Table, Typography, type InputRef } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { patientsApi } from '@/api/endpoints';
import { queryKeys } from '@/api/queryKeys';
import type { PatientDto } from '@/api/types';
import { useCan } from '@/features/auth/permissions';
import { PresignedThumbnail } from '@/shared/components/PresignedThumbnail';
import { ProblemAlert } from '@/shared/components/ProblemAlert';
import { formatDateTime } from '@/shared/lib/format';
import { useRefreshBudget } from '@/features/viewer/lib/useRefreshBudget';
import { useMediaQuery } from '@/shared/lib/useMediaQuery';
import { CaseCode } from './CaseCode';
import { CasesEmpty } from './CasesEmpty';
import { CasesSkeleton } from './CasesSkeleton';
import { LastAiRunCell } from './LastAiRunCell';
import { NewCaseModal } from './NewCaseModal';

const DEFAULT_PAGE_SIZE = 10;

/** The longest search text the server accepts (GET /patients?q=). */
const SEARCH_MAX = 100;

/** From this width the note has a column of its own; below it the note sits under the code. */
const WIDE = '(min-width: 1200px)';
/** At this width and below every row is a stacked block. */
const STACKED = '(max-width: 800px)';

function positiveInt(value: string | null, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export default function CasesListPage() {
  const { t, i18n } = useTranslation();
  const { message } = App.useApp();
  const navigate = useNavigate();
  const can = useCan();
  const [params, setParams] = useSearchParams();
  const [creating, setCreating] = useState(false);

  // URL is the source of truth so back/forward and reload keep the search + page.
  const q = (params.get('q') ?? '').slice(0, SEARCH_MAX);
  const page = positiveInt(params.get('page'), 1);
  const size = positiveInt(params.get('size'), DEFAULT_PAGE_SIZE);
  const query = { q, page: page - 1, size };

  const list = useQuery({
    queryKey: queryKeys.patients.list(query),
    queryFn: () => patientsApi.list(query),
    placeholderData: keepPreviousData,
  });

  const update = (next: Record<string, string | number | undefined>) => {
    const merged = new URLSearchParams(params);
    for (const [k, v] of Object.entries(next)) {
      if (v === undefined || v === '') merged.delete(k);
      else merged.set(k, String(v));
    }
    setParams(merged);
  };

  // The search box follows the address (back, forward, clear) and holds what is typed meanwhile.
  const searchRef = useRef<InputRef>(null);
  const [searchText, setSearchText] = useState(q);
  const [shownQ, setShownQ] = useState(q);
  if (shownQ !== q) {
    setShownQ(q);
    setSearchText(q);
  }

  // A picture link that expired is replaced by asking once for a fresh page of links.
  const wide = useMediaQuery(WIDE);
  const stacked = useMediaQuery(STACKED);
  const noteColumn = wide || stacked;
  // Between the two, the columns are narrower so that all of them fit beside the 64 px rail.
  const compact = !wide && !stacked;
  const refreshBudget = useRefreshBudget(1);
  const resetBudget = refreshBudget.reset;
  useEffect(() => resetBudget(), [resetBudget, q, page, size]);
  const refreshLinks = () => refreshBudget.spend(list.refetch);

  const labelled = (title: string) => (): Record<string, string> => ({ 'data-label': title });

  const columns: ColumnsType<PatientDto> = [
    {
      title: t('cases.columns.thumbnail'),
      key: 'thumbnail',
      width: compact ? 80 : 88,
      className: 'cases-table__thumb-col',
      render: (_, record) => (
        <PresignedThumbnail
          url={record.latestStudy?.thumbnailUrl}
          alt=""
          className="case-thumb"
          size={64}
          placeholder={
            record.latestStudy
              ? { modality: record.latestStudy.modality, bodyPart: record.latestStudy.bodyPart }
              : 'noStudy'
          }
          onError={refreshLinks}
        />
      ),
    },
    {
      title: t('cases.columns.code'),
      dataIndex: 'code',
      width: compact ? 156 : 160,
      render: (code: string, record) => (
        <>
          <Link
            to={`/cases/${record.id}`}
            title={code}
            className="cases-table__code"
            onClick={(e) => e.stopPropagation()}
          >
            <CaseCode code={code} />
          </Link>
          {!noteColumn && record.note && (
            <Typography.Text
              type="secondary"
              className="cases-table__note"
              ellipsis={{ tooltip: record.note }}
            >
              {record.note}
            </Typography.Text>
          )}
        </>
      ),
    },
    {
      title: t('cases.columns.birthYear'),
      dataIndex: 'birthYear',
      width: compact ? 64 : 80,
      onCell: labelled(t('cases.columns.birthYear')),
      render: (v: number | null) => v ?? t('common.none'),
    },
    {
      title: t('cases.columns.sex'),
      dataIndex: 'sex',
      width: compact ? 64 : 72,
      onCell: labelled(t('cases.columns.sex')),
      render: (v: PatientDto['sex']) => (v ? t(`cases.sex.${v}`) : t('common.none')),
    },
    {
      title: t('cases.columns.studies'),
      dataIndex: 'studyCount',
      width: compact ? 72 : 88,
      align: stacked ? undefined : 'right',
      onCell: labelled(t('cases.columns.studies')),
    },
    {
      title: t('cases.columns.createdAt'),
      dataIndex: 'createdAt',
      width: compact ? 120 : 150,
      onCell: labelled(t('cases.columns.createdAt')),
      render: (v: string) => formatDateTime(v, i18n.language),
    },
    {
      title: t('cases.columns.lastAi'),
      key: 'lastAi',
      width: compact ? 128 : 200,
      onCell: labelled(t('cases.columns.lastAi')),
      render: (_, record) => <LastAiRunCell run={record.lastAiRun} />,
    },
    ...(noteColumn
      ? [
          {
            title: t('cases.columns.note'),
            dataIndex: 'note',
            ellipsis: true,
            onCell: labelled(t('cases.columns.note')),
            render: (v: string | null) => (
              <span className="cases-table__clamp" title={v ?? undefined}>
                {v ?? ''}
              </span>
            ),
          },
        ]
      : []),
  ];

  const empty = !!list.data && list.data.content.length === 0 && !list.isError;
  // With no cases the empty state carries the same button, so the header does not repeat it.
  const noCases = empty && q === '';
  const clearSearch = () => {
    update({ q: undefined, page: undefined });
    searchRef.current?.focus();
  };

  return (
    <div className="page">
      <div className="page__header">
        <Typography.Title level={3} style={{ margin: 0 }}>
          {t('cases.title')}
        </Typography.Title>
        <div className="page__actions">
          <Input.Search
            ref={searchRef}
            allowClear
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            maxLength={SEARCH_MAX}
            placeholder={t('cases.searchPlaceholder')}
            onSearch={(value) => update({ q: value.trim(), page: undefined })}
            className="cases-search"
            aria-label={t('cases.searchPlaceholder')}
          />
          {can('createCase') && !noCases && (
            <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreating(true)}>
              {t('cases.newCase')}
            </Button>
          )}
        </div>
      </div>

      {list.isError && (
        <ProblemAlert
          error={list.error}
          onRetry={() => void list.refetch()}
          style={{ marginBottom: 16 }}
        />
      )}

      {list.isPending ? (
        <CasesSkeleton />
      ) : empty ? (
        <CasesEmpty
          search={q}
          canCreate={can('createCase')}
          onCreate={() => setCreating(true)}
          onClearSearch={clearSearch}
        />
      ) : (
        <Table<PatientDto>
          rowKey="id"
          className={[
            'cases-table',
            compact && 'cases-table--compact',
            list.isPlaceholderData && 'cases-table--reloading',
          ]
            .filter(Boolean)
            .join(' ')}
          tableLayout="fixed"
          columns={columns}
          dataSource={list.data?.content ?? []}
          loading={list.isFetching}
          locale={{ emptyText: ' ' }}
          onRow={(record) => ({
            onClick: () => void navigate(`/cases/${record.id}`),
            style: { cursor: 'pointer' },
          })}
          pagination={{
            current: page,
            pageSize: size,
            total: list.data?.totalElements ?? 0,
            showSizeChanger: true,
            pageSizeOptions: [10, 20, 50],
            showTotal: (total) => t('cases.total', { count: total }),
            onChange: (nextPage, nextSize) =>
              update({
                page: nextSize !== size ? undefined : nextPage,
                size: nextSize === DEFAULT_PAGE_SIZE ? undefined : nextSize,
              }),
          }}
        />
      )}

      <NewCaseModal
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={(patient) => {
          setCreating(false);
          void message.success(t('cases.created', { code: patient.code }));
          void navigate(`/cases/${patient.id}`);
        }}
      />
    </div>
  );
}

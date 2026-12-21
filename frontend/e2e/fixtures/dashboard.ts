/** A dashboard with a little of everything, so the cards, charts and tables are all drawn. */
export function dashboardBody(jobId: string, studyId: string) {
  const days = ['2026-11-23', '2026-11-24', '2026-11-25'];
  return {
    from: days[0],
    to: days[2],
    zone: 'Asia/Ho_Chi_Minh',
    totals: {
      cases: 12,
      studies: 15,
      studiesByInputType: { IMAGE_2D: 9, NIFTI: 6 },
      jobs: 1234,
      jobsByStatus: { DONE: 1200, FAILED: 4, QUEUED: 30 },
      reports: { draft: 2, final: 7 },
    },
    processing: {
      perModel: [
        {
          modelCode: 'cxr-multilabel',
          jobs: 1100,
          avgMs: 2150,
          p50Ms: 1800,
          p95Ms: 5400,
          avgInferenceMs: 640,
        },
        {
          modelCode: 'ct-totalseg',
          jobs: 134,
          avgMs: 95_000,
          p50Ms: 90_000,
          p95Ms: 130_000,
          avgInferenceMs: 71_000,
        },
      ],
    },
    review: { reviewed: 40, accepted: 30, edited: 5, rejected: 5, acceptanceRate: 0.75 },
    labels: [],
    daily: days.map((date, i) => ({ date, cases: i, jobs: i * 3, failedJobs: 0 })),
    recentJobs: [
      {
        jobId,
        studyId,
        modelCode: 'cxr-multilabel',
        status: 'DONE',
        queuedAt: '2026-11-25T08:10:00Z',
        finishedAt: '2026-11-25T08:10:03Z',
      },
    ],
  };
}

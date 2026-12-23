import { reportsApi } from '@/api/endpoints';
import type { ReportDto } from '@/api/types';
import { downloadBlob } from '@/shared/lib/format';

/** How long a preview's object URL stays valid (the new tab has loaded it long before). */
const PREVIEW_URL_TTL_MS = 60_000;

export function reportFileName(report: Pick<ReportDto, 'version' | 'studyId'>, draft: boolean) {
  return `report-${report.studyId.slice(0, 8)}-v${report.version}${draft ? '-draft' : ''}.pdf`;
}

/**
 * Draft preview: the endpoint needs the access token, so the PDF is fetched as a blob and opened
 * from an object URL in a new tab. When the browser blocks the tab, it is downloaded instead.
 * Resolves with how it was shown. Once `signal` aborts (the tab no longer holds the user who asked
 * for it) nothing is opened or downloaded and the promise rejects.
 */
export async function openPreviewPdf(
  report: ReportDto,
  signal: AbortSignal,
): Promise<'tab' | 'download'> {
  signal.throwIfAborted();
  const blob = await reportsApi.previewPdf(report.id);
  signal.throwIfAborted();
  const pdf =
    blob.type === 'application/pdf' ? blob : new Blob([blob], { type: 'application/pdf' });
  const url = URL.createObjectURL(pdf);
  if (!openInNewTab(url)) {
    URL.revokeObjectURL(url);
    downloadBlob(pdf, reportFileName(report, true));
    return 'download';
  }
  window.setTimeout(() => URL.revokeObjectURL(url), PREVIEW_URL_TTL_MS);
  return 'tab';
}

/**
 * Opens `url` in a new tab that cannot reach this page. False when the browser blocked the tab.
 * `noopener` is not passed to `window.open`, because it makes the call return `null` even when the
 * tab opened; the link is cut by clearing `opener` right away instead.
 */
export function openInNewTab(url: string): boolean {
  const tab = window.open(url, '_blank');
  if (!tab) return false;
  tab.opener = null;
  return true;
}

/** Signed PDF of a FINAL report: a presigned same-origin URL, downloaded or opened as is. */
export async function finalPdfUrl(report: ReportDto): Promise<string> {
  const { url } = await reportsApi.pdfLink(report.id);
  return url;
}

export function downloadUrl(url: string, fileName: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

import { useQuery } from '@tanstack/react-query';
import dayjs, { type Dayjs } from 'dayjs';
import { settingsApi } from '@/api/endpoints';
import { queryKeys } from '@/api/queryKeys';

/**
 * The calendar day (`YYYY-MM-DD`) it is at `at` in `zone`. The server counts days in its own zone
 * (`APP_ZONE`), so a browser in another zone must not take its own date as "today": between
 * midnight in Vietnam and midnight UTC, a browser in UTC is still on the previous day and its
 * default periods would leave out the newest entries.
 */
export function dayInZone(zone: string, at: Date = new Date()): string {
  // en-CA formats dates as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

/**
 * Today in the server's zone, as a local `Dayjs` of that date (only its date is meant to be used).
 * `ready` is false until the zone is known; if `GET /settings` fails, the browser's own date is
 * used instead.
 */
export function useAppToday(): { today: Dayjs; ready: boolean } {
  const settings = useQuery({
    queryKey: queryKeys.settings,
    queryFn: settingsApi.get,
    staleTime: Number.POSITIVE_INFINITY,
    retry: 1,
  });
  if (settings.data) return { today: dayjs(dayInZone(settings.data.zone)), ready: true };
  return { today: dayjs(), ready: settings.isError };
}

/** The server's time zone (`APP_ZONE`); the browser's own until it is known or if the call fails. */
export function useAppZone(): string {
  const settings = useQuery({
    queryKey: queryKeys.settings,
    queryFn: settingsApi.get,
    staleTime: Number.POSITIVE_INFINITY,
    retry: 1,
  });
  return settings.data?.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
}

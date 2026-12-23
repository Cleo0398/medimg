import { toAppError } from '@/api/problem';

/**
 * The fields a form knows among the field errors of a ProblemDetail, in the shape of Ant Design's
 * `form.setFields`. The server's sentences are English, so a field shows `message`, one line in
 * the language of the page; the sentences go above the form (`ProblemAlert`).
 */
export function serverFieldErrors<T extends string>(
  error: unknown,
  known: readonly T[],
  message: string,
): Array<{ name: T; errors: string[] }> {
  const names = new Set<T>();
  for (const { field } of toAppError(error).fieldErrors) {
    const name = known.find((k) => k === field);
    if (name) names.add(name);
  }
  return [...names].map((name) => ({ name, errors: [message] }));
}

/** True for a value that shows something: not null, not empty, not only spaces. */
export function hasText(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** Encode an opaque resource ID as one canonical URL path segment. */
export function pathSegment(value: string): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value === '.' ||
    value === '..' ||
    /[\/%\\\u0000-\u001f\u007f]/.test(value)
  )
    throw new Error('Invalid resource identifier')
  let encoded: string
  try {
    encoded = encodeURIComponent(value)
  } catch {
    throw new Error('Invalid resource identifier')
  }
  const expected = `/resource/${encoded}/item`
  if (new URL(expected, 'https://validation.invalid').pathname !== expected)
    throw new Error('Invalid resource identifier')
  return encoded
}

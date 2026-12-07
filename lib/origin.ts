/** Parse a bare HTTP(S) origin, permitting only an optional root slash. */
export function asOrigin(value: string): URL {
  if (!/^https?:\/\/[^/@?#\\\s]+\/?$/i.test(value) || !URL.canParse(value)) {
    throw new TypeError("Expected a bare HTTP(S) origin.");
  }
  return new URL(value);
}

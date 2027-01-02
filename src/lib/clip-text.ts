/**
 * The first `max` UTF-16 units of `s`, never ending on half a surrogate pair.
 *
 * A plain `slice` can keep an emoji's high half without its low half.
 * JSON.stringify writes that as a bare `\ud83d` escape, which Postgres refuses in
 * a jsonb column (the row is lost), Swift's JSONDecoder refuses in a push, and
 * Discord answers with a 400. Use this for any clip that ends up in one of them.
 */
export function clipText(s: string, max: number): string {
  if (s.length <= max) return s;
  const last = s.charCodeAt(max - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/**
 * A copy of a JSON value with every string well-formed (half a surrogate pair
 * becomes U+FFFD), for a value about to be written to a jsonb column. Text can
 * arrive already broken from a client, where no clip of ours could prevent it.
 */
export function wellFormedJson<T>(value: T): T {
  if (typeof value === "string") return value.toWellFormed() as T;
  if (Array.isArray(value)) return value.map((x) => wellFormedJson(x)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, x]) => [k, wellFormedJson(x)])) as T;
  }
  return value;
}

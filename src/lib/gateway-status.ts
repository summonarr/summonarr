// The statuses a reverse proxy or gateway answers with when the app behind it
// didn't (or took too long): 502 Bad Gateway, 503 Service Unavailable, 504
// Gateway Timeout. Pure and zero-import, so browser and server code share it.
// Whether such an answer is the app's own still depends on its body: callers
// pair this with "is it the route's JSON".
export const GATEWAY_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

/**
 * Marks the proxy's 503 for a session it could not check (the database did not
 * answer). That answer is JSON, so without the marker a job poller would take it
 * for the job's own.
 */
export const SESSION_UNAVAILABLE_HEADER = "X-Summonarr-Session-Unavailable";

export function isGatewayStatus(status: number): boolean {
  return GATEWAY_STATUSES.has(status);
}

/**
 * Request id for one /v1/turn call (Reports v2). Sent as a header so the
 * server's turn record and a bug report can be joined, and written into the
 * Turn.ok / Turn.error log line.
 */
import { randomUUID } from 'crypto';

export const REQUEST_ID_HEADER = 'X-Clippy-Request-Id';

export function newRequestId(): string {
  return randomUUID();
}

/** The reply with this request's id attached (an id the server already echoed is replaced by ours: same value). */
export function withRequestId<T extends object>(resp: T, id: string): T & { request_id: string } {
  return { ...resp, request_id: id };
}

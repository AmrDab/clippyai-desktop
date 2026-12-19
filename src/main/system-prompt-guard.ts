/**
 * system-prompt-guard.ts — input tools never touch an OS permission or
 * security prompt: only the user answers those. A Mac test showed the model
 * pressing "Don't Allow" in an Automation consent dialog (UserNotificationCenter);
 * it could as easily have pressed "Allow".
 *
 * Best effort: the caller looks up the foreground process (a failed lookup
 * never blocks), and a processName / app / title argument aimed at one of these
 * is refused with no lookup at all.
 *
 * Known gap, left out on purpose: System Settings / Windows Settings. Users
 * legitimately ask for settings changes there.
 */

const PROTECTED = new Set([
  // macOS
  'usernotificationcenter', 'securityagent', 'coreservicesuiagent', 'coreautha', 'coreauthd',
  'universalaccessauthwarn', 'loginwindow', 'login window',
  // Windows
  'consent', 'credentialuibroker', 'logonui',
]);

/** "Consent.exe", "SecurityAgent.app" and "securityagent" are the same process. */
function normalize(name: string): string {
  return name.trim().toLowerCase().replace(/\.(exe|app)$/, '');
}

/** The protected process `name` is, or null. */
export function protectedProcess(name: unknown): string | null {
  if (typeof name !== 'string' || !name) return null;
  const n = normalize(name);
  return PROTECTED.has(n) ? name.trim() : null;
}

/** A processName / app / title argument that names a protected process, or null. */
export function protectedProcessInArgs(params: Record<string, unknown>): string | null {
  for (const key of ['processName', 'app', 'title']) {
    const hit = protectedProcess(params[key]);
    if (hit) return hit;
  }
  return null;
}

export function systemPromptRefusal(proc: string): string {
  return `(error:SYSTEM_PROMPT) That is a system permission or security prompt (${proc}): only the user answers it. ` +
    'Tell them what it asks and wait; do not click, type or press keys in it.';
}

/** A foreground lookup shared by calls within `ttlMs` (a mouse_drag is many strokes). */
export function createForegroundCache(lookup: () => Promise<string | null>, ttlMs: number, now: () => number = () => Date.now()) {
  let at = -Infinity;
  let value: string | null = null;
  let inflight: Promise<string | null> | null = null;
  return async function foreground(): Promise<string | null> {
    if (now() - at < ttlMs) return value;
    if (!inflight) {
      inflight = lookup()
        .then((v) => { value = v; at = now(); return v; })
        .finally(() => { inflight = null; });
    }
    return inflight;
  };
}

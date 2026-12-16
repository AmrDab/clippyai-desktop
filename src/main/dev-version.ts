/**
 * dev-version.ts — dev-only server version override.
 * With CLIPPY_CF_VERSION set on an unpackaged run, requests to api.clippyai.app
 * carry Cloudflare's version-override header so a Worker version deployed at 0%
 * can be tested. A packaged build never sends it. Pure: callers pass app.isPackaged.
 */
const VERSION_RE = /^[0-9a-f-]{8,40}$/i;

export function devVersionHeaders(isPackaged: boolean, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const v = env.CLIPPY_CF_VERSION;
  if (isPackaged || !v || !VERSION_RE.test(v)) return {};
  return { 'Cloudflare-Workers-Version-Overrides': `clippyai-api="${v}"` };
}

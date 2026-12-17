/**
 * macOS entry for the clawdcursor vendor step. The real work (same runtime
 * bundle and launcher as Windows, darwin natives for arm64 and x64) lives in
 * scripts/vendor-clawdcursor.js, which `npm run vendor` runs on every platform.
 */
require('./vendor-clawdcursor.js').main('darwin');

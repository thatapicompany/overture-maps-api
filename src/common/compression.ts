import compression = require('compression');

/**
 * Compresses responses for clients that accept gzip, deflate or brotli.
 *
 * Large pages are the reason: a page of 25,000 places as GeoJSON is over
 * 32 MiB, which is more than some hosting platforms (Cloud Run among them)
 * will pass back to the client. Compressed, the same page is a fraction of
 * that. Small responses are left alone, where compressing costs more than it
 * saves.
 */
export const COMPRESSION_THRESHOLD_BYTES = 1024;

export function responseCompression() {
  return compression({ threshold: COMPRESSION_THRESHOLD_BYTES });
}

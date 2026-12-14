// Loopback authentication for mutating routes. The host injects a per-plugin
// secret into the service environment and the Dashboard proxy forwards it as
// `Authorization: Bearer <token>`; any other local process lacks it.
import { timingSafeEqual } from 'node:crypto';

export const SERVICE_TOKEN_ENV = 'BOTMUX_PLUGIN_CARD_ACTION_TOKEN';

/**
 * @param {string|undefined} header  the request's Authorization header
 * @param {string|undefined} expected  the host-injected token
 * @returns {'ok'|'not_configured'|'unauthorized'}
 */
export function checkBearer(header, expected) {
  if (!expected) return 'not_configured';
  const m = /^Bearer\s+(\S+)$/.exec(String(header ?? '').trim());
  if (!m) return 'unauthorized';
  const given = Buffer.from(m[1]);
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want) ? 'ok' : 'unauthorized';
}

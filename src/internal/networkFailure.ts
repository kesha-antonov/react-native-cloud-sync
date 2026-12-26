import { ErrorCode, isCloudSyncError } from '../errors'

/**
 * How the platforms and the libraries in use put it:
 *
 * - `fetch`: "Network request failed" (React Native), "Failed to fetch"
 *   (Chrome), "Load failed" (Safari), "fetch failed" (Expo)
 * - Google's sign-in: "NetworkError" on Android, on iOS the description of
 *   AppAuth's error, whose words are in the user's language but not its domain
 * - axios: "Network Error"; OkHttp: "Unable to resolve host", "Failed to connect to"
 */
const WORDING = new RegExp([
  'network',
  'offline',
  'timed? ?out',
  'service ?unavailable',
  'fail(ed|ure) to (fetch|connect)',
  '(fetch|load) failed',
  'connection (error|failed|lost|refused|reset|closed|abort)',
  'resolve host',
  'NSURLErrorDomain',
  // -5 is a connection error, -6 an answer from the server that is no answer.
  'org\\.openid\\.appauth\\.general Code=-[56]\\b',
].join('|'), 'i')

/**
 * Whether an error out of the app's own code says that the network is at fault.
 *
 * There is no common shape to go by. What is not recognised counts as anything
 * else that can go wrong, so this errs on the side of asking for a new sign-in.
 */
export function isNetworkFailure(e: unknown): boolean {
  if (isCloudSyncError(e)) return e.code === ErrorCode.NETWORK_UNAVAILABLE || e.code === ErrorCode.TIMEOUT
  if (e == null) return false
  const { code, message } = e as { code?: unknown; message?: unknown }
  return [code, message].some(text => typeof text === 'string' && WORDING.test(text))
}

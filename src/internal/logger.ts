import { getNativeModule } from './nativeModule'

/**
 * Has the native layer log what iCloud reports: that something has changed, for
 * which reason, and how many keys. Never a key or a value, which can be user
 * data and has no place in a device log. Off by default.
 */
export function setLogsEnabled(value: boolean): void {
  getNativeModule()?.setLogsEnabled(value)
}

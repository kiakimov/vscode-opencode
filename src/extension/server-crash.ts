/** A start failed for a reason that another attempt can outlast. */
export class RetryableStartupError extends Error {
  override readonly name: string = 'RetryableStartupError';
}

/** A window that closes, or a reconnect that takes over, ends a start without a failure. */
export const START_CANCELLED_MESSAGE = 'Server start was cancelled';

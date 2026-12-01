/**
 * Cross-tab payment submission lock.
 *
 * The Web Locks API (`navigator.locks`) is shared by every tab in the same
 * browser profile, so two tabs cannot both pass the "no pending payment"
 * check and send different payloads. jsdom does not implement it; tests
 * install the single-realm polyfill below. Production does not install that
 * polyfill: if the API is missing, submission is refused.
 */

export class PaymentTabLockError extends Error {
  readonly reason: 'unsupported' | 'busy';

  constructor(reason: 'unsupported' | 'busy') {
    super(
      reason === 'unsupported'
        ? 'This browser cannot coordinate payment submissions across tabs, so the payment was not sent.'
        : 'Another tab is already submitting a payment. Wait for it to finish before trying again.',
    );
    this.name = 'PaymentTabLockError';
    this.reason = reason;
  }
}

export async function withPaymentSubmissionLock<T>(
  userId: string,
  task: () => Promise<T>,
): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks) {
    throw new PaymentTabLockError('unsupported');
  }

  return locks.request(
    `bharde:payment-submission:${userId}`,
    { mode: 'exclusive', ifAvailable: true },
    async (lock) => {
      if (!lock) {
        throw new PaymentTabLockError('busy');
      }
      return task();
    },
  );
}

/**
 * Same-realm stand-in for Web Locks. Shared by every caller in this JavaScript
 * realm, which is how two mounted app trees coordinate in tests. It does not
 * cross real browser processes; production uses `navigator.locks` instead.
 */
export function installPaymentTabLockPolyfill(): void {
  if (typeof navigator === 'undefined') return;

  const queues = new Map<string, { held: boolean; waiters: Array<() => void> }>();
  const locks = {
    request(
      name: string,
      optionsOrCallback:
        | LockOptions
        | ((lock: Lock | null) => unknown),
      maybeCallback?: (lock: Lock | null) => unknown,
    ) {
      const options: LockOptions =
        typeof optionsOrCallback === 'function' ? {} : optionsOrCallback;
      const callback =
        typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
      if (!callback) {
        return Promise.reject(new TypeError('Web Lock callback is required.'));
      }

      let state = queues.get(name);
      if (!state) {
        state = { held: false, waiters: [] };
        queues.set(name, state);
      }
      const queue = state;

      return new Promise((resolve, reject) => {
        const start = () => {
          if (queue.held) {
            if (options.ifAvailable) {
              Promise.resolve()
                .then(() => callback(null))
                .then(resolve, reject);
              return;
            }
            queue.waiters.push(start);
            return;
          }
          queue.held = true;
          Promise.resolve()
            .then(() => callback({ name, mode: options.mode ?? 'exclusive' } as Lock))
            .then(resolve, reject)
            .finally(() => {
              queue.held = false;
              const next = queue.waiters.shift();
              if (next) next();
            });
        };
        start();
      });
    },
  };

  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: locks,
  });
}

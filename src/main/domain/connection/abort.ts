export class ConnectionOperationAbortedError extends Error {
  constructor(message = 'Connection operation aborted') {
    super(message);
    this.name = 'ConnectionOperationAbortedError';
  }
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new ConnectionOperationAbortedError();
  }
}

/** Delays between automatic recovery attempts must never delay quit or a manual connection. */
export function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ConnectionOperationAbortedError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function isConnectionOperationCancelled(error: unknown): boolean {
  return error instanceof ConnectionOperationAbortedError;
}

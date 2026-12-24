// Sleep through a wait, unless the run's own signal cuts it short (D16). The
// sleep port is injected and takes no signal, so the race is the loop's. True
// when the whole wait was slept, false when the abort won.
export async function sleptThrough(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (signal === undefined) {
    await sleep(ms);
    return true;
  }
  if (signal.aborted) return false;
  let onAbort = (): void => {};
  const aborted = new Promise<boolean>((resolve) => {
    onAbort = () => resolve(false);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([sleep(ms).then(() => true), aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

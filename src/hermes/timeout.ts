/** timeoutSignal(), with a fallback for older WebViews that do not have it. */
export function timeoutSignal(ms: number): AbortSignal {
  const native = (AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal }).timeout
  if (typeof native === 'function') return native.call(AbortSignal, ms)
  const controller = new AbortController()
  setTimeout(() => controller.abort(), ms)
  return controller.signal
}

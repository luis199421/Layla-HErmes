/** timeoutSignal(), with a fallback for older WebViews that do not have it. */
export function timeoutSignal(ms: number): AbortSignal {
  const native = (AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal }).timeout
  if (typeof native === 'function') return native.call(AbortSignal, ms)
  const controller = new AbortController()
  setTimeout(() => controller.abort(), ms)
  return controller.signal
}

/** fetch() that waits and retries when the server is busy or rate-limiting (429, 502, 503, 504). */
export async function fetchRetry(url: string, init: RequestInit = {}, tries = 3, timeoutMs = 30_000): Promise<Response> {
  let response: Response | null = null
  for (let attempt = 1; attempt <= tries; attempt++) {
    response = await fetch(url, { ...init, signal: timeoutSignal(timeoutMs) })
    if (![429, 502, 503, 504].includes(response.status) || attempt === tries) return response
    const retryAfter = Number(response.headers?.get?.('retry-after')) || 0
    await new Promise((resolve) => setTimeout(resolve, Math.min(10_000, retryAfter * 1000 || 1500 * attempt)))
  }
  return response!
}

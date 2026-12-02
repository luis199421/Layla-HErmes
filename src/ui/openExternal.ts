/** Opens a link outside Layla's WebView when possible (the system browser handles big downloads). */
export function openExternal(url: string) {
  const opened = window.open(url, '_blank', 'noopener')
  if (!opened) window.location.href = url
}

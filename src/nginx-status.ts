export function parseNginxActiveConnections(body: string): number | null {
  const match = /Active connections:\s*(\d+)/i.exec(body);
  if (!match) return null;
  const n = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export async function getNginxActiveConnections(
  url: string,
  timeoutMs = 1500
): Promise<number | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      console.warn(`[nginx-status] non-OK response from ${url}: ${res.status}`);
      return null;
    }
    return parseNginxActiveConnections(await res.text());
  } catch (error) {
    // Log so operators can distinguish 'Nginx is down' from 'Nginx returned no
    // active connections', instead of silently returning null for both.
    console.warn(
      '[nginx-status] could not read active connections:',
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

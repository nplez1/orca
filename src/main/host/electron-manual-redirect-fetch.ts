import { session, type Session } from 'electron'
import { fetchWithElectronClientRequest } from './electron-client-request-fetch'

/** net.fetch rejects manual redirects; expose each hop so callers can validate its destination. `targetSession` carries the request on that session's proxy route. */
export async function fetchWithElectronManualRedirects(
  url: string,
  init: RequestInit = {},
  targetSession?: Session
): Promise<Response> {
  const headers = new Headers(init.headers)
  const origin = headers.get('origin') ?? undefined
  // fork-comment-ok: Jenkins authenticates some routes by session cookie alone, and credential
  // headers stay the caller's to replay hop by hop — the point of this follower.
  const credentials: RequestCredentials =
    init.credentials === 'omit' ? 'omit' : origin ? 'same-origin' : 'include'
  return fetchWithElectronClientRequest(
    new Request(url, {
      method: 'GET',
      headers,
      signal: init.signal,
      redirect: 'manual',
      credentials
    }),
    targetSession ?? session.defaultSession,
    credentials === 'include' ? 'same-origin' : credentials
  )
}

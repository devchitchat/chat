/**
 * POST /api/device/token
 *
 * OAuth 2.0 device token polling endpoint (RFC 8628 §3.5).
 * MCP clients call this after initiating the device flow to exchange a
 * device_code for an access token once the user has approved.
 *
 * Accepts both:
 *   - application/x-www-form-urlencoded (OAuth standard, used by MCP clients)
 *       grant_type=urn:ietf:params:oauth:grant-type:device_code&device_code=...
 *   - application/json (convenience, used by manual callers)
 *       { "device_code": "..." }
 *
 * Returns (approved):   { access_token, token_type: "bearer" }
 * Returns (pending):    { error: "authorization_pending" }
 * Returns (denied):     { error: "access_denied" }
 * Returns (expired):    { error: "expired_token" }
 */
import { deviceAuthService } from '../../../src/context.js'

export async function POST(req) {
  const contentType = req.headers.get('content-type') ?? ''
  let deviceCode

  if (contentType.includes('application/x-www-form-urlencoded')) {
    const form = await req.formData()
    deviceCode = form.get('device_code') ?? ''
  } else {
    let body
    try { body = await req.json() } catch { return _err('invalid_request', 400) }
    deviceCode = body?.device_code ?? ''
  }

  deviceCode = String(deviceCode).trim()
  if (!deviceCode) return _err('invalid_request', 400)

  const result = deviceAuthService.pollToken({ deviceCode })

  switch (result.status) {
    case 'approved':
      return Response.json({ access_token: result.bot_token, token_type: 'bearer' })
    case 'pending':
      return Response.json({ error: 'authorization_pending', error_description: 'The user has not yet approved the request.' }, { status: 400 })
    case 'denied':
      return Response.json({ error: 'access_denied', error_description: 'The user denied the request.' }, { status: 400 })
    case 'expired':
    default:
      return Response.json({ error: 'expired_token', error_description: 'The device code has expired.' }, { status: 400 })
  }
}

function _err(error, status) {
  return Response.json({ error }, { status })
}

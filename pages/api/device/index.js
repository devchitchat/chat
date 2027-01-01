/**
 * POST /api/device
 *
 * Initiates a device authorization request (RFC 8628).
 * Called by the agent (Dot, Claude, etc.) to start the flow.
 *
 * Body:    { client_name: string }
 * Returns: { device_code, user_code, verification_uri, expires_in, interval }
 */
import { deviceAuthService } from '../../../src/context.js'

export async function POST(req) {
  let body
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const clientName = String(body?.client_name ?? '').trim()
  if (!clientName) {
    return Response.json({ error: 'client_name is required' }, { status: 400 })
  }

  try {
    const result = deviceAuthService.createRequest({ clientName })
    return Response.json(result, { headers: { 'Access-Control-Allow-Origin': '*' } })
  } catch (err) {
    return Response.json({ error: err.message }, { status: 400 })
  }
}

/**
 * GET  /auth/device  — show approval page
 * POST /auth/device  — submit approval or denial
 *
 * Query params: ?code=XXXX-XXXX  (pre-fills the user code)
 */
import { deviceAuthService, sessionFromRequest } from '../../src/context.js'
import { p } from '../../src/config.js'

export function GET(req) {
  const session = sessionFromRequest(req)
  if (!session?.user) {
    const url   = new URL(req.url)
    const next  = encodeURIComponent(url.pathname + url.search)
    return Response.redirect(p(`/login?next=${next}`), 302)
  }

  const url      = new URL(req.url)
  const userCode = (url.searchParams.get('code') ?? '').toUpperCase()
  const request  = userCode ? deviceAuthService.getByUserCode({ userCode }) : null

  return {
    pageTitle: 'Authorize access',
    user:    session.user,
    request,
    userCode,
    error:   request === null && userCode ? 'Code not found or expired.' : null,
    success: null,
  }
}

export async function POST(req) {
  const session = sessionFromRequest(req)
  if (!session?.user) return new Response('Unauthorized', { status: 401 })

  const form   = await req.formData()
  const action = form.get('action')   // 'approve' | 'deny'
  const userCode = (form.get('user_code') ?? '').toUpperCase()

  try {
    if (action === 'approve') {
      deviceAuthService.approveRequest({ userCode, approvingUserId: session.user.user_id })
    } else if (action === 'deny') {
      deviceAuthService.denyRequest({ userCode })
    } else {
      return new Response('Bad request', { status: 400 })
    }
  } catch (err) {
    const request = deviceAuthService.getByUserCode({ userCode })
    return {
      pageTitle: 'Authorize access',
      user:    session.user,
      request,
      userCode,
      error:   err.message,
      success: null,
    }
  }

  return Response.redirect(p(`/auth/device-done?action=${action}`), 303)
}

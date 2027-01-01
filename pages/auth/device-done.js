/**
 * GET /auth/device/done
 *
 * Confirmation page shown after approving or denying a device auth request.
 */
export function GET(req) {
  const url    = new URL(req.url)
  const action = url.searchParams.get('action') ?? 'approve'
  return {
    pageTitle: action === 'approve' ? 'Access granted' : 'Access denied',
    approved:  action === 'approve',
  }
}

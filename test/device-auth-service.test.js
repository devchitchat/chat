import { test, expect, describe, beforeEach } from 'bun:test'
import { DeviceAuthService } from '../src/services/DeviceAuthService.js'
import { InMemoryDeviceAuthRepository } from '../src/adapters/InMemoryDeviceAuthRepository.js'
import { ServiceError } from '../src/util/errors.js'

const BASE_URL = 'http://localhost:3000'
let repo, service

function makeMockBotService() {
  const tokens = []
  let counter = 0
  return {
    tokens,
    _provisionBot({ handle, displayName, label }) {
      counter++
      const userId  = `u_bot_${counter}`
      const tokenId = `bt_test_${counter}`
      const token   = `raw-token-${counter}`
      tokens.push({ tokenId, userId, handle, label, token })
      return { userId, handle, displayName: displayName || handle, roles: ['bot'], tokenId, token }
    },
  }
}

beforeEach(() => {
  repo    = new InMemoryDeviceAuthRepository()
  service = new DeviceAuthService({
    deviceAuthRepo: repo,
    botService:     makeMockBotService(),
    baseUrl:        BASE_URL,
    nowFn:          () => 1000,
  })
})

// ── createRequest ─────────────────────────────────────────────────────────────

describe('createRequest', () => {
  test('returns device_code, user_code, verification_uri, expires_in, interval', () => {
    const result = service.createRequest({ clientName: 'Dot' })
    expect(result.device_code).toBeTruthy()
    expect(result.user_code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/)
    expect(result.verification_uri).toBe(`${BASE_URL}/auth/device`)
    expect(result.expires_in).toBeGreaterThan(0)
    expect(result.interval).toBe(5)
  })

  test('stores the request in the repo', () => {
    const { device_code, user_code } = service.createRequest({ clientName: 'Dot' })
    const stored = repo.findByDeviceCode({ deviceCode: device_code })
    expect(stored).not.toBeNull()
    expect(stored.user_code).toBe(user_code)
    expect(stored.client_name).toBe('Dot')
  })

  test('throws BAD_REQUEST when clientName is missing', () => {
    expect(() => service.createRequest({ clientName: '' })).toThrow(ServiceError)
    expect(() => service.createRequest({ clientName: '  ' })).toThrow(ServiceError)
  })
})

// ── getByUserCode ─────────────────────────────────────────────────────────────

describe('getByUserCode', () => {
  test('returns the request for a known user_code', () => {
    const { user_code } = service.createRequest({ clientName: 'Dot' })
    const req = service.getByUserCode({ userCode: user_code })
    expect(req).not.toBeNull()
    expect(req.client_name).toBe('Dot')
  })

  test('returns null for unknown user_code', () => {
    expect(service.getByUserCode({ userCode: 'XXXX-XXXX' })).toBeNull()
  })

  test('returns null for expired request', () => {
    const svc = new DeviceAuthService({
      deviceAuthRepo: repo,
      botService:     makeMockBotService(),
      baseUrl:        BASE_URL,
      nowFn:          () => 1000,
      ttlMs:          100,
    })
    const { user_code } = svc.createRequest({ clientName: 'Dot' })

    // Advance time past expiry
    const svcLater = new DeviceAuthService({
      deviceAuthRepo: repo,
      botService:     makeMockBotService(),
      baseUrl:        BASE_URL,
      nowFn:          () => 2000,
    })
    expect(svcLater.getByUserCode({ userCode: user_code })).toBeNull()
  })
})

// ── approveRequest ────────────────────────────────────────────────────────────

describe('approveRequest', () => {
  test('creates a bot user and token, marks request approved', () => {
    const mockBot = makeMockBotService()
    const svc = new DeviceAuthService({ deviceAuthRepo: repo, botService: mockBot, baseUrl: BASE_URL, nowFn: () => 1000 })

    const { user_code } = svc.createRequest({ clientName: 'Dot' })
    const result = svc.approveRequest({ userCode: user_code, approvingUserId: 'u_human' })

    expect(result.token).toBeTruthy()
    expect(result.handle).toBeTruthy()
    expect(mockBot.tokens).toHaveLength(1)

    const stored = repo.findByUserCode({ userCode: user_code })
    expect(stored.approved_by).toBe('u_human')
    expect(stored.token_id).toBeTruthy()
  })

  test('throws NOT_FOUND for unknown user_code', () => {
    expect(() => service.approveRequest({ userCode: 'XXXX-XXXX', approvingUserId: 'u1' }))
      .toThrow(ServiceError)
  })

  test('throws BAD_REQUEST if already approved', () => {
    const { user_code } = service.createRequest({ clientName: 'Dot' })
    service.approveRequest({ userCode: user_code, approvingUserId: 'u1' })
    expect(() => service.approveRequest({ userCode: user_code, approvingUserId: 'u1' }))
      .toThrow(ServiceError)
  })

  test('throws BAD_REQUEST if already denied', () => {
    const { user_code } = service.createRequest({ clientName: 'Dot' })
    service.denyRequest({ userCode: user_code, approvingUserId: 'u1' })
    expect(() => service.approveRequest({ userCode: user_code, approvingUserId: 'u1' }))
      .toThrow(ServiceError)
  })
})

// ── denyRequest ───────────────────────────────────────────────────────────────

describe('denyRequest', () => {
  test('marks request as denied', () => {
    const { user_code, device_code } = service.createRequest({ clientName: 'Dot' })
    service.denyRequest({ userCode: user_code, approvingUserId: 'u1' })
    const stored = repo.findByDeviceCode({ deviceCode: device_code })
    expect(stored.denied).toBe(1)
  })

  test('throws NOT_FOUND for unknown user_code', () => {
    expect(() => service.denyRequest({ userCode: 'XXXX-XXXX', approvingUserId: 'u1' }))
      .toThrow(ServiceError)
  })
})

// ── pollToken ─────────────────────────────────────────────────────────────────

describe('pollToken', () => {
  test('returns pending while waiting for approval', () => {
    const { device_code } = service.createRequest({ clientName: 'Dot' })
    const result = service.pollToken({ deviceCode: device_code })
    expect(result.status).toBe('pending')
    expect(result.bot_token).toBeUndefined()
  })

  test('returns approved with bot_token after approval', () => {
    const mockBot = makeMockBotService()
    const svc = new DeviceAuthService({ deviceAuthRepo: repo, botService: mockBot, baseUrl: BASE_URL, nowFn: () => 1000 })

    const { device_code, user_code } = svc.createRequest({ clientName: 'Dot' })
    svc.approveRequest({ userCode: user_code, approvingUserId: 'u1' })

    const result = svc.pollToken({ deviceCode: device_code })
    expect(result.status).toBe('approved')
    expect(result.bot_token).toBeTruthy()
  })

  test('returns denied after denial', () => {
    const { device_code, user_code } = service.createRequest({ clientName: 'Dot' })
    service.denyRequest({ userCode: user_code, approvingUserId: 'u1' })
    expect(service.pollToken({ deviceCode: device_code }).status).toBe('denied')
  })

  test('returns expired for unknown or expired device_code', () => {
    expect(service.pollToken({ deviceCode: 'nope' }).status).toBe('expired')
  })

  test('returns expired when past expires_at', () => {
    const svc = new DeviceAuthService({
      deviceAuthRepo: repo,
      botService:     makeMockBotService(),
      baseUrl:        BASE_URL,
      nowFn:          () => 1000,
      ttlMs:          100,
    })
    const { device_code } = svc.createRequest({ clientName: 'Dot' })

    const svcLater = new DeviceAuthService({
      deviceAuthRepo: repo,
      botService:     makeMockBotService(),
      baseUrl:        BASE_URL,
      nowFn:          () => 2000,
    })
    expect(svcLater.pollToken({ deviceCode: device_code }).status).toBe('expired')
  })
})

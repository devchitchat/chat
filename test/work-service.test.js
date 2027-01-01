import { test, expect, beforeEach, describe } from 'bun:test'
import { WorkService } from '../src/services/WorkService.js'
import { InMemoryWorkRepository } from '../src/adapters/InMemoryWorkRepository.js'
import { InMemorySurfaceItemRepository } from '../src/adapters/InMemorySurfaceItemRepository.js'
import { ServiceError } from '../src/util/errors.js'

let workRepo, surfaceRepo, service

beforeEach(() => {
  workRepo    = new InMemoryWorkRepository()
  surfaceRepo = new InMemorySurfaceItemRepository()
  service     = new WorkService({ workRepo, surfaceItemRepo: surfaceRepo, nowFn: () => 1000 })
})

// ── Phase 3 test helpers ───────────────────────────────────────────────────────

function makeMockBotService() {
  let helperSeq = 0
  const revokedWorkIds = []
  const mockBotService = {
    _createHelperUser({ handleHint, workId, ttlMs }) {
      helperSeq++
      return {
        userId:      `h_${helperSeq}`,
        handle:      handleHint ?? `scout-${helperSeq}`,
        displayName: handleHint ?? `scout-${helperSeq}`,
        roles:       ['bot', 'helper'],
        tokenId:     `bt_${helperSeq}`,
        token:       `raw-token-${helperSeq}`,
        expiresAt:   1000 + ttlMs,
      }
    },
    revokeWorkScopedTokens({ workId }) { revokedWorkIds.push(workId) },
    _revokedWorkIds: revokedWorkIds,
  }
  return mockBotService
}

// ── openWork ──────────────────────────────────────────────────────────────────

describe('openWork', () => {
  test('creates a Work with running status', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'My work' })
    expect(work.work_id).toMatch(/^work_/)
    expect(work.channel_id).toBe('c1')
    expect(work.owner_user_id).toBe('u1')
    expect(work.status).toBe('running')
    expect(work.title).toBe('My work')
  })

  test('registers the owner as a participant with role owner', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    const participants = workRepo.listParticipants({ workId: work.work_id })
    expect(participants).toHaveLength(1)
    expect(participants[0].user_id).toBe('u1')
    expect(participants[0].role).toBe('owner')
  })

  test('throws BAD_REQUEST when title is missing', () => {
    expect(() => service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: '' }))
      .toThrow(ServiceError)
  })

  test('throws CONFLICT if a Work is already active in the channel', () => {
    service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'First' })
    expect(() => service.openWork({ channelId: 'c1', ownerUserId: 'u2', title: 'Second' }))
      .toThrow(ServiceError)
  })

  test('allows Works in different channels', () => {
    service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'Work A' })
    const w2 = service.openWork({ channelId: 'c2', ownerUserId: 'u1', title: 'Work B' })
    expect(w2.channel_id).toBe('c2')
  })
})

// ── closeWork ─────────────────────────────────────────────────────────────────

describe('closeWork', () => {
  test('owner can close with done status', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    const closed = service.closeWork({ workId: work.work_id, closingUserId: 'u1', status: 'done' })
    expect(closed.status).toBe('done')
    expect(closed.closed_at).toBe(1000)
  })

  test('non-owner is rejected', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    expect(() => service.closeWork({ workId: work.work_id, closingUserId: 'u2', status: 'done' }))
      .toThrow(ServiceError)
  })

  test('throws BAD_REQUEST for invalid closing status', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    expect(() => service.closeWork({ workId: work.work_id, closingUserId: 'u1', status: 'running' }))
      .toThrow(ServiceError)
  })

  test('throws BAD_REQUEST if already closed', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    service.closeWork({ workId: work.work_id, closingUserId: 'u1', status: 'done' })
    expect(() => service.closeWork({ workId: work.work_id, closingUserId: 'u1', status: 'done' }))
      .toThrow(ServiceError)
  })

  test('a summary creates a close step', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    service.closeWork({ workId: work.work_id, closingUserId: 'u1', status: 'done', summary: 'All done' })
    const steps = workRepo.listSteps({ workId: work.work_id })
    expect(steps).toHaveLength(1)
    expect(steps[0].action).toBe('work.close')
    expect(steps[0].summary).toBe('All done')
  })

  test('allows a second Work to open after the first is closed', () => {
    const w1 = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'First' })
    service.closeWork({ workId: w1.work_id, closingUserId: 'u1', status: 'done' })
    const w2 = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'Second' })
    expect(w2.channel_id).toBe('c1')
  })
})

// ── upsertItem ────────────────────────────────────────────────────────────────

describe('upsertItem', () => {
  test('creates a new surface item', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    const item = service.upsertItem({ workId: work.work_id, kind: 'note', data: { text: 'hello' }, actorId: 'u1' })
    expect(item.item_id).toMatch(/^item_/)
    expect(item.channel_id).toBe('c1')
    expect(item.kind).toBe('note')
    expect(item.version).toBe(1)
  })

  test('updates an existing item and increments version', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    const item = service.upsertItem({ workId: work.work_id, kind: 'note', data: { text: 'v1' }, actorId: 'u1' })
    const updated = service.upsertItem({ workId: work.work_id, itemId: item.item_id, kind: 'note', data: { text: 'v2' }, actorId: 'u1' })
    expect(updated.version).toBe(2)
  })

  test('throws CONFLICT on version mismatch', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    const item = service.upsertItem({ workId: work.work_id, kind: 'note', data: { text: 'v1' }, actorId: 'u1' })
    expect(() =>
      service.upsertItem({ workId: work.work_id, itemId: item.item_id, kind: 'note', data: { text: 'v2' }, baseVersion: 99, actorId: 'u1' })
    ).toThrow(ServiceError)
  })

  test('throws BAD_REQUEST for unknown kind', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    expect(() =>
      service.upsertItem({ workId: work.work_id, kind: 'widget', data: {}, actorId: 'u1' })
    ).toThrow(ServiceError)
  })

  test('throws BAD_REQUEST if Work is closed', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    service.closeWork({ workId: work.work_id, closingUserId: 'u1', status: 'done' })
    expect(() =>
      service.upsertItem({ workId: work.work_id, kind: 'note', data: { text: 'x' }, actorId: 'u1' })
    ).toThrow(ServiceError)
  })
})

// ── appendStep ────────────────────────────────────────────────────────────────

describe('appendStep', () => {
  test('appends a step and assigns an incrementing seq', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    const s1 = service.appendStep({ workId: work.work_id, actorId: 'u1', action: 'navigate', summary: 'Went to example.com' })
    const s2 = service.appendStep({ workId: work.work_id, actorId: 'u1', action: 'read', summary: 'Read the page' })
    expect(s1.seq).toBe(1)
    expect(s2.seq).toBe(2)
  })

  test('throws BAD_REQUEST for empty summary', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    expect(() =>
      service.appendStep({ workId: work.work_id, actorId: 'u1', action: 'navigate', summary: '' })
    ).toThrow(ServiceError)
  })

  test('throws BAD_REQUEST if Work is closed', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    service.closeWork({ workId: work.work_id, closingUserId: 'u1', status: 'done' })
    expect(() =>
      service.appendStep({ workId: work.work_id, actorId: 'u1', action: 'navigate', summary: 'x' })
    ).toThrow(ServiceError)
  })
})

// ── getSurface ────────────────────────────────────────────────────────────────

describe('getSurface', () => {
  test('returns items for the channel with parsed data', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    service.upsertItem({ workId: work.work_id, kind: 'note', data: { text: 'hello' }, actorId: 'u1' })
    const surface = service.getSurface({ channelId: 'c1' })
    expect(surface).toHaveLength(1)
    expect(surface[0].data).toEqual({ text: 'hello' })
  })

  test('surface items persist after the Work is closed', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    service.upsertItem({ workId: work.work_id, kind: 'note', data: { text: 'persists' }, actorId: 'u1' })
    service.closeWork({ workId: work.work_id, closingUserId: 'u1', status: 'done' })
    const surface = service.getSurface({ channelId: 'c1' })
    expect(surface).toHaveLength(1)
    expect(surface[0].data.text).toBe('persists')
  })

  test('surface items persist across two Works', () => {
    const w1 = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'Work A' })
    service.upsertItem({ workId: w1.work_id, kind: 'note', data: { text: 'from work A' }, actorId: 'u1' })
    service.closeWork({ workId: w1.work_id, closingUserId: 'u1', status: 'done' })

    const w2 = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'Work B' })
    service.upsertItem({ workId: w2.work_id, kind: 'plan', data: { steps: [] }, actorId: 'u1' })

    const surface = service.getSurface({ channelId: 'c1' })
    expect(surface).toHaveLength(2)
  })

  test('returns empty array for a channel with no items', () => {
    expect(service.getSurface({ channelId: 'c99' })).toHaveLength(0)
  })
})

// ── reapExpiredWorks ──────────────────────────────────────────────────────────

describe('reapExpiredWorks', () => {
  test('closes Works past their expires_at', () => {
    const svc = new WorkService({ workRepo, surfaceItemRepo: surfaceRepo, nowFn: () => 1000, ttlMs: 100 })
    const work = svc.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })

    // Advance time past expiry
    const reaperSvc = new WorkService({ workRepo, surfaceItemRepo: surfaceRepo, nowFn: () => 2000, ttlMs: 100 })
    const reaped = reaperSvc.reapExpiredWorks()

    expect(reaped).toContain(work.work_id)
    const closed = workRepo.findWorkById({ workId: work.work_id })
    expect(closed.status).toBe('cancelled')
    expect(closed.closed_at).toBe(2000)
  })

  test('does not reap Works that are still within TTL', () => {
    const svc = new WorkService({ workRepo, surfaceItemRepo: surfaceRepo, nowFn: () => 1000, ttlMs: 10000 })
    svc.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })

    const reaperSvc = new WorkService({ workRepo, surfaceItemRepo: surfaceRepo, nowFn: () => 2000, ttlMs: 10000 })
    const reaped = reaperSvc.reapExpiredWorks()
    expect(reaped).toHaveLength(0)
  })
})

// ── requestGate ───────────────────────────────────────────────────────────────

describe('requestGate', () => {
  test('transitions Work to awaiting_approval', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    service.requestGate({ workId: work.work_id, ownerUserId: 'u1', question: 'Deploy?', actions: ['approve', 'reject'] })
    const updated = workRepo.findWorkById({ workId: work.work_id })
    expect(updated.status).toBe('awaiting_approval')
  })

  test('creates a gate surface item on the channel', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    const { gateId } = service.requestGate({ workId: work.work_id, ownerUserId: 'u1', question: 'Deploy?', actions: ['approve', 'reject'] })
    const item = surfaceRepo.findItem({ itemId: gateId })
    expect(item.kind).toBe('gate')
    const data = JSON.parse(item.data_json)
    expect(data.question).toBe('Deploy?')
    expect(data.status).toBe('pending')
  })

  test('appends a gate.request step', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    service.requestGate({ workId: work.work_id, ownerUserId: 'u1', question: 'Deploy?', actions: ['approve', 'reject'] })
    const steps = workRepo.listSteps({ workId: work.work_id })
    expect(steps.some(s => s.action === 'gate.request')).toBe(true)
  })

  test('throws FORBIDDEN if caller is not the Work owner', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    expect(() =>
      service.requestGate({ workId: work.work_id, ownerUserId: 'u2', question: 'x', actions: ['approve'] })
    ).toThrow(ServiceError)
  })

  test('throws BAD_REQUEST if Work is not running', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    service.requestGate({ workId: work.work_id, ownerUserId: 'u1', question: 'First', actions: ['approve'] })
    // Work is now awaiting_approval — cannot request another gate
    expect(() =>
      service.requestGate({ workId: work.work_id, ownerUserId: 'u1', question: 'Second', actions: ['approve'] })
    ).toThrow(ServiceError)
  })

  test('throws BAD_REQUEST if question is missing', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    expect(() =>
      service.requestGate({ workId: work.work_id, ownerUserId: 'u1', question: '', actions: ['approve'] })
    ).toThrow(ServiceError)
  })
})

// ── resolveGate ───────────────────────────────────────────────────────────────

describe('resolveGate', () => {
  test('transitions Work back to running on approve', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    const { gateId } = service.requestGate({ workId: work.work_id, ownerUserId: 'u1', question: 'Deploy?', actions: ['approve', 'reject'] })
    service.resolveGate({ workId: work.work_id, gateId, action: 'approve', resolverUserId: 'human1', resolverRoles: ['member'] })
    const updated = workRepo.findWorkById({ workId: work.work_id })
    expect(updated.status).toBe('running')
  })

  test('transitions Work back to running on reject', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    const { gateId } = service.requestGate({ workId: work.work_id, ownerUserId: 'u1', question: 'Deploy?', actions: ['approve', 'reject'] })
    service.resolveGate({ workId: work.work_id, gateId, action: 'reject', resolverUserId: 'human1', resolverRoles: ['member'] })
    const updated = workRepo.findWorkById({ workId: work.work_id })
    expect(updated.status).toBe('running')
  })

  test('updates gate item with resolution', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    const { gateId } = service.requestGate({ workId: work.work_id, ownerUserId: 'u1', question: 'Deploy?', actions: ['approve', 'reject'] })
    service.resolveGate({ workId: work.work_id, gateId, action: 'approve', resolverUserId: 'human1', resolverRoles: ['member'] })
    const item = surfaceRepo.findItem({ itemId: gateId })
    const data = JSON.parse(item.data_json)
    expect(data.status).toBe('resolved')
    expect(data.resolved_action).toBe('approve')
    expect(data.resolved_by).toBe('human1')
  })

  test('appends a gate.resolve step', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    const { gateId } = service.requestGate({ workId: work.work_id, ownerUserId: 'u1', question: 'Deploy?', actions: ['approve', 'reject'] })
    service.resolveGate({ workId: work.work_id, gateId, action: 'approve', resolverUserId: 'human1', resolverRoles: ['member'] })
    const steps = workRepo.listSteps({ workId: work.work_id })
    expect(steps.some(s => s.action === 'gate.resolve')).toBe(true)
  })

  test('throws FORBIDDEN if resolver has bot role', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    const { gateId } = service.requestGate({ workId: work.work_id, ownerUserId: 'u1', question: 'Deploy?', actions: ['approve', 'reject'] })
    expect(() =>
      service.resolveGate({ workId: work.work_id, gateId, action: 'approve', resolverUserId: 'bot1', resolverRoles: ['bot'] })
    ).toThrow(ServiceError)
  })

  test('throws FORBIDDEN even for a full owner bot token', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    const { gateId } = service.requestGate({ workId: work.work_id, ownerUserId: 'u1', question: 'Deploy?', actions: ['approve', 'reject'] })
    // Owner bot ('u1') with bot role tries to approve its own gate
    expect(() =>
      service.resolveGate({ workId: work.work_id, gateId, action: 'approve', resolverUserId: 'u1', resolverRoles: ['bot'] })
    ).toThrow(ServiceError)
  })

  test('throws BAD_REQUEST if gate is already resolved', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    const { gateId } = service.requestGate({ workId: work.work_id, ownerUserId: 'u1', question: 'Deploy?', actions: ['approve', 'reject'] })
    service.resolveGate({ workId: work.work_id, gateId, action: 'approve', resolverUserId: 'human1', resolverRoles: ['member'] })
    expect(() =>
      service.resolveGate({ workId: work.work_id, gateId, action: 'reject', resolverUserId: 'human1', resolverRoles: ['member'] })
    ).toThrow(ServiceError)
  })

  test('throws BAD_REQUEST if Work is not awaiting_approval', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    // No gate requested — Work is still running
    expect(() =>
      service.resolveGate({ workId: work.work_id, gateId: 'nonexistent', action: 'approve', resolverUserId: 'human1', resolverRoles: ['member'] })
    ).toThrow(ServiceError)
  })
})

// ── createHelper ──────────────────────────────────────────────────────────────

describe('createHelper', () => {
  let helperSvc, mockBot

  beforeEach(() => {
    mockBot    = makeMockBotService()
    helperSvc  = new WorkService({ workRepo, surfaceItemRepo: surfaceRepo, botService: mockBot, nowFn: () => 1000 })
  })

  test('creates a helper and registers them as a participant', () => {
    const work = helperSvc.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    const helper = helperSvc.createHelper({ workId: work.work_id, ownerUserId: 'u1' })
    expect(helper.roles).toContain('helper')
    expect(helper.token).toMatch(/^raw-token-/)
    const participants = workRepo.listParticipants({ workId: work.work_id })
    expect(participants.some(p => p.user_id === helper.userId && p.role === 'helper')).toBe(true)
  })

  test('registers the owner as the parent_id of the helper participant', () => {
    const work = helperSvc.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    const helper = helperSvc.createHelper({ workId: work.work_id, ownerUserId: 'u1' })
    const participants = workRepo.listParticipants({ workId: work.work_id })
    const helperParticipant = participants.find(p => p.user_id === helper.userId)
    expect(helperParticipant.parent_id).toBe('u1')
  })

  test('throws FORBIDDEN if caller is not the Work owner', () => {
    const work = helperSvc.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    expect(() => helperSvc.createHelper({ workId: work.work_id, ownerUserId: 'u2' }))
      .toThrow(ServiceError)
  })

  test('throws BAD_REQUEST if Work is closed', () => {
    const work = helperSvc.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    helperSvc.closeWork({ workId: work.work_id, closingUserId: 'u1', status: 'done' })
    expect(() => helperSvc.createHelper({ workId: work.work_id, ownerUserId: 'u1' }))
      .toThrow(ServiceError)
  })

  test('throws BAD_REQUEST if helper cap (4) is reached', () => {
    const work = helperSvc.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    for (let i = 0; i < 4; i++) {
      helperSvc.createHelper({ workId: work.work_id, ownerUserId: 'u1' })
    }
    expect(() => helperSvc.createHelper({ workId: work.work_id, ownerUserId: 'u1' }))
      .toThrow(ServiceError)
  })

  test('TTL is capped at 2 hours', () => {
    const work   = helperSvc.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    const helper = helperSvc.createHelper({ workId: work.work_id, ownerUserId: 'u1', ttlMs: 999_999_999 })
    // expiresAt = nowFn() + cappedTtl = 1000 + 2h
    expect(helper.expiresAt).toBe(1000 + 2 * 60 * 60 * 1000)
  })

  test('throws INTERNAL if no botService is configured', () => {
    const bare = new WorkService({ workRepo, surfaceItemRepo: surfaceRepo, nowFn: () => 1000 })
    const work = bare.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    expect(() => bare.createHelper({ workId: work.work_id, ownerUserId: 'u1' }))
      .toThrow(ServiceError)
  })
})

// ── closeWork + helper tombstoning ────────────────────────────────────────────

describe('closeWork tombstones helpers', () => {
  test('sets left_at on helper participants when Work is closed', () => {
    const mockBot = makeMockBotService()
    const svc = new WorkService({ workRepo, surfaceItemRepo: surfaceRepo, botService: mockBot, nowFn: () => 1000 })

    const work = svc.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    svc.createHelper({ workId: work.work_id, ownerUserId: 'u1' })
    svc.closeWork({ workId: work.work_id, closingUserId: 'u1', status: 'done' })

    const participants = workRepo.listParticipants({ workId: work.work_id })
    const helper = participants.find(p => p.role === 'helper')
    expect(helper.left_at).toBe(1000)
  })

  test('calls revokeWorkScopedTokens with the work_id on close', () => {
    const mockBot = makeMockBotService()
    const svc = new WorkService({ workRepo, surfaceItemRepo: surfaceRepo, botService: mockBot, nowFn: () => 1000 })

    const work = svc.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    svc.closeWork({ workId: work.work_id, closingUserId: 'u1', status: 'done' })

    expect(mockBot._revokedWorkIds).toContain(work.work_id)
  })

  test('owner participant is not tombstoned, only helpers', () => {
    const mockBot = makeMockBotService()
    const svc = new WorkService({ workRepo, surfaceItemRepo: surfaceRepo, botService: mockBot, nowFn: () => 1000 })

    const work = svc.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    svc.createHelper({ workId: work.work_id, ownerUserId: 'u1' })
    svc.closeWork({ workId: work.work_id, closingUserId: 'u1', status: 'done' })

    const participants = workRepo.listParticipants({ workId: work.work_id })
    const owner = participants.find(p => p.role === 'owner')
    expect(owner.left_at).toBeNull()
  })
})

// ── getWorkReplay ─────────────────────────────────────────────────────────────

describe('getWorkReplay', () => {
  test('returns all steps when seq is null', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    service.appendStep({ workId: work.work_id, actorId: 'u1', action: 'a', summary: 'step 1' })
    service.appendStep({ workId: work.work_id, actorId: 'u1', action: 'b', summary: 'step 2' })

    const result = service.getWorkReplay({ workId: work.work_id, seq: null })
    expect(result.steps).toHaveLength(2)
    expect(result.totalSteps).toBe(2)
    expect(result.replaySeq).toBeNull()
  })

  test('filters steps to <= seq when seq is provided', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    service.appendStep({ workId: work.work_id, actorId: 'u1', action: 'a', summary: 'step 1' })
    service.appendStep({ workId: work.work_id, actorId: 'u1', action: 'b', summary: 'step 2' })
    service.appendStep({ workId: work.work_id, actorId: 'u1', action: 'c', summary: 'step 3' })

    const result = service.getWorkReplay({ workId: work.work_id, seq: 2 })
    expect(result.steps).toHaveLength(2)
    expect(result.steps.every(s => s.seq <= 2)).toBe(true)
    expect(result.totalSteps).toBe(3)
    expect(result.replaySeq).toBe(2)
  })

  test('includes current surface items regardless of seq', () => {
    const work = service.openWork({ channelId: 'c1', ownerUserId: 'u1', title: 'T' })
    service.upsertItem({ workId: work.work_id, kind: 'note', data: { text: 'hello' }, actorId: 'u1' })
    service.appendStep({ workId: work.work_id, actorId: 'u1', action: 'a', summary: 's' })

    const result = service.getWorkReplay({ workId: work.work_id, seq: 0 })
    expect(result.items).toHaveLength(1)
    expect(result.items[0].data.text).toBe('hello')
  })

  test('throws NOT_FOUND for unknown workId', () => {
    expect(() => service.getWorkReplay({ workId: 'work_missing' }))
      .toThrow(ServiceError)
  })
})

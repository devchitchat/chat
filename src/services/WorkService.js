import { newId } from '../util/ids.js'
import { ServiceError } from '../util/errors.js'
import {
  validateWorkTransition,
  isValidClosingStatus,
  validateItemKind,
  validateItemData,
  validateStepSummary,
  isWorkOwner,
  isHuman,
} from '../core/work.js'

// Default Work TTL: 4 hours. Reaper closes anything past this.
const DEFAULT_TTL_MS = 4 * 60 * 60 * 1000

// Helper caps
const DEFAULT_HELPER_TTL_MS = 30 * 60 * 1000   // 30 minutes
const MAX_HELPER_TTL_MS     = 2  * 60 * 60 * 1000  // 2 hours
const DEFAULT_MAX_HELPERS   = 4

export class WorkService {
  constructor({ workRepo, surfaceItemRepo, messageService = null, botService = null, nowFn = () => Date.now(), ttlMs = DEFAULT_TTL_MS }) {
    this.workRepo        = workRepo
    this.surfaceItemRepo = surfaceItemRepo
    this.messageService  = messageService
    this.botService      = botService
    this.nowFn           = nowFn
    this.ttlMs           = ttlMs
  }

  /**
   * Open a new Work in a channel.
   * Only one active Work per channel is allowed at a time.
   */
  openWork({ channelId, ownerUserId, requestedBy = null, sourceMsgId = null, title }) {
    if (!channelId)    throw new ServiceError('BAD_REQUEST', 'channelId is required')
    if (!ownerUserId)  throw new ServiceError('BAD_REQUEST', 'ownerUserId is required')
    if (!title?.trim()) throw new ServiceError('BAD_REQUEST', 'title is required')

    const existing = this.workRepo.findActiveWorkByChannel({ channelId })
    if (existing) throw new ServiceError('CONFLICT', 'A Work is already active in this channel')

    const workId   = newId('work')
    const now      = this.nowFn()
    const expiresAt = now + this.ttlMs

    this.workRepo.insertWork({
      workId, channelId, ownerUserId,
      requestedBy:  requestedBy  ?? null,
      sourceMsgId:  sourceMsgId  ?? null,
      title:        title.trim(),
      status:       'running',
      createdAt:    now,
      expiresAt,
    })

    this.workRepo.insertParticipant({
      workId, userId: ownerUserId, role: 'owner', parentId: null, joinedAt: now,
    })

    return this.workRepo.findWorkById({ workId })
  }

  /**
   * Close a Work. Only the Work owner may close it (or reaper via internal call).
   * `status` must be a closing status: done | failed | cancelled.
   * Surface items are NOT deleted — they persist on the channel surface.
   */
  closeWork({ workId, closingUserId, status, summary = null, _internal = false }) {
    const work = this.workRepo.findWorkById({ workId })
    if (!work) throw new ServiceError('NOT_FOUND', 'Work not found')
    if (work.closed_at) throw new ServiceError('BAD_REQUEST', 'Work is already closed')

    if (!isValidClosingStatus(status)) {
      throw new ServiceError('BAD_REQUEST', `status must be one of: done, failed, cancelled`)
    }
    const transitionErr = validateWorkTransition(work.status, status)
    if (transitionErr) throw new ServiceError('BAD_REQUEST', transitionErr)

    if (!_internal && !isWorkOwner(work, closingUserId)) {
      throw new ServiceError('FORBIDDEN', 'Only the Work owner may close a Work')
    }

    const now = this.nowFn()
    this.workRepo.updateWorkStatus({ workId, status, closedAt: now })

    if (summary) {
      this.workRepo.insertStep({
        workId,
        seq:      this.workRepo.nextSeq({ workId }),
        actorId:  closingUserId ?? work.owner_user_id,
        action:   'work.close',
        summary,
        refsJson: null,
        at:       now,
      })
    }

    // Tombstone helper participants and revoke their scoped tokens
    this.workRepo.tombstoneHelperParticipants({ workId, now })
    this.botService?.revokeWorkScopedTokens({ workId })

    return this.workRepo.findWorkById({ workId })
  }

  /**
   * Create or update a surface item.
   * channel_id is resolved from the Work — callers only need work_id.
   * baseVersion triggers an optimistic concurrency check when provided.
   */
  upsertItem({ workId, itemId = null, kind, data, baseVersion = null, actorId }) {
    const work = this.workRepo.findWorkById({ workId })
    if (!work) throw new ServiceError('NOT_FOUND', 'Work not found')
    if (work.closed_at) throw new ServiceError('BAD_REQUEST', 'Work is closed')

    const kindErr = validateItemKind(kind)
    if (kindErr) throw new ServiceError('BAD_REQUEST', kindErr)

    const dataErr = validateItemData(kind, data)
    if (dataErr) throw new ServiceError('BAD_REQUEST', dataErr)

    const now = this.nowFn()

    if (itemId) {
      const existing = this.surfaceItemRepo.findItem({ itemId })
      if (existing) {
        // Verify the item belongs to this channel
        if (existing.channel_id !== work.channel_id) {
          throw new ServiceError('FORBIDDEN', 'Item belongs to a different channel')
        }
        // Optimistic concurrency check
        if (baseVersion !== null && existing.version !== baseVersion) {
          throw new ServiceError('CONFLICT', `Version conflict: expected ${baseVersion}, got ${existing.version}`)
        }
        const newVersion = existing.version + 1
        this.surfaceItemRepo.upsertItem({
          itemId,
          channelId:    existing.channel_id,
          kind:         existing.kind,          // kind is immutable after creation
          authorId:     existing.author_id,     // author is immutable
          lastWorkId:   workId,
          lastActorId:  actorId,
          dataJson:     JSON.stringify(data),
          version:      newVersion,
          updatedAt:    now,
        })
        return this.surfaceItemRepo.findItem({ itemId })
      }
    }

    // New item
    const newItemId = itemId ?? newId('item')
    this.surfaceItemRepo.upsertItem({
      itemId:      newItemId,
      channelId:   work.channel_id,
      kind,
      authorId:    actorId,
      lastWorkId:  workId,
      lastActorId: actorId,
      dataJson:    JSON.stringify(data),
      version:     1,
      updatedAt:   now,
    })
    return this.surfaceItemRepo.findItem({ itemId: newItemId })
  }

  /**
   * Append an evidence step to a Work.
   * Server assigns the seq number.
   */
  appendStep({ workId, actorId, action, summary, refs = null }) {
    const work = this.workRepo.findWorkById({ workId })
    if (!work) throw new ServiceError('NOT_FOUND', 'Work not found')
    if (work.closed_at) throw new ServiceError('BAD_REQUEST', 'Work is closed')

    const summaryErr = validateStepSummary(summary)
    if (summaryErr) throw new ServiceError('BAD_REQUEST', summaryErr)

    const seq = this.workRepo.nextSeq({ workId })
    const at  = this.nowFn()

    this.workRepo.insertStep({
      workId, seq, actorId, action: action ?? 'action',
      summary: summary.trim(),
      refsJson: refs ? JSON.stringify(refs) : null,
      at,
    })

    return { work_id: workId, seq, actor_id: actorId, action, summary, refs, at }
  }

  /**
   * Return current surface items for a channel (all items, regardless of active Work).
   */
  getSurface({ channelId }) {
    const items = this.surfaceItemRepo.listItemsByChannel({ channelId })
    return items.map(i => ({ ...i, data: JSON.parse(i.data_json) }))
  }

  /** Look up a single surface item by ID. Returns null if not found. */
  getItem({ itemId }) {
    const item = this.surfaceItemRepo.findItem({ itemId })
    if (!item) return null
    return { ...item, data: JSON.parse(item.data_json) }
  }

  /**
   * Return a Work with its participants and steps.
   */
  getWork({ workId }) {
    const work = this.workRepo.findWorkById({ workId })
    if (!work) throw new ServiceError('NOT_FOUND', 'Work not found')
    const participants = this.workRepo.listParticipants({ workId })
    const steps = this.workRepo.listSteps({ workId }).map(s => ({
      ...s,
      refs: s.refs_json ? JSON.parse(s.refs_json) : null,
    }))
    return { ...work, participants, steps }
  }

  /**
   * Return a replay snapshot of a Work — steps filtered to ≤ seq plus the
   * current surface items (items are mutable and don't have stored history).
   * When seq is null the full step list is returned (same as "live").
   */
  getWorkReplay({ workId, seq = null }) {
    const work = this.workRepo.findWorkById({ workId })
    if (!work) throw new ServiceError('NOT_FOUND', 'Work not found')

    const allSteps = this.workRepo.listSteps({ workId }).map(s => ({
      ...s,
      refs: s.refs_json ? JSON.parse(s.refs_json) : null,
    }))
    const steps = seq != null ? allSteps.filter(s => s.seq <= seq) : allSteps

    const items = this.surfaceItemRepo.listItemsByChannel({ channelId: work.channel_id })
      .map(i => ({ ...i, data: JSON.parse(i.data_json) }))

    return { work, steps, items, replaySeq: seq, totalSteps: allSteps.length }
  }

  /**
   * Request a human approval gate within a Work.
   * Only the Work owner may request a gate.
   * Transitions Work status to `awaiting_approval`.
   * Creates a gate surface item on the channel.
   */
  requestGate({ workId, ownerUserId, question, actions = ['approve', 'reject'] }) {
    const work = this.workRepo.findWorkById({ workId })
    if (!work) throw new ServiceError('NOT_FOUND', 'Work not found')
    if (work.closed_at) throw new ServiceError('BAD_REQUEST', 'Work is closed')
    if (!isWorkOwner(work, ownerUserId)) throw new ServiceError('FORBIDDEN', 'Only the Work owner may request a gate')
    if (work.status !== 'running') throw new ServiceError('BAD_REQUEST', `Cannot request a gate while Work is '${work.status}'`)
    if (!question?.trim()) throw new ServiceError('BAD_REQUEST', 'Gate question is required')

    const now = this.nowFn()
    const gateId = newId('item')

    // Create gate surface item
    this.surfaceItemRepo.upsertItem({
      itemId:      gateId,
      channelId:   work.channel_id,
      kind:        'gate',
      authorId:    ownerUserId,
      lastWorkId:  workId,
      lastActorId: ownerUserId,
      dataJson:    JSON.stringify({
        gate_id:         gateId,
        question:        question.trim(),
        actions,
        status:          'pending',
        resolved_action: null,
        resolved_by:     null,
        resolved_at:     null,
      }),
      version:    1,
      updatedAt:  now,
    })

    // Transition Work status
    this.workRepo.updateWorkStatus({ workId, status: 'awaiting_approval' })

    // Record step
    this.workRepo.insertStep({
      workId,
      seq:      this.workRepo.nextSeq({ workId }),
      actorId:  ownerUserId,
      action:   'gate.request',
      summary:  question.trim(),
      refsJson: JSON.stringify({ gate_id: gateId }),
      at:       now,
    })

    return { gateId, work: this.workRepo.findWorkById({ workId }) }
  }

  /**
   * Resolve a gate. Only humans may resolve — any connection with a `bot` role
   * is rejected server-side, regardless of whether it is the Work owner.
   * Transitions Work back to `running` after resolution.
   */
  resolveGate({ workId, gateId, action, resolverUserId, resolverRoles = [] }) {
    if (!isHuman(resolverRoles)) {
      throw new ServiceError('FORBIDDEN', 'Gates can only be resolved by humans — bot tokens are not permitted')
    }

    const work = this.workRepo.findWorkById({ workId })
    if (!work) throw new ServiceError('NOT_FOUND', 'Work not found')
    if (work.status !== 'awaiting_approval') {
      throw new ServiceError('BAD_REQUEST', 'Work is not awaiting approval')
    }

    const gateItem = this.surfaceItemRepo.findItem({ itemId: gateId })
    if (!gateItem || gateItem.channel_id !== work.channel_id) {
      throw new ServiceError('NOT_FOUND', 'Gate not found')
    }
    const gateData = JSON.parse(gateItem.data_json)
    if (gateData.status === 'resolved') {
      throw new ServiceError('BAD_REQUEST', 'Gate is already resolved')
    }

    const now = this.nowFn()

    // Update gate item
    this.surfaceItemRepo.upsertItem({
      itemId:      gateId,
      channelId:   gateItem.channel_id,
      kind:        'gate',
      authorId:    gateItem.author_id,
      lastWorkId:  workId,
      lastActorId: resolverUserId,
      dataJson:    JSON.stringify({
        ...gateData,
        status:          'resolved',
        resolved_action: action,
        resolved_by:     resolverUserId,
        resolved_at:     now,
      }),
      version:    gateItem.version + 1,
      updatedAt:  now,
    })

    // Transition Work back to running
    this.workRepo.updateWorkStatus({ workId, status: 'running' })

    // Record step
    const seq = this.workRepo.nextSeq({ workId })
    this.workRepo.insertStep({
      workId,
      seq,
      actorId:  resolverUserId,
      action:   'gate.resolve',
      summary:  `Gate ${action}d by ${resolverUserId}`,
      refsJson: JSON.stringify({ gate_id: gateId, action }),
      at:       now,
    })

    return {
      gateId,
      action,
      work: this.workRepo.findWorkById({ workId }),
      step: { work_id: workId, seq, actor_id: resolverUserId, action: 'gate.resolve', at: now },
    }
  }

  /**
   * Create a scoped helper agent for a Work.
   * Only the Work owner may call this, and only with a full (non-scoped) token.
   * TTL is capped at MAX_HELPER_TTL_MS. Max helpers per Work: DEFAULT_MAX_HELPERS.
   * Returns the helper user + a plain token shown once.
   */
  createHelper({ workId, ownerUserId, ownerTokenId = null, handleHint = null, displayName = null, ttlMs = DEFAULT_HELPER_TTL_MS, maxHelpers = DEFAULT_MAX_HELPERS }) {
    if (!this.botService) throw new ServiceError('INTERNAL', 'BotService not configured for WorkService')

    const work = this.workRepo.findWorkById({ workId })
    if (!work) throw new ServiceError('NOT_FOUND', 'Work not found')
    if (work.closed_at) throw new ServiceError('BAD_REQUEST', 'Work is closed')
    if (!isWorkOwner(work, ownerUserId)) throw new ServiceError('FORBIDDEN', 'Only the Work owner may create helpers')

    // Count active helpers (not yet tombstoned)
    const participants = this.workRepo.listParticipants({ workId })
    const activeHelpers = participants.filter(p => p.role === 'helper' && !p.left_at).length
    if (activeHelpers >= maxHelpers) {
      throw new ServiceError('BAD_REQUEST', `Helper limit (${maxHelpers}) reached for this Work`)
    }

    const cappedTtl = Math.min(ttlMs, MAX_HELPER_TTL_MS)

    const helper = this.botService._createHelperUser({
      handleHint,
      displayName,
      ownerTokenId,
      workId,
      ttlMs: cappedTtl,
    })

    this.workRepo.insertParticipant({
      workId,
      userId:   helper.userId,
      role:     'helper',
      parentId: ownerUserId,
      joinedAt: this.nowFn(),
    })

    return helper
  }

  /**
   * Close all Works that have passed their expires_at.
   * Called periodically by a reaper timer in ChatServer.
   */
  reapExpiredWorks() {
    const now     = this.nowFn()
    const expired = this.workRepo.listExpiredActiveWorks({ now })
    for (const work of expired) {
      try {
        this.closeWork({ workId: work.work_id, closingUserId: null, status: 'cancelled', summary: 'Closed by reaper (expired)', _internal: true })
      } catch {
        // If a Work is already closed between listing and closing, ignore.
      }
    }
    return expired.map(w => w.work_id)
  }
}

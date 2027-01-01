/**
 * Work surface WS handlers.
 *
 * Frame types handled here:
 *   work.open            → work.opened (broadcast to channel)
 *   work.helper_create   → work.helper_create_result (reply to sender only — token shown once)
 *   work.item_upsert     → surface.item_upserted (broadcast to channel)
 *   work.step            → work.step_recorded (broadcast to channel)
 *   work.close           → work.closed (broadcast to channel)
 *   surface.get          → surface.get_result (reply to sender)
 *   work.get             → work.get_result (reply to sender)
 */

export function handleWorkOpen(ws, msg, ctx) {
  const { workService, channelService, messageService, sendWs, publishChannel } = ctx
  const { channel_id, title, source_msg_id } = msg.body || {}

  if (!channelService.isMember(channel_id, ws.data.userId)) {
    return sendWs(ws, { t: 'error', reply_to: msg.id, ok: false, body: { code: 'FORBIDDEN', message: 'Not a channel member' } })
  }

  const work = workService.openWork({
    channelId:    channel_id,
    ownerUserId:  ws.data.userId,
    sourceMsgId:  source_msg_id ?? null,
    title,
  })

  sendWs(ws, { t: 'work.open_result', reply_to: msg.id, ok: true, body: { work_id: work.work_id, channel_id, title: work.title, status: work.status } })

  publishChannel(channel_id, {
    t: 'work.opened', ok: true,
    body: { work_id: work.work_id, channel_id, title: work.title, owner_user_id: work.owner_user_id, status: work.status, created_at: work.created_at },
  })

  // Milestone message in chat
  messageService?.sendMessage({
    channelId: channel_id, userId: ws.data.userId,
    text:      `▶ Work started: *${work.title}*`,
    card:      null, priority: 'normal', attachments: [], parentMsgId: null,
  })
}

export function handleWorkHelperCreate(ws, msg, ctx) {
  const { workService, sendWs } = ctx
  const { work_id, handle_hint, display_name, ttl_ms } = msg.body || {}

  // Scoped tokens cannot create helpers — enforced by the scope guard in ChatServer,
  // but also explicitly here for defence in depth.
  if (ws.data.tokenScope) {
    return sendWs(ws, { t: 'error', reply_to: msg.id, ok: false, body: { code: 'FORBIDDEN', message: 'Scoped tokens cannot create helpers' } })
  }

  const helper = workService.createHelper({
    workId:      work_id,
    ownerUserId: ws.data.userId,
    handleHint:  handle_hint  ?? null,
    displayName: display_name ?? null,
    ttlMs:       ttl_ms       ?? undefined,
  })

  // Token is returned once — the caller must save it immediately.
  sendWs(ws, {
    t: 'work.helper_create_result', reply_to: msg.id, ok: true,
    body: {
      user_id:      helper.userId,
      handle:       helper.handle,
      display_name: helper.displayName,
      token:        helper.token,
      token_id:     helper.tokenId,
      expires_at:   helper.expiresAt,
    },
  })
}

export function handleWorkItemUpsert(ws, msg, ctx) {
  const { workService, sendWs, publishChannel } = ctx
  const { work_id, item_id, kind, data, base_version } = msg.body || {}

  const item = workService.upsertItem({
    workId:      work_id,
    itemId:      item_id ?? null,
    kind,
    data,
    baseVersion: base_version ?? null,
    actorId:     ws.data.userId,
  })

  const work = workService.getWork({ workId: work_id })

  sendWs(ws, { t: 'work.item_upsert_result', reply_to: msg.id, ok: true, body: { item_id: item.item_id, version: item.version } })

  publishChannel(work.channel_id, {
    t: 'surface.item_upserted', ok: true,
    body: { item_id: item.item_id, channel_id: item.channel_id, work_id, kind: item.kind, data: JSON.parse(item.data_json), version: item.version, updated_at: item.updated_at, actor_id: ws.data.userId },
  })
}

export function handleWorkStep(ws, msg, ctx) {
  const { workService, sendWs, publishChannel } = ctx
  const { work_id, action, summary, refs } = msg.body || {}

  const step = workService.appendStep({
    workId:  work_id,
    actorId: ws.data.userId,
    action,
    summary,
    refs:    refs ?? null,
  })

  const work = workService.getWork({ workId: work_id })

  sendWs(ws, { t: 'work.step_result', reply_to: msg.id, ok: true, body: { work_id, seq: step.seq } })

  publishChannel(work.channel_id, {
    t: 'work.step_recorded', ok: true,
    body: { work_id, seq: step.seq, actor_id: step.actor_id, action: step.action, summary: step.summary, refs: step.refs, at: step.at },
  })
}

export function handleWorkClose(ws, msg, ctx) {
  const { workService, messageService, sendWs, publishChannel } = ctx
  const { work_id, status, summary } = msg.body || {}

  const closed = workService.closeWork({
    workId:        work_id,
    closingUserId: ws.data.userId,
    status,
    summary:       summary ?? null,
  })

  sendWs(ws, { t: 'work.close_result', reply_to: msg.id, ok: true, body: { work_id, status: closed.status, closed_at: closed.closed_at } })

  publishChannel(closed.channel_id, {
    t: 'work.closed', ok: true,
    body: { work_id, channel_id: closed.channel_id, status: closed.status, closed_at: closed.closed_at },
  })

  // Milestone message in chat
  const icon = closed.status === 'done' ? '✓' : closed.status === 'failed' ? '✗' : '○'
  messageService?.sendMessage({
    channelId: closed.channel_id, userId: ws.data.userId,
    text:      `${icon} Work ${closed.status}: *${closed.title}*`,
    card:      null, priority: 'normal', attachments: [], parentMsgId: null,
  })
}

export function handleSurfaceGet(ws, msg, ctx) {
  const { workService, channelService, sendWs } = ctx
  const { channel_id } = msg.body || {}

  if (!channelService.canAccessChannel(channel_id, ws.data.userId, ws.data.roles ?? [])) {
    return sendWs(ws, { t: 'error', reply_to: msg.id, ok: false, body: { code: 'FORBIDDEN', message: 'Cannot access channel' } })
  }

  const items = workService.getSurface({ channelId: channel_id })
  sendWs(ws, { t: 'surface.get_result', reply_to: msg.id, ok: true, body: { channel_id, items } })
}

export function handleWorkGateRequest(ws, msg, ctx) {
  const { workService, messageService, sendWs, publishChannel } = ctx
  const { work_id, question, actions } = msg.body || {}

  const { gateId, work } = workService.requestGate({
    workId:      work_id,
    ownerUserId: ws.data.userId,
    question,
    actions,
  })

  sendWs(ws, { t: 'work.gate_request_result', reply_to: msg.id, ok: true, body: { work_id, gate_id: gateId } })

  publishChannel(work.channel_id, {
    t: 'work.gate_requested', ok: true,
    body: { work_id, channel_id: work.channel_id, gate_id: gateId, question, actions },
  })

  // Broadcast the gate surface item so all clients render the gate card immediately
  const gateItem = workService.getSurface({ channelId: work.channel_id })
    .find(i => i.item_id === gateId)
  if (gateItem) {
    publishChannel(work.channel_id, {
      t: 'surface.item_upserted', ok: true,
      body: { item_id: gateId, channel_id: work.channel_id, work_id, kind: 'gate', data: gateItem.data, version: gateItem.version, updated_at: gateItem.updated_at, actor_id: ws.data.userId },
    })
  }

  // Milestone message in chat
  messageService?.sendMessage({
    channelId: work.channel_id, userId: ws.data.userId,
    text:      `⏸ Approval needed: *${question}*`,
    card:      null, priority: 'normal', attachments: [], parentMsgId: null,
  })
}

export function handleWorkGateResolve(ws, msg, ctx) {
  const { workService, sendWs, publishChannel } = ctx
  const { work_id, gate_id, action } = msg.body || {}

  const result = workService.resolveGate({
    workId:        work_id,
    gateId:        gate_id,
    action,
    resolverUserId: ws.data.userId,
    resolverRoles:  ws.data.roles ?? [],
  })

  sendWs(ws, { t: 'work.gate_resolve_result', reply_to: msg.id, ok: true, body: { work_id, gate_id, action } })

  publishChannel(result.work.channel_id, {
    t: 'work.gate_resolved', ok: true,
    body: { work_id, channel_id: result.work.channel_id, gate_id, action, resolved_by: ws.data.userId },
  })

  // Broadcast updated gate surface item so all clients see the resolved state
  const updatedGate = workService.getSurface({ channelId: result.work.channel_id })
    .find(i => i.item_id === gate_id)
  if (updatedGate) {
    publishChannel(result.work.channel_id, {
      t: 'surface.item_upserted', ok: true,
      body: { item_id: gate_id, channel_id: result.work.channel_id, work_id, kind: 'gate', data: updatedGate.data, version: updatedGate.version, updated_at: updatedGate.updated_at, actor_id: ws.data.userId },
    })
  }
}

export function handleWorkGet(ws, msg, ctx) {
  const { workService, channelService, sendWs } = ctx
  const { work_id } = msg.body || {}

  const work = workService.getWork({ workId: work_id })

  if (!channelService.canAccessChannel(work.channel_id, ws.data.userId, ws.data.roles ?? [])) {
    return sendWs(ws, { t: 'error', reply_to: msg.id, ok: false, body: { code: 'FORBIDDEN', message: 'Cannot access channel' } })
  }

  sendWs(ws, { t: 'work.get_result', reply_to: msg.id, ok: true, body: work })
}

export function handleWorkReplay(ws, msg, ctx) {
  const { workService, channelService, sendWs } = ctx
  const { work_id, seq } = msg.body || {}

  const result = workService.getWorkReplay({ workId: work_id, seq: seq ?? null })

  if (!channelService.canAccessChannel(result.work.channel_id, ws.data.userId, ws.data.roles ?? [])) {
    return sendWs(ws, { t: 'error', reply_to: msg.id, ok: false, body: { code: 'FORBIDDEN', message: 'Cannot access channel' } })
  }

  sendWs(ws, {
    t: 'work.replay_result', reply_to: msg.id, ok: true,
    body: {
      work_id,
      seq:         result.replaySeq,
      total_steps: result.totalSteps,
      steps:       result.steps,
      items:       result.items,
    },
  })
}

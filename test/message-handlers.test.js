import { test, expect } from 'bun:test'
import { handleMsgSend } from '../src/ws/handlers/messageHandlers.js'
import { renderMarkdown } from '../src/markdown.js'

function makeCtx(overrides = {}) {
  const ctx = {
    messageService: {
      sendMessage: () => ({ msg_id: 'm_1', seq: 1, ts: 1000, priority: false, attachments: [] }),
    },
    sendWs:               () => {},
    publishChannel:       () => {},
    notifyChannelActivity: () => {},
    ...overrides,
  }
  // deliverMessage simulates ChatServer.deliverMessage using the ctx stubs above,
  // so assertions on publishChannel / notifyChannelActivity continue to work.
  if (!ctx.deliverMessage) {
    ctx.deliverMessage = ({ channelId, userId, displayName, result, text }) => {
      const renderedText = text?.trim() ? renderMarkdown(text).html : ''
      const eventBody = {
        msg_id: result.msg_id, channel_id: channelId, channel_kind: null,
        seq: result.seq, user_id: userId, user_display_name: displayName,
        ts: result.ts, text, rendered_text: renderedText,
        priority: result.priority, attachments: result.attachments ?? [],
        parent_msg_id: result.parent_msg_id ?? null,
        ...(result.card ? { card: result.card } : {}),
      }
      ctx.publishChannel(channelId, { t: 'msg.event', ok: true, body: eventBody })
      if (!result.parent_msg_id) {
        ctx.notifyChannelActivity?.({ channelId, senderId: userId, msgId: result.msg_id, seq: result.seq, ts: result.ts })
      }
    }
  }
  return ctx
}

const ws = { data: { userId: 'u1', displayName: 'Alice' } }

test('handleMsgSend broadcasts rendered_text with HTML for code blocks', () => {
  let published = null
  const ctx = makeCtx({ publishChannel: (_channelId, msg) => { published = msg } })
  const msg = { id: 'msg1', body: { channel_id: 'c1', text: '```js\nconsole.log("hi")\n```', client_msg_id: 'cm1' } }

  handleMsgSend(ws, msg, ctx)

  expect(published.body.rendered_text).toBeString()
  expect(published.body.rendered_text).toContain('<code')
})

test('handleMsgSend includes raw text alongside rendered_text', () => {
  let published = null
  const ctx = makeCtx({ publishChannel: (_channelId, msg) => { published = msg } })
  const rawText = '```js\nconsole.log("hi")\n```'
  const msg = { id: 'msg1', body: { channel_id: 'c1', text: rawText, client_msg_id: 'cm1' } }

  handleMsgSend(ws, msg, ctx)

  expect(published.body.text).toBe(rawText)
})

test('handleMsgSend notifies channel activity for a top-level message', () => {
  const calls = []
  const ctx = makeCtx({ notifyChannelActivity: (args) => calls.push(args) })
  handleMsgSend(ws, { id: 'msg1', body: { channel_id: 'c1', text: 'hello', client_msg_id: 'cm1' } }, ctx)
  expect(calls).toEqual([{ channelId: 'c1', senderId: 'u1', msgId: 'm_1', seq: 1, ts: 1000 }])
})

test('handleMsgSend does not notify channel activity for thread replies', () => {
  const calls = []
  const ctx = makeCtx({
    messageService: { sendMessage: () => ({ msg_id: 'm_2', seq: 2, ts: 2000, priority: false, attachments: [], parent_msg_id: 'm_1' }) },
    notifyChannelActivity: (args) => calls.push(args),
  })
  handleMsgSend(ws, { id: 'msg2', body: { channel_id: 'c1', text: 'reply', client_msg_id: 'cm2', parent_msg_id: 'm_1' } }, ctx)
  expect(calls).toEqual([])
})

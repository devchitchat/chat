import { test, expect } from 'bun:test'
import { handleMsgSend } from '../src/ws/handlers/messageHandlers.js'

function makeCtx(overrides = {}) {
  return {
    messageService: {
      sendMessage: () => ({ msg_id: 'm_1', seq: 1, ts: 1000, priority: false, attachments: [] }),
    },
    deliveryService: { advance: () => {} },
    sendWs: () => {},
    publishChannel: () => {},
    dispatchMentions: () => {},
    ...overrides,
  }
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

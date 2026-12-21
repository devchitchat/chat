import { test, expect, beforeEach } from 'bun:test'
import { Database } from 'bun:sqlite'
import { initDb } from '../src/db/initDb.js'
import { runMigrations } from '../src/db/runMigrations.js'
import { createLogger } from '../src/util/logger.js'
import { ChatServer } from '../src/ws/ChatServer.js'

let chat, published, alice, bob, carol, general

async function makeUser(handle, inviteToken) {
  const r = await chat.auth.redeemInvite({ inviteToken, profile: { handle, display_name: handle }, password: 'pw-' + handle })
  return r.user
}

beforeEach(async () => {
  const db = new Database(':memory:')
  initDb(db)
  await runMigrations(db)
  chat = new ChatServer({ db, logger: createLogger() })
  published = []
  chat.attachServer({ publish: (topic, payload) => published.push({ topic, msg: JSON.parse(payload) }) })

  alice = await makeUser('alice', chat.auth.bootstrapToken)
  bob   = await makeUser('bob',   chat.auth.createInvite({ createdByUserId: alice.user_id }).inviteToken)
  carol = await makeUser('carol', chat.auth.createInvite({ createdByUserId: alice.user_id }).inviteToken)
  general = chat.channelService.createChannel({ kind: 'text', name: 'general', createdByUserId: alice.user_id })
  chat.channelService.joinChannel({ channelId: general.channel_id, userId: bob.user_id })
  chat.channelService.joinChannel({ channelId: general.channel_id, userId: carol.user_id })
})

const activity = () => published.filter(p => p.msg.t === 'channel.activity')

test('notifies every active member except the sender, on their user topic', () => {
  chat.notifyChannelActivity({ channelId: general.channel_id, senderId: alice.user_id, msgId: 'm_1', seq: 7, ts: 1234 })
  expect(activity().map(p => p.topic).sort()).toEqual([`user:${bob.user_id}`, `user:${carol.user_id}`].sort())
  expect(activity()[0].msg.body).toEqual({ channel_id: general.channel_id, msg_id: 'm_1', seq: 7, user_id: alice.user_id, ts: 1234 })
})

test('carries no message content', () => {
  chat.notifyChannelActivity({ channelId: general.channel_id, senderId: alice.user_id, msgId: 'm_1', seq: 7, ts: 1234 })
  for (const p of activity()) expect(Object.keys(p.msg.body).sort()).toEqual(['channel_id', 'msg_id', 'seq', 'ts', 'user_id'])
})

test('skips members who left the channel', () => {
  chat.channelService.leaveChannel({ channelId: general.channel_id, userId: carol.user_id })
  chat.notifyChannelActivity({ channelId: general.channel_id, senderId: alice.user_id, msgId: 'm_1', seq: 7, ts: 1234 })
  expect(activity().map(p => p.topic)).toEqual([`user:${bob.user_id}`])
})

import { test, expect, beforeEach } from 'bun:test'
import { AppModel } from '../pages/public/client/model/AppModel.js'
import * as Ev from '../pages/public/client/model/events.js'

let model, events

beforeEach(() => {
  model = new AppModel()
  model.setIdentity({ userId: 'u_me', userHandle: 'me' })
  model.selectChannel('c_current', { name: 'joeyguerra' })
  events = 0
  model.addEventListener(Ev.UNREAD_UPDATED, () => events++)
})

test('activity in another channel marks it unread', () => {
  model.noteChannelActivity({ channelId: 'c_general', userId: 'u_other' })
  expect(model.channelUnread.has('c_general')).toBe(true)
  expect(events).toBe(1)
})

test('activity in the channel being viewed does not mark it unread', () => {
  model.noteChannelActivity({ channelId: 'c_current', userId: 'u_other' })
  expect(model.channelUnread.size).toBe(0)
  expect(events).toBe(0)
})

test("the user's own messages (e.g. from another device) don't mark it unread", () => {
  model.noteChannelActivity({ channelId: 'c_general', userId: 'u_me' })
  expect(model.channelUnread.size).toBe(0)
})

test('DMs are left to the existing DM unread handling', () => {
  model.setDms([{ channel_id: 'c_dm', name: 'bob' }])
  model.noteChannelActivity({ channelId: 'c_dm', userId: 'u_other' })
  expect(model.channelUnread.size).toBe(0)
})

test('repeated activity only notifies once', () => {
  model.noteChannelActivity({ channelId: 'c_general', userId: 'u_other' })
  model.noteChannelActivity({ channelId: 'c_general', userId: 'u_other' })
  expect(events).toBe(1)
})

test('opening the channel clears it', () => {
  model.noteChannelActivity({ channelId: 'c_general', userId: 'u_other' })
  model.clearChannelUnread('c_general')
  expect(model.channelUnread.has('c_general')).toBe(false)
  expect(events).toBe(2)
})

/**
 * MessageListView.js — renders the main channel message list.
 *
 * Listens to AppModel events and updates the DOM. All user-action events are
 * delegated through MessageInteractions → dispatched to ChatController.
 *
 * Owned DOM:  #messages (the scrollable message list)
 *             #load-more-sentinel (IntersectionObserver trigger)
 *
 * Model events handled:
 *   message-added      → append message
 *   message-updated    → update text + edited marker
 *   message-deleted    → remove article
 *   reactions-updated  → re-render reaction bar
 *   messages-prepended → prepend older messages, adjust scroll
 *   channel-selected   → clear and re-render cached messages for new channel
 *   loading-more-changed → show/hide sentinel
 */

import * as Ev from '../model/events.js'
import {
  makeMessageEl, renderAttachment, escHtml,
  utcDateKey, makeDateSeparator, applyInlineRenderingToTextNodes, applyAvatarToEl,
} from '../shared/messages.js'
import { makeAgentCardEl, updateAgentCard } from './AgentCardView.js'
import { attachMessageInteractions, cancelActiveEdit } from './shared/MessageInteractions.js'
import { renderQuickPicksSlot } from './shared/EmojiPickerSingleton.js'
import { dispatch } from '../controllers/ChatController.js'

export class MessageListView {
  #model
  #el           // #messages container
  #sentinelEl   // #load-more-sentinel
  #observer     // IntersectionObserver
  #channelId    // currently rendered channel

  /**
   * @param {AppModel}   model
   * @param {HTMLElement} messagesEl    — #messages
   * @param {HTMLElement} sentinelEl    — #load-more-sentinel
   */
  constructor(model, messagesEl, sentinelEl) {
    this.#model      = model
    this.#el         = messagesEl
    this.#sentinelEl = sentinelEl
    this.#channelId  = model.currentChannelId

    this.#bindModelEvents()
    this.#bindDocumentEvents()
    this.#setupPagination()
    attachMessageInteractions(messagesEl, { model })
    this.#hydrateExisting()
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Model event bindings
  // ─────────────────────────────────────────────────────────────────────────

  #bindModelEvents() {
    const m = this.#model

    m.addEventListener(Ev.CHANNEL_SELECTED,    e => this.#onChannelSelected(e.detail))
    m.addEventListener(Ev.MESSAGE_ADDED,       e => this.#onMessageAdded(e.detail))
    m.addEventListener(Ev.MESSAGE_UPDATED,     e => this.#onMessageUpdated(e.detail))
    m.addEventListener(Ev.MESSAGE_DELETED,     e => this.#onMessageDeleted(e.detail))
    m.addEventListener(Ev.REACTIONS_UPDATED,   e => this.#onReactionsUpdated(e.detail))
    m.addEventListener(Ev.MESSAGES_PREPENDED,  e => this.#onMessagesPrepended(e.detail))
    m.addEventListener(Ev.LOADING_MORE_CHANGED, e => this.#onLoadingMoreChanged(e.detail))
    m.addEventListener(Ev.MEMBERS_UPDATED,     () => this.#reapplyMentions())
    m.addEventListener(Ev.REPLY_COUNT_UPDATED, e => {
      const article = this.#el.querySelector(`[data-msg-id="${e.detail.msgId}"]`)
      if (article) _updateReplyCountLink(article, e.detail.count)
    })
    m.addEventListener(Ev.PROFILE_UPDATED,     e => this.#onProfileUpdated(e.detail))
    m.addEventListener(Ev.COMPOSE_OVERLAY_CHANGED, e => { if (this.#el) this.#el.hidden = e.detail.open })
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Document event bindings
  // ─────────────────────────────────────────────────────────────────────────

  #bindDocumentEvents() {
    // Scroll to and highlight the parent message when a thread is opened
    document.addEventListener('open-thread', e => {
      const { msgId } = e.detail
      const el = this.#el?.querySelector(`[data-msg-id="${msgId}"]`)
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' })
        el.classList.add('msg-highlight')
        setTimeout(() => el.classList.remove('msg-highlight'), 1500)
      }
    })
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Hydrate seed messages already in the DOM (SSR)
  // ─────────────────────────────────────────────────────────────────────────

  #hydrateExisting() {
    const model  = this.#model
    const userId = model.userId
    let prevDateKey  = null

    for (const article of this.#el.querySelectorAll('article.message')) {
      if (article.dataset.hydrated) continue
      article.dataset.hydrated = '1'

      // Inject avatar if not already there
      if (!article.querySelector('.msg-avatar')) {
        const msgUserId   = article.dataset.userId ?? ''
        const displayName = article.querySelector('.message-handle')?.textContent?.trim() ?? '?'
        const avatar = document.createElement('div')
        avatar.className = 'msg-avatar'
        avatar.setAttribute('aria-hidden', 'true')
        avatar.dataset.avatarUser = msgUserId
        const avatarData = this.#model.getMemberAvatar(msgUserId)
        applyAvatarToEl(avatar, avatarData, displayName)
        article.prepend(avatar)
      } else {
        // Backfill data-avatar-user attribute on SSR-rendered avatars
        const avatarEl = article.querySelector('.msg-avatar')
        if (avatarEl && !avatarEl.dataset.avatarUser && article.dataset.userId) {
          avatarEl.dataset.avatarUser = article.dataset.userId
        }
      }

      // DM trigger on non-self handles
      const handle = article.querySelector('.message-handle[data-user-id]')
      if (handle && handle.dataset.userId !== userId) {
        handle.classList.add('dm-trigger')
        handle.title = 'Send a direct message'
      }

      // Hover toolbar if missing
      if (!article.querySelector('.message-hover-actions')) {
        _addHoverToolbar(article, userId)
      }

      // Seed model from SSR data-reply-count — fires REPLY_COUNT_UPDATED which
      // renders the link via the event listener (idempotent, handles 0 correctly).
      const replyCount = parseInt(article.dataset.replyCount ?? '0', 10)
      this.#model.setReplyCount(article.dataset.msgId, replyCount)

      // Inline rendering (@mentions, URLs) on server-rendered text
      const textEl = article.querySelector('.message-text')
      if (textEl) applyInlineRenderingToTextNodes(textEl, { userHandle: model.userHandle, knownHandles: model.knownHandles })

      // Attachments from data-attachments JSON
      const raw = article.dataset.attachments
      if (raw) {
        let attachments
        try { attachments = JSON.parse(raw) } catch { attachments = null }
        if (Array.isArray(attachments) && attachments.length > 0) {
          attachments.forEach(a => article.insertAdjacentHTML('beforeend', renderAttachment(a)))
        }
      }

      // Reaction bar
      const rawReactions = article.dataset.reactions
      if (article.dataset.msgId) {
        let reactions = []
        if (rawReactions) {
          try { reactions = JSON.parse(rawReactions) } catch { reactions = [] }
        }
        renderReactionBar(article, reactions, article.dataset.msgId)
      }

      _enableTaskCheckboxes(article)
      _renderQuickPicks(article)

      // Local-timezone time
      const ts = parseInt(article.querySelector('time')?.getAttribute('datetime') ?? '0', 10)
      if (ts) {
        const timeEl = article.querySelector('.message-time')
        if (timeEl) {
          const localTime = new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          const editedSpan = timeEl.querySelector('.message-edited')
          timeEl.textContent = localTime
          if (editedSpan) timeEl.appendChild(editedSpan)
        }
        const dateKey = utcDateKey(ts)
        if (prevDateKey && dateKey !== prevDateKey) {
          article.before(makeDateSeparator(dateKey))
        }
        prevDateKey = dateKey
      }

      // Card upgrade: SSR renders all messages as plain articles. If this message
      // has card data, replace it in-place with a proper agent card article so
      // that refreshed pages show cards the same as live-streamed ones.
      const cardJson = article.dataset.card
      if (cardJson) {
        try {
          const card = JSON.parse(cardJson)
          if (card.status) {
            const msg = {
              msg_id:            article.dataset.msgId,
              seq:               parseInt(article.dataset.seq ?? '0', 10),
              user_id:           article.dataset.userId ?? '',
              user_display_name: article.querySelector('.message-handle')?.textContent?.trim() ?? '',
              ts:                parseInt(article.querySelector('time')?.getAttribute('datetime') ?? '0', 10),
              text:              article.dataset.rawText ?? '',
              rendered_text:     article.querySelector('.message-text')?.innerHTML ?? '',
              edited_at:         article.dataset.editedAt || null,
              card,
            }
            const ctx = {
              userId:           model.userId,
              userHandle:       model.userHandle,
              knownHandles:     model.knownHandles,
              getAvatar:        uid => model.getMemberAvatar(uid),
              channelId:      this.#channelId,
              getHandle:      uid => model.members.find(m => m.user_id === uid)?.handle
                                  ?? model.bots.find(b => b.user_id === uid)?.handle
                                  ?? null,
              getDisplayName: uid => model.members.find(m => m.user_id === uid)?.display_name
                                  ?? model.bots.find(b => b.user_id === uid)?.display_name
                                  ?? uid,
              channelId:      this.#channelId,
              getHandle:      uid => model.members.find(m => m.user_id === uid)?.handle
                                  ?? model.bots.find(b => b.user_id === uid)?.handle
                                  ?? null,
              getDisplayName: uid => model.members.find(m => m.user_id === uid)?.display_name
                                  ?? model.bots.find(b => b.user_id === uid)?.display_name
                                  ?? uid,
            }
            const cardArticle = makeAgentCardEl(msg, ctx)
            cardArticle.dataset.hydrated = '1'
            article.replaceWith(cardArticle)
          }
        } catch { /* invalid card JSON — leave as plain message */ }
      }
    }

    // Scroll to bottom on initial load.
    // Double-rAF: first rAF lets the browser compute flex heights; second rAF
    // fires after those dimensions are stable so scrollHeight is accurate.
    // Direct scrollTop assignment bypasses CSS scroll-behavior:smooth.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        this.#el.scrollTop = this.#el.scrollHeight
      })
    })
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Pagination (IntersectionObserver on sentinel)
  // ─────────────────────────────────────────────────────────────────────────

  #setupPagination() {
    if (!this.#sentinelEl) return

    this.#observer = new IntersectionObserver(entries => {
      if (!entries[0].isIntersecting) return
      if (this.#model.loadingMore) return
      const channelId  = this.#model.currentChannelId
      const beforeSeq  = this.#model.oldestSeqFor(channelId)
      if (beforeSeq <= 1) return
      dispatch('load-more', { channelId, beforeSeq })
    }, { root: this.#el, threshold: 0.1 })

    // Only observe if the server said there are more messages
    if (!this.#sentinelEl.hidden) {
      this.#observer.observe(this.#sentinelEl)
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Event handlers
  // ─────────────────────────────────────────────────────────────────────────

  #onChannelSelected({ channelId }) {
    // router.js replaces #messages.innerHTML on each navigation, which detaches the
    // old #load-more-sentinel. Re-look it up so we never insert into a detached node.
    this.#sentinelEl = this.#el?.querySelector('#load-more-sentinel')
    this.#observer?.disconnect()

    this.#channelId = channelId
    cancelActiveEdit()

    // Every channel switch goes through router.js, which has already replaced
    // #messages with the server's latest page for this channel. Always hydrate
    // that. Don't re-render from the model cache: it only holds messages that
    // arrived live (not the SSR history), and clearing #messages to rebuild it
    // detached the sentinel, so the rebuilt list went nowhere and the channel
    // showed up empty.
    this.#hydrateExisting()
    this.#reapplyMentions()
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        this.#el.scrollTop = this.#el.scrollHeight
      })
    })

    // Reset pagination sentinel for the new channel
    const hasMore = this.#model.hasMoreFor(channelId)
    if (this.#sentinelEl) {
      this.#sentinelEl.hidden = !hasMore
      if (hasMore) this.#observer?.observe(this.#sentinelEl)
      else         this.#observer?.unobserve(this.#sentinelEl)
    }
  }

  #onMessageAdded({ channelId, message }) {
    if (channelId !== this.#channelId) return
    if (this.#el.querySelector(`[data-msg-id="${message.msg_id}"]`)) return

    // Date separator if day changed
    const dateKey = utcDateKey(message.ts)
    const lastMsg = this.#el.querySelector('article.message:last-of-type')
    if (lastMsg) {
      const lastTs = parseInt(lastMsg.querySelector('time')?.getAttribute('datetime') ?? '0', 10)
      if (lastTs && utcDateKey(lastTs) !== dateKey) {
        this.#el.appendChild(makeDateSeparator(dateKey))
      }
    }

    const ctx = {
      userId:           this.#model.userId,
      userHandle:       this.#model.userHandle,
      knownHandles:     this.#model.knownHandles,
      getAvatar:        uid => this.#model.getMemberAvatar(uid),
      channelId,
      getHandle:      uid => this.#model.members.find(m => m.user_id === uid)?.handle
                          ?? this.#model.bots.find(b => b.user_id === uid)?.handle
                          ?? null,
      getDisplayName: uid => this.#model.members.find(m => m.user_id === uid)?.display_name
                          ?? this.#model.bots.find(b => b.user_id === uid)?.display_name
                          ?? uid,
      isBot:          uid => this.#model.bots.some(b => b.user_id === uid),
    }
    let article
    if (message.msg_type === 'system') {
      article = makeSystemMsgEl(message)
    } else if (message.card) {
      article = makeAgentCardEl(message, ctx)
    } else {
      article = makeMessageEl(message, ctx)
      if (message.is_secret) article.classList.add('message--secret')
    }
    _postProcess(article, message.reactions ?? [], message.msg_id)
    this.#el.appendChild(article)
    this.#el.scrollTop = this.#el.scrollHeight
  }

  #onMessageUpdated({ channelId, message }) {
    if (channelId !== this.#channelId) return
    const article = this.#el.querySelector(`[data-msg-id="${message.msg_id}"]`)
    if (!article) return
    const ctx = {
      userHandle:     this.#model.userHandle,
      knownHandles:   this.#model.knownHandles,
      channelId,
      viewerId:       this.#model.userId,
      getHandle:      uid => this.#model.members.find(m => m.user_id === uid)?.handle
                          ?? this.#model.bots.find(b => b.user_id === uid)?.handle
                          ?? null,
      getDisplayName: uid => this.#model.members.find(m => m.user_id === uid)?.display_name
                          ?? this.#model.bots.find(b => b.user_id === uid)?.display_name
                          ?? uid,
      isBot:          uid => this.#model.bots.some(b => b.user_id === uid),
    }
    if (message.reply_count !== undefined) this.#model.setReplyCount(message.msg_id, message.reply_count)
    if (message.card) {
      updateAgentCard(article, message, ctx)
    } else if (!article.dataset.cardStatus) {
      _applyMessageUpdate(article, message, ctx)
    }
    // else: card article but server sent no card — keep existing card display intact
  }

  #onMessageDeleted({ channelId, msgId }) {
    if (channelId !== this.#channelId) return
    this.#el.querySelector(`[data-msg-id="${msgId}"]`)?.remove()
  }

  #onProfileUpdated({ userId, avatar_initials, avatar_color, avatar_url, display_name }) {
    const avatarData = { avatar_initials: avatar_initials ?? null, avatar_color: avatar_color ?? null, avatar_url: avatar_url ?? null }
    for (const el of this.#el.querySelectorAll(`[data-avatar-user="${CSS.escape(userId)}"]`)) {
      applyAvatarToEl(el, avatarData, display_name ?? '')
    }
  }

  #onReactionsUpdated({ msgId, channelId, reactions }) {
    if (channelId !== this.#channelId) return
    const article = this.#el.querySelector(`[data-msg-id="${msgId}"]`)
    if (article) renderReactionBar(article, reactions, msgId)

    // Also update reply-count link if reactions belong to a parent msg
    // (No action needed here — reply-count updates come via model.updateMessage)
  }

  #onMessagesPrepended({ channelId, messages, hasMore }) {
    if (channelId !== this.#channelId) return

    const prevHeight = this.#el.scrollHeight
    const fragment   = _buildMessageFragment(messages, this.#model)

    if (this.#sentinelEl) {
      this.#sentinelEl.after(fragment)
    } else {
      this.#el.prepend(fragment)
    }

    // Maintain scroll position
    this.#el.scrollTop += this.#el.scrollHeight - prevHeight

    // Show/hide sentinel
    if (this.#sentinelEl) {
      this.#sentinelEl.hidden = !hasMore
      if (!hasMore) this.#observer?.unobserve(this.#sentinelEl)
    }
  }

  #onLoadingMoreChanged(_e) {
    // The sentinel visibility is managed in #onMessagesPrepended.
    // Nothing to do here unless we want a loading spinner.
  }

  #reapplyMentions() {
    const { userHandle, knownHandles } = this.#model
    for (const textEl of this.#el.querySelectorAll('.message-text')) {
      applyInlineRenderingToTextNodes(textEl, { userHandle, knownHandles })
    }
    // Stamp agent pills on any handle that belongs to a bot — covers SSR messages
    // and messages that rendered before bot.list_result arrived.
    const botIds = new Set(this.#model.bots.map(b => b.user_id))
    for (const handle of this.#el.querySelectorAll('.message-handle[data-user-id]')) {
      const uid = handle.dataset.userId
      const haspill = !!handle.querySelector('.agent-pill')
      if (botIds.has(uid) && !haspill) {
        handle.insertAdjacentHTML('beforeend', ' <span class="agent-pill">Agent</span>')
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared helpers (module-private)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Build a fragment from an array of message objects (already in the model).
 */
function _buildMessageFragment(msgs, model) {
  const fragment   = document.createDocumentFragment()
  let   prevDate   = null

  for (const msg of msgs) {
    const dateKey = utcDateKey(msg.ts)
    if (prevDate && dateKey !== prevDate) {
      fragment.appendChild(makeDateSeparator(dateKey))
    }
    const ctx = {
      userId:         model.userId,
      userHandle:     model.userHandle,
      knownHandles:   model.knownHandles,
      getAvatar:      uid => model.getMemberAvatar(uid),
      channelId:      model.currentChannelId,
      getHandle:      uid => model.members.find(m => m.user_id === uid)?.handle
                          ?? model.bots.find(b => b.user_id === uid)?.handle
                          ?? null,
      getDisplayName: uid => model.members.find(m => m.user_id === uid)?.display_name
                          ?? model.bots.find(b => b.user_id === uid)?.display_name
                          ?? uid,
      isBot:          uid => model.bots.some(b => b.user_id === uid),
    }
    const article = msg.card ? makeAgentCardEl(msg, ctx) : makeMessageEl(msg, ctx)
    _postProcess(article, msg.reactions ?? [], msg.msg_id)
    const replyCount = model.getReplyCount(msg.msg_id)
    if (replyCount > 0) _updateReplyCountLink(article, replyCount)
    fragment.appendChild(article)
    prevDate = dateKey
  }

  return fragment
}

function _postProcess(article, reactions, msgId) {
  if (!article.querySelector('.reaction-bar')) {
    const bar = document.createElement('div')
    bar.className = 'reaction-bar'
    article.appendChild(bar)
  }
  _enableTaskCheckboxes(article)
  _renderQuickPicks(article)
  renderReactionBar(article, reactions, msgId)
}

function _enableTaskCheckboxes(article) {
  for (const cb of article.querySelectorAll('.task-list-item-checkbox[disabled]')) {
    cb.removeAttribute('disabled')
  }
}

function _renderQuickPicks(article) {
  renderQuickPicksSlot(article.querySelector('.quick-picks'))
}

function _addHoverToolbar(article, userId) {
  const toolbar = document.createElement('div')
  toolbar.className = 'message-hover-actions'
  const quickPicks = document.createElement('span')
  quickPicks.className = 'quick-picks'
  toolbar.appendChild(quickPicks)

  // Reply inline button
  const replyInlineBtn = document.createElement('button')
  replyInlineBtn.className = 'btn-reply-inline btn-icon'
  replyInlineBtn.type = 'button'
  replyInlineBtn.title = 'Reply inline'
  replyInlineBtn.setAttribute('aria-label', 'Reply inline')
  replyInlineBtn.innerHTML = '&#x21B3;'
  replyInlineBtn.addEventListener('click', e => {
    e.stopPropagation()
    const handle = article.querySelector('.message-handle')?.textContent?.trim() ?? ''
    const text   = article.querySelector('.message-text')?.textContent?.trim() ?? ''
    const msgId  = article.dataset.msgId
    document.dispatchEvent(new CustomEvent('set-reply', { detail: { msgId, handle, text } }))
    document.getElementById('message-input')?.focus()
  })
  toolbar.appendChild(replyInlineBtn)

  const replyBtn = document.createElement('button')
  replyBtn.className = 'btn-reply btn-icon'
  replyBtn.type = 'button'
  replyBtn.title = 'Reply in thread'
  replyBtn.setAttribute('aria-label', 'Reply in thread')
  replyBtn.innerHTML = '&#x21A9;'
  toolbar.appendChild(replyBtn)

  const reactBtn = document.createElement('button')
  reactBtn.className = 'btn-react btn-icon'
  reactBtn.type = 'button'
  reactBtn.title = 'Add reaction'
  reactBtn.setAttribute('aria-label', 'Add reaction')
  reactBtn.textContent = '🙂'
  toolbar.appendChild(reactBtn)

  if (article.dataset.userId === userId) {
    const actionsBtn = document.createElement('button')
    actionsBtn.className = 'btn-msg-actions btn-icon'
    actionsBtn.type = 'button'
    actionsBtn.title = 'Message actions'
    actionsBtn.textContent = '…'
    toolbar.appendChild(actionsBtn)
  }

  article.appendChild(toolbar)
  renderQuickPicksSlot(quickPicks)
}

/**
 * Apply a message update (edit) to an article element.
 */
function _applyMessageUpdate(article, message, { userHandle, knownHandles } = {}) {
  if (message.text !== undefined) {
    article.dataset.rawText = message.text
  }
  if (message.rendered_text !== undefined || message.text !== undefined) {
    const textEl = article.querySelector('.message-text')
    if (textEl) {
      const html = message.rendered_text ?? escHtml(message.text ?? '')
      textEl.innerHTML = _sanitize(html)
      applyInlineRenderingToTextNodes(textEl, { userHandle, knownHandles })
      _enableTaskCheckboxes(article)
    }
  }
  if (message.edited_at) {
    article.dataset.editedAt = message.edited_at
    const timeEl = article.querySelector('.message-time')
    if (timeEl && !timeEl.querySelector('.message-edited')) {
      const span = document.createElement('span')
      span.className = 'message-edited'
      span.textContent = '(edited)'
      timeEl.appendChild(span)
    }
  }
}

function _updateReplyCountLink(article, count) {
  let link = article.querySelector('.thread-replies-link')
  if (count > 0) {
    const label = `View ${count} ${count === 1 ? 'reply' : 'replies'}`
    if (!link) {
      link = document.createElement('a')
      link.className   = 'thread-replies-link'
      link.href        = '#'
      link.dataset.msgId = article.dataset.msgId
      const reactionBar = article.querySelector('.reaction-bar')
      if (reactionBar) article.insertBefore(link, reactionBar)
      else article.appendChild(link)
    }
    link.textContent = label
  } else if (link) {
    link.remove()
  }
}

/** Re-render the reaction bar inside an article. */
export function renderReactionBar(article, reactions, msgId) {
  const bar = article.querySelector('.reaction-bar')
  if (!bar) return
  bar.innerHTML = (reactions ?? []).map(r => `
    <button class="reaction-pill${r.reacted ? ' reacted' : ''}"
            data-emoji="${escHtml(r.emoji)}" data-msg-id="${escHtml(msgId)}"
            type="button" title="${r.count} reaction${r.count !== 1 ? 's' : ''}">
      ${r.emoji} <span class="reaction-count">${r.count}</span>
    </button>`).join('')
}

function _sanitize(html) {
  return String(html ?? '').replaceAll('<script>', '').replaceAll('</script>', '')
}

/**
 * Build a system-message element (centered timeline notice, no avatar/actions).
 * Used for secret mode toggled notices and other system events.
 */
function makeSystemMsgEl({ msg_id, text }) {
  const el = document.createElement('div')
  el.className = 'system-message'
  el.dataset.msgId = msg_id ?? ''
  el.innerHTML = `<span class="system-message-text">${escHtml(text ?? '')}</span>`
  return el
}

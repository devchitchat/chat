/**
 * WorkSurfaceView.js — renders the persistent channel Work surface.
 *
 * Owned elements:
 *   #work-surface-panel   — the surface panel (sibling of .chat-panel)
 *   #btn-surface-toggle   — the Chat | Work Surface toggle in the header
 *
 * Mode:
 *   The toggle switches between Chat mode (normal messages + composer) and
 *   Surface mode (this panel). The Work keeps running when Chat mode is active.
 */

import * as Ev from '../model/events.js'
import { dispatch } from '../controllers/ChatController.js'

// Column spans for CSS Grid auto-flow — mirrors src/core/work.js
const ITEM_COLUMN_SPANS = { plan: 1, table: 2, list: 1, map: 1, draft: 1, note: 1, gate: 2 }

export class WorkSurfaceView {
  #model
  #panelEl
  #mainContentEl
  #toggleBtn
  #liveDot
  #itemsGridEl
  #timelineEl
  #activeWorkBarEl
  #replayBannerEl
  #surfaceMode = false  // false = Chat, true = Surface

  constructor(model, panelEl, toggleBtn) {
    this.#model    = model
    this.#panelEl  = panelEl
    this.#mainContentEl = panelEl.closest('.main-content') ?? document.querySelector('.main-content')
    this.#toggleBtn = toggleBtn
    this.#liveDot  = toggleBtn?.querySelector('.surface-toggle-dot')
    this.#itemsGridEl   = panelEl.querySelector('.surface-items-grid')
    this.#timelineEl    = panelEl.querySelector('.work-timeline')
    this.#activeWorkBarEl = panelEl.querySelector('.work-active-bar')
    this.#replayBannerEl  = panelEl.querySelector('.surface-replay-banner')

    this.#bindModelEvents()
    this.#bindInteractions()
    this.#setMode(false)  // ensure surface is hidden and chat is visible on load
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Model events
  // ─────────────────────────────────────────────────────────────────────────

  #bindModelEvents() {
    this.#model.addEventListener(Ev.WORK_GATE_REQUESTED, e => {
      if (e.detail.channelId !== this.#model.currentChannelId) return
      this.#renderActiveWork(this.#model.getActiveWork(e.detail.channelId))
      // Surface item arrives via SURFACE_ITEM_UPSERTED — no extra render needed
    })

    this.#model.addEventListener(Ev.WORK_GATE_RESOLVED, e => {
      if (e.detail.channelId !== this.#model.currentChannelId) return
      this.#renderActiveWork(this.#model.getActiveWork(e.detail.channelId))
    })

    this.#model.addEventListener(Ev.CHANNEL_SELECTED, e => {
      const channelId = e.detail.channelId
      this.#renderItems(this.#model.getSurfaceItems(channelId))
      this.#renderActiveWork(this.#model.getActiveWork(channelId))
      this.#renderTimeline(channelId)
    })

    this.#model.addEventListener(Ev.SURFACE_LOADED, e => {
      if (e.detail.channelId !== this.#model.currentChannelId) return
      this.#renderItems(e.detail.items)
    })

    this.#model.addEventListener(Ev.SURFACE_ITEM_UPSERTED, e => {
      if (e.detail.channelId !== this.#model.currentChannelId) return
      this.#renderItems(this.#model.getSurfaceItems(e.detail.channelId))
    })

    this.#model.addEventListener(Ev.WORK_OPENED, e => {
      if (e.detail.channelId !== this.#model.currentChannelId) return
      this.#renderActiveWork(e.detail.work)
      this.#setLiveDot(true)
    })

    this.#model.addEventListener(Ev.WORK_CLOSED, e => {
      if (e.detail.channelId !== this.#model.currentChannelId) return
      this.#renderActiveWork(null)
      this.#setLiveDot(false)
      this.#renderTimeline(e.detail.channelId)
    })

    this.#model.addEventListener(Ev.WORK_STEP_RECORDED, e => {
      const work = this.#model.getActiveWork(this.#model.currentChannelId)
      if (work?.work_id !== e.detail.workId) return
      this.#renderTimeline(this.#model.currentChannelId)
    })

    this.#model.addEventListener(Ev.WORK_REPLAY_LOADED, e => {
      const { seq, totalSteps, steps, items } = e.detail
      this.#renderReplayBanner(seq, totalSteps)
      this.#renderItems(items)
      this.#renderTimelineFromSteps(steps)
    })

    this.#model.addEventListener(Ev.WORK_REPLAY_EXITED, () => {
      this.#hideReplayBanner()
      const channelId = this.#model.currentChannelId
      this.#renderItems(this.#model.getSurfaceItems(channelId))
      this.#renderTimeline(channelId)
    })

    // Re-render when the bot/member roster arrives — actor names are blank if the
    // surface renders before bot.list_result comes back from the server.
    this.#model.addEventListener(Ev.MEMBERS_UPDATED, () => {
      const channelId = this.#model.currentChannelId
      if (!channelId) return
      this.#renderItems(this.#model.getSurfaceItems(channelId))
      this.#renderTimeline(channelId)
    })
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Interactions
  // ─────────────────────────────────────────────────────────────────────────

  #bindInteractions() {
    this.#toggleBtn?.addEventListener('click', () => this.#toggle())

    // Gate card approve/reject buttons — delegated on the items grid
    this.#itemsGridEl?.addEventListener('click', e => {
      const btn = e.target.closest('[data-gate-action]')
      if (!btn) return
      const card = btn.closest('[data-item-id]')
      if (!card) return
      const gateId = card.dataset.itemId
      const action = btn.dataset.gateAction
      const work   = this.#model.getActiveWork(this.#model.currentChannelId)
      if (!work) return
      dispatch('work:gate_resolve', { workId: work.work_id, gateId, action })
    })

    // Timeline step clicks → replay seek
    this.#timelineEl?.addEventListener('click', e => {
      const step = e.target.closest('[data-step-seq]')
      if (!step) return
      const seq  = Number(step.dataset.stepSeq)
      const work = this.#model.getActiveWork(this.#model.currentChannelId)
      if (!work) return
      dispatch('work:replay_seek', { workId: work.work_id, seq })
    })

    // Replay banner "Back to live" button
    this.#replayBannerEl?.addEventListener('click', e => {
      if (e.target.closest('.replay-back-btn')) dispatch('work:replay_exit', {})
    })

    // Thread panel opening auto-flips back to Chat mode (Option B from the plan)
    this.#model.addEventListener(Ev.THREAD_OPENED, () => {
      if (this.#surfaceMode) this.#setMode(false)
    })
  }

  #toggle() {
    this.#setMode(!this.#surfaceMode)
  }

  #setMode(surfaceMode) {
    this.#surfaceMode = surfaceMode

    if (surfaceMode) {
      this.#panelEl.hidden = false
      this.#mainContentEl?.classList.add('has-surface')
      this.#toggleBtn?.setAttribute('aria-pressed', 'true')
      this.#toggleBtn?.classList.add('surface-toggle--active')
    } else {
      this.#panelEl.hidden = true
      this.#mainContentEl?.classList.remove('has-surface')
      this.#toggleBtn?.setAttribute('aria-pressed', 'false')
      this.#toggleBtn?.classList.remove('surface-toggle--active')
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Rendering
  // ─────────────────────────────────────────────────────────────────────────

  #renderActiveWork(work) {
    if (!this.#activeWorkBarEl) return
    if (!work) {
      this.#activeWorkBarEl.hidden = true
      this.#setLiveDot(false)
      return
    }
    this.#activeWorkBarEl.hidden = false
    this.#activeWorkBarEl.querySelector('.work-active-title').textContent = work.title
    this.#activeWorkBarEl.querySelector('.work-active-status').textContent = work.status
    this.#setLiveDot(true)
  }

  #renderItems(items) {
    if (!this.#itemsGridEl) return
    if (!items?.length) {
      this.#itemsGridEl.innerHTML = '<p class="surface-empty">No items yet. The agent will add cards here when a Work is active.</p>'
      return
    }
    this.#itemsGridEl.innerHTML = items.map(item => this.#itemCard(item)).join('')
  }

  #itemCard(item) {
    const span      = ITEM_COLUMN_SPANS[item.kind] ?? 1
    const data      = item.data ?? {}
    const actorName = this.#resolveActor(item.actor_id ?? item.last_actor_id)
    return `
      <article class="surface-item surface-item--${item.kind}" data-item-id="${item.item_id}" style="--col-span:${span}">
        <header class="surface-item-header">
          <span class="surface-item-kind">${item.kind}</span>
          ${actorName ? `<span class="surface-item-actor">${_esc(actorName)}</span>` : ''}
          <span class="surface-item-version">v${item.version}</span>
        </header>
        <div class="surface-item-body">${this.#renderItemBody(item.kind, data)}</div>
      </article>`
  }

  #renderItemBody(kind, data) {
    if (kind === 'note')  return `<p>${_esc(data.text ?? '')}</p>`
    if (kind === 'plan')  return `<ol>${(data.steps ?? []).map(s => `<li>${_esc(s)}</li>`).join('')}</ol>`
    if (kind === 'list')  return `<ul>${(data.items ?? []).map(i => `<li>${_esc(i)}</li>`).join('')}</ul>`
    if (kind === 'draft') return `<p class="surface-draft-text">${_esc(data.text ?? '')}</p>`
    if (kind === 'table') return this.#renderTable(data)
    if (kind === 'gate')  return this.#renderGate(data)
    return `<pre>${_esc(JSON.stringify(data, null, 2))}</pre>`
  }

  #renderGate(data) {
    const resolved = data.status === 'resolved'
    const isBot = _isBot()

    if (resolved) {
      const icon = data.resolved_action === 'approve' ? '✓' : '✗'
      return `
        <p class="surface-gate-q">${_esc(data.question ?? '')}</p>
        <p class="surface-gate-resolved surface-gate-resolved--${_esc(data.resolved_action)}">
          ${icon} ${_esc(data.resolved_action)} — resolved by ${_esc(data.resolved_by ?? 'unknown')}
        </p>`
    }

    const actionBtns = (data.actions ?? ['approve', 'reject']).map(a => {
      const cls = a === 'approve' ? 'gate-btn gate-btn--approve' : 'gate-btn gate-btn--reject'
      // Bots see disabled buttons — the server will reject anyway, but disable in UI too
      return `<button class="${cls}" data-gate-action="${_esc(a)}" ${isBot ? 'disabled title="Bots cannot resolve gates"' : ''} type="button">${_esc(a)}</button>`
    }).join('')

    return `
      <p class="surface-gate-q">${_esc(data.question ?? '')}</p>
      <div class="gate-actions">${actionBtns}</div>`
  }

  #renderTable(data) {
    const cols = data.columns ?? []
    const rows = data.rows    ?? []
    if (!cols.length) return '<p class="surface-empty">Empty table</p>'
    return `<table class="surface-table">
      <thead><tr>${cols.map(c => `<th>${_esc(c)}</th>`).join('')}</tr></thead>
      <tbody>${rows.map(r => `<tr>${cols.map(c => `<td>${_esc(r[c] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody>
    </table>`
  }

  #renderTimeline(channelId) {
    if (!this.#timelineEl) return
    const work = this.#model.getActiveWork(channelId)
    if (!work) { this.#timelineEl.innerHTML = ''; return }
    const steps = this.#model.getWorkSteps(work.work_id)
    this.#renderTimelineFromSteps(steps)
  }

  #renderTimelineFromSteps(steps) {
    if (!this.#timelineEl) return
    if (!steps.length) { this.#timelineEl.innerHTML = '<p class="surface-empty">No steps yet.</p>'; return }
    const replaySeq = this.#model.replayState?.seq ?? null
    this.#timelineEl.innerHTML = steps.map(s => {
      const isCurrent  = replaySeq !== null && s.seq === replaySeq
      const actorName  = this.#resolveActor(s.actor_id)
      return `
      <div class="work-step${isCurrent ? ' work-step--replay-cursor' : ''}" data-step-seq="${s.seq}">
        <span class="work-step-seq">${s.seq}</span>
        ${actorName ? `<span class="work-step-actor">${_esc(actorName)}</span>` : ''}
        <span class="work-step-action">${_esc(s.action)}</span>
        <span class="work-step-summary">${_esc(s.summary)}</span>
        <time class="work-step-time">${_relTime(s.at)}</time>
      </div>`
    }).join('')
  }

  #resolveActor(actorId) {
    if (!actorId) return null
    const roster = [...this.#model.members, ...this.#model.bots]
    const user   = roster.find(u => u.user_id === actorId)
    return user?.display_name ?? user?.handle ?? null
  }

  #renderReplayBanner(seq, totalSteps) {
    if (!this.#replayBannerEl) return
    this.#replayBannerEl.hidden = false
    this.#replayBannerEl.innerHTML = `
      <span class="replay-label">Replaying step ${seq ?? '?'} of ${totalSteps}</span>
      <button class="replay-back-btn" type="button">Back to live</button>`
  }

  #hideReplayBanner() {
    if (!this.#replayBannerEl) return
    this.#replayBannerEl.hidden = true
    this.#replayBannerEl.innerHTML = ''
  }

  #setLiveDot(active) {
    if (this.#liveDot) this.#liveDot.hidden = !active
  }
}

function _isBot() {
  const roles = document.querySelector('.chat-panel')?.dataset.userRoles ?? ''
  return roles.includes('bot')
}

function _esc(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function _relTime(ts) {
  if (!ts) return ''
  const diff = Date.now() - ts
  if (diff < 60_000)    return 'just now'
  if (diff < 3600_000)  return `${Math.floor(diff / 60_000)}m ago`
  return `${Math.floor(diff / 3600_000)}h ago`
}

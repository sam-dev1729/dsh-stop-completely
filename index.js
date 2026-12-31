/**
 * Make the conversation's Stop action stop the whole local work tree.
 *
 * DSH's ordinary Stop aborts only the selected agent's active turn and keeps
 * its queued messages. Subagent activations and background jobs are separate
 * owners. This plugin observes a user-cancelled turn, clears the queue, stops
 * known descendants and owned jobs, and keeps old descendant messages from
 * waking the stopped conversation again. A later direct human message is
 * allowed through unchanged.
 */

export const name = 'stop-completely'
export const inject = ['agents']

/**
 * Install complete-stop handling for the current profile.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 */
export function apply(ctx) {
  /** Agents stopped by the user: id -> { stopping, children, rescan }. */
  const stopped = new Map()
  /** Descendant session ids whose old-generation work is no longer admitted. */
  const suppressed = new Set()
  /** One running cleanup per stopped agent id. */
  const running = new Map()
  let disposed = false

  function log(message, error) {
    const detail = error === undefined ? '' : ': ' + (error instanceof Error ? error.message : String(error))
    try {
      ctx.logger.warn(`stop-completely: ${message}${detail}`)
    } catch (_error) {
      // Logging must never break cancellation.
    }
  }

  function optional(name) {
    try {
      return ctx.get(name)
    } catch (_error) {
      return undefined
    }
  }

  function liveAgent(id) {
    try {
      return ctx.agents.get(id)
    } catch (_error) {
      return undefined
    }
  }

  /** Cancel one live agent without the turn-only keepInbox exception. */
  function cancel(agent) {
    try {
      agent.cancel({ kind: 'user' })
    } catch (error) {
      log(`could not cancel agent "${agent.id}"`, error)
    }
  }

  function fromSuppressed(source) {
    return typeof source?.senderSessionId === 'string' && suppressed.has(source.senderSessionId)
  }

  function isHumanMessage(message) {
    return message?.source?.kind === 'user'
  }

  function rebuildSuppressed() {
    suppressed.clear()
    for (const state of stopped.values()) {
      for (const id of state.children) suppressed.add(id)
    }
  }

  async function listChildIds(agent) {
    const subagents = optional('subagents')
    if (subagents === undefined || typeof subagents.listDescendants !== 'function') return []
    try {
      const entries = await subagents.listDescendants(agent.id)
      if (!Array.isArray(entries)) return []
      return entries
        .filter(entry => entry?.kind === 'child' && typeof entry.id === 'string' && entry.id !== agent.id)
        .map(entry => entry.id)
    } catch (error) {
      log(`could not list descendants of "${agent.id}"`, error)
      return []
    }
  }

  function killJobs(ownerIds) {
    const jobs = optional('jobs')
    if (jobs === undefined || typeof jobs.list !== 'function' || typeof jobs.kill !== 'function') return
    for (const owner of new Set(ownerIds)) {
      let list
      try {
        list = jobs.list(owner)
      } catch (error) {
        log(`could not list background jobs for "${owner}"`, error)
        continue
      }
      if (!Array.isArray(list)) continue
      for (const job of list) {
        if (job?.owner !== owner) continue
        if (job.status !== 'running' && job.status !== 'stopping') continue
        try {
          jobs.kill(job.id, owner, 'user stopped session')
        } catch (error) {
          log(`could not stop background job "${job.id}"`, error)
        }
      }
    }
  }

  /**
   * Stop live agents by id, clear their queues, stop their owned jobs, and ask
   * the workspace stop seam to dispose managed descendant activations.
   */
  async function stopIds(ids) {
    const unique = [...new Set(ids.filter(id => typeof id === 'string'))]
    if (unique.length === 0) return
    for (const id of unique) {
      const child = liveAgent(id)
      if (child !== undefined) cancel(child)
    }
    killJobs(unique)
    if (disposed) return
    try {
      // This is the same stop seam archive admission uses. It disposes
      // managed descendant activations while leaving the stopped parent's
      // own delegation admission open for a later human request.
      await ctx.parallel('workspace/session-stop', { sessionIds: unique })
    } catch (error) {
      log('workspace stop seam failed for descendant(s) ' + unique.join(', '), error)
    }
  }

  function rememberDescendants(state, ids) {
    for (const id of ids) {
      if (typeof id !== 'string') continue
      state.children.add(id)
      suppressed.add(id)
    }
  }

  function releaseCapture(state) {
    const resolve = state.resolveCapture
    state.resolveCapture = null
    state.capture = null
    if (resolve !== null) resolve()
  }

  async function sweep(agent, state) {
    const epoch = state.epoch
    if (disposed || liveAgent(agent.id) !== agent) {
      if (state.epoch === epoch) releaseCapture(state)
      return
    }
    const listed = await listChildIds(agent)
    if (disposed) return
    if (state.epoch === epoch) {
      // The pre-step handler waits for this capture before accepting a new
      // human prompt, so descendants listed here belong to the old work.
      if (state.stopping) rememberDescendants(state, listed)
      releaseCapture(state)
    }
    const targets = [...state.children]
    if (targets.length > 0) await stopIds(targets)
    // Do not cancel the stopped agent a second time here. A new human prompt
    // may already be waiting on this capture in pre-step; clearing the inbox
    // again would discard that message and abort its fresh turn. Old
    // descendant notices are already rejected by the pre-step filter.
  }

  function requestSweep(agent, state) {
    if (disposed) return
    if (running.has(agent.id)) {
      state.rescan = true
      return
    }
    let run
    run = (async () => {
      do {
        state.rescan = false
        await sweep(agent, state)
      } while (!disposed && state.rescan && liveAgent(agent.id) === agent)
    })().catch(error => {
      log(`cleanup failed for "${agent.id}"`, error)
    }).finally(() => {
      if (running.get(agent.id) === run) running.delete(agent.id)
    })
    running.set(agent.id, run)
  }

  /**
   * React to an explicit user cancellation. Unlike parent/disposed causes,
   * this is the Stop button or the equivalent Escape gesture.
   */
  function onUserAborted(agent) {
    if (disposed || suppressed.has(agent.id)) return
    let state = stopped.get(agent.id)
    if (state === undefined) {
      state = { stopping: true, children: new Set(), rescan: false, epoch: 0, capture: null, resolveCapture: null }
      stopped.set(agent.id, state)
    } else {
      state.stopping = true
    }
    state.epoch += 1
    state.capture = new Promise(resolve => { state.resolveCapture = resolve })
    // Clear the queue synchronously before any await. This also drops a
    // latched wake created while the cancelled phase was converging.
    cancel(agent)
    killJobs([agent.id])
    requestSweep(agent, state)
  }

  function onSessionEvent(session, event) {
    try {
      if (event?.type !== 'turn/end') return
      const reason = event.data?.reason
      if (reason?.kind !== 'aborted' || reason.reason?.kind !== 'user') return
      const agent = liveAgent(session.id)
      if (agent === undefined || agent.session !== session) return
      onUserAborted(agent)
    } catch (error) {
      log('session event handler failed', error)
    }
  }

  /**
   * A descendant created while its parent is stopped belongs to the stopped
   * generation. Cancel and dispose it before it can take a model step.
   */
  function onSubagentStart(info) {
    try {
      if (disposed || typeof info?.id !== 'string' || typeof info.parentSessionId !== 'string') return
      if (suppressed.has(info.id)) return
      const parentId = info.parentSessionId
      const ownState = stopped.get(parentId)
      const parentIsSuppressed = suppressed.has(parentId)
      let state = ownState
      if (state === undefined && parentIsSuppressed) {
        for (const candidate of stopped.values()) {
          if (candidate.children.has(parentId)) {
            state = candidate
            break
          }
        }
      }
      if (state === undefined) return
      if (ownState !== undefined && !ownState.stopping) return
      if (ownState === undefined && !parentIsSuppressed) return
      rememberDescendants(state, [info.id])
      void stopIds([info.id])
    } catch (error) {
      log('subagent/start handler failed', error)
    }
  }

  function onAgentDisposed(agent) {
    const state = stopped.get(agent.id)
    if (state === undefined) return
    releaseCapture(state)
    stopped.delete(agent.id)
    // Keep ids still held by another stopped ancestor; drop the rest.
    rebuildSuppressed()
  }

  // Public extension points verified against DSH 0.4.0-rc.2.
  ctx.on('session/event', onSessionEvent)
  ctx.on('subagent/start', onSubagentStart)
  ctx.on('agent/disposed', ({ agent }) => { onAgentDisposed(agent) })
  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    try {
      if (disposed) return next()
      const state = stopped.get(agent.id)
      const suppressedAgent = suppressed.has(agent.id)
      if (state === undefined && !suppressedAgent) return next()

      const claimed = Array.isArray(messages) ? messages : []
      const human = claimed.some(isHumanMessage)
      if (state !== undefined) {
        if (state.stopping) {
          // Until a new human prompt, background wakes (including old
          // subagent completion notices) must not start another model turn.
          if (!human) return { kind: 'reject' }
          // Let the stop sweep capture the old descendants before this new
          // prompt is admitted. This closes the Stop -> send-again race.
          while (state.capture !== null && !disposed) await state.capture
          state.stopping = false
        } else if (suppressedAgent && !human) {
          return { kind: 'reject' }
        }
      } else if (suppressedAgent && !human) {
        // An old-generation descendant that is still resident must not run
        // again, even if its activation has not yet been disposed.
        return { kind: 'reject' }
      }

      const kept = claimed.filter(message => !fromSuppressed(message.source))
      if (kept.length === 0) return { kind: 'reject' }
      const decision = await next()
      if (decision.kind !== 'enter') return decision
      const filtered = decision.messages.filter(message => !fromSuppressed(message.source))
      if (filtered.length === 0) return { kind: 'reject' }
      return filtered.length === decision.messages.length ? decision : { ...decision, messages: filtered }
    } catch (error) {
      log('pre-step filter failed', error)
      return next()
    }
  })

  ctx.effect(() => () => {
    disposed = true
    for (const state of stopped.values()) releaseCapture(state)
    stopped.clear()
    suppressed.clear()
    running.clear()
  })
}

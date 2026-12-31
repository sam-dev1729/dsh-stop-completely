import assert from 'node:assert/strict'

const plugin = await import(new URL('../index.js', import.meta.url).href)

const tick = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms))

class FakeJobRegistry {
  constructor(world) {
    this.world = world
    this.kills = []
  }
  list(owner) { return this.world.jobs.filter(job => job.owner === owner) }
  kill(id, owner, reason) {
    const job = this.world.jobs.find(item => item.id === id && item.owner === owner)
    this.kills.push({ id, owner, reason })
    if (job !== undefined) job.status = 'stopped'
  }
}

class World {
  constructor() {
    this.agentsMap = new Map()
    this.parent = new Map()
    this.handlers = new Map()
    this.effects = []
    this.jobs = []
    this.parallelCalls = []
    this.warnings = []
    this.subagents = {
      rootOf: (agent) => {
        let current = agent
        while (this.parent.has(current.id)) current = this.agentsMap.get(this.parent.get(current.id))
        return current
      },
      listDescendants: async (rootId) => {
        const out = []
        const visit = (id, depth) => {
          for (const [childId, parentId] of this.parent) {
            if (parentId !== id) continue
            out.push({ kind: 'child', id: childId, parentId: id, depth })
            visit(childId, depth + 1)
          }
        }
        visit(rootId, 1)
        return out
      },
      interruptByUser: () => ({ accepted: true }),
    }
    this.jobRegistry = new FakeJobRegistry(this)
    this.ctx = {
      agents: { get: id => this.agentsMap.get(id) },
      logger: { warn: (...args) => { this.warnings.push(args.join(' ')) } },
      get: name => name === 'subagents' ? this.subagents : name === 'jobs' ? this.jobRegistry : undefined,
      on: (name, handler) => {
        let set = this.handlers.get(name)
        if (set === undefined) this.handlers.set(name, set = new Set())
        set.add(handler)
        return () => set.delete(handler)
      },
      effect: (fn) => { this.effects.push(fn()) },
      parallel: async (name, payload) => {
        this.parallelCalls.push({ name, payload })
        for (const handler of this.handlers.get(name) ?? []) await handler(payload)
      },
    }
    plugin.apply(this.ctx)
  }

  addAgent(id, parentId) {
    const agent = {
      id,
      session: { id },
      running: false,
      inboxClears: 0,
      cancelCalls: [],
      cancel: (cause, options = {}) => {
        agent.cancelCalls.push({ cause, options })
        if (!options.keepInbox) agent.inboxClears++
        const wasRunning = agent.running
        agent.running = false
        if (wasRunning) this.emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: cause } } })
      },
    }
    this.agentsMap.set(id, agent)
    if (parentId !== undefined) this.parent.set(id, parentId)
    return agent
  }

  emit(name, ...args) {
    for (const handler of this.handlers.get(name) ?? []) handler(...args)
  }

  userStop(agent) {
    agent.running = false
    this.emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  }

  startChild(id, parentId) {
    const child = this.addAgent(id, parentId)
    child.running = true
    this.emit('subagent/start', { id, parentSessionId: parentId })
    return child
  }

  addJob(id, owner) {
    const job = { id, owner, status: 'running' }
    this.jobs.push(job)
    return job
  }

  async preStep(agent, messages) {
    const handler = [...(this.handlers.get('agent/pre-step') ?? [])][0]
    return await handler({ agent, messages }, async () => ({ kind: 'enter', messages: [...messages, { id: 'runtime-context', source: { kind: 'runtime-context' } }] }))
  }
}

function message(id, kind, senderSessionId) {
  return { id, source: senderSessionId === undefined ? { kind } : { kind, senderSessionId } }
}

// Root Stop: clear root queue, stop all known descendants and owned jobs.
{
  const world = new World()
  const root = world.addAgent('root')
  root.running = true
  const c1 = world.addAgent('c1', 'root'); c1.running = true
  const c2 = world.addAgent('c2', 'root'); c2.running = true
  const g = world.addAgent('g', 'c1'); g.running = true
  world.addJob('j-root', 'root')
  world.addJob('j-c1', 'c1')
  world.addJob('j-other', 'other')
  world.userStop(root)
  assert.equal(root.cancelCalls.length, 1)
  assert.deepEqual(root.cancelCalls[0], { cause: { kind: 'user' }, options: {} })
  assert.equal(root.inboxClears, 1)
  await tick()
  assert.equal(world.parallelCalls.length, 1)
  assert.deepEqual(world.parallelCalls[0], { name: 'workspace/session-stop', payload: { sessionIds: ['c1', 'g', 'c2'] } })
  for (const child of [c1, c2, g]) {
    assert.equal(child.cancelCalls.length, 1)
    assert.deepEqual(child.cancelCalls[0], { cause: { kind: 'user' }, options: {} })
    assert.equal(child.inboxClears, 1)
  }
  assert.equal(world.jobs.find(j => j.id === 'j-root').status, 'stopped')
  assert.equal(world.jobs.find(j => j.id === 'j-c1').status, 'stopped')
  assert.equal(world.jobs.find(j => j.id === 'j-other').status, 'running')
  assert.equal(world.warnings.length, 0)

  // Old child notices cannot wake the stopped root, even after settlement cleanup.
  const notice = message('notice', 'subagent-settled', 'c1')
  assert.deepEqual(await world.preStep(root, [notice]), { kind: 'reject' })

  // A new human message passes, and the old notice in the same batch is removed.
  const human = message('human', 'user')
  const decision = await world.preStep(root, [notice, human])
  assert.equal(decision.kind, 'enter')
  assert.deepEqual(decision.messages.map(m => m.id), ['human', 'runtime-context'])

  // After a human message, old notices are still filtered but new human input works.
  assert.deepEqual(await world.preStep(root, [notice]), { kind: 'reject' })
  assert.equal((await world.preStep(root, [message('human2', 'user')])).kind, 'enter')

  // Old descendants are never admitted again, but a direct human message can address one.
  assert.deepEqual(await world.preStep(g, [message('old-child-wake', 'goal')]), { kind: 'reject' })
  assert.equal((await world.preStep(g, [message('direct-to-child', 'user')])).kind, 'enter')

  // New children from the resumed root are allowed, while children of an old descendant are stopped.
  const c3 = world.startChild('c3', 'root')
  await tick()
  assert.equal(c3.cancelCalls.length, 0)
  const c4 = world.startChild('c4', 'g')
  await tick()
  assert.equal(c4.cancelCalls.length, 1)
  assert.deepEqual(c4.cancelCalls[0], { cause: { kind: 'user' }, options: {} })
  assert.ok(world.parallelCalls.some(call => call.name === 'workspace/session-stop' && call.payload.sessionIds.includes('c4')))
}

// A pending child that starts while the root is still stopping is caught by subagent/start.
{
  const world = new World()
  const root = world.addAgent('root')
  world.userStop(root)
  await tick()
  const late = world.startChild('late', 'root')
  await tick()
  assert.equal(late.cancelCalls.length, 1)
  assert.ok(world.parallelCalls.some(call => call.payload?.sessionIds?.includes('late')))
  assert.deepEqual(await world.preStep(root, [message('late-notice', 'subagent-settled', 'late')]), { kind: 'reject' })
}

// A quick new human message waits for the old descendant capture instead of
// outrunning it and letting the old subagent keep working.
{
  const world = new World()
  const root = world.addAgent('root')
  const c1 = world.addAgent('c1', 'root'); c1.running = true
  let openGate
  const gate = new Promise(resolve => { openGate = resolve })
  const originalList = world.subagents.listDescendants
  world.subagents.listDescendants = async (rootId) => {
    await gate
    return originalList(rootId)
  }
  world.userStop(root)
  let settled = false
  const humanStep = world.preStep(root, [message('quick-human', 'user')])
  humanStep.then(() => { settled = true })
  await tick()
  assert.equal(settled, false, 'new human prompt must wait for descendant capture')
  openGate()
  await tick()
  const decision = await humanStep
  assert.equal(decision.kind, 'enter')
  assert.equal(settled, true)
  assert.ok(c1.cancelCalls.length >= 1)
  assert.ok(world.parallelCalls.some(call => call.name === 'workspace/session-stop' && call.payload.sessionIds.includes('c1')))
  assert.deepEqual(await world.preStep(root, [message('old-after-quick', 'subagent-settled', 'c1')]), { kind: 'reject' })
}

// With no descendants there is no later await to yield to a new prompt. The
// cleanup must not cancel the root again after releasing the capture, or the
// fresh human turn queued behind Stop is discarded.
{
  const world = new World()
  const root = world.addAgent('root')
  world.userStop(root)
  const humanStep = world.preStep(root, [message('fresh-after-stop', 'user')])
  const decision = await humanStep
  await tick()
  assert.equal(decision.kind, 'enter')
  assert.equal(root.cancelCalls.length, 1, 'Stop cleanup must not cancel the fresh turn')
  assert.equal(root.inboxClears, 1)
  assert.equal(world.parallelCalls.length, 0)
}

// Stopping a child directly stops its descendants but does not suppress its parent or siblings.
{
  const world = new World()
  const root = world.addAgent('root')
  const c1 = world.addAgent('c1', 'root'); c1.running = true
  const c2 = world.addAgent('c2', 'root'); c2.running = true
  const g = world.addAgent('g', 'c1'); g.running = true
  world.addJob('j-c1', 'c1')
  world.addJob('j-g', 'g')
  world.userStop(c1)
  await tick()
  assert.deepEqual(world.parallelCalls, [{ name: 'workspace/session-stop', payload: { sessionIds: ['g'] } }])
  assert.equal(world.jobs.find(j => j.id === 'j-c1').status, 'stopped')
  assert.equal(world.jobs.find(j => j.id === 'j-g').status, 'stopped')
  assert.equal(c2.cancelCalls.length, 0)
  // c1 is not the tree root, so c1 itself is not globally suppressed; its old child is.
  assert.equal((await world.preStep(root, [message('root-human', 'user')])).kind, 'enter')
  assert.deepEqual(await world.preStep(c1, [message('g-old-notice', 'subagent-settled', 'g')]), { kind: 'reject' })
  assert.equal((await world.preStep(g, [message('g-old-wake', 'goal')])).kind, 'reject')
  assert.equal((await world.preStep(g, [message('g-human', 'user')])).kind, 'enter')
}

// Parent/disposed cancellations are not user Stops and must be left alone.
{
  const world = new World()
  const root = world.addAgent('root')
  const c1 = world.addAgent('c1', 'root')
  world.emit('session/event', root.session, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'parent' } } } })
  world.emit('session/event', root.session, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'disposed' } } } })
  await tick()
  assert.equal(root.cancelCalls.length, 0)
  assert.equal(c1.cancelCalls.length, 0)
  assert.equal(world.parallelCalls.length, 0)
}

// Unloading removes listeners and state.
{
  const world = new World()
  const root = world.addAgent('root')
  for (const dispose of world.effects) dispose()
  for (const set of world.handlers.values()) set.clear()
  world.userStop(root)
  await tick()
  assert.equal(root.cancelCalls.length, 0)
  assert.equal(world.parallelCalls.length, 0)
}

console.log('stop-completely tests: ok')

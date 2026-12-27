// Compatibility with DSH 0.4: workspaces own environments and history is read through session/events.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadModule } from './helpers.mjs'

/** A quiet logger that keeps what was warned about. */
function quietLogger() {
  const warnings = []
  return { warnings, warn: (...args) => warnings.push(args), debug: () => {} }
}

/** Build the adapter over a fake service map. */
async function build(services) {
  const { createHarnessFromContext } = await loadModule('harness/adapter.js')
  const built = createHarnessFromContext(name => services[name], quietLogger())
  assert.ok(built.harness !== undefined, 'the adapter must build with the session controller present')
  return built.harness
}

test('0.4 registry entities resolve their directory through workspaceRegistry.environments.mainDirectory', async () => {
  const asked = []
  // A 0.4 WorkspaceEntity holds these on prototype getters, not own fields: an
  // object spread would drop all but its own `id`.
  class Entity {
    constructor(id, env, title, sessionIds, createdAt) {
      this.id = id
      this.env = env
      this.name = title
      this.ids = sessionIds
      this.created = createdAt
    }
    get defaultEnvironmentId() { return this.env }
    get title() { return this.name }
    get sessionIds() { return this.ids }
    get createdAt() { return this.created }
  }
  const one = new Entity('w1', 'env-1', 'One', ['s1'], '2026-01-01T00:00:00.000Z')
  const two = new Entity('w2', 'env-2', 'Two', [], '2026-01-02T00:00:00.000Z')
  const registry = {
    list: () => [one, two],
    get: id => (id === 'w1' ? one : undefined),
    environments: {
      mainDirectory(id) {
        asked.push(id)
        return id === 'env-1' ? '/tmp/one' : '/tmp/two'
      },
    },
  }
  const harness = await build({ sessionController: {}, workspaceRegistry: registry })
  assert.deepEqual(harness.listWorkspaces(), [
    { workspaceId: 'w1', path: '/tmp/one', title: 'One', sessionIds: ['s1'], createdAt: Date.parse('2026-01-01T00:00:00.000Z') },
    { workspaceId: 'w2', path: '/tmp/two', title: 'Two', sessionIds: [], createdAt: Date.parse('2026-01-02T00:00:00.000Z') },
  ])
  assert.equal(harness.workspace('w1').path, '/tmp/one')
  assert.equal(harness.workspace('missing'), undefined)
  assert.deepEqual(asked, ['env-1', 'env-2', 'env-1'])
})

test('0.3 registry entities with path still work when the environment store is absent', async () => {
  const registry = {
    list: () => [{ id: 'w0', path: '/legacy', title: 'Legacy' }],
    get: id => (id === 'w0' ? { id: 'w0', path: '/legacy', title: 'Legacy' } : undefined),
  }
  const harness = await build({ sessionController: {}, workspaceRegistry: registry })
  assert.equal(harness.listWorkspaces()[0].path, '/legacy')
  assert.equal(harness.workspace('w0').path, '/legacy')
})

test('a failed environment lookup keeps the workspace and logs the failure', async () => {
  const logger = quietLogger()
  const { createHarnessFromContext } = await loadModule('harness/adapter.js')
  const registry = {
    list: () => [{ id: 'w1', defaultEnvironmentId: 'gone', title: 'Kept', sessionIds: [] }],
    get: () => undefined,
    environments: { mainDirectory: () => { throw new Error('environment unknown') } },
  }
  const built = createHarnessFromContext(name => ({ sessionController: {}, workspaceRegistry: registry })[name], logger)
  const views = built.harness.listWorkspaces()
  assert.equal(views.length, 1, 'the workspace is still offered')
  assert.equal(views[0].title, 'Kept')
  assert.equal(views[0].path, '', 'only the directory is lost')
  assert.ok(logger.warnings.length > 0, 'the failure is reported rather than swallowed')
})

test('a 0.4 initializeDefault result (a WorkspaceView with path) keeps its path', async () => {
  const workspaceController = {
    initializeDefault: async () => ({
      workspace: { workspaceId: 'w1', defaultEnvironmentId: 'env-1', path: '/tmp/default', title: 'Default', sessionIds: [], createdAt: '2026-01-02T00:00:00.000Z' },
    }),
  }
  const harness = await build({ sessionController: {}, workspaceController })
  const views = await harness.initializeDefaultWorkspace()
  assert.equal(views.length, 1)
  assert.equal(views[0].path, '/tmp/default')
})

test('0.4 history pages are read through sessionController.events', async () => {
  let called
  const controller = {
    events: async request => {
      called = request
      return { records: [{ type: 'event', event: { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } } }], hasMore: false, cursor: 1 }
    },
    page: async () => { throw new Error('the removed 0.3 endpoint must not be used when events exists') },
  }
  const harness = await build({ sessionController: controller })
  const page = await harness.pageHistory('session-1', 5, 0)
  assert.equal(called.address.sessionId, 'session-1')
  assert.equal(called.throughSeq, 5)
  assert.equal(called.beforeSeq, 0)
  assert.equal(page.records.length, 1)
  assert.equal(page.cursor, 1)
})

test('a 0.3 sessionController.page remains the fallback when events is absent', async () => {
  let called
  const controller = {
    page: async request => {
      called = request
      return { records: [{ type: 'event', event: { type: 'turn/start', seq: 2, time: 1, data: { turn: 2 } } }], hasMore: false }
    },
  }
  const harness = await build({ sessionController: controller })
  const page = await harness.pageHistory('session-1', 5)
  assert.equal(called.sessionId, undefined, 'the request is the page request, not a session id')
  assert.equal(called.address.sessionId, 'session-1')
  assert.equal(page.cursor, 2)
})

test('a 0.4 replace frame replaces the list, and environment frames are quietly ignored', async () => {
  const { projectWorkspaceFrame, isIgnoredWorkspaceFrame } = await loadModule('harness/workspace-stream.js')
  const replace = projectWorkspaceFrame({
    type: 'replace',
    value: {
      items: [{ workspaceId: 'w1', defaultEnvironmentId: 'e1', path: '/new', title: 'New', sessionIds: [], createdAt: '2026-01-01T00:00:00.000Z' }],
      environments: [{ environmentId: 'e1', resources: [{ kind: 'dir', path: '/new' }] }],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  assert.equal(replace.type, 'baseline', 'a replace is a complete list, our baseline frame')
  assert.equal(replace.value.items[0].path, '/new')
  assert.equal(projectWorkspaceFrame({ type: 'environment', environment: {} }), undefined)
  assert.equal(projectWorkspaceFrame({ type: 'environmentRemoved', environmentId: 'e1' }), undefined)
  assert.equal(isIgnoredWorkspaceFrame({ type: 'environment' }), true)
  assert.equal(isIgnoredWorkspaceFrame({ type: 'environmentRemoved' }), true)
  assert.equal(isIgnoredWorkspaceFrame({ type: 'something-new' }), false)
})

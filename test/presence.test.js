import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizePresenceState, createPresenceManager } from '../src/presence.js'

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('normalizePresenceState acepta composing, recording, paused y usa composing por defecto', () => {
    assert.equal(normalizePresenceState(undefined), 'composing')
    assert.equal(normalizePresenceState(''), 'composing')
    assert.equal(normalizePresenceState('COMPOSING'), 'composing')
    assert.equal(normalizePresenceState(' recording '), 'recording')
    assert.equal(normalizePresenceState('paused'), 'paused')
    assert.throws(() => normalizePresenceState('online'), { code: 'INVALID_PRESENCE_STATE' })
})

test('set(composing) suscribe, envía composing, refresca y se apaga al llegar a maxDurationMs', async () => {
    const events = []
    const mgr = createPresenceManager({
        refreshIntervalMs: 25,
        maxDurationMs: 65,
        subscribe: async (acc, jid) => events.push(['subscribe', acc, jid]),
        sendUpdate: async (acc, jid, state) => events.push(['update', acc, jid, state]),
    })

    await mgr.set('acc-1', '5215512345678@s.whatsapp.net', 'composing')
    assert.equal(mgr.activeCount, 1)
    assert.deepEqual(events.slice(0, 2), [
        ['subscribe', 'acc-1', '5215512345678@s.whatsapp.net'],
        ['update', 'acc-1', '5215512345678@s.whatsapp.net', 'composing'],
    ])

    await wait(110)
    assert.equal(mgr.activeCount, 0)
    const states = events.filter(([t]) => t === 'update').map(([, , , s]) => s)
    assert.ok(states.filter((s) => s === 'composing').length >= 2, `se esperaba al menos un refresco: ${states}`)
    assert.equal(states.at(-1), 'paused', 'al vencer el tope debe enviar paused')
})

test('set(paused) y clear() detienen el refresco inmediatamente', async () => {
    const updates = []
    const mgr = createPresenceManager({
        refreshIntervalMs: 25,
        maxDurationMs: 200,
        sendUpdate: async (_acc, _jid, state) => updates.push(state),
    })

    await mgr.set('acc-1', 'jid-1', 'composing')
    await mgr.set('acc-1', 'jid-1', 'paused')
    assert.equal(mgr.activeCount, 0)

    await wait(60)
    assert.deepEqual(updates, ['composing', 'paused'])

    await mgr.set('acc-1', 'jid-2', 'composing')
    assert.equal(mgr.activeCount, 1)
    mgr.clear('acc-1', 'jid-2')
    assert.equal(mgr.activeCount, 0)

    await wait(60)
    assert.deepEqual(updates, ['composing', 'paused', 'composing'])
})

test('clearAccount solo limpia los temporizadores de esa cuenta', async () => {
    const mgr = createPresenceManager({
        refreshIntervalMs: 500,
        maxDurationMs: 2000,
        sendUpdate: async () => {},
    })

    await mgr.set('acc-a', 'jid-1', 'composing')
    await mgr.set('acc-b', 'jid-2', 'composing')
    assert.equal(mgr.activeCount, 2)

    mgr.clearAccount('acc-a')
    assert.equal(mgr.activeCount, 1)

    mgr.clearAccount('acc-b')
    assert.equal(mgr.activeCount, 0)
})

test('un fallo en subscribe no impide enviar composing', async () => {
    const updates = []
    const errors = []
    const mgr = createPresenceManager({
        refreshIntervalMs: 0,
        subscribe: async () => { throw new Error('presence subscribe failed') },
        sendUpdate: async (_acc, _jid, state) => updates.push(state),
        onError: (_acc, _jid, op, err) => errors.push([op, err.message]),
    })

    await mgr.set('acc-1', 'jid-1', 'composing')
    assert.deepEqual(updates, ['composing'])
    assert.deepEqual(errors, [['subscribe', 'presence subscribe failed']])
})

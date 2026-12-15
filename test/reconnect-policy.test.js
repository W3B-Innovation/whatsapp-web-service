import assert from 'node:assert/strict'
import { test } from 'node:test'
import { reconnectPlan, backoffDelayMs, RECONNECT_BACKOFF_MS } from '../src/reconnectPolicy.js'
import { createSentMessageStore } from '../src/sentMessages.js'

// --- Reconexión ---

test('un error de red sin código ya no deja la sesión muerta: se reintenta', () => {
    // Antes caía en "Acción manual requerida" y nadie recibía respuesta hasta volver a vincular
    assert.deepEqual(reconnectPlan(undefined, { failures: 0 }), { action: 'reconnect', delayMs: 3000 })
    assert.equal(reconnectPlan(500, { failures: 0 }).action, 'reconnect')
    assert.equal(reconnectPlan(999, { failures: 0 }).action, 'reconnect')
})

test('las esperas crecen con cada intento fallido y se quedan en 5 minutos', () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map(backoffDelayMs), RECONNECT_BACKOFF_MS)
    assert.equal(backoffDelayMs(50), 300000)
    assert.equal(backoffDelayMs(-1), 3000)
    assert.equal(reconnectPlan(428, { failures: 3 }).delayMs, 30000)
})

test('515 tras escanear el QR reconecta de inmediato', () => {
    assert.deepEqual(reconnectPlan(515, { failures: 4 }), { action: 'reconnect', delayMs: 0 })
    assert.deepEqual(reconnectPlan(515, { linked: false }), { action: 'reconnect', delayMs: 0 })
})

test('desvinculado, conflicto multi-device o 405: se borran credenciales', () => {
    for (const code of [401, 411, 405]) assert.deepEqual(reconnectPlan(code), { action: 'wipe' })
})

test('otra instancia con la misma sesión (440) o número bloqueado (403): no se reintenta', () => {
    assert.deepEqual(reconnectPlan(440), { action: 'manual' })
    assert.deepEqual(reconnectPlan(403), { action: 'manual' })
})

test('sin vincular todavía, el QR se renueva al ritmo de siempre', () => {
    assert.deepEqual(reconnectPlan(408, { linked: false, failures: 6 }), { action: 'reconnect', delayMs: 3000 })
    assert.deepEqual(reconnectPlan(428, { linked: false }), { action: 'reconnect', delayMs: 3000 })
    assert.deepEqual(reconnectPlan(503, { linked: false }), { action: 'reconnect', delayMs: 5000 })
    // Un código desconocido sin vincular sigue esperando a una persona
    assert.deepEqual(reconnectPlan(undefined, { linked: false }), { action: 'manual' })
    assert.deepEqual(reconnectPlan(500, { linked: false }), { action: 'manual' })
})

// --- Copia de mensajes enviados ---

const enviado = (id, texto) => ({ key: { remoteJid: '5219511111111@s.whatsapp.net', fromMe: true, id }, message: { conversation: texto } })

test('devuelve el contenido real de lo que mandamos, por id', () => {
    const store = createSentMessageStore()
    assert.equal(store.remember('acc', enviado('ID1', 'Tu pedido va en camino')), true)
    // La petición de reenvío puede traer el chat como LID: se busca solo por id
    assert.deepEqual(store.get('acc', 'ID1'), { conversation: 'Tu pedido va en camino' })
})

test('si no lo tiene devuelve undefined (antes devolvía "..." y eso le llegaba al cliente)', () => {
    const store = createSentMessageStore()
    assert.equal(store.get('acc', 'NO-EXISTE'), undefined)
    assert.equal(store.get('acc', undefined), undefined)
    store.remember('acc', enviado('ID1', 'hola'))
    assert.equal(store.get('otra-cuenta', 'ID1'), undefined)
})

test('no guarda mensajes sin contenido y caduca a las 24 h', () => {
    let t = 0
    const store = createSentMessageStore({ now: () => t })
    assert.equal(store.remember('acc', { key: { id: 'X' } }), false)
    store.remember('acc', enviado('ID1', 'hola'))
    t = 24 * 60 * 60 * 1000
    assert.equal(store.get('acc', 'ID1'), undefined)
})

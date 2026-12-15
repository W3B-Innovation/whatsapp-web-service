import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
    createUnreadableTracker,
    isUnreadableStub,
    unreadableConfig,
    CIPHERTEXT_STUB,
    DEFAULT_UNREADABLE_WAIT_MS,
    DEFAULT_UNREADABLE_REPLY
} from '../src/unreadableMessages.js'

// Temporizadores falsos: se disparan a mano para no esperar 25 s en la prueba
function relojFalso() {
    let t = 0
    let next = 1
    const timers = new Map()
    return {
        now: () => t,
        setTimer: (fn, ms) => { const id = next++; timers.set(id, { fn, at: t + ms }); return id },
        clearTimer: (id) => { timers.delete(id) },
        avanzar(ms) {
            t += ms
            for (const [id, timer] of [...timers]) {
                if (timer.at <= t) { timers.delete(id); timer.fn() }
            }
        },
        get pendientes() { return timers.size }
    }
}

function tracker(reloj, avisos, extra = {}) {
    return createUnreadableTracker({
        waitMs: 25000,
        cooldownMs: 120000,
        now: reloj.now,
        setTimer: reloj.setTimer,
        clearTimer: reloj.clearTimer,
        onUnresolved: (info) => avisos.push(info),
        ...extra
    })
}

test('reconoce el stub CIPHERTEXT de Baileys', () => {
    assert.equal(CIPHERTEXT_STUB, 2)
    assert.equal(isUnreadableStub({ messageStubType: 2 }), true)
    assert.equal(isUnreadableStub({ message: { conversation: 'hola' } }), false)
    assert.equal(isUnreadableStub(null), false)
})

test('si el contenido llega a tiempo (WhatsApp lo reenvió) no se le pide nada al cliente', () => {
    const reloj = relojFalso()
    const avisos = []
    const t = tracker(reloj, avisos)
    assert.equal(t.track('acc', 'MSG1', 'cliente@lid'), true)
    reloj.avanzar(4000)
    assert.equal(t.waitingFor('acc', 'MSG1'), 4000)
    assert.equal(t.resolve('acc', 'MSG1'), true)
    reloj.avanzar(60000)
    assert.deepEqual(avisos, [])
    assert.equal(t.pendingCount, 0)
})

test('si el contenido nunca llega (teléfono apagado) se avisa para pedir que lo repita', () => {
    const reloj = relojFalso()
    const avisos = []
    const t = tracker(reloj, avisos)
    t.track('acc', 'MSG1', 'cliente@lid')
    reloj.avanzar(24999)
    assert.equal(avisos.length, 0)
    reloj.avanzar(1)
    assert.equal(avisos.length, 1)
    assert.deepEqual(avisos[0], { accountId: 'acc', messageId: 'MSG1', chatJid: 'cliente@lid', waitedMs: 25000, inCooldown: false })
    assert.equal(t.waitingFor('acc', 'MSG1'), null)
})

test('varios mensajes perdidos seguidos del mismo chat: se le pide una sola vez', () => {
    // Como en el chat de las 20:27: tres mensajes seguidos sin respuesta
    const reloj = relojFalso()
    const avisos = []
    const t = tracker(reloj, avisos)
    t.track('acc', 'M1', 'cliente@lid')
    reloj.avanzar(7000)
    t.track('acc', 'M2', 'cliente@lid')
    reloj.avanzar(6000)
    t.track('acc', 'M3', 'cliente@lid')
    reloj.avanzar(30000)
    assert.deepEqual(avisos.map(a => [a.messageId, a.inCooldown]), [['M1', false], ['M2', true], ['M3', true]])
    // Pasado el rato de espera, se le puede volver a pedir
    reloj.avanzar(120000)
    t.track('acc', 'M4', 'cliente@lid')
    reloj.avanzar(25000)
    assert.equal(avisos.at(-1).inCooldown, false)
})

test('la espera de un chat no afecta a otro chat ni a otra cuenta', () => {
    const reloj = relojFalso()
    const avisos = []
    const t = tracker(reloj, avisos)
    t.track('acc', 'M1', 'a@lid')
    t.track('acc', 'M2', 'b@lid')
    t.track('otra', 'M1', 'a@lid')
    reloj.avanzar(25000)
    assert.deepEqual(avisos.map(a => a.inCooldown), [false, false, false])
})

test('el mismo mensaje no se registra dos veces y sin id o chat no se registra', () => {
    const reloj = relojFalso()
    const t = tracker(reloj, [])
    assert.equal(t.track('acc', 'M1', 'a@lid'), true)
    assert.equal(t.track('acc', 'M1', 'a@lid'), false)
    assert.equal(t.track('acc', '', 'a@lid'), false)
    assert.equal(t.track('acc', 'M2', ''), false)
    assert.equal(t.resolve('acc', 'NO-EXISTE'), false)
    assert.equal(reloj.pendientes, 1)
})

test('hay un tope de mensajes en espera', () => {
    const reloj = relojFalso()
    const t = tracker(reloj, [], { maxPending: 2 })
    assert.equal(t.track('acc', 'M1', 'a@lid'), true)
    assert.equal(t.track('acc', 'M2', 'a@lid'), true)
    assert.equal(t.track('acc', 'M3', 'a@lid'), false)
})

test('configuración desde el entorno', () => {
    assert.deepEqual(unreadableConfig({}), { enabled: true, waitMs: DEFAULT_UNREADABLE_WAIT_MS, text: DEFAULT_UNREADABLE_REPLY })
    assert.equal(unreadableConfig({ UNREADABLE_REPLY_ENABLED: 'false' }).enabled, false)
    assert.equal(unreadableConfig({ UNREADABLE_REPLY_ENABLED: ' FALSE ' }).enabled, false)
    assert.equal(unreadableConfig({ UNREADABLE_REPLY_WAIT_SECONDS: '40' }).waitMs, 40000)
    // Fuera de 5 a 120 s se usa la de por defecto
    assert.equal(unreadableConfig({ UNREADABLE_REPLY_WAIT_SECONDS: '2' }).waitMs, DEFAULT_UNREADABLE_WAIT_MS)
    assert.equal(unreadableConfig({ UNREADABLE_REPLY_WAIT_SECONDS: '600' }).waitMs, DEFAULT_UNREADABLE_WAIT_MS)
    assert.equal(unreadableConfig({ UNREADABLE_REPLY_TEXT: '  ¿Me repites?  ' }).text, '¿Me repites?')
    assert.equal(unreadableConfig({ UNREADABLE_REPLY_TEXT: '   ' }).text, DEFAULT_UNREADABLE_REPLY)
})

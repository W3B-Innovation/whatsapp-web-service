import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
    classifyUpsert,
    isOwnSentMessage,
    isIgnoredChat,
    offlineMaxAgeSeconds,
    timestampSeconds,
    DEFAULT_OFFLINE_MAX_AGE_MIN
} from '../src/inboundPolicy.js'

const NOW = 1_800_000_000
const opts = { nowSec: NOW, maxAgeSec: 30 * 60 }
const delCliente = (haceSegundos) => ({
    key: { remoteJid: '5219511111111@s.whatsapp.net', fromMe: false, id: 'ABC' },
    messageTimestamp: NOW - haceSegundos,
    message: { conversation: 'hola' }
})

test('lo que llega en vivo siempre se procesa', () => {
    assert.equal(classifyUpsert('notify', delCliente(5), opts), 'live')
})

test('lo que el cliente escribió durante una reconexión ya no se pierde', () => {
    // Antes solo se procesaba 'notify' y esto se descartaba sin respuesta
    assert.equal(classifyUpsert('append', delCliente(90), opts), 'offline')
    assert.equal(classifyUpsert('append', delCliente(30 * 60), opts), 'offline')
})

test('lo de la desconexión que es más viejo que el límite no se contesta', () => {
    assert.equal(classifyUpsert('append', delCliente(30 * 60 + 1), opts), 'too_old')
})

test('lo que manda el propio socket (append con fromMe) no se trata como mensaje del cliente', () => {
    const propio = { ...delCliente(1), key: { ...delCliente(1).key, fromMe: true } }
    assert.equal(classifyUpsert('append', propio, opts), null)
    assert.equal(isOwnSentMessage('append', propio), true)
    // Lo que se manda desde el teléfono llega como 'notify' y sigue igual que antes
    assert.equal(isOwnSentMessage('notify', propio), false)
})

test('sin timestamp o con un tipo desconocido no se procesa', () => {
    assert.equal(classifyUpsert('append', { key: { fromMe: false } }, opts), null)
    assert.equal(classifyUpsert('otro', delCliente(1), opts), null)
    assert.equal(classifyUpsert('append', null, opts), null)
})

test('el timestamp puede venir como Long de protobuf', () => {
    assert.equal(timestampSeconds({ toNumber: () => 123, low: 1 }), 123)
    assert.equal(timestampSeconds({ low: 456, high: 0 }), 456)
    assert.equal(timestampSeconds('789'), 789)
    assert.equal(timestampSeconds(undefined), 0)
    const conLong = { ...delCliente(0), messageTimestamp: { toNumber: () => NOW - 60 } }
    assert.equal(classifyUpsert('append', conLong, opts), 'offline')
})

test('la antigüedad máxima se ajusta con OFFLINE_MESSAGE_MAX_AGE_MIN', () => {
    assert.equal(offlineMaxAgeSeconds({}), DEFAULT_OFFLINE_MAX_AGE_MIN * 60)
    assert.equal(offlineMaxAgeSeconds({ OFFLINE_MESSAGE_MAX_AGE_MIN: '10' }), 600)
    assert.equal(offlineMaxAgeSeconds({ OFFLINE_MESSAGE_MAX_AGE_MIN: '0' }), DEFAULT_OFFLINE_MAX_AGE_MIN * 60)
    assert.equal(offlineMaxAgeSeconds({ OFFLINE_MESSAGE_MAX_AGE_MIN: 'abc' }), DEFAULT_OFFLINE_MAX_AGE_MIN * 60)
})

test('grupos, difusiones y canales no son chats de cliente', () => {
    assert.equal(isIgnoredChat('123@g.us'), true)
    assert.equal(isIgnoredChat('status@broadcast'), true)
    assert.equal(isIgnoredChat('123@newsletter'), true)
    assert.equal(isIgnoredChat(''), true)
    assert.equal(isIgnoredChat('5219511111111@s.whatsapp.net'), false)
    assert.equal(isIgnoredChat('206746991730873@lid'), false)
})

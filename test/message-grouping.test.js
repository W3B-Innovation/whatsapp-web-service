import assert from 'node:assert/strict'
import { test } from 'node:test'
import { groupingDelayMs, bufferKey, DEFAULT_GROUP_MS, LOCATION_GROUP_MS } from '../src/messageGrouping.js'

test('con texto espera 8 s por defecto: alcanza para la ráfaga de un cliente (:00, :07, :08, :13)', () => {
    assert.equal(groupingDelayMs({ env: {} }), DEFAULT_GROUP_MS)
    assert.equal(DEFAULT_GROUP_MS, 8000)
    // Los huecos de la plática real: 7 s, 1 s y 5 s. Con 8 s, ninguno corta el grupo.
    for (const hueco of [7000, 1000, 5000]) assert.ok(hueco < groupingDelayMs({ env: {} }))
})

test('con pin de ubicación se manda casi de inmediato', () => {
    assert.equal(groupingDelayMs({ hasLocation: true, env: { MESSAGE_GROUP_MS: '15000' } }), LOCATION_GROUP_MS)
})

test('MESSAGE_GROUP_MS lo ajusta, y un valor inválido usa el de siempre', () => {
    assert.equal(groupingDelayMs({ env: { MESSAGE_GROUP_MS: '10000' } }), 10000)
    for (const malo of ['x', '0', '-5', '500', '999999', '', undefined]) {
        assert.equal(groupingDelayMs({ env: { MESSAGE_GROUP_MS: malo } }), DEFAULT_GROUP_MS, `valor ${malo}`)
    }
})

test('el mismo cliente en dos cuentas no comparte grupo', () => {
    assert.notEqual(bufferKey('plataforma-concierge', '5219511112222'), bufferKey('restaurante-1', '5219511112222'))
    assert.equal(bufferKey('a', '1'), bufferKey('a', '1'))
})

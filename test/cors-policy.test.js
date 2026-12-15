import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseAllowedOrigins, isAllowedOrigin } from '../src/corsPolicy.js'

const lista = parseAllowedOrigins('https://crm.bitend.ai, https://smart.w3binnovation.com/, no-es-url')

test('normaliza la lista y descarta lo que no es URL', () => {
    assert.deepEqual(lista, ['https://crm.bitend.ai', 'https://smart.w3binnovation.com'])
})

test('acepta solo orígenes idénticos', () => {
    assert.equal(isAllowedOrigin('https://crm.bitend.ai', lista), true)
    assert.equal(isAllowedOrigin('https://smart.w3binnovation.com', lista), true)
})

test('rechaza dominios que solo empiezan igual o cambian puerto o esquema', () => {
    for (const origin of [
        'https://crm.bitend.ai.atacante.com',
        'https://crm.bitend.ai:8443',
        'http://crm.bitend.ai',
        'https://otro.bitend.ai',
        'null',
        '',
    ]) {
        assert.equal(isAllowedOrigin(origin, lista), false, origin)
    }
})

test('localhost real sí (desarrollo), un dominio que lo contiene no', () => {
    assert.equal(isAllowedOrigin('http://localhost:4200', lista), true)
    assert.equal(isAllowedOrigin('http://127.0.0.1:3000', lista), true)
    assert.equal(isAllowedOrigin('https://localhost.atacante.com', lista), false)
    assert.equal(isAllowedOrigin('https://atacante.com/localhost', lista), false)
})

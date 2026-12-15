import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isValidAccountId, authFolderFor, rejectInvalidAccountId } from '../src/accountId.js'

test('acepta los formatos de cuenta que ya existen', () => {
    for (const id of [
        'account-1',
        'default',
        'plataforma-concierge',
        '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b',
        '5215512345678',
        'empresa-42-slot-1',
        'SOYANDRADE_abc123',
    ]) {
        assert.equal(isValidAccountId(id), true, id)
    }
})

test('rechaza ids que se salen de la carpeta del servicio', () => {
    for (const id of [
        'plataforma-concierge/../../home',
        '../etc',
        'a/b',
        'a\\b',
        'x..y',
        '.oculta',
        '',
        'a'.repeat(101),
        'con espacio',
        'a\u0000b',
    ]) {
        assert.equal(isValidAccountId(id), false, JSON.stringify(id))
    }
    assert.equal(isValidAccountId(['a', 'b']), false)
    assert.equal(isValidAccountId(null), false)
})

test('authFolderFor arma la carpeta o lanza', () => {
    assert.equal(authFolderFor('plataforma-concierge'), 'auth_baileys_plataforma-concierge')
    assert.throws(() => authFolderFor('x/../../algo'), /accountId inválido/)
})

function fakeRes() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this },
        json(b) { this.body = b; return this },
    }
}

test('el middleware responde 400 con un accountId peligroso en body o query', () => {
    for (const req of [
        { query: {}, body: { accountId: 'x/../../algo' } },
        { query: { accountId: '../algo' }, body: {} },
        { query: { accountId: ['a', 'b'] }, body: {} },
    ]) {
        const res = fakeRes()
        let siguio = false
        rejectInvalidAccountId(req, res, () => { siguio = true })
        assert.equal(siguio, false)
        assert.equal(res.statusCode, 400)
    }
})

test('el middleware deja pasar ids válidos y la ausencia de id', () => {
    for (const req of [
        { query: {}, body: { accountId: 'plataforma-concierge' } },
        { query: { accountId: 'account-1' } },
        { query: {}, body: {} },
        { query: {}, body: { accountId: null } },
        { query: {} },
    ]) {
        let siguio = false
        rejectInvalidAccountId(req, fakeRes(), () => { siguio = true })
        assert.equal(siguio, true, JSON.stringify(req))
    }
})

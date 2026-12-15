import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { webhookHeaders, webhookTarget, redactUrl } from '../src/webhookAuth.js'

const VARS = ['CRM_WEBHOOK_TOKEN', 'CRM_SYNC_TOKEN', 'CRM_WEBHOOK_ORIGINS', 'CRM_WEBHOOK_URL', 'SMART_W3B_WEBHOOK_URL', 'WEBHOOK_TOKEN_IN_HEADER_ONLY']
let guardadas

beforeEach(() => {
    guardadas = Object.fromEntries(VARS.map(v => [v, process.env[v]]))
    for (const v of VARS) delete process.env[v]
    process.env.CRM_WEBHOOK_TOKEN = 'token-de-prueba'
    process.env.CRM_WEBHOOK_ORIGINS = 'https://crm.ejemplo.com'
})

afterEach(() => {
    for (const v of VARS) {
        if (guardadas[v] === undefined) delete process.env[v]
        else process.env[v] = guardadas[v]
    }
})

test('manda el token al CRM de la lista', () => {
    const h = webhookHeaders('https://crm.ejemplo.com/api/whatsapp/web-sync/abc')
    assert.equal(h.Authorization, 'Bearer token-de-prueba')
})

test('no manda el token a otro dominio aunque la ruta sea la del CRM', () => {
    const h = webhookHeaders('https://atacante.com/api/whatsapp/web-sync/abc')
    assert.equal(h.Authorization, undefined)
    assert.equal(h['Content-Type'], 'application/json')
})

test('no se engaña con un dominio que solo empieza igual', () => {
    const h = webhookHeaders('https://crm.ejemplo.com.atacante.com/api/whatsapp/web-sync/abc')
    assert.equal(h.Authorization, undefined)
})

test('el origen de CRM_WEBHOOK_URL también cuenta como CRM', () => {
    process.env.CRM_WEBHOOK_URL = 'https://otro-crm.ejemplo.com/hook'
    const h = webhookHeaders('https://otro-crm.ejemplo.com/api/whatsapp/web-sync/abc')
    assert.equal(h.Authorization, 'Bearer token-de-prueba')
})

test('sin token o sin url no agrega Authorization', () => {
    delete process.env.CRM_WEBHOOK_TOKEN
    assert.equal(webhookHeaders('https://crm.ejemplo.com/x').Authorization, undefined)
    process.env.CRM_WEBHOOK_TOKEN = 'token-de-prueba'
    assert.equal(webhookHeaders('').Authorization, undefined)
    assert.equal(webhookHeaders('no es url').Authorization, undefined)
})

const BOT = 'https://api.heychef.ejemplo/api/v1/webhooks/whatsapp-qr?token=secreto-del-bot'

test('el token del bot también viaja en X-Bot-Token', () => {
    const h = webhookHeaders(BOT)
    assert.equal(h['X-Bot-Token'], 'secreto-del-bot')
    assert.equal(h.Authorization, undefined)
    assert.equal(webhookHeaders('https://api.heychef.ejemplo/hook')['X-Bot-Token'], undefined)
})

test('por defecto la URL conserva el token (compatible con un backend que aún no lee el encabezado)', () => {
    assert.equal(webhookTarget(BOT), BOT)
})

test('con WEBHOOK_TOKEN_IN_HEADER_ONLY=true el token sale de la URL', () => {
    process.env.WEBHOOK_TOKEN_IN_HEADER_ONLY = 'true'
    assert.equal(webhookTarget(BOT), 'https://api.heychef.ejemplo/api/v1/webhooks/whatsapp-qr')
    assert.equal(webhookTarget('https://x.ejemplo/h?a=1&token=t&b=2'), 'https://x.ejemplo/h?a=1&b=2')
    assert.equal(webhookTarget('https://x.ejemplo/h?a=1'), 'https://x.ejemplo/h?a=1')
    assert.equal(webhookTarget('no es url'), 'no es url')
})

test('redactUrl no deja el token en el log', () => {
    const r = redactUrl(BOT)
    assert.equal(r.includes('secreto-del-bot'), false)
    assert.ok(r.includes('token=***'))
    assert.equal(redactUrl('/hook?token=abc&x=1').includes('abc'), false)
    assert.equal(redactUrl('https://x.ejemplo/h?a=1'), 'https://x.ejemplo/h?a=1')
})

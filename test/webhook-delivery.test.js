import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { deliverWithRetry, shouldRetry } from '../src/webhookDelivery.js'

const sinEspera = async () => {}
const respuesta = (status) => ({ status, ok: status >= 200 && status < 300, text: async () => `cuerpo ${status}` })
const errorDeRed = (code) => Object.assign(new Error(code), { code })

function fetchSecuencia(pasos) {
    const llamadas = []
    const fn = async (url, opts) => {
        llamadas.push(opts)
        const paso = pasos[Math.min(llamadas.length - 1, pasos.length - 1)]
        if (paso instanceof Error) throw paso
        return respuesta(paso)
    }
    fn.llamadas = llamadas
    return fn
}

test('reintenta solo cuando es seguro que no llegó', () => {
    assert.equal(shouldRetry({ error: errorDeRed('ECONNREFUSED') }), true)
    assert.equal(shouldRetry({ error: errorDeRed('EAI_AGAIN') }), true)
    assert.equal(shouldRetry({ status: 502 }), true)
    assert.equal(shouldRetry({ status: 503 }), true)
    assert.equal(shouldRetry({ status: 429 }), true)
    // Pudo haberse procesado: repetir duplicaría la respuesta o el pedido
    assert.equal(shouldRetry({ status: 500 }), false)
    assert.equal(shouldRetry({ status: 504 }), false)
    assert.equal(shouldRetry({ status: 400 }), false)
    assert.equal(shouldRetry({ error: errorDeRed('ECONNRESET') }), false)
    assert.equal(shouldRetry({ error: Object.assign(new Error('abort'), { name: 'AbortError' }) }), false)
})

test('entrega al primer intento', async () => {
    const f = fetchSecuencia([200])
    const r = await deliverWithRetry('http://bot/hook', { body: '{}', fetchImpl: f, sleep: sinEspera })
    assert.deepEqual(r, { ok: true, status: 200, attempts: 1 })
    assert.equal(f.llamadas[0].method, 'POST')
    assert.equal(f.llamadas[0].body, '{}')
})

test('backend reiniciando: reintenta y entrega', async () => {
    const esperas = []
    const avisos = []
    const f = fetchSecuencia([errorDeRed('ECONNREFUSED'), 502, 200])
    const r = await deliverWithRetry('http://bot/hook', {
        body: '{}', fetchImpl: f, backoffMs: [10, 20, 30], sleep: async (ms) => esperas.push(ms),
        onRetry: (info) => avisos.push(info.attempt),
    })
    assert.equal(r.ok, true)
    assert.equal(r.attempts, 3)
    assert.deepEqual(esperas, [10, 20])
    assert.deepEqual(avisos, [1, 2])
})

test('se rinde después del último reintento', async () => {
    const f = fetchSecuencia([503])
    const r = await deliverWithRetry('http://bot/hook', { body: '{}', fetchImpl: f, backoffMs: [1, 1, 1], sleep: sinEspera })
    assert.equal(r.ok, false)
    assert.equal(r.status, 503)
    assert.equal(r.attempts, 4)
    assert.equal(f.llamadas.length, 4)
})

test('un 500 no se repite', async () => {
    const f = fetchSecuencia([500, 200])
    const r = await deliverWithRetry('http://bot/hook', { body: '{}', fetchImpl: f, sleep: sinEspera })
    assert.equal(r.ok, false)
    assert.equal(r.status, 500)
    assert.equal(r.body, 'cuerpo 500')
    assert.equal(f.llamadas.length, 1)
})

test('con node-fetch real: tiempo agotado no se repite y 503 sí', async () => {
    let peticiones = 0
    const server = http.createServer((req, res) => {
        peticiones++
        if (req.url === '/lento') return // nunca contesta
        if (peticiones === 1) {
            res.writeHead(503)
            return res.end('reiniciando')
        }
        res.writeHead(200)
        res.end('ok')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    try {
        const r1 = await deliverWithRetry(`${base}/hook`, { body: '{}', backoffMs: [5], sleep: sinEspera })
        assert.equal(r1.ok, true)
        assert.equal(r1.attempts, 2)

        const antes = peticiones
        const r2 = await deliverWithRetry(`${base}/lento`, { body: '{}', timeoutMs: 200, backoffMs: [5, 5], sleep: sinEspera })
        assert.equal(r2.ok, false)
        assert.equal(r2.error.name, 'AbortError')
        assert.equal(r2.attempts, 1)
        assert.equal(peticiones - antes, 1)
    } finally {
        server.closeAllConnections()
        server.close()
    }
})

test('con node-fetch real: sin servidor reintenta (ECONNREFUSED)', async () => {
    const server = http.createServer()
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    await new Promise((resolve) => server.close(resolve))
    const r = await deliverWithRetry(`http://127.0.0.1:${port}/hook`, { body: '{}', backoffMs: [1, 1], sleep: sinEspera })
    assert.equal(r.ok, false)
    assert.equal(r.error.code, 'ECONNREFUSED')
    assert.equal(r.attempts, 3)
})

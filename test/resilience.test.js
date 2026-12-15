import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BoundedCache } from '../src/boundedCache.js'
import { writeFileAtomic, createSerializedWriter } from '../src/atomicFile.js'
import { createRateLimiter, trustProxySetting } from '../src/rateLimit.js'

// --- Caché acotada ---

test('la caché respeta el tope sacando lo más viejo', () => {
    const c = new BoundedCache({ maxEntries: 3 })
    for (const k of ['a', 'b', 'c', 'd']) c.set(k, k.toUpperCase())
    assert.equal(c.size, 3)
    assert.equal(c.has('a'), false)
    assert.equal(c.get('d'), 'D')
})

test('refrescar una entrada la hace la más nueva', () => {
    const c = new BoundedCache({ maxEntries: 2 })
    c.set('a', 1).set('b', 2).set('a', 3).set('c', 4)
    assert.equal(c.has('b'), false)
    assert.equal(c.get('a'), 3)
})

test('lo caducado se borra al consultarlo y null cuenta como valor', () => {
    let t = 0
    const c = new BoundedCache({ ttlMs: 100, now: () => t })
    c.set('sin-foto', null)
    assert.equal(c.has('sin-foto'), true)
    assert.equal(c.get('sin-foto'), null)
    t = 100
    assert.equal(c.has('sin-foto'), false)
    assert.equal(c.size, 0)
})

// --- Escritura atómica ---

function carpetaTemporal() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sesiones-'))
}

test('writeFileAtomic reemplaza el archivo completo y no deja temporales', async () => {
    const dir = carpetaTemporal()
    const file = path.join(dir, 'sessions.json')
    fs.writeFileSync(file, '{"viejo":true}')
    await writeFileAtomic(file, '{"nuevo":true}')
    assert.equal(fs.readFileSync(file, 'utf8'), '{"nuevo":true}')
    assert.deepEqual(fs.readdirSync(dir), ['sessions.json'])
})

test('si falla la escritura el archivo anterior queda intacto', async () => {
    const dir = carpetaTemporal()
    const file = path.join(dir, 'sessions.json')
    fs.writeFileSync(file, '{"viejo":true}')
    await assert.rejects(writeFileAtomic(path.join(dir, 'no-existe', 'x.json'), 'x'))
    assert.equal(fs.readFileSync(file, 'utf8'), '{"viejo":true}')
})

test('muchos guardados seguidos: nunca a la vez y gana el último estado', async () => {
    const dir = carpetaTemporal()
    const file = path.join(dir, 'sessions.json')
    let estado = 0
    let escribiendo = 0
    let maxSimultaneas = 0
    const save = createSerializedWriter(file, () => {
        escribiendo++
        maxSimultaneas = Math.max(maxSimultaneas, escribiendo)
        queueMicrotask(() => escribiendo--)
        return JSON.stringify({ estado })
    })
    const promesas = []
    for (let i = 1; i <= 20; i++) {
        estado = i
        promesas.push(save())
    }
    await Promise.all(promesas)
    await save()
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).estado, 20)
    assert.equal(maxSimultaneas, 1)
    assert.deepEqual(fs.readdirSync(dir), ['sessions.json'])
})

test('un error al guardar se reporta y el siguiente guardado funciona', async () => {
    const dir = carpetaTemporal()
    const errores = []
    let destino = path.join(dir, 'no-existe', 'sessions.json')
    const save = createSerializedWriter(destino, () => '{}', { onError: (e) => errores.push(e) })
    await save()
    assert.equal(errores.length, 1)
    destino = path.join(dir, 'ok.json')
    const save2 = createSerializedWriter(destino, () => '{"ok":1}')
    await save2()
    assert.equal(fs.readFileSync(destino, 'utf8'), '{"ok":1}')
})

// --- Límite de peticiones ---

test('el límite deja pasar hasta max por ventana y avisa una sola vez', () => {
    let t = 0
    const l = createRateLimiter({ windowMs: 1000, max: 3, now: () => t })
    const r = [1, 2, 3, 4, 5].map(() => l.hit('1.2.3.4'))
    assert.deepEqual(r.map(x => x.allowed), [true, true, true, false, false])
    assert.deepEqual(r.map(x => x.first), [false, false, false, true, false])
    assert.equal(r[3].retryAfterSeconds, 1)
    assert.equal(l.hit('5.6.7.8').allowed, true) // otra IP, otra cuenta
    t = 1000
    assert.equal(l.hit('1.2.3.4').allowed, true) // ventana nueva
})

test('el límite no crece sin tope con muchas IPs', () => {
    let t = 0
    const l = createRateLimiter({ windowMs: 1000, max: 1, maxKeys: 100, now: () => t })
    for (let i = 0; i < 1000; i++) l.hit(`10.0.${i >> 8}.${i & 255}`)
    assert.ok(l.size <= 100, `size ${l.size}`)
})

test('TRUST_PROXY: por defecto solo un proxy local', () => {
    assert.equal(trustProxySetting(undefined), 'loopback')
    assert.equal(trustProxySetting(''), 'loopback')
    assert.equal(trustProxySetting('false'), false)
    assert.equal(trustProxySetting('true'), true)
    assert.equal(trustProxySetting('1'), 1)
    assert.equal(trustProxySetting('loopback, 10.0.0.0/8'), 'loopback, 10.0.0.0/8')
})

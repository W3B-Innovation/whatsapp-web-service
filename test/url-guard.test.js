import { test, before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { isPrivateAddress, parseAllowedUrl, safeFetch, openMediaSource } from '../src/urlGuard.js'

const guardado = process.env.SSRF_ALLOWED_HOSTS
afterEach(() => {
    if (guardado === undefined) delete process.env.SSRF_ALLOWED_HOSTS
    else process.env.SSRF_ALLOWED_HOSTS = guardado
})

let server
let port
before(async () => {
    server = http.createServer((req, res) => {
        if (req.url === '/grande') {
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '5000' })
            res.end(Buffer.alloc(5000, 1))
        } else if (req.url === '/a-interna') {
            res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' })
            res.end()
        } else {
            res.writeHead(200, { 'Content-Type': 'text/plain' })
            res.end('contenido')
        }
    })
    await new Promise((resolve) => server.listen(0, resolve))
    port = server.address().port
})
after(() => server.close())

async function leer(stream) {
    const partes = []
    for await (const p of stream) partes.push(p)
    return Buffer.concat(partes)
}

test('reconoce direcciones internas y reservadas', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.10', '169.254.169.254',
        '100.64.0.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:a9fe:a9fe']) {
        assert.equal(isPrivateAddress(ip), true, ip)
    }
    for (const ip of ['8.8.8.8', '157.240.1.35', '2606:4700:4700::1111']) {
        assert.equal(isPrivateAddress(ip), false, ip)
    }
    assert.equal(isPrivateAddress('no-es-ip'), true)
})

test('solo acepta http(s) hacia fuera', () => {
    assert.equal(parseAllowedUrl('https://ejemplo.com/foto.jpg').hostname, 'ejemplo.com')
    for (const url of [
        '/home/aldair/whatsapp-web-service/.env',
        'file:///etc/passwd',
        'ftp://ejemplo.com/x',
        'http://127.0.0.1:8080/',
        'http://2130706433/',
        'http://0x7f.0.0.1/',
        'http://[::1]/',
        'http://169.254.169.254/latest/meta-data/',
        'https://usuario:clave@ejemplo.com/',
        'no es url',
    ]) {
        assert.throws(() => parseAllowedUrl(url), (e) => e.code === 'EBLOCKED', url)
    }
})

test('una IP interna permitida por SSRF_ALLOWED_HOSTS pasa', () => {
    process.env.SSRF_ALLOWED_HOSTS = '127.0.0.1'
    assert.equal(parseAllowedUrl('http://127.0.0.1:8085/x').hostname, '127.0.0.1')
})

test('un nombre que resuelve a localhost se bloquea al conectar', async () => {
    delete process.env.SSRF_ALLOWED_HOSTS
    await assert.rejects(safeFetch(`http://localhost:${port}/`), (e) => /red interna/.test(e.message))
})

test('con localhost permitido la descarga funciona', async () => {
    process.env.SSRF_ALLOWED_HOSTS = 'localhost'
    const res = await safeFetch(`http://localhost:${port}/`)
    assert.equal(await res.text(), 'contenido')
})

test('una redirección a la red interna se corta', async () => {
    process.env.SSRF_ALLOWED_HOSTS = 'localhost'
    await assert.rejects(safeFetch(`http://localhost:${port}/a-interna`), (e) => e.code === 'EBLOCKED')
})

test('sigue redirecciones públicas y corta las cadenas largas', async () => {
    const llamadas = []
    const fakeFetch = async (url) => {
        llamadas.push(url)
        const n = llamadas.length
        return {
            status: n < 3 ? 302 : 200,
            ok: n >= 3,
            url,
            headers: new Map([['location', n < 3 ? `https://salto${n}.ejemplo.com/` : null]]),
            body: { resume() {} },
        }
    }
    const res = await safeFetch('https://inicio.ejemplo.com/', { fetchImpl: fakeFetch })
    assert.equal(res.url, 'https://salto2.ejemplo.com/')
    assert.deepEqual(llamadas, ['https://inicio.ejemplo.com/', 'https://salto1.ejemplo.com/', 'https://salto2.ejemplo.com/'])

    const siempreRedirige = async (url) => ({ status: 301, ok: false, url, headers: new Map([['location', '/otra']]), body: { resume() {} } })
    await assert.rejects(safeFetch('https://bucle.ejemplo.com/', { fetchImpl: siempreRedirige }), /Demasiadas redirecciones/)
})

test('media: rutas locales y file:// nunca llegan a Baileys', async () => {
    for (const url of ['/etc/passwd', './.env', 'file:///etc/passwd', 'C:\\Windows\\win.ini']) {
        await assert.rejects(openMediaSource(url), (e) => e.code === 'EBLOCKED', url)
    }
})

test('media: un data: URL pasa tal cual, sin descargar', async () => {
    const url = 'data:image/png;base64,iVBORw0KGgo='
    assert.deepEqual(await openMediaSource(url), { url })
})

test('media: devuelve el flujo de la descarga', async () => {
    process.env.SSRF_ALLOWED_HOSTS = 'localhost'
    const src = await openMediaSource(`http://localhost:${port}/`)
    assert.equal(src.url, undefined)
    assert.equal((await leer(src.stream)).toString(), 'contenido')
})

test('media: corta un archivo más grande que el límite', async () => {
    process.env.SSRF_ALLOWED_HOSTS = 'localhost'
    // El servidor declara Content-Length: se rechaza antes de descargar
    await assert.rejects(openMediaSource(`http://localhost:${port}/grande`, { maxBytes: 1000 }), /límite/)
})

test('media: sin Content-Length el límite corta el flujo', async () => {
    const cuerpo = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Transfer-Encoding': 'chunked' })
        res.write(Buffer.alloc(800, 1))
        res.end(Buffer.alloc(800, 1))
    })
    await new Promise((resolve) => cuerpo.listen(0, resolve))
    try {
        process.env.SSRF_ALLOWED_HOSTS = 'localhost'
        const src = await openMediaSource(`http://localhost:${cuerpo.address().port}/`, { maxBytes: 1000 })
        await assert.rejects(leer(src.stream), /límite/)
    } finally {
        cuerpo.close()
    }
})

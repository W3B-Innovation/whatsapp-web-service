import dns from 'dns'
import net from 'net'
import http from 'http'
import https from 'https'
import { Transform } from 'stream'
import fetch from 'node-fetch'

// Descargas a URLs que manda quien llama a la API (media de /send-message,
// enlaces de /resolve-group). Sin freno, una URL apuntaba a la red interna
// (169.254.169.254, localhost, 10.x...) y el contenido salía por WhatsApp; y
// una ruta sin http (p. ej. /home/.../.env) Baileys la abría como archivo local.

const BLOCKED = new net.BlockList()
for (const [net4, prefix] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
    ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
    ['224.0.0.0', 4], ['240.0.0.0', 4],
]) BLOCKED.addSubnet(net4, prefix, 'ipv4')
for (const [net6, prefix] of [
    ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['100::', 64], ['2001:db8::', 32],
    ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
]) BLOCKED.addSubnet(net6, prefix, 'ipv6')

/** IP de red interna, local o reservada (incluye IPv4 dentro de IPv6, ::ffff:127.0.0.1). */
export function isPrivateAddress(ip) {
    const family = net.isIP(ip)
    if (family === 4) return BLOCKED.check(ip, 'ipv4')
    if (family === 6) return BLOCKED.check(ip, 'ipv6')
    return true // lo que no es una IP no se da por bueno
}

/** Hosts que sí pueden ser internos (p. ej. localhost en desarrollo): SSRF_ALLOWED_HOSTS=localhost,storage.interno */
function allowedHosts() {
    return (process.env.SSRF_ALLOWED_HOSTS || '')
        .split(',').map(h => h.trim().toLowerCase()).filter(Boolean)
}

function isAllowedHost(hostname) {
    return allowedHosts().includes(String(hostname).toLowerCase())
}

function blocked(message) {
    const err = new Error(message)
    err.code = 'EBLOCKED'
    return err
}

/** La URL, si es http(s) y no apunta (por IP escrita) a una red interna. */
export function parseAllowedUrl(raw) {
    let u
    try {
        u = new URL(String(raw).trim())
    } catch {
        throw blocked('URL inválida')
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        throw blocked('Solo se aceptan URLs http o https')
    }
    if (u.username || u.password) {
        throw blocked('La URL no puede llevar usuario ni contraseña')
    }
    const host = u.hostname.replace(/^\[|\]$/g, '')
    if (net.isIP(host) && isPrivateAddress(host) && !isAllowedHost(host)) {
        throw blocked('Destino no permitido: red interna')
    }
    return u
}

// Al conectar se revisa cada IP a la que resuelve el nombre: así no se cuela
// un dominio que apunte a 127.0.0.1 ni uno que cambie de IP entre la revisión
// y la conexión (DNS rebinding).
function guardedLookup(hostname, options, callback) {
    if (typeof options === 'function') {
        callback = options
        options = {}
    }
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
        if (err) return callback(err)
        if (!isAllowedHost(hostname)) {
            const interna = addresses.find(a => isPrivateAddress(a.address))
            if (interna) return callback(blocked(`Destino no permitido: ${hostname} es de red interna`))
        }
        if (options.all) return callback(null, addresses)
        callback(null, addresses[0].address, addresses[0].family)
    })
}

const httpAgent = new http.Agent({ lookup: guardedLookup })
const httpsAgent = new https.Agent({ lookup: guardedLookup })
const agentFor = (parsed) => (parsed.protocol === 'http:' ? httpAgent : httpsAgent)

const REDIRECTS = new Set([301, 302, 303, 307, 308])

/**
 * GET que sigue redirecciones a mano, revisando cada salto. Devuelve la
 * respuesta final (su .url es la URL final).
 */
export async function safeFetch(rawUrl, { headers, signal, size = 0, maxRedirects = 5, fetchImpl = fetch } = {}) {
    let current = parseAllowedUrl(rawUrl)
    for (let salto = 0; ; salto++) {
        const res = await fetchImpl(current.href, { method: 'GET', headers, signal, size, redirect: 'manual', agent: agentFor })
        const location = res.headers.get('location')
        if (!REDIRECTS.has(res.status) || !location) return res
        if (salto >= maxRedirects) throw blocked('Demasiadas redirecciones')
        res.body?.resume?.()
        current = parseAllowedUrl(new URL(location, current).href)
    }
}

/** Corta el flujo si pasa de maxBytes. */
function byteLimit(maxBytes) {
    let total = 0
    return new Transform({
        transform(chunk, _enc, cb) {
            total += chunk.length
            if (total > maxBytes) return cb(new Error(`El archivo pasa del límite de ${Math.round(maxBytes / 1048576)} MB`))
            cb(null, chunk)
        },
    })
}

const MEDIA_TIMEOUT_MS = 60000

function mediaMaxBytes() {
    const n = Number(process.env.MEDIA_MAX_BYTES)
    return Number.isFinite(n) && n > 0 ? n : 100 * 1024 * 1024
}

/**
 * Lo que se le pasa a Baileys como media: un data: URL tal cual (no descarga
 * nada) o el flujo de una descarga revisada. Nunca un {url} que Baileys
 * resolvería por su cuenta (sin revisar redirecciones, o como archivo local).
 */
export async function openMediaSource(url, { fetchImpl = fetch, timeoutMs = MEDIA_TIMEOUT_MS, maxBytes = mediaMaxBytes() } = {}) {
    if (typeof url === 'string' && url.startsWith('data:')) return { url }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let res
    try {
        res = await safeFetch(url, { signal: controller.signal, fetchImpl })
    } catch (err) {
        clearTimeout(timer)
        throw err
    }
    if (!res.ok) {
        clearTimeout(timer)
        res.body?.resume?.()
        throw new Error(`No se pudo descargar el archivo (HTTP ${res.status})`)
    }
    const declarado = Number(res.headers.get('content-length'))
    if (Number.isFinite(declarado) && declarado > maxBytes) {
        clearTimeout(timer)
        res.body?.resume?.()
        throw new Error(`El archivo pasa del límite de ${Math.round(maxBytes / 1048576)} MB`)
    }
    const limitado = byteLimit(maxBytes)
    res.body.on('error', (err) => limitado.destroy(err))
    limitado.on('close', () => clearTimeout(timer))
    res.body.pipe(limitado)
    return { stream: limitado }
}

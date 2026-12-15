import fetch from 'node-fetch'

// Entrega de los mensajes agrupados al bot. Antes era un solo intento sin
// límite de tiempo: si el backend estaba reiniciando, el mensaje del cliente
// se perdía y nadie le contestaba.
//
// Solo se reintenta cuando es seguro que el backend NO recibió el mensaje
// (no se pudo conectar, o nginx dijo que el backend no está: 502/503, o 429).
// Un 500, un 504 o un tiempo agotado pudieron haberlo procesado ya, y repetirlo
// duplicaría la respuesta del bot o los platillos del pedido.

const RETRY_ERROR_CODES = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ENOTFOUND'])
const RETRY_STATUS = new Set([429, 502, 503])

// Unos 50 s en total: cubre un reinicio del backend.
export const DEFAULT_BACKOFF_MS = [2000, 5000, 15000, 30000]
export const DEFAULT_TIMEOUT_MS = 15000

export function shouldRetry({ status, error }) {
    if (error) return RETRY_ERROR_CODES.has(error.code)
    return RETRY_STATUS.has(status)
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * POST con reintentos. Nunca lanza: devuelve
 * { ok, status, error, body, attempts }.
 */
export async function deliverWithRetry(url, {
    body,
    headers = { 'Content-Type': 'application/json' },
    fetchImpl = fetch,
    backoffMs = DEFAULT_BACKOFF_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    sleep = wait,
    onRetry,
} = {}) {
    for (let attempt = 1; ; attempt++) {
        let status
        let error
        let text
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        try {
            const res = await fetchImpl(url, { method: 'POST', headers, body, signal: controller.signal })
            status = res.status
            if (res.ok) return { ok: true, status, attempts: attempt }
            text = await res.text().catch(() => '')
        } catch (err) {
            error = err
        } finally {
            clearTimeout(timer)
        }

        if (attempt > backoffMs.length || !shouldRetry({ status, error })) {
            return { ok: false, status, error, body: text, attempts: attempt }
        }
        const waitMs = backoffMs[attempt - 1]
        onRetry?.({ attempt, status, error, waitMs })
        await sleep(waitMs)
    }
}

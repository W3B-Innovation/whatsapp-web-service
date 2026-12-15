// Orígenes de navegador que pueden llamar a la API. Antes se comparaba con
// startsWith e includes('localhost'): https://crm.bitend.ai.otro.com y
// https://localhost.otro.com pasaban. Ahora el origen tiene que ser idéntico.

const DEFAULT_ORIGINS = 'https://crm.bitend.ai,https://smart.w3binnovation.com,https://codigos.soyandrade.com,https://soyandrade.com'

/** Los orígenes de ALLOWED_ORIGINS, normalizados (sin ruta ni diagonal final). */
export function parseAllowedOrigins(value = process.env.ALLOWED_ORIGINS || DEFAULT_ORIGINS) {
    const origins = []
    for (const raw of String(value).split(',').map(o => o.trim()).filter(Boolean)) {
        try {
            origins.push(new URL(raw).origin)
        } catch {
            console.warn(`[CORS] Origen ignorado en ALLOWED_ORIGINS (no es una URL): ${raw}`)
        }
    }
    return origins
}

/** Origen idéntico a uno de la lista, o localhost / 127.0.0.1 en cualquier puerto (desarrollo). */
export function isAllowedOrigin(origin, allowedOrigins) {
    let u
    try {
        u = new URL(origin)
    } catch {
        return false
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    if (allowedOrigins.includes(u.origin)) return true
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1'
}

export const CORS_ERROR = 'Not allowed by CORS'

// Límite de peticiones por IP para quien llega SIN llave válida. Los sistemas
// con llave (el backend, el CRM) no se frenan: el bot manda una respuesta por
// cada mensaje de cliente y no puede quedarse callado en hora pico.

export function createRateLimiter({ windowMs = 60000, max = 60, maxKeys = 10000, now = () => Date.now() } = {}) {
    const hits = new Map() // clave -> { count, resetAt }

    function purge(t) {
        for (const [key, entry] of hits) {
            if (t >= entry.resetAt) hits.delete(key)
        }
        // Si aun así hay demasiadas (muchas IPs a la vez), se sueltan las más viejas
        while (hits.size >= maxKeys) hits.delete(hits.keys().next().value)
    }

    return {
        hit(key) {
            const t = now()
            let entry = hits.get(key)
            if (!entry || t >= entry.resetAt) {
                if (!entry && hits.size >= maxKeys) purge(t)
                entry = { count: 0, resetAt: t + windowMs }
                hits.delete(key)
                hits.set(key, entry)
            }
            entry.count++
            return {
                allowed: entry.count <= max,
                retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - t) / 1000)),
                first: entry.count === max + 1, // la primera vez que se pasa en esta ventana
            }
        },
        get size() {
            return hits.size
        },
    }
}

/** Valor de 'trust proxy' de Express a partir de TRUST_PROXY (por defecto: solo un nginx en la misma máquina). */
export function trustProxySetting(value = process.env.TRUST_PROXY) {
    if (value === undefined || value === null || String(value).trim() === '') return 'loopback'
    const v = String(value).trim()
    if (v === 'true') return true
    if (v === 'false') return false
    if (/^\d+$/.test(v)) return Number(v)
    return v
}

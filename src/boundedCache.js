// Caché con caducidad y tope de entradas. La de fotos de perfil era un Map sin
// límite: guardaba cada número que escribía, en todas las cuentas, para siempre
// (lo caducado se ignoraba pero no se borraba).

export class BoundedCache {
    constructor({ maxEntries = 5000, ttlMs = 24 * 60 * 60 * 1000, now = () => Date.now() } = {}) {
        this.maxEntries = maxEntries
        this.ttlMs = ttlMs
        this.now = now
        this.entries = new Map()
    }

    /** El valor si está y no ha caducado; si caducó, se borra. */
    get(key) {
        const entry = this.entries.get(key)
        if (!entry) return undefined
        if (this.now() - entry.at >= this.ttlMs) {
            this.entries.delete(key)
            return undefined
        }
        return entry.value
    }

    has(key) {
        this.get(key) // borra la entrada si ya caducó
        return this.entries.has(key)
    }

    /** Guarda (o refresca) y, si se pasa del tope, saca lo más viejo. */
    set(key, value) {
        this.entries.delete(key)
        this.entries.set(key, { value, at: this.now() })
        while (this.entries.size > this.maxEntries) {
            this.entries.delete(this.entries.keys().next().value)
        }
        return this
    }

    get size() {
        return this.entries.size
    }
}

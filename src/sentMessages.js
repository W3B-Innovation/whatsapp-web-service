// Copia de los mensajes que mandamos, para reenviarlos si el cliente no los pudo leer.
//
// Cuando el teléfono del cliente no logra descifrar una respuesta del bot, le pide a
// Baileys que la mande otra vez. Baileys solo guarda lo de los últimos 5 minutos;
// después llamaba a getMessage, que devolvía el texto fijo '...', y el cliente
// recibía "..." en lugar de la respuesta. Aquí se guardan 24 horas (en memoria: un
// reinicio del servicio las borra). Si no está, getMessage devuelve undefined y
// Baileys no reenvía nada, que es mejor que mandar un texto equivocado.

import { BoundedCache } from './boundedCache.js'

export function createSentMessageStore({ maxEntries = 3000, ttlMs = 24 * 60 * 60 * 1000, now } = {}) {
    const cache = new BoundedCache({ maxEntries, ttlMs, now })
    // Por id: la petición de reenvío puede traer el chat como LID aunque se mandó al número
    const keyOf = (accountId, messageId) => `${accountId}:${messageId}`

    return {
        remember(accountId, msg) {
            const id = msg?.key?.id
            if (!id || !msg.message) return false
            cache.set(keyOf(accountId, id), msg.message)
            return true
        },
        get(accountId, messageId) {
            if (!messageId) return undefined
            return cache.get(keyOf(accountId, messageId))
        },
        get size() {
            return cache.size
        },
    }
}

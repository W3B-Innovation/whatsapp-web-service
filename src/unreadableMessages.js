// Mensajes que llegan sin contenido.
//
// A veces WhatsApp entrega al dispositivo vinculado solo el aviso de un mensaje, o un
// mensaje que no se puede descifrar. Baileys lo emite como un "stub" CIPHERTEXT y
// trata de recuperarlo: le pide al remitente que lo reenvíe y, en algunos casos, se
// lo pide al teléfono principal. Si el teléfono está apagado o sin internet, el
// contenido nunca llega y el cliente se quedaba sin respuesta, sin que quedara
// rastro en los logs.
//
// Ahora se espera un poco a que llegue el contenido real (mismo id de mensaje). Si no
// llega, se avisa (onUnresolved) para pedirle al cliente que lo repita. Una sola vez
// por chat en un rato, aunque se hayan perdido varios mensajes seguidos.

import { BoundedCache } from './boundedCache.js'

/** WAMessageStubType.CIPHERTEXT en Baileys: mensaje que no se pudo leer. */
export const CIPHERTEXT_STUB = 2

/** Cuánto esperar a que llegue el contenido real antes de pedirle al cliente que repita. */
export const DEFAULT_UNREADABLE_WAIT_MS = 25000
/** En este tiempo no se le vuelve a pedir lo mismo al mismo chat. */
export const DEFAULT_UNREADABLE_COOLDOWN_MS = 2 * 60 * 1000
export const DEFAULT_UNREADABLE_REPLY = 'Perdón, no alcancé a leer uno de tus mensajes 🙏 ¿Me lo puedes volver a enviar?'

const MIN_WAIT_MS = 5000
const MAX_WAIT_MS = 120000

/** El mensaje llegó sin contenido legible. */
export function isUnreadableStub(msg) {
    return msg?.messageStubType === CIPHERTEXT_STUB
}

/**
 * Configuración desde el entorno:
 *   UNREADABLE_REPLY_ENABLED       'false' apaga la respuesta automática (se sigue registrando)
 *   UNREADABLE_REPLY_WAIT_SECONDS  espera antes de responder, entre 5 y 120 s
 *   UNREADABLE_REPLY_TEXT          texto que se le manda al cliente
 */
export function unreadableConfig(env = process.env) {
    const enabled = String(env?.UNREADABLE_REPLY_ENABLED ?? 'true').trim().toLowerCase() !== 'false'
    const seconds = Number.parseInt(env?.UNREADABLE_REPLY_WAIT_SECONDS, 10)
    const waitMs = Number.isFinite(seconds) && seconds * 1000 >= MIN_WAIT_MS && seconds * 1000 <= MAX_WAIT_MS
        ? seconds * 1000
        : DEFAULT_UNREADABLE_WAIT_MS
    const text = String(env?.UNREADABLE_REPLY_TEXT || '').trim() || DEFAULT_UNREADABLE_REPLY
    return { enabled, waitMs, text }
}

/**
 * Lleva la cuenta de los mensajes sin contenido que siguen esperando.
 *   track(accountId, messageId, chatJid)  empieza a esperar; false si ya se esperaba
 *   resolve(accountId, messageId)         llegó el contenido; true si se estaba esperando
 * Si se acaba la espera sin contenido, llama onUnresolved({ accountId, messageId, chatJid,
 * waitedMs, inCooldown }). inCooldown indica que a ese chat ya se le pidió hace poco.
 */
export function createUnreadableTracker({
    waitMs = DEFAULT_UNREADABLE_WAIT_MS,
    cooldownMs = DEFAULT_UNREADABLE_COOLDOWN_MS,
    onUnresolved,
    now = () => Date.now(),
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    maxPending = 1000,
} = {}) {
    const pending = new Map()
    const recentlyAsked = new BoundedCache({ maxEntries: 5000, ttlMs: cooldownMs, now })
    const keyOf = (accountId, messageId) => `${accountId}:${messageId}`

    return {
        track(accountId, messageId, chatJid) {
            if (typeof messageId !== 'string' || !messageId || !chatJid) return false
            const key = keyOf(accountId, messageId)
            if (pending.has(key) || pending.size >= maxPending) return false
            const startedAt = now()
            const timer = setTimer(() => {
                pending.delete(key)
                const chatKey = `${accountId}:${chatJid}`
                const inCooldown = recentlyAsked.has(chatKey)
                if (!inCooldown) recentlyAsked.set(chatKey, true)
                onUnresolved?.({ accountId, messageId, chatJid, waitedMs: now() - startedAt, inCooldown })
            }, waitMs)
            timer?.unref?.()
            pending.set(key, { timer, startedAt })
            return true
        },
        resolve(accountId, messageId) {
            const key = keyOf(accountId, messageId)
            const entry = pending.get(key)
            if (!entry) return false
            clearTimer(entry.timer)
            pending.delete(key)
            return true
        },
        /** Milisegundos que llevaba esperando ese mensaje, o null si no se esperaba. */
        waitingFor(accountId, messageId) {
            const entry = pending.get(keyOf(accountId, messageId))
            return entry ? now() - entry.startedAt : null
        },
        get pendingCount() {
            return pending.size
        },
    }
}

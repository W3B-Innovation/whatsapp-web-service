// Qué mensajes que entrega Baileys se procesan.
//
// Baileys marca 'notify' lo que llega en vivo y 'append' dos cosas: lo que WhatsApp
// guardó mientras el socket estaba desconectado (reconexión, reinicio de pm2,
// despliegue) y los mensajes que manda el propio socket. Antes solo se procesaba
// 'notify', así que lo que el cliente escribía durante una reconexión se perdía y
// nadie le contestaba.
//
// De 'append' se toman solo los mensajes del cliente (no los nuestros) y solo los
// recientes: contestar algo de hace horas confunde más de lo que ayuda.

/** Antigüedad máxima por defecto de un mensaje recibido durante la desconexión (minutos). */
export const DEFAULT_OFFLINE_MAX_AGE_MIN = 30

/**
 * Antigüedad máxima en segundos. Se ajusta con OFFLINE_MESSAGE_MAX_AGE_MIN;
 * un valor inválido usa el de por defecto.
 */
export function offlineMaxAgeSeconds(env = process.env) {
    const configured = Number.parseInt(env?.OFFLINE_MESSAGE_MAX_AGE_MIN, 10)
    const minutes = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_OFFLINE_MAX_AGE_MIN
    return minutes * 60
}

/** El timestamp de Baileys puede venir como número o como Long de protobuf. */
export function timestampSeconds(value) {
    if (value === null || value === undefined) return 0
    if (typeof value === 'object') {
        if (typeof value.toNumber === 'function') return value.toNumber()
        if (typeof value.low === 'number') return value.low
        return 0
    }
    const n = Number(value)
    return Number.isFinite(n) ? n : 0
}

/**
 * Decide qué hacer con un mensaje de un evento messages.upsert:
 *   'live'      llegó en vivo
 *   'offline'   llegó guardado tras una desconexión y es reciente
 *   'too_old'   llegó guardado tras una desconexión, pero es más viejo que el límite
 *   null        no es un mensaje del cliente que haya que procesar
 */
export function classifyUpsert(type, msg, { nowSec, maxAgeSec }) {
    if (type === 'notify') return 'live'
    if (type !== 'append') return null
    // Lo que manda el propio socket también llega como 'append': no es del cliente
    if (!msg?.key || msg.key.fromMe) return null
    const sentAt = timestampSeconds(msg.messageTimestamp)
    if (!sentAt) return null
    return nowSec - sentAt <= maxAgeSec ? 'offline' : 'too_old'
}

/** Un mensaje que mandó este mismo socket (llega como 'append' con fromMe). */
export function isOwnSentMessage(type, msg) {
    return type === 'append' && Boolean(msg?.key?.fromMe && msg.key.id && msg.message)
}

/** Chats que nunca van al bot ni al CRM como mensaje de cliente. */
export function isIgnoredChat(jid) {
    if (typeof jid !== 'string' || !jid) return true
    return jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')
}

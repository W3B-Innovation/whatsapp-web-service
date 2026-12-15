// Agrupado de mensajes seguidos de un mismo cliente antes de mandarlos al webhook.
//
// La gente escribe en ráfagas ("quiero una tlayuda" … "y una horchata" … "y un café")
// con 5 a 10 segundos entre mensajes. Si se mandan por separado, el bot contesta tres
// veces y cada respuesta ignora lo que dijo en los otros. Se espera a que deje de
// escribir: cada mensaje nuevo reinicia la espera.

/** Espera por defecto entre mensajes de texto (ms). */
export const DEFAULT_GROUP_MS = 8000
/** Con un pin de ubicación se manda casi de inmediato: ya dijo lo que necesitaba. */
export const LOCATION_GROUP_MS = 500
const MIN_GROUP_MS = 1000
const MAX_GROUP_MS = 30000

/**
 * Cuánto esperar antes de mandar lo agrupado. Se puede ajustar con la variable
 * de entorno MESSAGE_GROUP_MS (entre 1 y 30 segundos); un valor inválido usa el de siempre.
 */
export function groupingDelayMs({ hasLocation = false, env = process.env } = {}) {
    if (hasLocation) return LOCATION_GROUP_MS
    const configured = Number.parseInt(env?.MESSAGE_GROUP_MS, 10)
    if (Number.isFinite(configured) && configured >= MIN_GROUP_MS && configured <= MAX_GROUP_MS) return configured
    return DEFAULT_GROUP_MS
}

/**
 * Llave del agrupado: cuenta + número. Si un mismo cliente le escribe a dos
 * cuentas (un restaurante y HeyChef) al mismo tiempo, sus mensajes no se mezclan.
 */
export function bufferKey(accountId, number) {
    return `${accountId}:${number}`
}

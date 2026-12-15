// Qué hacer cuando se cierra la conexión con WhatsApp.
//
// Antes, cualquier código fuera de una lista corta (por ejemplo, un error de red sin
// código cuando el servidor se queda sin internet, o un 500) dejaba la sesión
// desconectada hasta que alguien la volviera a vincular, y mientras tanto ningún
// cliente recibía respuesta. Ahora todo cierre que no sea definitivo se reintenta
// con esperas crecientes, hasta 5 minutos entre intentos.

/** Esperas entre reintentos de una sesión ya vinculada; la última se repite. */
export const RECONNECT_BACKOFF_MS = [3000, 5000, 10000, 30000, 60000, 120000, 300000]

/** Cierres sin vuelta atrás: se borran las credenciales y hay que vincular de nuevo. */
const WIPE_CODES = new Set([
    401, // loggedOut: desvincularon el dispositivo desde el teléfono
    411, // multideviceMismatch
    405, // WhatsApp rechazó la conexión
])

/** Cierres que requieren a una persona; reintentar solo empeora las cosas. */
const MANUAL_CODES = new Set([
    440, // connectionReplaced: otra instancia abrió la misma sesión; reconectar las pone a pelear
    403, // forbidden: el número está bloqueado
])

/** Cierres de red conocidos; son los únicos que se reintentan si aún no se vincula. */
const NETWORK_CODES = new Set([408, 428, 503])

export function backoffDelayMs(failures) {
    const i = Math.min(Math.max(0, failures | 0), RECONNECT_BACKOFF_MS.length - 1)
    return RECONNECT_BACKOFF_MS[i]
}

/**
 * Plan ante un cierre:
 *   { action: 'reconnect', delayMs }  volver a conectar tras la espera
 *   { action: 'wipe' }                borrar credenciales y esperar a que se vincule de nuevo
 *   { action: 'manual' }              dejar desconectada
 * failures: reintentos seguidos sin llegar a conectar. linked: la sesión ya tenía un número vinculado.
 */
export function reconnectPlan(statusCode, { failures = 0, linked = true } = {}) {
    // 515 es el flujo normal justo después de escanear el QR: WhatsApp pide reiniciar
    if (statusCode === 515) return { action: 'reconnect', delayMs: 0 }
    if (WIPE_CODES.has(statusCode)) return { action: 'wipe' }
    if (MANUAL_CODES.has(statusCode)) return { action: 'manual' }

    if (!linked) {
        // Esperando QR o código: se mantiene el ritmo fijo de siempre para que el QR se renueve rápido
        if (!NETWORK_CODES.has(statusCode)) return { action: 'manual' }
        return { action: 'reconnect', delayMs: statusCode === 503 ? 5000 : 3000 }
    }

    return { action: 'reconnect', delayMs: backoffDelayMs(failures) }
}

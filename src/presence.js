// Gestión del indicador de presencia ("escribiendo…" / "grabando audio…" / "pausado")
// para los chats atendidos por bots o agentes de IA.
//
// En WhatsApp, el estado `composing` caduca solo tras ~20–25 s. Mientras el agente IA
// siga pensando, refrescamos la presencia cada `refreshIntervalMs` hasta `maxDurationMs`
// para que no desaparezca en respuestas lentas, pero con tope automático para que nunca
// quede atascado si el backend falla antes de enviar `paused` o la respuesta final.

export const ALLOWED_PRESENCE_STATES = new Set(['composing', 'recording', 'paused'])

export function normalizePresenceState(state) {
    if (state === undefined || state === null || state === '') return 'composing'
    const normalized = String(state).trim().toLowerCase()
    if (!ALLOWED_PRESENCE_STATES.has(normalized)) {
        const err = new Error(`Estado de presencia inválido: "${state}". Usa: composing, recording o paused.`)
        err.code = 'INVALID_PRESENCE_STATE'
        err.statusCode = 400
        throw err
    }
    return normalized
}

export function createPresenceManager({
    refreshIntervalMs = 15000,
    maxDurationMs = 45000,
    sendUpdate,
    subscribe = async () => {},
    onError = () => {},
    now = () => Date.now(),
} = {}) {
    if (typeof sendUpdate !== 'function') {
        throw new Error('createPresenceManager requiere sendUpdate(accountId, jid, state)')
    }

    const activeTimers = new Map() // `${accountId}::${jid}` -> { timer, accountId, jid }

    function keyFor(accountId, jid) {
        return `${accountId}::${jid}`
    }

    function clear(accountId, jid) {
        const key = keyFor(accountId, jid)
        const entry = activeTimers.get(key)
        if (entry) {
            clearInterval(entry.timer)
            activeTimers.delete(key)
        }
    }

    function clearAccount(accountId) {
        for (const [key, entry] of activeTimers.entries()) {
            if (entry.accountId === accountId) {
                clearInterval(entry.timer)
                activeTimers.delete(key)
            }
        }
    }

    async function set(accountId, jid, rawState = 'composing') {
        const state = normalizePresenceState(rawState)
        clear(accountId, jid)

        if (state === 'paused') {
            await sendUpdate(accountId, jid, 'paused')
            return state
        }

        // Suscribirse primero ayuda a que WhatsApp entregue la presencia de forma confiable
        // sin impedir el envío si la suscripción falla.
        try {
            await subscribe(accountId, jid)
        } catch (err) {
            onError(accountId, jid, 'subscribe', err)
        }

        await sendUpdate(accountId, jid, state)

        if (refreshIntervalMs > 0 && maxDurationMs > 0) {
            const startedAt = now()
            const key = keyFor(accountId, jid)
            const timer = setInterval(async () => {
                if (!activeTimers.has(key)) return
                if (now() - startedAt >= maxDurationMs) {
                    clear(accountId, jid)
                    try {
                        await sendUpdate(accountId, jid, 'paused')
                    } catch (err) {
                        onError(accountId, jid, 'paused', err)
                    }
                    return
                }
                try {
                    await sendUpdate(accountId, jid, state)
                } catch (err) {
                    onError(accountId, jid, state, err)
                    clear(accountId, jid)
                }
            }, refreshIntervalMs)
            timer.unref?.()
            activeTimers.set(key, { timer, accountId, jid })
        }

        return state
    }

    return {
        set,
        clear,
        clearAccount,
        get activeCount() {
            return activeTimers.size
        },
    }
}

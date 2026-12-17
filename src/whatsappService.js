import { makeWASocket, useMultiFileAuthState, downloadMediaMessage, fetchLatestWaWebVersion, isPnUser, Browsers, proto } from '@whiskeysockets/baileys'
import pino from 'pino'
import fs from 'fs'
import fetch from 'node-fetch'
import { webhookHeaders, webhookTarget, redactUrl } from './webhookAuth.js'
import { groupingDelayMs, bufferKey, createMessageDeduper, DEFAULT_DEDUP_TTL_MS } from './messageGrouping.js'
import { authFolderFor } from './accountId.js'
import { safeFetch, openMediaSource } from './urlGuard.js'
import { deliverWithRetry } from './webhookDelivery.js'
import { BoundedCache } from './boundedCache.js'
import { createSerializedWriter } from './atomicFile.js'
import { classifyUpsert, isOwnSentMessage, isIgnoredChat, offlineMaxAgeSeconds } from './inboundPolicy.js'
import { createUnreadableTracker, isUnreadableStub, unreadableConfig } from './unreadableMessages.js'
import { reconnectPlan, backoffDelayMs } from './reconnectPolicy.js'
import { createSentMessageStore } from './sentMessages.js'
import { createPresenceManager } from './presence.js'


export const sessions = {}
const instanceId = Math.random().toString(36).substring(7)
const sessionSuffix = Date.now().toString().slice(-4)
const SESSIONS_FILE = './sessions.json'
console.log(`[System] Instancia: ${instanceId} | Sufijo: ${sessionSuffix}`)

// Cargar sesiones persistentes (solo metadata como companyId)
function loadPersistentSessions() {
    try {
        if (fs.existsSync(SESSIONS_FILE)) {
            const data = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'))
            for (const id in data) {
                if (!sessions[id]) {
                    sessions[id] = {
                        sock: null,
                        connectionStatus: 'disconnected',
                        lastQr: null,
                        contactNamesByJid: {},
                        contactLids: {},
                        origin: null,
                        webhookUrl: null,
                        activeGroupId: null,
                        activeGroupName: null,
                        ...data[id]
                    }
                } else {
                    Object.assign(sessions[id], data[id])
                }
            }
            console.log(`[System] ${Object.keys(data).length} sesiones cargadas desde disco.`)
        }
    } catch (e) {
        console.error('[System] Error cargando sesiones persistentes:', e.message)
    }
}

function sessionsMetadata() {
    const metadata = {}
    for (const id in sessions) {
        metadata[id] = {
            companyId: sessions[id].companyId,
            number: sessions[id].number,
            origin: sessions[id].origin,
            webhookUrl: sessions[id].webhookUrl,
            activeGroupId: sessions[id].activeGroupId,
            activeGroupName: sessions[id].activeGroupName
        }
    }
    return JSON.stringify(metadata, null, 2)
}

// Escritura atómica (temporal + renombrar) y nunca dos a la vez: ver atomicFile.js
const saveSessionsFile = createSerializedWriter(SESSIONS_FILE, sessionsMetadata, {
    onError: (err) => console.error('[System] Error guardando sesiones persistentes:', err?.message || err)
})

function savePersistentSessions() {
    saveSessionsFile()
}

loadPersistentSessions()

const globalStats = {
    messagesReceived: 0,
    messagesSent: 0,
    webhookSuccess: 0,
    webhookErrors: 0,
    startTime: Date.now()
}

/**
 * Determina a qué webhook enviar la información basado en el origen de la sesión
 */
function getWebhookUrl(accountId) {
    const session = sessions[accountId];
    // 1. Si la sesión tiene un webhookUrl explícito configurado dinámicamente, usarlo prioritariamente
    if (session?.webhookUrl) {
        return session.webhookUrl;
    }

    const origin = session?.origin || '';

    // 2. Enrutamiento por marca configurada (Pide facil)
    if (origin.includes('pidefacil') || origin.includes('pide facil') || origin.includes('pide-facil') || origin.includes(process.env.PIDEFACIL_ORIGIN || 'pidefacil')) {
        if (process.env.PIDEFACIL_WEBHOOK_URL) return process.env.PIDEFACIL_WEBHOOK_URL;
    }

    // 3. Detectar OmniRest por origen, variables o si el accountId es un UUID (fallback)
    const isUuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(accountId);
    if (
        origin.includes('automata.bitend.ai') ||
        origin.includes('carlee-noncultivable-alta.ngrok-free.dev') ||
        origin.includes('localhost:4200') ||
        origin.includes('localhost:8080') ||
        origin.includes('omnirest') ||
        isUuid
    ) {
        return process.env.OMNIREST_WEBHOOK_URL;
    }

    // 4. Smart W3b Innovation
    if (origin.includes('smart.w3binnovation.com') || origin.includes('w3binnovation.com')) {
        return process.env.SMART_W3B_WEBHOOK_URL || 'https://smart.w3binnovation.com/api/whatsapp/web-sync/webhook';
    }

    // 1. Prioridad: Subdominio específico de Códigos
    if (origin.includes('codigos.soyandrade.com')) {
        return process.env.CODIGOS_WEBHOOK_URL || 'https://codigos.soyandrade.com/api/whatsapp/web-sync/webhook';
    }

    // 2. Dominio principal de Soy Andrade
    if (origin.includes('soyandrade.com') || accountId.startsWith('SOYANDRADE_')) {
        return process.env.SOYANDRADE_WEBHOOK_URL || 'https://soyandrade.com/api/whatsapp/web-sync/webhook';
    }

    // 3. CRM por defecto (Bitend)
    return process.env.CRM_WEBHOOK_URL || 'https://crm.bitend.ai/api/whatsapp/web-sync/webhook';
}

// Contadores por empresa (companyId -> counters)
const companyStats = {}

// Buffer global para agrupar mensajes de clientes antes de enviarlos a n8n
const messageBuffer = {}

// Mensajes que llegaron mientras el socket estaba desconectado: se procesan si no son más viejos que esto
const OFFLINE_MAX_AGE_SEC = offlineMaxAgeSeconds()

// Paquetes del historial que sí se procesan: traen la relación LID ↔ número y los nombres, no chats viejos
const HISTORY_DATA_TYPES = new Set([
    proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
    proto.HistorySync.HistorySyncType.PUSH_NAME,
    proto.HistorySync.HistorySyncType.NON_BLOCKING_DATA
])

// Evita procesar dos veces un mismo mensaje si Baileys vuelve a entregar su id.
// Cubre al menos la ventana de mensajes recibidos durante la desconexión.
const incomingMessageDeduper = createMessageDeduper({ ttlMs: Math.max(DEFAULT_DEDUP_TTL_MS, OFFLINE_MAX_AGE_SEC * 1000) })

// Copia de lo que mandamos, para reenviarlo si el cliente no lo pudo leer (ver sentMessages.js)
const sentMessages = createSentMessageStore()

// Control de indicador "escribiendo…" (refresca mientras la IA piensa y se apaga solo)
const presenceManager = createPresenceManager({
    subscribe: async (accountId, jid) => {
        const s = sessions[accountId]
        if (s?.sock && s.connectionStatus === 'open') {
            await s.sock.presenceSubscribe(jid)
        }
    },
    sendUpdate: async (accountId, jid, state) => {
        const s = sessions[accountId]
        if (!s?.sock || s.connectionStatus !== 'open') {
            throw new Error(`WhatsApp no está conectado para la cuenta ${accountId}`)
        }
        await s.sock.sendPresenceUpdate(state, jid)
    },
    onError: (accountId, jid, op, err) => {
        console.warn(`[${accountId}] Presencia (${op}) falló para ${jid}: ${err?.message || err}`)
    }
})

// Mensajes que llegaron sin contenido y esperan a que WhatsApp los reenvíe (ver unreadableMessages.js)
const UNREADABLE = unreadableConfig()
const unreadableTracker = createUnreadableTracker({
    waitMs: UNREADABLE.waitMs,
    onUnresolved: (info) => {
        onUnreadableUnresolved(info).catch(err => console.error(`[${info.accountId}] Error atendiendo mensaje sin contenido:`, err?.message || err))
    }
})

/**
 * La sesión contesta con el bot (restaurante, HeyChef, n8n) y no con un CRM que atiende una persona.
 */
function isBotSession(accountId, webhookUrl = getWebhookUrl(accountId)) {
    const session = sessions[accountId]
    const isCrmWebhook = typeof webhookUrl === 'string' && webhookUrl.includes('/api/whatsapp/web-sync/')
    return !isCrmWebhook && (
        (Boolean(session?.webhookUrl) && !session.webhookUrl.includes('/api/whatsapp/web-sync/')) ||
        webhookUrl === process.env.OMNIREST_WEBHOOK_URL ||
        (Boolean(process.env.PIDEFACIL_WEBHOOK_URL) && webhookUrl === process.env.PIDEFACIL_WEBHOOK_URL)
    )
}

/** Un mensaje del cliente llegó sin contenido: se registra y se espera a que WhatsApp lo reenvíe. */
function trackUnreadableMessage(accountId, msg) {
    const { remoteJid, fromMe, participant, id } = msg.key || {}
    if (fromMe || participant || isIgnoredChat(remoteJid)) return
    if (!unreadableTracker.track(accountId, id, remoteJid)) return
    const motivo = msg.messageStubParameters?.[0] || 'sin detalle'
    console.warn(`[${accountId}] ⚠️ El mensaje ${id} de ${remoteJid} llegó sin contenido (${motivo}). Esperando a que WhatsApp lo reenvíe...`)
}

/** Se acabó la espera y el contenido nunca llegó: se le pide al cliente que lo repita. */
async function onUnreadableUnresolved({ accountId, messageId, chatJid, waitedMs, inCooldown }) {
    console.error(`[${accountId}] ❌ El mensaje ${messageId} de ${chatJid} no llegó con contenido tras ${Math.round(waitedMs / 1000)} s. Suele pasar cuando el teléfono vinculado está apagado o sin internet.`)
    if (!UNREADABLE.enabled || !isBotSession(accountId)) return
    if (inCooldown) {
        console.log(`[${accountId}] A ${chatJid} ya se le pidió que repitiera hace poco; no se le vuelve a pedir.`)
        return
    }
    const session = sessions[accountId]
    if (!session?.sock || session.connectionStatus !== 'open') {
        console.warn(`[${accountId}] No se le pudo pedir a ${chatJid} que repita su mensaje: la sesión no está conectada.`)
        return
    }
    await sendMessage(accountId, chatJid, UNREADABLE.text)
    console.log(`[${accountId}] ↩️ Se le pidió a ${chatJid} que vuelva a enviar su mensaje.`)
}

/**
 * Desenvuelve envoltorios de Baileys (mensajes temporales, viewOnce, deviceSent, etc.)
 * para leer siempre el contenido real (texto, ubicación, imagen...).
 */
function unwrapMessageContent(message) {
    let current = message
    for (let i = 0; i < 6 && current && typeof current === 'object'; i++) {
        if (current.ephemeralMessage?.message) {
            current = current.ephemeralMessage.message
        } else if (current.viewOnceMessage?.message) {
            current = current.viewOnceMessage.message
        } else if (current.viewOnceMessageV2?.message) {
            current = current.viewOnceMessageV2.message
        } else if (current.viewOnceMessageV2Extension?.message) {
            current = current.viewOnceMessageV2Extension.message
        } else if (current.documentWithCaptionMessage?.message) {
            current = current.documentWithCaptionMessage.message
        } else if (current.editedMessage?.message) {
            current = current.editedMessage.message
        } else if (current.deviceSentMessage?.message) {
            current = current.deviceSentMessage.message
        } else {
            break
        }
    }
    return current || {}
}

/**
 * Función centralizada para enviar mensajes al CRM
 */
async function sendToWebhook(accountId, msg, isHistory = false) {
    const session = sessions[accountId]
    if (!session || !session.sock) return

    const content = unwrapMessageContent(msg.message)
    const ignoredTypes = ['protocolMessage', 'senderKeyDistributionMessage', 'senderKeyReportMessage', 'messageContextInfo']
    const contentKeys = Object.keys(content).filter(k => !ignoredTypes.includes(k))
    const messageType = contentKeys[0] || Object.keys(content)[0] || 'unknown'

    // Ignorar solo si NO hay contenido real (puros mensajes de sistema/protocolo)
    if (contentKeys.length === 0 || msg.messageStubType) {
        console.log(`[${accountId}] 🚫 Ignorando mensaje de sistema/protocolo (${messageType || msg.messageStubType})`)
        return
    }

    // Descartar entregas repetidas del mismo mensaje en los últimos minutos (p. ej. tras reconexión o resync)
    // Se revisa ya con contenido real para no bloquear el reintento tras un stub de descifrado fallido.
    const messageId = msg.key?.id
    if (!isHistory && incomingMessageDeduper.isDuplicate(accountId, messageId)) {
        console.log(`[${accountId}] ♻️ Ignorando mensaje duplicado (${messageId})`)
        return
    }

    const { remoteJid, fromMe, participant } = msg.key
    const rawNum = remoteJid.split('@')[0].split(':')[0]

    // 1. RESOLVER JID Y LID (Baileys v7)
    let targetJid = remoteJid
    let originalLid = null
    const isLidIdentity = remoteJid.includes('@lid')

    if (isLidIdentity) {
        originalLid = rawNum
        let mapped = session.contactLids[originalLid]

        // v7: Intentar resolución nativa si no hay mapeo en caché
        if (!mapped && session.sock?.signalRepository?.lidMapping) {
            try {
                const res = await session.sock.signalRepository.lidMapping.getPNForLID(remoteJid)
                if (res) {
                    mapped = res.split('@')[0]
                    session.contactLids[originalLid] = mapped
                    console.log(`[${accountId}] 🔗 LID Traducido (sendToWebhook): ${originalLid} -> ${mapped}`)
                }
            } catch (e) {
                console.warn(`[${accountId}] Error resolviendo LID en webhook:`, e.message)
            }
        }

        // v7: el mensaje mismo puede traer su número en remoteJidAlt
        const altPn = msg.key?.remoteJidAlt
        if (!mapped && typeof altPn === 'string' && altPn.endsWith('@s.whatsapp.net')) {
            mapped = altPn.split('@')[0].split(':')[0]
            session.contactLids[originalLid] = mapped
        }

        if (mapped) {
            targetJid = `${mapped}@s.whatsapp.net`
        }
    }

    // 2. FILTRAR GRUPOS, BROADCASTS Y CANALES
    if (isIgnoredChat(remoteJid) || participant) {
        return
    }

    const myJid = session.sock.user?.id?.split(':')[0] + '@s.whatsapp.net'
    const isSelfChat = remoteJid === myJid
    const finalCleanNumber = targetJid.split('@')[0].split(':')[0]
    // El LID de la misma persona, si se conoce: el bot lo usa para saber que es ella aunque
    // a veces llegue por su LID y a veces por su número (p. ej. para no mandarle un recordatorio
    // justo después de que escribió).
    const altJid = typeof msg.key?.remoteJidAlt === 'string' ? msg.key.remoteJidAlt : ''
    const lidConocido = originalLid || (altJid.endsWith('@lid') ? altJid.split('@')[0].split(':')[0] : null)
    const whatsappLid = lidConocido && lidConocido !== finalCleanNumber ? lidConocido : null

    if (isSelfChat && fromMe) return

    // 3. MEDIA Y TEXTO
    const hasMedia = ['imageMessage', 'videoMessage', 'stickerMessage', 'audioMessage', 'documentMessage'].includes(messageType)

    let mediaBase64 = null
    let mimetype = null
    let fileName = null

    if (hasMedia) {
        try {
            const buffer = await downloadMediaMessage(msg, 'buffer', {}, {
                logger: pino({ level: 'silent' }),
                reuploadRequest: session.sock.updateMediaMessage
            })
            mediaBase64 = buffer.toString('base64')
            mimetype = content[messageType]?.mimetype || null
            fileName = content[messageType]?.fileName || null
        } catch (err) {
            console.error(`[${accountId}] Error descargando media:`, err.message)
        }
    }

    const locMsg = content?.locationMessage || content?.liveLocationMessage || null
    const rawLat = locMsg?.degreesLatitude
    const rawLng = locMsg?.degreesLongitude
    const latitude = rawLat !== undefined && rawLat !== null && Number.isFinite(Number(rawLat)) ? Number(rawLat) : null
    const longitude = rawLng !== undefined && rawLng !== null && Number.isFinite(Number(rawLng)) ? Number(rawLng) : null

    if (latitude !== null && longitude !== null) {
        console.log(`[${accountId}] 📍 Ubicación nativa recibida de ${finalCleanNumber}: ${latitude}, ${longitude} (tipo=${messageType})`)
    } else if (!content?.conversation && !content?.extendedTextMessage?.text && !content?.imageMessage?.caption && !content?.videoMessage?.caption) {
        console.log(`[${accountId}] ℹ️ Mensaje sin texto/ubicación (tipo=${messageType}, keys=${Object.keys(msg.message || {}).join(',')})`)
    }

    const text = content?.conversation ||
        content?.extendedTextMessage?.text ||
        content?.imageMessage?.caption ||
        content?.videoMessage?.caption ||
        (latitude !== null && longitude !== null
            ? `https://maps.google.com/?q=${latitude},${longitude}`
            : "")

    if (text || msg.message) {
        // Incrementar contadores
        if (fromMe) globalStats.messagesSent++
        else globalStats.messagesReceived++

        const cId = session.companyId
        if (cId) {
            if (!companyStats[cId]) companyStats[cId] = { messagesReceived: 0, messagesSent: 0, webhookSuccess: 0, webhookErrors: 0 }
            if (fromMe) companyStats[cId].messagesSent++
            else companyStats[cId].messagesReceived++
        }

        const webhookUrl = getWebhookUrl(accountId)

        try {
            if (isHistory) {
                console.log(`[${accountId}] 🕒 Enviando HISTORIAL al CRM: ${finalCleanNumber} (${text.substring(0, 20)}...)`)
            }

            if (isBotSession(accountId, webhookUrl)) {
                if (fromMe) {
                    console.log(`[${accountId}] 🚫 Ignorando mensaje saliente para webhook de restaurante/n8n (fromMe es true)`)
                    return
                }

                const resolvedPushName = (() => {
                    const map = session.contactNamesByJid || {}
                    const cachedName = map[remoteJid] || map[`${finalCleanNumber}@s.whatsapp.net`]
                    if (!fromMe) {
                        const inboundName = msg.pushName && String(msg.pushName).trim()
                        if (inboundName) {
                            map[remoteJid] = inboundName
                            map[`${finalCleanNumber}@s.whatsapp.net`] = inboundName
                            return inboundName
                        }
                    }
                    return cachedName || null
                })()

                // Inicializar buffer para la cuenta + número si no existe
                const groupKey = bufferKey(accountId, finalCleanNumber)
                if (!messageBuffer[groupKey]) {
                    messageBuffer[groupKey] = {
                        messages: [],
                        timeout: null,
                        accountId: accountId,
                        companyId: session.companyId || null,
                        profileName: resolvedPushName,
                        latitude: null,
                        longitude: null
                    };
                }

                // Actualizar nombre de perfil si llega uno nuevo
                if (resolvedPushName) {
                    messageBuffer[groupKey].profileName = resolvedPushName;
                }
                if (whatsappLid) {
                    messageBuffer[groupKey].whatsappLid = whatsappLid;
                }

                // Guardar coordenadas si llegó un pin de ubicación nativo
                if (latitude !== null && longitude !== null) {
                    messageBuffer[groupKey].latitude = latitude;
                    messageBuffer[groupKey].longitude = longitude;
                }

                // Guardar texto si no está vacío
                if (text && text.trim()) {
                    messageBuffer[groupKey].messages.push(text.trim());
                }

                // Cancelar temporizador previo
                if (messageBuffer[groupKey].timeout) {
                    clearTimeout(messageBuffer[groupKey].timeout);
                }

                // Programar temporizador: casi inmediato con ubicación nativa; con texto, espera a que deje de escribir
                const delayMs = groupingDelayMs({ hasLocation: latitude !== null && longitude !== null });
                messageBuffer[groupKey].timeout = setTimeout(async () => {
                    // Extraer datos y limpiar el buffer para esta cuenta + número
                    const bufferData = messageBuffer[groupKey];
                    delete messageBuffer[groupKey];

                    const hasCoords = bufferData && bufferData.latitude !== null && bufferData.longitude !== null;
                    if (!bufferData || (bufferData.messages.length === 0 && !hasCoords)) return;

                    const concatenatedMessage = bufferData.messages.join('\n');

                    try {
                        console.log(`[${bufferData.accountId}] 🚀 Enviando ${bufferData.messages.length} mensajes agrupados de ${finalCleanNumber} a n8n`);
                        const payload = {
                            "whatsapp_number": finalCleanNumber,
                            "message": concatenatedMessage,
                            "branch_id": bufferData.companyId || bufferData.accountId,
                            "profileName": bufferData.profileName
                        };
                        if (hasCoords) {
                            payload.latitude = bufferData.latitude;
                            payload.longitude = bufferData.longitude;
                        }
                        if (bufferData.whatsappLid) {
                            payload.whatsapp_lid = bufferData.whatsappLid;
                        }
                        // Con reintentos si el backend no lo recibió (p. ej. mientras reinicia)
                        const result = await deliverWithRetry(webhookTarget(webhookUrl), {
                            body: JSON.stringify(payload),
                            headers: webhookHeaders(webhookUrl),
                            onRetry: ({ attempt, status, error, waitMs }) => console.warn(
                                `[${bufferData.accountId}] ↻ Webhook agrupado de ${finalCleanNumber} sin entregar (intento ${attempt}: ${error ? error.code || error.message : 'HTTP ' + status}); reintento en ${waitMs / 1000} s`)
                        });

                        const cId = bufferData.companyId;
                        if (!result.ok) {
                            globalStats.webhookErrors++;
                            if (cId && companyStats[cId]) companyStats[cId].webhookErrors++;
                            const motivo = result.error
                                ? (result.error.name === 'AbortError' ? 'tiempo agotado' : result.error.code || result.error.message)
                                : `HTTP ${result.status}: ${String(result.body || '').slice(0, 300)}`;
                            // Queda en el log para poder recuperarlo: el cliente no recibió respuesta
                            console.error(`[${bufferData.accountId}] ❌ MENSAJE NO ENTREGADO al bot tras ${result.attempts} intento(s) (${motivo}). Cliente ${finalCleanNumber}: ${concatenatedMessage.slice(0, 200)}`);
                        } else {
                            globalStats.webhookSuccess++;
                            if (cId && companyStats[cId]) companyStats[cId].webhookSuccess++;
                            const extra = result.attempts > 1 ? ` (intento ${result.attempts})` : '';
                            console.log(`[${bufferData.accountId}] ✅ Mensajes agrupados enviados a n8n para ${finalCleanNumber}${extra}`);
                        }
                    } catch (err) {
                        globalStats.webhookErrors++;
                        console.error(`[${bufferData.accountId}] Error al enviar webhook n8n para ${finalCleanNumber}:`, err.message);
                    }
                }, delayMs);

                return;
            }

            // La foto solo la usa el CRM. Antes se pedía para todos los mensajes, también los del bot,
            // y si WhatsApp no respondía la consulta, el mensaje del cliente esperaba 60 s antes de llegar al bot.
            let profilePicUrl = null
            try {
                profilePicUrl = await getProfilePic(accountId, remoteJid)
            } catch (e) {
                console.warn(`[${accountId}] Error obteniendo foto de perfil para ${remoteJid}:`, e.message)
            }

            const response = await fetch(webhookTarget(webhookUrl), {
                method: 'POST',
                headers: webhookHeaders(webhookUrl),
                body: JSON.stringify({
                    accountId,
                    companyId: session.companyId || null,
                    fromMe,
                    remoteJid,
                    cleanNumber: finalCleanNumber,
                    profilePicUrl,
                    text,
                    isHistory,
                    origin: session.origin,
                    timestamp: msg.messageTimestamp,
                    pushName: (() => {
                        const map = session.contactNamesByJid || {}
                        const cachedName = map[remoteJid] || map[`${finalCleanNumber}@s.whatsapp.net`]

                        // Si el mensaje es entrante, capturar el pushName del remitente
                        if (!fromMe) {
                            const inboundName = msg.pushName && String(msg.pushName).trim()
                            if (inboundName) {
                                map[remoteJid] = inboundName
                                map[`${finalCleanNumber}@s.whatsapp.net`] = inboundName
                                return inboundName
                            }
                        }

                        // Si el mensaje es saliente o no tiene pushName entrante, usar el caché (que debería tener el nombre del contacto)
                        // NUNCA devolver el pushName del mensaje si fromMe es true, porque sería nuestro propio nombre.
                        return cachedName || null
                    })(),
                    messageId: msg.key.id,
                    media: hasMedia ? {
                        type: messageType,
                        mimetype,
                        fileName,
                        base64: mediaBase64
                    } : null
                })
            })

            if (!response.ok) {
                globalStats.webhookErrors++
                if (cId && companyStats[cId]) companyStats[cId].webhookErrors++
                const errorBody = await response.text().catch(() => 'No body');
                console.error(`[${accountId}] Error webhook (${response.status}): ${errorBody}`)
            } else {
                globalStats.webhookSuccess++
                if (cId && companyStats[cId]) companyStats[cId].webhookSuccess++
            }
        } catch (err) {
            globalStats.webhookErrors++
            console.error(`[${accountId}] Error de conexión webhook:`, err.message)
        }
    }
}

export function getGlobalStats(companyId = null) {
    if (companyId) {
        // Filtrar sesiones que pertenecen a esta empresa
        const companySessions = Object.values(sessions).filter(s => s.companyId === companyId)
        const cs = companyStats[companyId] || { messagesReceived: 0, messagesSent: 0, webhookSuccess: 0, webhookErrors: 0 }
        return {
            messagesReceived: cs.messagesReceived,
            messagesSent: cs.messagesSent,
            webhookSuccess: cs.webhookSuccess,
            webhookErrors: cs.webhookErrors,
            startTime: globalStats.startTime,
            activeSessions: companySessions.filter(s => s.connectionStatus === 'open').length,
            totalSessions: companySessions.length
        }
    }
    return {
        ...globalStats,
        activeSessions: Object.keys(sessions).filter(id => sessions[id].connectionStatus === 'open').length,
        totalSessions: Object.keys(sessions).length
    }
}
/**
    * Envía un webhook al CRM informando que se ha descubierto o actualizado el nombre de un contacto.
    */
async function notifyNameUpdate(accountId, phoneNumber, userName) {
    const webhookUrl = getWebhookUrl(accountId)
    try {
        // Evitar spam de actualizaciones si el nombre es redundante
        // (Opcional: podrías implementar un pequeño caché de 'nombres ya enviados' aquí)

        fetch(webhookTarget(webhookUrl), {
            method: 'POST',
            headers: webhookHeaders(webhookUrl),
            body: JSON.stringify({
                type: 'name_update',
                accountId,
                companyId: sessions[accountId]?.companyId || null,
                phoneNumber,
                userName,
                origin: sessions[accountId]?.origin || null,
                timestamp: Date.now()
            })
        }).catch(() => { }) // Silencioso
    } catch (e) { }
}
export async function connectToWhatsApp(accountId = 'default', companyId = null, browserName = 'Bitend AI CRM', origin = null, activeGroupId = null, activeGroupName = null, phoneNumber = null, webhookUrl = null) {
    let pairingCodeRequested = false
    // Antes de crear nada: el id se vuelve nombre de carpeta y no puede traer rutas
    authFolderFor(accountId)
    // Inicializar sesión si no existe
    if (!sessions[accountId]) {
        sessions[accountId] = {
            sock: null,
            connectionStatus: 'disconnected',
            lastQr: null,
            lastPairingCode: null,
            usePairingCode: !!phoneNumber,
            companyId: companyId,
            browserName: browserName, // Guardar preferencia de nombre
            contactNamesByJid: {}, // Caché: JID -> nombre del contacto
            contactLids: {},
            origin: origin,
            webhookUrl: webhookUrl,
            activeGroupId: activeGroupId,
            activeGroupName: activeGroupName
        }
    }

    // SIEMPRE actualizar companyId, browserName y origin si se proveen
    if (companyId) sessions[accountId].companyId = companyId
    if (browserName) sessions[accountId].browserName = browserName
    if (origin) sessions[accountId].origin = origin
    if (webhookUrl) sessions[accountId].webhookUrl = webhookUrl
    if (activeGroupId) sessions[accountId].activeGroupId = activeGroupId
    if (activeGroupName) sessions[accountId].activeGroupName = activeGroupName

    savePersistentSessions()

    if (!sessions[accountId].contactNamesByJid) sessions[accountId].contactNamesByJid = {}
    if (!sessions[accountId].contactLids) sessions[accountId].contactLids = {}

    // Bloquear si ya hay una conexión activa o en progreso (excepto si estamos reintentando/actualizando con número)
    const currentStatus = sessions[accountId].connectionStatus
    if (currentStatus === 'open' || currentStatus === 'connecting' || currentStatus === 'qr_ready' || currentStatus === 'pairing_code_ready') {
        console.log(`[${accountId}] Bloqueando o actualizando: ya hay una conexión en estado '${currentStatus}'.`)
        return
    }

    sessions[accountId].usePairingCode = !!phoneNumber
    sessions[accountId].connectionStatus = 'connecting'
    sessions[accountId].lastQr = null
    sessions[accountId].lastPairingCode = null
    console.log(`[${accountId}] [MANUAL] Iniciando conexión con nombre: ${sessions[accountId].browserName}...`)

    // Limpieza de carpetas corruptas (sin creds.json)
    const authFolder = authFolderFor(accountId)
    if (fs.existsSync(authFolder) && !fs.existsSync(`${authFolder}/creds.json`)) {
        console.log(`[${accountId}] Limpiando auth folder corrupto...`)
        try { fs.rmSync(authFolder, { recursive: true, force: true }) } catch (e) { }
    }

    // Si había una reconexión programada, esta conexión la reemplaza
    if (sessions[accountId].reconnectTimer) {
        clearTimeout(sessions[accountId].reconnectTimer)
        sessions[accountId].reconnectTimer = null
    }

    // Limpiar socket previo en memoria
    if (sessions[accountId].sock) {
        try {
            sessions[accountId].sock.ev.removeAllListeners()
            if (sessions[accountId].sock.ws) sessions[accountId].sock.ws.close()
        } catch (e) { }
        sessions[accountId].sock = null
    }

    const { state, saveCreds } = await useMultiFileAuthState(authFolder)
    // Ya tiene un número vinculado (no está esperando QR o código)
    sessions[accountId].linked = Boolean(state.creds?.me?.id)

    // Obtener la versión actual de WhatsApp Web
    const { version, isLatest } = await fetchLatestWaWebVersion()
    console.log(`[${accountId}] Versión WA: ${version.join('.')} (isLatest: ${isLatest})`)

    const sock = makeWASocket({
        version,
        auth: state,
        // Antes 'silent': los errores de descifrado y de conexión de Baileys no dejaban rastro
        logger: pino({ level: process.env.BAILEYS_LOG_LEVEL || 'warn' }),
        browser: (phoneNumber || sessions[accountId]?.usePairingCode) ? Browsers.macOS('Chrome') : [sessions[accountId].browserName, 'Chrome', '1.0.0'],
        connectTimeoutMs: 60000,
        syncFullHistory: false, // DESACTIVADO: No recuperar historial completo al conectar
        markOnlineOnConnect: false,
        linkPreviewImageThumbnailWidth: 192,
        // Del historial solo se procesan los paquetes chicos de datos: relación LID ↔ número y nombres.
        // Los mensajes viejos siguen sin procesarse ni mandarse al CRM (ver messaging-history.set).
        // Con todo apagado, Baileys perdía esa relación y lo advertía: causa errores de sesión, es
        // decir, mensajes que llegan sin contenido. Estos paquetes los manda el teléfono al vincular.
        shouldSyncHistoryMessage: ({ syncType }) => HISTORY_DATA_TYPES.has(syncType),
        // Contenido de un mensaje nuestro que el cliente pide de nuevo porque no lo pudo leer.
        // Antes devolvía '...' y eso le llegaba al cliente; sin copia, Baileys no reenvía nada.
        getMessage: async (key) => sentMessages.get(accountId, key?.id)
    })

    sessions[accountId].sock = sock
    if (!sessions[accountId].contactNamesByJid) sessions[accountId].contactNamesByJid = {}
    if (!sessions[accountId].contactLids) sessions[accountId].contactLids = {}
    sock.ev.on('creds.update', saveCreds)



    // Baileys v7.0.0+: Escuchar actualizaciones de mapeo LID <-> PN
    sock.ev.on('lid-mapping.update', (mappings) => {
        for (const { lid, pn } of mappings) {
            const rawLid = lid.split('@')[0]
            const rawPn = pn.split('@')[0]
            sessions[accountId].contactLids[rawLid] = rawPn
            console.log(`[${accountId}] 🔗 LID MAPPING (Protocol): ${rawLid} -> ${rawPn}`)
        }
    })

    // Poblar caché de nombres desde la agenda del dispositivo vinculado
    // Esto permite resolver el nombre del contacto en mensajes salientes
    function mergeContactNames(contactList) {
        if (!Array.isArray(contactList)) return
        const map = sessions[accountId].contactNamesByJid
        const mapLids = sessions[accountId].contactLids

        for (const c of contactList) {
            const jid = c.id || c.jid || ''
            const name = (c.name && String(c.name).trim()) || (c.notify && String(c.notify).trim()) || ''

            // No guardar nuestro propio nombre como nombre de contacto
            if (name && jid && jid !== sessions[accountId].sock?.user?.id?.split(':')[0] + '@s.whatsapp.net') {
                sessions[accountId].contactNamesByJid[jid] = name
                const rawNum = jid.split('@')[0].split(':')[0]
                if (rawNum && /^\d+$/.test(rawNum) && isPnUser(jid)) {
                    sessions[accountId].contactNamesByJid[`${rawNum}@s.whatsapp.net`] = name
                }
            }

            // Capturar mapeo LID -> Real Phone (Baileys v7 usa .phoneNumber o .lid)
            const lid = c.lid ? String(c.lid).split('@')[0] : (jid.includes('@lid') ? jid.split('@')[0] : null)
            const realPhone = c.phoneNumber ? String(c.phoneNumber).split(':')[0] : (!jid.includes('@lid') && isPnUser(jid) ? jid.split('@')[0].split(':')[0] : null)

            if (lid && realPhone && /^\d+$/.test(realPhone)) {
                sessions[accountId].contactLids[lid] = realPhone
                console.log(`[${accountId}] 🔗 LID MAPPING (Contact): ${lid} -> ${realPhone}`)
            }
        }
    }
    sock.ev.on('contacts.upsert', mergeContactNames)
    sock.ev.on('contacts.update', mergeContactNames)
    sock.ev.on('messaging-history.set', async ({ contacts, messages, chats, isLatest }) => {
        if (contacts && contacts.length > 0) {
            console.log(`[${accountId}] 📥 Sincronizando ${contacts.length} contactos desde historial... (isLatest: ${isLatest})`)
            mergeContactNames(contacts)
        }

        if (chats && chats.length > 0) {
            console.log(`[${accountId}] 📥 Sincronizando ${chats.length} chats desde historial...`)
            mergeContactNames(chats) // Los chats también tienen ID y Name
        }

        if (messages && messages.length > 0) {
            // DESACTIVADO: Ya no procesamos mensajes de historial para enviarlos al CRM
            // console.log(`[${accountId}] 📥 Procesando ${messages.length} mensajes desde historial...`)
            // await handleMessages(accountId, { messages, type: 'notify' }, true)
            // console.log(`[${accountId}] ✅ Historial procesado.`)
        }
    })

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update

        // Generar el código de emparejamiento si se requiere (Siguiendo la guía de Baileys)
        if (phoneNumber && !state.creds.me && !pairingCodeRequested && (connection === 'connecting' || qr)) {
            pairingCodeRequested = true
            console.log(`[${accountId}] Detectada fase de conexión/QR para código de emparejamiento. Esperando 3 segundos...`)
            setTimeout(async () => {
                try {
                    console.log(`[${accountId}] Asegurando que el socket esté completamente abierto antes de solicitar código...`)
                    await sock.waitForSocketOpen()
                    const cleanPhone = phoneNumber.replace(/\D/g, '')
                    console.log(`[${accountId}] Solicitando código de emparejamiento oficial de Baileys para: ${cleanPhone}...`)
                    const code = await sock.requestPairingCode(cleanPhone)
                    sessions[accountId].lastPairingCode = code
                    sessions[accountId].connectionStatus = 'pairing_code_ready'
                    console.log(`[${accountId}] Código de emparejamiento generado con éxito: ${code}`)
                } catch (err) {
                    console.error(`[${accountId}] Error solicitando código de emparejamiento en connection.update:`, err.message)
                    sessions[accountId].connectionStatus = 'disconnected'
                    sessions[accountId].lastPairingCode = null
                    pairingCodeRequested = false // Permitir reintento si falla
                }
            }, 3000)
        }

        if (qr) {
            if (sessions[accountId].usePairingCode) {
                console.log(`[${accountId}] Ignorando evento QR ya que la sesión está configurada para vincularse por código de teléfono.`)
                return
            }
            sessions[accountId].connectionStatus = 'qr_ready'
            sessions[accountId].lastQr = qr
            console.log(`[${accountId}] QR listo — disponible para el CRM via /status`)
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode
            console.log(`[${accountId}] Conexión cerrada. Código: ${statusCode}`)

            // Se cerró sesión mientras tanto, o ya hay un socket más nuevo: este cierre no es de la sesión actual
            if (!sessions[accountId]) return
            if (sessions[accountId].sock && sessions[accountId].sock !== sock) return
            presenceManager.clearAccount(accountId)

            // Si fue un logout intencional por duplicado, no reintentar
            if (sessions[accountId].connectionStatus === 'error_duplicate_number') {
                console.log(`[${accountId}] 🛑 Logout por duplicado completado.`)
                return
            }

            sessions[accountId].sock = null
            sessions[accountId].number = null
            sessions[accountId].lastQr = null
            // Se resetea el estado antes de reconectar para que el guard del singleton no lo bloquee
            sessions[accountId].connectionStatus = 'disconnected'
            if (!sessions[accountId].disconnectedAt) sessions[accountId].disconnectedAt = Date.now()

            const plan = reconnectPlan(statusCode, {
                failures: sessions[accountId].reconnectFailures || 0,
                linked: Boolean(state.creds?.me?.id)
            })

            if (plan.action === 'wipe') {
                // Logout desde el teléfono, conflicto multi-device o 405: hay que vincular de nuevo
                if (statusCode === 405) {
                    console.error(`[${accountId}] ❌ 405: WhatsApp rechazó la conexión.`)
                    console.error(`[${accountId}] Usa el botón 'Enlazar Cuenta' desde el CRM para reintentar manualmente.`)
                } else {
                    console.log(`[${accountId}] Sesión cerrada/desvinculada. Limpiando datos y esperando acción manual.`)
                }
                if (fs.existsSync(authFolder)) fs.rmSync(authFolder, { recursive: true, force: true })
                sessions[accountId].linked = false
                sessions[accountId].needsRelink = true

            } else if (plan.action === 'manual') {
                // 440: otra instancia abrió esta misma sesión; 403: número bloqueado
                console.error(`[${accountId}] ⛔ Desconectado por código ${statusCode}. Acción manual requerida.`)

            } else {
                scheduleReconnect(accountId, plan.delayMs, statusCode)
            }

        } else if (connection === 'open') {
            const userJid = sock.user?.id || ''
            const cleanNumber = userJid.split(':')[0].split('@')[0]

            // VALIDACIÓN: Evitar números duplicados en diferentes cuentas
            const otherAccountId = Object.keys(sessions).find(id =>
                id !== accountId &&
                sessions[id].number === cleanNumber &&
                sessions[id].connectionStatus === 'open'
            )

            if (otherAccountId) {
                console.log(`[${accountId}] ⚠️ CONFLICTO: El número ${cleanNumber} ya está vinculado a '${otherAccountId}'. Cerrando sesión...`)

                sessions[accountId].connectionStatus = 'error_duplicate_number'
                sessions[accountId].duplicateConflictId = otherAccountId
                sessions[accountId].duplicateConflictOrigin = sessions[otherAccountId].origin || 'Otro CRM'

                try {
                    await sock.logout() // Desvincular el nuevo intento inmediatamente
                } catch (e) {
                    console.error(`[${accountId}] Error en logout por duplicado:`, e.message)
                }
                return
            }

            sessions[accountId].connectionStatus = 'open'
            sessions[accountId].lastQr = null
            sessions[accountId].lastPairingCode = null
            sessions[accountId].number = cleanNumber
            sessions[accountId].duplicateConflictId = null // Limpiar conflictos anteriores
            sessions[accountId].duplicateConflictOrigin = null
            sessions[accountId].linked = true
            sessions[accountId].needsRelink = false
            sessions[accountId].reconnectFailures = 0
            sessions[accountId].disconnectedAt = null

            savePersistentSessions()
            console.log(`[${accountId}] ✅ ¡Conectado exitosamente! Número: ${cleanNumber}`)
        }
    })

    // Escuchar cambios en participantes de grupos (Entradas/Salidas)
    sock.ev.on('group-participants.update', async (update) => {
        const { id, participants, action } = update

        if (action === 'add' || action === 'remove' || action === 'leave') {
            const accountId = Object.keys(sessions).find(aid => sessions[aid].sock === sock) || 'unknown'
            const isJoin = action === 'add'

            console.log(`[${accountId}] 👥 Cambio en participantes (${action}) detectado en ${id}`)

            let groupName = 'Grupo Desconocido'
            try {
                const metadata = await sock.groupMetadata(id)
                groupName = metadata.subject || groupName
                console.log(`[${accountId}] ✅ Procesando ${isJoin ? 'ingresos' : 'salidas'} en el grupo: "${groupName}"`)
            } catch (err) {
                console.error(`[${accountId}] Error obteniendo metadata del grupo ${id}:`, err.message)
            }

            const enrichedParticipants = (await Promise.all(participants.map(async (p) => {
                const jid = (typeof p === 'string') ? p : (p.phoneNumber || p.id || '')
                if (!jid) return null

                let rawNum = jid.split('@')[0].split(':')[0]
                const isLid = jid.includes('@lid')
                const lidMap = sessions[accountId]?.contactLids || {}

                if (isLid || rawNum.length > 13) {
                    if (lidMap[rawNum]) {
                        rawNum = lidMap[rawNum]
                    } else if (sock) {
                        try {
                            const results = await sock.onWhatsApp(jid)
                            if (results && results[0]?.exists) {
                                const resolvedPn = results[0].jid.split('@')[0].split(':')[0]
                                if (resolvedPn && /^\d+$/.test(resolvedPn)) {
                                    lidMap[rawNum] = resolvedPn
                                    rawNum = resolvedPn
                                }
                            }
                        } catch (e) { }
                    }
                }

                const contactMap = sessions[accountId]?.contactNamesByJid || {}
                const cleanNumber = rawNum.replace(/^(\d{2})1(\d{10})$/, '$1$2')

                let userName = contactMap[jid] ||
                    contactMap[`${rawNum}@s.whatsapp.net`] ||
                    contactMap[rawNum]

                return {
                    phoneNumber: rawNum,
                    userName: userName || 'Usuario'
                }
            }))).filter(p => p !== null)

            const webhookUrl = getWebhookUrl(accountId)
            const companyId = sessions[accountId]?.companyId || null

            try {
                const response = await fetch(webhookTarget(webhookUrl), {
                    method: 'POST',
                    headers: webhookHeaders(webhookUrl),
                    body: JSON.stringify({
                        type: isJoin ? 'group_join' : 'group_leave',
                        action: action, // 'add', 'remove', 'leave'
                        accountId,
                        companyId,
                        origin: sessions[accountId]?.origin || null,
                        groupId: id,
                        groupName,
                        participants: enrichedParticipants,
                        timestamp: Date.now()
                    })
                })
                const resBody = await response.json().catch(() => ({}));
                if (response.ok) {
                    console.log(`[${accountId}] ✅ Evento '${action}' enviado al CRM (${redactUrl(webhookUrl)}). Respuesta:`, JSON.stringify(resBody));
                } else {
                    console.error(`[${accountId}] ❌ Error en respuesta CRM (${response.status}) en ${redactUrl(webhookUrl)}:`, JSON.stringify(resBody));
                }
            } catch (err) {
                console.error(`[${accountId}] ❌ Error enviando webhook de grupo:`, err.message)
            }
        }
    })

    // Escuchar mensajes entrantes.
    // 'notify' llega en vivo; 'append' trae lo que WhatsApp guardó mientras el socket estaba
    // desconectado y también lo que manda este mismo socket (ver inboundPolicy.js).
    sock.ev.on('messages.upsert', async ({ messages = [], type }) => {
        const nowSec = Math.floor(Date.now() / 1000)
        const toProcess = []
        let tooOld = 0

        for (const msg of messages) {
            if (isOwnSentMessage(type, msg)) {
                sentMessages.remember(accountId, msg)
                continue
            }
            const kind = classifyUpsert(type, msg, { nowSec, maxAgeSec: OFFLINE_MAX_AGE_SEC })
            if (kind === 'too_old') {
                tooOld++
                continue
            }
            if (!kind || msg.key?.remoteJid === 'status@broadcast') continue

            if (kind === 'offline') {
                console.log(`[${accountId}] 📥 Mensaje recibido durante la desconexión: ${msg.key.remoteJid}`)
            } else {
                console.log(`[${accountId}] 📥 Mensaje en tiempo real: ${msg.key.remoteJid}`)
            }
            toProcess.push(msg)
        }

        if (tooOld > 0) {
            console.log(`[${accountId}] ⏭️ Se omiten ${tooOld} mensaje(s) de hace más de ${OFFLINE_MAX_AGE_SEC / 60} min recibidos durante la desconexión`)
        }
        if (toProcess.length > 0) {
            await handleMessages(accountId, { messages: toProcess }, false)
        }
    })

    // Escuchar actualizaciones de estado (entregado, leído, etc.)
    sock.ev.on('messages.update', async (updates) => {
        handleMessageUpdates(accountId, updates)
    })

    return sock
}

/**
 * Maneja las actualizaciones de estado de los mensajes (entregado, leído, etc.)
 */
export async function handleMessageUpdates(accountId, updates) {
    for (const update of updates) {
        if (!update.update.status) continue // Solo nos interesan cambios de estado

        const messageId = update.key.id
        let remoteJid = update.key.remoteJid
        const status = update.update.status // 1: pendiente, 2: enviado, 3: entregado, 4: leído, 5: error

        // Translate LID to real number if available in memory mapping
        // Baileys v7.0.0+ LID Resolution
        let cleanNumber = remoteJid ? remoteJid.split('@')[0].split(':')[0] : 'Desconocido'
        const isLid = remoteJid && remoteJid.includes('@lid')

        if (isLid) {
            const rawLid = remoteJid.split('@')[0]
            // Intentar resolución nativa vía signalRepository
            const nativePn = await sessions[accountId]?.sock?.signalRepository?.lidMapping?.getPNForLID(remoteJid)
            const mappedPn = nativePn ? nativePn.split('@')[0] : sessions[accountId]?.contactLids?.[rawLid]

            if (mappedPn) {
                cleanNumber = mappedPn
                remoteJid = `${mappedPn}@s.whatsapp.net`
                console.log(`[${accountId}] 💥 LID RESOLVED (Native/Mem): ${rawLid} -> ${mappedPn}`)
            }
        }

        // Mapear el estado numérico de Baileys a strings descriptivos
        const statusMap = {
            1: 'pending',
            2: 'sent',
            3: 'delivered',
            4: 'read',
            5: 'error'
        }

        const statusString = statusMap[status] || 'unknown'

        console.log(`[${accountId}] Actualización de estado: ${messageId} -> ${statusString}`)

        // Enviar al CRM vía Webhook
        const webhookUrl = getWebhookUrl(accountId)
        const companyId = sessions[accountId]?.companyId || null;

        try {
            await fetch(webhookTarget(webhookUrl), {
                method: 'POST',
                headers: webhookHeaders(webhookUrl),
                body: JSON.stringify({
                    type: 'status_update',
                    accountId,
                    companyId,
                    origin: sessions[accountId]?.origin || null,
                    messageId,
                    status: statusString,
                    remoteJid,
                    cleanNumber,
                    timestamp: Date.now() / 1000
                })
            })
        } catch (err) {
            console.error(`[${accountId}] Error enviando update al webhook:`, err.message)
        }
    }
}



// Caché temporal de fotos de perfil (JID -> {url, timestamp})
// 24 h por foto y a lo más 5000 números: antes el Map crecía sin tope
const profilePicCache = new BoundedCache({ maxEntries: 5000, ttlMs: 1000 * 60 * 60 * 24 })
// A veces WhatsApp nunca responde la consulta de la foto (p. ej. por el token de privacidad del
// contacto); sin tope, Baileys espera 60 s.
const PROFILE_PIC_TIMEOUT_MS = 8000

async function getProfilePic(accountId, jid) {
    if (profilePicCache.has(jid)) return profilePicCache.get(jid) // null = sin foto o privada

    try {
        const sock = sessions[accountId]?.sock
        if (!sock) return null
        const url = await sock.profilePictureUrl(jid, 'image', PROFILE_PIC_TIMEOUT_MS)
        profilePicCache.set(jid, url)
        return url
    } catch (err) {
        // WhatsApp lanza error si no hay foto o por privacidad
        // Guardamos null para no reintentar constantemente en esta sesión
        profilePicCache.set(jid, null)
        return null
    }
}

/**
 * Función independiente para procesar mensajes entrantes y salientes.
 * Recibe solo los mensajes que ya filtró el evento messages.upsert (en vivo, o
 * recientes recibidos durante una desconexión).
 */
export async function handleMessages(accountId, { messages }, isHistory = false) {
    const finalIsHistory = isHistory

    for (const msg of messages) {
        const fromMe = msg.key.fromMe
        let remoteJid = msg.key.remoteJid
        const participant = msg.key.participant // Solo presente en grupos

        // Ignorar estados
        if (remoteJid === 'status@broadcast') continue

        // Llegó sin contenido: se espera a que WhatsApp lo reenvíe (ver unreadableMessages.js)
        if (isUnreadableStub(msg)) {
            trackUnreadableMessage(accountId, msg)
            continue
        }

        // Llegó el contenido de un mensaje que antes había llegado vacío
        const waitedMs = unreadableTracker.waitingFor(accountId, msg.key.id)
        if (waitedMs !== null) {
            unreadableTracker.resolve(accountId, msg.key.id)
            console.log(`[${accountId}] ✅ Llegó el contenido del mensaje ${msg.key.id} tras ${Math.round(waitedMs / 1000)} s`)
        }

        // 1. DETERMINAR IDENTIDAD (Resolver LID -> Teléfono)
        const targetJid = participant || remoteJid
        if (!targetJid) continue

        let rawNum = targetJid.split('@')[0].split(':')[0]
        const isLidIdentity = targetJid.includes('@lid')
        const lidMap = sessions[accountId]?.contactLids || {}

        // Intentar resolver el teléfono si es un LID o número muy largo
        if (isLidIdentity || rawNum.length > 13) {
            const originalLid = rawNum

            // Re-intento de resolución:
            if (lidMap[originalLid]) {
                rawNum = lidMap[originalLid]
            } else {
                const fullLidJid = isLidIdentity ? targetJid : `${originalLid}@lid`
                try {
                    const sock = sessions[accountId]?.sock
                    const res = await sock?.signalRepository?.lidMapping?.getPNForLID(fullLidJid)

                    if (res) {
                        rawNum = res.split('@')[0].split(':')[0]
                        lidMap[originalLid] = rawNum
                        console.log(`[${accountId}] 🔗 LID Traducido (Nativo): ${originalLid} -> ${rawNum}`)
                    } else if (sock) {
                        const results = await sock.onWhatsApp(fullLidJid)
                        if (results && results[0]?.exists && results[0].jid.includes('@s.whatsapp.net')) {
                            rawNum = results[0].jid.split('@')[0].split(':')[0]
                            lidMap[originalLid] = rawNum
                            console.log(`[${accountId}] 🔄 LID Traducido (onWhatsApp): ${originalLid} -> ${rawNum}`)
                        }
                    }
                } catch (e) { }
            }

            // Actualizar el remoteJid del mensaje para que el webhook use el número real
            if (rawNum && rawNum.length < 14) {
                msg.key.remoteJid = `${rawNum}@s.whatsapp.net`
            }
        }

        // 2. ACTUALIZAR CACHÉ DE NOMBRES
        const pushName = !fromMe ? (msg.pushName && String(msg.pushName).trim()) : null
        if (pushName && sessions[accountId]?.contactNamesByJid) {
            sessions[accountId].contactNamesByJid[targetJid] = pushName
            if (rawNum && rawNum.length < 14) {
                sessions[accountId].contactNamesByJid[`${rawNum}@s.whatsapp.net`] = pushName
            }
        }

        // 3. CONTINUAR CON PROCESAMIENTO (Bitend, etc.)
        await sendToWebhook(accountId, msg, finalIsHistory)
    }
}

/**
 * Programa una reconexión. Si al llegar la hora ya se cerró sesión o alguien más la
 * reconectó, no hace nada; si la conexión falla antes de abrir el socket, se vuelve a programar.
 */
function scheduleReconnect(accountId, delayMs, reason) {
    const session = sessions[accountId]
    if (!session) return
    if (session.reconnectTimer) clearTimeout(session.reconnectTimer)
    // 515 (reinicio normal tras escanear el QR) no cuenta como intento fallido
    if (delayMs > 0) session.reconnectFailures = (session.reconnectFailures || 0) + 1
    console.log(`[${accountId}] ↻ Reconectando en ${delayMs / 1000} s (código ${reason}, intento ${session.reconnectFailures || 0})...`)

    session.reconnectTimer = setTimeout(() => {
        const current = sessions[accountId]
        if (!current) return
        current.reconnectTimer = null
        if (current.connectionStatus !== 'disconnected') return
        connectToWhatsApp(accountId, current.companyId).catch(err => {
            console.error(`[${accountId}] Error al reconectar:`, err?.message || err)
            const again = sessions[accountId]
            if (!again) return
            again.connectionStatus = 'disconnected'
            scheduleReconnect(accountId, backoffDelayMs(again.reconnectFailures || 0), 'error')
        })
    }, delayMs)
}

/**
 * Sesiones vinculadas que no están conectadas: mientras sigan así, sus clientes no reciben respuesta.
 * needsRelink indica que WhatsApp desvinculó el dispositivo y hay que volver a escanear el QR.
 */
export function getConnectionHealth(now = Date.now()) {
    const down = []
    let connected = 0
    for (const [id, s] of Object.entries(sessions)) {
        if (s.connectionStatus === 'open') {
            connected++
            continue
        }
        if (!s.linked && !s.needsRelink) continue
        // Intento de vincular un número que ya está conectado en otra cuenta: la otra sí atiende
        if (s.connectionStatus === 'error_duplicate_number') continue
        down.push({
            id,
            status: s.connectionStatus,
            needsRelink: Boolean(s.needsRelink),
            downForSeconds: Math.max(0, Math.floor((now - (s.disconnectedAt || globalStats.startTime)) / 1000))
        })
    }
    return { connected, down }
}

// Cada 5 minutos deja en el log, como error, las sesiones vinculadas que llevan 5 minutos o más caídas
const DOWN_ALERT_AFTER_SEC = 5 * 60
setInterval(() => {
    for (const d of getConnectionHealth().down) {
        if (d.downForSeconds < DOWN_ALERT_AFTER_SEC) continue
        const minutos = Math.round(d.downForSeconds / 60)
        const accion = d.needsRelink ? 'WhatsApp la desvinculó: hay que volver a escanear el QR.' : `Estado: ${d.status}.`
        console.error(`[${d.id}] ⛔ Sesión de WhatsApp caída hace ${minutos} min; sus clientes no reciben respuesta. ${accion}`)
    }
}, DOWN_ALERT_AFTER_SEC * 1000).unref()

export function getSocket(accountId = 'default') {
    return sessions[accountId]?.sock || null
}

export function setStatus(accountId = 'default', status) {
    if (!sessions[accountId]) {
        sessions[accountId] = { sock: null, connectionStatus: status, lastQr: null, contactNamesByJid: {}, contactLids: {} }
    } else {
        sessions[accountId].connectionStatus = status
    }
}

export function getStatus(accountId = 'default') {
    return sessions[accountId]?.connectionStatus || 'disconnected'
}

export function getLastQr(accountId = 'default') {
    return sessions[accountId]?.lastQr || null
}

export function getNumber(accountId = 'default') {
    return sessions[accountId]?.number || null
}

async function resolveTargetJid(session, accountId, number, { requireOnWhatsApp = false } = {}) {
    const raw = String(number || '').trim()
    // Si el número es largo y no tiene @, probablemente sea un LID
    let jid = raw.includes('@') ? raw : `${raw}@s.whatsapp.net`
    if (!raw.includes('@') && raw.length >= 15 && !raw.startsWith('521')) { // Regla heurística para LIDs
        jid = `${raw}@lid`
    }

    // Baileys v7+: Usar isPnUser para validación lógica
    const isPn = isPnUser(jid)

    if (!session.resolvedJids) {
        session.resolvedJids = new BoundedCache({ maxEntries: 2000, ttlMs: 10 * 60 * 1000 })
    }

    // Para números PNI (isPn: true), resolver el JID real con onWhatsApp()
    // Esto es necesario porque WhatsApp migró a un sistema de identidad basado en número de teléfono
    if (isPn && !jid.includes('@lid')) {
        const cachedJid = session.resolvedJids.get(jid)
        if (cachedJid) {
            return { jid: cachedJid, isPn }
        }
        try {
            const [result] = await session.sock.onWhatsApp(jid)
            if (result?.exists && result?.jid) {
                console.log(`[${accountId}] JID resuelto via onWhatsApp: ${jid} → ${result.jid}`)
                session.resolvedJids.set(jid, result.jid)
                jid = result.jid
            } else {
                console.warn(`[${accountId}] onWhatsApp: número ${raw} no encontrado en WhatsApp. JID original: ${jid}`)
                if (requireOnWhatsApp && result && result.exists === false) {
                    const err = new Error('El número no tiene WhatsApp')
                    err.code = 'NOT_ON_WHATSAPP'
                    throw err
                }
            }
        } catch (err) {
            if (err?.code === 'NOT_ON_WHATSAPP') throw err
            console.warn(`[${accountId}] onWhatsApp falló para ${raw}, usando JID original. Error: ${err.message}`)
        }
    }

    return { jid, isPn }
}

/**
 * Envía estado de presencia ('composing', 'recording' o 'paused') a un chat.
 * Mientras esté en 'composing'/'recording', refresca periódicamente hasta un tope
 * seguro para cubrir respuestas lentas de IA y se cancela automáticamente al enviar
 * el mensaje o al recibir 'paused'.
 */
export async function sendPresence(accountId = 'default', number, state = 'composing') {
    const session = sessions[accountId]
    if (!session || !session.sock || session.connectionStatus !== 'open') {
        throw new Error(`WhatsApp no está conectado para la cuenta ${accountId}`)
    }
    const { jid } = await resolveTargetJid(session, accountId, number)
    const applied = await presenceManager.set(accountId, jid, state)
    return { jid, state: applied }
}

/**
 * Envía un mensaje. `options` (para envíos masivos por QR):
 *   typing           simula "escribiendo…" antes de enviar, en proporción al largo del texto
 *   requireOnWhatsApp  si el número no tiene WhatsApp, lanza un error NOT_ON_WHATSAPP en vez de enviar igual
 *                    (escribir a números inexistentes es una de las señales que más delatan el envío automático)
 */
export async function sendMessage(accountId = 'default', number, message, media = null, options = {}) {
    const session = sessions[accountId]
    if (!session || !session.sock || session.connectionStatus !== 'open') {
        throw new Error(`WhatsApp no está conectado para la cuenta ${accountId}`)
    }

    const { jid, isPn } = await resolveTargetJid(session, accountId, number, {
        requireOnWhatsApp: Boolean(options.requireOnWhatsApp)
    })

    // Si había un "escribiendo…" activo por /presence, detener su refresco para que no se reactive tras enviar
    presenceManager.clear(accountId, jid)

    if (options.typing) {
        // "Escribiendo…" unos segundos, como una persona; si falla la presencia no se impide el envío
        try {
            const typingMs = Math.min(9000, Math.max(1500, String(message || '').length * 45 + 600 + Math.floor(Math.random() * 1200)))
            await session.sock.presenceSubscribe(jid)
            await session.sock.sendPresenceUpdate('composing', jid)
            await new Promise((resolve) => setTimeout(resolve, typingMs))
            await session.sock.sendPresenceUpdate('paused', jid)
        } catch (presenceError) {
            console.warn(`[${accountId}] No se pudo simular "escribiendo": ${presenceError.message}`)
        }
    }

    if (media && media.url) {
        console.log(`[${accountId}] Enviando MULTIMEDIA (${media.type}) a JID resolved: ${jid}`)
        // Se descarga aquí, revisando el destino: con {url} Baileys seguía cualquier
        // redirección y una ruta sin http la abría como archivo del servidor.
        const mediaContent = await openMediaSource(media.url);

        if (media.type === 'video') {
            return await session.sock.sendMessage(jid, {
                video: mediaContent,
                caption: message,
                mimetype: media.mimetype || 'video/mp4'
            });
        } else if (media.type === 'audio') {
            return await session.sock.sendMessage(jid, {
                audio: mediaContent,
                mimetype: media.mimetype || 'audio/mp4',
                ptt: media.ptt || false
            });
        } else if (media.type === 'document' || media.type === 'pdf') {
            let defaultFilename = 'documento.pdf';
            try {
                const urlPath = new URL(media.url).pathname;
                const extracted = urlPath.split('/').pop();
                if (extracted && extracted.includes('.')) defaultFilename = decodeURIComponent(extracted);
            } catch (_) {}

            return await session.sock.sendMessage(jid, {
                document: mediaContent,
                mimetype: media.mimetype || 'application/pdf',
                fileName: media.fileName || media.filename || defaultFilename,
                caption: message
            });
        } else {
            return await session.sock.sendMessage(jid, {
                image: mediaContent,
                caption: message,
                mimetype: media.mimetype || 'image/jpeg'
            });
        }
    }

    console.log(`[${accountId}] Enviando TEXTO a JID resolved: ${jid} (isPn: ${isPn})`)
    return await session.sock.sendMessage(jid, { text: message })
}

export async function logout(accountId = 'default') {
    if (!sessions[accountId]) return

    console.log(`[${accountId}] Solicitud de cierre de sesión/cancelación...`)

    if (sessions[accountId].sock) {
        try {
            // Intentar logout formal si está abierto
            if (sessions[accountId].connectionStatus === 'open') {
                await sessions[accountId].sock.logout()
            } else {
                // Si solo estaba conectando/QR, forzamos cierre
                sessions[accountId].sock.ev.removeAllListeners()
            }
        } catch (e) {
            console.error(`[${accountId}] Error durante logout:`, e.message)
        }
    }

    // Limpiar estado local
    presenceManager.clearAccount(accountId)
    delete sessions[accountId]

    // Limpiar carpeta de auth si no está conectado (cancelación de vinculación)
    const authFolder = authFolderFor(accountId)
    if (fs.existsSync(authFolder)) {
        try {
            fs.rmSync(authFolder, { recursive: true, force: true })
            console.log(`[${accountId}] Datos de sesión eliminados.`)
        } catch (e) {
            console.error(`[${accountId}] Error eliminando carpeta de auth:`, e.message)
        }
    }
}

/**
 * Obtiene todos los grupos donde la cuenta está participando.
 * Marca si la cuenta es el Owner (creador).
 */
export async function getGroups(accountId = 'default') {
    const session = sessions[accountId]
    if (!session || !session.sock || session.connectionStatus !== 'open') {
        throw new Error(`WhatsApp no está conectado para la cuenta ${accountId}`)
    }

    try {
        console.log(`[${accountId}] Consultando grupos donde soy administrador...`)
        const groups = await session.sock.groupFetchAllParticipating()
        const myJid = session.sock.user.id.split(':')[0] + '@s.whatsapp.net'
        const myBareId = session.sock.user.id.split(':')[0]

        const filtered = []
        const groupList = Object.values(groups)

        console.log(`[DEBUG:Groups] Mi ID base: ${myBareId}. Iniciando procesamiento de ${groupList.length} grupos...`)

        for (const g of groupList) {
            try {
                const metadata = g
                const ownerJid = metadata.owner || (metadata.id.includes('-') ? metadata.id.split('-')[0] + '@s.whatsapp.net' : null)

                filtered.push({
                    id: metadata.id,
                    subject: metadata.subject,
                    owner: ownerJid,
                    creation: metadata.creation,
                    size: metadata.participants?.length || 0,
                    isOwner: ownerJid === myJid || metadata.id.startsWith(myBareId)
                })
            } catch (err) {
                console.error(`[DEBUG:Groups] ❌ Error en grupo "${g.subject || g.id}":`, err.message)
            }
        }

        console.log(`[DEBUG:Groups] Fin del proceso. Enviando ${filtered.length} grupos al front.`)
        return filtered.sort((a, b) => b.creation - a.creation)

    } catch (err) {
        console.error(`[${accountId}] Error al obtener grupos:`, err.message)
        throw err
    }
}

/**
 * Genera o recupera el código de invitación de un grupo.
 */
export async function getGroupInvite(accountId = 'default', groupId) {
    const session = sessions[accountId]
    if (!session || !session.sock || session.connectionStatus !== 'open') {
        throw new Error(`WhatsApp no está conectado para la cuenta ${accountId}`)
    }

    try {
        console.log(`[${accountId}] Obteniendo código de invitación para ${groupId}...`)
        const code = await session.sock.groupInviteCode(groupId)
        return `https://chat.whatsapp.com/${code}`
    } catch (err) {
        console.error(`[${accountId}] Error al obtener link de invitación:`, err.message)
        throw err
    }
}

/**
 * Resuelve un enlace (posiblemente con redirecciones) para obtener la información del grupo de WhatsApp.
 */
export async function resolveGroupInfo(accountId = 'default', url) {
    const session = sessions[accountId]
    if (!session || !session.sock || session.connectionStatus !== 'open') {
        throw new Error(`WhatsApp no está conectado para la cuenta ${accountId}`)
    }

    try {
        // Asegurar que la URL sea absoluta
        let normalizedUrl = url.trim()
        if (!normalizedUrl.startsWith('http')) {
            normalizedUrl = `https://${normalizedUrl}`
        }

        console.log(`[${accountId}] [resolve-group] Resolviendo: ${normalizedUrl}`)

        let targetUrl = normalizedUrl
        // 1. Seguir redirecciones si no es un link directo de WhatsApp
        if (!normalizedUrl.includes('chat.whatsapp.com')) {
            console.log(`[${accountId}] [resolve-group] No es link directo, siguiendo redirecciones...`)
            // Cada salto se revisa: la URL la manda quien llama y no puede llevar a la red interna
            const controller = new AbortController()
            const timer = setTimeout(() => controller.abort(), 10000)
            let html = null
            try {
                const response = await safeFetch(normalizedUrl, {
                    signal: controller.signal,
                    size: 2 * 1024 * 1024,
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
                    }
                })
                targetUrl = response.url
                // El HTML se lee dentro del mismo plazo de 10 s
                if (targetUrl.includes('chat.whatsapp.com')) response.body?.resume?.()
                else html = await response.text()
            } finally {
                clearTimeout(timer)
            }
            console.log(`[${accountId}] [resolve-group] URL final tras redirección: ${targetUrl}`)

            // Si el destino final tampoco es chat.whatsapp.com, intentar buscar el link en el HTML
            if (html !== null) {
                console.log(`[${accountId}] [resolve-group] Buscando link en HTML...`)
                const patterns = [
                    /chat\.whatsapp\.com\/([a-zA-Z0-9]{20,30})/,
                    /chat\.whatsapp\.com\/invite\/([a-zA-Z0-9]{20,30})/
                ]

                let foundCode = null
                for (const p of patterns) {
                    const match = html.match(p)
                    if (match) {
                        foundCode = match[1]
                        break
                    }
                }

                if (foundCode) {
                    targetUrl = `https://chat.whatsapp.com/${foundCode}`
                    console.log(`[${accountId}] [resolve-group] Link encontrado en HTML: ${targetUrl}`)
                } else {
                    console.error(`[${accountId}] [resolve-group] No se encontró link en HTML.`)
                    throw new Error('No se pudo encontrar un enlace de WhatsApp en el destino indicado.')
                }
            }
        }

        // 2. Extraer el código de invitación
        const code = targetUrl.split('chat.whatsapp.com/')[1]?.split('?')[0]?.replace('invite/', '')?.replace(/\/$/, '')
        if (!code) {
            console.error(`[${accountId}] [resolve-group] Error extrayendo código de: ${targetUrl}`)
            throw new Error('Código de invitación no encontrado en la URL.')
        }

        console.log(`[${accountId}] [resolve-group] Obteniendo metadata de WA para el código: ${code}`)

        // 3. Obtener metadata de WhatsApp
        const info = await session.sock.groupGetInviteInfo(code)
        console.log(`[${accountId}] [resolve-group] ✅ Éxito: ${info.subject} (${info.id})`)

        return {
            id: info.id,
            subject: info.subject,
            owner: info.owner,
            creation: info.creation,
            size: info.size,
            desc: info.desc,
            inviteCode: code,
            finalUrl: `https://chat.whatsapp.com/${code}`
        }
    } catch (err) {
        console.error(`[${accountId}] ❌ Error en resolveGroupInfo:`, err.message)
        throw err
    }
}


/**
 * Actualiza la configuración de una sesión existente
 */
export function updateSessionConfig(accountId, config) {
    if (!sessions[accountId]) return false

    if (config.companyId !== undefined) sessions[accountId].companyId = config.companyId
    if (config.origin !== undefined) sessions[accountId].origin = config.origin
    if (config.webhookUrl !== undefined) sessions[accountId].webhookUrl = config.webhookUrl
    if (config.activeGroupId !== undefined) sessions[accountId].activeGroupId = config.activeGroupId
    if (config.activeGroupName !== undefined) sessions[accountId].activeGroupName = config.activeGroupName

    savePersistentSessions()
    return true
}

// Inicializar sesiones existentes al arrancar
export async function initExistingSessions() {
    const files = fs.readdirSync('.')
    const authFolders = files.filter(f => f.startsWith('auth_baileys_'))

    for (const folder of authFolders) {
        const accountId = folder.replace('auth_baileys_', '')
        // Solo restaurar si el archivo de credenciales existe
        if (fs.existsSync(`${folder}/creds.json`)) {
            // Extraer companyId del accountId (formato: {companyId}-slot-{n})
            // Es crítico pasarlo para que los contadores por empresa funcionen desde el arranque
            const slotMatch = accountId.match(/^(.+)-slot-\d+$/)
            const companyId = slotMatch ? slotMatch[1] : null
            if (companyId) {
                console.log(`Restaurando sesión para: ${accountId} (empresa: ${companyId})`)
            } else {
                console.log(`Restaurando sesión para: ${accountId}`)
            }
            connectToWhatsApp(accountId, companyId).catch(err => console.error(`Error restaurando ${accountId}:`, err))
        } else {
            console.log(`Saltando carpeta vacía o corrupta: ${folder}`)
        }
    }
}




/**
 * Verifica si uno o más números telefónicos están registrados en WhatsApp
 * usando la conexión en vivo de Baileys (onWhatsApp). No envía mensajes.
 */
export async function checkNumbersOnWhatsApp(accountId = 'default', numbers = []) {
    const session = sessions[accountId];
    if (!session || !session.sock || session.connectionStatus !== 'open') {
        throw new Error(`WhatsApp no está conectado para la cuenta ${accountId}`);
    }

    const list = Array.isArray(numbers) ? numbers : [numbers];
    const results = [];

    for (const num of list) {
        if (!num) continue;
        const clean = String(num).replace(/\D/g, '');
        if (!clean) continue;
        const jid = clean.includes('@') ? clean : `${clean}@s.whatsapp.net`;

        try {
            const onWa = await session.sock.onWhatsApp(jid);
            const first = Array.isArray(onWa) ? onWa[0] : null;
            const exists = Boolean(first?.exists);
            results.push({
                number: clean,
                jid: first?.jid || jid,
                exists,
            });
        } catch (err) {
            results.push({
                number: clean,
                jid,
                exists: false,
                error: err.message,
            });
        }
    }

    return results;
}

import dotenv from 'dotenv'
import fs from 'fs'

// Priorizar .env.local sobre .env si existe para desarrollo local
if (fs.existsSync('.env.local')) {
    dotenv.config({ path: '.env.local' })
}
dotenv.config()
import crypto from 'crypto'
import express from 'express'
import cors from 'cors'
import { connectToWhatsApp, getStatus, sendMessage, sendPresence, checkNumbersOnWhatsApp, setStatus, getLastQr, initExistingSessions, getNumber, getGlobalStats, logout, getSocket, sessions, getGroups, getGroupInvite, resolveGroupInfo, updateSessionConfig, getConnectionHealth } from './whatsappService.js'
import { fetchAndSyncHistory } from './recovery.js'
import { activeCampaigns } from './bulkService.js'
import { setupSwagger } from './swagger.js'
import { rejectInvalidAccountId } from './accountId.js'
import { parseAllowedOrigins, isAllowedOrigin, CORS_ERROR } from './corsPolicy.js'
import { createRateLimiter, trustProxySetting } from './rateLimit.js'

const app = express()
const PORT = process.env.PORT || 4000

// La IP real del cliente cuando hay un nginx delante (por defecto solo se le
// cree a un proxy en la misma máquina). La usa el límite de peticiones.
app.set('trust proxy', trustProxySetting())
app.disable('x-powered-by')

app.use(express.json())

// --- Configuración de Seguridad y Orígenes ---
const allowedOrigins = parseAllowedOrigins();

app.use(cors({
    origin: (origin, callback) => {
        // Permitir peticiones sin origen (como Postman, curl o llamadas server-to-server)
        if (!origin) return callback(null, true);

        if (isAllowedOrigin(origin, allowedOrigins)) {
            callback(null, true);
        } else {
            console.error(`[Security] Bloqueado por CORS: Origen no permitido::: (${origin})`);
            callback(new Error(CORS_ERROR));
        }
    }
}));

// Middleware para identificar y loguear el origen de cada petición en consola
app.use((req, res, next) => {
    const origin = req.body?.origin || req.headers?.origin || req.headers?.referer || 'Direct Access/Other';
    console.log(`[API Request] ${new Date().toLocaleTimeString()} | ${req.method} ${req.path} | Origin: ${origin}`);
    next();
});

// Helper para parsear llaves por sistema (ej. API_KEYS=crm:token1,soyandrade:token2)
function getRegisteredApiKeys() {
    const map = new Map();
    if (process.env.API_KEYS) {
        process.env.API_KEYS.split(',').forEach(pair => {
            const parts = pair.split(':').map(s => s.trim());
            if (parts.length === 2 && parts[0] && parts[1]) {
                map.set(parts[1], parts[0]);
            }
        });
    }
    const crmToken = process.env.CRM_WEBHOOK_TOKEN || process.env.CRM_SYNC_TOKEN;
    if (crmToken && !map.has(crmToken)) {
        map.set(crmToken, 'crm');
    }
    return map;
}

// Comparación en tiempo constante para no filtrar la llave por tiempos de respuesta
function findSystemByKey(apiKey, registeredKeys) {
    if (!apiKey) return null;
    const received = Buffer.from(String(apiKey));
    let found = null;
    for (const [key, system] of registeredKeys) {
        const expected = Buffer.from(key);
        if (expected.length === received.length && crypto.timingSafeEqual(expected, received)) {
            found = system;
        }
    }
    return found;
}

// Etapa 2: con REQUIRE_API_KEY=true se rechaza con 401 toda petición sin llave válida.
// Sin esa variable sigue en Etapa 1 (solo registra quién llega sin llave y deja pasar).
const REQUIRE_API_KEY = String(process.env.REQUIRE_API_KEY || '').toLowerCase() === 'true'

// Peticiones sin llave válida por IP y por minuto. En modo estricto se responde
// 429; en modo auditoría solo se avisa en el log (ese modo no bloquea nada).
const UNAUTH_LIMIT = Number(process.env.UNAUTH_RATE_LIMIT_PER_MIN) > 0 ? Number(process.env.UNAUTH_RATE_LIMIT_PER_MIN) : 60
const unauthLimiter = createRateLimiter({ windowMs: 60000, max: UNAUTH_LIMIT })

// Middleware de autenticación de entrada (llave por sistema: header x-api-key o Authorization: Bearer)
app.use((req, res, next) => {
    // La documentación, el favicon y los preflight de CORS no llevan llave
    if (req.path.startsWith('/api-docs') || req.path === '/favicon.ico' || req.path === '/health' || req.method === 'OPTIONS') {
        return next();
    }

    const authHeader = req.headers?.authorization || '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    const apiKey = req.headers?.['x-api-key'] || bearerToken;

    const registeredKeys = getRegisteredApiKeys();
    const system = findSystemByKey(apiKey, registeredKeys);

    if (system) {
        req.authenticatedSystem = system;
        console.log(`[Auth Audit] ✅ ${req.method} ${req.path} autenticado como sistema: '${system}'`);
    } else {
        const origin = req.body?.origin || req.headers?.origin || req.headers?.referer || 'Direct Access/Other';
        console.warn(`[Auth Audit] ⚠️ ${req.method} ${req.path} SIN llave válida (Origen: ${origin}, Key recibida: ${apiKey ? 'SI (desconocida)' : 'NO'})`);

        const limite = unauthLimiter.hit(req.ip || 'desconocida');
        if (!limite.allowed) {
            if (REQUIRE_API_KEY) {
                res.set('Retry-After', String(limite.retryAfterSeconds));
                return res.status(429).json({ success: false, error: 'Demasiadas peticiones sin llave. Intenta más tarde.' });
            }
            if (limite.first) {
                console.warn(`[Auth Audit] ⚠️ ${req.ip} pasó de ${UNAUTH_LIMIT} peticiones sin llave por minuto (con REQUIRE_API_KEY=true se le respondería 429)`);
            }
        }

        if (REQUIRE_API_KEY) {
            return res.status(401).json({ success: false, error: 'Unauthorized: llave de API requerida' });
        }
    }

    next();
});

if (REQUIRE_API_KEY && getRegisteredApiKeys().size === 0) {
    console.error('[Auth] REQUIRE_API_KEY=true pero no hay llaves registradas (API_KEYS / CRM_WEBHOOK_TOKEN): todas las peticiones serán rechazadas');
}
console.log(`[Auth] Autenticación de entrada: ${REQUIRE_API_KEY ? 'ESTRICTA (401 sin llave)' : 'solo auditoría (no bloquea)'}`);

// El accountId se usa como nombre de carpeta: nada de rutas ("x/../../algo")
app.use(rejectInvalidAccountId)

// Middleware para normalizar accountId (solo si es necesario)
app.use((req, res, next) => {
    const normalize = (id) => {
        if (!id) return id;
        // Si la sesión existe con el ID original (ej. con prefijo), usar ese
        if (sessions[id]) return id;
        // Si no existe, intentar quitar el prefijo (compatibilidad con sesiones viejas)
        const stripped = id.replace('SOYANDRADE_', '');
        if (sessions[stripped]) return stripped;
        return id;
    };

    if (req.query.accountId) {
        req.query.accountId = normalize(req.query.accountId);
    }
    if (req.body && req.body.accountId) {
        req.body.accountId = normalize(req.body.accountId);
    }
    next();
});

// --- Swagger API Documentation ---
setupSwagger(app)

// --- API Endpoints ---

// Listar todas las sesiones y su configuración sugerida
app.get('/sessions', (req, res) => {
    const sessionIds = Object.keys(sessions)
    const results = sessionIds.map(id => {
        return {
            id,
            status: getStatus(id),
            hasQr: !!getLastQr(id),
            number: getNumber(id),
            origin: sessions[id]?.origin || null,
            companyId: sessions[id]?.companyId || null,
            activeGroupId: sessions[id]?.activeGroupId || null,
            activeGroupName: sessions[id]?.activeGroupName || null
        }
    })
    res.json(results)
})

// Nuevo endpoint para monitorear el consumo de recursos
// Acepta ?companyId= para filtrar stats por empresa
app.get('/stats', (req, res) => {
    const companyId = req.query.companyId || null
    const memory = process.memoryUsage()
    const toMB = (bytes) => (bytes / 1024 / 1024).toFixed(2) + ' MB'
    const operationalStats = getGlobalStats(companyId)

    res.json({
        ...operationalStats,
        memory: {
            rss: toMB(memory.rss),           // RAM total asignada al proceso
            heapTotal: toMB(memory.heapTotal), // RAM total reservada para objetos
            heapUsed: toMB(memory.heapUsed),   // RAM realmente usada por objetos
            external: toMB(memory.external)    // Memoria usada por buffers de C++ (Baileys usa esto)
        },
        uptime_seconds: Math.floor(process.uptime())
    })
})

// Endpoint estándar de salud para monitoreo de contenedores y servicios
// Es pública: solo da conteos, nunca ids ni números. 'degraded' cuando una sesión vinculada
// lleva 5 minutos o más sin conexión (sus clientes no reciben respuesta); un monitor externo
// puede vigilar ese valor. Siempre responde 200 para que nadie reinicie el servicio por esto.
app.get('/health', (req, res) => {
    const sessionIds = Object.keys(sessions)
    const health = getConnectionHealth()
    const sessionsDown = health.down.filter(d => d.downForSeconds >= 5 * 60)
    res.json({
        status: sessionsDown.length > 0 ? 'degraded' : 'ok',
        uptime: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
        totalSessions: sessionIds.length,
        // Antes se comparaba contra 'CONNECTED', que nunca existe: siempre daba 0
        connectedSessions: health.connected,
        sessionsDown: sessionsDown.length,
        version: '2.0.0'
    })
})

// Ver estado de una cuenta específica (por defecto 'account-1')
app.get('/status', (req, res) => {
    const accountId = req.query.accountId || 'account-1'
    res.json({
        accountId,
        status: getStatus(accountId),
        qr: getLastQr(accountId),
        pairingCode: sessions[accountId]?.lastPairingCode || null,
        number: getNumber(accountId),
        origin: sessions[accountId]?.origin || null,
        companyId: sessions[accountId]?.companyId || null,
        activeGroupId: sessions[accountId]?.activeGroupId || null,
        activeGroupName: sessions[accountId]?.activeGroupName || null,
        duplicateConflictId: sessions[accountId]?.duplicateConflictId || null,
        duplicateConflictOrigin: sessions[accountId]?.duplicateConflictOrigin || null
    })
})

// Actualizar configuración de una sesión
app.post('/update-config', (req, res) => {
    const { accountId, companyId, origin, webhookUrl, activeGroupId, activeGroupName } = req.body
    if (!accountId) return res.status(400).json({ error: 'accountId es requerido' })

    const success = updateSessionConfig(accountId, { companyId, origin, webhookUrl, activeGroupId, activeGroupName })
    if (success) {
        res.json({ success: true, message: `Configuración de ${accountId} actualizada.` })
    } else {
        res.status(404).json({ error: `Sesión ${accountId} no encontrada.` })
    }
})

// Obtener lista de grupos de una cuenta
app.get('/groups', async (req, res) => {
    const accountId = req.query.accountId || 'account-1'
    try {
        const groups = await getGroups(accountId)
        res.json(groups)
    } catch (error) {
        console.error(`[${accountId}] Error en /groups:`, error.message)
        const status = getStatus(accountId)
        if (status !== 'open') {
            return res.status(503).json({ error: `WhatsApp (${accountId}) no está conectado.` })
        }
        res.status(500).json({ error: 'Error al obtener grupos' })
    }
})

// Obtener link de invitación de un grupo
app.get('/group-invite', async (req, res) => {
    const { accountId = 'account-1', groupId } = req.query
    if (!groupId) return res.status(400).json({ error: 'groupId es requerido' })

    try {
        const link = await getGroupInvite(accountId, groupId)
        res.json({ link })
    } catch (error) {
        console.error(`[${accountId}] Error en /group-invite:`, error.message)
        res.status(500).json({ error: 'Error al obtener link del grupo' })
    }
})

// Resolver información de grupo desde cualquier link (soporta Sendflow)
app.get('/resolve-group', async (req, res) => {
    const { accountId = 'account-1', url } = req.query
    if (!url) return res.status(400).json({ error: 'url es requerida' })

    try {
        const info = await resolveGroupInfo(accountId, url)
        res.json(info)
    } catch (error) {
        console.error(`[${accountId}] Error en /resolve-group:`, error.message)
        res.status(500).json({ error: error.message })
    }
})

// Iniciar conexión manualmente para una cuenta específica
app.post('/connect', async (req, res) => {
    let { accountId = 'account-1', companyId, browserName, phoneNumber, webhookUrl } = req.body
    const origin = req.body?.origin || req.headers.origin || req.headers.referer || 'Direct Access/Other';

    // Adaptar el nombre del navegador (lo que aparece en el celular) según el origen
    if (!browserName) {
        if (origin.includes('bitend.ai')) {
            browserName = 'Bitend AI CRM';
        } else if (origin.includes('soyandrade.com')) {
            browserName = 'Soy Andrade CRM';
        } else if (origin.includes('w3binnovation.com') || origin.includes('smart.w3b')) {
            browserName = 'CRM W3b';
        } else {
            browserName = 'WhatsApp Sync Service';
        }
    }

    const status = getStatus(accountId)

    if (status === 'open') {
        return res.json({ message: `La cuenta ${accountId} ya está conectada`, status })
    }

    if (status === 'connecting' || status === 'qr_ready' || status === 'pairing_code_ready') {
        return res.json({ message: `La conexión para ${accountId} ya está en proceso`, status })
    }

    connectToWhatsApp(accountId, companyId, browserName, origin, null, null, phoneNumber, webhookUrl).catch(err => {
        console.error(`Error al conectar ${accountId}:`, err)
        setStatus(accountId, 'disconnected')
    })

    res.json({ message: `Iniciando proceso para ${accountId}...`, status: 'connecting' })
})

// Cerrar sesión o cancelar vinculación
app.post('/logout', async (req, res) => {
    const { accountId = 'account-1' } = req.body
    try {
        await logout(accountId)
        res.json({ success: true, message: `Sesión ${accountId} cerrada/cancelada.` })
    } catch (error) {
        console.error(`[${accountId}] Error en endpoint logout:`, error.message)
        res.status(500).json({ error: 'Error al cerrar sesión' })
    }
})

// Enviar un mensaje usando una cuenta específica

// Verificar si un número o lista de números tienen WhatsApp activo (sin enviar mensaje)
app.post(['/check-number', '/on-whatsapp'], async (req, res) => {
    const { accountId = 'default', number, numbers } = req.body;
    const targetNumbers = numbers || (number ? [number] : []);

    if (!targetNumbers.length) {
        return res.status(400).json({ error: 'Falta parámetro: number o numbers' });
    }

    try {
        const results = await checkNumbersOnWhatsApp(accountId, targetNumbers);
        res.json({ success: true, count: results.length, results });
    } catch (error) {
        console.error(`[${accountId}] Error verificando números en WhatsApp:`, error.message);
        res.status(500).json({ error: error.message });
    }
});

app.post('/presence', async (req, res) => {
    const { accountId = 'account-1', number, state = 'composing' } = req.body

    if (!number) {
        return res.status(400).json({ error: 'Falta parámetro: number' })
    }

    try {
        const result = await sendPresence(accountId, number, state)
        res.json({ success: true, ...result })
    } catch (error) {
        if (error?.code === 'INVALID_PRESENCE_STATE' || error?.statusCode === 400) {
            return res.status(400).json({ error: error.message })
        }
        console.warn(`[${accountId}] Error al enviar presencia (${state}):`, error.message)
        const status = getStatus(accountId)
        if (status !== 'open') {
            return res.status(503).json({ error: `WhatsApp (${accountId}) no está conectado.` })
        }
        res.status(500).json({ error: 'Error al actualizar presencia' })
    }
})

app.post('/send-message', async (req, res) => {
    const { accountId = 'account-1', number, message, media, typing } = req.body

    if (!number || (!message && !media)) {
        return res.status(400).json({ error: 'Faltan parámetros: number y (message o media)' })
    }

    try {
        const result = await sendMessage(accountId, number, message, media, { typing: Boolean(typing) })
        res.json({ success: true, result })
    } catch (error) {
        console.error(`[${accountId}] Error al enviar mensaje:`, error.message)
        const status = getStatus(accountId)

        if (status !== 'open') {
            return res.status(503).json({ error: `WhatsApp (${accountId}) no está conectado.` })
        }

        res.status(500).json({ error: 'Error al enviar mensaje' })
    }
})

// Nuevo endpoint para envíos masivos (procesamiento en fondo real)
app.post('/bulk-send', async (req, res) => {
    const { accountId, companyId, message, contacts, bulkMessageId, customTemplate, webhookUrl, dripConfig } = req.body

    if (!accountId || !message || !Array.isArray(contacts) || contacts.length === 0 || !bulkMessageId) {
        return res.status(400).json({ error: 'Faltan parámetros requeridos para el envío masivo' })
    }
    if (contacts.length > 2000) {
        return res.status(400).json({ error: 'Demasiados destinatarios en una campaña (máximo 2000).' })
    }

    // La cuenta debe estar conectada AHORA: así el CRM lo sabe de inmediato y no queda "cargando"
    if (getStatus(accountId) !== 'open') {
        return res.status(503).json({ error: `La cuenta de WhatsApp (${accountId}) no está conectada. Vuelve a vincularla con el QR.` })
    }

    const { processBulkSend, activeCampaignForAccount } = await import('./bulkService.js')

    // Una sola campaña a la vez por cuenta: dos en paralelo duplicarían el ritmo y delatarían el envío automático
    if (activeCampaigns.has(bulkMessageId)) {
        return res.status(409).json({ error: 'Esta campaña ya está en marcha.' })
    }
    const busyWith = activeCampaignForAccount(accountId)
    if (busyWith) {
        return res.status(409).json({ error: 'Esta cuenta ya está enviando otra campaña. Espera a que termine o pausa/cancela la anterior.' })
    }

    // Lanzar en fondo y responder inmediatamente
    processBulkSend({
        accountId,
        companyId,
        message,
        contacts,
        bulkMessageId,
        customTemplate,
        webhookUrl,
        dripConfig
    }).catch(err => {
        console.error(`[Bulk Error] Fatal en proceso de fondo para ${bulkMessageId}:`, err.message)
        activeCampaigns.delete(bulkMessageId)
    })

    res.json({
        success: true,
        message: 'Proceso de envío masivo iniciado en segundo plano.',
        bulkMessageId
    })
})

// Endpoint para pausar envío masivo
app.post('/bulk-send/pause', (req, res) => {
    const { bulkMessageId } = req.body
    if (!bulkMessageId) return res.status(400).json({ error: 'bulkMessageId es requerido' })

    const campaign = activeCampaigns.get(bulkMessageId)
    if (campaign) {
        campaign.paused = true
        console.log(`[Bulk Control] Solicitud de pausa recibida para campaña: ${bulkMessageId}`)
        return res.json({ success: true, message: `Pausa solicitada para campaña ${bulkMessageId}.` })
    }
    res.status(404).json({ error: 'Campaña no activa en este microservicio.' })
})

// Endpoint para cancelar envío masivo
app.post('/bulk-send/cancel', (req, res) => {
    const { bulkMessageId } = req.body
    if (!bulkMessageId) return res.status(400).json({ error: 'bulkMessageId es requerido' })

    const campaign = activeCampaigns.get(bulkMessageId)
    if (campaign) {
        campaign.cancelled = true
        console.log(`[Bulk Control] Solicitud de cancelación recibida para campaña: ${bulkMessageId}`)
        return res.json({ success: true, message: `Cancelación solicitada para campaña ${bulkMessageId}.` })
    }
    res.status(404).json({ error: 'Campaña no activa en este microservicio.' })
})

// Recuperar historial de un chat específico
/** 
 * ENDPOINT DESACTIVADO - Ya no se usa la recuperación de historial
app.post('/fetch-history', async (req, res) => {
    const { accountId = 'account-1', number, count = 50 } = req.body

    console.log(`[API:FetchHistory] Recibida solicitud para ${number} (Cuenta: ${accountId}, Cantidad: ${count})`)

    if (!number) {
        return res.status(400).json({ error: 'Faltan parámetros: number es requerido' })
    }

    const sock = getSocket(accountId)
    if (!sock) {
        return res.status(503).json({ error: `La cuenta ${accountId} no está conectada.` })
    }

    const ownNumber = sock.user?.id?.split(':')[0] || 'desconocido'
    console.log(`[API:FetchHistory] Usando cuenta ${accountId} (Propia: ${ownNumber}) para recuperar ${number}`)

    try {
        const jid = number.includes('@') ? number : `${number}@s.whatsapp.net`
        const companyId = sessions[accountId]?.companyId || null

        const result = await fetchAndSyncHistory(sock, accountId, companyId, jid, count)
        res.json(result)
    } catch (error) {
        console.error(`[${accountId}] Error en /fetch-history:`, error.message)
        res.status(500).json({ error: error.message })
    }
})
*/

// [TEST ONLY] Simula un cierre de WebSocket para probar la reconexión automática (428).
// Apagado salvo ENABLE_TEST_ENDPOINTS=true: en producción dejaba a cualquiera
// tumbarle la conexión a una cuenta.
const ENABLE_TEST_ENDPOINTS = String(process.env.ENABLE_TEST_ENDPOINTS || '').toLowerCase() === 'true'
app.post('/test-disconnect', (req, res) => {
    if (!ENABLE_TEST_ENDPOINTS) return res.status(404).json({ error: 'No encontrado' })
    const { accountId = 'account-1' } = req.body
    const sock = getSocket(accountId)
    if (!sock) {
        return res.status(404).json({ error: `No hay socket activo para ${accountId}` })
    }
    console.log(`[TEST] Forzando cierre de WebSocket para ${accountId} (simula código 428)...`)
    try {
        sock.ws.close() // Cierra el WebSocket → Baileys emite connectionClosed (428)
        res.json({ success: true, message: `WebSocket de ${accountId} cerrado. Observa los logs para ver la reconexión automática.` })
    } catch (err) {
        res.status(500).json({ error: err.message })
    }
})

// Errores: sin volcar la pila al que llama (antes un origen bloqueado o un JSON
// mal formado devolvían la página de error de Express con rutas del servidor).
app.use((err, req, res, next) => {
    if (res.headersSent) return next(err)
    if (err?.message === CORS_ERROR) {
        return res.status(403).json({ success: false, error: 'Origen no permitido' })
    }
    const status = Number(err?.status || err?.statusCode)
    if (status >= 400 && status < 500) {
        return res.status(status).json({ success: false, error: 'Petición inválida' })
    }
    console.error(`[API Error] ${req.method} ${req.path}:`, err)
    res.status(500).json({ success: false, error: 'Error interno del servicio' })
})

app.listen(PORT, async () => {
    console.log(`Servidor API ejecutándose en http://localhost:${PORT}`)
    console.log('Restaurando sesiones previas...')
    await initExistingSessions()
    console.log('Servicio listo.')
})

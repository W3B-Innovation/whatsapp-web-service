// Orígenes del CRM a los que se envía el token. Se calcula en cada llamada (no al importar):
// en ES modules este archivo se evalúa antes del dotenv.config() de index.js.
function getCrmOrigins() {
    const origins = (process.env.CRM_WEBHOOK_ORIGINS || 'https://crm.bitend.ai,https://smart.w3binnovation.com')
        .split(',').map(o => o.trim()).filter(Boolean);

    if (process.env.CRM_WEBHOOK_URL) {
        try {
            origins.push(new URL(process.env.CRM_WEBHOOK_URL).origin);
        } catch {}
    }
    if (process.env.SMART_W3B_WEBHOOK_URL) {
        try {
            origins.push(new URL(process.env.SMART_W3B_WEBHOOK_URL).origin);
        } catch {}
    }
    return origins;
}

// Orígenes ya avisados en el log, para no repetir el aviso en cada mensaje.
const warnedOrigins = new Set();

// El token solo viaja a un origen de la lista. Antes también se mandaba a
// cualquier URL cuya ruta tuviera /api/whatsapp/web-sync/: con /connect o
// /update-config bastaba poner https://otro-dominio/api/whatsapp/web-sync/x
// como webhookUrl para recibir el token del CRM.
export function webhookHeaders(url) {
    const headers = { 'Content-Type': 'application/json' };
    if (!url) return headers;
    let urlObj;
    try {
        urlObj = new URL(url);
    } catch {
        return headers;
    }

    // El webhook del bot (OMNIREST_WEBHOOK_URL / PIDEFACIL_WEBHOOK_URL) trae su
    // token en ?token=. También va en un encabezado, que no queda en los logs
    // de nginx; ver webhookTarget().
    const botToken = urlObj.searchParams.get('token');
    if (botToken) headers['X-Bot-Token'] = botToken;

    const token = process.env.CRM_WEBHOOK_TOKEN || process.env.CRM_SYNC_TOKEN;
    if (!token) return headers;
    const origin = urlObj.origin;
    if (getCrmOrigins().includes(origin)) {
        headers.Authorization = `Bearer ${token}`;
    } else if (urlObj.pathname.includes('/api/whatsapp/web-sync/') && !warnedOrigins.has(origin)) {
        warnedOrigins.add(origin);
        console.warn(`[Auth] Webhook del CRM en ${origin} sin token: ese origen no está en CRM_WEBHOOK_ORIGINS. Si es un CRM propio, agrégalo ahí.`);
    }
    return headers;
}

/**
 * La URL a la que se hace la petición. Con WEBHOOK_TOKEN_IN_HEADER_ONLY=true
 * se le quita el ?token= (ya va en X-Bot-Token) para que no quede escrito en
 * los logs de acceso. Activarlo solo cuando el backend ya acepte el
 * encabezado; mientras tanto el token va en los dos lugares.
 */
export function webhookTarget(url) {
    if (String(process.env.WEBHOOK_TOKEN_IN_HEADER_ONLY || '').toLowerCase() !== 'true') return url;
    try {
        const urlObj = new URL(url);
        if (!urlObj.searchParams.has('token')) return url;
        urlObj.searchParams.delete('token');
        return urlObj.toString();
    } catch {
        return url;
    }
}

/** La URL para el log, sin el valor del token. */
export function redactUrl(url) {
    try {
        const urlObj = new URL(url);
        for (const clave of ['token', 'access_token', 'key', 'apikey', 'api_key']) {
            if (urlObj.searchParams.has(clave)) urlObj.searchParams.set(clave, '***');
        }
        return urlObj.toString();
    } catch {
        return String(url).replace(/([?&](?:token|access_token|key|apikey|api_key)=)[^&]*/gi, '$1***');
    }
}

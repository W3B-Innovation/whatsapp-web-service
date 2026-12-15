// El accountId termina en el nombre de una carpeta (auth_baileys_<id>) que se
// crea y se borra con rm -r. Si trajera "/" o "\" podría salirse de la carpeta
// del servicio: "x/../../algo" borraba lo que estuviera en ../algo.
// Se aceptan los formatos que ya se usan: UUID de sucursal, teléfono,
// "plataforma-concierge", "{companyId}-slot-{n}", "SOYANDRADE_...".
const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,99}$/

export function isValidAccountId(id) {
    return typeof id === 'string' && ACCOUNT_ID.test(id) && !id.includes('..')
}

/** Carpeta de credenciales de la cuenta. Lanza si el id no es seguro para una ruta. */
export function authFolderFor(accountId) {
    if (!isValidAccountId(accountId)) {
        throw new Error('accountId inválido')
    }
    return `auth_baileys_${accountId}`
}

/**
 * Middleware: rechaza con 400 un accountId (query o body) que no sea seguro.
 * Vacío o ausente se deja pasar: cada endpoint pone su valor por defecto.
 */
export function rejectInvalidAccountId(req, res, next) {
    for (const id of [req.query?.accountId, req.body?.accountId]) {
        if (id === undefined || id === null || id === '') continue
        if (!isValidAccountId(id)) {
            return res.status(400).json({ success: false, error: 'accountId inválido' })
        }
    }
    next()
}

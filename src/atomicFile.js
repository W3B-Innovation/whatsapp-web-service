import fs from 'fs'

// sessions.json se escribía directo sobre el archivo: si el proceso se caía a
// media escritura quedaba cortado, al arrancar no se podía leer y se perdían
// companyId y webhookUrl de todas las cuentas. Además dos escrituras seguidas
// podían terminar en desorden y dejar la versión vieja.

/** Escribe a un archivo temporal y lo renombra: el archivo queda completo, viejo o nuevo. */
export async function writeFileAtomic(file, data) {
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    try {
        const fh = await fs.promises.open(tmp, 'w')
        try {
            await fh.writeFile(data, 'utf8')
            await fh.sync()
        } finally {
            await fh.close()
        }
        await fs.promises.rename(tmp, file)
    } catch (err) {
        await fs.promises.unlink(tmp).catch(() => {})
        throw err
    }
}

/**
 * Un guardado que nunca corre dos veces a la vez: si piden guardar mientras
 * se escribe, al terminar se escribe una vez más con los datos de ese momento.
 * save() devuelve una promesa que se cumple cuando lo pedido ya quedó en disco.
 */
export function createSerializedWriter(file, getData, { onError = () => {} } = {}) {
    let running = null
    let pending = false

    async function loop() {
        do {
            pending = false
            try {
                await writeFileAtomic(file, getData())
            } catch (err) {
                onError(err)
            }
        } while (pending)
        running = null
    }

    return function save() {
        if (running) {
            pending = true
            return running
        }
        running = loop()
        return running
    }
}

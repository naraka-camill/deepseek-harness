/** Pin the update session to one TLS public key without changing system trust or other Electron sessions. */

import { createHash, X509Certificate } from 'node:crypto'
import { session } from 'electron'

/** Electron session partition owned by electron-updater. */
const UPDATER_PARTITION = 'electron-updater'

/**
 * Trust the configured self-signed update certificate only in the updater's network session.
 * @param pin - SHA-256 hex digest of the certificate's SubjectPublicKeyInfo, or undefined to keep default verification.
 */
export function installUpdaterCertificatePin(pin: string | undefined): void {
  if (pin === undefined || pin === '') return
  const expected = pin.replaceAll(':', '').trim().toLowerCase()
  if (!/^[a-f0-9]{64}$/u.test(expected)) throw new Error('desktop update: certificate pin must be a SHA-256 digest')
  if (typeof session?.fromPartition !== 'function') return
  const updaterSession = session.fromPartition(UPDATER_PARTITION, { cache: false })
  updaterSession.setCertificateVerifyProc((request, callback) => {
    let matches = false
    try {
      const certificate = new X509Certificate(request.certificate.data)
      const spki = createHash('sha256')
        .update(certificate.publicKey.export({ type: 'spki', format: 'der' }))
        .digest('hex')
      matches = spki === expected
    } catch (error: unknown) {
      console.warn('desktop update: could not inspect the server certificate', error)
    }
    callback(matches ? 0 : -3)
  })
}

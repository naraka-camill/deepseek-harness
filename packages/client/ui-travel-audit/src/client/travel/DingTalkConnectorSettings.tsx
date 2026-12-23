/** Editable DingTalk application credentials: non-secret values are shown, secrets are write-only. */
import { useState, type ReactNode } from 'react'
import clsx from 'clsx'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { TravelConnectorStatusView, TravelDingTalkConnectorSettingsView } from '../../shared.ts'
import { TravelAuditApiError, removeTravelDingTalkConnector, saveTravelDingTalkConnector } from '../travel-api.ts'
import css from './TravelWorkbenchPage.module.css'

type Translator = PropsLocale<'travelAudit'>['t']

interface ConnectorFormState {
  label: string
  clientId: string
  clientSecret: string
  processCode: string
  corpId: string
}

const EMPTY_FORM: ConnectorFormState = { label: '', clientId: '', clientSecret: '', processCode: '', corpId: '' }

/** Props for the reusable DingTalk credential settings block. */
export interface DingTalkConnectorSettingsProps {
  readonly connectors: readonly TravelDingTalkConnectorSettingsView[]
  readonly t: Translator
  readonly onChanged: (status: TravelConnectorStatusView) => void
}

function failureCode(error: unknown): string {
  return error instanceof TravelAuditApiError ? error.code : 'unknown'
}

/**
 * Add, edit, or remove DingTalk companies while keeping each saved client secret write-only.
 * @param props - non-secret connector settings, translator, and refreshed-status callback.
 * @returns the credential list and editor shown in the queue and connector views.
 */
export function DingTalkConnectorSettings({ connectors, t, onChanged }: DingTalkConnectorSettingsProps): ReactNode {
  const [formOpen, setFormOpen] = useState(connectors.length === 0)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState<ConnectorFormState>(EMPTY_FORM)
  const [saving, setSaving] = useState(false)
  const [removingId, setRemovingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const beginAdd = (): void => {
    setEditingId(null); setForm(EMPTY_FORM); setFormOpen(true); setError(null)
  }
  const beginEdit = (connector: TravelDingTalkConnectorSettingsView): void => {
    setEditingId(connector.id)
    setForm({ label: connector.label, clientId: connector.clientId, clientSecret: '', processCode: connector.processCode, corpId: connector.corpId })
    setFormOpen(true); setError(null)
  }
  const closeForm = (): void => { setEditingId(null); setForm(EMPTY_FORM); setFormOpen(false); setError(null) }
  const canSave = form.label.trim() !== '' && form.clientId.trim() !== '' && form.processCode.trim() !== ''
    && (editingId !== null || form.clientSecret.trim() !== '')
  const updateForm = (key: keyof ConnectorFormState, value: string): void => {
    setForm(previous => ({ ...previous, [key]: value }))
  }

  const handleSave = async (): Promise<void> => {
    if (!canSave || saving) return
    setSaving(true); setError(null)
    try {
      const next = await saveTravelDingTalkConnector({
        id: editingId, label: form.label, clientId: form.clientId, clientSecret: form.clientSecret,
        processCode: form.processCode, corpId: form.corpId,
      })
      closeForm(); onChanged(next)
    } catch (saveError) {
      setError(failureCode(saveError))
    } finally { setSaving(false) }
  }

  const handleRemove = async (connectorId: string): Promise<void> => {
    if (removingId !== null || saving) return
    setRemovingId(connectorId); setError(null)
    try {
      const next = await removeTravelDingTalkConnector(connectorId)
      if (editingId === connectorId) closeForm()
      onChanged(next)
    } catch (removeError) {
      setError(failureCode(removeError))
    } finally { setRemovingId(null) }
  }

  return (
    <section className={css.connectorSettings} aria-label={t('connectors.settingsTitle')}>
      <div className={css.connectorSettingsHead}>
        <div>
          <h3 className={css.subTitle}>{t('connectors.settingsTitle')}</h3>
          <p className={css.meta}>{t('connectors.settingsHint')}</p>
        </div>
        {(connectors.length > 0 || !formOpen) && (
          <button type="button" className={css.actionButton} disabled={saving || removingId !== null} onClick={beginAdd}>
            {t('connectors.settingsAdd')}
          </button>
        )}
      </div>
      {connectors.length === 0 && <p className={css.note}>{t('connectors.noDingtalk')}</p>}
      {connectors.length > 0 && (
        <div className={css.connectorConfigList}>
          {connectors.map(connector => (
            <div key={connector.id} className={css.connectorConfigItem}>
              <div className={css.connectorConfigName}>
                <strong>{connector.label}</strong>
                <span className={css.meta}>{connector.clientId}</span>
              </div>
              <div className={css.connectorTools}>
                <button type="button" className={css.actionButton} disabled={saving || removingId !== null}
                  onClick={() => { beginEdit(connector) }}>
                  {t('connectors.settingsEdit')}
                </button>
                <button type="button" className={clsx(css.actionButton, css.dangerButton)} disabled={saving || removingId !== null}
                  onClick={() => { void handleRemove(connector.id) }}>
                  {removingId === connector.id ? t('connectors.settingsRemoving') : t('connectors.settingsRemove')}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      {error !== null && (
        <p className={css.connectorError} role="alert">
          <span>{t('connectors.settingsFailed')}</span> <code>{t('connectors.errorCode', { code: error })}</code>
        </p>
      )}
      {formOpen && (
        <form className={css.connectorForm} onSubmit={(event) => { event.preventDefault(); void handleSave() }}>
          <h4 className={css.subTitle}>{editingId === null ? t('connectors.settingsAdd') : t('connectors.settingsEditTitle')}</h4>
          <div className={css.formGrid}>
            <label className={css.field}>{t('connectors.settingsLabel')}
              <input value={form.label} maxLength={80} required autoComplete="off"
                onChange={(event) => { updateForm('label', event.currentTarget.value) }} />
            </label>
            <label className={css.field}>{t('connectors.settingsClientId')}
              <input value={form.clientId} maxLength={200} required autoComplete="off" spellCheck={false}
                onChange={(event) => { updateForm('clientId', event.currentTarget.value) }} />
            </label>
            <label className={css.field}>{t('connectors.settingsClientSecret')}
              <input type="password" value={form.clientSecret} maxLength={500} required={editingId === null} autoComplete="new-password"
                placeholder={editingId === null ? t('connectors.settingsSecretNew') : t('connectors.settingsSecretKeep')}
                onChange={(event) => { updateForm('clientSecret', event.currentTarget.value) }} />
            </label>
            <label className={css.field}>{t('connectors.settingsProcessCode')}
              <input value={form.processCode} maxLength={200} required autoComplete="off" spellCheck={false}
                onChange={(event) => { updateForm('processCode', event.currentTarget.value) }} />
            </label>
            <label className={css.field}>{t('connectors.settingsCorpId')}
              <input value={form.corpId} maxLength={200} autoComplete="off" spellCheck={false}
                onChange={(event) => { updateForm('corpId', event.currentTarget.value) }} />
            </label>
          </div>
          <div className={css.actionRow}>
            <button type="submit" className={css.actionButtonPrimary} disabled={!canSave || saving || removingId !== null}>
              {saving ? t('connectors.settingsSaving') : t('connectors.settingsSave')}
            </button>
            <button type="button" className={css.actionButton} disabled={saving || removingId !== null} onClick={closeForm}>
              {t('common.cancel')}
            </button>
          </div>
        </form>
      )}
    </section>
  )
}

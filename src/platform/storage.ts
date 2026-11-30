import { openDB, type IDBPDatabase } from 'idb'
import type { BudjData, ThemeSetting } from '../shared/types'
import { migrate } from '../shared/migrate'
import { todayISO } from '../data/dates'

export interface StorageStatus {
  persisted: boolean
  installed: boolean
  usage?: number
  quota?: number
}

export interface BudjPlatform {
  loadData(): Promise<BudjData | null>
  saveData(data: BudjData): Promise<void>
  /** Takes the data so the file leaves in the same tick as the click (iOS share sheet). */
  exportData(data: BudjData): Promise<{ ok: boolean; filename?: string }>
  importData(): Promise<BudjData | null>
  /** Delivers any file through the share sheet or a download (CSV export). */
  exportFile(file: File): Promise<boolean>
  /**
   * Keeps `data` aside before an import, a reset or a restore replaces it.
   * Unlike data-bak, this copy is never rotated: it stays until the next replacement.
   */
  keepPrevious(data: BudjData, reason: PreviousReason): Promise<void>
  /** The copy kept by keepPrevious, if any. */
  getPrevious(): Promise<PreviousData | null>
  getTheme(): Promise<ThemeSetting>
  setTheme(theme: ThemeSetting): Promise<void>
  getStorageStatus(): Promise<StorageStatus>
  requestPersistence(): Promise<boolean>
  /** True when no export for 30 days and the reminder was not hidden in that time. */
  getExportReminder(): Promise<boolean>
  dismissExportReminder(): Promise<void>
  getSeenReminders(): Promise<Record<string, string>>
  markReminderSeen(kind: string, day: string): Promise<void>
  /** True when the last loadData() fell back on data-bak. */
  restoredFromBackup(): boolean
  /** Calls back when another tab or window saved. Returns the unsubscribe function. */
  onExternalChange(callback: () => void): () => void
}

/** What replaced the data kept in data-previous. */
export type PreviousReason = 'import' | 'reset' | 'restore'

export interface PreviousData {
  data: BudjData
  /** ISO 8601, when it was set aside. */
  at: string
  reason: PreviousReason
}

/** IndexedDB cannot be opened or written to. */
export class StorageUnavailableError extends Error {}
/** The base holds data, but neither data nor data-bak is valid. A copy was kept. */
export class StorageCorruptError extends Error {}
/** The chosen file is not a Budj backup. */
export class InvalidImportError extends Error {}

interface Meta {
  createdAt: string
  lastBackupAt?: string
  lastExportAt?: string
  exportReminderHiddenAt?: string
  /** Last day each in-app reminder was shown (v3 §5.3). */
  lastSeenReminders?: Record<string, string>
  /** When and why data-previous was written. */
  previousAt?: string
  previousReason?: PreviousReason
}

const DB_NAME = 'budj'
const STORE = 'kv'
const PREVIOUS = 'data-previous'
const CHANNEL = 'budj'
const CORRUPT_PREFIX = 'data-corrupt-'
const DAY_MS = 24 * 60 * 60 * 1000
const BACKUP_MAX_AGE_MS = DAY_MS
const EXPORT_REMINDER_MS = 30 * DAY_MS

function pickJsonFile(): Promise<string | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'application/json,.json'
    input.addEventListener('cancel', () => resolve(null))
    input.addEventListener('change', () => {
      const file = input.files?.[0]
      resolve(file ? file.text() : null)
    })
    input.click()
  })
}

/** Share sheet when the browser has one (iOS: Fichiers, AirDrop…), else a download. */
async function deliverBackup(file: File): Promise<boolean> {
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] })
      return true
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return false
    }
  }
  const url = URL.createObjectURL(file)
  const link = document.createElement('a')
  link.href = url
  link.download = file.name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
  return true
}

function isInstalled(): boolean {
  if (typeof window === 'undefined') return false
  const iosStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true
  return iosStandalone || window.matchMedia('(display-mode: standalone)').matches
}

function parseBackup(text: string): BudjData {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new InvalidImportError('Not JSON')
  }
  const data = migrate(value)
  if (!data) throw new InvalidImportError('Not a Budj backup')
  return data
}

export function createPlatform(pickFile = pickJsonFile, deliverFile = deliverBackup): BudjPlatform {
  const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL)
  let connection: Promise<IDBPDatabase> | null = null
  let restored = false

  const open = async (): Promise<IDBPDatabase> => {
    try {
      connection ??= openDB(DB_NAME, 1, {
        upgrade: (db) => void db.createObjectStore(STORE),
        // The browser can close the connection at any time: reopen on the next call.
        terminated: () => {
          connection = null
        }
      })
      return await connection
    } catch (error) {
      connection = null
      throw new StorageUnavailableError(String(error))
    }
  }

  const write = async (key: string, value: unknown): Promise<void> => {
    const db = await open()
    const tx = db.transaction(STORE, 'readwrite', { durability: 'strict' })
    await Promise.all([tx.store.put(value, key), tx.done])
  }

  /** Read and write in one transaction: two updates at once cannot drop each other's field. */
  const updateMeta = async (
    changes: Partial<Meta> | ((meta: Meta | undefined) => Partial<Meta>),
    extra?: { key: string; value: unknown }
  ): Promise<void> => {
    const db = await open()
    const tx = db.transaction(STORE, 'readwrite', { durability: 'strict' })
    const meta = (await tx.store.get('meta')) as Meta | undefined
    const patch = typeof changes === 'function' ? changes(meta) : changes
    if (extra) await tx.store.put(extra.value, extra.key)
    await tx.store.put({ ...meta, ...patch }, 'meta')
    await tx.done
  }

  const load = async (): Promise<BudjData | null> => {
    const db = await open()
    const tx = db.transaction(STORE, 'readwrite', { durability: 'strict' })
    const kv = tx.store
    const [rawData, rawBackup, storedMeta] = await Promise.all([
      kv.get('data'),
      kv.get('data-bak'),
      kv.get('meta') as Promise<Meta | undefined>
    ])
    const now = new Date()
    const meta: Meta = storedMeta ?? { createdAt: now.toISOString() }
    const data = migrate(rawData)
    const backup = migrate(rawBackup)

    const keepCorruptCopy = async (value: unknown): Promise<void> => {
      const serialized = JSON.stringify(value)
      const keys = await kv.getAllKeys()
      for (const key of keys) {
        if (!String(key).startsWith(CORRUPT_PREFIX)) continue
        if (JSON.stringify(await kv.get(key)) === serialized) return
      }
      await kv.put(value, `${CORRUPT_PREFIX}${now.toISOString()}`)
    }

    let result: BudjData | null = null
    let corrupt = false
    restored = false

    if (data) {
      if (data !== rawData) await kv.put(data, 'data')
      const backupAge = meta.lastBackupAt
        ? now.getTime() - new Date(meta.lastBackupAt).getTime()
        : Infinity
      if (!backup || backupAge > BACKUP_MAX_AGE_MS) {
        await kv.put(data, 'data-bak')
        meta.lastBackupAt = now.toISOString()
      }
      result = data
    } else if (backup) {
      if (rawData !== undefined) await keepCorruptCopy(rawData)
      await kv.put(backup, 'data')
      restored = true
      result = backup
    } else if (rawData !== undefined || rawBackup !== undefined) {
      await keepCorruptCopy(rawData ?? rawBackup)
      corrupt = true
    }

    await kv.put(meta, 'meta')
    await tx.done
    if (corrupt) throw new StorageCorruptError('data and data-bak are both invalid')
    return result
  }

  return {
    async loadData() {
      try {
        return await load()
      } catch (error) {
        if (error instanceof StorageCorruptError) throw error
        throw new StorageUnavailableError(String(error))
      }
    },

    async saveData(data) {
      try {
        await write('data', data)
      } catch (error) {
        throw new StorageUnavailableError(String(error))
      }
      channel?.postMessage('changed')
    },

    async exportData(data) {
      const filename = `budj-sauvegarde-${todayISO()}.json`
      const file = new File([JSON.stringify(data, null, 2)], filename, {
        type: 'application/json'
      })
      const ok = await deliverFile(file)
      if (ok) await updateMeta({ lastExportAt: new Date().toISOString() })
      return { ok, filename }
    },

    // Only reads the file: the current data are kept aside (keepPrevious) once
    // the user confirms, not when a file is merely previewed.
    async importData() {
      const text = await pickFile()
      if (text === null) return null
      return parseBackup(text)
    },

    async exportFile(file) {
      const ok = await deliverFile(file)
      if (ok) await updateMeta({ lastExportAt: new Date().toISOString() })
      return ok
    },

    async keepPrevious(data, reason) {
      await updateMeta(
        { previousAt: new Date().toISOString(), previousReason: reason },
        { key: PREVIOUS, value: data }
      )
    },

    async getPrevious() {
      const db = await open()
      const tx = db.transaction(STORE, 'readonly')
      const [raw, meta] = await Promise.all([
        tx.store.get(PREVIOUS),
        tx.store.get('meta') as Promise<Meta | undefined>
      ])
      const data = migrate(raw)
      if (!data || !meta?.previousAt || !meta.previousReason) return null
      return { data, at: meta.previousAt, reason: meta.previousReason }
    },

    async getTheme() {
      const db = await open()
      const settings = await db.get(STORE, 'settings')
      return settings?.theme ?? 'system'
    },

    async setTheme(theme) {
      await write('settings', { theme })
    },

    async getStorageStatus() {
      const storage = typeof navigator === 'undefined' ? undefined : navigator.storage
      const [persisted, estimate] = await Promise.all([storage?.persisted?.(), storage?.estimate?.()])
      return {
        persisted: persisted ?? false,
        installed: isInstalled(),
        usage: estimate?.usage,
        quota: estimate?.quota
      }
    },

    async requestPersistence() {
      const storage = typeof navigator === 'undefined' ? undefined : navigator.storage
      if (!storage?.persist) return false
      if (await storage.persisted()) return true
      return storage.persist()
    },

    async getExportReminder() {
      const db = await open()
      const meta: Meta | undefined = await db.get(STORE, 'meta')
      const older = (date?: string): boolean =>
        !date || Date.now() - new Date(date).getTime() > EXPORT_REMINDER_MS
      return older(meta?.lastExportAt) && older(meta?.exportReminderHiddenAt)
    },

    async dismissExportReminder() {
      await updateMeta({ exportReminderHiddenAt: new Date().toISOString() })
    },

    async getSeenReminders() {
      const db = await open()
      const meta: Meta | undefined = await db.get(STORE, 'meta')
      return meta?.lastSeenReminders ?? {}
    },

    async markReminderSeen(kind, day) {
      await updateMeta((meta) => ({
        lastSeenReminders: { ...meta?.lastSeenReminders, [kind]: day }
      }))
    },

    restoredFromBackup: () => restored,

    onExternalChange(callback) {
      if (!channel) return () => undefined
      channel.addEventListener('message', callback)
      return () => channel.removeEventListener('message', callback)
    }
  }
}

export const platform = createPlatform()

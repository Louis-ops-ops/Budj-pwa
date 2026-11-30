import type { BudjData } from '../shared/types'
import { flushSave, useBudj } from '../data/store'
import { useUi } from '../ui/uiStore'
import { InvalidImportError, platform, type PreviousReason } from './storage'

/** Called straight from the click: iOS refuses the share sheet after an async wait. */
export async function exportBackup(): Promise<boolean> {
  const { toast } = useUi.getState()
  try {
    const { ok } = await platform.exportData(useBudj.getState().data)
    if (ok) toast('Sauvegarde exportée')
    return ok
  } catch {
    toast('Export impossible')
    return false
  }
}

/**
 * Sets the current data aside (data-previous) before they are replaced, so
 * Réglages can bring them back. False if the copy could not be written: the
 * replacement must not happen then.
 */
async function keepCurrent(reason: PreviousReason): Promise<boolean> {
  const current = useBudj.getState().data
  // Nothing worth keeping (setup not done, or the data were unreadable).
  if (!current.onboardingDone) return true
  try {
    await flushSave()
    await platform.keepPrevious(current, reason)
    return true
  } catch {
    useUi.getState().toast('Impossible de garder une copie : rien n’a été remplacé')
    return false
  }
}

/** Replaces all the data with an imported backup, the current ones kept aside. */
export async function replaceWithImport(data: BudjData): Promise<boolean> {
  if (!(await keepCurrent('import'))) return false
  useBudj.getState().replaceData(data)
  useUi.getState().toast('Données importées')
  return true
}

/** Réglages › Réinitialiser: empties the app, the current data kept aside. */
export async function resetAll(): Promise<boolean> {
  if (!(await keepCurrent('reset'))) return false
  useBudj.getState().resetApp()
  useUi.getState().toast('Budj a été réinitialisé')
  return true
}

/** Brings back the data kept aside; the current ones take their place (undoable). */
export async function restorePrevious(): Promise<void> {
  const { toast } = useUi.getState()
  try {
    const previous = await platform.getPrevious()
    if (!previous) {
      toast('Aucune copie à restaurer')
      return
    }
    if (!(await keepCurrent('restore'))) return
    useBudj.getState().replaceData(previous.data)
    toast('Données restaurées')
  } catch {
    toast('Restauration impossible')
  }
}

/** Picks a file, validates it, then replaces the data once confirmed. */
export async function importBackup({ confirm = true } = {}): Promise<void> {
  const { openDialog, toast } = useUi.getState()
  try {
    const data = await platform.importData()
    if (!data) return
    const replace = (): void => void replaceWithImport(data)
    if (!confirm) {
      replace()
      return
    }
    openDialog({
      kind: 'confirm',
      title: 'Importer cette sauvegarde ?',
      message: 'Cela remplacera toutes tes données actuelles.',
      confirmLabel: 'Remplacer mes données',
      onConfirm: replace
    })
  } catch (error) {
    toast(
      error instanceof InvalidImportError
        ? 'Ce fichier n’est pas une sauvegarde Budj valide'
        : 'Import impossible'
    )
  }
}

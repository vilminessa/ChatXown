import { ipcMain } from 'electron'
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import { getOverlay } from './windows'

/** Minimal shape shared by `ipcMain.handle` and `ipcMain.on` events. */
type IpcSenderEvent = Pick<IpcMainInvokeEvent | IpcMainEvent, 'senderFrame'>

/**
 * Accept messages only from the overlay window's top frame.
 * Subframes (if any ever appear) and other webContents are rejected.
 */
export function isTrustedSender(event: IpcSenderEvent): boolean {
  const overlay = getOverlay()
  if (!overlay || overlay.isDestroyed()) return false
  const frame = event.senderFrame
  if (!frame) return false
  const mainFrame = overlay.webContents.mainFrame
  // Wrapper identity is not guaranteed across Electron versions; the frame tree
  // node id is stable and unique per frame, so it identifies the same frame too.
  return frame === mainFrame || frame.frameTreeNodeId === mainFrame.frameTreeNodeId
}

/** `ipcMain.handle` with a sender check: untrusted calls are rejected with an error. */
export function handleIpc<Args extends unknown[], R>(
  channel: string,
  listener: (event: IpcMainInvokeEvent, ...args: Args) => R
): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedSender(event)) {
      throw new Error(`IPC "${channel}": недоверенный отправитель`)
    }
    return listener(event, ...(args as Args))
  })
}

/** `ipcMain.on` with a sender check: untrusted messages are silently dropped. */
export function onIpc<Args extends unknown[]>(
  channel: string,
  listener: (event: IpcMainEvent, ...args: Args) => void
): void {
  ipcMain.on(channel, (event, ...args) => {
    if (!isTrustedSender(event)) return
    listener(event, ...(args as Args))
  })
}

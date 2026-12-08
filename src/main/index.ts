import { app, BrowserWindow, screen, session, shell } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { initEmoteCache } from './chat/emotes'
import { ChatManager } from './chat/manager'
import { registerHotkeys, unregisterHotkeys } from './hotkeys'
import { isAllowedExternalUrl, registerIpc } from './ipc'
import { IPC } from '../shared/ipc'
import type { AppConfig } from '../shared/types'
import { runUiProbe } from './probe'
import { store } from './store'
import { createTray, destroyTray, refreshTray } from './tray'
import { auth } from './twitch/auth'
import {
  applyOverlayConfig,
  createOverlay,
  getOverlay,
  interactionSnapshot,
  markQuitting,
  overlayAction,
  setInteractive,
  syncDisplays,
  toggleClickThrough,
  toggleOverlayVisible,
  togglePanel
} from './windows'

const singleInstance = app.requestSingleInstanceLock()
if (!singleInstance) {
  app.quit()
}

let manager: ChatManager | null = null
let lastSourcesSignature = ''

/**
 * The only place the overlay may navigate to: the dev server when it is running,
 * otherwise the packaged renderer bundle. Anything else would keep the preload
 * bridge alive on a foreign page.
 */
const RENDERER_BASE_URL = (() => {
  const dev = process.env['ELECTRON_RENDERER_URL']
  const base = dev ?? pathToFileURL(join(__dirname, '../renderer')).href
  return `${base.replace(/\/+$/, '')}/`
})()

function isAllowedNavigation(url: string): boolean {
  return url.startsWith(RENDERER_BASE_URL)
}

function broadcast(channel: string, payload?: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload)
  }
}

function start(): void {
  // The overlay is a local UI and needs no web permissions: deny every request and check.
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  session.defaultSession.setPermissionCheckHandler(() => false)

  store.init()
  initEmoteCache(join(app.getPath('userData'), 'emotes-cache.json'))
  auth.init(join(app.getPath('userData'), 'auth.json'))

  createOverlay()
  // Bind to the saved monitor (falling back to the primary one) and publish the list.
  syncDisplays()

  manager = new ChatManager({
    onEvent: (event) => {
      if (process.env['CHATXOWN_DEBUG']) {
        const emotes = event.fragments.filter((f) => f.type === 'emote').length
        console.log(
          `[event] #${event.channel} ${event.author.displayName}: ${event.text.slice(0, 80)}` +
            ` [frags=${event.fragments.length} emotes=${emotes}]`
        )
      }
      broadcast(IPC.chatEvent, event)
    },
    onClear: (payload) => broadcast(IPC.chatClear, payload),
    onStatus: (statuses) => {
      if (process.env['CHATXOWN_DEBUG']) {
        console.log('[status]', statuses.map((s) => `${s.channel}:${s.state}`).join(', '))
      }
      broadcast(IPC.chatStatus, statuses)
    }
  })

  const config = store.get()
  lastSourcesSignature = JSON.stringify(config.sources)
  manager.setSources(config.sources)
  applyOverlayConfig()
  let lastClickThrough = config.overlay.clickThrough

  store.on('change', (next: AppConfig) => {
    const signature = JSON.stringify(next.sources)
    if (signature !== lastSourcesSignature) {
      lastSourcesSignature = signature
      manager?.setSources(next.sources)
    }
    applyOverlayConfig()
    // Rebinding may have reset a display selection that no longer exists; report the final state.
    const current = store.get()
    broadcast(IPC.configChanged, current)
    if (current.overlay.clickThrough !== lastClickThrough) {
      lastClickThrough = current.overlay.clickThrough
      broadcast(IPC.overlayCapture, { clickThrough: current.overlay.clickThrough })
    }
    refreshTray()
  })

  registerIpc({
    getStatuses: () => manager?.getStatuses() ?? [],
    overlayAction,
    setInteractive,
    broadcast
  })

  createTray()
  registerHotkeys({ toggleClickThrough, toggleVisible: toggleOverlayVisible, togglePanel })

  const onDisplaysChanged = (): void => {
    syncDisplays()
    // The selection may have fallen back; refresh the selector in the settings panel.
    broadcast(IPC.configChanged, store.get())
  }
  screen.on('display-added', onDisplaysChanged)
  screen.on('display-removed', onDisplaysChanged)
  screen.on('display-metrics-changed', onDisplaysChanged)

  if (process.env['CHATXOWN_DEMO']) {
    void import('./demo').then(({ startDemo }) =>
      startDemo(
        (event) => broadcast(IPC.chatEvent, event),
        () => store.get().sources
      )
    )
  }

  const probeFile = process.env['CHATXOWN_PROBE']
  const probeWindow = getOverlay()
  if (probeFile && probeWindow) {
    runUiProbe({
      win: probeWindow,
      file: probeFile,
      overlay: () => store.get().overlay,
      configVersion: () => store.get().version,
      sources: () => store.get().sources.map((source) => source.channel),
      statuses: () => manager?.getStatuses() ?? [],
      action: overlayAction,
      interaction: interactionSnapshot,
      setChat: (rect) => store.patch({ overlay: { chat: rect } }),
      setPoll: (enabled) => store.patch({ overlay: { pollCursor: enabled } }),
      setDisplay: (displayId) => store.patch({ overlay: { displayId } })
    })
  }

  const captureFile = process.env['CHATXOWN_CAPTURE']
  if (captureFile) {
    setTimeout(() => {
      void (async () => {
        try {
          const { writeFileSync } = await import('node:fs')
          const windows = BrowserWindow.getAllWindows()
          for (let i = 0; i < windows.length; i += 1) {
            const win = windows[i]
            const file = windows.length === 1 ? captureFile : captureFile.replace(/\.png$/, `-${i}.png`)
            const image = await win.webContents.capturePage()
            writeFileSync(file, image.toPNG())
            const text = await win.webContents
              .executeJavaScript('document.body.innerText')
              .catch(() => '')
            console.log(`[capture] ${win.getTitle()} -> ${file}`)
            console.log(`[dom:${win.getTitle()}]\n${text}`)
          }
        } catch (error) {
          console.error('[capture] failed', error)
        }
      })()
    }, 9000)
  }
}

app.whenReady().then(() => {
  start()
})

app.on('second-instance', () => {
  overlayAction('show')
  togglePanel()
})

app.on('window-all-closed', () => {
  // Keep running in the tray.
})

app.on('before-quit', () => {
  markQuitting()
  store.writeNow()
  manager?.stop()
  unregisterHotkeys()
  destroyTray()
})

app.on('web-contents-created', (_event, contents) => {
  if (process.env['CHATXOWN_DEBUG']) {
    contents.on('console-message', (details) => {
      console.log(`[renderer:${details.level}] ${details.message}`)
    })
  }

  // Keep the preload bridge off foreign pages: only the app's own renderer may load.
  contents.on('will-navigate', (event) => {
    if (isAllowedNavigation(event.url)) return
    if (process.env['CHATXOWN_DEBUG']) console.log(`[security] blocked navigation: ${event.url}`)
    event.preventDefault()
  })

  // Subframes are never part of the overlay; block every non-main-frame navigation.
  contents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame && isAllowedNavigation(event.url)) return
    if (process.env['CHATXOWN_DEBUG']) {
      console.log(`[security] blocked frame navigation (main=${event.isMainFrame}): ${event.url}`)
    }
    event.preventDefault()
  })

  contents.setWindowOpenHandler(({ url }) => {
    // Never create new windows; only allowlisted Twitch https links go to the browser.
    if (isAllowedExternalUrl(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createOverlay()
})

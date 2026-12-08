# Аудит безопасности ChatXown

- Ревизия: `eb42844` (ветка аудита `feat/wt-security`)
- Дата: 2026-12-08
- Область: main-процесс, preload, IPC, хранение токенов, CSP/renderer, внешние URL, загрузка `youtube.mjs`, зависимости.
- Метод: статический анализ исходников + `npm audit` (полный и `--omit=dev`). GUI-пробы, `npm run dev` и `npm run dist` не запускались.

## Краткое резюме

Базовая модель безопасности Electron настроена правильно: `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, узкий preload-мост, токены Twitch не попадают в renderer, в UI нет `innerHTML`/`dangerouslySetInnerHTML`. Продакшн-зависимости (`ws`, `youtubei.js`) по `npm audit` чистые.

Основные пробелы — не в конфигурации окна, а в **границе доверия между renderer и main**: IPC-каналы не проверяют отправителя, окно не блокирует навигацию (preload-мост останется активным на любой странице, загруженной в окно), продакшн-CSP шире, чем нужно, а токены Twitch могут сохраняться в открытом виде с правами файла по умолчанию.

Итог: **13 находок** — 0 critical, 0 high, 4 medium, 7 low, 2 info. High/critical не присвоены, потому что найденные слабости требуют цепочки с инъекцией контента или действием пользователя; при появлении любого HTML-инъекшена находка M1+M2 сразу становится high.

## Находки

| # | Риск | Severity | Доказательство (file:line) | Рекомендация |
|---|------|----------|----------------------------|--------------|
| M1 | Нет обработчика `will-navigate`/`will-frame-navigate`: при навигации окна preload-мост `window.chatxown` остаётся активным на чужой странице | medium | `src/main/index.ts:176-186`, `src/main/windows.ts:207-214`, `src/preload/index.ts:83` | Блокировать любую навигацию, кроме dev-URL/`file://` своего бандла; см. патч ниже |
| M2 | IPC-обработчики не проверяют отправителя (`event.senderFrame`); доверяют любому содержимому, у которого есть preload | medium | `src/main/ipc.ts:31-160` | Проверять `event.senderFrame === overlay.webContents.mainFrame` (обёртка `handle`), см. патч ниже |
| M3 | Продакшн-CSP: `script-src 'unsafe-inline'`, `connect-src ws: http://localhost:*` | medium | `src/renderer/overlay/index.html:5-8` | Строгая prod-CSP, dev-ослабления только для dev-сервера; добавить `object-src 'none'; base-uri 'none'; frame-src 'none'; form-action 'none'` |
| M4 | Twitch-токены: fallback на base64-открытый текст, если `safeStorage` недоступен; файл пишется с правами по умолчанию | medium | `src/main/twitch/auth.ts:49-60`, `src/main/twitch/auth.ts:63-85` | Не сохранять в plaintext; `mode: 0o600`; атомарная запись; проверять `getSelectedStorageBackend()` на Linux |
| L1 | `openExternal` принимает любой `http(s)`-URL от renderer; то же в `setWindowOpenHandler` | low | `src/main/ipc.ts:125-127`, `src/main/index.ts:182-185` | Allowlist хостов (Twitch) или запоминать конкретный `verificationUri`, выданный main |
| L2 | `configPatch` делает глубокий merge произвольного объекта (`__proto__`, `constructor`, ...); защита — только последующий `sanitizeConfig` | low | `src/main/store.ts:160-172`, `src/main/ipc.ts:34` | Отбрасывать `__proto__`/`constructor`/`prototype`; валидировать схемой (zod) до merge |
| L3 | `chatSet` принимает rect с произвольными `width/height` (только минимум); rect больше экрана делает `insideZone` всегда истинным и захватывает весь экран | low | `src/main/store.ts:115-134`, `src/main/ipc.ts:121-123`, `src/main/windows.ts:106-120` | Клампить rect к `screen.getPrimaryDisplay().workArea` в main-процессе |
| L4 | `modAction`: `action` не валидируется; неизвестное значение проваливается в ветку бана (`POST /moderation/bans`) | low | `src/main/ipc.ts:158-160`, `src/main/twitch/moderation.ts:39-69` | Проверять enum `delete/timeout/ban/unban`; валидировать `sourceId`, `messageId`, `userId`; rate limit |
| L5 | Не заданы `setPermissionRequestHandler`/`setPermissionCheckHandler` — Electron по умолчанию одобряет запросы разрешений | low | `src/main/windows.ts:207-214` (нет ни одного вызова в `src`) | Запрещать все разрешения (`callback(false)`) для сессии оверлея |
| L6 | Не настроены Electron fuses (RunAsNode, NODE_OPTIONS, inspect args, asar integrity) и нет подписи кода; `devTools` в проде не отключён | low | `electron-builder.yml:25-33`, `package.json:31` | Включить fuses через `electronFuses`, подписывать exe, `devTools: false` в packaged-сборке |
| L7 | `resources/youtube.mjs` грузится через скрытый `import()` из `process.resourcesPath` без проверки целостности; сторонний парсер обрабатывает недоверенные данные в main-процессе с полными правами | low | `src/main/chat/youtube/runtime.ts:18-31`, `electron-builder.yml:17-23`, `scripts/bundle-youtube.mjs:8-21` | Проверять хэш/подпись бандла или грузить из asar; обновлять `youtubei.js`; считать его недоверенным кодом |
| I1 | `npm audit`: 13 уязвимостей только в dev-зависимостях (1 critical `cross-spawn`, 1 high `tar`, остальные moderate); prod — 0 | info | `package.json:25-38`; вывод `npm audit` | Обновлять `electron-builder`/транзитивные пакеты; на рантайм не влияет |
| I2 | Внешние изображения чата (`img-src https:`) грузятся с CDN Twitch/YouTube/BTTV/FFZ/7TV — утечка IP/факта просмотра третьим сторонам | info | `index.html:7`, `src/main/chat/emotes.ts:49-103`, `src/main/chat/twitch/parser.ts:89-95` | Ожидаемо для оверлея; при желании проксировать/кэшировать изображения локально |

## Детали важных находок

### M1. Навигация окна не блокируется, preload остаётся на чужой странице

`web-contents-created` обрабатывает только открытие новых окон; переход в том же окне ничем не ограничен:

```ts
// src/main/index.ts:176-186
app.on('web-contents-created', (_event, contents) => {
  ...
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
})
```

Preload выполняется при каждой навигации `webContents`, поэтому после перехода (drag&drop ссылки в окно, будущая XSS, ошибочный `location.href`) сторонняя страница получит `window.chatxown` со всеми IPC-методами (конфиг, модерация, `openExternal`, скрытие/закрытие оверлея). `contextIsolation`/`sandbox` от этого не защищают.

Предлагаемый патч (текстом, не применён):

```ts
// src/main/index.ts, внутри web-contents-created
const isAllowed = (url: string): boolean => {
  const dev = process.env['ELECTRON_RENDERER_URL']
  return dev ? url.startsWith(`${dev}/`) : url.startsWith('file://')
}
contents.on('will-navigate', (event, url) => {
  if (!isAllowed(url)) event.preventDefault()
})
contents.on('will-frame-navigate', (details) => {
  if (!details.isMainFrame) details.event.preventDefault()
})
```

### M2. IPC не проверяет отправителя

Все каналы (`config:get/patch`, `sources:*`, `overlay:*`, `auth:*`, `mod:action`, `app:open-external`) принимают вызов от любого содержимого с preload. Вместе с M1 это даёт полный API чужой странице.

```ts
// src/main/ipc.ts:34 (пример)
ipcMain.handle(IPC.configPatch, (_event, patch: unknown): AppConfig => store.patch(patch))
```

Предлагаемый патч:

```ts
// src/main/ipc.ts
import { getOverlay } from './windows'

function assertTrusted(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): void {
  const frame = event.senderFrame
  const expected = getOverlay()?.webContents.mainFrame
  if (!frame || !expected || frame !== expected) throw new Error('untrusted IPC sender')
}

const handle = (channel: string, fn: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => any) =>
  ipcMain.handle(channel, (event, ...args) => {
    assertTrusted(event)
    return fn(event, ...args)
  })
```

и заменить `ipcMain.handle(` / `ipcMain.on(` на обёртку `handle(`.

### M3. CSP для продакшна шире необходимого

```html
<!-- src/renderer/overlay/index.html:5-8 -->
<meta http-equiv="Content-Security-Policy"
  content="default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' ws: http://localhost:*" />
```

`'unsafe-inline'` в `script-src` обнуляет основную защиту от XSS; `ws:` и `http://localhost:*` в собранном приложении не нужны (это только Vite HMR) и дают канал эксфильтрации и доступ к локальным HTTP-сервисам. `img-src https:` и `style-src 'unsafe-inline'` выглядят оправданными для эмоутов/инлайн-стилей React.

Предлагаемый prod-вариант:

```
default-src 'none';
script-src 'self';
style-src 'self' 'unsafe-inline';
img-src 'self' data: https:;
connect-src 'self';
base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'
```

dev-ослабления (`ws:`, `http://localhost:*`, `'unsafe-inline'` для React Refresh) лучше подставлять плагином `transformIndexHtml` только в dev-режиме.

### M4. Хранение Twitch-токенов

```ts
// src/main/twitch/auth.ts:71-81
const enc = safeStorage.isEncryptionAvailable()
mkdirSync(dirname(this.file), { recursive: true })
writeFileSync(
  this.file,
  JSON.stringify({
    enc,
    data: enc ? safeStorage.encryptString(json).toString('base64')
              : Buffer.from(json).toString('base64')
  })
)
```

Проблемы: (1) при недоступном `safeStorage` refresh/access-токены лежат в base64 — это не шифрование; на Linux это реально при отсутствии keyring (а backend `basic_text` даёт лишь обфускацию); (2) `writeFileSync` без `mode` на POSIX создаёт файл `0644` — refresh-токен читается другими пользователями машины. На Windows `safeStorage` использует DPAPI, и основной риск там ниже.

Предлагаемый патч:

```ts
const enc = safeStorage.isEncryptionAvailable()
if (!enc) {
  console.warn('[auth] safeStorage недоступен: токены не сохраняются на диск')
  return
}
const tmp = `${this.file}.tmp`
writeFileSync(tmp, JSON.stringify({ enc: true, data: safeStorage.encryptString(json).toString('base64') }), {
  mode: 0o600
})
renameSync(tmp, this.file)
```

Дополнительно на Linux проверять `safeStorage.getSelectedStorageBackend() !== 'basic_text'` и предупреждать пользователя.

### L4. Неизвестное действие модерации превращается в бан

```ts
// src/main/twitch/moderation.ts:39-69
if (request.action === 'delete') { ... }
if (!request.userId) return { ok: false, error: 'Не передан id пользователя' }
if (request.action === 'unban') { ... }
const data: Record<string, unknown> = { user_id: request.userId }
...
await helix.request<void>('POST', '/moderation/bans', { ... }, { data })
```

При `action`, отличном от `delete/timeout/ban/unban` (например, из-за бага renderer или скомпрометированного renderer), выполняется именно бан. Рекомендация:

```ts
const ACTIONS = new Set(['delete', 'timeout', 'ban', 'unban'])
if (!ACTIONS.has(request?.action)) return { ok: false, error: 'Неизвестное действие' }
```

## Что уже сделано хорошо

- `webPreferences`: `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, явный preload; `webSecurity`/`allowRunningInsecureContent` не ослаблены (`src/main/windows.ts:207-214`).
- Preload отдаёт только функции через `contextBridge`, без сырого `ipcRenderer`, `require` или Node-объектов (`src/preload/index.ts:35-83`).
- Токены Twitch хранятся в main-процессе; renderer видит только `AuthStatus` (login, userId, scopes), но не сами токены (`src/main/twitch/auth.ts:89-97`).
- При наличии `safeStorage` токены шифруются, а не пишутся открытым текстом (`src/main/twitch/auth.ts:71-81`).
- UI рендерит непроверенный текст чата через React-экранирование; нет `dangerouslySetInnerHTML`/`innerHTML`/`eval` в renderer (grep по `src`).
- `setWindowOpenHandler` запрещает новые окна и уводит http(s)-ссылки в системный браузер (`src/main/index.ts:182-185`).
- CSP присутствует, `default-src 'self'`; окно не грузит удалённый контент (только локальный бандл или dev-сервер).
- Одиночный экземпляр приложения (`requestSingleInstanceLock`), `asar` включён, `files` ограничен `out/**`, тяжёлые зависимости исключены из пакета (`electron-builder.yml:9-23`).
- Нет закоммиченных секретов/`.env`; `.gitignore` закрывает сборки и логи.
- Twitch IRC-подключение анонимное, по `wss://`; модерация идёт через фиксированный `https://api.twitch.tv/helix` без SSRF-вектора (`src/main/chat/twitch/client.ts:11`, `src/main/twitch/helix.ts:32`).
- CI имеет минимальные права (`contents: read`), release запускается только по тегу (`permissions: contents: write`) (`.github/workflows/*.yml`).

## Приложение: зависимости

`npm audit --omit=dev`:

```
found 0 vulnerabilities
```

Полный `npm audit` (dev/build-цепочка, не попадает в приложение): 13 уязвимостей — 1 critical (`cross-spawn` через `electron-builder`), 1 high (`tar`), 11 moderate (`glob`, `minimatch`, `rimraf`, `temp`, `@electron/asar`, `@electron/universal`, `app-builder-lib`, `dmg-builder`, `electron-winstaller`, `electron-builder-squirrel-windows`). Исправления требуют обновления `electron-builder` (часть — через `--force`/breaking change).

## Ограничения аудита

- Не выполнялись динамические проверки (GUI, эксплуатация, fuzzing IPC).
- Не анализировался бинарный код Electron/Chromium и содержимое сгенерированного `out/youtube.mjs` (он собирается из `node_modules/youtubei.js` при `npm run dist` и в репозитории отсутствует).
- Оценка severity учитывает, что приложение — локальный оверлей без загрузки удалённого контента; при появлении любого HTML-инъекшена или ссылки, открываемой внутри окна, M1/M2 становятся high.

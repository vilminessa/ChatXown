import type { ModRequest, ModResult } from '../../shared/types'
import { store } from '../store'
import { auth } from './auth'
import { Helix } from './helix'
import { moderate } from './moderation-core'

export const helix = new Helix(auth, () => store.get().twitch.clientId)

export function performModeration(request: ModRequest): Promise<ModResult> {
  return moderate(request, { auth, store, helix })
}

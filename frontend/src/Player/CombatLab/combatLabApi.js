import { apiJson } from '../../Api/apiClient.js'
import { runAuthenticatedMutation } from '../../Auth/authenticatedMutation.js'
import { signInReturnTo } from '../../Auth/returnTo.js'
import { useSession } from '../../Auth/sessionContext.js'

export const API = '/api/combat-lab'

export function characterApi(characterId, path = '') {
  return `${API}/characters/${encodeURIComponent(characterId)}${path}`
}

// JSON POST to Combat Lab, signing in again when the session ended.
export function useCombatLabPost() {
  const session = useSession()
  return (path, body) => runAuthenticatedMutation({
    request: () => apiJson(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }),
    refresh: session.refresh,
    reauthenticate: () => session.signIn(signInReturnTo()),
  })
}

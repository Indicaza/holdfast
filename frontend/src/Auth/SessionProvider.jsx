import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { apiFetch, apiJson } from '../Api/apiClient.js'
import { clearResources } from '../Api/resourceCache.js'
import { signInReturnTo } from './returnTo.js'
import { SessionContext } from './sessionContext.js'

function detectedTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || ''
  } catch {
    return ''
  }
}

const SYNCED_TIMEZONE_KEY = 'holdfast:timezone-synced'
// Used when session storage is unavailable.
let lastSyncedTimezone = ''

const SIGNED_OUT_SESSION = {
  authenticated: false,
  user: null,
  permissions: [],
  authority: null,
  guild: null,
  holdfastMember: false,
}

// Reports the browser's timezone once per member and value per browser
// session, not on every session check (each tab focus runs one).
async function syncDetectedTimezone(userId) {
  const timezone = detectedTimezone()

  if (!timezone) {
    return
  }

  const marker = `${userId}:${timezone}`
  try {
    if (window.sessionStorage.getItem(SYNCED_TIMEZONE_KEY) === marker) return
    window.sessionStorage.setItem(SYNCED_TIMEZONE_KEY, marker)
  } catch {
    // Without session storage this still runs once per page load.
    if (lastSyncedTimezone === marker) return
    lastSyncedTimezone = marker
  }

  try {
    await apiFetch('/api/guild/members/me/timezone', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ timezone }),
    })
  } catch {
    // Timezone sync is best-effort and should never block sign-in.
  }
}

// The same session, so consumers need not rerender after a routine check.
function isSameSession(current, next) {
  const accountDetails = ({ user, permissions, authority, guild, holdfastMember }) =>
    JSON.stringify([user, permissions, authority, guild, holdfastMember])

  return current.status === next.status
    && current.authenticated === next.authenticated
    && accountDetails(current) === accountDetails(next)
}

export function SessionProvider({ children }) {
  const sessionGeneration = useRef(0)
  const pendingRefresh = useRef(null)
  const [session, setSession] = useState({
    ...SIGNED_OUT_SESSION,
    status: 'loading',
  })
  // The account whose data the resource cache holds. Private data never
  // outlives its account: a different account, or none, starts the cache
  // over before anything renders with the new session.
  const cachedUserId = useRef(null)
  const applySession = useCallback((next) => {
    const userId = next.authenticated ? next.user?.id || null : null
    if (userId !== cachedUserId.current) {
      clearResources()
      cachedUserId.current = userId
    }
    setSession((current) => (isSameSession(current, next) ? current : next))
  }, [])

  // An explicit retry shows "checking" again; background checks (focus, tab
  // return) leave what is on screen alone until they have an answer, so a
  // click that focuses the window never swaps the button out from under it.
  const refresh = useCallback((options) => {
    if (pendingRefresh.current) return pendingRefresh.current
    if (options?.background !== true) {
      setSession((current) => current.status === 'error' ? { ...current, status: 'loading' } : current)
    }
    const requestGeneration = sessionGeneration.current
    const request = (async () => {
      try {
        const data = await apiJson('/api/me')
        const nextSession = {
          status: 'ready',
          authenticated: Boolean(data?.authenticated),
          user: data?.user ?? null,
          permissions: data?.permissions ?? [],
          authority: data?.authority ?? null,
          // The player's own guild ({ slug, name, role }) and Holdfast membership.
          guild: data?.guild ?? null,
          holdfastMember: Boolean(data?.holdfastMember),
        }

        if (requestGeneration !== sessionGeneration.current) return null
        applySession(nextSession)

        if (data?.authenticated && data.user?.id) {
          void syncDetectedTimezone(data.user.id)
        }

        return nextSession
      } catch {
        const nextSession = {
          ...SIGNED_OUT_SESSION,
          status: 'error',
        }

        if (requestGeneration !== sessionGeneration.current) return null
        applySession(nextSession)
        return nextSession
      }
    })()
    pendingRefresh.current = request
    void request.finally(() => {
      if (pendingRefresh.current === request) pendingRefresh.current = null
    })
    return request
  }, [applySession])

  useEffect(() => {
    refresh()
    const onFocus = () => void refresh({ background: true })
    const onVisibility = () => {
      if (!document.hidden) void refresh({ background: true })
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [refresh])

  const signIn = useCallback((returnTo = signInReturnTo(), mode = 'member') => {
    const params = new URLSearchParams({ returnTo, mode })
    window.location.assign(`/api/auth/discord?${params.toString()}`)
  }, [])

  const signOut = useCallback(async () => {
    const response = await apiFetch('/api/auth/logout', {
      method: 'POST',
    })

    if (!response.ok) {
      throw new Error('Sign out failed')
    }

    sessionGeneration.current += 1
    pendingRefresh.current = null
    applySession({
      ...SIGNED_OUT_SESSION,
      status: 'ready',
    })
  }, [applySession])

  const value = useMemo(
    () => ({
      ...session,
      refresh,
      signIn,
      signOut,
      hasPermission: (permission) => session.permissions.includes(permission),
    }),
    [refresh, session, signIn, signOut],
  )

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
}

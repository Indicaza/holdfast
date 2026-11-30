import { signInReturnTo } from '../Auth/returnTo.js'
import { useSession } from '../Auth/sessionContext.js'
import { EmptyState } from './ui.jsx'

// What a guest sees in place of something that needs an account. Signing in
// returns to this page.
// A signed-in player whose data failed to load sees the dashboard's own error.
export default function GuestPrompt({ title, icon, children }) {
  const session = useSession()
  if (session.authenticated) return null
  return (
    <EmptyState
      title={title}
      icon={icon}
      action={(
        <div className="player-signed-out__actions">
          <button type="button" className="gw-btn gw-btn--primary" onClick={() => session.signIn(signInReturnTo())}>Sign in with Discord</button>
          <a className="gw-btn" href="/guildweaver#install">Download Guildweaver</a>
        </div>
      )}
    >
      {children} Discord only identifies you: it never adds you to a server or a guild.
    </EmptyState>
  )
}

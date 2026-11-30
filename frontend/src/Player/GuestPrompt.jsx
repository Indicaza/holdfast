import { signInReturnTo } from '../Auth/returnTo.js'
import { useSession } from '../Auth/sessionContext.js'
import { EmptyState } from './ui.jsx'

// What a guest sees in place of something that needs an account. Signing in
// returns to this page.
export default function GuestPrompt({ title, icon, children, showDownload = true }) {
  const session = useSession()
  return (
    <EmptyState
      title={title}
      icon={icon}
      action={(
        <div className="player-signed-out__actions">
          <button type="button" className="gw-btn gw-btn--primary" onClick={() => session.signIn(signInReturnTo())}>Sign in with Discord</button>
          {showDownload ? <a className="gw-btn" href="/dashboard/sync#install">Download Guildweaver</a> : null}
        </div>
      )}
    >
      {children} Discord only identifies you: it never adds you to a server or a guild.
    </EmptyState>
  )
}

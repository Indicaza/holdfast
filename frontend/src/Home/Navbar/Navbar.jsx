import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { signInReturnTo } from '../../Auth/returnTo.js'
import { useSession } from '../../Auth/sessionContext.js'
import { guildFeaturesEnabled, hasGuildPageAccess, holdfastOnly } from '../../Features/guildFeatures.js'
import { useGuild } from '../../Guild/guildContext.js'
import { GuildCrest } from '../../Guilds/GuildCrest.jsx'
import { currentReturnTo } from '../../Join/joinDestination.js'
import { subscribeLocation } from '../../Navigation/navigation.js'
import NotificationBell from '../../Notifications/NotificationBell.jsx'
import {
  accountMenuLinks,
  guildNavigationLinks,
  guildweaverLink,
  holdfastNavigationLinks,
  isActiveLink,
  myGuildLink,
  playerDisplayName,
  primaryNavigationLinks,
  signInNavigationLabel,
} from '../../navigation.js'
import { HOLDFAST_SLUG, guildHref, guildNameFromSlug, matchRoute } from '../../routing.js'
import './Navbar.css'

// The guild's crest and name, home to its pages. Holdfast keeps its rook.
function GuildBrand({ slug, guild }) {
  const name = guild?.name || guildNameFromSlug(slug)
  return (
    <a className="navbar__brand navbar__brand--guild" href={holdfastOnly ? '/' : guildHref(slug)} aria-label={`${name} home`}>
      {slug === HOLDFAST_SLUG ? (
        <span className="navbar__brand-mark" aria-hidden="true">♜</span>
      ) : guild ? (
        <span className="navbar__crest" aria-hidden="true">
          <GuildCrest name={guild.name} accentColor={guild.accentColor} faction={guild.faction} size={30} />
        </span>
      ) : (
        <span className="navbar__crest navbar__crest--loading" aria-hidden="true" />
      )}
      <span className="navbar__brand-name">{name}</span>
    </a>
  )
}

export function PlatformBrand() {
  return (
    <a className="navbar__brand navbar__brand--platform" href={holdfastOnly ? guildweaverLink.href : '/'} aria-label="Guildweaver home">
      <svg className="navbar__weave" width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">
        <path d="M4 7 C10 7 10 21 16 21 S22 7 24 7" />
        <path d="M4 21 C10 21 10 7 16 7 S22 21 24 21" />
      </svg>
      <span className="navbar__brand-name">Guildweaver</span>
    </a>
  )
}

const MENU_ICONS = {
  profile: <><rect x="3.5" y="5" width="17" height="14" rx="2" /><circle cx="9" cy="10.5" r="2" /><path d="M5.8 16c.4-1.7 1.6-2.5 3.2-2.5s2.8.8 3.2 2.5" /><path d="M15 10h3" /><path d="M15 14h3" /></>,
  characters: <><circle cx="9" cy="8.5" r="3" /><path d="M3 19c.5-3.4 2.8-5 6-5s5.5 1.6 6 5" /><path d="M15.5 5.8a3 3 0 0 1 0 5.4" /><path d="M17.5 14.5c2 .6 3.2 2.1 3.5 4.5" /></>,
  settings: <><path d="M4 7h8" /><path d="M16 7h4" /><circle cx="14" cy="7" r="2" /><path d="M4 17h4" /><path d="M12 17h8" /><circle cx="10" cy="17" r="2" /></>,
  account: <><path d="m12 3.5 7 2.5v5.5c0 4.3-2.8 7.5-7 9-4.2-1.5-7-4.7-7-9V6Z" /><path d="m9 12 2.2 2.2 4-4.2" /></>,
  guild: <><path d="M6 3.5h12V20l-6-3.5L6 20Z" /><path d="M9.5 8.5h5" /></>,
  console: <><rect x="3.5" y="5" width="17" height="14" rx="2" /><path d="m7.5 9.5 2.5 2.5-2.5 2.5" /><path d="M12.5 15h4" /></>,
  signOut: <><path d="M13 4.5H5.5v15H13" /><path d="M10 12h10" /><path d="m16.5 8.5 3.5 3.5-3.5 3.5" /></>,
}

function MenuIcon({ name }) {
  return <svg className="navbar__account-icon" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">{MENU_ICONS[name]}</svg>
}

function initials(name) {
  return String(name || '?').trim().slice(0, 1).toUpperCase() || '?'
}

// Closes a popup on Escape (focus back to its button), on a press outside it,
// and when the page changes.
function useDismiss(open, setOpen, { containerRef, buttonRef }) {
  useEffect(() => {
    if (!open) return undefined
    function handlePointerDown(event) {
      if (!containerRef.current?.contains(event.target)) setOpen(false)
    }
    function handleKeyDown(event) {
      if (event.key !== 'Escape') return
      setOpen(false)
      buttonRef.current?.focus()
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open, setOpen, containerRef, buttonRef])

  useEffect(() => subscribeLocation(() => setOpen(false)), [setOpen])
}

// The signed-in player's avatar and menu (a menu button: arrow keys, Home and
// End move between items in reading order; Escape and Tab close it).
export function AccountMenu({ user, links, pathname, onSignOut }) {
  const [open, setOpen] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState('')
  const containerRef = useRef(null)
  const buttonRef = useRef(null)
  const menuRef = useRef(null)
  const focusFirst = useRef(false)
  const menuId = useId()
  const name = playerDisplayName(user, { guildFeatures: guildFeaturesEnabled })
  useDismiss(open, setOpen, { containerRef, buttonRef })

  const items = useCallback(() => [...(menuRef.current?.querySelectorAll('[role="menuitem"]') || [])], [])

  useEffect(() => {
    if (open && focusFirst.current) items()[0]?.focus()
    focusFirst.current = false
  }, [open, items])

  function openMenu(withFocus) {
    focusFirst.current = withFocus
    setOpen(true)
  }

  function handleButtonKeyDown(event) {
    if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      openMenu(true)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setOpen(true)
      requestAnimationFrame(() => items().at(-1)?.focus())
    }
  }

  function handleMenuKeyDown(event) {
    const list = items()
    const index = list.indexOf(document.activeElement)
    const next = index + 1
    const previous = index - 1
    const move = { ArrowDown: next, ArrowRight: next, ArrowUp: previous, ArrowLeft: previous, Home: 0, End: list.length - 1 }[event.key]
    if (move !== undefined) {
      event.preventDefault()
      list[(move + list.length) % list.length]?.focus()
    } else if (event.key === 'Tab') {
      setOpen(false)
    }
  }

  async function handleSignOut() {
    setSigningOut(true)
    setSignOutError('')
    try {
      await onSignOut()
      setOpen(false)
    } catch {
      setSignOutError('Could not sign out. Try again.')
    } finally {
      setSigningOut(false)
    }
  }

  const avatar = user?.avatarUrl ? (
    <img src={user.avatarUrl} alt="" width="40" height="40" decoding="async" />
  ) : (
    <span className="navbar__account-initial" aria-hidden="true">{initials(name)}</span>
  )

  return (
    <div className="navbar__account" ref={containerRef}>
      <button
        ref={buttonRef}
        className="navbar__account-button"
        type="button"
        aria-label={`Account menu for ${name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => (open ? setOpen(false) : openMenu(false))}
        onKeyDown={handleButtonKeyDown}
      >
        {avatar}
      </button>

      <div
        id={menuId}
        ref={menuRef}
        className={`navbar__account-menu ${open ? 'navbar__account-menu--open' : ''}`}
        role="menu"
        aria-label="Account"
        onKeyDown={handleMenuKeyDown}
      >
        <div className="navbar__account-identity" role="presentation">
          <span className="navbar__account-portrait">{avatar}</span>
          <span className="navbar__account-name">
            <strong>{name}</strong>
            {user?.username ? <small>@{user.username}</small> : null}
          </span>
        </div>

        <div className="navbar__account-links" role="presentation">
          {links.map((link) => (
            <a
              key={link.href}
              className="navbar__account-item"
              role="menuitem"
              tabIndex={-1}
              href={link.href}
              aria-current={isActiveLink(pathname, link) ? 'page' : undefined}
              onClick={() => setOpen(false)}
            >
              <MenuIcon name={link.icon} />
              {link.label}
            </a>
          ))}
          <button
            className="navbar__account-item navbar__account-item--sign-out"
            role="menuitem"
            tabIndex={-1}
            type="button"
            onClick={handleSignOut}
            disabled={signingOut}
          >
            <MenuIcon name="signOut" />
            {signingOut ? 'Signing out…' : 'Sign out'}
          </button>
          {signOutError ? <p className="navbar__account-error" role="alert">{signOutError}</p> : null}
        </div>
      </div>
    </div>
  )
}

// variant 'platform': Guildweaver's own pages. variant 'guild': every page
// under /:slug, for the guild in GuildContext (guild features only). In
// Holdfast-only mode both are Holdfast's navbar.
function Navbar({ variant = 'platform' }) {
  const [menuOpen, setMenuOpen] = useState(false)
  const menuContainerRef = useRef(null)
  const menuButtonRef = useRef(null)
  const pathname = window.location.pathname.replace(/\/+$/, '') || '/'
  const session = useSession()
  const { status, authenticated, user, guild: memberGuild, signIn, signOut, refresh, hasPermission } = session
  const { slug, guild } = useGuild()
  const holdfastSite = holdfastOnly
  const inGuild = holdfastSite || variant === 'guild'
  const inWorkspace = matchRoute(pathname)?.name === 'dashboard'
  const holdfastMember = holdfastSite && hasGuildPageAccess(session)
  const signInDestination = holdfastSite ? currentReturnTo() : signInReturnTo()
  const links = holdfastSite ? holdfastNavigationLinks(holdfastMember)
    : inGuild ? guildNavigationLinks(slug, authenticated) : primaryNavigationLinks(guildFeaturesEnabled)
  const myGuild = guildFeaturesEnabled && !inGuild && authenticated ? myGuildLink(memberGuild) : null
  const accountLinks = accountMenuLinks(memberGuild, { guildFeatures: guildFeaturesEnabled, admin: hasPermission('site.admin') })
  if (holdfastMember) accountLinks.unshift({ label: 'Profile', href: '/holdfast/members/me', icon: 'profile' })
  useDismiss(menuOpen, setMenuOpen, { containerRef: menuContainerRef, buttonRef: menuButtonRef })

  return (
    <header className={`navbar navbar--${inGuild ? 'guild' : 'platform'} ${holdfastSite ? 'navbar--holdfast' : ''}`}>
      <div className="navbar__inner" ref={menuContainerRef}>
        <div className="navbar__identity">
          {inGuild ? <GuildBrand slug={slug} guild={guild} /> : <PlatformBrand />}
          {inGuild && !holdfastSite ? (
            <a className="navbar__platform-link" href="/" aria-label="Back to Guildweaver">
              <span aria-hidden="true">←</span><span className="navbar__platform-label"> Guildweaver</span>
            </a>
          ) : null}
        </div>

        <div className="navbar__controls">
          <nav className="navbar__links" aria-label="Primary navigation">
            {links.map((link) => {
              const active = isActiveLink(pathname, link)
              return (
                <a
                  key={link.href}
                  className={`navbar__link ${active ? 'navbar__link--active' : ''}`}
                  href={link.href}
                  aria-current={active ? 'page' : undefined}
                >
                  {link.label}
                </a>
              )
            })}
            {myGuild ? (
              <a className="navbar__link navbar__link--my-guild" href={myGuild.href}>
                {myGuild.label} <span aria-hidden="true">→</span>
              </a>
            ) : null}
          </nav>

          <div className="navbar__actions">
            {holdfastSite ? (
              <a className="navbar__sign-in-button navbar__button-guildweaver" href={guildweaverLink.href} aria-current={inWorkspace ? 'true' : undefined}>{guildweaverLink.label}</a>
            ) : null}
            {status === 'loading' ? (
              // Holds the avatar's place so nothing shifts when the session
              // answers.
              <span className="navbar__session-state" role="status" aria-label="Checking sign-in" aria-busy="true" />
            ) : status === 'error' ? (
              <button className="navbar__sign-in-button" type="button" onClick={refresh}>Retry connection</button>
            ) : !authenticated ? (
              <button className="navbar__sign-in-button" type="button" onClick={() => signIn(signInDestination)}>
                {signInNavigationLabel}
              </button>
            ) : (
              <>
                {guildFeaturesEnabled ? <NotificationBell /> : null}
                <AccountMenu user={user} links={accountLinks} pathname={pathname} onSignOut={signOut} />
              </>
            )}

            <button
              ref={menuButtonRef}
              className="navbar__menu-button"
              type="button"
              aria-label="Toggle navigation"
              aria-expanded={menuOpen}
              aria-controls="mobile-navigation"
              onClick={() => setMenuOpen((open) => !open)}
            >
              <span />
              <span />
            </button>
          </div>
        </div>

        <nav
          id="mobile-navigation"
          className={`navbar__mobile ${menuOpen ? 'navbar__mobile--open' : ''}`}
          aria-label="Mobile navigation"
        >
          {links.map((link) => (
            <a
              key={link.href}
              className="navbar__mobile-link"
              href={link.href}
              aria-current={isActiveLink(pathname, link) ? 'page' : undefined}
              onClick={() => setMenuOpen(false)}
            >
              {link.label}
            </a>
          ))}
          {myGuild ? (
            <a className="navbar__mobile-link" href={myGuild.href} onClick={() => setMenuOpen(false)}>{myGuild.label} →</a>
          ) : null}
          {authenticated ? accountLinks.filter((link) => link.href !== myGuild?.href && !links.some((shown) => shown.href === link.href)).map((link) => (
            <a key={link.href} className="navbar__mobile-link" href={link.href} aria-current={isActiveLink(pathname, link) ? 'page' : undefined} onClick={() => setMenuOpen(false)}>{link.label}</a>
          )) : null}
          {holdfastSite && status === 'ready' && !authenticated ? (
            <button className="navbar__mobile-link" type="button" onClick={() => signIn(signInDestination)}>{signInNavigationLabel}</button>
          ) : null}
          {inGuild && !holdfastSite ? (
            <a className="navbar__mobile-link navbar__mobile-link--platform" href="/" onClick={() => setMenuOpen(false)}>← Guildweaver · Find guilds</a>
          ) : null}
        </nav>
      </div>
    </header>
  )
}

export default Navbar

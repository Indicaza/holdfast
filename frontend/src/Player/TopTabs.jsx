import { useContext } from 'react'
import { createPortal } from 'react-dom'

import { TopTabsSlot } from './topTabsSlot.js'

// A page's own views (Explore / My runs, Map / Drop rates…) sit in the top
// bar beside its title rather than in a row of their own. The shell gives a
// slot; outside a shell (tests, embeds) the tabs render where they are.
export function TopTabs({ label, children }) {
  const slot = useContext(TopTabsSlot)
  const nav = <nav className="gw-top-tabs" aria-label={label}>{children}</nav>
  return slot ? createPortal(nav, slot) : nav
}

// Holdfast-only, the quest page is off: a signed-in player goes to Guildweaver.
export function foundingMissionAction(authenticated, questsHref = '/holdfast/quests', { holdfastOnly = false } = {}) {
  if (!authenticated) return { label: 'Join Holdfast', href: null }
  return holdfastOnly
    ? { label: 'Open Guildweaver', href: '/dashboard' }
    : { label: 'View Quests', href: questsHref }
}

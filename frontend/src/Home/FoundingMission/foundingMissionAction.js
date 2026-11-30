export function foundingMissionAction(member, questsHref = '/holdfast/quests') {
  return member ? { label: 'View Quests', href: questsHref } : { label: 'Join Holdfast', href: null }
}

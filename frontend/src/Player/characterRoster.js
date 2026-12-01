export function characterName(character) {
  return [character.firstName, character.lastName].filter(Boolean).join(' ') || character.name || 'Unknown character'
}

export function professionNames(character) {
  return (character.professions || []).map((entry) => (typeof entry === 'string' ? entry : entry?.name)).filter(Boolean)
}

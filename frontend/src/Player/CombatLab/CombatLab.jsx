import { useActiveCharacter } from '../activeCharacter.js'
import { EmptyState } from '../ui.jsx'
import CombatHistory from './CombatHistory.jsx'
import CombatOverview from './CombatOverview.jsx'
import CombatShopping from './CombatShopping.jsx'
import CombatSimulation from './CombatSimulation.jsx'
import './CombatLab.css'

// Combat Lab: the active character's (chosen in the sidebar) own combat
// summaries, upgrade shopping list and simulations. Tabs are the
// dashboard's workspace tabs (?view=history|shopping|simulation).
export default function CombatLab({ tab = 'overview' }) {
  const { character } = useActiveCharacter()
  if (!character) {
    return (
      <div className="cl">
        <EmptyState title="No character yet" icon="characters">Combat Lab works on your own characters. Sync a character with Guildweaver to start.</EmptyState>
      </div>
    )
  }
  const facts = [character.level ? `Level ${character.level}` : null, character.className, character.realm].filter(Boolean).join(' · ')
  return (
    <div className="cl gw-stack">
      <p className="cl-for">
        <span className="cl-for__name">{character.name}</span>
        {facts ? <span className="cl-for__facts">{facts}</span> : null}
      </p>
      {tab === 'history' ? <CombatHistory key={character.id} character={character} />
        : tab === 'shopping' ? <CombatShopping key={character.id} character={character} />
          : tab === 'simulation' ? <CombatSimulation key={character.id} character={character} />
            : <CombatOverview key={character.id} character={character} />}
    </div>
  )
}

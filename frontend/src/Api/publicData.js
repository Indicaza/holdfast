import { createContext, useContext } from 'react'

// True inside the guest workspace (Player/PlayerDashboard.jsx): data hooks
// read their public endpoint (/api/game-data/v1) and personal ones ask for
// nothing. A tool opens to guests once every request it makes checks this.
export const PublicDataContext = createContext(false)

export function usePublicData() {
  return useContext(PublicDataContext)
}

import { useState } from 'react'
export default function BossPortrait({ boss, size = 44 }) {
  const [failedUrl, setFailedUrl] = useState(null)
  return boss.portraitUrl && boss.portraitUrl !== failedUrl
    ? <img className="gw-atlas-portrait" src={boss.portraitUrl} alt="" width={size} height={size}
        decoding="async" onError={() => setFailedUrl(boss.portraitUrl)} />
    : <span className="gw-atlas-portrait gw-atlas-portrait--blank" style={{ width: size, height: size }} aria-hidden="true"><img className="gw-atlas-portrait__skull" src="/wow-art/boss-skull.png" alt="" width={Math.round(size * 0.56)} height={Math.round(size * 0.56)} /></span>
}

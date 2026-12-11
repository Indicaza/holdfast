import { useCallback, useEffect, useState } from 'react'

import { apiJson } from '../Api/apiClient.js'
import { Button, Switch, TextInput } from '../DesignSystem/index.js'

const ENDPOINT = '/api/account/access-tokens'

function when(value) {
  return value ? new Date(value).toLocaleDateString() : null
}

// Personal access tokens for AI assistants (the /mcp endpoint,
// docs/combat-lab/MCP.md). A new token is shown once, here, and never again.
export default function AccessTokens() {
  const [tokens, setTokens] = useState(null)
  const [name, setName] = useState('')
  const [canWrite, setCanWrite] = useState(false)
  const [created, setCreated] = useState(null)
  const [state, setState] = useState('idle')
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    try {
      setTokens((await apiJson(ENDPOINT)).items)
    } catch {
      setError('Could not load your tokens.')
    }
  }, [])

  useEffect(() => { load() }, [load])

  async function create(event) {
    event.preventDefault()
    setState('working')
    setError('')
    try {
      const body = await apiJson(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, scopes: canWrite ? ['wishlist:write'] : [] }),
      })
      setCreated(body.token)
      setName('')
      setCanWrite(false)
      await load()
    } catch (failure) {
      setError(failure?.message || 'Could not create the token.')
    } finally {
      setState('idle')
    }
  }

  async function revoke(id) {
    setError('')
    try {
      await apiJson(`${ENDPOINT}/${encodeURIComponent(id)}`, { method: 'DELETE' })
      await load()
    } catch {
      setError('Could not revoke the token.')
    }
  }

  const active = (tokens || []).filter((token) => token.status === 'active')

  return (
    <section className="account-card account-card--tokens" aria-labelledby="account-tokens">
      <h2 id="account-tokens">AI assistant access</h2>
      <p>
        A personal access token lets an AI assistant (Claude Code, a Claude connector) read your characters, gear, wishlists and the
        Auction House through Guildweaver&apos;s MCP endpoint. It can change wishlists only if you allow it. Revoke a token to stop it at once.
      </p>
      {created ? (
        <div className="account-token-created" role="status">
          <strong>Copy this token now. It will not be shown again.</strong>
          <code>{created}</code>
          <Button variant="ghost" size="sm" onClick={() => setCreated(null)}>Done</Button>
        </div>
      ) : null}
      <form className="account-token-form" onSubmit={create}>
        <TextInput label="Token name" value={name} maxLength={60} required placeholder="Claude Code on my laptop" onChange={(event) => setName(event.target.value)} />
        <Switch label="May change wishlists" checked={canWrite} onChange={(event) => setCanWrite(event.target.checked)} />
        <Button type="submit" loading={state === 'working'} disabled={!name.trim() || active.length >= 10}>Create token</Button>
      </form>
      {error ? <p className="intel-error" role="alert">{error}</p> : null}
      {tokens?.length ? (
        <ul className="account-token-list">
          {tokens.map((token) => (
            <li key={token.id}>
              <div>
                <strong>{token.name}</strong>
                <span>
                  {token.prefix}… · {token.scopes.join(', ')} · {token.status === 'active'
                    ? (token.expiresAt ? `expires ${when(token.expiresAt)}` : 'no expiry')
                    : token.status}
                  {token.lastUsedAt ? ` · last used ${when(token.lastUsedAt)}` : ''}
                </span>
              </div>
              {token.status === 'active' ? <Button variant="ghost" size="sm" onClick={() => revoke(token.id)}>Revoke</Button> : null}
            </li>
          ))}
        </ul>
      ) : null}
      <p>To connect Claude Code: <code>claude mcp add --transport http guildweaver {window.location.origin}/mcp --header &quot;Authorization: Bearer gwp_…&quot;</code></p>
    </section>
  )
}

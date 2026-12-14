import { useEffect, useRef, useState } from 'react'
import { BOT_OPPONENTS, SEARCH_SECONDS } from './data'
import { createMatch } from './store'
import { createBotChannel, createLiveChannel, liveSupported, searchForOpponent } from './matchChannel'
import { Avatar, TierChip } from './ui'
import { Icon } from './Icons'

// Finds a human opponent, falls back to a backend-created practice match, then starts the duel.
export default function Matchmaking({ user, category, onCancel, onReady }) {
  const [seconds, setSeconds] = useState(SEARCH_SECONDS)
  const [found, setFound] = useState(null)
  const [pairing, setPairing] = useState(null)
  const [creatingBot, setCreatingBot] = useState(false)
  const [error, setError] = useState(null)
  const [attempt, setAttempt] = useState(0)
  const cancelSearch = useRef(() => {})
  const startBotRef = useRef(() => {})
  const settled = useRef(false)
  const cancelled = useRef(false)
  const pairingRef = useRef(false)
  const generation = useRef(0)
  const botController = useRef(null)
  const botTimeout = useRef(null)
  const startTimeout = useRef(null)
  const countdown = useRef(null)

  useEffect(() => {
    const runId = ++generation.current
    cancelled.current = false
    settled.current = false
    pairingRef.current = false
    setSeconds(SEARCH_SECONDS)
    setFound(null)
    setPairing(null)
    setCreatingBot(false)
    setError(null)

    const isCurrent = () => generation.current === runId && !cancelled.current
    const stopCountdown = () => {
      clearInterval(countdown.current)
      countdown.current = null
    }
    const showFound = (opponent, mode, matchId, questions) => {
      if (!isCurrent() || !matchId || !Array.isArray(questions) || questions.length < 3) return
      settled.current = true
      stopCountdown()
      clearTimeout(botTimeout.current)
      botTimeout.current = null
      setCreatingBot(false)
      setPairing(null)
      pairingRef.current = false
      cancelSearch.current()
      setFound({ opponent, mode })
      clearTimeout(startTimeout.current)
      startTimeout.current = setTimeout(() => {
        if (!isCurrent()) return
        onReady({
          mode,
          matchId,
          category,
          questions,
          me: user,
          opponent,
          makeChannel: () =>
            mode === 'live' ? createLiveChannel({ matchId, meId: user.id }) : createBotChannel(opponent),
        })
      }, 1700)
    }
    const showError = (message) => {
      if (!isCurrent()) return
      settled.current = true
      stopCountdown()
      clearTimeout(botTimeout.current)
      botTimeout.current = null
      setCreatingBot(false)
      setPairing(null)
      pairingRef.current = false
      setFound(null)
      setError(message || 'Could not create the match. Try again.')
    }
    const startBot = () => {
      if (!isCurrent() || settled.current || pairingRef.current) return
      settled.current = true
      stopCountdown()
      cancelSearch.current()
      setCreatingBot(true)
      const bot = BOT_OPPONENTS[Math.floor(Math.random() * BOT_OPPONENTS.length)]
      const opponent = { ...bot, isBot: true }
      const controller = new AbortController()
      botController.current = controller
      botTimeout.current = setTimeout(() => {
        if (!isCurrent() || controller.signal.aborted) return
        controller.abort()
        setCreatingBot(false)
        setError('The server took longer than 10 seconds to create the match. Try again.')
      }, 10000)
      createMatch(
        { categoryId: category.id, mode: 'bot', opponent: { id: bot.id, name: bot.name, avatarColor: bot.avatarColor } },
        { signal: controller.signal },
      ).then((result) => {
        if (!isCurrent() || controller.signal.aborted) return
        if (!result?.matchId || !Array.isArray(result.questions) || result.questions.length < 3) {
          showError('The category has fewer than 3 published questions, so a match cannot start.')
          return
        }
        showFound(opponent, 'bot', result.matchId, result.questions)
      }).catch((requestError) => {
        if (!isCurrent() || controller.signal.aborted) return
        showError(requestError.message)
      })
    }

    startBotRef.current = startBot
    cancelSearch.current = searchForOpponent({
      me: user,
      categoryId: category.id,
      createMatch,
      onPairingChange: (next) => {
        if (!isCurrent()) return
        pairingRef.current = !!next
        setPairing(next)
      },
      onFound: ({ matchId, questions, opponent }) => showFound(opponent, 'live', matchId, questions),
      onError: showError,
    })

    let remaining = SEARCH_SECONDS
    countdown.current = setInterval(() => {
      if (!isCurrent() || settled.current || pairingRef.current) return
      remaining -= 1
      setSeconds(Math.max(remaining, 0))
      if (remaining <= 0) startBot()
    }, 1000)

    return () => {
      cancelled.current = true
      if (generation.current === runId) generation.current += 1
      stopCountdown()
      clearTimeout(botTimeout.current)
      clearTimeout(startTimeout.current)
      botController.current?.abort()
      botController.current = null
      cancelSearch.current()
    }
    // One matchmaking lifecycle per attempt; retry creates a fresh channel and timers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt])

  const cancel = () => {
    if (pairing?.stage === 'confirming' && pairing.side === 'peer') return
    cancelled.current = true
    generation.current += 1
    settled.current = true
    pairingRef.current = false
    clearInterval(countdown.current)
    clearTimeout(botTimeout.current)
    clearTimeout(startTimeout.current)
    botController.current?.abort()
    botController.current = null
    cancelSearch.current()
    onCancel()
  }

  const retry = () => {
    cancelled.current = true
    generation.current += 1
    clearInterval(countdown.current)
    clearTimeout(botTimeout.current)
    clearTimeout(startTimeout.current)
    botController.current?.abort()
    botController.current = null
    cancelSearch.current()
    setAttempt((value) => value + 1)
  }

  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && !found && !(pairing?.stage === 'confirming' && pairing.side === 'peer') && cancel()
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [found, pairing])

  return (
    <div className="mm" role="dialog" aria-modal="true" aria-labelledby="mm-title">
      {!found ? error ? (
        <div className="mm-card">
          <h2 id="mm-title">Could not start the match</h2>
          <p className="mm-sub" role="alert">{error}</p>
          <div className="mm-actions">
            <button type="button" className="btn btn-primary" onClick={retry}>Try again</button>
            <button type="button" className="btn btn-ghost" onClick={cancel} disabled={pairing?.stage === 'confirming' && pairing.side === 'peer'}>Cancel</button>
          </div>
        </div>
      ) : (
        <div className="mm-card">
          <div className="radar" aria-hidden="true">
            <span /><span /><span />
            <Avatar name={user.name} color={user.avatarColor} size={64} />
          </div>
          <h2 id="mm-title">{pairing ? 'Pairing with an opponent' : creatingBot ? 'Creating a practice match' : `Looking for an opponent in ${category.name}`}</h2>
          <p className="mm-sub" aria-live="polite">
            {pairing?.stage === 'accepting'
              ? `Waiting for ${pairing.opponent?.name || 'the other tab'} to accept. This will time out if the tab is closed or does not respond.`
              : pairing?.stage === 'creating'
                ? `Creating a shared match with ${pairing.opponent?.name || 'your opponent'}...`
                : pairing?.stage === 'confirming'
                  ? 'Confirming the shared match...'
                  : creatingBot
                    ? 'Waiting for the server to prepare the practice questions...'
                    : `A practice bot match starts in ${seconds} ${seconds === 1 ? 'second' : 'seconds'} if nobody else is available.`}
          </p>
          {!pairing && !creatingBot && liveSupported() && (
            <p className="mm-tip">
              <Icon name="users" size={16} />
              To duel a friend live, open SkillDuels in a second tab, log in as another player, and choose the same category.
            </p>
          )}
          <div className="mm-actions">
            <button type="button" className="btn btn-primary" onClick={() => startBotRef.current()} disabled={!!pairing || creatingBot} autoFocus={!pairing && !creatingBot}>Play a practice bot now</button>
            <button type="button" className="btn btn-ghost" onClick={cancel}>Cancel</button>
          </div>
        </div>
      ) : (
        <div className="mm-card mm-found" role="status">
          <h2 id="mm-title">Opponent found</h2>
          <div className="versus">
            <div className="versus-side versus-you">
              <Avatar name={user.name} color={user.avatarColor} size={84} />
              <strong>{user.name}</strong>
              <TierChip xp={user.xp} />
            </div>
            <span className="versus-vs">VS</span>
            <div className="versus-side versus-foe">
              <Avatar name={found.opponent.name} color={found.opponent.avatarColor} size={84} />
              <strong>{found.opponent.name}</strong>
              {found.mode === 'bot' ? <span className="bot-tag">Practice bot</span> : <TierChip xp={found.opponent.xp} />}
            </div>
          </div>
          <p className="mm-sub">Category: {category.name}. Get ready.</p>
        </div>
      )}
    </div>
  )
}

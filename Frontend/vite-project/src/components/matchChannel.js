// Real-time layer for duels.
//
// Match.jsx talks to an opponent only through a "channel" object:
//
//   channel.questionStarted({ index, question, seconds })  a new question opened
//   channel.sendAnswer(payload)                            I answered
//   channel.onOpponentAnswer(cb) -> unsubscribe            opponent answered
//   channel.onOpponentLeave(cb)  -> unsubscribe            opponent left the match
//   channel.leave()                                        I forfeited
//   channel.close()                                        clean up
//
// Two implementations ship with the frontend:
//
//   1. createLiveChannel: real two-player duels between two browser tabs, using the
//      BroadcastChannel API. Sign in as different players in two tabs to demo a live
//      duel without a server.
//   2. createBotChannel: a practice opponent for when nobody else is online.
//
// Moving to Socket.IO later means writing a third implementation with the same shape:
//
//   import { io } from 'socket.io-client'
//   const socket = io(import.meta.env.VITE_API_URL, { auth: { token } })
//   export const createSocketChannel = ({ matchId }) => ({
//     questionStarted() {},
//     sendAnswer: (p) => socket.emit('match:answer', { matchId, ...p }),
//     onOpponentAnswer: (cb) => { socket.on('match:opponentAnswer', cb); return () => socket.off('match:opponentAnswer', cb) },
//     onOpponentLeave: (cb) => { socket.on('match:opponentLeft', cb); return () => socket.off('match:opponentLeft', cb) },
//     leave: () => socket.emit('match:leave', { matchId }),
//     close() {},
//   })
//
// Matchmaking (searchForOpponent) maps to socket.emit('queue:join', { categoryId })
// and a 'match:found' event from the server.

import { scorePoints, uid } from './utils'

const LOBBY_CHANNEL = 'skillduels-lobby'
const TAB_ID = uid('tab')

export const liveSupported = () => typeof BroadcastChannel !== 'undefined'

const publicPlayer = (u) => ({ id: u.id, name: u.name, avatarColor: u.avatarColor, xp: u.xp })

/* ---------- Matchmaking ---------- */

// Broadcasts "I'm looking for a duel in this category" until another tab answers.
// The tab with the lower id becomes host and sends the shared question set, so both
// players always get identical questions (AC-01).
export function searchForOpponent({ me, categoryId, createMatch, onFound, onError, onPairingChange }) {
  if (!liveSupported()) return () => {}
  const lobby = new BroadcastChannel(LOBBY_CHANNEL)
  const searchId = uid('s')
  let active = true
  let phase = 'searching'
  let peer = null
  let pairId = null
  let pendingMatch = null
  let controller = null
  let lastPeerSeen = 0
  const seenPeers = new Map()
  let searchTimer = null
  let offerTimer = null
  let aliveTimer = null
  let timeoutTimer = null
  let monitorTimer = null

  const clearTimers = () => {
    clearInterval(searchTimer)
    clearInterval(offerTimer)
    clearInterval(aliveTimer)
    clearInterval(monitorTimer)
    clearTimeout(timeoutTimer)
    searchTimer = offerTimer = aliveTimer = timeoutTimer = monitorTimer = null
  }
  const close = (abort = true) => {
    if (!active) return
    active = false
    clearTimers()
    if (abort) controller?.abort()
    lobby.close()
    onPairingChange?.(null)
  }
  const post = (message) => {
    if (active) lobby.postMessage({ ...message, from: TAB_ID, fromSearchId: searchId, sentAt: Date.now() })
  }
  const postToPeer = (type, extra = {}) => {
    if (!peer) return
    post({ type, to: peer.tab, toSearchId: peer.searchId, pairId, ...extra })
  }
  const fresh = (message) => message.sentAt && Date.now() - message.sentAt < 2500
  const matchesPair = (message) =>
    peer && message.to === TAB_ID && message.toSearchId === searchId &&
    message.from === peer.tab && message.fromSearchId === peer.searchId && message.pairId === pairId

  const fail = (message, notifyPeer = false) => {
    if (!active) return
    if (notifyPeer) postToPeer('pair:failed', { message, categoryId })
    close(true)
    onError?.(message)
  }

  const finish = (info) => {
    if (!active) return
    close(false)
    onFound(info)
  }

  const sendLooking = () => {
    post({ type: 'looking', tab: TAB_ID, searchId, categoryId, player: publicPlayer(me) })
  }
  const startLivenessMonitor = () => {
    monitorTimer = setInterval(() => {
      if (active && peer && lastPeerSeen && Date.now() - lastPeerSeen > 2500) {
        if (phase === 'offering' || phase === 'creating' || phase === 'committing') fail('The other tab stopped responding. Try searching again.', true)
        else if (phase === 'waiting' || phase === 'confirming') {
          postToPeer('pair:cancel')
          fail('The host tab stopped responding. Try searching again.')
        }
      }
    }, 500)
  }
  const sendOffer = () => postToPeer('pair:offer', { categoryId, host: publicPlayer(me) })

  const beginHostPairing = (message) => {
    peer = { tab: message.tab, searchId: message.searchId, player: message.player }
    pairId = uid('pair')
    phase = 'offering'
    lastPeerSeen = Date.now()
    clearInterval(searchTimer)
    searchTimer = null
    onPairingChange?.({ stage: 'accepting', opponent: peer.player })
    sendOffer()
    offerTimer = setInterval(sendOffer, 500)
    timeoutTimer = setTimeout(() => fail('The other tab did not accept the pairing within 10 seconds. Try again.', true), 10000)
    startLivenessMonitor()
  }

  const beginCreate = () => {
    if (!active || phase !== 'offering') return
    phase = 'creating'
    clearInterval(offerTimer)
    clearTimeout(timeoutTimer)
    offerTimer = null
    onPairingChange?.({ stage: 'creating', opponent: peer.player })
    controller = new AbortController()
    lastPeerSeen = Date.now()
    aliveTimer = setInterval(() => postToPeer('pair:alive'), 500)
    timeoutTimer = setTimeout(() => {
      controller?.abort()
      fail('The server took longer than 10 seconds to create the match. Try again.', true)
    }, 10000)

    createMatch({ categoryId, mode: 'live', opponent: peer.player }, { signal: controller.signal })
      .then((result) => {
        if (!active || phase !== 'creating') return
        if (!result?.matchId || !Array.isArray(result.questions) || result.questions.length < 3) {
          fail('The category has fewer than 3 published questions, so a match cannot start.', true)
          return
        }
        phase = 'committing'
        pendingMatch = { matchId: result.matchId, questions: result.questions }
        onPairingChange?.({ stage: 'confirming', side: 'host', opponent: peer.player })
        clearTimeout(timeoutTimer)
        timeoutTimer = setTimeout(() => fail('The other tab did not confirm the match in time. Try again.', true), 5000)
        postToPeer('pair:ready', { matchId: result.matchId, questions: result.questions, host: publicPlayer(me) })
      })
      .catch((error) => {
        if (active && phase === 'creating') fail(error.message || 'Could not create the match. Try again.', true)
      })
  }

  const beginPeerWait = (message) => {
    peer = { tab: message.from, searchId: message.fromSearchId, player: message.host }
    pairId = message.pairId
    phase = 'waiting'
    lastPeerSeen = Date.now()
    clearInterval(searchTimer)
    searchTimer = null
    onPairingChange?.({ stage: 'creating', opponent: peer.player })
    postToPeer('pair:accept')
    aliveTimer = setInterval(() => postToPeer('pair:alive'), 500)
    timeoutTimer = setTimeout(() => {
      postToPeer('pair:cancel')
      fail('The match was not ready within 10 seconds. Try again.')
    }, 12000)
    startLivenessMonitor()
  }

  sendLooking()
  searchTimer = setInterval(sendLooking, 600)

  lobby.onmessage = ({ data }) => {
    if (!active || !data || !fresh(data)) return

    if (data.type === 'looking' && data.categoryId === categoryId && data.player?.id !== me.id) {
      if (data.searchId) seenPeers.set(data.tab, data.searchId)
      if (phase === 'searching' && TAB_ID < data.tab && data.searchId) beginHostPairing(data)
      else if (peer?.tab === data.tab && peer.searchId === data.searchId) lastPeerSeen = Date.now()
      return
    }

    if (data.type === 'pair:failed' && phase === 'searching' && data.to === TAB_ID && data.toSearchId === searchId &&
      data.categoryId === categoryId && data.from < TAB_ID && seenPeers.get(data.from) === data.fromSearchId) {
      fail(data.message || 'The other tab could not create the match. Try again.')
      return
    }

    if (data.type === 'pair:offer' && data.to === TAB_ID && data.toSearchId === searchId && data.categoryId === categoryId && data.from < TAB_ID) {
      if (phase === 'searching') beginPeerWait(data)
      else if (phase === 'waiting' && matchesPair(data)) postToPeer('pair:accept')
      return
    }

    if (!matchesPair(data)) return
    if (data.type === 'pair:alive') {
      lastPeerSeen = Date.now()
    } else if (data.type === 'pair:accept' && phase === 'offering') {
      lastPeerSeen = Date.now()
      beginCreate()
    } else if (data.type === 'pair:ready' && phase === 'waiting') {
      if (!data.matchId || !Array.isArray(data.questions) || data.questions.length < 3) {
        postToPeer('pair:cancel')
        fail('The host sent an invalid match. Try again.')
      } else {
        phase = 'confirming'
        const match = { matchId: data.matchId, questions: data.questions, opponent: data.host }
        onPairingChange?.({ stage: 'confirming', side: 'peer', opponent: peer.player })
        clearTimeout(timeoutTimer)
        timeoutTimer = setTimeout(() => {
          postToPeer('pair:cancel')
          fail('The host did not confirm the match in time. Try again.')
        }, 5000)
        postToPeer('pair:ack')
        peer.pendingMatch = match
      }
    } else if (data.type === 'pair:ack' && phase === 'committing') {
      clearTimeout(timeoutTimer)
      postToPeer('pair:commit')
      finish({ matchId: pendingMatch.matchId, questions: pendingMatch.questions, opponent: peer.player })
    } else if (data.type === 'pair:commit' && phase === 'confirming' && peer.pendingMatch) {
      finish(peer.pendingMatch)
    } else if (data.type === 'pair:failed') {
      fail(data.message || 'The host could not create the match. Try again.')
    } else if (data.type === 'pair:cancel') {
      fail('The other tab cancelled the pairing. Try again.')
    }
  }

  return () => {
    if (!active) return
    if (peer && ['offering', 'creating', 'waiting', 'committing', 'confirming'].includes(phase)) postToPeer('pair:cancel')
    close(true)
  }
}

/* ---------- Live channel (two real players) ---------- */

export function createLiveChannel({ matchId, meId }) {
  const bc = new BroadcastChannel(`skillduels-match-${matchId}`)
  const onAnswer = new Set()
  const onLeave = new Set()

  bc.onmessage = ({ data }) => {
    if (!data || data.from === meId) return
    if (data.type === 'answer') onAnswer.forEach((cb) => cb(data.payload))
    if (data.type === 'leave') onLeave.forEach((cb) => cb())
  }

  return {
    kind: 'live',
    questionStarted() {},
    sendAnswer: (payload) => bc.postMessage({ type: 'answer', from: meId, payload }),
    onOpponentAnswer(cb) {
      onAnswer.add(cb)
      return () => onAnswer.delete(cb)
    },
    onOpponentLeave(cb) {
      onLeave.add(cb)
      return () => onLeave.delete(cb)
    },
    leave: () => bc.postMessage({ type: 'leave', from: meId }),
    close: () => bc.close(),
  }
}

/* ---------- Practice bot ---------- */

export function createBotChannel(bot) {
  let timers = []
  let listener = null
  let closed = false

  return {
    kind: 'bot',
    questionStarted({ index, question, seconds }) {
      if (Math.random() < 0.07) return // occasionally the bot runs out of time
      const maxDelay = Math.max(bot.minTime, Math.min(bot.maxTime, seconds - 2))
      const delay = bot.minTime + Math.random() * (maxDelay - bot.minTime)
      timers.push(
        setTimeout(() => {
          if (closed || !listener) return
          const correct = Math.random() < bot.accuracy
          const wrong = [0, 1, 2, 3].filter((i) => i !== question.answer)
          const choice = correct ? question.answer : wrong[Math.floor(Math.random() * wrong.length)]
          listener({
            q: index,
            choice,
            correct,
            points: correct ? scorePoints(seconds - delay, seconds) : 0,
            time: +delay.toFixed(1),
          })
        }, delay * 1000),
      )
    },
    sendAnswer() {},
    onOpponentAnswer(cb) {
      listener = cb
      return () => {
        listener = null
      }
    },
    onOpponentLeave: () => () => {},
    leave() {
      this.close()
    },
    close() {
      closed = true
      timers.forEach(clearTimeout)
      timers = []
    },
  }
}

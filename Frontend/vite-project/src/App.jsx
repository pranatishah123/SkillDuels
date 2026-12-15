import { useCallback, useEffect, useRef, useState } from 'react'
import './components/styles.css'
import { clearDraft, loadCategories, logout, recordMatch, recoverInterrupted, restoreSession, retryPendingMatchResult, retryPendingMatchResults, submitMatchResult, useAuthState, useCurrentUser, useStore } from './components/store'
import { ToastProvider } from './components/Toast'
import { useToast } from './components/toastContext'
import AuthPage from './components/AuthPage'
import Landing from './components/Landing'
import Navbar from './components/Navbar'
import Dashboard from './components/Dashboard'
import Lobby from './components/Lobby'
import Match from './components/Match'
import Result from './components/Result'
import Leaderboard from './components/Leaderboard'
import Profile from './components/Profile'
import AdminPanel from './components/AdminPanel'
import { Icon } from './components/Icons'
import { formatNumber } from './components/utils'

const TITLES = {
  '/': 'Home',
  '/login': 'Log in',
  '/signup': 'Create account',
  '/play': 'Play',
  '/match': 'Duel',
  '/result': 'Result',
  '/leaderboard': 'Leaderboard',
  '/profile': 'Profile',
  '/admin': 'Admin panel',
}

// Tiny hash router: "#/play?cat=technical" -> { path: '/play', query: { cat: 'technical' } }
function parseHash() {
  const raw = window.location.hash.replace(/^#/, '') || '/'
  const [path, qs = ''] = raw.split('?')
  return { path, query: Object.fromEntries(new URLSearchParams(qs)) }
}

function useRoute() {
  const [route, setRoute] = useState(parseHash)
  useEffect(() => {
    const onChange = () => setRoute(parseHash())
    window.addEventListener('hashchange', onChange)
    return () => window.removeEventListener('hashchange', onChange)
  }, [])
  const navigate = useCallback((to) => {
    window.location.hash = to
  }, [])
  return [route, navigate]
}

function Shell() {
  const toast = useToast()
  const user = useCurrentUser()
  const { status: authStatus, error: authError } = useAuthState()
  const { categoriesStatus, categoriesError } = useStore()
  const [route, navigate] = useRoute()
  const [match, setMatch] = useState(null) // config of the duel in progress
  const [outcome, setOutcome] = useState(null) // { summary, res } of the last duel
  const [resultSync, setResultSync] = useState(null)
  const mainRef = useRef(null)

  useEffect(() => {
    restoreSession()
    loadCategories()
  }, [])

  // Save any duel that was interrupted (closed tab, lost connection) before this sign-in.
  const userId = user?.id
  useEffect(() => {
    if (!userId) return
    let onlineRetry
    let disposed = false
    retryPendingMatchResults().then((failed) => {
      if (!failed || disposed) return
      onlineRetry = () => retryPendingMatchResults()
      window.addEventListener('online', onlineRetry, { once: true })
    })
    const summary = recoverInterrupted(userId)
    if (summary) toast(`Your interrupted duel was saved. You kept +${formatNumber(summary.xpGained)} XP.`, 'info')
    return () => {
      disposed = true
      if (onlineRetry) window.removeEventListener('online', onlineRetry)
    }
  }, [userId, toast])

  // Page title and keyboard focus follow navigation.
  useEffect(() => {
    document.title = `${TITLES[route.path] || 'SkillDuels'} - SkillDuels`
    if (route.path !== '/match') mainRef.current?.focus({ preventScroll: true })
    window.scrollTo(0, 0)
  }, [route.path])

  useEffect(() => {
    if (userId && (route.path === '/login' || route.path === '/signup')) navigate('/')
  }, [userId, route.path, navigate])

  const startMatch = useCallback(
    (config) => {
      setMatch(config)
      setOutcome(null)
      navigate('/match')
    },
    [navigate],
  )

  const retryResult = useCallback(async (matchId, resultPayload) => {
    setResultSync({ matchId, status: 'saving' })
    try {
      await retryPendingMatchResult(matchId, resultPayload)
      clearDraft(userId)
      setResultSync({ matchId, status: 'saved' })
    } catch (error) {
      setResultSync({ matchId, status: 'error', pendingSaved: error.pendingSaved, message: error.message || 'The result could not be saved. Please try again.' })
    }
  }, [userId])

  const finishMatch = useCallback(
    (res) => {
      const summary = recordMatch(userId, res)
      setResultSync({ matchId: res.matchId, status: 'saving' })
      submitMatchResult(res)
        .then(() => {
          clearDraft(userId)
          setResultSync({ matchId: res.matchId, status: 'saved' })
        })
        .catch((error) => {
          setResultSync({ matchId: res.matchId, status: 'error', pendingSaved: error.pendingSaved, message: error.message || 'The result could not be saved. Please try again.' })
          toast(`${error.message || 'The duel result could not be saved.'} You can retry from the results screen.`, 'error')
          const retryWhenOnline = () => retryResult(res.matchId, res)
          window.addEventListener('online', retryWhenOnline, { once: true })
        })
      setMatch(null)
      setOutcome({ summary, res })
      navigate('/result')
    },
    [navigate, retryResult, toast, userId],
  )

  const handleLogout = () => {
    logout()
    setMatch(null)
    setOutcome(null)
    navigate('/')
    toast('You are logged out.', 'info')
  }

  if (!user) return (
    <>
      {authError && <div className="form-alert" role="alert">{authError}</div>}
      {categoriesStatus === 'loading' && <p className="panel-note" role="status">Loading categories…</p>}
      {categoriesError && <div className="form-alert" role="alert">Categories could not be loaded: {categoriesError} <button type="button" className="text-link" onClick={loadCategories}>Try again</button></div>}
      {authStatus === 'loading'
        ? <main className="main" role="status">Restoring your session…</main>
        : route.path === '/login' || route.path === '/signup'
          ? <AuthPage key={route.path} initialMode={route.path === '/signup' ? 'register' : 'login'} navigate={navigate} />
          : <Landing navigate={navigate} />}
    </>
  )

  let path = route.path
  if (!TITLES[path] || path === '/login' || path === '/signup') path = '/'
  if (path === '/admin' && user.role !== 'admin') path = '/'
  if (path === '/match' && !match) path = '/play'
  if (path === '/result' && !outcome) path = '/'
  if (user.role === 'admin' && ['/play', '/match', '/result', '/profile'].includes(path)) path = '/admin'
  if (user.role === 'admin' && path === '/') path = '/admin'

  const inMatch = path === '/match'

  return (
    <>
      <a className="skip-link" href="#main" onClick={(e) => { e.preventDefault(); mainRef.current?.focus() }}>
        Skip to content
      </a>
      {!inMatch && <Navbar user={user} path={path} onLogout={handleLogout} />}
      {categoriesStatus === 'loading' && <p className="panel-note" role="status">Loading categories…</p>}
      {categoriesError && <div className="form-alert" role="alert">Categories could not be loaded: {categoriesError} <button type="button" className="text-link" onClick={loadCategories}>Try again</button></div>}
      <main id="main" ref={mainRef} tabIndex={-1} className={inMatch ? 'main main-match' : 'main'}>
        {path === '/' && <Dashboard user={user} navigate={navigate} />}
        {path === '/play' && <Lobby user={user} query={route.query} onStart={startMatch} />}
        {path === '/match' && <Match key={match.matchId} config={match} onFinish={finishMatch} />}
        {path === '/result' && <Result outcome={outcome} user={user} navigate={navigate} sync={resultSync?.matchId === outcome.res.matchId ? resultSync : null} onRetry={() => retryResult(outcome.res.matchId, outcome.res)} />}
        {path === '/leaderboard' && <Leaderboard user={user} />}
        {path === '/profile' && <Profile user={user} navigate={navigate} />}
        {path === '/admin' && <AdminPanel />}
      </main>
      {!inMatch && (
        <footer className="footer">
          <Icon name="swords" size={16} /> SkillDuels. Learn by competing.
        </footer>
      )}
    </>
  )
}

export default function App() {
  return (
    <ToastProvider>
      <Shell />
    </ToastProvider>
  )
}

import { useCallback, useEffect, useRef, useState } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { Copy, Check, Play, LogOut, Crown, Ghost, RotateCcw, Zap, Skull, Siren, Volume2, VolumeX } from 'lucide-react'
import { supabase } from '../lib/supabaseClient.js'
import { friendlyRpcError } from '../lib/rpcErrors.js'
import { sound } from '../lib/sound.js'
import { useToast } from '../context/ToastContext.jsx'
import { useLang } from '../context/LanguageContext.jsx'
import { useMundassRoom } from '../hooks/useMundassRoom.js'
import AppNav from '../components/AppNav.jsx'
import Avatar from '../components/Avatar.jsx'
import Confetti from '../components/Confetti.jsx'
import MundassCanvas from '../games/mundass/MundassCanvas.jsx'
import MeetingOverlay from '../games/mundass/MeetingOverlay.jsx'
import TaskModal from '../games/mundass/minigames.jsx'
import BeanPortrait from '../games/mundass/BeanPortrait.jsx'
import { MANHOLES } from '../games/mundass/map.js'

// المندس room: lobby → the hara (canvas + HUD) → meetings → end reveal.
// All authority is server-side (mundass-action); this page renders state and
// forwards intents. The role banner + kill/sabotage controls key off `me` (my
// secret view) — nothing role-shaped exists for other players in the DOM.

const MIN_PLAYERS = 4

export default function MundassRoom() {
  const { roomId } = useParams()
  const navigate = useNavigate()
  const toast = useToast()
  const { t, lang, dir } = useLang()
  const {
    room, players, me, online, loading, error, connState, myId,
    refetch, sendAction, sendBroadcast, onMessage, serverNow,
  } = useMundassRoom(roomId)

  const state = room?.state || {}
  const phase = state.phase || 'lobby'
  // Once a game has been dealt, anyone who is not alive in it is a ghost: killed,
  // voted out, left — or never dealt in at all (they joined but were away at the
  // start). That last case used to count as "alive": drawn on everyone's screen
  // and offered as a kill target the server then refused.
  const dealt = !!state.alive && Object.keys(state.alive).length > 0
  const iAmAlive = dealt && state.alive[myId] === true
  const iAmGhost = dealt && !iAmAlive
  const isMundass = me?.role === 'mundass'

  // Refs the canvas loop reads every frame without re-rendering React.
  const stateRef = useRef(state)
  const meRef = useRef(me || {})
  stateRef.current = state
  meRef.current = me || {}
  const canvasRef = useRef(null)

  const [nearest, setNearest] = useState(null)
  const [killTarget, setKillTarget] = useState(null)
  const [openTask, setOpenTask] = useState(null) // task id | 'fix'
  const [chat, setChat] = useState([])
  const [roleCard, setRoleCard] = useState(false)
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const [roomChip, setRoomChip] = useState(null) // the room I'm standing in
  const [died, setDied] = useState(false) // "you were killed" card
  const [muted, setMuted] = useState(sound.getMuted())
  const [, forceTick] = useState(0) // 1s HUD ticker (cooldown ring)

  const joinedRef = useRef(false)
  const closedToastRef = useRef(false)
  const roleShownRef = useRef(null)
  const prevPhaseRef = useRef(phase)
  const prevAliveRef = useRef(false) // becomes true only once I am dealt in and alive
  const prevSabotageRef = useRef(null)
  const prevStageRef = useRef(null)
  const endSoundRef = useRef(false)

  // Audio: arm the one-time unlock gesture + mirror mute state for the toggle.
  useEffect(() => {
    sound.installUnlock()
    return sound.subscribe(setMuted)
  }, [])

  // ---- lifecycle: auto-join from a shared link, best-effort leave ----
  useEffect(() => {
    if (!room || !myId || joinedRef.current) return
    const amMember = players.some((p) => p.profile_id === myId)
    if (!amMember && room.status === 'lobby' && room.code) {
      joinedRef.current = true
      supabase.rpc('mundass_join', { p_code: room.code }).then(
        () => refetch(),
        (err) => toast(err?.message || t('mundass.err.join'), 'error'),
      )
    }
  }, [room, players, myId, refetch, toast, t])

  // Leaving the page gives up my seat only while the room is still a LOBBY. In a
  // running game, going back or switching page must NOT cost the seat: it is held
  // for 2 minutes and any check-in restores it (migration 0031). The Leave button
  // (leave(), below) still leaves at once.
  const statusRef = useRef(null)
  if (room?.status) statusRef.current = room.status
  useEffect(() => {
    return () => {
      if (statusRef.current === 'lobby') supabase.rpc('mundass_leave', { p_room: roomId }).then(() => {}, () => {})
    }
  }, [roomId])

  // Server-closed toast (sweep/admin), draw-style.
  useEffect(() => {
    if (!room?.closed_reason || closedToastRef.current) return
    closedToastRef.current = true
    toast(t(room.closed_reason === 'admin' ? 'mundass.closedAdmin' : 'mundass.closedInactive'), 'info')
  }, [room?.closed_reason, toast, t])

  // ---- role card: shown once per game start ----
  useEffect(() => {
    if (phase !== 'playing' && phase !== 'meeting') return
    if (!me?.role || roleShownRef.current === state.startedAt) return
    roleShownRef.current = state.startedAt
    setRoleCard(true)
    const to = setTimeout(() => setRoleCard(false), 3500)
    return () => clearTimeout(to)
  }, [me?.role, phase, state.startedAt])

  // ---- respawn at the courtyard on start and after every meeting ----
  useEffect(() => {
    const prev = prevPhaseRef.current
    prevPhaseRef.current = phase
    const idx = Math.max(0, players.findIndex((p) => p.profile_id === myId))
    if ((prev === 'lobby' && phase === 'playing') || (prev === 'meeting' && phase === 'playing')) {
      canvasRef.current?.respawn(idx, Math.max(1, players.length))
      setOpenTask(null)
    }
    if (phase === 'meeting' && prev !== 'meeting') {
      setOpenTask(null)
      setChat([]) // each meeting gets a fresh council log
      sound.play(state.meeting?.kind === 'body' ? 'munBody' : 'munMihbash')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, players, myId])

  // ---- event sounds + "you were killed" card (state-transition driven, so
  // every client hears its own view of the moment regardless of who acted) ----
  useEffect(() => {
    // "was alive" means actually dealt in and alive — a spectator who was never
    // in the game must not get the "you were killed" card when it starts.
    const wasAlive = prevAliveRef.current
    prevAliveRef.current = iAmAlive
    if (wasAlive && iAmGhost && phase === 'playing') {
      // killed in the dark (ejections announce themselves in the reveal)
      sound.play('munKill')
      setDied(true)
      const to = setTimeout(() => setDied(false), 2600)
      return () => clearTimeout(to)
    }
  }, [iAmGhost, iAmAlive, phase])

  useEffect(() => {
    const prev = prevSabotageRef.current
    prevSabotageRef.current = state.sabotage
    if (phase !== 'playing' && phase !== 'meeting') return
    if (!prev && state.sabotage === 'power') sound.play('munSabotage')
    if (prev === 'power' && !state.sabotage && phase === 'playing') sound.play('munFixed')
  }, [state.sabotage, phase])

  useEffect(() => {
    const prev = prevStageRef.current
    prevStageRef.current = state.meeting?.stage || null
    if (state.meeting?.stage === 'reveal' && prev !== 'reveal') {
      sound.play('munVote')
      if (state.meeting?.result?.ejected) setTimeout(() => sound.play('munEject'), 350)
    }
  }, [state.meeting?.stage, state.meeting?.result])

  useEffect(() => {
    if (room?.status !== 'finished' || endSoundRef.current) return
    endSoundRef.current = true
    const winner = state.winner || room.winner
    const iWon = winner && me?.role && (winner === 'mundass') === (me.role === 'mundass')
    sound.play(iWon ? 'win' : 'munLose')
  }, [room?.status, state.winner, room?.winner, me?.role])

  // ---- meeting chat over the ephemeral bus ----
  useEffect(() => {
    return onMessage((msg) => {
      if (msg?.t !== 'chat') return
      setChat((c) => [...c.slice(-80), msg])
    })
  }, [onMessage])

  const myName = useCallback(() => {
    const p = players.find((pp) => pp.profile_id === myId)
    return p?.profile?.global_name || p?.profile?.username || '؟'
  }, [players, myId])

  const sendChat = useCallback((text) => {
    const msg = { t: 'chat', name: myName(), text, ghost: iAmGhost }
    sendBroadcast(msg)
    setChat((c) => [...c.slice(-80), msg]) // self:false → echo locally
  }, [sendBroadcast, myName, iAmGhost])

  // ---- 1s HUD ticker (kill cooldown, sabotage pulse) ----
  useEffect(() => {
    if (phase !== 'playing') return undefined
    const iv = setInterval(() => forceTick((n) => n + 1), 1000)
    return () => clearInterval(iv)
  }, [phase])

  // ---- actions ----
  // Returns true when the server accepted the action.
  const act = useCallback(async (action, args) => {
    const { error: err } = await sendAction(action, args)
    if (!err) return true
    if (err === 'slow' || err === 'busy') toast(friendlyRpcError(err, t), 'error') // no answer / lost a race
    else if (err !== 'not_allowed') toast(t(`mundass.rej.${err}`) === `mundass.rej.${err}` ? err : t(`mundass.rej.${err}`), 'error')
    return false
  }, [sendAction, toast, t])

  const useNearest = useCallback(() => {
    if (!nearest) return
    if (nearest.kind === 'task') { sound.play('select'); setOpenTask(nearest.taskId) }
    else if (nearest.kind === 'breaker') { sound.play('select'); setOpenTask('fix') }
    else if (nearest.kind === 'report') { sound.play('munBody'); act('report', { victim: nearest.victim }) }
    else if (nearest.kind === 'mihbash') { act('emergency') }
    else if (nearest.kind === 'manhole') {
      sound.play('select')
      const next = MANHOLES[(nearest.index + 1) % MANHOLES.length]
      canvasRef.current?.teleport(next.x, next.y + 60)
    }
  }, [nearest, act])

  const doKill = useCallback(() => {
    if (!killTarget) return
    sound.play('munKill')
    act('kill', { victim: killTarget.victim, x: Math.round(killTarget.x), y: Math.round(killTarget.y) })
  }, [killTarget, act])

  // Keyboard: E / Space = use, Q = kill (mundass).
  useEffect(() => {
    const onKey = (e) => {
      if (phase !== 'playing' || openTask) return
      const k = e.key.toLowerCase()
      if (k === 'e' || k === ' ') useNearest()
      if (k === 'q' && isMundass && killTarget) doKill()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [phase, openTask, useNearest, isMundass, killTarget, doKill])

  const taskDone = useCallback(async (taskId) => {
    setOpenTask(null)
    if (taskId === 'fix') { act('fix_sabotage'); return }
    // The "task complete" chime only plays once the server has counted it. It used
    // to play straight away, even when the action was then dropped.
    if (await act('task_done', { taskId })) sound.play('munTask')
  }, [act])

  const copyInvite = async () => {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/mundass/${roomId}`)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
      toast(t('mundass.linkCopied'), 'success')
    } catch { /* ignore */ }
  }

  const start = async () => {
    setBusy(true)
    await act('start')
    setBusy(false)
  }

  const reset = async () => {
    setBusy(true)
    const { error: err } = await supabase.rpc('mundass_reset', { p_room: roomId })
    setBusy(false)
    if (err) toast(err.message, 'error')
    else refetch()
  }

  const leave = async () => {
    // Tell the game itself first, so I am taken out at once (my unfinished tasks
    // leave the total, a vote stops waiting for me). Then give up the seat.
    if (room?.status === 'playing') await sendAction('leave')
    await supabase.rpc('mundass_leave', { p_room: roomId }).then(() => {}, () => {})
    navigate('/mundass')
  }

  // ---------------- render ----------------
  if (loading) return <div className="page-loader"><div className="spinner" /></div>
  if (error || !room) {
    return (
      <>
        <AppNav />
        <main className="app-main"><div className="app-wrap" dir={dir}>
          <div className="panel" style={{ textAlign: 'center', padding: 40 }}>
            <p>{error || t('mundass.err.notFound')}</p>
            <button className="btn btn-line" onClick={() => navigate('/mundass')}>{t('mundass.back')}</button>
          </div>
        </div></main>
      </>
    )
  }

  const presentCount = players.filter((p) => p.is_present).length
  const iAmHost = room.host === myId

  // ---- LOBBY ----
  if (room.status === 'lobby') {
    return (
      <>
        <AppNav />
        <main className="app-main">
          <div className="app-wrap" dir={dir}>
            <div className="mun-lobby panel">
              <div className="mun-lobby-head">
                <h2><Ghost size={22} /> {t('mundass.title')}</h2>
                <div className="mun-code-row">
                  <span className="mun-code">{room.code}</span>
                  <button className="btn btn-line btn-sm" onClick={copyInvite}>
                    {copied ? <Check size={14} /> : <Copy size={14} />} {t('mundass.invite')}
                  </button>
                </div>
              </div>
              <p className="mun-lobby-sub">
                {t('mundass.lobbyRules', { n: MIN_PLAYERS })}
              </p>
              <div className="mun-lobby-players">
                {players.map((p) => (
                  <div key={p.profile_id} className={`mun-lobby-player ${p.is_present ? '' : 'away'}`}>
                    <BeanPortrait colorIndex={p.color} size={40} />
                    <Avatar profile={p.profile} size="sm" />
                    <span className="mun-lobby-name">
                      {p.profile?.global_name || p.profile?.username}
                      {p.profile_id === room.host && <Crown size={13} className="mun-crown" />}
                    </span>
                    <span className={online.includes(p.profile_id) ? 'dot-online' : 'dot-offline'} />
                  </div>
                ))}
              </div>
              <div className="mun-lobby-actions">
                {iAmHost ? (
                  <button className="btn btn-green" onClick={start} disabled={busy || presentCount < MIN_PLAYERS}>
                    <Play size={16} /> {presentCount < MIN_PLAYERS
                      ? t('mundass.needPlayers', { n: MIN_PLAYERS - presentCount })
                      : t('mundass.startGame')}
                  </button>
                ) : (
                  <span className="mun-lobby-wait">{t('mundass.waitingHost')}</span>
                )}
                <button className="btn btn-line" onClick={leave}><LogOut size={15} /> {t('mundass.leave')}</button>
              </div>
            </div>
          </div>
        </main>
      </>
    )
  }

  // ---- FINISHED ----
  if (room.status === 'finished') {
    const winner = state.winner || room.winner
    const reveal = state.reveal || {}
    const iWon = winner && ((winner === 'mundass') === (me?.role === 'mundass')) && me?.role
    return (
      <>
        <AppNav />
        {iWon && <Confetti />}
        <main className="app-main">
          <div className="app-wrap" dir={dir}>
            <div className="mun-end panel">
              <div className={`mun-end-banner ${winner === 'mundass' ? 'mundass' : 'crew'}`}>
                {winner === 'mundass' ? t('mundass.mundassWin') : t('mundass.crewWin')}
              </div>
              <div className="mun-end-list">
                {players.map((p) => (
                  <div key={p.profile_id} className={`mun-end-row ${reveal[p.profile_id] === 'mundass' ? 'was-mundass' : ''}`}>
                    <BeanPortrait colorIndex={p.color} size={40} />
                    <Avatar profile={p.profile} size="sm" />
                    <span className="mun-lobby-name">{p.profile?.global_name || p.profile?.username}</span>
                    <span className={`mun-end-role ${reveal[p.profile_id] === 'mundass' ? 'mundass' : ''}`}>
                      {reveal[p.profile_id] === 'mundass' ? `🕵️ ${t('mundass.roleMundass')}` : t('mundass.roleCrew')}
                    </span>
                  </div>
                ))}
              </div>
              <div className="mun-lobby-actions">
                {iAmHost && (
                  <button className="btn btn-green" onClick={reset} disabled={busy}>
                    <RotateCcw size={15} /> {t('mundass.playAgain')}
                  </button>
                )}
                <button className="btn btn-line" onClick={() => navigate('/mundass')}>{t('mundass.back')}</button>
              </div>
            </div>
          </div>
        </main>
      </>
    )
  }

  // ---- PLAYING / MEETING ----
  const killCdLeft = isMundass && me?.killCooldownUntil
    ? Math.max(0, Math.ceil((me.killCooldownUntil - serverNow()) / 1000))
    : 0
  const killCdFrac = isMundass && room.kill_cooldown_seconds
    ? Math.min(1, killCdLeft / room.kill_cooldown_seconds)
    : 0
  const sabCdLeft = isMundass && state.sabotageCdUntil
    ? Math.max(0, Math.ceil((state.sabotageCdUntil - serverNow()) / 1000))
    : 0
  const frozen = phase === 'meeting' || !!openTask || roleCard
  const useLabel = !nearest ? '' : nearest.kind === 'task' ? t('mundass.doTask')
    : nearest.kind === 'report' ? t('mundass.report')
    : nearest.kind === 'mihbash' ? (me?.emergencyUsed ? t('mundass.mihbashUsed') : t('mundass.bangMihbash'))
    : nearest.kind === 'breaker' ? t('mundass.fixPower')
    : t('mundass.useManhole')

  return (
    <div className="mun-game" dir={dir}>
      <MundassCanvas
        ref={canvasRef}
        myId={myId}
        players={players}
        stateRef={stateRef}
        meRef={meRef}
        frozen={frozen}
        sendBroadcast={sendBroadcast}
        onMessage={onMessage}
        onNearest={setNearest}
        onKillTarget={setKillTarget}
        onRoom={setRoomChip}
        lang={lang}
      />

      {/* top HUD: task bar + status */}
      <div className="mun-hud-top">
        <button className="mun-hud-quit" onClick={leave} title={t('mundass.leave')}><LogOut size={15} /></button>
        <button
          className="mun-hud-quit"
          onClick={() => sound.toggleMute()}
          title={muted ? 'unmute' : 'mute'}
        >
          {muted ? <VolumeX size={15} /> : <Volume2 size={15} />}
        </button>
        <div className="mun-taskbar">
          <div className="mun-taskbar-label">
            {t('mundass.taskBar')}
            <span className="mun-taskbar-count">{state.tasksDone || 0}/{state.tasksTotal || 0}</span>
          </div>
          <div className="mun-taskbar-track">
            <div
              className="mun-taskbar-fill"
              style={{ width: `${state.tasksTotal ? (100 * (state.tasksDone || 0)) / state.tasksTotal : 0}%` }}
            />
          </div>
        </div>
        {roomChip && (
          <span className="mun-roomchip">{lang === 'ar' ? roomChip.ar : roomChip.en}</span>
        )}
        {connState !== 'live' && <span className="mun-conn">{t('mundass.reconnecting')}</span>}
      </div>

      {/* my tasks */}
      {me?.tasks?.length > 0 && (
        <div className="mun-tasklist">
          <div className="mun-tasklist-head">
            {isMundass ? t('mundass.fakeTasks') : t('mundass.yourTasks')}
          </div>
          {me.tasks.map((task) => (
            <div key={task.id} className={`mun-tasklist-item ${task.done ? 'done' : ''}`}>
              {task.done ? '✓ ' : '• '}
              {t(`mundass.task.${task.id}`)}
            </div>
          ))}
        </div>
      )}

      {/* sabotage banner */}
      {state.sabotage === 'power' && (
        <div className="mun-sabotage-banner">⚡ {t('mundass.powerCut')}</div>
      )}
      {iAmGhost && <div className="mun-ghost-banner">👻 {t('mundass.ghostHint')}</div>}

      {/* bottom-right actions */}
      <div className="mun-hud-actions">
        {isMundass && !iAmGhost && (
          <>
            <button
              className="mun-act mun-act-sabotage"
              disabled={!!state.sabotage || sabCdLeft > 0}
              onClick={() => act('sabotage')}
              title={t('mundass.sabotage')}
            >
              {sabCdLeft > 0 && !state.sabotage ? <span className="mun-cd sm">{sabCdLeft}</span> : <Zap size={22} />}
            </button>
            <button
              className={`mun-act mun-act-kill ${killTarget && !killCdLeft ? 'ready' : ''}`}
              disabled={!killTarget || killCdLeft > 0}
              onClick={doKill}
              style={killCdLeft > 0 ? {
                background: `conic-gradient(rgba(255,120,120,.28) ${Math.round(killCdFrac * 360)}deg, rgba(120,30,30,.92) 0deg)`,
              } : undefined}
            >
              {killCdLeft > 0 ? <span className="mun-cd">{killCdLeft}</span> : <Skull size={24} />}
            </button>
          </>
        )}
        {nearest && (
          <button className="mun-act mun-act-use" onClick={useNearest}>
            {nearest.kind === 'report' ? <Siren size={22} /> : null} {useLabel}
          </button>
        )}
      </div>

      {/* "you were killed" card */}
      {died && (
        <div className="mun-diedcard">
          <div className="mun-diedcard-skull">☠</div>
          <div className="mun-diedcard-title">{t('mundass.youWereKilled')}</div>
          <div className="mun-diedcard-sub">{t('mundass.ghostHint')}</div>
        </div>
      )}

      {/* role card */}
      {roleCard && me?.role && (
        <div className={`mun-rolecard ${isMundass ? 'mundass' : 'crew'}`}>
          <div className="mun-rolecard-title">
            {isMundass ? t('mundass.youAreMundass') : t('mundass.youAreCrew')}
          </div>
          <div className="mun-rolecard-sub">
            {isMundass ? t('mundass.mundassGoal') : t('mundass.crewGoal')}
          </div>
          {isMundass && me.mates?.length > 0 && (
            <div className="mun-rolecard-mates">
              {t('mundass.yourMate')}: {me.mates.map((uid) => {
                const p = players.find((pp) => pp.profile_id === uid)
                return p?.profile?.global_name || p?.profile?.username
              }).filter(Boolean).join('، ')}
            </div>
          )}
        </div>
      )}

      {/* task minigame */}
      {openTask && (
        <TaskModal taskId={openTask} lang={lang} t={t} onDone={taskDone} onClose={() => setOpenTask(null)} />
      )}

      {/* meeting */}
      {phase === 'meeting' && (
        <MeetingOverlay
          state={state}
          players={players}
          myId={myId}
          iAmGhost={iAmGhost}
          serverNow={serverNow}
          onVote={(target) => { sound.play('select'); act('vote', { target }) }}
          chat={chat}
          onSendChat={sendChat}
          t={t}
          lang={lang}
          dir={dir}
        />
      )}
    </div>
  )
}

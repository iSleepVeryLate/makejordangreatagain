// Every server call a signed-in player's browser can make still gets an answer —
// and every back door stays shut.
//
// After a permissions change the risk is the opposite of a hole: a legitimate
// button that suddenly says "permission denied". This drill presses them all
// through real sessions. A game rule saying "not your turn" or "too early" is a
// fine answer here; a refusal for lack of permission is not.
export const title = 'Every button still gets an answer; every back door stays shut'
export const needs = 4

const denied = (r) => /permission denied|not allowed to|insufficient privilege/i.test(r?.error || '')

export async function run({ bots: [a, b, c, d], report }) {
  const press = async (label, promise) => {
    const r = await promise
    report.ok(label, !denied(r), denied(r) ? r.error : r.error ? `answered: ${String(r.error).slice(0, 60)}` : '')
    return r
  }
  const shut = async (label, promise) => {
    const r = await promise
    report.ok(label, denied(r), denied(r) ? '' : r.error ? `answered instead of refusing: ${String(r.error).slice(0, 50)}` : 'IT RAN')
  }

  // ---- two-player games ----
  const m = await press('open a trivia game', a.rpc('create_room', { p_game_type: 'trivia', p_is_private: true }))
  const id = m.data?.id
  await press('join it', b.rpc('join_by_id', { p_match_id: id }))
  await press('answer a trivia question', a.rpc('trivia_answer', { p_match_id: id, p_choice: 0 }))
  const { error: qErr } = await a.client.from('trivia_public').select('id').limit(1)
  report.ok('read the trivia questions', !qErr, qErr?.message)
  await press('heartbeat ("I am still here")', a.rpc('room_heartbeat', { p_system: 'match', p_room: id }))
  await press('check the timeout clock', a.rpc('match_grace_status', { p_match: id }))
  await press('claim a timeout', a.rpc('claim_timeout', { p_match_id: id }))
  await press('resign', b.rpc('resign', { p_match_id: id }))
  await press('read the live game counts', a.rpc('live_game_counts'))
  const { error: lbErr } = await a.client.from('leaderboard').select('profile_id').limit(1)
  report.ok('read the leaderboard', !lbErr, lbErr?.message)
  const { error: gsErr } = await a.client.from('game_stats').select('profile_id').limit(1)
  report.ok('read player ratings', !gsErr, gsErr?.message)

  // ---- challenges + notifications ----
  const ch = await press('challenge another player', a.rpc('create_challenge', { p_to: b.id, p_game_type: 'tictactoe' }))
  await press('accept a challenge', b.rpc('respond_challenge', { p_challenge_id: ch.data?.id, p_accept: true }))
  const ch2 = await press('send a second challenge', a.rpc('create_challenge', { p_to: c.id, p_game_type: 'connect_four' }))
  await press('cancel a challenge', a.rpc('cancel_challenge', { p_challenge_id: ch2.data?.id }))
  const { error: nErr } = await b.client.from('notifications').select('id').limit(5)
  report.ok('read my notifications', !nErr, nErr?.message)
  await press('mark notifications as read', b.rpc('mark_notifications_read', { p_ids: null }))

  // ---- Draw & Guess ----
  const dr = await press('open a Draw & Guess room', a.rpc('draw_create_room', { p_lang: 'en', p_total_rounds: 1, p_round_seconds: 30 }))
  const draw = dr.data?.id
  await press('join it by code', b.rpc('draw_join', { p_code: dr.data?.code }))
  await press('a third player joins', c.rpc('draw_join', { p_code: dr.data?.code }))
  const started = await press('start the game', a.rpc('draw_start', { p_room: draw }))
  const drawer = [a, b, c].find((x) => x.id === started.data?.drawer)
  const guesser = [a, b, c].find((x) => x.id !== started.data?.drawer)
  if (report.ok('the game knows whose turn it is to draw', !!drawer)) {
    const view = await press('the drawer sees the word choices', drawer.rpc('draw_drawer_view', { p_room: draw }))
    const chosen = await press('the drawer picks a word', drawer.rpc('draw_choose_word', { p_room: draw, p_choice_idx: 0 }))
    const word = chosen.data?.word || view.data?.choices?.[0]
    const guess = await press('a player guesses', guesser.rpc('draw_guess', { p_room: draw, p_text: String(word || 'guess') }))
    report.ok('a correct guess is recognised', !!word && !guess.error, guess.error || (word ? '' : 'no word returned'))
    const { data: players } = await a.client.from('draw_players').select('profile_id,score,guessed_at').eq('room_id', draw)
    report.ok('the scores are readable by the players', (players || []).length === 3)
  }
  await press('ask the server to move the round on', a.rpc('draw_advance', { p_room: draw }))
  await press('leave the room', c.rpc('draw_leave', { p_room: draw }))
  await press('play again (reset)', a.rpc('draw_reset', { p_room: draw }))

  // ---- Monopoly lobby ----
  const mo = await press('open a Monopoly room', a.rpc('monopoly_create_room', { p_turn_seconds: 20 }))
  const mono = mo.data?.id
  await press('join it by code', b.rpc('monopoly_join', { p_code: mo.data?.code }))
  await press('pick a token', b.rpc('monopoly_set_token', { p_room: mono, p_token: 'hat' }))
  const mStart = await press('start through the game engine', a.fn('monopoly-action', { room_id: mono, action: 'start' }))
  report.ok('the Monopoly engine starts the game', mStart.data?.room?.status === 'playing', mStart.error)
  await press('leave the game', b.rpc('monopoly_leave', { p_room: mono }))
  await press('host resets', a.rpc('monopoly_reset', { p_room: mono }))

  // ---- Mundass ----
  const mu = await press('open a Mundass room', a.rpc('mundass_create_room', {}))
  const mund = mu.data?.id
  for (const p of [b, c, d]) await press(`${p.name} joins Mundass by code`, p.rpc('mundass_join', { p_code: mu.data?.code }))
  const uStart = await press('start through the game engine', a.fn('mundass-action', { room_id: mund, action: 'start' }))
  report.ok('the Mundass engine starts the game', uStart.data?.room?.status === 'playing', uStart.error || uStart.data?.error)
  const roles = await Promise.all([a, b, c, d].map((p) => p.rpc('mundass_me', { p_room: mund })))
  report.ok('each player can read their OWN role', roles.every((r) => !r.error && r.data), roles.find((r) => r.error)?.error)
  const kinds = roles.map((r) => r.data?.role).filter(Boolean)
  report.ok('exactly one of four is the mundass', kinds.filter((k) => k === 'mundass').length === 1, kinds.join(', '))
  await press('leave Mundass', d.rpc('mundass_leave', { p_room: mund }))
  await press('host resets Mundass', a.rpc('mundass_reset', { p_room: mund }))

  // ---- profile ----
  const me = await press('refresh my profile from Discord', a.rpc('sync_my_profile'))
  report.ok('it returns my own profile', me.data?.id === a.id)
  const admin = await a.rpc('room_admin_stats')
  report.ok('a non-admin is refused the admin statistics', !!admin.error, admin.error || 'IT RAN')

  // ---- the back doors, as a signed-in player IN the game ----
  await shut("reading everyone's Mundass roles is refused", a.rpc('mundass_load', { p_room: mund }))
  await shut('reading the Monopoly decks is refused', a.rpc('monopoly_load', { p_room: mono }))
  await shut('writing Monopoly state directly is refused', a.rpc('monopoly_commit', { p_room: mono, p_expected_seq: -1, p_patch: {} }))
  await shut('writing Mundass state directly is refused', a.rpc('mundass_commit', { p_room: mund, p_expected_seq: -1, p_patch: {} }))
  await shut('skipping a Draw turn the back way is refused', a.rpc('draw_advance_internal', { p_room: draw }))
  await shut('running the clean-up job is refused', a.rpc('sweep_all_rooms'))
  await shut('forging an audit-log entry is refused', a.rpc('log_room_event', { p_system: 'all', p_room: null, p_event: 'x', p_actor: null, p_payload: {} }))
  const { data: secrets, error: sErr } = await a.client.from('mundass_secrets').select('*').limit(5)
  report.ok("the table of everyone's secret roles is unreadable", !!sErr || (secrets || []).length === 0, sErr ? '' : `${(secrets || []).length} rows visible`)
  const { data: msec, error: msErr } = await a.client.from('monopoly_secrets').select('*').limit(5)
  report.ok('the table of Monopoly decks is unreadable', !!msErr || (msec || []).length === 0)

}

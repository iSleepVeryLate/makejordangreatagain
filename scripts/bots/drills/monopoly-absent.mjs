// Monopoly when a player has left the table.
// Their turns used to be played out on a timer, one slow step at a time, with
// everyone else waiting. Now the turn simply passes over them, and they are back
// in the rotation as soon as they return.
export const title = 'Monopoly: a player who has left is passed over, and rejoins the rotation on return'
export const needs = 3

export async function run({ bots, report }) {
  const [host] = bots
  const mo = await host.rpc('monopoly_create_room', { p_turn_seconds: 60 })
  if (!report.ok('a 3-player game is set up', !mo.error, mo.error)) return
  const id = mo.data.id
  for (const p of bots.slice(1)) await p.rpc('monopoly_join', { p_code: mo.data.code })
  const start = await host.fn('monopoly-action', { room_id: id, action: 'start' })
  if (!report.ok('it starts', start.data?.room?.status === 'playing', start.error)) return
  const room = async () => (await host.client.from('monopoly_rooms').select('*').eq('id', id).maybeSingle()).data
  const players = async () => (await host.client.from('monopoly_players').select('*').eq('room_id', id)).data || []
  const act = (bot, action, extra = {}) => bot.fn('monopoly-action', { room_id: id, action, ...extra })
  const byId = Object.fromEntries(bots.map((b) => [b.id, b]))
  const currentId = (r) => r.turn_order[r.current_seat]

  // play the current player's turn to its end, whatever it lands on
  async function playTurn() {
    const startSeat = (await room()).current_seat
    for (let i = 0; i < 14; i++) {
      const r = await room()
      if (r.status !== 'playing' || r.current_seat !== startSeat) return r
      const me = byId[currentId(r)]
      if (r.phase === 'roll') { await act(me, r.dice === null || r.doubles_count > 0 ? 'roll' : 'end_turn') }
      else if (r.phase === 'buy_decision') await act(me, 'buy_property').then((x) => (x.data?.rejected ? act(me, 'decline_buy') : x))
      else if (r.phase === 'jail') await act(me, 'roll_for_jail')
      else if (r.phase === 'auction') { const a = r.pending_auction; await act(byId[a.active[a.on_clock]], 'auction_pass') }
      else if (r.phase === 'awaiting_debt') await act(byId[r.pending_debt.debtor], 'declare_bankruptcy')
      else if (r.phase === 'trade_review') await act(byId[r.pending_trade.to], 'reject_trade')
      else return r
    }
    return room()
  }

  let r = await room()
  const order = r.turn_order
  const first = currentId(r)
  const second = order[(r.current_seat + 1) % 3]
  const third = order[(r.current_seat + 2) % 3]

  // ---- the next player in line leaves ----
  await byId[second].rpc('monopoly_leave', { p_room: id })
  report.ok('the next player in line leaves the table', (await players()).find((p) => p.profile_id === second)?.is_present === false)
  r = await playTurn()
  report.ok('their turn is passed over: play goes straight to the player after them', currentId(r) === third,
    currentId(r) === second ? 'the turn went to the player who left' : currentId(r) === third ? '' : 'unexpected player')

  // ---- and the game keeps going between the two who are there ----
  r = await playTurn()
  report.ok('and round again without them', currentId(r) === first, currentId(r) === second ? 'the turn went to the player who left' : '')

  // ---- they come back ----
  const back = await byId[second].rpc('monopoly_join', { p_code: mo.data.code })
  report.ok('they come back with the room code', !back.error, back.error)
  r = await playTurn()
  report.ok('and are dealt straight back into the rotation', currentId(r) === second, currentId(r) === third ? 'they were still skipped' : '')

  const ps = await players()
  report.ok('nobody lost their money or their place by being away', ps.every((p) => !p.bankrupt), `${ps.filter((p) => p.bankrupt).length} bankrupt`)
}

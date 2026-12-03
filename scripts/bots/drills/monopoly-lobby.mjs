// Monopoly: a room fills, the game starts through the real server engine, a
// player who closed their tab gets back in with the room code, and every
// player ends up looking at the same game.
import { until } from '../lib/session.mjs'

export const title = 'Monopoly: join, start, get back in by code, everyone in step'
export const needs = 4

const readRoom = async (bot, id) => (await bot.client.from('monopoly_rooms').select('*').eq('id', id).maybeSingle()).data
const readPlayers = async (bot, id) => (await bot.client.from('monopoly_players').select('*').eq('room_id', id).order('seat')).data || []

export async function run({ bots: [host, p2, p3, outsider], report }) {
  const made = await host.rpc('monopoly_create_room', {})
  if (!report.ok('host opens a Monopoly room', !made.error && !!made.data?.code, made.error)) return
  const { id, code } = made.data

  for (const p of [p2, p3]) {
    const j = await p.rpc('monopoly_join', { p_code: code })
    report.ok(`${p.name} joins with the room code`, !j.error, j.error)
  }
  report.ok('all three are at the table', (await readPlayers(host, id)).filter((p) => p.is_present).length === 3)

  const start = await host.fn('monopoly-action', { room_id: id, action: 'start' })
  if (!report.ok('the server starts the game', !start.error && start.data?.room?.status === 'playing', start.error)) return

  const inStep = async () => {
    const rooms = await Promise.all([host, p2, p3].map((b) => readRoom(b, id)))
    return rooms.every((r) => r && r.seq === rooms[0].seq && r.status === 'playing') ? rooms[0] : null
  }
  report.ok('all three see the game started, on the same step', !!(await until(inStep, { ms: 6000 })))

  // ---- closed the tab mid-game, came back with the code ----
  await p3.rpc('monopoly_leave', { p_room: id })
  const gone = (await readPlayers(host, id)).find((p) => p.profile_id === p3.id)
  report.ok('a player who leaves is marked away', gone?.is_present === false)
  const back = await p3.rpc('monopoly_join', { p_code: code })
  report.ok('typing the room code lets them back into the running game', !back.error, back.error)
  const here = (await readPlayers(host, id)).find((p) => p.profile_id === p3.id)
  report.ok('and they are marked as back at the table', here?.is_present === true)

  const stranger = await outsider.rpc('monopoly_join', { p_code: code })
  report.ok('someone who was never in the game cannot join mid-game', /already started/.test(stranger.error || ''), stranger.error || 'was let in')

  // ---- one real turn through the engine ----
  const room = await readRoom(host, id)
  const players = await readPlayers(host, id)
  const turnId = players.find((p) => p.seat === room.current_seat)?.profile_id
  const mover = [host, p2, p3].find((b) => b.id === turnId)
  const notMover = [host, p2, p3].find((b) => b.id !== turnId)

  const wrong = await notMover.fn('monopoly-action', { room_id: id, action: 'roll' })
  report.ok('rolling out of turn is refused', !!wrong.error || !!wrong.data?.rejected, wrong.error || wrong.data?.error || 'was accepted')

  const roll = await mover.fn('monopoly-action', { room_id: id, action: 'roll' })
  report.ok('the player whose turn it is can roll', !roll.error && !roll.data?.rejected && roll.data?.room?.seq > room.seq,
    roll.error || roll.data?.error || `step ${room.seq} → ${roll.data?.room?.seq}`)

  const after = await until(async () => {
    const rooms = await Promise.all([host, p2, p3].map((b) => readRoom(b, id)))
    return rooms.every((r) => r && r.seq === rooms[0].seq && r.seq > room.seq) ? rooms : null
  }, { ms: 6000 })
  report.ok('after the roll all three are on the same step again', !!after, after ? `step ${after[0].seq}` : 'screens disagree after 6 s')

  const positions = await Promise.all([host, p2, p3].map(async (b) => JSON.stringify((await readPlayers(b, id)).map((p) => [p.seat, p.position, p.cash]))))
  report.ok('all three see the same positions and money', positions.every((p) => p === positions[0]))
}

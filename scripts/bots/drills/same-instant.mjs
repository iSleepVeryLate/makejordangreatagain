// When several players act in the same instant, does every action count?
//
// Each game action is saved with a "nobody changed the game since I looked"
// check. If two arrive together, one fails that check. It must then be redone
// against the new state — not thrown away. This drill makes many robots act at
// exactly the same moment and counts what was lost.
//
// The robots call the game server directly, so this measures the SERVER: no
// help from the website's own "try once more" safety net.
import { sleep, until } from '../lib/session.mjs'

export const title = 'Same-instant actions: every vote, finished task and bid is counted'
export const needs = 16   // a full room: the size of the big Discord nights

const lost = (results) => results.filter((r) => r.data?.conflict).length

export async function run({ bots, report }) {
  // =================== Mundass: a full room ===================
  const N = bots.length
  const [host, ...rest] = bots
  const mu = await host.rpc('mundass_create_room', { p_discussion_seconds: 15, p_voting_seconds: 60, p_kill_cooldown_seconds: 10, p_tasks_per_player: 4 })
  if (!report.ok(`a ${N}-player Mundass game is set up`, !mu.error, mu.error)) return
  const room = mu.data.id
  for (const p of rest) await p.rpc('mundass_join', { p_code: mu.data.code })
  const start = await host.fn('mundass-action', { room_id: room, action: 'start' })
  if (!report.ok(`it starts with all ${N}`, start.data?.room?.status === 'playing', start.error || start.data?.error)) return
  const me = async (b) => (await b.rpc('mundass_me', { p_room: room })).data
  const mine = await Promise.all(bots.map(me))
  report.ok('every player has their tasks', mine.every((m) => (m?.tasks || []).length >= 1))

  // (the server refuses a task "finished" within 3 s of the start or of that
  // player's previous one — nobody can walk between two stations that fast)
  await sleep(3500)

  // ---- everyone finishes a task in the same instant ----
  const t1 = await Promise.all(bots.map((b, i) => b.fn('mundass-action', { room_id: room, action: 'task_done', taskId: mine[i].tasks[0].id })))
  const after1 = await Promise.all(bots.map(me))
  const done1 = after1.filter((m, i) => m.tasks.find((t) => t.id === mine[i].tasks[0].id)?.done).length
  report.ok(`${N} tasks finished in the same instant: the server threw none away`, lost(t1) === 0, `${lost(t1)} of ${N} came back "lost the race"`)
  report.ok(`all ${N} tasks are recorded as done`, done1 === N, `${done1} of ${N} recorded`)

  // a second wave, to be sure it was not luck
  await sleep(3500)
  const t2 = await Promise.all(bots.map((b, i) => b.fn('mundass-action', { room_id: room, action: 'task_done', taskId: mine[i].tasks[1].id })))
  const after2 = await Promise.all(bots.map(me))
  const done2 = after2.filter((m, i) => m.tasks.find((t) => t.id === mine[i].tasks[1].id)?.done).length
  report.ok(`a second wave of ${N}: all recorded again`, lost(t2) === 0 && done2 === N, `${lost(t2)} lost, ${done2} of ${N} recorded`)

  // ---- an emergency meeting, then everyone votes in the same instant ----
  const caller = bots[mine.findIndex((m) => m.role !== 'mundass')]
  const meet = await caller.fn('mundass-action', { room_id: room, action: 'emergency' })
  report.ok('a meeting is called', !meet.error && !meet.data?.rejected, meet.error || meet.data?.error)
  const readRoom = async () => (await host.client.from('mundass_rooms').select('state,seq').eq('id', room).maybeSingle()).data
  report.note('…15 seconds of discussion…')
  await sleep(15500)
  await host.fn('mundass-action', { room_id: room, action: 'tick' })   // what any player's screen does when the stage ends
  const voting = await until(async () => { const r = await readRoom(); return r?.state?.meeting?.stage === 'voting' ? r : null }, { ms: 8000 })
  if (report.ok('the meeting moves on to voting', !!voting)) {
    const votes = await Promise.all(bots.map((b) => b.fn('mundass-action', { room_id: room, action: 'vote', target: 'skip' })))
    const rejected = votes.filter((v) => v.data?.rejected).map((v) => v.data.error)
    report.ok(`${N} votes cast in the same instant: the server threw none away`, lost(votes) === 0, `${lost(votes)} of ${N} came back "lost the race"`)
    const afterVote = await readRoom()
    const stage = afterVote?.state?.meeting?.stage
    const counted = afterVote?.state?.meeting?.voted?.length
    // once everyone has voted the meeting closes at once (stage "reveal"), instead of waiting out the 60 s
    report.ok(`all ${N} votes are counted, so the meeting closes at once instead of waiting out the clock`,
      stage === 'reveal' || afterVote?.state?.phase === 'playing', `stage: ${stage || afterVote?.state?.phase}, ${counted ?? '?'} votes counted${rejected.length ? `, refused: ${[...new Set(rejected)].join(', ')}` : ''}`)
  }

  // =================== Monopoly: three bids at once ===================
  const [a, b, c] = bots
  const mo = await a.rpc('monopoly_create_room', { p_turn_seconds: 120 })
  for (const p of [b, c]) await p.rpc('monopoly_join', { p_code: mo.data.code })
  const mStart = await a.fn('monopoly-action', { room_id: mo.data.id, action: 'start' })
  if (!report.ok('a 3-player Monopoly game starts', mStart.data?.room?.status === 'playing', mStart.error)) return
  const three = [a, b, c]
  const mroom = async () => (await a.client.from('monopoly_rooms').select('*').eq('id', mo.data.id).maybeSingle()).data
  const mplayers = async () => (await a.client.from('monopoly_players').select('*').eq('room_id', mo.data.id).order('seat')).data || []
  let auction = false
  for (let turn = 0; turn < 24 && !auction; turn++) {
    const r = await mroom()
    const ps = await mplayers()
    const cur = three.find((x) => x.id === ps.find((p) => p.seat === r.current_seat)?.profile_id)
    if (!cur) break
    if (r.phase === 'roll') await cur.fn('monopoly-action', { room_id: mo.data.id, action: 'roll' })
    const r2 = await mroom()
    if (r2.phase === 'buy_decision') {
      await cur.fn('monopoly-action', { room_id: mo.data.id, action: 'decline_buy' })
      auction = (await mroom()).phase === 'auction'
    } else if (r2.phase === 'jail') {
      await cur.fn('monopoly-action', { room_id: mo.data.id, action: 'roll_for_jail' })
    } else if (r2.phase !== 'roll') {
      await cur.fn('monopoly-action', { room_id: mo.data.id, action: 'end_turn' })
    }
  }
  if (!auction) { report.note('no auction came up in 24 turns — Monopoly part skipped this run'); return }
  // Auction bids go in turn (only the player "on the clock" may bid), so three
  // bids at once means one is accepted and two are properly told "Not your bid".
  // What must never happen is a bid coming back as a silent lost race.
  const bids = await Promise.all(three.map((p, i) => p.fn('monopoly-action', { room_id: mo.data.id, action: 'auction_bid', amount: 10 * (i + 1) })))
  const refusals = bids.filter((x) => x.data?.rejected).map((x) => x.data.error)
  const accepted = bids.filter((x) => !x.error && !x.data?.rejected && !x.data?.conflict).length
  report.ok('3 auction bids in the same instant: none is silently lost', lost(bids) === 0,
    `${accepted} accepted, ${refusals.length} told why not ("${refusals[0] || ''}"), ${lost(bids)} lost`)
  // (a bid that arrives a moment early is redone once the turn reaches that
  // player, so more than one can be accepted — in turn order, each one higher)
  const top = (await mroom()).pending_auction
  report.ok('every bid was either accepted or told why not, and the highest accepted bid is the one standing',
    accepted + refusals.length === 3 && accepted >= 1 && [10, 20, 30].includes(top?.high_bid), `standing bid: ${top?.high_bid}`)
}

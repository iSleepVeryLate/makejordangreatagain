// "Never go backwards."
//
// A game screen hears about changes three ways at once — the live change feed,
// a direct nudge from another player, and a periodic re-read — and they race.
// A re-read that started before a move and arrives after the live update for
// that move carries an OLDER picture of the game. Applied blindly it puts the
// board, the scores or the countdown back to where they were.
//
// Every room row carries a counter (`seq`) that only ever goes up. isOlder()
// says whether an incoming row should be ignored.
export function isOlder(current, incoming) {
  if (!current || !incoming) return false
  const a = current.seq
  const b = incoming.seq
  if (typeof a !== 'number' || typeof b !== 'number') return false // no counter → cannot tell → accept
  return b < a
}

// Requests can also finish out of order (a slow one started earlier lands
// last). latestOnly() hands out tickets; only the newest ticket's result is used.
export function latestOnly() {
  let issued = 0
  let applied = 0
  return {
    ticket: () => ++issued,
    // true if this result is newer than anything already applied
    accept(ticket) {
      if (ticket <= applied) return false
      applied = ticket
      return true
    },
  }
}

// T6.1: "รอ N นาที" on the server's clock.
//
// The phone's clock may be wrong. Each board answer carries server_now; the
// screen keeps offset = server_now - the local time the answer arrived, and
// counts minutes from local time + offset. (Network delay makes the offset
// a little small, by the one-way trip; well under a minute.)

const MINUTE_MS = 60_000

export function serverOffset(serverNow: number, localAtAnswer: number): number {
  return serverNow - localAtAnswer
}

/** Whole minutes since the order, never negative. */
export function waitMinutes(orderedAt: number, localNow: number, offset: number): number {
  return Math.max(0, Math.floor((localNow + offset - orderedAt) / MINUTE_MS))
}

const CLOCK = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'Asia/Bangkok',
})

/** "14:05", the shop's time zone, whatever the phone is set to. */
export function formatClock(ms: number): string {
  return CLOCK.format(ms)
}

import type { SchedulerEvent } from '@rondocode/pattern'
import type { Session } from './Session'

/** Anchor a scheduler batch to the browser's current audio and wall clocks. */
export function musicFrame(session: Session, events: SchedulerEvent[]) {
  const audioTime = session.audioTime
  const state = session.getState()
  return {
    version: 1 as const, sentAt: Date.now() / 1000, audioTime,
    cycle: session.cycle, playing: state.playing,
    paused: state.paused, cps: state.cps, timeSig: state.timeSig,
    events: events.map((event) => ({
      time: event.timeSec, duration: event.durSec, cycle: event.cycle,
      controls: Object.fromEntries(Object.entries(event.controls).filter(([, value]) =>
        typeof value === 'string' || typeof value === 'boolean'
        || (typeof value === 'number' && Number.isFinite(value)))),
    })),
  }
}

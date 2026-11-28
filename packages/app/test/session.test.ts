import { describe, expect, it, vi } from 'vitest'
import type { EngineEvent, EngineMessage } from '@rondocode/engine'
import type { SchedulerEvent } from '@rondocode/pattern'
import { REBUILD_DEBOUNCE_MS, Session } from '../src/session/Session'
import type { SessionState } from '../src/session/Session'
import type { Diagnostic } from '../src/session/evalCode'
import { musicFrame } from '../src/session/music-frame'

/* Session tests run in plain Node: AudioSessionLike is mocked with a message
 * log and a settable frame clock; ticking is driven through an injected
 * setInterval capturing the callback (mirroring Scheduler's own tests). */

const SYNTH_SRC = 'synth(({ sine, note, gate }) => sine(note.freq).mul(gate))'
const GOOD_SRC = `const a = ${SYNTH_SRC}\np('pat', note('60 62').sound('a'))`

const rig = (overrides?: { onPatternEvents?: (evs: SchedulerEvent[]) => void; noFreeze?: boolean }) => {
  const sent: EngineMessage[] = []
  /* The audio clock, modelled the way a real AudioContext behaves: while it
   * is suspended its currentTime does not move, so writes to the frame clock
   * are ignored rather than merely unobserved. That is what makes pause work
   * at all, so the double has to have it or the tests would prove nothing. */
  let frames = 0
  const clock = { frozen: false }
  const audio = {
    sent,
    send(m: EngineMessage) {
      sent.push(m)
    },
    onEvent: undefined as ((ev: EngineEvent) => void) | undefined,
    get currentTimeFrames(): number {
      return frames
    },
    set currentTimeFrames(v: number) {
      if (!clock.frozen) frames = v
    },
    sampleRate: 48000,
    ...(overrides?.noFreeze === true
      ? {}
      : {
          suspend: async (): Promise<void> => {
            clock.frozen = true
          },
          resume: async (): Promise<void> => {
            clock.frozen = false
          },
        }),
  }
  const intervals: { fn: () => void; ms: number; cleared: boolean }[] = []
  const diags: Diagnostic[][] = []
  const states: SessionState[] = []
  const engineEvents: EngineEvent[] = []
  const patternEvents: SchedulerEvent[][] = []
  const session = new Session({
    audio,
    // Exact-frame assertions below assume cycle 0 == audio-clock 0; the
    // production 0.1s first-note lead is covered by scheduler.test.ts.
    startLead: 0,
    onDiagnostics: (d) => diags.push(d),
    onState: (s) => states.push(s),
    onEngineEvent: (ev) => engineEvents.push(ev),
    onPatternEvents: overrides?.onPatternEvents ?? ((evs) => patternEvents.push(evs)),
    setIntervalImpl: (fn, ms) => {
      const h = { fn, ms, cleared: false }
      intervals.push(h)
      return h
    },
    clearIntervalImpl: (h) => {
      ;(h as { cleared: boolean }).cleared = true
    },
  })
  /** Let the queued suspend/resume calls run: the Session serializes them on
   *  a promise chain, so the flag is set at once but the context follows a
   *  microtask later (a real one is async too). */
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0))
  /** Fire every live interval callback once (one scheduler tick). */
  const tick = () => {
    for (const i of intervals) if (!i.cleared) i.fn()
  }
  const ofKind = <K extends EngineMessage['kind']>(kind: K) =>
    sent.filter((m): m is Extract<EngineMessage, { kind: K }> => m.kind === kind)
  return { audio, clock, settle, sent, intervals, diags, states, engineEvents, patternEvents, session, tick, ofKind }
}

describe('music synchronization', () => {
  it('anchors actual scheduled notes to the audio clock and reports stop', () => {
    const { session, audio, patternEvents, tick } = rig()
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    try {
      session.evalCode(GOOD_SRC)
      session.transport('play')
      tick()
      expect(patternEvents.length).toBeGreaterThan(0)
      const first = patternEvents[0]!
      const frame = musicFrame(session, first)
      expect(frame.sentAt).toBe(1000)
      expect(frame.audioTime).toBe(audio.currentTimeFrames / audio.sampleRate)
      expect(frame.playing).toBe(true)
      expect(frame.events[0]!.controls.note).toBe(60)
      expect(frame.events[0]!.time).toBe(first[0]!.timeSec)
      session.transport('pause')
      expect(musicFrame(session, []).cps).toBeGreaterThan(0)
      session.transport('stop')
      expect(musicFrame(session, []).playing).toBe(false)
      expect(musicFrame(session, []).cps).toBeGreaterThan(0)
    } finally {
      vi.restoreAllMocks()
      session.dispose()
    }
  })
})

describe('Session.evalCode: apply-on-ok', () => {
  it('ok eval sends defineSynth and registers the pattern', () => {
    const { session, ofKind } = rig()
    const r = session.evalCode(GOOD_SRC)
    expect(r.ok).toBe(true)
    const defs = ofKind('defineSynth')
    expect(defs).toHaveLength(1)
    expect(defs[0]!.name).toBe('a')
    expect(defs[0]!.graph).toHaveProperty('nodes')
    const st = session.getState()
    expect(st.synths).toEqual(['a'])
    expect(st.patterns).toEqual(['pat'])
    expect(st.playing).toBe(false)
    expect(session.code).toBe(GOOD_SRC)
  })

  it('re-eval with an unchanged synth does NOT resend defineSynth', () => {
    const { session, ofKind } = rig()
    session.evalCode(GOOD_SRC)
    session.evalCode(GOOD_SRC)
    expect(ofKind('defineSynth')).toHaveLength(1)
  })

  it('a changed synth graph IS resent', () => {
    const { session, ofKind } = rig()
    session.evalCode(`const a = ${SYNTH_SRC}`)
    session.evalCode(`const a = synth(({ sine, note, gate }) => sine(note.freq).mul(gate).mul(0.5))`)
    expect(ofKind('defineSynth')).toHaveLength(2)
  })

  it('vanished synths get removeSynth; vanished patterns leave the scheduler', () => {
    const { session, ofKind } = rig()
    session.evalCode(GOOD_SRC)
    session.evalCode(`const b = ${SYNTH_SRC}`)
    expect(ofKind('removeSynth').map((m) => m.name)).toEqual(['a'])
    const st = session.getState()
    expect(st.synths).toEqual(['b'])
    expect(st.patterns).toEqual([])
  })

  it('a bad eval sends nothing and leaves prior state intact', () => {
    const { session, sent } = rig()
    session.evalCode(GOOD_SRC)
    const before = { count: sent.length, state: session.getState() }
    const r = session.evalCode(`p('other', n('0'))\nthrow new Error('mid-eval')`)
    expect(r.ok).toBe(false)
    expect(sent.length).toBe(before.count)
    const after = session.getState()
    expect(after.synths).toEqual(before.state.synths)
    expect(after.patterns).toEqual(before.state.patterns)
    expect(session.code).toBe(GOOD_SRC) // last GOOD source
    expect(session.lastAttempted).toContain('mid-eval')
  })

  it('forwards eval diagnostics, then clears them on the next ok eval', () => {
    const { session, diags } = rig()
    session.evalCode('throw new Error("nope")')
    expect(diags.at(-1)![0]!.message).toContain('nope')
    session.evalCode(`p('pat', n('0'))`)
    expect(diags.at(-1)).toEqual([])
  })

  it('staged setCps applies to the scheduler', () => {
    const { session } = rig()
    expect(session.getState().cps).toBe(0.5)
    session.evalCode('setCps(2)')
    expect(session.getState().cps).toBe(2)
  })
})

describe('Session.evalCode: sidechain diff & send', () => {
  it('sends setSidechain with the right payload when a config appears', () => {
    const { session, ofKind } = rig()
    session.evalCode(`const kick = ${SYNTH_SRC}\nsidechain('kick', { depth: 0.7 })\n${GOOD_SRC}`)
    const scs = ofKind('setSidechain')
    expect(scs).toHaveLength(1)
    expect(scs[0]).toMatchObject({ kind: 'setSidechain', source: 'kick', depth: 0.7, releaseMs: 180 })
  })

  it('does not resend an unchanged sidechain', () => {
    const { session, ofKind } = rig()
    const src = `const kick = ${SYNTH_SRC}\nsidechain('kick', { depth: 0.7 })\n${GOOD_SRC}`
    session.evalCode(src)
    session.evalCode(src)
    expect(ofKind('setSidechain')).toHaveLength(1)
  })

  it('resends when the config changes', () => {
    const { session, ofKind } = rig()
    session.evalCode(`const kick = ${SYNTH_SRC}\nsidechain('kick', { depth: 0.7 })\n${GOOD_SRC}`)
    session.evalCode(`const kick = ${SYNTH_SRC}\nsidechain('kick', { depth: 0.5 })\n${GOOD_SRC}`)
    expect(ofKind('setSidechain')).toHaveLength(2)
  })

  it('sends clearSidechain when the config vanishes', () => {
    const { session, ofKind } = rig()
    session.evalCode(`const kick = ${SYNTH_SRC}\nsidechain('kick')\n${GOOD_SRC}`)
    session.evalCode(GOOD_SRC)
    expect(ofKind('setSidechain')).toHaveLength(1)
    expect(ofKind('clearSidechain')).toHaveLength(1)
  })

  it('a failed eval sends no sidechain message', () => {
    const { session, ofKind } = rig()
    session.evalCode(`const kick = ${SYNTH_SRC}\nsidechain('kick')\nthrow new Error('x')`)
    expect(ofKind('setSidechain')).toHaveLength(0)
    expect(ofKind('clearSidechain')).toHaveLength(0)
  })

  it('sends setMasterComp on appear, not again unchanged, clears on vanish', () => {
    const { session, ofKind } = rig()
    session.evalCode(`masterCompress({ ratio: 3 })\n${GOOD_SRC}`)
    session.evalCode(`masterCompress({ ratio: 3 })\n${GOOD_SRC}`) // unchanged
    expect(ofKind('setMasterComp')).toHaveLength(1)
    expect(ofKind('setMasterComp')[0]).toMatchObject({ kind: 'setMasterComp', ratio: 3, threshold: -18 })
    session.evalCode(GOOD_SRC) // vanished
    expect(ofKind('clearMasterComp')).toHaveLength(1)
  })

  it('sends setCps when the tempo moves, so synced lfo/delay follow the transport', () => {
    const { session, ofKind } = rig()
    // The engine boots at the scheduler's default tempo: nothing to say yet.
    session.evalCode(GOOD_SRC)
    expect(ofKind('setCps')).toHaveLength(0)
    session.evalCode(`setCps(0.75)\n${GOOD_SRC}`)
    expect(ofKind('setCps')).toEqual([{ kind: 'setCps', cps: 0.75 }])
    session.evalCode(`setCps(0.75)\n${GOOD_SRC}`) // unchanged: no resend
    expect(ofKind('setCps')).toHaveLength(1)
    session.evalCode(`setCps(0.25)\n${GOOD_SRC}`)
    expect(ofKind('setCps')).toHaveLength(2)
    expect(ofKind('setCps')[1]).toEqual({ kind: 'setCps', cps: 0.25 })
    // and the value the engine gets is the CLAMPED one the scheduler runs on
    session.transport('play', { cps: 99 })
    expect(ofKind('setCps')[2]).toEqual({ kind: 'setCps', cps: 4 })
    expect(session.getState().cps).toBe(4)
  })

  it('a failed eval never moves the engine tempo', () => {
    const { session, ofKind } = rig()
    session.evalCode(`setCps(0.75)\n${GOOD_SRC}`)
    expect(ofKind('setCps')).toHaveLength(1)
    session.evalCode(`setCps(0.2)\n${GOOD_SRC}\nthrow new Error('x')`)
    expect(ofKind('setCps')).toHaveLength(1)
    expect(session.getState().cps).toBe(0.75)
  })

  it('sends setChannel(sidechain: amount) for each duck-map entry', () => {
    const { session, ofKind } = rig()
    session.evalCode(`sidechain('a', { duck: { a: 0.5 } })\n${GOOD_SRC}`)
    const setChans = ofKind('setChannel')
    expect(setChans).toContainEqual({ kind: 'setChannel', synth: 'a', sidechain: 0.5 })
  })

  it('does not resend unchanged duck amounts, resets a dropped one to 1', () => {
    const { session, ofKind } = rig()
    const src = (amt: string) => `const k = ${SYNTH_SRC}\nsidechain('k', { duck: { a: ${amt} } })\n${GOOD_SRC}`
    session.evalCode(src('0.5'))
    session.evalCode(src('0.5')) // unchanged -> no new setChannel
    expect(ofKind('setChannel').filter((m) => m.sidechain !== undefined)).toHaveLength(1)
    // drop the duck map entirely -> reset 'a' back to full duck (1)
    session.evalCode(`const k = ${SYNTH_SRC}\nsidechain('k')\n${GOOD_SRC}`)
    expect(ofKind('setChannel')).toContainEqual({ kind: 'setChannel', synth: 'a', sidechain: 1 })
  })
})

describe('Session.evalCode: bus & send diff', () => {
  const REVERB = "({ input, reverb }) => reverb(input, { roomSize: 0.8 })"
  const busSrc = (sends = '{ a: 0.4 }') => `const a = ${SYNTH_SRC}\nbus('space', ${REVERB}, ${sends})`

  it('sends defineBus with graph + gain and setSend for the routes', () => {
    const { session, ofKind } = rig()
    session.evalCode(busSrc())
    const defs = ofKind('defineBus')
    expect(defs).toHaveLength(1)
    expect(defs[0]).toMatchObject({ kind: 'defineBus', name: 'space', gain: 1 })
    expect(defs[0]!.graph).toHaveProperty('nodes')
    expect(ofKind('setSend')).toContainEqual({ kind: 'setSend', synth: 'a', bus: 'space', amount: 0.4 })
  })

  it('does not resend an unchanged bus or send', () => {
    const { session, ofKind } = rig()
    session.evalCode(busSrc())
    session.evalCode(busSrc())
    expect(ofKind('defineBus')).toHaveLength(1)
    expect(ofKind('setSend')).toHaveLength(1)
  })

  it('resends setSend when the amount changes', () => {
    const { session, ofKind } = rig()
    session.evalCode(busSrc('{ a: 0.4 }'))
    session.evalCode(busSrc('{ a: 0.7 }'))
    const sends = ofKind('setSend')
    expect(sends).toHaveLength(2)
    expect(sends[1]).toMatchObject({ amount: 0.7 })
  })

  it('resets a dropped send to 0 while the bus lives on', () => {
    const { session, ofKind } = rig()
    session.evalCode(busSrc('{ a: 0.4 }'))
    session.evalCode(busSrc('{}')) // route dropped, bus still present
    expect(ofKind('setSend')).toContainEqual({ kind: 'setSend', synth: 'a', bus: 'space', amount: 0 })
    expect(ofKind('removeBus')).toHaveLength(0)
  })

  it('sends removeBus when the bus vanishes and does NOT reset its sends (engine drops them)', () => {
    const { session, ofKind } = rig()
    session.evalCode(busSrc('{ a: 0.4 }'))
    session.evalCode(`const a = ${SYNTH_SRC}`) // no bus() at all
    expect(ofKind('removeBus').map((m) => m.name)).toEqual(['space'])
    // no setSend(...,0): removeBus already dropped the routing engine-side
    expect(ofKind('setSend').filter((m) => m.amount === 0)).toHaveLength(0)
  })

  it('a failed eval sends no bus message', () => {
    const { session, ofKind } = rig()
    session.evalCode(`bus('space', ${REVERB})\nthrow new Error('x')`)
    expect(ofKind('defineBus')).toHaveLength(0)
    expect(ofKind('setSend')).toHaveLength(0)
  })
})

describe('Session.evalCode: custom wavetable diff', () => {
  const wtSrc = (frames = '[[1, 0.3], [0.4, 1]]') =>
    [
      `defineWavetable('voxwt', ${frames})`,
      `const a = synth(({ wavetable, note, gate }) => wavetable(note.freq, 0.5, { table: 'voxwt' }).mul(gate))`,
      `p('pat', note('60').sound('a'))`,
    ].join('\n')

  it('sends loadWavetable BEFORE defineSynth (kernels resolve tables at construction)', () => {
    const { session, sent, ofKind } = rig()
    session.evalCode(wtSrc())
    const loads = ofKind('loadWavetable')
    expect(loads).toHaveLength(1)
    expect(loads[0]).toMatchObject({ name: 'voxwt', frames: [[1, 0.3], [0.4, 1]] })
    const loadIdx = sent.findIndex((m) => m.kind === 'loadWavetable')
    const defIdx = sent.findIndex((m) => m.kind === 'defineSynth')
    expect(loadIdx).toBeGreaterThanOrEqual(0)
    expect(loadIdx).toBeLessThan(defIdx)
  })

  it('does not resend an unchanged table; a changed spec resends WITHOUT a synth rebuild', () => {
    const { session, ofKind } = rig()
    session.evalCode(wtSrc())
    session.evalCode(wtSrc())
    expect(ofKind('loadWavetable')).toHaveLength(1)
    expect(ofKind('defineSynth')).toHaveLength(1)
    session.evalCode(wtSrc('[[1, 0.9], [0.4, 1]]')) // partials edited (a widget drag)
    expect(ofKind('loadWavetable')).toHaveLength(2)
    // the synth graph is unchanged — kernels re-resolve per block instead
    expect(ofKind('defineSynth')).toHaveLength(1)
  })

  it('clearWavetable when the table vanishes from the program', () => {
    const { session, ofKind } = rig()
    session.evalCode(wtSrc())
    session.evalCode(`const a = ${SYNTH_SRC}\np('pat', note('60').sound('a'))`)
    expect(ofKind('clearWavetable').map((m) => m.name)).toEqual(['voxwt'])
  })

  it('a failed eval sends no wavetable message', () => {
    const { session, ofKind } = rig()
    session.evalCode(`defineWavetable('voxwt', [[1]])\nthrow new Error('x')`)
    expect(ofKind('loadWavetable')).toHaveLength(0)
  })
})

describe('Session.transport', () => {
  it('play starts a 25ms tick interval; stop clears it and panics notes', () => {
    const { session, intervals, ofKind } = rig()
    session.transport('play', { cps: 1 })
    expect(intervals).toHaveLength(1)
    expect(intervals[0]!.ms).toBe(25)
    expect(intervals[0]!.cleared).toBe(false)
    const st = session.getState()
    expect(st.playing).toBe(true)
    expect(st.cps).toBe(1)
    session.transport('stop')
    expect(intervals[0]!.cleared).toBe(true)
    expect(ofKind('silenceAll')).toHaveLength(1) // hard cut on stop (also stops sung vocal clips)
    expect(session.getState().playing).toBe(false)
  })

  it('transport cps is clamped like setCps', () => {
    const { session } = rig()
    session.transport('play', { cps: 99 })
    expect(session.getState().cps).toBe(4)
  })

  it('play(from) hands the scheduler the cycle to start at, so the take begins at that bar', () => {
    const { session, patternEvents, tick, audio } = rig()
    session.evalCode(GOOD_SRC)
    session.transport('play', { cps: 1, from: 8 })
    tick()
    audio.currentTimeFrames = 48000 // one bar later
    tick()
    const cycles = patternEvents.flat().map((e) => e.cycle)
    expect(cycles.length).toBeGreaterThan(0)
    expect(Math.min(...cycles), 'starts at bar 9, not at the top').toBe(8)
    expect(session.cycle).toBeCloseTo(9, 6)
  })

  it('play with no `from` still starts at the top', () => {
    const { session, patternEvents, tick } = rig()
    session.evalCode(GOOD_SRC)
    session.transport('play', { cps: 1 })
    tick()
    expect(patternEvents.flat().map((e) => e.cycle)).toEqual([0])
  })

  it('setCps moves the tempo WITHOUT starting or stopping the transport', () => {
    // what the header's BPM field uses when the document has no tempo line
    const { session, ofKind } = rig()
    session.setCps(0.725) // 174 bpm
    expect(session.getState().cps).toBe(0.725)
    expect(session.getState().playing).toBe(false) // still stopped
    expect(ofKind('setCps')).toEqual([{ kind: 'setCps', cps: 0.725 }]) // synced lfo/delay follow
    session.transport('play')
    session.setCps(0.5)
    expect(session.getState()).toMatchObject({ cps: 0.5, playing: true }) // still playing
    session.setCps(99)
    expect(session.getState().cps).toBe(4) // clamped like setCps
  })
})

/* Pause is not a small stop: it is the audio clock standing still. Nothing
 * about the scheduler changes for it — a frozen clock makes every tick a
 * no-op, and the same frozen clock is what holds the sounding voices. These
 * pin that the freeze reaches BOTH, and that the flag can never be left
 * disagreeing with the context. */
describe('Session.transport pause/resume', () => {
  it('pause freezes the transport in place: no new events, and the position is kept', async () => {
    const { session, patternEvents, tick, audio, clock, settle } = rig()
    session.evalCode(GOOD_SRC)
    session.transport('play', { cps: 1 })
    tick()
    const before = patternEvents.flat().length
    expect(before).toBeGreaterThan(0)
    const at = session.cycle

    expect(session.transport('pause')).toBe(true)
    await settle()
    expect(clock.frozen).toBe(true)
    expect(session.getState()).toMatchObject({ playing: true, paused: true })
    // the world keeps turning; the transport does not
    audio.currentTimeFrames = 48000 * 4
    tick()
    tick()
    expect(patternEvents.flat().length, 'a frozen clock fires nothing').toBe(before)
    expect(session.cycle, 'and holds its position').toBeCloseTo(at, 9)

    expect(session.transport('resume')).toBe(true)
    await settle()
    expect(clock.frozen).toBe(false)
    expect(session.getState()).toMatchObject({ playing: true, paused: false })
    audio.currentTimeFrames = 48000 // a bar after where it was held
    tick()
    const after = patternEvents.flat()
    expect(after.length, 'and picks up where it left off').toBeGreaterThan(before)
    expect(after[after.length - 1]!.cycle, 'continuing the song, not restarting it').toBe(1)
  })

  it('pause is a no-op while stopped, and resume is a no-op while running', async () => {
    const { session, clock, settle } = rig()
    expect(session.transport('pause'), 'nothing to hold').toBe(false)
    await settle()
    expect(clock.frozen).toBe(false)
    expect(session.getState().paused).toBe(false)
    session.transport('play')
    expect(session.transport('resume'), 'already running').toBe(false)
    expect(session.transport('pause')).toBe(true)
    expect(session.transport('pause'), 'held twice is still held once').toBe(false)
    await settle()
    expect(clock.frozen).toBe(true)
  })

  it('stop and play both unfreeze: a paused session never strands a suspended context', async () => {
    const { session, clock, settle } = rig()
    session.transport('play')
    session.transport('pause')
    session.transport('stop')
    await settle()
    expect(clock.frozen, 'stopped means ready to play, not silently suspended').toBe(false)
    expect(session.getState()).toMatchObject({ playing: false, paused: false })

    session.transport('play')
    session.transport('pause')
    session.transport('play')
    await settle()
    expect(clock.frozen, 'play out of a pause means moving').toBe(false)
    expect(session.getState()).toMatchObject({ playing: true, paused: false })
  })

  it('paused is never true while stopped, so one flag cannot claim two states', () => {
    const { session } = rig()
    session.transport('play')
    session.transport('pause')
    session.dispose()
    expect(session.getState().paused).toBe(false)
  })

  it('a host whose audio cannot suspend refuses the pause rather than faking it', () => {
    // Faking it would mean a stop wearing pause's name: tails cut, position
    // lost. Better to say no and leave the button off.
    const { session } = rig({ noFreeze: true })
    session.transport('play')
    expect(session.transport('pause')).toBe(false)
    expect(session.getState()).toMatchObject({ playing: true, paused: false })
  })

  it('a rapid pause/resume/pause ends where the last command asked, context and flag agreeing', async () => {
    const { session, clock, settle } = rig()
    session.transport('play')
    session.transport('pause')
    session.transport('resume')
    session.transport('pause')
    await settle()
    expect(session.getState().paused).toBe(true)
    expect(clock.frozen).toBe(true)
  })
})

describe('Session: scheduler events → engine messages', () => {
  it('fires noteOn/noteOff with atFrame from the audio clock', () => {
    const { session, audio, tick, ofKind } = rig()
    session.evalCode(GOOD_SRC)
    audio.currentTimeFrames = 0
    session.transport('play', { cps: 1 })
    tick() // window [0, 0.1): note 60 at t=0
    const ons = ofKind('noteOn')
    expect(ons).toHaveLength(1)
    expect(ons[0]).toMatchObject({ synth: 'a', note: 60, velocity: 1, atFrame: 0 })
    const offs = ofKind('noteOff')
    // dur 0.5s minus the 5ms gate gap (guarantees ADSR re-attack when the
    // next same-note event abuts this one — see GATE_GAP_SEC)
    expect(offs[0]).toMatchObject({ synth: 'a', note: 60, atFrame: 23760 })
    audio.currentTimeFrames = 24000 // t = 0.5s
    tick() // window advances past 0.5: note 62
    expect(ofKind('noteOn').at(-1)).toMatchObject({ synth: 'a', note: 62, atFrame: 24000 })
  })

  it('a pattern routed to an external output (the LED mask) reaches onPatternEvents but never the engine', () => {
    // `mask` is not a synth; the mask module listens on onPatternEvents. If the
    // Session forwarded it the engine would warn "unknown synth" on every step.
    const { session, audio, tick, sent, patternEvents } = rig()
    // face:3 is a plain ctrl, which for a synth would be a setParam; a note
    // would be a noteOn. Neither may leave for a sound that is not a synth.
    session.evalCode(`${GOOD_SRC}\np('face', n('1 2').sound('mask').gain(.5).ctrl('face', 3))\np('blink', note('60').sound('mask'))`)
    audio.currentTimeFrames = 0
    session.transport('play', { cps: 1 })
    tick()
    expect(sent.filter((m) => 'synth' in m && m.synth === 'mask')).toEqual([])
    expect(sent.some((m) => m.kind === 'noteOn' && m.synth === 'a')).toBe(true)
    const maskEvs = patternEvents.flat().filter((e) => e.controls.sound === 'mask')
    expect(maskEvs.length).toBeGreaterThan(0)
    expect(maskEvs[0]!.controls).toMatchObject({ n: 1, gain: 0.5, face: 3 })
  })

  it('a slide does NOT bridge a rest: it releases at the end of its own step', () => {
    /* REVERSES A DELIBERATE DECISION. This test used to assert the opposite —
     * that note 60 held across all three rests until 67 landed at 0.75s,
     * "bridging the gap" — and the code was written that way on purpose.
     *
     * It is wrong musically. `slide` is documented as tying into the NEXT
     * note, and a rest is not a note to glide into: what you hear is a stuck
     * gate. Reported from a real patch where a sliding sixteenth held 1.25s
     * across two rests on a 0.11s step.
     *
     * A tie is a relationship between ADJACENT steps. This one has three rests
     * after it, so it ends where any other note would. */
    const { session, audio, tick, ofKind } = rig()
    session.evalCode(`const a = ${SYNTH_SRC}\np('m', note('60 ~ ~ 67').slide('1 0 0 0').sound('a'))`)
    audio.currentTimeFrames = 0
    session.transport('play', { cps: 1 })
    tick() // window [0, 0.1): note 60 (slide) at t=0
    // run past its own step (0.25s at cps 1) and on toward where 67 fires
    for (let f = 0; f <= 40000; f += 1200) {
      audio.currentTimeFrames = f
      tick()
    }
    const on67 = ofKind('noteOn').find((o) => o.note === 67)!
    const cut60 = ofKind('noteOff').filter((o) => o.note === 60).sort((a, b) => a.atFrame - b.atFrame)[0]!
    // released around its own step end (12000 frames) + the tie overlap,
    // NOT held to 67 at 36000
    expect(cut60.atFrame, 'released before its step ended').toBeGreaterThanOrEqual(12000)
    expect(cut60.atFrame, 'still bridging the rests').toBeLessThan(on67.atFrame - 6000)
  })

  it('but it DOES tie when the next note is adjacent', () => {
    // the case slide exists for: the gate must still be held when the next
    // note opens, which is what makes the pitch glide instead of jumping
    const { session, audio, tick, ofKind } = rig()
    session.evalCode(`const a = ${SYNTH_SRC}\np('m', note('60 67 62 64').slide('1 0 0 0').sound('a'))`)
    audio.currentTimeFrames = 0
    session.transport('play', { cps: 1 })
    for (let f = 0; f <= 30000; f += 1200) {
      audio.currentTimeFrames = f
      tick()
    }
    const on67 = ofKind('noteOn').find((o) => o.note === 67)!
    const cut60 = ofKind('noteOff').filter((o) => o.note === 60).sort((a, b) => a.atFrame - b.atFrame)[0]!
    expect(cut60.atFrame, 'cut before the note it was gliding into').toBeGreaterThanOrEqual(on67.atFrame)
    expect(cut60.atFrame - on67.atFrame, 'held far past the tie').toBeLessThan(2000)
  })

  it('gate gap: back-to-back same-note events leave a low-gate window', () => {
    // Regression for the "four-on-the-floor kick plays once" bug: with
    // full-length gates the noteOff landed on the SAME frame as the next
    // noteOn, the retriggered voice's gate never dropped, and s=0
    // envelopes never re-attacked. Every noteOff must precede the next
    // same-note noteOn by at least one frame.
    const { session, audio, tick, ofKind } = rig()
    session.evalCode(`const a = ${SYNTH_SRC}\np('k', note('60 60 60 60').sound('a'))`)
    audio.currentTimeFrames = 0
    session.transport('play', { cps: 1 })
    tick() // window [0, 0.1): first event
    audio.currentTimeFrames = 24000 // t = 0.5s
    tick() // events at 0.25, 0.5 enter the window
    const ons = ofKind('noteOn')
    const offs = ofKind('noteOff')
    expect(ons.length).toBeGreaterThanOrEqual(2)
    for (let i = 1; i < ons.length; i++) {
      expect((offs[i - 1]! as { atFrame: number }).atFrame).toBeLessThan(
        (ons[i]! as { atFrame: number }).atFrame,
      )
    }
  })

  it('onPatternEvents receives each batch after message sending, locs intact', () => {
    // Post-send ordering is pinned INSIDE the hook: when it runs, the
    // batch's noteOn must already be in the message log.
    let noteOnsAtCallback = -1
    const batches: SchedulerEvent[][] = []
    const r = rig({
      onPatternEvents: (evs) => {
        batches.push(evs)
        noteOnsAtCallback = r.sent.filter((m) => m.kind === 'noteOn').length
      },
    })
    r.session.evalCode(GOOD_SRC) // pattern source: note('60 62').sound('a')
    r.audio.currentTimeFrames = 0
    r.session.transport('play', { cps: 1 })
    r.tick() // window [0, 0.1): the '60' atom fires
    expect(batches).toHaveLength(1)
    expect(noteOnsAtCallback).toBe(1) // noteOn already sent when the hook ran
    const ev = batches[0]![0]!
    expect(ev.timeSec).toBe(0)
    expect(ev.controls).toMatchObject({ note: 60, sound: 'a' })
    // loc is the '60' atom's range within the mini string "60 62"
    expect(ev.loc).toEqual({ start: 0, end: 2, src: '60 62' })
  })

  it('a throwing onPatternEvents hook is swallowed: messages sent, ticking continues', () => {
    const { session, audio, tick, ofKind } = rig({
      onPatternEvents: () => {
        throw new Error('ui bug')
      },
    })
    session.evalCode(GOOD_SRC)
    audio.currentTimeFrames = 0
    session.transport('play', { cps: 1 })
    expect(() => tick()).not.toThrow()
    expect(ofKind('noteOn')).toHaveLength(1) // note 60: sent despite the throw
    audio.currentTimeFrames = 24000 // t = 0.5s
    expect(() => tick()).not.toThrow()
    expect(ofKind('noteOn')).toHaveLength(2) // note 62: later ticks unaffected
  })

  it('numeric non-transport controls become setParam; gain maps to velocity', () => {
    const { session, audio, tick, ofKind } = rig()
    session.evalCode(
      // synth 'a' declares a 'cutoff' voice param so the .ctrl target is valid
      // (eval-time ctrl validation now rejects unknown params — see evalCode).
      `const a = synth(({ sine, note, gate, param, svf }) => svf(sine(note.freq), param('cutoff', 500)).mul(gate))\np('pat', note('60').sound('a').ctrl('cutoff', 500).gain(0.5))`,
    )
    audio.currentTimeFrames = 0
    session.transport('play', { cps: 1 })
    tick()
    const params = ofKind('setParam')
    expect(params).toHaveLength(1)
    expect(params[0]).toMatchObject({ synth: 'a', name: 'cutoff', value: 500 })
    expect(ofKind('noteOn')[0]).toMatchObject({ velocity: 0.5 })
  })

  it('touch-to-override: a held param suppresses the pattern drive until release', () => {
    const { session, audio, tick, ofKind } = rig()
    session.evalCode(
      `const a = synth(({ sine, note, gate, param, svf }) => svf(sine(note.freq), param('cutoff', 500)).mul(gate))\np('pat', note('60 62').sound('a').ctrl('cutoff', 500))`,
    )
    audio.currentTimeFrames = 0
    session.transport('play', { cps: 1 })

    // the hand grabs the knob: applies immediately…
    session.holdParam('a', 'cutoff', 1234)
    const immediate = ofKind('setParam')
    expect(immediate[immediate.length - 1]).toMatchObject({ synth: 'a', name: 'cutoff', value: 1234 })

    // …and the pattern's ctrl for that param is suppressed while held
    const before = ofKind('setParam').length
    tick()
    const during = ofKind('setParam').slice(before)
    expect(during.filter((m) => (m as { name?: string }).name === 'cutoff')).toHaveLength(0)
    expect(ofKind('noteOn').length).toBeGreaterThan(0) // notes still play

    // release: the drive resumes on its next event
    session.releaseParam('a', 'cutoff')
    audio.currentTimeFrames = 48000 // next cycle
    const afterRelease = ofKind('setParam').length
    tick()
    const resumed = ofKind('setParam').slice(afterRelease)
    expect(resumed.filter((m) => (m as { name?: string }).name === 'cutoff').length).toBeGreaterThan(0)
  })

  it('events without a sound are skipped silently; a sound with no note opens no gate', () => {
    const { session, audio, tick, ofKind } = rig()
    session.evalCode(`p('nosound', note('60'))\np('nonote', n('0 1').sound('a'))`)
    audio.currentTimeFrames = 0
    session.transport('play', { cps: 1 })
    tick()
    expect(ofKind('noteOn')).toHaveLength(0)
    expect(ofKind('setParam')).toHaveLength(0) // `n` is structural, so nothing to send
  })

  it('automation (a sound, no note) sends its params at their frames and no gate', () => {
    const { session, audio, tick, ofKind } = rig()
    session.evalCode(
      `const a = synth(({ sine, note, gate, param, svf }) => svf(sine(note.freq), param('cutoff', 500)).mul(gate))
p('sweep', automation('a', 4).ctrl('cutoff', '<300 600 900 1200>'))`,
    )
    audio.currentTimeFrames = 0
    session.transport('play', { cps: 1 })
    // walk the clock a quarter cycle at a time through the first two cycles
    for (let t = 0; t <= 1.25; t += 0.25) {
      audio.currentTimeFrames = Math.round(t * 48000)
      tick()
    }
    expect(ofKind('noteOn')).toHaveLength(0)
    expect(ofKind('noteOff')).toHaveLength(0)
    const params = ofKind('setParam') as { synth: string; name: string; value: number; atFrame: number }[]
    // one step a quarter cycle (12000 frames at cps 1), holding the cycle's value
    expect(params.slice(0, 5)).toEqual([
      { kind: 'setParam', synth: 'a', name: 'cutoff', value: 300, atFrame: 0 },
      { kind: 'setParam', synth: 'a', name: 'cutoff', value: 300, atFrame: 12000 },
      { kind: 'setParam', synth: 'a', name: 'cutoff', value: 300, atFrame: 24000 },
      { kind: 'setParam', synth: 'a', name: 'cutoff', value: 300, atFrame: 36000 },
      { kind: 'setParam', synth: 'a', name: 'cutoff', value: 600, atFrame: 48000 },
    ])
  })

  it('automation respects a held knob like a note does', () => {
    const { session, audio, tick, ofKind } = rig()
    session.evalCode(
      `const a = synth(({ sine, note, gate, param, svf }) => svf(sine(note.freq), param('cutoff', 500)).mul(gate))
p('sweep', automation('a', 4).ctrl('cutoff', 900))`,
    )
    audio.currentTimeFrames = 0
    session.transport('play', { cps: 1 })
    session.holdParam('a', 'cutoff', 1234)
    const before = ofKind('setParam').length
    tick()
    expect(ofKind('setParam').slice(before)).toHaveLength(0)
  })

  it('a pattern that throws at query time surfaces on the diagnostics channel', () => {
    const { session, audio, tick, diags } = rig()
    session.evalCode(
      `p('bad', reify(0).withValue(() => { throw new Error('qfail') }))`,
    )
    audio.currentTimeFrames = 0
    session.transport('play', { cps: 1 })
    tick()
    const last = diags.at(-1)![0]!
    expect(last.source).toBe('scheduler')
    expect(last.message).toContain("pattern 'bad'")
    expect(last.message).toContain('qfail')
    expect(session.getState().lastError).toContain('qfail')
  })

  it('a persistently throwing pattern reports once, not per tick', () => {
    const { session, audio, tick, diags, states } = rig()
    session.evalCode(`p('bad', reify(0).withValue(() => { throw new Error('qfail') }))`)
    audio.currentTimeFrames = 0
    session.transport('play', { cps: 1 })
    const diagsBefore = diags.length
    const statesBefore = states.length
    for (let i = 0; i < 5; i++) {
      audio.currentTimeFrames += 1200 // 25ms
      tick()
    }
    expect(diags.length).toBe(diagsBefore + 1) // first failure only
    expect(states.length).toBe(statesBefore + 1)
    // A successful eval clears runtime diagnostics; the next failure re-reports.
    session.evalCode(`p('bad', reify(0).withValue(() => { throw new Error('qfail') }))`)
    expect(diags.at(-1)).toEqual([])
    audio.currentTimeFrames += 1200
    tick()
    expect(diags.at(-1)![0]!.message).toContain('qfail')
  })
})

describe('Session: engine events and params', () => {
  it('takes ownership of audio.onEvent and maps engine errors to diagnostics', () => {
    const { session, audio, diags } = rig()
    expect(audio.onEvent).toBeTypeOf('function')
    audio.onEvent!({ kind: 'error', message: 'bad graph' })
    const d = diags.at(-1)![0]!
    expect(d.message).toBe('bad graph')
    expect(d.source).toBe('engine')
    expect(d.severity).toBe('error')
    expect(session.getState().lastError).toContain('bad graph')
  })

  it('passes every engine event through onEngineEvent (errors included)', () => {
    const { audio, engineEvents } = rig()
    const meters = { kind: 'meters', frame: 128, master: 0.5, channels: {} } as const
    audio.onEvent!(meters)
    audio.onEvent!({ kind: 'error', message: 'oops' })
    expect(engineEvents).toEqual([meters, { kind: 'error', message: 'oops' }])
  })

  it('merges runtime diagnostics with a failed eval; ok eval clears them', () => {
    const { session, audio, diags } = rig()
    audio.onEvent!({ kind: 'error', message: 'stuck voice' })
    session.evalCode('throw new Error("boom")')
    const merged = diags.at(-1)!
    expect(merged).toHaveLength(2)
    expect(merged.map((d) => d.source)).toEqual(['eval', 'engine'])
    session.evalCode(`p('pat', n('0'))`)
    expect(diags.at(-1)).toEqual([])
  })

  it('a failed eval fires onState with lastError set', () => {
    const { session, states } = rig()
    const before = states.length
    session.evalCode('throw new Error("bad code")')
    expect(states.length).toBe(before + 1)
    expect(states.at(-1)!.lastError).toContain('bad code')
  })

  it('setParam parses "synth.param" addresses', () => {
    const { session, ofKind } = rig()
    session.setParam('a.cutoff', 800, 30)
    expect(ofKind('setParam')[0]).toEqual({
      kind: 'setParam',
      synth: 'a',
      name: 'cutoff',
      value: 800,
      rampMs: 30,
    })
    expect(() => session.setParam('nodot', 1)).toThrow(/synth\.param/)
    expect(() => session.setParam('.x', 1)).toThrow()
    expect(() => session.setParam('x.', 1)).toThrow()
  })

  it('setChannel sends only the provided fields', () => {
    const { session, ofKind } = rig()
    session.evalCode(`const a = ${SYNTH_SRC}`)
    session.setChannel('a', { gain: 0.5 })
    session.setChannel('a', { pan: 0.25 })
    session.setChannel('a', { gain: 1, pan: 0 })
    expect(ofKind('setChannel')).toEqual([
      { kind: 'setChannel', synth: 'a', gain: 0.5 },
      { kind: 'setChannel', synth: 'a', pan: 0.25 },
      { kind: 'setChannel', synth: 'a', gain: 1, pan: 0 },
    ])
  })

  it('setChannel for an unknown synth is a silent no-op (console.warn only)', () => {
    // Live-coding forgiveness: a mixer slider bound to a just-removed synth
    // must not throw mid-performance — see the method doc.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { session, ofKind } = rig()
      expect(() => session.setChannel('ghost', { gain: 0.5 })).not.toThrow()
      expect(ofKind('setChannel')).toHaveLength(0)
      expect(warn).toHaveBeenCalledOnce()
    } finally {
      warn.mockRestore()
    }
  })

  it('dispose stops ticking, panics, and empties the session (terminal)', () => {
    const { session, intervals, ofKind, audio } = rig()
    session.evalCode(GOOD_SRC)
    session.transport('play')
    session.dispose()
    expect(intervals[0]!.cleared).toBe(true)
    expect(ofKind('allNotesOff').length).toBeGreaterThan(0)
    expect(audio.onEvent).toBeUndefined()
    const st = session.getState()
    expect(st.playing).toBe(false)
    expect(st.synths).toEqual([])
    expect(st.patterns).toEqual([])
  })

  it('rejects a lone timer impl (both or neither)', () => {
    const audio = {
      send: () => {},
      currentTimeFrames: 0,
      sampleRate: 48000,
    }
    expect(() => new Session({ audio, setIntervalImpl: () => 0 })).toThrow(/both/)
    expect(() => new Session({ audio, clearIntervalImpl: () => {} })).toThrow(/both/)
  })
})

describe('Session.evalCode: live constant patch vs rebuild', () => {
  const GAIN = (g: number) =>
    `const a = synth(({ sine, note }) => sine(note.freq).mul(${g}))\np('p', note('60').sound('a'))`
  // A genuinely build-time number: reverb's roomSize sizes the comb buffers at
  // construction, so scrubbing it cannot be patched and must rebuild. (adsr's
  // times used to play this role and are now input ports -- see the hot-patch
  // test below, which is the whole point of the change.)
  const CFG = (d: number) =>
    `const a = synth(({ sine, note, reverb }) => reverb(sine(note.freq), { roomSize: ${d} }))\np('p', note('60').sound('a'))`

  it('hot-patches a live constant-only change (no rebuild)', () => {
    const { session, ofKind } = rig()
    session.evalCode(GAIN(0.5)) // Run: initial defineSynth
    expect(ofKind('defineSynth')).toHaveLength(1)
    session.evalCode(GAIN(0.9), { live: true }) // scrub: only a constant changed
    expect(ofKind('defineSynth')).toHaveLength(1) // NOT rebuilt
    const patches = ofKind('patchConstants')
    expect(patches).toHaveLength(1)
    expect(patches[0]!.name).toBe('a')
    expect(patches[0]!.patches.some((p) => p.value === 0.9)).toBe(true)
  })

  it('scrubbing an envelope time hot-patches the ringing voice, no rebuild', () => {
    const ENV = (d: number) =>
      `const a = synth(({ sine, note, gate, adsr }) => sine(note.freq).mul(adsr(gate, { a: 0.01, d: ${d}, s: 0.3, r: 0.1 })))\np('p', note('60').sound('a'))`
    const { session, ofKind } = rig()
    session.evalCode(ENV(0.2))
    expect(ofKind('defineSynth')).toHaveLength(1)
    session.evalCode(ENV(0.5), { live: true })
    expect(ofKind('defineSynth')).toHaveLength(1) // NOT rebuilt mid-note
    const patches = ofKind('patchConstants')
    expect(patches).toHaveLength(1)
    expect(patches[0]!.patches.some((p) => p.value === 0.5)).toBe(true)
  })

  it('debounces a live rebuild (config change) instead of glitch-spamming', () => {
    vi.useFakeTimers()
    try {
      const { session, ofKind } = rig()
      session.evalCode(CFG(0.2)) // Run: initial defineSynth
      expect(ofKind('defineSynth')).toHaveLength(1)
      session.evalCode(CFG(0.5), { live: true }) // scrub: kernel config (adsr d) changed
      expect(ofKind('defineSynth')).toHaveLength(1) // deferred (debounced), not immediate
      expect(ofKind('patchConstants')).toHaveLength(0) // config isn't patchable
      // still deferred right up to the debounce window's edge...
      vi.advanceTimersByTime(REBUILD_DEBOUNCE_MS - 1)
      expect(ofKind('defineSynth')).toHaveLength(1)
      // ...and the deferred rebuild ACTUALLY fires once movement settles
      vi.advanceTimersByTime(2)
      expect(ofKind('defineSynth')).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('coalesces rapid live config changes into ONE rebuild (the last one)', () => {
    vi.useFakeTimers()
    try {
      const { session, ofKind } = rig()
      session.evalCode(CFG(0.2))
      for (const d of [0.3, 0.4, 0.5]) {
        session.evalCode(CFG(d), { live: true })
        vi.advanceTimersByTime(REBUILD_DEBOUNCE_MS - 1) // each edit re-arms the timer
      }
      expect(ofKind('defineSynth')).toHaveLength(1) // nothing fired during the drag
      vi.advanceTimersByTime(REBUILD_DEBOUNCE_MS + 1)
      expect(ofKind('defineSynth')).toHaveLength(2) // one coalesced rebuild
    } finally {
      vi.useRealTimers()
    }
  })

  it('rebuilds immediately on a non-live (Run) config change', () => {
    const { session, ofKind } = rig()
    session.evalCode(CFG(0.2))
    session.evalCode(CFG(0.5)) // Run (not live): apply now
    expect(ofKind('defineSynth')).toHaveLength(2)
  })
})

/* ------------------------------------------------------------------------- *
 * A MISSING SAMPLE USED TO SAY NOTHING.
 *
 * The kernel resolves a sample name per block and outputs zeros when it finds
 * none, so a typo rendered a track with a voice quietly absent and reported
 * success. An offline bounce of the granular example once wrote a file of
 * digital zero this way. `sampleNamesIn` was built to answer exactly this
 * question and had no caller in the app.
 * ------------------------------------------------------------------------- */

/** The rig above has no sample list; this one can answer what is loaded. */
const rigWithSamples = (names: string[]) => {
  const r = rig()
  ;(r.audio as unknown as { getSamples: () => { name: string }[] }).getSamples = () =>
    names.map((name) => ({ name }))
  return r
}

const sampleSrc = (name: string): string =>
  `const kit = synth(({ gate, sample }) => sample(gate, '${name}'))\n`
  + `p('k', note('c4').sound('kit'))`

const warnings = (diags: Diagnostic[][]): string[] =>
  (diags[diags.length - 1] ?? []).filter((d) => d.severity === 'warning').map((d) => d.message)

describe('missing samples are reported instead of rendering silence', () => {
  it('warns, names the sample, and says it will be silent', () => {
    const { session, diags } = rigWithSamples(['bd', 'sd'])
    expect(session.evalCode(sampleSrc('bdd')).ok, 'should still evaluate').toBe(true)
    const w = warnings(diags)
    expect(w).toHaveLength(1)
    expect(w[0]).toContain("'bdd'")
    expect(w[0]).toContain('SILENT')
    expect(w[0], 'should say what IS loaded').toContain('bd, sd')
  })

  it('a WARNING, not an error: the program still applies', () => {
    /* A name is legitimately missing while you are still typing the line, and
     * failing the eval there would fight the person writing it. */
    const { session, ofKind } = rigWithSamples(['bd'])
    const r = session.evalCode(sampleSrc('nope'))
    expect(r.ok).toBe(true)
    expect(ofKind('defineSynth')).toHaveLength(1)
  })

  it('says nothing when the sample IS loaded', () => {
    const { session, diags } = rigWithSamples(['bd'])
    session.evalCode(sampleSrc('bd'))
    expect(warnings(diags)).toEqual([])
  })

  it('a VARIANT is satisfied by any member of its family, because the index wraps', () => {
    /* Checking the literal name would report every round-robin reference as
     * missing, which would make the warning useless the moment it mattered. */
    const { session, diags } = rigWithSamples(['bd'])
    session.evalCode(sampleSrc('bd:3'))
    expect(warnings(diags)).toEqual([])
  })

  it('but an unknown family with an index is still reported', () => {
    const { session, diags } = rigWithSamples(['bd'])
    session.evalCode(sampleSrc('clap:2'))
    expect(warnings(diags).join(' ')).toContain("'clap:2'")
  })

  it('a host that cannot list samples gets no warnings rather than wrong ones', () => {
    const { session, diags } = rig() // no getSamples
    expect(session.evalCode(sampleSrc('anything')).ok).toBe(true)
    expect(warnings(diags)).toEqual([])
  })

  it('reports each missing name once, sorted', () => {
    const { session, diags } = rigWithSamples([])
    session.evalCode(
      `const a = synth(({ gate, sample }) => sample(gate, 'zed'))\n`
      + `const b = synth(({ gate, sample }) => sample(gate, 'abe'))\n`
      + `p('x', note('c4').sound('a'))\np('y', note('c4').sound('b'))`,
    )
    const w = warnings(diags)
    expect(w).toHaveLength(2)
    expect(w[0]).toContain("'abe'")
    expect(w[1]).toContain("'zed'")
  })
})

/* ------------------------------------------------------------------------- *
 * PATTERNED PARAMS MUST CARRY THEIR NOTE'S FRAME.
 *
 * Without it the engine applied the value on arrival, up to one scheduler
 * lookahead before the note it belonged to (measured at a steady 75ms). A
 * param is synth-wide, so the change landed on whatever was still ringing and
 * the automation was heard on the PREVIOUS note.
 * ------------------------------------------------------------------------- */

describe('scheduled params are stamped with their note frame', () => {
  const CTRL_SRC =
    `const a = synth(({ sine, note, gate, param }) => sine(note.freq).mul(gate).mul(param('cut', 0)))\n`
    + `p('pat', note('60 62 64 65').sound('a').ctrl('cut', mini('0.1 0.2 0.3 0.4')))`

  it('every setParam carries an atFrame equal to its note', () => {
    const { session, ofKind, audio, tick } = rig()
    expect(session.evalCode(CTRL_SRC).ok, 'eval failed').toBe(true)
    session.transport('play')
    // 240 ticks of 25ms = 6s, three cycles at the default cps
    for (let t = 0; t < 240; t++) {
      audio.currentTimeFrames = t * 1200
      tick()
    }
    const params = ofKind('setParam').filter((m) => m.name === 'cut')
    const notes = ofKind('noteOn')
    expect(params.length, 'too few patterned params to be meaningful').toBeGreaterThan(6)
    for (const p of params) {
      expect(p.atFrame, `setParam '${p.name}' was sent with no atFrame`).toBeDefined()
    }
    /* Sent in pairs (params for an event, then its noteOn), so the nth of each
     * belong together. An unstamped param would already have failed above;
     * this catches a WRONG stamp. */
    for (const [i, p] of params.entries()) {
      const n = notes[i]
      if (n === undefined) break
      expect(p.atFrame, 'param frame does not match its note').toBe(n.atFrame)
    }
  })
})

/* ------------------------------------------------------------------------- *
 * A SLIDE HELD ACROSS RESTS.
 *
 * `slide` ties a note into the NEXT one so it glides in, which means holding
 * its gate open until that note arrives. The deadline for "never arrives" was
 * a flat 4 seconds, so a slide note followed by rests sustained across them:
 * measured at 1.25s from a step of 0.11s, which reads as a stuck gate rather
 * than a glide.
 *
 * A tie is a relationship between ADJACENT steps. Anything further away has a
 * rest in between, and a rest is not a note to glide into.
 * ------------------------------------------------------------------------- */

const SLIDE_SYNTH =
  `const blip = synth(({ note, gate, adsr, saw }) => saw(note.freq).mul(adsr(gate, { a: .004, d: .12, s: .5, r: .25 })),\n`
  + `  undefined, { mono: true, glide: 0.1 })`

/** Gate lengths in seconds, per noteOn, in time order. */
const gates = (r: ReturnType<typeof rig>, src: string, secs = 4): { note: number; on: number; gate: number }[] => {
  const sr = r.audio.sampleRate
  expect(r.session.evalCode(`${SLIDE_SYNTH}\n${src}\nsetCps(0.5)`).ok, 'eval failed').toBe(true)
  r.session.transport('play')
  const step = Math.round(0.025 * sr)
  for (let t = 0; t < secs * sr; t += step) {
    r.audio.currentTimeFrames = t
    r.tick()
  }
  const evs = r.sent.filter((m) => m.kind === 'noteOn' || m.kind === 'noteOff') as
    { kind: string; note: number; atFrame?: number }[]
  return evs.filter((e) => e.kind === 'noteOn')
    .sort((a, b) => (a.atFrame ?? 0) - (b.atFrame ?? 0))
    .map((on) => {
      const off = evs.filter((e) => e.kind === 'noteOff' && e.note === on.note && (e.atFrame ?? 0) > (on.atFrame ?? 0))
        .sort((a, b) => (a.atFrame ?? 0) - (b.atFrame ?? 0))[0]
      const onS = (on.atFrame ?? 0) / sr
      return { note: on.note, on: onS, gate: off === undefined ? Infinity : (off.atFrame ?? 0) / sr - onS }
    })
}

describe('a slide only holds for its own step', () => {
  it('does not sustain across rests', () => {
    /* The reported shape: two sixteenths inside the first third, then rests.
     * The second note carries slide (the modifier line covers both), and used
     * to hold 1.25s waiting for a note two thirds of a cycle away. */
    const g = gates(rig(), `p('p', n('[[2 4] ~ ~] ~ 2').scale('d major').sound('blip').dur(0.1)\n`
      + `  .ctrl('slide', mini('[1 0] 0 0')))`)
    const held = g.find((x) => x.on > 0.1 && x.on < 0.2)
    expect(held, 'the sliding note was never dispatched').toBeDefined()
    /* Its step is 1/18 of a 2s cycle = 0.111s. Anything near a second is the
     * old behaviour; anything at the step (plus the tie overlap) is right. */
    expect(held!.gate, `held ${held!.gate}s for a 0.111s step`).toBeLessThan(0.25)
  })

  it('still TIES when the next note is adjacent', () => {
    // the thing slide is for: the gate must outlast the step so the next note
    // opens while it is still held, which is what makes the pitch glide
    const g = gates(rig(), `p('p', n('0 2 4 5').scale('d major').sound('blip').slide('1 1 1 1'))`)
    for (const x of g.slice(0, 3)) {
      expect(x.gate, `note ${x.note} did not outlast its 0.5s step`).toBeGreaterThan(0.5)
    }
  })

  it('a non-sliding note in the same line is unaffected', () => {
    const g = gates(rig(), `p('p', n('0 2 4 5').scale('d major').sound('blip').slide('1 0 1 0'))`)
    const sliding = g[0]!
    const plain = g[1]!
    expect(sliding.gate).toBeGreaterThan(0.5)
    expect(plain.gate, 'a plain note should end within its own step').toBeLessThan(0.5)
  })

  it('a short `dur` does not shrink the tie window', () => {
    /* durSec is the SOUNDING length (step x dur), so reading it directly would
     * make `dur: 0.1` refuse every tie — the note would release a tenth of a
     * step in and never reach the note it is gliding into. */
    const g = gates(rig(), `p('p', n('0 2 4 5').scale('d major').sound('blip').dur(0.1).slide('1 1 1 1'))`)
    for (const x of g.slice(0, 3)) {
      expect(x.gate, `dur:0.1 broke the tie on note ${x.note}`).toBeGreaterThan(0.4)
    }
  })

  it('every note is released — none is left hanging', () => {
    const SECS = 4
    const g = gates(rig(), `p('p', n('[[2 4] ~ ~] ~ 2').scale('d major').sound('blip').dur(0.1)\n`
      + `  .ctrl('slide', mini('[1 0] 0 0')))`, SECS)
    /* Ignore the tail of the window: notes are dispatched a lookahead ahead of
     * the clock, so the last one or two are legitimately still open when the
     * scan stops. Anything older than that must have released. */
    const settled = g.filter((x) => x.on < SECS - 0.5)
    expect(settled.length, 'nothing to check').toBeGreaterThan(3)
    for (const x of settled) expect(x.gate, `note ${x.note} at ${x.on}s never released`).toBeLessThan(Infinity)
  })
})

/* ------------------------------------------------------------------------- *
 * THE VOICE BUDGET, REPORTED BEFORE IT BITES.
 *
 * 128 voices, first come first served. Past that, the synth written LAST is
 * refused — and the failure was reported in the worst possible order: one
 * `voice budget exhausted` line, then `unknown synth 'x'` for every note it
 * should have played, until the message that explained it had scrolled away.
 * Worse, the host recorded the rejected synth as applied, so the diff never
 * re-sent it: freeing voices elsewhere did not bring it back.
 * ------------------------------------------------------------------------- */

/** A program of `n` synths, each asking for `voices`, in order. */
const budgetSrc = (specs: [string, number | undefined][]): string =>
  specs.map(([name, v]) =>
    `const ${name} = synth(({ note, gate, sine }) => sine(note.freq).mul(gate)`
    + `${v === undefined ? '' : `, { voices: ${v} }`})`).join('\n')
  + `\np('x', note('c3').sound('${specs[0]![0]}'))`

const warned = (diags: Diagnostic[][]): string =>
  (diags[diags.length - 1] ?? []).filter((d) => d.severity === 'warning').map((d) => d.message).join(' ')

describe('the voice budget is reported up front', () => {
  it('says nothing when the project fits', () => {
    const { session, diags } = rig()
    expect(session.evalCode(budgetSrc([['a', 4], ['b', 8]])).ok).toBe(true)
    expect(warned(diags)).toBe('')
  })

  it('names the synth that will NOT be created, and the total', () => {
    const { session, diags } = rig()
    session.evalCode(budgetSrc([['a', 64], ['b', 64], ['late', 8]]))
    const w = warned(diags)
    expect(w).toContain("'late' will NOT be created")
    expect(w).toContain('136 voices')
    expect(w).toContain('budget is 128')
  })

  it('names a synth that is quietly CUT DOWN, not just one that is refused', () => {
    /* The half nobody notices: a synth that asked for 32 and runs 8 drops
     * notes for no visible reason. */
    /* Note the per-synth cap is 64, so the squeeze has to be built out of
     * several synths rather than one greedy one. */
    const { session, diags } = rig()
    session.evalCode(budgetSrc([['a', 64], ['b', 48], ['c', 32]]))
    expect(warned(diags)).toContain("'c' gets 16 of the 32 voices it asks for")
  })

  it('points at the biggest consumers, since that is where the fix is', () => {
    const { session, diags } = rig()
    session.evalCode(budgetSrc([['small', 2], ['huge', 64], ['big', 48], ['late', 32]]))
    const w = warned(diags)
    expect(w).toContain('huge (64)')
    expect(w).toContain('voices:')
  })

  it('is a WARNING: the program still applies', () => {
    const { session, ofKind } = rig()
    const r = session.evalCode(budgetSrc([['a', 64], ['b', 64], ['late', 8]]))
    expect(r.ok).toBe(true)
    expect(ofKind('defineSynth').length).toBeGreaterThan(2)
  })
})

describe('a synth the engine REFUSED is retried on the next eval', () => {
  it('forgets a rejected defineSynth instead of recording it as applied', () => {
    /* Without this the diff skips it forever and the only cure is editing that
     * synth's own text — which does not help when the problem is elsewhere in
     * the project. */
    const { session, audio, ofKind } = rig()
    const src = budgetSrc([['a', 4], ['late', 8]])
    session.evalCode(src)
    expect(ofKind('defineSynth').map((m) => m.name)).toContain('late')

    // the engine refuses it, after the fact
    audio.onEvent?.({ kind: 'error', message: 'voice budget exhausted', context: "defineSynth 'late'" } as never)

    // re-evaluating the SAME source must send it again
    const before = ofKind('defineSynth').filter((m) => m.name === 'late').length
    session.evalCode(src)
    const after = ofKind('defineSynth').filter((m) => m.name === 'late').length
    expect(after, 'the rejected synth was never retried').toBeGreaterThan(before)
  })

  it('an unchanged, ACCEPTED synth is still not re-sent', () => {
    // the retry must not turn into "re-send everything every eval"
    const { session, ofKind } = rig()
    const src = budgetSrc([['a', 4], ['b', 8]])
    session.evalCode(src)
    const before = ofKind('defineSynth').length
    session.evalCode(src)
    expect(ofKind('defineSynth').length).toBe(before)
  })

  it('ignores an engine error that is not a defineSynth', () => {
    const { session, audio, ofKind } = rig()
    const src = budgetSrc([['a', 4], ['b', 8]])
    session.evalCode(src)
    audio.onEvent?.({ kind: 'error', message: 'something else', context: "setParam 'a'" } as never)
    const before = ofKind('defineSynth').length
    session.evalCode(src)
    expect(ofKind('defineSynth').length).toBe(before)
  })
})

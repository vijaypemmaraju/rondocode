import { z } from 'zod'

// The bridge validates every frame before it reaches another process.
const number = z.number().finite()
const control = z.union([z.string(), number, z.boolean()])
export const musicFrame = z.object({
  version: z.literal(1),
  sentAt: number,
  audioTime: number,
  cycle: number,
  playing: z.boolean(),
  paused: z.boolean(),
  cps: number.positive(),
  timeSig: z.object({ num: number, den: number }).strict(),
  events: z.array(z.object({
    time: number,
    duration: number.nonnegative(),
    cycle: number,
    controls: z.record(control),
  }).strict()).max(4096),
}).strict()

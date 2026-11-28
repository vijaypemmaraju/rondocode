import { describe, expect, it, vi } from 'vitest'
import { get } from 'node:http'
import WebSocket from 'ws'
import { Bridge } from '../src/bridge'

const snapshot = {
  version: 1, sentAt: 1000, audioTime: 20, cycle: 3.5,
  playing: true, paused: false, cps: 0.5, timeSig: { num: 4, den: 4 },
  events: [{ time: 20.1, duration: 0.5, cycle: 3,
    controls: { sound: 'bells data: bright', note: 72, gain: 0.7 } }],
}

describe('music stream', () => {
  it('forwards validated scheduled events without displacing the editor', async () => {
    const bridge = new Bridge({ port: 0 })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await bridge.listen()
    const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/session`)
    try {
      await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
      await new Promise<void>((resolve, reject) => {
        const request = get(`http://127.0.0.1:${bridge.port}/music`, (res) => {
          let text = ''
          let sent = false
          let disconnected = false
          res.on('data', (chunk: Buffer) => {
            text += chunk.toString()
            if (!text.includes(': connected\n\n')) return
            if (!sent) {
              sent = true
              ws.send(JSON.stringify({ notify: 'music', payload: { ...snapshot, version: 2 } }))
              ws.send(JSON.stringify({ notify: 'music', payload: { ...snapshot, version: 2 } }))
              ws.send(JSON.stringify({ notify: 'music', payload: snapshot }))
              return
            }
            if (!text.includes('event: music')) return
            try {
              expect(text.match(/event: music/g)).toHaveLength(1)
              const block = text.split('\n\n').find((part) => part.startsWith('event: music\n'))!
              const data = block.split('\n').find((line) => line.startsWith('data: '))!
              expect(JSON.parse(data.slice(6))).toEqual(snapshot)
              expect(warn).toHaveBeenCalledTimes(1)
              if (!disconnected) {
                expect(bridge.connected).toBe(true)
                disconnected = true
                ws.terminate()
                return
              }
              if (!text.includes('event: disconnected')) return
              request.destroy()
              resolve()
            } catch (error) { reject(error) }
          })
          res.on('error', () => {})
        })
        request.on('error', reject)
      })
    } finally {
      ws.terminate()
      await bridge.close()
      warn.mockRestore()
    }
  })

  it('refuses browser-origin listeners', async () => {
    const bridge = new Bridge({ port: 0 })
    await bridge.listen()
    try {
      const res = await fetch(`http://127.0.0.1:${bridge.port}/music`, {
        headers: { origin: 'https://example.com' },
      })
      expect(res.status).toBe(403)
    } finally {
      await bridge.close()
    }
  })
})

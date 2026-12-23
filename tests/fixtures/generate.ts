// Writes the synthetic AiM CSV fixtures in this folder. No real telemetry:
// a car laps a fictional 150 m radius circle. Run: npx tsx tests/fixtures/generate.ts
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

export const RADIUS = 150 // metres
export const LAP_M = 2 * Math.PI * RADIUS
const LAT0 = 44.0
const LON0 = -1.0
const M_PER_DEG = 111_320

interface Sample { t: number; v: number; lat: number; lon: number; rpm: number; tps: number; brk: number; temp: number }
interface Run { samples: Sample[]; crossings: number[]; end: number }

/** Drive `laps` full laps between an out lap and an in lap (fractions of a lap). */
export function simulate(rate: number, laps: number, outFrac = 0.4, inFrac = 0.3, jitter = 0): Run {
  const h = 0.001
  let theta = -outFrac * 2 * Math.PI
  const stop = (laps + inFrac) * 2 * Math.PI
  let t = 0
  let next = 0
  let k = 0
  let seed = 7
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648)
  const samples: Sample[] = []
  const crossings: number[] = []
  const speed = (th: number) => 100 + 40 * Math.cos(2 * th) // km/h
  while (theta < stop) {
    if (t >= next - 1e-9) {
      const v = speed(theta)
      const s2 = Math.sin(2 * theta)
      samples.push({
        t: Math.round(t * 1000) / 1000,
        v,
        lat: LAT0 + (RADIUS * Math.cos(theta)) / M_PER_DEG,
        lon: LON0 + (RADIUS * Math.sin(theta)) / (M_PER_DEG * Math.cos((LAT0 * Math.PI) / 180)),
        rpm: 2000 + v * 60,
        tps: Math.min(100, Math.max(0, -s2 * 120)),
        brk: s2 > 0.5 ? (s2 - 0.5) * 80 : 0,
        temp: 85 + 3 * Math.sin(t / 60),
      })
      next += (1 / rate) * (jitter ? 1 + jitter * (rnd() - 0.5) * 2 : 1)
    }
    const before = theta
    theta += ((speed(theta) / 3.6) / RADIUS) * h
    t += h
    if (Math.floor(before / (2 * Math.PI)) < Math.floor(theta / (2 * Math.PI)) && k <= laps) {
      crossings.push(Math.round(t * 1000) / 1000)
      k++
    }
  }
  return { samples, crossings, end: samples[samples.length - 1].t }
}

const q = (s: string) => `"${s}"`
const clock = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(3).padStart(6, '0')}`

function aimHeader(meta: Array<[string, ...string[]]>, sep = ','): string[] {
  return meta.map(r => r.map(q).join(sep))
}

function segmentTimes(markers: number[]): number[] {
  return markers.map((m, i) => Math.round((m - (i ? markers[i - 1] : 0)) * 1000) / 1000)
}

/** Clean whole-session export: comma, 10 Hz, out lap + 3 laps + in lap. */
export function sessionCsv(): string {
  const run = simulate(10, 3)
  const markers = [...run.crossings, run.end]
  const lines = aimHeader([
    ['Format', 'AiM CSV File'],
    ['Session', 'Synthetic Ring'],
    ['Vehicle', 'Test Kart'],
    ['Racer', 'Driver A'],
    ['Championship', ''],
    ['Comment', 'synthetic fixture'],
    ['Date', 'Saturday, June 1, 2024'],
    ['Time', '10:15 AM'],
    ['Sample Rate', '10'],
    ['Duration', run.end.toFixed(3)],
    ['Segment', 'Session'],
    ['Beacon Markers', ...markers.map(m => m.toFixed(3))],
    ['Segment Times', ...segmentTimes(markers).map(clock)],
  ])
  lines.push('')
  lines.push(['Time', 'GPS Speed', 'GPS Nsat', 'GPS Latitude', 'GPS Longitude', 'RPM', 'TPS', 'Brake Press', 'Water Temp'].map(q).join(','))
  lines.push(['s', 'km/h', '', 'deg', 'deg', 'rpm', '%', 'bar', 'C'].map(q).join(','))
  lines.push('')
  for (const s of run.samples) {
    lines.push([s.t.toFixed(3), s.v.toFixed(1), '12', s.lat.toFixed(7), s.lon.toFixed(7), s.rpm.toFixed(0), s.tps.toFixed(1), s.brk.toFixed(2), s.temp.toFixed(1)].map(q).join(','))
  }
  return lines.join('\r\n') + '\r\n'
}

/** European export: semicolons, decimal commas, mph, Segment Times only. */
export function semicolonCsv(): string {
  const run = simulate(10, 2)
  const markers = [...run.crossings, run.end]
  const dc = (x: number, d: number) => x.toFixed(d).replace('.', ',')
  const lines = aimHeader([
    ['Format', 'AiM CSV File'],
    ['Session', 'Synthetic Ring'],
    ['Date', 'samedi 1 juin 2024'],
    ['Time', '14:05'],
    ['Sample Rate', '10'],
    ['Duration', dc(run.end, 3)],
    ['Segment', 'Session'],
    ['Segment Times', ...segmentTimes(markers).map(s => clock(s).replace('.', ','))],
  ], ';')
  lines.push('')
  lines.push(['Time', 'Speed', 'Lat', 'Lon', 'Throttle'].map(q).join(';'))
  lines.push(['sec', 'mph', 'deg', 'deg', ''].map(q).join(';'))
  for (const s of run.samples) {
    lines.push([dc(s.t, 3), dc(s.v / 1.609344, 2), dc(s.lat, 7), dc(s.lon, 7), dc(s.tps / 100, 3)].map(q).join(';'))
  }
  return lines.join('\n') + '\n'
}

/** Messy export, 5 Hz, 8 laps: BOM, trailing delimiters, bad cells, duplicates, gap, reset, extra beacon. */
export function messyCsv(): string {
  const run = simulate(5, 8)
  const m = [...run.crossings, run.end]
  // Spurious beacon halfway through lap 4 (between crossings 3 and 4).
  const extra = Math.round(((m[3] + m[4]) / 2) * 1000) / 1000
  const markers = [...m.slice(0, 4), extra, ...m.slice(4)]
  const seg = segmentTimes(markers)
  seg[1] += 0.5 // one Segment Time disagrees with the markers
  const lines = aimHeader([
    ['Format', 'AiM CSV File'],
    ['Session', 'Synthetic Ring'],
    ['Vehicle', 'Test Car'],
    ['Racer', 'Driver B'],
    ['Date', 'Sunday, June 2, 2024'],
    ['Time', '3:40 PM'],
    ['Sample Rate', '5'],
    ['Duration', run.end.toFixed(3)],
    ['Segment', 'Session'],
    ['Beacon Markers', ...markers.map(x => x.toFixed(3))],
    ['Segment Times', ...seg.map(clock)],
  ]).map(l => l + ',')
  lines.push(',')
  lines.push(['Time', 'GPS Speed', 'GPS Latitude', 'GPS Longitude', 'RPM', 'Throttle Pos', 'Brake Press', 'Lambda', 'Empty Channel'].map(q).join(',') + ',')
  lines.push(['s', 'km/h', 'deg', 'deg', 'rpm', '%', 'bar', '', ''].map(q).join(',') + ',')
  const gapFrom = m[1] + 10 // 3 s hole inside lap 2
  const resetAt = m[6] + 12 // timer restarts inside lap 7
  let resetBase = NaN
  for (const [i, s] of run.samples.entries()) {
    if (s.t > gapFrom && s.t < gapFrom + 3) continue
    let time = s.t
    if (s.t >= resetAt) {
      if (Number.isNaN(resetBase)) resetBase = s.t
      time = s.t - resetBase // logger clock back to zero
    }
    const cells = [time.toFixed(3), s.v.toFixed(1), s.lat.toFixed(7), s.lon.toFixed(7), s.rpm.toFixed(0), s.tps.toFixed(1), s.brk.toFixed(2), '0.98', '']
    if (i === 50) cells[4] = '-'
    if (i === 51) cells[4] = 'NaN'
    if (i === 52) cells[2] = '999' // impossible latitude
    if (i === 60 || i === 61) { cells[2] = '0'; cells[3] = '0' } // no GPS fix
    if (i === 70) cells[1] = '-50' // impossible speed
    lines.push(cells.map(q).join(',') + ',')
    if (i === 100) lines.push(cells.map(q).join(',') + ',') // duplicate row
    if (i === 120) lines.push([(s.t - 0.25).toFixed(3), ...cells.slice(1)].map(q).join(',') + ',') // out of order
    if (i === 130) lines.push(cells.slice(0, 3).map(q).join(',')) // short row
    if (i === 140) lines.push(['abc', ...cells.slice(1)].map(q).join(',') + ',') // bad time
  }
  return '﻿' + lines.join('\r\n') + '\r\n'
}

/** GPS-only logger: tabs, no laps, no speed channel, jittered timestamps. */
export function gpsOnlyCsv(): string {
  const run = simulate(5, 1, 0.2, 0.1, 0.4)
  const lines = [
    ['Format', 'AiM CSV File'],
    ['Session', 'Synthetic Ring'],
    ['Sample Rate', '5'],
    ['Duration', run.end.toFixed(3)],
    ['Segment', 'Session'],
  ].map(r => r.join('\t'))
  lines.push('')
  lines.push(['Time', 'GPS Latitude', 'GPS Longitude', 'GPS Altitude'].join('\t'))
  lines.push(['s', 'deg', 'deg', 'm'].join('\t'))
  for (const s of run.samples) lines.push([s.t.toFixed(3), s.lat.toFixed(7), s.lon.toFixed(7), '12.0'].join('\t'))
  return lines.join('\n') + '\n'
}

export const FIXTURES = {
  'aim-session.csv': sessionCsv,
  'aim-semicolon.csv': semicolonCsv,
  'aim-messy.csv': messyCsv,
  'aim-gps-only.csv': gpsOnlyCsv,
}

if (process.argv[1] && /generate\.ts$/.test(process.argv[1])) {
  for (const [name, make] of Object.entries(FIXTURES)) {
    writeFileSync(resolve('tests/fixtures', name), make(), 'utf8')
    console.log('wrote', name)
  }
}

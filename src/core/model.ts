export interface Channel {
  id: string
  name: string
  unit: string
  inputUnit?: string // present if a CSV channel's displayed unit changed
}
export interface Lap {
  number: number
  start: number // seconds in session clock at lap start
  time: Float64Array // elapsed seconds since lap start
  distance: Float64Array // metres since lap start, monotonic
  measuredLength?: number // before aligning laps for comparison
  distanceSource?: string
  // Seconds from the preceding sample to each observed lap-number change.
  // Only present when there were no line times in the export.
  counterWindow?:{start:number,finish:number}
  excludedByStartGap?:boolean
  excludedByClockOverlap?:boolean
  excludedBySplit?:boolean
  uncertainCrossings?:boolean // lengths fit multiple beacon interpretations
  counterId?:string // an integer lap counter changes only at a recorded tick
  gearId?:string
  unverifiedGpsZero?:boolean // GPS speed reached zero without independent receiver data
  // Derived path only. Keep sparse receiver samples unchanged in values.
  position?: {lat:Float64Array,lon:Float64Array}
  // Derived trace for a slower pressure sensor. Never replace missing raw cells.
  pressure?: {id:string,values:Float64Array,interval:number}
  // A valid lap clock can still contain a missed pressure sample.
  pressureLimit?: {ids:string[],seconds:number}
  // Treat channels as immutable. Adjacent laps can share a beacon sample.
  values: Record<string, Float64Array> // parallel arrays, missing samples NaN
  invalid?: string // reason to exclude lap
  gap?: number // largest observed time step, seconds
  uneven?:boolean // gap exceeds 1.5 times the session or local cadence, or GPS fix cadence
  gapLimit?: number // largest allowed interpolation interval
}
export interface Timing {
  first:number
  last:number
  basis:string
  offset?:number
  loggerOrigin?:number
  declaredDuration?:number
  interval?:number
  date?:string
  time?:string
  vehicle?:string
  event?:string
  track?:string
}
export interface Session {
  timing?:Timing
  name: string
  channels: Channel[] // canonical ids speed (km/h), lat/lon (degrees), throttle (%), brake, rpm where available
  laps: Lap[]
  warnings: string[]
  demo?: boolean
  previousBasis?:number // legacy views used the quickest timed lap even with speed gaps
  counterBasis?:{fastest:number,anchor:number} // scales before checking the preceding counter interval
  overlapBasis?:{fastest:number,anchor:number} // before excluding overlapping logger timestamps
  priorBasis?:{fastest:number,anchor:number} // before split and GPS-zero checks
  crossingBasis?:{fastest:number,anchor:number} // before corroborating repeated crossings
  cadenceBasis?:number // suggested distance scale before local row cadence checks
  recovered?:boolean|'telemetry'|'clock'|'counter'|'counter-clock'|'overlap'|'overlap-video'|'scale'|'scale-clock'|'split'|'split-clock'
  fingerprint?: string
  source?: Uint8Array<ArrayBuffer> // read-only payload transferred by the import worker
  format?: 'xrk' | 'xrz' // absent for CSV and demo sessions
  attached?:Session
}

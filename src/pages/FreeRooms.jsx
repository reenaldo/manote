import { useState, useEffect, useCallback } from 'react'
import './FreeRooms.css'

// ─── Resource IDs (ADE Math-Info) ────────────────────────────────────────────
// Add more group/room resource IDs here to expand coverage
const RESOURCE_IDS = ['19976']

// University closing time (last course ends at 17:30 Paris)
const CLOSING = { hour: 17, minute: 30 }

// ─── iCal parser ─────────────────────────────────────────────────────────────

function unfoldIcal(text) {
  // iCal lines can be folded (continuation line starts with space or tab)
  return text.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '')
}

function parseIcalDate(str) {
  // Handles: 20261022T063000Z (UTC) or 20261022T083000 (local)
  const clean = str.replace(/[TZ]/g, ' ').trim()
  const year  = parseInt(str.slice(0, 4))
  const month = parseInt(str.slice(4, 6)) - 1
  const day   = parseInt(str.slice(6, 8))
  const hour  = parseInt(str.slice(9, 11))
  const min   = parseInt(str.slice(11, 13))
  const sec   = parseInt(str.slice(13, 15) || '0')
  if (str.endsWith('Z')) {
    return new Date(Date.UTC(year, month, day, hour, min, sec))
  }
  // Treat as Europe/Paris local time (approximate: UTC+2 in summer, UTC+1 in winter)
  // For accuracy we convert via Intl — but a simple offset is fine for scheduling
  return new Date(year, month, day, hour, min, sec)
}

function parseIcal(text) {
  const unfolded = unfoldIcal(text)
  const events = []
  const blocks = unfolded.split('BEGIN:VEVENT')

  for (let i = 1; i < blocks.length; i++) {
    const block = blocks[i]

    const dtstart  = block.match(/DTSTART(?:;[^:]+)?:(\S+)/)?.[1]
    const dtend    = block.match(/DTEND(?:;[^:]+)?:(\S+)/)?.[1]
    const summary  = block.match(/SUMMARY:(.+)/)?.[1]?.trim() || ''
    const location = block.match(/LOCATION:(.+)/)?.[1]?.trim() || ''

    if (!dtstart || !dtend || !location || location === 'salle non définie') continue

    events.push({
      start:    parseIcalDate(dtstart),
      end:      parseIcalDate(dtend),
      summary,
      location,
    })
  }

  return events
}

// ─── Free-room computation ────────────────────────────────────────────────────

function toParisTime(date) {
  return new Date(date.toLocaleString('en-US', { timeZone: 'Europe/Paris' }))
}

function fmtTime(date) {
  return date.toLocaleTimeString('fr-FR', {
    timeZone: 'Europe/Paris',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function minutesUntil(date, now) {
  return Math.round((date - now) / 60000)
}

function fmtDuration(minutes) {
  if (minutes < 60) return `${minutes} min`
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return m === 0 ? `${h}h` : `${h}h${String(m).padStart(2, '0')}`
}

function computeRooms(events, now, bypassClosing = false, dayOffset = 0) {
  const parisNow = toParisTime(now)

  // Shift reference time by dayOffset days (stays in Paris-local frame)
  const refTime = new Date(parisNow)
  refTime.setDate(refTime.getDate() + dayOffset)

  // Day boundaries
  const todayStart = new Date(refTime); todayStart.setHours(0, 0, 0, 0)
  const todayEnd   = new Date(todayStart); todayEnd.setDate(todayEnd.getDate() + 1)

  // Closing time
  const closingTime = new Date(todayStart)
  closingTime.setHours(CLOSING.hour, CLOSING.minute, 0, 0)

  // Closing check only applies to today
  if (!bypassClosing && dayOffset === 0 && refTime >= closingTime) return []

  // Non-today days bypass closing automatically
  const effectiveBypass = bypassClosing || dayOffset !== 0

  // Group this day's events by room
  const byRoom = {}
  for (const ev of events) {
    const start = toParisTime(ev.start)
    const end   = toParisTime(ev.end)
    if (start >= todayEnd || end <= todayStart) continue
    if (!byRoom[ev.location]) byRoom[ev.location] = []
    byRoom[ev.location].push({ ...ev, start, end })
  }

  for (const room of Object.keys(byRoom)) {
    byRoom[room].sort((a, b) => a.start - b.start)
  }

  const results = []
  for (const [room, roomEvents] of Object.entries(byRoom)) {
    const current = roomEvents.find(e => e.start <= refTime && e.end > refTime)

    if (current) {
      let busyUntil = current.end
      let changed = true
      while (changed) {
        changed = false
        for (const e of roomEvents) {
          if (e.start <= busyUntil && e.end > busyUntil) { busyUntil = e.end; changed = true }
        }
      }
      const nextFree = roomEvents.find(e => e.start >= busyUntil)
      results.push({
        room, free: false, busyUntil,
        busyUntilStr: fmtTime(busyUntil),
        currentEvent: current.summary,
        nextFreeUntil: nextFree ? fmtTime(nextFree.start) : null,
        minutesBusy: minutesUntil(busyUntil, refTime),
      })
    } else {
      const next = roomEvents.find(e => e.start > refTime)
      const rawFreeUntil = next ? next.start : null
      const freeUntil = effectiveBypass
        ? rawFreeUntil
        : (rawFreeUntil ? (rawFreeUntil < closingTime ? rawFreeUntil : closingTime) : closingTime)
      const mins = freeUntil ? minutesUntil(freeUntil, refTime) : null
      results.push({
        room, free: true, freeUntil,
        freeUntilStr: freeUntil ? fmtTime(freeUntil) : null,
        nextEvent: next?.summary || null,
        minutesFree: mins,
      })
    }
  }

  results.sort((a, b) => {
    if (a.free && !b.free) return -1
    if (!a.free && b.free) return 1
    if (a.free && b.free) return (b.minutesFree ?? -1) - (a.minutesFree ?? -1)
    return (a.minutesBusy ?? 999) - (b.minutesBusy ?? 999)
  })

  return results
}

// ─── Timeline builder (for room detail) ──────────────────────────────────────

function buildTimeline(roomEvents) {
  if (!roomEvents.length) return []
  const slots = []
  let cursor = roomEvents[0].start
  for (const ev of roomEvents) {
    if (ev.start > cursor) {
      slots.push({ free: true, start: new Date(cursor), end: new Date(ev.start) })
    }
    slots.push({ free: false, start: ev.start, end: ev.end, summary: ev.summary })
    if (ev.end > cursor) cursor = ev.end
  }
  return slots
}

// ─── Component ────────────────────────────────────────────────────────────────

export default function FreeRooms() {
  const [rooms,          setRooms]          = useState(null)
  const [events,         setEvents]         = useState([])
  const [loading,        setLoading]        = useState(true)
  const [error,          setError]          = useState(null)
  const [lastFetch,      setLastFetch]      = useState(null)
  const [now,            setNow]            = useState(new Date())
  const [bypassClosing,  setBypassClosing]  = useState(false)
  const [dayOffset,      setDayOffset]      = useState(0)
  const [selectedRoom,   setSelectedRoom]   = useState(null)

  const changeDay = (offset) => {
    setDayOffset(offset)
    setBypassClosing(false)
  }

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const url = `/.netlify/functions/ade-proxy?resources=${RESOURCE_IDS.join(',')}`
      const res = await fetch(url)
      if (!res.ok) throw new Error(`Erreur ${res.status}`)
      const text = await res.text()
      const parsed = parseIcal(text)
      const current = new Date()
      setEvents(parsed)
      setRooms(computeRooms(parsed, current, bypassClosing, dayOffset))
      setNow(current)
      setLastFetch(current)
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }, [bypassClosing, dayOffset])

  useEffect(() => {
    load()
    const id = setInterval(load, 30 * 60 * 1000)
    return () => clearInterval(id)
  }, [load])

  // Recompute room statuses every minute without re-fetching
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 60000)
    return () => clearInterval(id)
  }, [])

  // Recompute when now or bypassClosing changes
  useEffect(() => {
    if (events.length > 0) setRooms(computeRooms(events, now, bypassClosing, dayOffset))
  }, [now, bypassClosing, dayOffset, events])

  const freeRooms = rooms?.filter(r => r.free) ?? []
  const busyRooms = rooms?.filter(r => !r.free) ?? []

  // Escape key closes modal
  useEffect(() => {
    if (!selectedRoom) return
    const handler = (e) => { if (e.key === 'Escape') setSelectedRoom(null) }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [selectedRoom])

  // Build timeline for selected room
  const selectedTimeline = selectedRoom ? (() => {
    const parisNow = toParisTime(now)
    const refTime  = new Date(parisNow); refTime.setDate(refTime.getDate() + dayOffset)
    const todayStart = new Date(refTime); todayStart.setHours(0, 0, 0, 0)
    const todayEnd   = new Date(todayStart); todayEnd.setDate(todayEnd.getDate() + 1)
    const roomEvents = events
      .filter(ev => ev.location === selectedRoom)
      .map(ev => ({ ...ev, start: toParisTime(ev.start), end: toParisTime(ev.end) }))
      .filter(ev => ev.start < todayEnd && ev.end > todayStart)
      .sort((a, b) => a.start - b.start)
    return buildTimeline(roomEvents)
  })() : []

  const clockStr = toParisTime(now).toLocaleTimeString('fr-FR', {
    hour: '2-digit', minute: '2-digit',
  })

  const refDay = (() => {
    const d = new Date(toParisTime(now))
    d.setDate(d.getDate() + dayOffset)
    return d
  })()

  const dateLabel = dayOffset === 0
    ? "Aujourd'hui"
    : refDay.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' })

  return (
    <div className="free-rooms">

      {/* Header */}
      <div className="fr-header">
        <div className="fr-header-left">
          <p className="fr-eyebrow">UFR Mathématiques-Informatique</p>
          <h1 className="fr-title">Salles libres</h1>
        </div>
        <div className="fr-header-right">
          <span className="fr-clock">{clockStr}</span>
          <button className="fr-refresh" onClick={load} disabled={loading} title="Actualiser">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="1 4 1 10 7 10"/>
              <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>
            </svg>
          </button>
        </div>
      </div>

      {/* Date navigation */}
      <div className="fr-date-nav">
        <button className="fr-date-arrow" onClick={() => changeDay(dayOffset - 1)} disabled={dayOffset <= -1}>
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="8 2 4 6 8 10"/>
          </svg>
        </button>
        <span className="fr-date-label">{dateLabel}</span>
        <button className="fr-date-arrow" onClick={() => changeDay(dayOffset + 1)} disabled={dayOffset >= 6}>
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="4 2 8 6 4 10"/>
          </svg>
        </button>
        {dayOffset !== 0 && (
          <button className="fr-date-today" onClick={() => changeDay(0)}>Auj.</button>
        )}
      </div>

      {error && <p className="fr-error">{error}</p>}

      {loading && !rooms && (
        <div className="fr-skeleton-wrap">
          {[1,2,3,4].map(i => <div key={i} className="fr-skeleton" />)}
        </div>
      )}

      {rooms && rooms.length === 0 && !bypassClosing && (
        <div className="fr-closed">
          <div className="fr-closed-main">
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <span className="fr-closed-icon">🔒</span>
              <p className="fr-closed-text">L'université est fermée (après {CLOSING.hour}h{String(CLOSING.minute).padStart(2,'0')})</p>
            </div>
            <button className="fr-closed-bypass" onClick={() => setBypassClosing(true)}>
              Voir quand même →
            </button>
          </div>
        </div>
      )}

      {rooms && rooms.length === 0 && bypassClosing && (
        <div className="fr-closed">
          <p className="fr-closed-text">Aucun cours prévu aujourd'hui — toutes les salles sont probablement libres.</p>
        </div>
      )}

      {bypassClosing && dayOffset === 0 && rooms && rooms.length > 0 && (
        <div className="fr-bypass-banner">
          Horaires indicatifs — l'université est normalement fermée après {CLOSING.hour}h{String(CLOSING.minute).padStart(2,'0')}.
        </div>
      )}

      {rooms && rooms.length > 0 && (
        <>
          {/* Summary */}
          <div className="fr-summary">
            <div className="fr-summary-stat">
              <span className="fr-summary-count">{freeRooms.length}</span>
              <span className="fr-summary-denom">/{rooms.length}</span>
            </div>
            <div className="fr-summary-meta">
              <span className="fr-summary-label">salles disponibles</span>
              {lastFetch && (
                <span className="fr-summary-time">mis à jour {fmtTime(lastFetch)}</span>
              )}
            </div>
          </div>

          <div className="fr-columns">

            {/* Free rooms */}
            <div className="fr-column">
              <div className="fr-column-header">
                <span className="fr-col-dot free" />
                <h2 className="fr-column-title">Disponibles</h2>
                <span className="fr-col-count">{freeRooms.length}</span>
              </div>
              {freeRooms.length === 0
                ? <p className="fr-empty">Aucune salle libre.</p>
                : freeRooms.map((r, i) => (
                  <div key={r.room} className="fr-card free" style={{ animationDelay: `${i * 40}ms` }} onClick={() => setSelectedRoom(r.room)}>
                    <div className="fr-card-row">
                      <span className="fr-card-name">{r.room}</span>
                      {r.minutesFree !== null
                        ? <span className="fr-badge free">{fmtDuration(r.minutesFree)}</span>
                        : <span className="fr-badge free">libre</span>
                      }
                    </div>
                    {r.freeUntilStr
                      ? <div className="fr-card-sub">libre jusqu'à <strong>{r.freeUntilStr}</strong></div>
                      : <div className="fr-card-sub">aucun cours ce jour</div>
                    }
                  </div>
                ))
              }
            </div>

            {/* Busy rooms */}
            <div className="fr-column">
              <div className="fr-column-header">
                <span className="fr-col-dot busy" />
                <h2 className="fr-column-title">Occupées</h2>
                <span className="fr-col-count">{busyRooms.length}</span>
              </div>
              {busyRooms.length === 0
                ? <p className="fr-empty">Toutes les salles sont libres !</p>
                : busyRooms.map((r, i) => (
                  <div key={r.room} className="fr-card busy" style={{ animationDelay: `${i * 40}ms` }} onClick={() => setSelectedRoom(r.room)}>
                    <div className="fr-card-row">
                      <span className="fr-card-name">{r.room}</span>
                      <span className="fr-badge busy">{fmtDuration(r.minutesBusy)}</span>
                    </div>
                    {r.currentEvent && (
                      <div className="fr-card-event">{r.currentEvent}</div>
                    )}
                    <div className="fr-card-sub">libre à <strong>{r.busyUntilStr}</strong></div>
                  </div>
                ))
              }
            </div>

          </div>
        </>
      )}

      {/* Room detail modal */}
      {selectedRoom && (
        <div className="fr-modal-backdrop" onClick={() => setSelectedRoom(null)}>
          <div className="fr-modal" onClick={e => e.stopPropagation()}>
            <div className="fr-modal-header">
              <div>
                <p className="fr-modal-label">Planning du jour</p>
                <span className="fr-modal-room">{selectedRoom}</span>
              </div>
              <button className="fr-modal-close" onClick={() => setSelectedRoom(null)}>
                <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <line x1="1" y1="1" x2="9" y2="9"/><line x1="9" y1="1" x2="1" y2="9"/>
                </svg>
              </button>
            </div>
            <div className="fr-modal-body">
              {selectedTimeline.length === 0
                ? <p className="fr-modal-empty">Aucun cours prévu aujourd'hui.</p>
                : selectedTimeline.map((slot, i) => {
                    const refNow = new Date(toParisTime(now)); refNow.setDate(refNow.getDate() + dayOffset)
                    const isCurrent = dayOffset === 0 && refNow >= slot.start && refNow < slot.end
                    return (
                      <div key={i} className={`fr-slot ${slot.free ? 'free' : 'busy'}${isCurrent ? ' current' : ''}`}>
                        <span className="fr-slot-time">
                          {fmtTime(slot.start)} – {fmtTime(slot.end)}
                        </span>
                        <span className="fr-slot-label">
                          {slot.free ? 'Libre' : slot.summary}
                        </span>
                        {isCurrent && <span className="fr-slot-now">maintenant</span>}
                      </div>
                    )
                  })
              }
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

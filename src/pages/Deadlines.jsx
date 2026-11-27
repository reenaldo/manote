import { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { fetchData } from './Calculator'
import { parseMoodleIcal, parseAdeExams, matchSubject, isForProgram, guessType, cleanTitle, downloadIcs } from '../lib/deadlines'
import './Deadlines.css'

// ─── Storage (everything stays in this browser) ──────────────────────────────

const KEY = {
  url:        'manote_dl_url',
  cache:      'manote_dl_cache',
  done:       'manote_dl_done',
  custom:     'manote_dl_custom',
  evalDates:  'manote_dl_eval_dates',
  evalHidden: 'manote_dl_eval_hidden',
  prefs:      'manote_dl_prefs',
  ade:        'manote_dl_ade',
}

function readStored(key, fallback) {
  try {
    const raw = localStorage.getItem(key)
    return raw ? JSON.parse(raw) : fallback
  } catch { return fallback }
}

function useStored(key, fallback) {
  const [value, setValue] = useState(() => readStored(key, fallback))
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* storage unavailable */ }
  }, [key, value])
  return [value, setValue]
}

// ─── Time helpers ────────────────────────────────────────────────────────────

const MIN  = 60 * 1000
const HOUR = 60 * MIN
const DAY  = 24 * HOUR
const REFRESH_AFTER = 5 * MIN
const ADE_REFRESH_AFTER = HOUR
// ADE weeks to fetch, enough to cover the end of the semester
const ADE_WEEKS = 16
// Lets the check be seen before the row moves to "Terminés"
const COMPLETE_DELAY = 500

const TYPE_LABELS = {
  devoir: 'Devoir',
  projet: 'Projet',
  examen: 'Examen',
  quiz:   'Quiz',
  perso:  'Perso',
}

const TYPE_FILTERS = [
  { code: 'all',    label: 'Tout' },
  { code: 'devoir', label: 'Devoirs' },
  { code: 'projet', label: 'Projets' },
  { code: 'examen', label: 'Examens' },
  { code: 'quiz',   label: 'Quiz' },
  { code: 'perso',  label: 'Perso' },
]

const GROUPS = [
  { code: 'late',  label: 'En retard' },
  { code: 'today', label: "Aujourd'hui" },
  { code: 'week',  label: 'Cette semaine' },
  { code: 'later', label: 'Plus tard' },
]

function urgency(due, now, done) {
  if (done) return 'done'
  const ms = due - now
  if (ms < 0)       return 'late'
  if (ms < DAY)     return 'critical'
  if (ms < 3 * DAY) return 'soon'
  if (ms < 7 * DAY) return 'week'
  return 'later'
}

function groupOf(due, now) {
  if (due < now) return 'late'
  const endOfToday = new Date(now); endOfToday.setHours(23, 59, 59, 999)
  if (due <= endOfToday) return 'today'
  if (due - now < 7 * DAY) return 'week'
  return 'later'
}

function fmtSpan(ms) {
  const s = Math.floor(Math.abs(ms) / 1000)
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d >= 1) return h ? `${d} j ${h} h` : `${d} j`
  if (h >= 1) return `${h} h ${String(m).padStart(2, '0')}`
  return `${m} min ${String(s % 60).padStart(2, '0')} s`
}

function fmtDue(date) {
  const day  = date.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' })
  const time = date.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })
  // Non-breaking spaces keep the date on one line
  return `${day} ${time}`.replace(/ /g, ' ')
}

function fmtAgo(ts, now) {
  const ms = now - ts
  if (ms < MIN) return "à l'instant"
  if (ms < HOUR) return `il y a ${Math.floor(ms / MIN)} min`
  if (ms < DAY) return `il y a ${Math.floor(ms / HOUR)} h`
  return `le ${new Date(ts).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })}`
}

// <input type="datetime-local"> works in local time, without timezone
function toLocalInput(date) {
  const pad = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function defaultDue() {
  const d = new Date(Date.now() + DAY)
  d.setHours(23, 59, 0, 0)
  return d
}

function newId() {
  return `perso:${crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`
}

// ─── Evaluations from the grade calculator ───────────────────────────────────

function subjectNames({ blocs }) {
  return [...new Set((blocs || []).flatMap(b => b.matieres.map(m => m.name)))]
}

function ungradedEvaluations({ blocs, savedGrades }) {
  const byKey = new Map()
  for (const bloc of blocs || []) {
    for (const m of bloc.matieres) {
      for (const f of m.fields) {
        const key   = `${f.matiere_code}::${f.field_name}`
        const grade = savedGrades?.[key]
        if (grade !== undefined && grade !== null && grade !== '') continue
        if (!byKey.has(key)) {
          byKey.set(key, { key, matiere: m.name, label: f.label, coeff: f.coeff, type: guessType(f.label) })
        }
      }
    }
  }
  return [...byKey.values()]
}

const MOODLE_LINK = /^https:\/\/moodle\.unistra\.fr\/calendar\/export_execute\.php\?.*authtoken=/

// ─── Root ────────────────────────────────────────────────────────────────────

export default function Deadlines({ student, onGoNotes }) {
  const [url,        setUrl]        = useStored(KEY.url, '')
  const [cache,      setCache]      = useStored(KEY.cache, null)
  const [done,       setDone]       = useStored(KEY.done, {})
  const [custom,     setCustom]     = useStored(KEY.custom, [])
  const [evalDates,  setEvalDates]  = useStored(KEY.evalDates, {})
  const [evalHidden, setEvalHidden] = useStored(KEY.evalHidden, {})
  const [prefs,      setPrefs]      = useStored(KEY.prefs, { type: 'all', course: 'all', showDone: false, skipMoodle: false })

  const [loading,    setLoading]    = useState(false)
  const [error,      setError]      = useState(null)
  const [online,     setOnline]     = useState(() => navigator.onLine)
  const [now,        setNow]        = useState(() => Date.now())
  const [sheet,      setSheet]      = useState(null)
  const [evals,      setEvals]      = useState({ status: 'none', list: [], subjects: [] })
  const [ade,        setAde]        = useStored(KEY.ade, null)
  const [completing, setCompleting] = useState({})

  const setPref = (patch) => setPrefs(p => ({ ...p, ...patch }))

  // ── Moodle fetch ──
  const fetchedAtRef = useRef(cache?.fetchedAt ?? 0)

  const refresh = useCallback(async (link) => {
    if (!link) return false
    setLoading(true)
    setError(null)
    try {
      const res = await fetch('/.netlify/functions/moodle-proxy', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ url: link }),
      })
      const text = await res.text()
      if (!res.ok) throw new Error(text || `Erreur ${res.status}`)
      const fetchedAt = Date.now()
      fetchedAtRef.current = fetchedAt
      setCache({ events: parseMoodleIcal(text), fetchedAt })
      setNow(fetchedAt)
      return true
    } catch (err) {
      setError(navigator.onLine ? err.message : 'Pas de connexion.')
      return false
    } finally {
      setLoading(false)
    }
  }, [setCache])

  // Reload when the app comes back to the foreground (or back online)
  useEffect(() => {
    if (!url) return
    const maybeRefresh = () => {
      if (document.visibilityState !== 'visible') return
      if (Date.now() - fetchedAtRef.current > REFRESH_AFTER) refresh(url)
    }
    const goOnline  = () => { setOnline(true); maybeRefresh() }
    const goOffline = () => setOnline(false)
    maybeRefresh()
    document.addEventListener('visibilitychange', maybeRefresh)
    window.addEventListener('online', goOnline)
    window.addEventListener('offline', goOffline)
    return () => {
      document.removeEventListener('visibilitychange', maybeRefresh)
      window.removeEventListener('online', goOnline)
      window.removeEventListener('offline', goOffline)
    }
  }, [url, refresh])

  // ── Evaluations from the Notes tab ──
  const studentNumber  = student?.student_number
  const studentProgram = student?.program
  useEffect(() => {
    if (!studentNumber) { setEvals({ status: 'none', list: [], subjects: [] }); return }
    let cancelled = false
    setEvals(e => ({ ...e, status: 'loading' }))
    fetchData({ student_number: studentNumber, program: studentProgram })
      .then(result => {
        if (cancelled) return
        if (result.noProgram) setEvals({ status: 'noProgram', list: [], subjects: [] })
        else setEvals({ status: 'ready', list: ungradedEvaluations(result), subjects: subjectNames(result) })
      })
      .catch(() => { if (!cancelled) setEvals(e => ({ ...e, status: 'error' })) })
    return () => { cancelled = true }
  }, [studentNumber, studentProgram])

  const ungradedKeys = useMemo(() => new Set(evals.list.map(e => e.key)), [evals.list])

  // ── CC and exams from the ADE timetable (only useful once we know the student's subjects) ──
  const adeFetchedAtRef = useRef(ade?.fetchedAt ?? 0)
  const hasSubjects = evals.subjects.length > 0
  useEffect(() => {
    if (!hasSubjects) return
    const maybeFetch = async () => {
      if (document.visibilityState !== 'visible') return
      if (Date.now() - adeFetchedAtRef.current < ADE_REFRESH_AFTER) return
      adeFetchedAtRef.current = Date.now()
      try {
        const res = await fetch(`/.netlify/functions/ade-proxy?weeks=${ADE_WEEKS}`)
        if (!res.ok) throw new Error()
        setAde({ events: parseAdeExams(await res.text()), fetchedAt: Date.now() })
      } catch {
        adeFetchedAtRef.current = 0 // retry next time the app is opened
      }
    }
    maybeFetch()
    document.addEventListener('visibilitychange', maybeFetch)
    return () => document.removeEventListener('visibilitychange', maybeFetch)
  }, [hasSubjects, setAde])

  const adeExams = useMemo(() => {
    if (!hasSubjects) return []
    const seen = new Set()
    const list = []
    for (const e of ade?.events || []) {
      if (!isForProgram(e, studentProgram)) continue
      const subject = matchSubject(e, evals.subjects)
      const key = `${e.title}|${e.due}`
      if (!subject || seen.has(key)) continue
      seen.add(key)
      list.push({ ...e, course: subject })
    }
    return list
  }, [ade, hasSubjects, evals.subjects, studentProgram])

  // ── All deadlines, from the three sources ──
  const items = useMemo(() => {
    const list = []
    for (const e of cache?.events || []) {
      // Cleaned here rather than in the parser so already-cached lists get it too
      list.push({ ...e, title: cleanTitle(e.title), due: new Date(e.due), source: 'moodle' })
    }
    for (const c of custom) {
      list.push({ id: c.id, title: c.title, course: c.course || '', type: 'perso', due: new Date(c.due), source: 'perso' })
    }
    for (const e of adeExams) {
      list.push({
        id: e.id, title: e.title, course: e.course, type: 'examen',
        location: e.location, due: new Date(e.due), source: 'ade',
      })
    }
    for (const [key, d] of Object.entries(evalDates)) {
      list.push({
        id: `eval:${key}`, evalKey: key, title: d.title, course: d.course, type: d.type,
        coeff: d.coeff, due: new Date(d.due), source: 'eval',
      })
    }
    // An exam that has started is no longer a deadline
    return list.filter(i => i.source !== 'ade' || i.due > Date.now()).sort((a, b) => a.due - b.due)
  }, [cache, custom, evalDates, adeExams])

  // A dated evaluation that received a grade counts as done
  const isDone = useCallback((item) =>
    !!done[item.id] || (item.source === 'eval' && evals.status === 'ready' && !ungradedKeys.has(item.evalKey))
  , [done, evals.status, ungradedKeys])

  // ── Live countdown: tick every second when something is due within the hour ──
  const urgentSoon = items.some(i => !isDone(i) && i.due - now > 0 && i.due - now < HOUR)
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), urgentSoon ? 1000 : 30 * 1000)
    return () => clearInterval(id)
  }, [urgentSoon])

  // ── Filters ──
  const courses = useMemo(
    () => [...new Set(items.map(i => i.course).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'fr')),
    [items],
  )
  const activeCourse = courses.includes(prefs.course) ? prefs.course : 'all'
  const inCourse     = items.filter(i => activeCourse === 'all' || i.course === activeCourse)
  const presentTypes = new Set(inCourse.map(i => i.type))
  const typeFilters  = TYPE_FILTERS.filter(t => t.code === 'all' || presentTypes.has(t.code))
  const activeType   = presentTypes.has(prefs.type) ? prefs.type : 'all'

  const filtered  = inCourse.filter(i => activeType === 'all' || i.type === activeType)
  const doneItems = filtered.filter(isDone)
  const openItems = filtered.filter(i => !isDone(i))
  const grouped   = GROUPS
    .map(g => ({ ...g, items: openItems.filter(i => groupOf(i.due, now) === g.code) }))
    .filter(g => g.items.length)

  const progress = filtered.length ? doneItems.length / filtered.length : 0
  const upcoming = openItems.filter(i => i.due >= now)

  // Written exams, QCM and orals are dated by ADE; only work to hand in is left to date by hand
  const adeLoaded   = !!ade?.events
  const datable     = evals.list.filter(e => !adeLoaded || (e.type !== 'examen' && e.type !== 'quiz'))
  const toDate      = datable.filter(e => !evalDates[e.key] && !evalHidden[e.key])
  const hiddenCount = datable.filter(e => !evalDates[e.key] && evalHidden[e.key]).length

  // ── Done / undo, with a short pause so the check is seen before the row moves ──
  const timers = useRef({})
  useEffect(() => {
    const pending = timers.current
    return () => {
      const ids = Object.keys(pending)
      ids.forEach(id => clearTimeout(pending[id]))
      if (ids.length) {
        const saved = readStored(KEY.done, {})
        for (const id of ids) saved[id] = true
        try { localStorage.setItem(KEY.done, JSON.stringify(saved)) } catch { /* storage unavailable */ }
      }
    }
  }, [])

  const clearCompleting = (id) => {
    clearTimeout(timers.current[id])
    delete timers.current[id]
    setCompleting(c => { const n = { ...c }; delete n[id]; return n })
  }

  const toggleDone = (item) => {
    const id = item.id
    if (completing[id]) { clearCompleting(id); return }
    if (isDone(item)) {
      setDone(prev => { const n = { ...prev }; delete n[id]; return n })
      return
    }
    setCompleting(c => ({ ...c, [id]: true }))
    timers.current[id] = setTimeout(() => {
      setDone(prev => ({ ...prev, [id]: true }))
      clearCompleting(id)
    }, COMPLETE_DELAY)
  }

  // ── Add / edit ──
  const saveEdit = ({ title, course, due }) => {
    const iso = due.toISOString()
    if (sheet.mode === 'perso-new') {
      setCustom(c => [...c, { id: newId(), title, course, due: iso }])
    } else if (sheet.mode === 'perso-edit') {
      setCustom(c => c.map(x => x.id === sheet.item.id ? { ...x, title, course, due: iso } : x))
    } else {
      const ev = sheet.item
      setEvalDates(d => ({ ...d, [ev.key]: { due: iso, title: ev.title, course: ev.course, type: ev.type, coeff: ev.coeff } }))
    }
    setSheet(null)
  }

  const deleteFromSheet = () => {
    const { mode, item } = sheet
    if (mode === 'perso-edit') {
      setCustom(c => c.filter(x => x.id !== item.id))
      setDone(prev => { const n = { ...prev }; delete n[item.id]; return n })
    } else if (mode === 'eval') {
      // Removing the date sends it back to "À dater"
      setEvalDates(d => { const n = { ...d }; delete n[item.key]; return n })
    }
    setSheet(null)
  }

  const openEdit = (item) => setSheet(item.source === 'perso'
    ? { mode: 'perso-edit', item }
    : { mode: 'eval', item: { key: item.evalKey, title: item.title, course: item.course, type: item.type, coeff: item.coeff, due: item.due } })

  const connect = async (link) => {
    const ok = await refresh(link)
    if (ok) { setUrl(link); setPref({ skipMoodle: false }) }
    return ok
  }

  const forgetMoodle = () => {
    setUrl('')
    setCache(null)
    fetchedAtRef.current = 0
    setPref({ skipMoodle: false })
  }

  // ── Setup screen ──
  if (!url && !prefs.skipMoodle) {
    return (
      <Setup
        onConnect={connect}
        loading={loading}
        error={error}
        onSkip={() => setPref({ skipMoodle: true })}
      />
    )
  }

  const rowProps = (item) => ({
    item,
    now,
    checked:  isDone(item) || !!completing[item.id],
    onToggle: () => toggleDone(item),
    onEdit:   item.source !== 'moodle' ? () => openEdit(item) : null,
  })

  return (
    <div className="dl">

      {/* Header */}
      <div className="dl-header">
        <div>
          <h1 className="dl-title">Deadlines</h1>
          {url && (
            <p className="dl-updated">
              {loading ? 'Mise à jour…' : cache?.fetchedAt ? `Mis à jour ${fmtAgo(cache.fetchedAt, now)}` : ''}
            </p>
          )}
        </div>
        <div className="dl-header-actions">
          {url && (
            <button
              className={`dl-icon-btn${loading ? ' spinning' : ''}`}
              onClick={() => refresh(url)}
              disabled={loading}
              aria-label="Actualiser"
              title="Actualiser"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>
              </svg>
            </button>
          )}
          <button className="dl-btn" onClick={() => setSheet({ mode: 'perso-new' })}>Ajouter</button>
        </div>
      </div>

      {url && !online && (
        <p className="dl-note">Hors ligne. Dernière liste chargée {cache?.fetchedAt ? fmtAgo(cache.fetchedAt, now) : ''}.</p>
      )}
      {url && online && error && <p className="dl-error">{error}</p>}

      {/* Progress */}
      {filtered.length > 0 && (
        <div className="dl-progress">
          <div className="dl-progress-text">
            <span>{doneItems.length} sur {filtered.length} terminés</span>
            <span>{Math.round(progress * 100)} %</span>
          </div>
          <div
            className="dl-bar"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={filtered.length}
            aria-valuenow={doneItems.length}
            aria-label="Progression"
          >
            <div className="dl-bar-fill" style={{ transform: `scaleX(${progress})` }} />
          </div>
        </div>
      )}

      {/* Filters */}
      {items.length > 0 && (
        <div className="dl-filters">
          <div className="dl-tabs" role="tablist" aria-label="Type">
            {typeFilters.map(t => (
              <button
                key={t.code}
                role="tab"
                aria-selected={activeType === t.code}
                className={`dl-tab${activeType === t.code ? ' active' : ''}`}
                onClick={() => setPref({ type: t.code })}
              >
                {t.label}
              </button>
            ))}
          </div>
          {courses.length > 1 && (
            <select
              className="dl-select"
              value={activeCourse}
              onChange={e => setPref({ course: e.target.value })}
              aria-label="Cours"
            >
              <option value="all">Tous les cours</option>
              {courses.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          )}
        </div>
      )}

      {/* List */}
      {filtered.length === 0 && (
        <p className="dl-empty">
          {items.length === 0
            ? url && loading ? 'Chargement…' : 'Aucune échéance.'
            : 'Aucune échéance pour ce filtre.'}
        </p>
      )}

      {grouped.map(g => (
        <section key={g.code} className="dl-group">
          <h2 className={`dl-group-title g-${g.code}`}>{g.label}</h2>
          <ul className="dl-list">
            {g.items.map(item => <Row key={item.id} {...rowProps(item)} />)}
          </ul>
        </section>
      ))}

      {doneItems.length > 0 && (
        <section className="dl-group">
          <button
            className="dl-group-title dl-group-toggle"
            onClick={() => setPref({ showDone: !prefs.showDone })}
            aria-expanded={prefs.showDone}
          >
            Terminés ({doneItems.length}) {prefs.showDone ? '−' : '+'}
          </button>
          {prefs.showDone && (
            <ul className="dl-list">
              {doneItems.map(item => <Row key={item.id} {...rowProps(item)} />)}
            </ul>
          )}
        </section>
      )}

      {/* Evaluations to date */}
      <section className="dl-group dl-evals">
        <h2 className="dl-section-title">Évaluations à dater</h2>
        <p className="dl-section-sub">
          {adeLoaded
            ? "Rendus et projets de l'onglet Notes sans date. Les CC et examens viennent de l'emploi du temps."
            : "Les évaluations de l'onglet Notes qui n'ont pas encore de note."}
        </p>

        {evals.status === 'none' && (
          <p className="dl-note">
            <button className="dl-link" onClick={onGoNotes}>Identifie-toi dans Notes</button> pour les voir ici.
          </p>
        )}
        {evals.status === 'noProgram' && (
          <p className="dl-note">
            <button className="dl-link" onClick={onGoNotes}>Choisis ton parcours dans Notes</button> pour les voir ici.
          </p>
        )}
        {evals.status === 'loading' && <p className="dl-note">Chargement…</p>}
        {evals.status === 'error' && <p className="dl-note">Impossible de charger les évaluations.</p>}
        {evals.status === 'ready' && toDate.length === 0 && (
          <p className="dl-note">Rien à dater.</p>
        )}

        {evals.status === 'ready' && toDate.length > 0 && (
          <ul className="dl-list">
            {toDate.map(ev => (
              <li key={ev.key} className="dl-eval">
                <div className="dl-row-body">
                  <span className="dl-row-title">{ev.label}</span>
                  <span className="dl-row-meta">
                    {ev.matiere}{ev.coeff ? ` · coeff ${ev.coeff}` : ''}
                  </span>
                </div>
                <div className="dl-eval-actions">
                  <button
                    className="dl-link"
                    onClick={() => setSheet({ mode: 'eval', item: { key: ev.key, title: ev.label, course: ev.matiere, type: ev.type, coeff: ev.coeff } })}
                  >
                    Dater
                  </button>
                  <button className="dl-link muted" onClick={() => setEvalHidden(h => ({ ...h, [ev.key]: true }))}>
                    Masquer
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        {evals.status === 'ready' && hiddenCount > 0 && (
          <button className="dl-link muted" onClick={() => setEvalHidden({})}>
            Réafficher les masquées ({hiddenCount})
          </button>
        )}
      </section>

      {/* Footer */}
      <div className="dl-footer">
        <button className="dl-link" onClick={() => downloadIcs('deadlines.ics', upcoming)} disabled={!upcoming.length}>
          Exporter vers mon calendrier (.ics)
        </button>
        {url
          ? <button className="dl-link muted" onClick={forgetMoodle}>Changer de lien Moodle</button>
          : <button className="dl-link" onClick={() => setPref({ skipMoodle: false })}>Connecter Moodle</button>}
      </div>

      {sheet && (
        <EditSheet
          sheet={sheet}
          courses={courses}
          onSave={saveEdit}
          onDelete={deleteFromSheet}
          onClose={() => setSheet(null)}
        />
      )}
    </div>
  )
}

// ─── Row ─────────────────────────────────────────────────────────────────────

function Row({ item, now, checked, onToggle, onEdit }) {
  const u  = urgency(item.due, now, checked)
  const ms = item.due - now

  const status = checked
    ? item.type === 'examen' ? 'Passé' : 'Rendu'
    : ms < 0 ? `il y a ${fmtSpan(ms)}` : fmtSpan(ms)

  return (
    <li className={`dl-row u-${u}`}>
      <button
        className={`dl-check${checked ? ' checked' : ''}`}
        role="checkbox"
        aria-checked={checked}
        aria-label={checked ? `Marquer « ${item.title} » comme non terminé` : `Marquer « ${item.title} » comme terminé`}
        onClick={onToggle}
      >
        <span className="dl-check-box">
          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3.5 8.5l3 3 6-7" />
          </svg>
        </span>
      </button>

      <div className="dl-row-body">
        <span className="dl-row-title">{item.title}</span>
        <span className="dl-row-meta">
          {[item.course, TYPE_LABELS[item.type], fmtDue(item.due), item.location].filter(Boolean).join(' · ')}
        </span>
        {onEdit && <button className="dl-link small" onClick={onEdit}>Modifier</button>}
      </div>

      <span className="dl-row-countdown">{status}</span>
    </li>
  )
}

// ─── Setup ───────────────────────────────────────────────────────────────────

function Setup({ onConnect, loading, error, onSkip }) {
  const [value, setValue] = useState('')
  const [localError, setLocalError] = useState(null)

  const submit = async (e) => {
    e.preventDefault()
    const link = value.trim()
    if (!MOODLE_LINK.test(link)) {
      setLocalError("Ce n'est pas un lien d'export Moodle. Il commence par https://moodle.unistra.fr/calendar/export_execute.php")
      return
    }
    setLocalError(null)
    await onConnect(link)
  }

  const shownError = localError || error

  return (
    <div className="dl dl-setup">
      <div>
        <h1 className="dl-title">Deadlines</h1>
        <p className="dl-updated">Colle ton lien d'export de calendrier Moodle.</p>
      </div>

      <form className="dl-setup-form" onSubmit={submit}>
        <input
          className="dl-input"
          type="url"
          inputMode="url"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder="https://moodle.unistra.fr/calendar/export_execute.php?…"
          value={value}
          onChange={e => { setValue(e.target.value); setLocalError(null) }}
          aria-label="Lien d'export Moodle"
          aria-invalid={!!shownError}
        />
        {shownError && <p className="dl-error">{shownError}</p>}
        <button className="btn-primary dl-setup-btn" type="submit" disabled={loading || !value.trim()}>
          {loading ? 'Chargement…' : 'Valider'}
        </button>
      </form>

      <div className="dl-steps">
        <h2 className="dl-section-title">Où trouver le lien</h2>
        <ol>
          <li>Sur moodle.unistra.fr, ouvre le Calendrier.</li>
          <li>En bas de la page, clique sur « Exporter le calendrier ».</li>
          <li>Choisis « Tous les cours » et « Événements récents et à venir ».</li>
          <li>Clique sur « Obtenir l'adresse URL du calendrier » et copie-la.</li>
        </ol>
        <p className="dl-note">Le lien reste sur ton appareil. Ne le partage pas.</p>
      </div>

      <button className="dl-link muted" onClick={onSkip}>Continuer sans Moodle</button>
    </div>
  )
}

// ─── Add / edit sheet ────────────────────────────────────────────────────────

function EditSheet({ sheet, courses, onSave, onDelete, onClose }) {
  const { mode, item } = sheet
  const isPerso = mode !== 'eval'

  const [title,  setTitle]  = useState(item?.title ?? '')
  const [course, setCourse] = useState(item?.course ?? '')
  const [due,    setDue]    = useState(() => toLocalInput(item?.due ? new Date(item.due) : defaultDue()))

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const dueDate = new Date(due)
  const valid   = !isNaN(dueDate) && (!isPerso || title.trim())

  const submit = (e) => {
    e.preventDefault()
    if (!valid) return
    onSave({ title: title.trim(), course: course.trim(), due: dueDate })
  }

  const heading = mode === 'perso-new' ? 'Nouvelle échéance' : mode === 'perso-edit' ? 'Modifier' : item.title

  return (
    <div className="dl-sheet-backdrop" onClick={onClose}>
      <form
        className="dl-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={heading}
        onClick={e => e.stopPropagation()}
        onSubmit={submit}
      >
        <div className="dl-sheet-header">
          <h2 className="dl-sheet-heading">{heading}</h2>
          {!isPerso && <p className="dl-row-meta">{item.course}</p>}
        </div>

        {isPerso && (
          <>
            <label className="dl-field">
              <span className="dl-field-label">Titre</span>
              <input
                className="dl-input"
                value={title}
                onChange={e => setTitle(e.target.value)}
                autoFocus={mode === 'perso-new'}
                maxLength={120}
              />
            </label>
            <label className="dl-field">
              <span className="dl-field-label">Cours (optionnel)</span>
              <input
                className="dl-input"
                value={course}
                onChange={e => setCourse(e.target.value)}
                list="dl-courses"
                maxLength={80}
              />
              <datalist id="dl-courses">
                {courses.map(c => <option key={c} value={c} />)}
              </datalist>
            </label>
          </>
        )}
        <label className="dl-field">
          <span className="dl-field-label">Date et heure</span>
          <input
            className="dl-input"
            type="datetime-local"
            value={due}
            onChange={e => setDue(e.target.value)}
            required
          />
        </label>

        <div className="dl-sheet-footer">
          {mode === 'perso-edit' && (
            <button type="button" className="dl-link danger" onClick={onDelete}>Supprimer</button>
          )}
          {mode === 'eval' && item.due && (
            <button type="button" className="dl-link muted" onClick={onDelete}>Retirer la date</button>
          )}
          <button type="button" className="dl-link muted dl-cancel" onClick={onClose}>Annuler</button>
          <button type="submit" className="btn-primary" disabled={!valid}>Enregistrer</button>
        </div>
      </form>
    </div>
  )
}

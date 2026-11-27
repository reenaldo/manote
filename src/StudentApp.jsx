import { useState } from 'react'
import Lookup from './pages/Lookup'
import Calculator from './pages/Calculator'
import FreeRooms from './pages/FreeRooms'
import Deadlines from './pages/Deadlines'

const SESSION_KEY = 'manote_student'
// Deadlines needs the student across app launches (home-screen app), so keep the minimum in localStorage
const DEADLINES_STUDENT_KEY = 'manote_dl_student'
const TABS = ['notes', 'salles', 'deadlines']

function readJson(storage, key) {
  try {
    const saved = storage.getItem(key)
    return saved ? JSON.parse(saved) : null
  } catch { return null }
}

export default function StudentApp() {
  const [student, setStudent] = useState(() => readJson(sessionStorage, SESSION_KEY))
  const [remembered, setRemembered] = useState(() => readJson(localStorage, DEADLINES_STUDENT_KEY))

  const [tab, setTab] = useState(() => {
    const fromUrl = new URLSearchParams(window.location.search).get('tab')
    return TABS.includes(fromUrl) ? fromUrl : 'notes'
  })

  const handleFound = (s) => {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(s))
    const minimal = { student_number: s.student_number, program: s.program ?? null }
    try { localStorage.setItem(DEADLINES_STUDENT_KEY, JSON.stringify(minimal)) } catch { /* storage unavailable */ }
    setStudent(s)
    setRemembered(minimal)
  }

  const handleChange = () => {
    sessionStorage.removeItem(SESSION_KEY)
    try { localStorage.removeItem(DEADLINES_STUDENT_KEY) } catch { /* storage unavailable */ }
    setStudent(null)
    setRemembered(null)
  }

  return (
    <div className="app">
      <nav className="nav">
        <div
          className="nav-logo"
          style={{ cursor: 'pointer' }}
          onClick={() => { setTab('notes'); if (student) handleChange() }}
        >
          MANOTE
        </div>

        <div className="nav-right">
          <div className="nav-tabs">
            <button
              className={`nav-tab ${tab === 'notes' ? 'active' : ''}`}
              onClick={() => setTab('notes')}
            >
              Notes
            </button>
            <button
              className={`nav-tab ${tab === 'salles' ? 'active' : ''}`}
              onClick={() => setTab('salles')}
            >
              Salles<span className="nav-tab-long"> libres</span>
            </button>
            <button
              className={`nav-tab ${tab === 'deadlines' ? 'active' : ''}`}
              onClick={() => setTab('deadlines')}
            >
              Deadlines
            </button>
          </div>

          {student && tab === 'notes' && (
            <button className="nav-admin" onClick={handleChange} aria-label="Changer d'étudiant">
              <span className="nav-admin-text">Changer</span>
              <svg className="nav-admin-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M16 3h5v5"/><path d="M21 3l-7 7"/><path d="M8 21H3v-5"/><path d="M3 21l7-7"/>
              </svg>
            </button>
          )}
        </div>
      </nav>

      <main className="main">
        {tab === 'salles'
          ? <FreeRooms />
          : tab === 'deadlines'
            ? <Deadlines student={student ?? remembered} onGoNotes={() => setTab('notes')} />
            : !student
              ? <Lookup onFound={handleFound} />
              : <Calculator student={student} />
        }
      </main>
    </div>
  )
}

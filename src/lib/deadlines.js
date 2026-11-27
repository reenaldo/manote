// ─── Moodle iCal parsing ─────────────────────────────────────────────────────

function unfold(text) {
  // iCal lines can be folded (continuation line starts with space or tab)
  return text.replace(/\r?\n[ \t]/g, '')
}

function unescapeText(str) {
  return str.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1').trim()
}

function readProp(block, name) {
  const m = block.match(new RegExp(`^${name}(;[^:\\r\\n]*)?:(.*)$`, 'm'))
  return m ? { params: m[1] || '', value: m[2].replace(/\r$/, '') } : null
}

function parseIcalDate({ params, value }) {
  const y = +value.slice(0, 4), mo = +value.slice(4, 6) - 1, d = +value.slice(6, 8)
  // All-day event: due at the end of that day
  if (params.includes('VALUE=DATE') || value.length === 8) return new Date(y, mo, d, 23, 59)
  const h = +value.slice(9, 11), mi = +value.slice(11, 13), s = +(value.slice(13, 15) || 0)
  return value.endsWith('Z') ? new Date(Date.UTC(y, mo, d, h, mi, s)) : new Date(y, mo, d, h, mi, s)
}

// "X s'ouvre", "X opens", "Ouverture : X" are not deadlines
const OPENING = /(\s(s['’]ouvre|ouvre|opens)\s*$|^ouverture\b)/i

const DUE_SUFFIX = /\s+(est à remettre|doit être (remis|rendu|effectué|terminé)|est dû|est échu|se ferme|ferme|is due|closes|due)\s*$/i
const DUE_PREFIX = /^(fermeture|échéance|date limite)\s*[:\-–]\s*/i

// "Projet NS2 - 2026-2027 - Partie 1 - 18/12/2026" → "Projet NS2 – Partie 1"
// The year and date are dropped because the due date is already shown under the title.
const SCHOOL_YEAR = /\b20\d{2}\s*[-/–]\s*20\d{2}\b/g
const DATE        = /\b(\d{1,2}[/.]\d{1,2}([/.]\d{2,4})?|20\d{2}-\d{2}-\d{2})\b/g

export function cleanTitle(title) {
  const parts = title
    .replace(SCHOOL_YEAR, '')
    .replace(DATE, '')
    .replace(/\(\s*\)/g, '')
    .split(/\s+[-–—|]\s*|\s*[-–—|]\s+/)
    .map(p => p.trim())
    .filter(Boolean)
  return parts.length ? parts.join(' – ') : title
}

export function guessType(text) {
  const t = text.toLowerCase()
  if (/(examen|partiel|\bexam\b|écrit|ecrit|contrôle|controle|\bcc\s?\d*\b|\bct\b|oral|soutenance|épreuve pratique)/.test(t)) return 'examen'
  if (/(projet|project)/.test(t)) return 'projet'
  if (/(quiz|qcm|\btest\b)/.test(t)) return 'quiz'
  return 'devoir'
}

export function parseMoodleIcal(text) {
  const blocks = unfold(text).split('BEGIN:VEVENT').slice(1)
  const events = []

  for (const block of blocks) {
    const uid     = readProp(block, 'UID')?.value
    const start   = readProp(block, 'DTSTART')
    const summary = unescapeText(readProp(block, 'SUMMARY')?.value || '')
    if (!uid || !start || !summary || OPENING.test(summary)) continue

    const title = summary.replace(DUE_PREFIX, '').replace(DUE_SUFFIX, '') || summary

    events.push({
      id:     `moodle:${uid}`,
      title,
      course: unescapeText(readProp(block, 'CATEGORIES')?.value || ''),
      type:   guessType(summary),
      due:    parseIcalDate(start).toISOString(),
    })
  }

  return events
}

// ─── ADE exams (CC, examens) ─────────────────────────────────────────────────

const EXAM_PREFIX = /^(cc\s*\d*|examen|partiel|contr[ôo]le\s*\d*|ds\s*\d*|ct)\b\.?\s*/i
const PROGRAM_TAGS = { siris: 'SIRIS', codia: 'CODIA', sil: 'SIL', i3d: 'I3D' }

export function parseAdeExams(text) {
  const blocks = unfold(text).split('BEGIN:VEVENT').slice(1)
  const exams = []

  for (const block of blocks) {
    const uid     = readProp(block, 'UID')?.value
    const start   = readProp(block, 'DTSTART')
    const summary = unescapeText(readProp(block, 'SUMMARY')?.value || '')
    if (!uid || !start || !EXAM_PREFIX.test(summary)) continue

    exams.push({
      id:       `ade:${uid}`,
      title:    summary,
      subject:  summary.replace(EXAM_PREFIX, ''),
      location: unescapeText(readProp(block, 'LOCATION')?.value || ''),
      groups:   unescapeText(readProp(block, 'DESCRIPTION')?.value || ''),
      due:      parseIcalDate(start).toISOString(),
    })
  }

  return exams
}

// Words that carry no subject meaning ("Souten. Compil", "Examen Pré et post Réseaux")
const STOP_WORDS = new Set(['des', 'les', 'pour', 'aux', 'pre', 'post', 'souten', 'soutenance', 'oral'])

function words(str) {
  return str
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter(w => w.length >= 3 && !STOP_WORDS.has(w))
}

// Finds which of the student's subjects an ADE exam belongs to.
// Every word of the exam must match (abbreviations like "Compil" count), and a single
// word must cover the whole subject name, so "Réseaux" alone won't match "Services réseaux".
export function matchSubject(exam, subjects) {
  const examWords = words(exam.subject)
  if (!examWords.length) return null

  let best = null, bestScore = 0, tie = false
  for (const subject of subjects) {
    const subjectWords = words(subject)
    const matched = new Set()
    const allFound = examWords.every(e => {
      const hit = subjectWords.find(s => s.startsWith(e) || e.startsWith(s))
      if (hit) matched.add(hit)
      return !!hit
    })
    if (!allFound) continue
    const coverage = matched.size / subjectWords.length
    const enough = coverage === 1 || (examWords.length >= 2 && coverage >= 0.5)
    if (!enough) continue
    if (coverage > bestScore) { best = subject; bestScore = coverage; tie = false }
    else if (coverage === bestScore) tie = true
  }
  return tie ? null : best
}

// ADE lists the groups attending; skip exams that name only other programs
export function isForProgram(exam, program) {
  const tag = PROGRAM_TAGS[program]
  if (!tag) return true
  const named = Object.values(PROGRAM_TAGS).filter(t => new RegExp(`\\b${t}\\b`).test(exam.groups))
  return !named.length || named.includes(tag)
}

// ─── .ics export ─────────────────────────────────────────────────────────────

function toIcsDate(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
}

function escapeText(str) {
  return str.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/([,;])/g, '\\$1')
}

function fold(line) {
  // RFC 5545: lines longer than 75 octets are folded (approximated in characters)
  const parts = []
  for (let i = 0; i < line.length; i += 73) parts.push((i ? ' ' : '') + line.slice(i, i + 73))
  return parts.join('\r\n')
}

export function buildIcs(items) {
  const stamp = toIcsDate(new Date())
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//MaNote//Deadlines//FR', 'CALSCALE:GREGORIAN']

  for (const item of items) {
    const summary = item.course ? `${item.title} · ${item.course}` : item.title
    lines.push(
      'BEGIN:VEVENT',
      `UID:${item.id.replace(/[^\w.-]/g, '_')}@manote`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${toIcsDate(item.due)}`,
      `DTEND:${toIcsDate(item.due)}`,
      `SUMMARY:${escapeText(summary)}`,
      'BEGIN:VALARM',
      'TRIGGER:-P1D',
      'ACTION:DISPLAY',
      `DESCRIPTION:${escapeText(summary)}`,
      'END:VALARM',
      'END:VEVENT',
    )
  }

  lines.push('END:VCALENDAR')
  return lines.map(fold).join('\r\n')
}

export function downloadIcs(filename, items) {
  const blob = new Blob([buildIcs(items)], { type: 'text/calendar;charset=utf-8' })
  const href = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = href
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(href), 1000)
}

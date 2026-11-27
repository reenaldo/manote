// Forwards a student's personal Moodle calendar export to the browser (Moodle sends no CORS headers).
// Only accepts Unistra Moodle export links, never stores or logs them.

const MOODLE_HOST = 'moodle.unistra.fr'
const EXPORT_PATH = '/calendar/export_execute.php'
const KEPT_PARAMS = ['userid', 'authtoken', 'preset_what', 'preset_time']

const reply = (statusCode, body, headers = {}) => ({
  statusCode,
  headers: {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  },
  body,
})

export const handler = async (event) => {
  if (event.httpMethod !== 'POST') return reply(405, 'Méthode non autorisée.')

  let link
  try {
    link = new URL(JSON.parse(event.body || '{}').url)
  } catch {
    return reply(400, "Ce lien n'est pas valide.")
  }

  if (link.protocol !== 'https:' || link.hostname !== MOODLE_HOST || link.pathname !== EXPORT_PATH) {
    return reply(400, "Ce n'est pas un lien d'export de calendrier Moodle Unistra.")
  }

  // Rebuild the URL from known params only, so the proxy can't be pointed anywhere else
  const params = new URLSearchParams()
  for (const key of KEPT_PARAMS) {
    const value = link.searchParams.get(key)
    if (value) params.set(key, value)
  }
  if (!params.get('userid') || !params.get('authtoken')) {
    return reply(400, 'Il manque userid ou authtoken dans le lien.')
  }
  if (!params.get('preset_what')) params.set('preset_what', 'all')
  if (!params.get('preset_time')) params.set('preset_time', 'recentupcoming')

  try {
    const res = await fetch(`https://${MOODLE_HOST}${EXPORT_PATH}?${params}`, { redirect: 'manual' })
    const text = await res.text()
    if (!res.ok || !text.includes('BEGIN:VCALENDAR')) {
      return reply(422, 'Moodle a refusé ce lien. Il est peut-être expiré : génère-en un nouveau.')
    }
    return reply(200, text, { 'Content-Type': 'text/calendar; charset=utf-8' })
  } catch {
    return reply(502, 'Moodle ne répond pas. Réessaie dans un instant.')
  }
}

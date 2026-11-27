export const handler = async (event) => {
  const resources = event.queryStringParameters?.resources || '19976'
  // Free rooms only need 2 weeks; deadlines ask for more to see upcoming exams
  const weeks = Math.min(Math.max(parseInt(event.queryStringParameters?.weeks, 10) || 2, 1), 20)
  const url = `https://adecons.unistra.fr/jsp/custom/modules/plannings/anonymous_cal.jsp?resources=${resources}&projectId=7&calType=ical&nbWeeks=${weeks}`

  try {
    const res = await fetch(url)
    if (!res.ok) return { statusCode: res.status, body: 'ADE error' }
    const text = await res.text()
    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=300',
      },
      body: text,
    }
  } catch (err) {
    return { statusCode: 500, body: err.message }
  }
}

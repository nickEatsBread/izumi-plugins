// Song card: names the song in the opening or ending that plays, as a card over the video. izumi
// draws the card and opens the search page itself, on the music service the viewer picked in the
// plugin's settings (Plugin API 3, izumi.ui.setCard). The plugin sends text, and nothing else.
//
// The songs come from AnimeThemes (rs.animethemes.moe/graphql), asked by the show's AniList ID and
// nothing else. Each theme there lists the episodes it plays over, so the song of this episode is the
// one whose range covers it; the latest such theme wins, as a later opening takes over from an earlier
// one. An entry with no episodes plays over the whole series.
//
// Nothing tells a plugin when the playhead moves, and the openings and endings (the skip windows)
// can arrive after the video starts. So the plugin asks for the player's status every two seconds,
// looks the songs up once per show and episode, and sends both cards. izumi shows each one only
// while its opening or ending plays and the controls are up.

const API = 'https://rs.animethemes.moe/graphql'
const WEEK = 7 * 24 * 60 * 60 * 1000
const DAY = 24 * 60 * 60 * 1000
const RETRY = 5 * 60 * 1000
export const POLL_MS = 2000

/** The one question the plugin asks: the themes of the show with this AniList ID, each with its
 *  song, who performs it, and the episodes it plays over. */
const QUERY = `query SongCard($id: Int!) {
  filterAnimeByExternalSite(site: ANILIST, id: $id) {
    themes {
      type
      sequence
      song { title { romaji native } staff { role as artist { name { main native } } } }
      entries { episodes }
    }
  }
}`

/** The request the plugin makes: the endpoint, and the question posted to it as JSON. The endpoint
 *  takes a JSON content type, and reports a question it could not answer with an errors block. */
export function lookupRequest(anilistId) {
  return { url: API, init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: QUERY, variables: { id: anilistId } }) } }
}

const list = (value) => (Array.isArray(value) ? value : [])
const clean = (text, max) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
const NUMBER = /\d+(?:\.\d+)?/

// "1-12", "13-", "-4", "1, 3-5", "5.5" and "1-12 (BD)": the episodes an entry plays over.
const EPISODES = /(\d+(?:\.\d+)?)?\s*-\s*(\d+(?:\.\d+)?)?|(\d+(?:\.\d+)?)/g

/** Whether an entry plays over this episode. An entry with no episodes plays over the whole series. */
export function covers(text, episode) {
  if (!text) return true
  for (const [, from, to, single] of String(text).matchAll(EPISODES)) {
    if (single !== undefined) {
      if (Number(single) === episode) return true
    } else if (from === undefined && to === undefined) {
      continue // a dash with no number around it
    } else if ((from === undefined || Number(from) <= episode) && (to === undefined || Number(to) >= episode)) {
      return true
    }
  }
  return false
}

/** What the cards need from an answer: for each theme, its song and the episodes it plays over. The
 *  answer is the database's: the shows that carry the ID, each with their themes. A theme's second
 *  line is who performs its song; a song credited only to its writers and arrangers has none. */
export function themesOf(answer) {
  const themes = []
  for (const anime of list(answer?.data?.filterAnimeByExternalSite)) {
    for (const theme of list(anime?.themes)) {
      const song = theme?.song
      const title = clean(song?.title?.romaji || song?.title?.native, 120)
      if (!title || (theme.type !== 'OP' && theme.type !== 'ED')) continue
      const performers = list(song?.staff).filter((person) => person?.role === 'Performance')
      themes.push({
        type: theme.type,
        sequence: Number(theme.sequence) || 1,
        title,
        // Credited "as" a name for this song, otherwise under their own.
        artists: [...new Set(performers.map((person) => clean(person.as, 60) || clean(person.artist?.name?.main, 60) || clean(person.artist?.name?.native, 60)))].filter(Boolean).slice(0, 5),
        entries: list(theme?.entries).map((entry) => (typeof entry?.episodes === 'string' ? entry.episodes.trim() : '')),
      })
    }
  }
  return themes
}

/** The theme whose song plays in this episode: the one with the latest range that covers it, then
 *  the highest sequence. With no episode number (a film, a special), a theme for the whole series
 *  comes first, and failing that the first theme. */
export function pickTheme(themes, episode) {
  let best = null
  let rank = -Infinity
  for (const theme of themes) {
    let score
    if (episode) {
      const playing = theme.entries.filter((text) => covers(text, episode))
      if (!playing.length) continue
      score = Math.max(...playing.map((text) => Number(text.match(NUMBER)?.[0]) || 0)) * 1000 + theme.sequence
    } else {
      score = (theme.entries.includes('') ? 1000 : 0) - theme.sequence
      if (!theme.entries.length) continue
    }
    if (score > rank) { rank = score; best = theme }
  }
  return best
}

/** The cards of an episode: one for its opening and one for its ending, where each has a song. */
export function cardsFor(themes, episode) {
  const cards = []
  for (const [type, segment] of [['OP', 'op'], ['ED', 'ed']]) {
    const theme = pickTheme(themes.filter((t) => t.type === type), episode)
    if (theme) cards.push({ segment, title: theme.title, ...(theme.artists.length ? { subtitle: theme.artists.join(', ') } : {}) })
  }
  return cards
}

/** The cards for a show and episode, and when to ask again if there are none. A show the database
 *  knows is kept for a week and one it has nothing for is asked again after a day; a lookup that
 *  failed (the database is down, or could not answer) is tried again in five minutes, so an outage
 *  costs no more than that. */
async function songs(api, id, episode, now) {
  const key = `themes:${id}`
  let saved
  try { saved = JSON.parse(await api.storage.get(key) ?? 'null') } catch { saved = null }
  if (saved && now() < saved.retryAt) return { cards: saved.themes ? cardsFor(saved.themes, episode) : null, retryAt: saved.retryAt }
  let themes = null
  let retryAt = now() + DAY
  try {
    const { url, init } = lookupRequest(id)
    const response = await api.fetch(url, init)
    if (!response.ok) throw new Error(`AnimeThemes answered ${response.status}`)
    const answer = await response.json()
    if (!answer?.data || answer.errors?.length) throw new Error(`AnimeThemes could not answer: ${clean(answer?.errors?.[0]?.message, 120) || 'nothing came back'}`)
    themes = themesOf(answer)
    if (themes.length) retryAt = now() + WEEK
    else themes = null
  } catch (error) {
    api.log('could not look the songs up:', String(error?.message ?? error))
    retryAt = now() + RETRY
  }
  await api.storage.set(key, JSON.stringify({ retryAt, themes }))
  return { cards: themes ? cardsFor(themes, episode) : null, retryAt }
}

/** Watches what plays. Each step asks for the status. The cards of a video are looked up when it
 *  starts (again later when a lookup failed), sent once as soon as izumi knows its openings and
 *  endings, and cleared when the video changes or closes. Returns a function that stops it. */
export function watch(api, { now = Date.now } = {}) {
  const state = { video: undefined, cards: null, retryAt: 0, sent: undefined }
  const clear = async () => { if (state.sent !== undefined) await api.ui.setCard(null); state.sent = undefined }
  return async function tick() {
    const status = await api.player.status()
    if (!status?.open) {
      await clear()
      state.video = undefined
      state.cards = null
      return
    }
    const id = Number(status.anilistId) || 0
    const video = `${id}|${status.episode ?? ''}`
    if (video !== state.video || (!state.cards && now() >= state.retryAt)) {
      if (video !== state.video) await clear()
      state.video = video
      state.cards = null
      // Never for a video without an AniList ID.
      state.retryAt = id ? now() + RETRY : Infinity
      if (id) {
        const found = await songs(api, id, Number(status.episode) || 0, now)
        state.cards = found.cards
        state.retryAt = found.retryAt
      }
    }
    const windows = list(status.segments)
    if (state.cards?.length && windows.some((window) => window?.kind === 'op' || window?.kind === 'ed') && state.sent !== video) {
      await api.ui.setCard(state.cards)
      state.sent = video
    }
  }
}

export default {
  // izumi reports a plugin ready once activate returns, so the watching runs on its own. Returns a
  // function that stops it.
  activate(api, { pollMs = POLL_MS } = {}) {
    const tick = watch(api)
    let timer = 0
    let stopped = false
    const loop = async () => {
      try { await tick() } catch (error) { api.log('error', String(error?.message ?? error)) }
      if (!stopped) timer = setTimeout(loop, pollMs)
    }
    void loop()
    return () => { stopped = true; clearTimeout(timer) }
  },
}

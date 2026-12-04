import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { checkPluginManifest, sha256 } from '../../scripts/lib.mjs'
import plugin, { cardsFor, covers, pickTheme, themesOf, lookupRequest, watch } from './main.js'

const read = (name) => readFileSync(new URL(name, import.meta.url))
const manifest = JSON.parse(read('plugin.json').toString('utf8'))

test('plugin.json is one izumi runs, and pins main.js', () => {
  const checked = checkPluginManifest(manifest)
  assert.equal(checked.id, 'watch.izumi.song-card')
  assert.equal(checked.pluginApi, 3)
  assert.equal(sha256(read(manifest.main.path)), manifest.main.sha256, 'run node scripts/pin-main.mjs official/song-card')
})

test('a click searches on the service picked in the settings: one approved page per choice, in order', () => {
  const setting = manifest.settings.find((s) => s.id === manifest.card.setting)
  assert.equal(setting.type, 'select')
  assert.deepEqual(setting.options.map((option) => option.value), Object.keys(manifest.card.search))
  assert.ok(setting.options.some((option) => option.value === setting.default), 'the default is one of the choices')
  for (const page of Object.values(manifest.card.search)) {
    assert.ok(page.startsWith('https://'), page)
    assert.equal(page.split('{q}').length, 2, page)
    assert.ok(manifest.permissions.network.domains.includes(new URL(page).hostname), page)
  }
  // It asks for the card, for what plays, and for the one lookup it makes.
  assert.deepEqual(manifest.permissions.scopes, ['network', 'player.events', 'player.card'])
  assert.deepEqual(manifest.permissions.network.domains.filter((domain) => domain.endsWith('animethemes.moe')), [new URL(lookupRequest(1).url).hostname])
})

test('asks the database one question, posted as JSON to its GraphQL endpoint', () => {
  const { url, init } = lookupRequest(700001)
  assert.equal(url, 'https://rs.animethemes.moe/graphql')
  assert.equal(init.method, 'POST')
  assert.equal(init.headers['Content-Type'], 'application/json')
  const { query, variables } = JSON.parse(init.body)
  assert.deepEqual(variables, { id: 700001 })
  assert.match(query, /filterAnimeByExternalSite\(site: ANILIST, id: \$id\)/)
  // Everything the reading below looks for is asked for.
  for (const field of ['type', 'sequence', 'romaji', 'native', 'role', 'as', 'main', 'episodes']) assert.ok(query.includes(field), field)
})

// An answer as the database gives it: the shows that carry the ID, each with its themes, their
// entries, and the song's staff.
const answer = {
  data: { filterAnimeByExternalSite: [{
    id: 8800, slug: 'blue_lantern_report',
    themes: [
      {
        id: 501, type: 'OP', sequence: 1,
        song: {
          id: 601, title: { romaji: 'Paper Kite Parade', native: '紙凧のパレード' },
          staff: [
            { role: 'Arrangement', as: null, artist: { id: 1, name: { main: 'Moss and Marble', native: null } } },
            { role: 'Performance', as: null, artist: { id: 2, name: { main: 'The Tin Sparrows', native: null } } },
          ],
        },
        entries: [
          { id: 1, version: 1, episodes: '1-12', nsfw: false, spoiler: false },
          { id: 2, version: 2, episodes: '1-12', nsfw: false, spoiler: true },
        ],
      },
      {
        id: 502, type: 'ED', sequence: 1,
        song: { id: 602, title: { romaji: 'Night Bus Home', native: null }, staff: [{ role: 'Performance', as: 'Bus Children', artist: { id: 3, name: { main: 'Choir Nine', native: null } } }] },
        entries: [{ id: 3, version: 1, episodes: null, nsfw: false, spoiler: false }],
      },
      { id: 503, type: 'IN', sequence: 1, song: { title: { romaji: 'Song Between Scenes' } }, entries: [] },
      { id: 504, type: 'OP', sequence: 2, entries: [{ id: 4, version: 1, episodes: '16-' }] },
      { id: 505, type: 'OP', sequence: 3, song: { title: { romaji: '   ', native: '  ' }, staff: [] }, entries: [] },
    ],
  }] },
}

test('reads out of an answer what the cards need: the song, who performs it, and the episodes each theme plays over', () => {
  assert.deepEqual(themesOf(answer), [
    { type: 'OP', sequence: 1, title: 'Paper Kite Parade', artists: ['The Tin Sparrows'], entries: ['1-12', '1-12'] },
    { type: 'ED', sequence: 1, title: 'Night Bus Home', artists: ['Bus Children'], entries: [''] },
  ])
  assert.deepEqual(themesOf({ data: { filterAnimeByExternalSite: [] } }), [], 'a show the database does not know')
  assert.deepEqual(themesOf({ data: { filterAnimeByExternalSite: null } }), [])
  assert.deepEqual(themesOf({}), [])
  assert.deepEqual(themesOf(null), [])
  // A theme with several performers keeps their names in order, without repeats, and long ones are
  // cut to what a card can show. A title only in Japanese is used as it is.
  const many = {
    data: { filterAnimeByExternalSite: [{ themes: [
      { type: 'ED', sequence: null, song: { title: { romaji: 'A'.repeat(200) }, staff: [
        { role: 'Performance', artist: { name: { main: ' One ' } } },
        { role: 'Performance', as: '  ', artist: { name: { main: 'Two' } } },
        null,
        { role: 'Composition', artist: { name: { main: 'Not Heard' } } },
        { role: 'Performance', artist: { name: { main: 'One' } } },
        { role: 'Performance', artist: { name: { main: '   ' } } },
        { role: 'Performance', artist: null },
      ] }, entries: [{ episodes: 3 }] },
      { type: 'OP', song: { title: { romaji: null, native: '夜のうた' }, staff: [{ role: 'Lyrics', artist: { name: { main: 'Only Words' } } }] }, entries: [{}, null] },
    ] }] },
  }
  assert.deepEqual(themesOf(many), [
    { type: 'ED', sequence: 1, title: 'A'.repeat(120), artists: ['One', 'Two'], entries: [''] },
    { type: 'OP', sequence: 1, title: '夜のうた', artists: [], entries: ['', ''] },
  ])
})

test('an entry plays over the episodes its text says, and with no text over the whole series', () => {
  assert.equal(covers('', 3), true)
  assert.equal(covers(undefined, 3), true)
  assert.equal(covers('1-12', 1), true)
  assert.equal(covers('1-12', 12), true)
  assert.equal(covers('1-12', 13), false)
  assert.equal(covers('13-', 13), true)
  assert.equal(covers('13-', 200), true)
  assert.equal(covers('13-', 12), false)
  assert.equal(covers('-4', 4), true)
  assert.equal(covers('-4', 5), false)
  assert.equal(covers('7', 7), true)
  assert.equal(covers('7', 8), false)
  assert.equal(covers('1-2, 5-6', 5), true)
  assert.equal(covers('1-2, 5-6', 3), false)
  assert.equal(covers('1-12 (BD)', 9), true)
  assert.equal(covers('1-12 (BD)', 14), false)
  assert.equal(covers('5.5', 5.5), true)
  assert.equal(covers('OVA', 1), false)
  assert.equal(covers('OVA - special', 1), false, 'a dash on its own covers nothing')
})

const theme = (type, sequence, title, entries) => ({ type, sequence, title, artists: ['Someone'], entries })

test('the song of an episode is the latest theme whose range covers it, as a later opening takes over from an earlier one', () => {
  const first = theme('OP', 1, 'First', ['1-']), second = theme('OP', 2, 'Second', ['13-24']), third = theme('OP', 3, 'Third', ['25-48'])
  assert.equal(pickTheme([first, second, third], 5), first)
  assert.equal(pickTheme([first, second, third], 13), second)
  assert.equal(pickTheme([first, second, third], 30), third)
  assert.equal(pickTheme([first, second, third], 60), first, 'the first opening was never closed, so it is what plays after the third')
  assert.equal(pickTheme([second, third], 5), null, 'nothing covers the episode')
  // A theme for the whole series gives way to one that names the episode, as a later version does.
  const whole = theme('OP', 1, 'Whole', ['', '']), named = theme('OP', 2, 'Named', ['3-'])
  assert.equal(pickTheme([whole, named], 4), named)
  assert.equal(pickTheme([whole, named], 1), whole)
  assert.equal(pickTheme([whole], 999), whole)
})

test('with no episode number, a theme for the whole series comes first, and failing that the first theme', () => {
  const film = theme('OP', 1, 'Film', ['1']), whole = theme('OP', 2, 'Whole', ['']), later = theme('OP', 3, 'Later', ['2'])
  assert.equal(pickTheme([film, whole], 0), whole)
  assert.equal(pickTheme([film, later], 0), film)
  assert.equal(pickTheme([theme('OP', 1, 'Nothing', [])], 0), null)
  assert.equal(pickTheme([], 0), null)
})

test('builds a card for the opening and one for the ending, each with the song and who performs it', () => {
  const first = theme('OP', 1, 'First', ['1-']), later = theme('OP', 2, 'Second', ['13-']), last = theme('ED', 1, 'Last', ['1-'])
  first.artists = ['A', 'B']
  later.artists = []
  assert.deepEqual(cardsFor([first, later, last], 2), [{ segment: 'op', title: 'First', subtitle: 'A, B' }, { segment: 'ed', title: 'Last', subtitle: 'Someone' }])
  assert.deepEqual(cardsFor([first, later, last], 20), [{ segment: 'op', title: 'Second' }, { segment: 'ed', title: 'Last', subtitle: 'Someone' }])
  assert.deepEqual(cardsFor([last], 2), [{ segment: 'ed', title: 'Last', subtitle: 'Someone' }])
  assert.deepEqual(cardsFor([theme('OP', 1, 'Unplayed', ['9-'])], 2), [])
})

const closed = { open: false }
const opening = [{ kind: 'recap', start: 0, end: 20 }, { kind: 'op', start: 90, end: 180 }]
const playing = (episode, segments = opening, anilistId = 700001) => ({ open: true, title: 'Blue Lantern Report', episode, anilistId, position: 120, duration: 1440, paused: false, segments })
const DAY = 24 * 60 * 60 * 1000
const WEEK = 7 * DAY

/** A plugin host answering from a script: one status per step (the last one repeats), one answer to
 *  every lookup, and what the plugin sent, each request with its address and options. `clock.t` is
 *  what the plugin thinks the time is. */
function host({ statuses, lookup = answer, ok = true, status = 200, throws = false } = {}) {
  const calls = { fetch: 0, requests: [], cards: [], log: [], storage: new Map() }
  const clock = { t: 1_000_000_000 }
  let step = 0
  const api = {
    player: { status: async () => statuses[Math.min(step++, statuses.length - 1)] },
    ui: { setCard: async (state) => { calls.cards.push(structuredClone(state)) } },
    storage: { get: async (key) => calls.storage.get(key) ?? null, set: async (key, value) => { calls.storage.set(key, value) } },
    fetch: async (url, init) => {
      calls.fetch++
      calls.requests.push([url, init])
      if (throws) throw new Error('refused')
      return { ok, status, json: async () => lookup }
    },
    log: (...parts) => calls.log.push(parts.join(' ')),
  }
  return { api, calls, clock, tick: watch(api, { now: () => clock.t }) }
}

const both = [{ segment: 'op', title: 'Paper Kite Parade', subtitle: 'The Tin Sparrows' }, { segment: 'ed', title: 'Night Bus Home', subtitle: 'Bus Children' }]

test('while an opening plays, it looks the songs up once per show and episode and sends both cards', async () => {
  const { tick, calls } = host({ statuses: [playing(5), playing(5), playing(5)] })
  await tick()
  assert.equal(calls.fetch, 1)
  // The lookup is the question posted to the endpoint, as the plugin writes it.
  const { url, init } = lookupRequest(700001)
  assert.deepEqual(calls.requests, [[url, init]])
  assert.deepEqual(calls.cards, [both])
  await tick()
  await tick()
  assert.equal(calls.cards.length, 1, 'sent once per video')
  assert.deepEqual(calls.log, [])
})

test('waits for the openings and endings, which can arrive after the video starts', async () => {
  const { tick, calls } = host({ statuses: [playing(5, []), playing(5), playing(5, [{ kind: 'recap', start: 0, end: 20 }])] })
  await tick()
  assert.equal(calls.fetch, 1, 'looked up as soon as the video is known')
  assert.deepEqual(calls.cards, [], 'and nothing is sent before there is a window to show it in')
  await tick()
  assert.deepEqual(calls.cards, [both])
})

test('clears the cards when the video closes or changes, and looks up a show only once', async () => {
  const { tick, calls } = host({ statuses: [playing(5), playing(6), closed, playing(7, []), playing(7)] })
  await tick()
  await tick()
  await tick()
  assert.deepEqual(calls.cards, [both, null, both, null])
  assert.equal(calls.fetch, 1, 'another episode of the same show uses what was looked up')
  await tick()
  assert.deepEqual(calls.cards.at(-1), null, 'nothing is sent before the new video\'s windows are known')
  await tick()
  assert.deepEqual(calls.cards.at(-1), both)
  assert.equal(calls.fetch, 1)
})

test('a video with no AniList ID gets no lookup and no card', async () => {
  const { tick, calls } = host({ statuses: [playing(5, opening, null), playing(5, opening, 'not a number')] })
  await tick()
  await tick()
  assert.equal(calls.fetch, 0)
  assert.deepEqual(calls.cards, [])
})

const MINUTE = 60 * 1000

test('a failed lookup leaves no card, says why in the log, and is tried again five minutes later', async () => {
  const down = host({ statuses: [playing(5), playing(5), playing(5)], ok: false, status: 503 })
  await down.tick()
  await down.tick()
  assert.deepEqual(down.calls.cards, [])
  assert.equal(down.calls.fetch, 1, 'not asked again at once')
  assert.match(down.calls.log[0], /AnimeThemes answered 503/)
  down.clock.t += 5 * MINUTE
  await down.tick()
  assert.equal(down.calls.fetch, 2)

  const refused = host({ statuses: [playing(5), playing(5)], throws: true })
  await refused.tick()
  await refused.tick()
  assert.deepEqual(refused.calls.cards, [])
  assert.equal(refused.calls.fetch, 1)
  assert.match(refused.calls.log[0], /could not look the songs up: refused/)
})

test('an answer the endpoint could not give comes back as a success with an errors block: that is a failed lookup', async () => {
  const errors = host({ statuses: [playing(5), playing(5), playing(5)], lookup: { errors: [{ message: 'Unknown field "romaji" on type "ArtistName".' }] } })
  await errors.tick()
  await errors.tick()
  assert.deepEqual(errors.calls.cards, [])
  assert.equal(errors.calls.fetch, 1)
  assert.match(errors.calls.log[0], /could not look the songs up: AnimeThemes could not answer: Unknown field "romaji"/)
  errors.clock.t += 5 * MINUTE
  await errors.tick()
  assert.equal(errors.calls.fetch, 2)

  const empty = host({ statuses: [playing(5), playing(5)], lookup: { data: null } })
  await empty.tick()
  assert.deepEqual(empty.calls.cards, [])
  assert.match(empty.calls.log[0], /could not answer: nothing came back/)
})

test('when the database comes back during an episode, the card follows at the next try', async () => {
  const { api, tick, calls, clock } = host({ statuses: [playing(5), playing(5), playing(5)] })
  let up = false
  api.fetch = async () => {
    calls.fetch++
    return up ? { ok: true, status: 200, json: async () => answer } : { ok: false, status: 503, json: async () => ({}) }
  }
  await tick()
  assert.deepEqual(calls.cards, [])
  up = true
  await tick()
  assert.deepEqual(calls.cards, [], 'and not before the five minutes are up')
  clock.t += 5 * MINUTE
  await tick()
  assert.deepEqual(calls.cards, [both])
})

test('a show the database has nothing for is asked again after a day, and one it knows is kept for a week', async () => {
  const absent = host({ statuses: [playing(5), playing(5), playing(5)], lookup: { data: { filterAnimeByExternalSite: [] } } })
  await absent.tick()
  absent.clock.t += DAY - 1000
  await absent.tick()
  assert.equal(absent.calls.fetch, 1)
  absent.clock.t += 1000
  await absent.tick()
  assert.equal(absent.calls.fetch, 2)

  const known = host({ statuses: [playing(5), playing(6), playing(7)] })
  await known.tick()
  known.clock.t += WEEK - 1000
  await known.tick()
  assert.equal(known.calls.fetch, 1, 'another episode inside the week uses what was looked up')
  known.clock.t += 1000
  await known.tick()
  assert.equal(known.calls.fetch, 2, 'and one after it looks the show up again')
})

test('a step that fails is logged, and the next step runs', async () => {
  const { api, calls } = host({ statuses: [playing(5), playing(5)] })
  const status = api.player.status
  let down = true
  api.player.status = async () => { if (down) { down = false; throw new Error('the player is gone') } return status() }
  const stop = plugin.activate(api, { pollMs: 5 })
  await new Promise((resolve) => setTimeout(resolve, 60))
  stop()
  assert.deepEqual(calls.log, ['error the player is gone'])
  assert.deepEqual(calls.cards, [both])
})

test('activate returns at once (izumi reports a plugin ready only once it does), and its watching can be stopped', async () => {
  let asked = 0
  const api = {
    player: { status: async () => { asked++; return closed } },
    ui: { setCard: async () => {} },
    storage: { get: async () => null, set: async () => {} },
    fetch: async () => { throw new Error('nothing to look up') },
    log: () => {},
  }
  const stop = plugin.activate(api)
  assert.equal(asked, 1, 'the first step starts before activate returns')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(asked, 1, 'and the next one waits for its two seconds')
  stop()
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { checkPluginManifest, sha256 } from '../../scripts/lib.mjs'
import plugin, { cardsFor, covers, pickTheme, themesOf, lookupUrl, watch } from './main.js'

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
  assert.equal(manifest.permissions.network.domains[0], 'api.animethemes.moe')
})

test('asks the database by the AniList ID, with each theme\'s song, artists and episodes', () => {
  assert.equal(lookupUrl(154587), 'https://api.animethemes.moe/anime/?fields[anime]=id&filter[has]=resources&filter[external_id]=154587&filter[site]=AniList'
    + '&include=animethemes.animethemeentries,animethemes.song.artists')
})

// An answer as the database gives it: every attribute on the object, each relation under its own name.
const answer = {
  anime: [{
    id: 3100, name: 'Sousou no Frieren', slug: 'sousou_no_frieren', season: 'Fall', year: 2023, created_at: '2018-01-01T00:00:00Z',
    animethemes: [
      {
        id: 9001, type: 'OP', sequence: 1, slug: 'OP1-1', created_at: '2023-10-01T00:00:00Z',
        song: { id: 6501, title: 'Yuuzurenai', created_at: '2023-10-01T00:00:00Z', artists: [{ id: 401, name: 'YOASOBI', slug: 'yoasobi', created_at: '2023-10-01T00:00:00Z' }] },
        animethemeentries: [
          { id: 1, version: 1, episodes: '1-12', nsfw: false, spoiler: false, notes: null, created_at: '2023-10-01T00:00:00Z' },
          { id: 2, version: 2, episodes: '1-12', nsfw: false, spoiler: false, notes: 'BD', created_at: '2024-03-01T00:00:00Z' },
        ],
      },
      {
        id: 9002, type: 'ED', sequence: 1, slug: 'ED1', created_at: '2023-10-01T00:00:00Z',
        song: { id: 6502, title: 'Anytime Anywhere', artists: [{ id: 402, name: 'Mili', slug: 'mili' }] },
        animethemeentries: [{ id: 3, version: 1, episodes: null, nsfw: false, spoiler: false, notes: null }],
      },
      { id: 9003, type: 'OP', sequence: 2, slug: 'OP1-2', animethemeentries: [{ id: 4, version: 1, episodes: '16-' }] },
      { id: 9004, type: 'OP', sequence: 3, slug: 'OP2', song: { id: 6503, title: '   ', artists: [] } },
    ],
  }],
}

test('reads out of an answer what the cards need: the song, its artists, and the episodes each theme plays over', () => {
  assert.deepEqual(themesOf(answer), [
    { type: 'OP', sequence: 1, title: 'Yuuzurenai', artists: ['YOASOBI'], entries: ['1-12', '1-12'] },
    { type: 'ED', sequence: 1, title: 'Anytime Anywhere', artists: ['Mili'], entries: [''] },
  ])
  assert.deepEqual(themesOf({ anime: [] }), [])
  assert.deepEqual(themesOf({}), [])
  assert.deepEqual(themesOf(null), [])
  // A theme with several artists keeps their names in order, and long ones are cut to what a card can show.
  const many = { anime: [{ animethemes: [{ type: 'ED', song: { title: 'A'.repeat(200), artists: [{ name: ' One ' }, { name: 'Two' }, null, { name: '  ' }] }, animethemeentries: [] }] }] }
  assert.deepEqual(themesOf(many), [{ type: 'ED', sequence: 1, title: 'A'.repeat(120), artists: ['One', 'Two'], entries: [] }])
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

test('builds a card for the opening and one for the ending, each with the song and its artists', () => {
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
const playing = (episode, segments = opening, anilistId = 154587) => ({ open: true, title: 'Sousou no Frieren', episode, anilistId, position: 120, duration: 1440, paused: false, segments })
const DAY = 24 * 60 * 60 * 1000
const WEEK = 7 * DAY

/** A plugin host answering from a script: one status per step (the last one repeats), one answer to
 *  every lookup, and what the plugin sent. `clock.t` is what the plugin thinks the time is. */
function host({ statuses, lookup = answer, ok = true, status = 200, throws = false } = {}) {
  const calls = { fetch: 0, cards: [], log: [], storage: new Map() }
  const clock = { t: 1_000_000_000 }
  let step = 0
  const api = {
    player: { status: async () => statuses[Math.min(step++, statuses.length - 1)] },
    ui: { setCard: async (state) => { calls.cards.push(structuredClone(state)) } },
    storage: { get: async (key) => calls.storage.get(key) ?? null, set: async (key, value) => { calls.storage.set(key, value) } },
    fetch: async () => {
      calls.fetch++
      if (throws) throw new Error('refused')
      return { ok, status, json: async () => lookup }
    },
    log: (...parts) => calls.log.push(parts.join(' ')),
  }
  return { api, calls, clock, tick: watch(api, { now: () => clock.t }) }
}

const both = [{ segment: 'op', title: 'Yuuzurenai', subtitle: 'YOASOBI' }, { segment: 'ed', title: 'Anytime Anywhere', subtitle: 'Mili' }]

test('while an opening plays, it looks the songs up once per show and episode and sends both cards', async () => {
  const { tick, calls } = host({ statuses: [playing(5), playing(5), playing(5)] })
  await tick()
  assert.equal(calls.fetch, 1)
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
  const absent = host({ statuses: [playing(5), playing(5), playing(5)], lookup: { anime: [] } })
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

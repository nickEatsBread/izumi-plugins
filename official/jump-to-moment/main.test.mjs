import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { checkPluginManifest, sha256 } from '../../scripts/lib.mjs'
import plugin, { INSTRUCTIONS, parseMatches, pickLines } from './main.js'

const read = (name) => readFileSync(new URL(name, import.meta.url))
const WHERE = 'Settings → Playback → AI model'

test('plugin.json is one izumi runs, and pins main.js', () => {
  const manifest = checkPluginManifest(JSON.parse(read('plugin.json').toString('utf8')))
  assert.equal(manifest.id, 'watch.izumi.jump-to-moment')
  assert.equal(sha256(read(manifest.main.path)), manifest.main.sha256, 'run node scripts/pin-main.mjs official/jump-to-moment')
})

test('it asks only the model set up in izumi: no network, no sign-in, one setting', () => {
  const manifest = JSON.parse(read('plugin.json').toString('utf8'))
  assert.deepEqual([...manifest.permissions.scopes].sort(), ['ai', 'player.control', 'player.events', 'player.panel', 'player.subtitles'])
  assert.equal(manifest.permissions.network, undefined)
  assert.deepEqual(manifest.settings.map((setting) => setting.id), ['watchedOnly'])
})

const cues = Array.from({ length: 60 }, (_, i) => ({ start: i * 10, end: i * 10 + 5, text: i === 30 ? 'This soup tastes incredible!' : `line ${i}` }))

test('sends the windows around keyword hits, or everything when nothing matches', () => {
  assert.deepEqual(pickLines(cues, 'where he tastes the soup'), Array.from({ length: 11 }, (_, i) => 25 + i))
  assert.equal(pickLines(cues, 'the quiet bit').length, 60)
})

test('reads line numbers out of a reply and drops anything else', () => {
  assert.deepEqual(parseMatches('```json\n{"matches":[{"line":31,"reason":"he tastes it"},{"line":"x"}]}\n```'), [{ line: 31, reason: 'he tastes it' }])
  assert.deepEqual(parseMatches('no idea'), [])
  assert.deepEqual(parseMatches('{"matches": []}'), [])
})

/** The izumi a plugin sees, with only what this one is allowed: any other call throws. */
function standIn({ settings = {}, secrets = new Map(), storage = new Map(), model, ask, position = 0 } = {}) {
  const handlers = {}, calls = []
  let panel, account, seekTo
  const api = {
    settings: { get: async () => settings },
    storage: {
      get: async (k) => storage.get(k) ?? null,
      set: async (k, v) => { storage.set(k, v) },
      delete: async (k) => { storage.delete(k) },
    },
    secrets: {
      get: async (k) => secrets.get(k) ?? null,
      set: async (k, v) => { secrets.set(k, v) },
      delete: async (k) => { secrets.delete(k) },
    },
    ai: {
      model: async () => { calls.push('model'); return model },
      ask: async (question) => { calls.push(question); return ask(question) },
    },
    player: {
      status: async () => ({ open: true, title: 'Show', episode: 3, anilistId: 1, position }),
      subtitles: async () => ({ available: true, track: { id: 2, lang: 'en' }, cues }),
      seek: async (s) => { seekTo = s },
    },
    ui: { setPanel: async (state) => { panel = state }, setAccount: async (state) => { account = state }, notice: async () => {} },
    log: () => {},
    on: (name, handler) => { handlers[name] = handler },
  }
  return { api, handlers, calls, secrets, storage, panel: () => panel, account: () => account, seekTo: () => seekTo }
}

const MODEL = { provider: 'Example Models', model: 'example-large' }

test('a question goes to the AI model set up in izumi, and nowhere else', async () => {
  const izumi = standIn({ model: MODEL, ask: async () => '{"matches":[{"line":31,"reason":"soup"}]}' })
  await plugin.activate(izumi.api)
  assert.equal(izumi.account().text, `Asks Example Models (example-large), the AI model set up in izumi (${WHERE}).`)
  assert.equal(izumi.account().buttons, undefined, 'nothing to do in this block: the key is izumi\'s')

  await izumi.handlers.prompt({ text: 'the soup' })
  assert.equal(izumi.calls.filter((call) => typeof call === 'object').length, 1, 'asked once')
  const question = izumi.calls.find((call) => typeof call === 'object')
  assert.equal(question.system, INSTRUCTIONS)
  assert.equal(question.maxTokens, undefined, 'a few lines of JSON need no cap of their own')
  assert.match(question.prompt, /^Series: Show, episode 3\.\nMoment: "the soup"\n\nLines:\n26\|4:10 line 25/)
  // The player seeks to line 31, a little before it.
  assert.equal(izumi.seekTo(), 300 - 2)
  const steps = izumi.panel().turns.at(-1).steps
  assert.match(steps.at(-1).label, /Asking Example Models$/)
  assert.deepEqual(steps.at(-1).cards, [{ id: '31', title: 'At 5:00', quote: 'This soup tastes incredible!' }])

  // A match card seeks to its line, and the answer is kept: the model is not asked again.
  await izumi.handlers.select({ id: '31' })
  assert.equal(izumi.seekTo(), 300 - 2)
  await izumi.handlers.prompt({ text: 'the soup' })
  assert.equal(izumi.calls.filter((call) => typeof call === 'object').length, 1)
})

test('a model left to its server is asked all the same, and named by its provider', async () => {
  const izumi = standIn({ model: { provider: 'Local server', model: '' }, ask: async () => '{"matches":[]}' })
  await plugin.activate(izumi.api)
  assert.equal(izumi.account().text, `Asks Local server, the AI model set up in izumi (${WHERE}).`)
  await izumi.handlers.prompt({ text: 'the quiet bit' })
  assert.equal(izumi.panel().turns.at(-1).steps.at(-1).label, 'Could not match the scene · Asking Local server')
  assert.match(izumi.panel().turns.at(-1).text, /^No match in this episode's dialogue\./)
})

test('with only what was watched on, nothing ahead is sent', async () => {
  const izumi = standIn({ settings: { watchedOnly: true }, model: MODEL, position: 305, ask: async () => '{"matches":[]}' })
  await plugin.activate(izumi.api)
  await izumi.handlers.prompt({ text: 'the soup' })
  const prompt = izumi.calls.find((call) => typeof call === 'object').prompt
  assert.match(prompt, /\|4:10 line 25/)
  assert.doesNotMatch(prompt, /line 3[1-9]|line 4/, 'lines after where the viewer is')
})

test('no model set up in izumi: nothing is asked, and where to set one up is said', async () => {
  const izumi = standIn({ model: null, ask: async () => { throw new Error('nothing to ask') } })
  await plugin.activate(izumi.api)
  assert.equal(izumi.account().text, `No AI model is set up in izumi. Set one up under ${WHERE}, then ask again.`)
  await izumi.handlers.prompt({ text: 'the soup' })
  assert.equal(izumi.calls.includes('model'), true)
  assert.equal(izumi.calls.some((call) => typeof call === 'object'), false, 'nothing was asked')
  const turn = izumi.panel().turns.at(-1)
  assert.equal(turn.text, `No AI model is set up in izumi. Set one up under ${WHERE}, then ask again.`)
  assert.deepEqual(turn.steps.map((step) => step.state), ['completed'])
})

test("a failure of izumi's model is said with its name, and with where to change what can be changed", async () => {
  let failure
  const izumi = standIn({ model: MODEL, ask: async () => { throw failure } })
  await plugin.activate(izumi.api)
  const said = async (message) => { failure = new Error(message); await izumi.handlers.prompt({ text: `the soup ${message.length}` }); return izumi.panel().turns.at(-1).text }
  assert.equal(await said('auth: the AI service did not accept the key'), `Example Models did not accept the key. Check the key under ${WHERE}.`)
  assert.equal(await said('endpoint: no AI service answers at the address set up, or it does not know the model'), `No AI service answers at the address set up, or it does not know the model. Check the address and the model under ${WHERE}.`)
  assert.equal(await said('network: the AI service could not be reached'), 'Example Models could not be reached.')
  assert.equal(await said("quota: the AI account's quota is used up"), "The AI account's quota is used up.")
  assert.equal(await said('rate: the AI service asked to slow down; ask again in 5 seconds'), 'Example Models asked to slow down; ask again in 5 seconds.')
  // The other reason izumi gives for slowing down is this plugin's own allowance of questions a minute.
  assert.equal(await said('rate: the AI service asked to slow down, or this plugin has used up its questions for this minute'), 'Example Models asked to slow down, or this plugin has used up its questions for this minute. Try again in a moment.')
  assert.equal(await said('network: the AI service took too long to answer'), 'Example Models took too long to answer.')
  assert.equal(await said('response: the AI service sent something izumi could not read'), 'Example Models sent something izumi could not read.')
  // The model was unset while the plugin was open.
  izumi.api.ai.model = async () => null
  assert.equal(await said('unset: no AI model is set up; the viewer adds one under Settings, in Playback'), `No AI model is set up in izumi. Set one up under ${WHERE}, then ask again.`)
})

test('the block above the settings follows a change of model', async () => {
  let model = MODEL
  const izumi = standIn({ ask: async () => '{"matches":[]}' })
  izumi.api.ai.model = async () => model
  await plugin.activate(izumi.api)
  model = { provider: 'Other Models', model: 'other-small' }
  await izumi.handlers.prompt({ text: 'the quiet bit' })
  assert.match(izumi.account().text, /^Asks Other Models \(other-small\)/)
})

test('a sign-in or key kept by an earlier version is removed, and the viewer is told once', async () => {
  const secrets = new Map([['account', JSON.stringify({ provider: 'chatgpt', refreshToken: 'rt-1' })], ['apiKey', 'sk-own']])
  const izumi = standIn({ secrets, model: MODEL, ask: async () => '{"matches":[]}' })
  await plugin.activate(izumi.api)
  assert.equal(secrets.size, 0)
  assert.equal(izumi.account().text, `An earlier version was signed in to ChatGPT here. This version asks only the AI model set up in izumi, and the sign-in is forgotten here. It can be removed in that account's settings. Asks Example Models (example-large), the AI model set up in izumi (${WHERE}).`)
  // Asked once: the next time the plugin starts, with nothing left of the sign-in, there is no note.
  // A fresh copy of the module, as a start is: the one imported here keeps what it has said.
  const fresh = (await import(`./main.js?start=${Date.now()}`)).default
  const again = standIn({ secrets, model: MODEL })
  await fresh.activate(again.api)
  assert.equal(again.account().text, `Asks Example Models (example-large), the AI model set up in izumi (${WHERE}).`)
})

test('stop marks the running step, and a late answer changes nothing', async () => {
  let answer
  const izumi = standIn({ model: MODEL, ask: () => new Promise((done) => { answer = done }) })
  await plugin.activate(izumi.api)
  const asking = izumi.handlers.prompt({ text: 'the soup' })
  void asking
  while (!answer) await new Promise((done) => setTimeout(done, 5))
  await izumi.handlers.stop()
  assert.equal(izumi.panel().turns.at(-1).steps.at(-1).label, 'Stopped before this step completed')
  answer('{"matches":[{"line":31}]}')
  await new Promise((done) => setTimeout(done, 30))
  assert.equal(izumi.seekTo(), undefined, 'a stopped search does not seek')
  assert.equal(izumi.storage.size, 0, 'nor keep an answer')
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { strToU8, zipSync } from 'fflate'
import { BASE_URL, STORE_URL, THEME_CATALOG_URL, buildStore, canonical, checkListing, clamscan, pinUrl, sha256, updatePins } from './lib.mjs'

const COMMIT = 'a'.repeat(40)
const RAW = 'https://raw.githubusercontent.com/someone/example-source/main/izumi/'
const PINNED = `https://raw.githubusercontent.com/someone/example-source/${COMMIT}/izumi/`
const RELEASE = `https://github.com/someone/example-source/releases/download/${COMMIT.slice(0, 7)}/`
const keyA = generateKeyPairSync('ed25519')
const keyB = generateKeyPairSync('ed25519')
const fingerprint = (key) => createHash('sha256').update(Buffer.from(key.publicKey.export({ format: 'jwk' }).x, 'base64url')).digest('hex')

function makePackage({ key = keyA, platform = 'linux-x86_64', signed = true, extra } = {}) {
  const entry = platform.startsWith('windows-') ? 'service.exe' : 'service'
  const files = {
    'manifest.json': strToU8(JSON.stringify({
      formatVersion: 1, runtimeAbi: 1, id: 'example.source', name: 'Example', version: '1.0.0', entry,
      execution: { backend: 'izumi-service', status: 'compatible' }, sources: [{ id: 'example.source', name: 'Example' }],
    })),
    'compatibility.json': strToU8(JSON.stringify({ runtime: 'izumi-local-service-v1', platform })),
    [entry]: strToU8('not really a binary'),
  }
  const integrity = { algorithm: 'SHA-256', files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, sha256(bytes)])) }
  files['integrity.json'] = strToU8(JSON.stringify(integrity))
  files['signature.json'] = strToU8(JSON.stringify(signed
    ? {
        algorithm: 'Ed25519', signed: true, publicKey: key.publicKey.export({ type: 'spki', format: 'pem' }),
        signature: sign(null, Buffer.from(canonical(integrity)), key.privateKey).toString('base64'),
      }
    : { algorithm: 'none', signed: false }))
  if (extra) files[extra] = strToU8('#!/bin/sh')
  return Buffer.from(zipSync(files))
}

const file = (url, bytes) => ({ url, sha256: sha256(bytes), bytes: bytes.length })

function ioFor(urls, extra = {}) {
  const kept = []
  const bytes = async (url) => {
    if (!urls.has(url)) throw new Error(`HTTP 404 for ${url}`)
    return urls.get(url)
  }
  return { io: { bytes, json: async (url) => JSON.parse((await bytes(url)).toString('utf8')), keep: (name) => kept.push(name), ...extra }, kept }
}

/** An author repository at a commit: a store with a service and a theme, and a pack using both.
 *  Fixtures for two commits can share one `urls` map. */
function fixture({ commit = COMMIT, linux = {}, windows = {}, urls = new Map() } = {}) {
  const PINNED = `https://raw.githubusercontent.com/someone/example-source/${commit}/izumi/`
  const RELEASE = `https://github.com/someone/example-source/releases/download/${commit.slice(0, 7)}/`
  const linuxPackage = makePackage(linux)
  const windowsPackage = makePackage({ platform: 'windows-x86_64', ...windows })
  const theme = Buffer.from(JSON.stringify({ app: 'izumi', kind: 'theme-package', schemaVersion: 1, id: 'example.look', version: '1.0.0', themeApi: 7 }))
  const video = Buffer.from('a short video')
  const store = {
    app: 'izumi', kind: 'store', schemaVersion: 1, id: 'example', name: 'Example',
    entries: [
      {
        kind: 'source', sourceType: 'package', backend: 'izumi-service', id: 'example.source', name: 'Example', version: '1.0.0',
        description: 'An example source.', icon: 'icon.svg', languages: ['en'], content: ['anime'],
        builds: { 'linux-x86_64': file(`${RELEASE}linux.izumi-ext`, linuxPackage), 'windows-x86_64': file(`${RELEASE}windows.izumi-ext`, windowsPackage) },
      },
      { kind: 'theme', id: 'example.look', name: 'Look', version: '1.0.0', themeApi: 7, tags: ['Dark'], ...file(`${RAW}theme.json`, theme) },
    ],
  }
  const pack = {
    app: 'izumi', kind: 'pack', schemaVersion: 1, id: 'example.pack', name: { en: 'Example pack' }, version: '1.0.0',
    description: 'Sets izumi up with the example source.', icon: `${RAW}icon.svg`,
    stores: [{ url: `${RAW}store.json` }],
    items: [
      { ref: 'source', kind: 'source', from: { store: `${RAW}store.json`, id: 'example.source' }, screen: 'default' },
      { ref: 'look', kind: 'theme', from: { store: `${RAW}store.json`, id: 'example.look' }, apply: true },
    ],
    startup: { video: file(`${RAW}intro.mp4`, video) },
  }
  urls.set(`${PINNED}store.json`, Buffer.from(JSON.stringify(store)))
  urls.set(`${PINNED}pack.json`, Buffer.from(JSON.stringify(pack)))
  urls.set(`${RELEASE}linux.izumi-ext`, linuxPackage)
  urls.set(`${RELEASE}windows.izumi-ext`, windowsPackage)
  urls.set(`${PINNED}theme.json`, theme)
  urls.set(`${PINNED}intro.mp4`, video)
  return { ...ioFor(urls), urls }
}

const source = (extra = {}) => ({ id: 'example.source', repo: 'someone/example-source', branch: 'main', store: 'izumi/store.json', commit: COMMIT, themes: ['example.look'], ...extra })
const pack = (extra = {}) => ({ id: 'example.pack', repo: 'someone/example-source', branch: 'main', pack: 'izumi/pack.json', commit: COMMIT, ...extra })
const firstError = async (listings, options = {}) => (await buildStore(listings, fixture(options).io)).errors[0]?.message ?? ''

test('a source and a pack are listed pinned to the checked commit', async () => {
  const { io, kept } = fixture()
  const { files, keys, errors } = await buildStore({ sources: [source()], packs: [pack()] }, io)
  assert.deepEqual(errors, [])
  assert.equal(keys['example.source'], fingerprint(keyA))
  const store = JSON.parse(files['store.json'])
  const [listedSource, theme, listedPack] = store.entries
  assert.equal(listedSource.icon, `${PINNED}icon.svg`)
  assert.equal(listedSource.homepage, 'https://github.com/someone/example-source')
  assert.deepEqual(Object.keys(listedSource.builds), ['linux-x86_64', 'windows-x86_64'])
  assert.equal(theme.url, `${PINNED}theme.json`)
  assert.equal(listedPack.url, `${BASE_URL}packs/example.pack/pack.json`)
  assert.equal(listedPack.name, 'Example pack')
  const packText = files['packs/example.pack/pack.json']
  assert.equal(listedPack.sha256, sha256(packText))
  const pinnedPack = JSON.parse(packText)
  assert.deepEqual(pinnedPack.stores, [{ url: STORE_URL }])
  assert.ok(pinnedPack.items.every((item) => item.from.store === STORE_URL))
  assert.equal(pinnedPack.startup.video.url, `${PINNED}intro.mp4`)
  assert.equal(pinnedPack.icon, `${PINNED}icon.svg`)
  assert.equal(kept.length, 4, 'two packages, the theme and the video go to the virus scan')
})

test('a file that differs from its listed hash is refused', async () => {
  const { io, urls } = fixture()
  urls.set(`${RELEASE}linux.izumi-ext`, makePackage({ extra: 'payload.sh' }))
  const { errors } = await buildStore({ sources: [source()], packs: [] }, io)
  assert.match(errors[0].message, /linux-x86_64\.izumi-ext is \d+ bytes|does not match its listed sha256/)
})

test('packages must be what izumi installs, signed by the pinned key', async () => {
  assert.match(await firstError({ sources: [source()], packs: [] }, { linux: { signed: false } }), /must be signed/)
  assert.match(await firstError({ sources: [source()], packs: [] }, { linux: { platform: 'linux-aarch64' } }), /built for linux-aarch64, listed for linux-x86_64/)
  assert.match(await firstError({ sources: [source()], packs: [] }, { linux: { extra: 'run.sh' } }), /must contain exactly/)
  assert.match(await firstError({ sources: [source()], packs: [] }, { windows: { key: keyB } }), /same key/)
  assert.match(await firstError({ sources: [source({ signingKey: fingerprint(keyB) })], packs: [] }), /review a key change/)
})

test('a pack only installs what listings here pin', async () => {
  assert.match(await firstError({ sources: [], packs: [pack()] }), /no source listing here pins/)
  assert.match(await firstError({ sources: [source({ themes: [] })], packs: [pack()] }), /theme "example.look", which no listing here includes/)
})

test('a pack may keep installing from the theme catalog', async () => {
  const { io, urls } = fixture()
  const raw = JSON.parse(urls.get(`${PINNED}pack.json`).toString('utf8'))
  raw.items[1].from.store = THEME_CATALOG_URL
  urls.set(`${PINNED}pack.json`, Buffer.from(JSON.stringify(raw)))
  const { files, errors } = await buildStore({ sources: [source({ themes: [] })], packs: [pack()] }, io)
  assert.deepEqual(errors, [])
  assert.equal(JSON.parse(files['packs/example.pack/pack.json']).items[1].from.store, THEME_CATALOG_URL)
})

test('links into the listed branch are pinned, other links are kept', () => {
  const listing = source()
  assert.equal(pinUrl('https://raw.githubusercontent.com/someone/example-source/refs/heads/main/a.png', PINNED, listing),
    `https://raw.githubusercontent.com/someone/example-source/${COMMIT}/a.png`)
  assert.equal(pinUrl('https://raw.githubusercontent.com/other/repo/main/a.png', PINNED, listing), 'https://raw.githubusercontent.com/other/repo/main/a.png')
  assert.throws(() => pinUrl('http://example.com/a.png', PINNED, listing), /https/)
})

test('listings are checked before anything is downloaded', () => {
  assert.equal(checkListing('sources', source({ branch: undefined }), 'example.source').branch, 'main')
  assert.throws(() => checkListing('sources', source(), 'other.folder'), /folder name/)
  assert.throws(() => checkListing('sources', source({ commit: 'main' }), 'example.source'), /40-character/)
  assert.throws(() => checkListing('sources', source({ store: '../x.json' }), 'example.source'), /path of a .json file/)
  assert.throws(() => checkListing('packs', { ...pack(), store: 'x.json' }, 'example.pack'), /unknown field "store"/)
})

test('the virus scan passes only on a clean exit', () => {
  const run = (status, stdout = '') => () => ({ status, stdout, stderr: '' })
  assert.doesNotThrow(() => clamscan('/scan', run(0)))
  assert.throws(() => clamscan('/scan', run(1, '/scan/3-example.source_linux.izumi-ext: Eicar-Test-Signature FOUND')),
    /flagged example.source_linux.izumi-ext: Eicar-Test-Signature FOUND/)
  assert.throws(() => clamscan('/scan', run(2)), /scan failed/)
  assert.throws(() => clamscan('/scan', () => ({ error: new Error('ENOENT') })), /could not run/)
})

test('a newer commit that passes moves the pins of its repository together', async () => {
  const NEXT = 'b'.repeat(40)
  const { urls } = fixture()
  fixture({ commit: NEXT, urls })
  const { io, kept } = ioFor(urls, { head: async () => ({ sha: NEXT, date: '2026-10-29T12:00:00Z' }) })
  const current = { sources: [source({ signingKey: fingerprint(keyA) })], packs: [pack()] }
  const { listings, files, report } = await updatePins(current, io)
  assert.deepEqual(report.held, [])
  assert.deepEqual(report.updated.map((item) => item.ids), [['sources/example.source', 'packs/example.pack']])
  assert.ok(listings.every(({ listing }) => listing.commit === NEXT && listing.updatedAt === '2026-10-29T12:00:00Z'))
  assert.match(files['store.json'], new RegExp(`example-source/${NEXT}/izumi/theme.json`))
  assert.equal(kept.length, 4, 'only the moving repository is downloaded and scanned')
})

test('a newer commit that fails, or a listing not yet reviewed, keeps the old pin', async () => {
  const NEXT = 'b'.repeat(40)
  const head = async () => ({ sha: NEXT })
  const urls = fixture().urls
  fixture({ commit: NEXT, urls, linux: { key: keyB }, windows: { key: keyB } })
  const changedKey = await updatePins({ sources: [source({ signingKey: fingerprint(keyA) })], packs: [] }, ioFor(urls, { head }).io)
  assert.deepEqual(changedKey.listings, [])
  assert.match(changedKey.report.held[0].errors.join('\n'), /review a key change/)

  const clean = fixture().urls
  fixture({ commit: NEXT, urls: clean })
  const unreviewed = await updatePins({ sources: [source()], packs: [] }, ioFor(clean, { head }).io)
  assert.deepEqual(unreviewed.listings, [])
  assert.match(unreviewed.report.held[0].errors[0], /no signingKey yet/)

  const scanned = await updatePins({ sources: [source({ signingKey: fingerprint(keyA) })], packs: [] },
    ioFor(clean, { head, scan: () => { throw new Error('the virus scan flagged linux.izumi-ext: Win.Test FOUND') } }).io)
  assert.deepEqual(scanned.listings, [])
  assert.match(scanned.report.held[0].errors.join('\n'), /virus scan flagged/)
})

// A runtime plugin: plugin.json and its main file in one folder of the author's repository.
const PLUGIN_REPO = 'someone/example-plugin'
const pluginBase = (commit) => `https://raw.githubusercontent.com/${PLUGIN_REPO}/${commit}/plugin/`

function pluginFixture({ commit = COMMIT, urls = new Map(), manifest = {}, code = 'export default { activate() {} }\n' } = {}) {
  const main = Buffer.from(code)
  const doc = {
    app: 'izumi', kind: 'plugin', schemaVersion: 1, pluginApi: 1, id: 'example.plugin', name: 'Example', version: '1.0.0',
    author: 'Someone', description: 'Does one thing.', main: { path: 'main.js', sha256: sha256(main) },
    permissions: { scopes: ['player.events'] }, settings: [], ...manifest,
  }
  urls.set(`${pluginBase(commit)}plugin.json`, Buffer.from(JSON.stringify(doc)))
  urls.set(`${pluginBase(commit)}main.js`, main)
  return { ...ioFor(urls), urls }
}
const runtime = (extra = {}) => ({ id: 'example.plugin', repo: PLUGIN_REPO, branch: 'main', plugin: 'plugin/plugin.json', commit: COMMIT, ...extra })
const pluginError = async (options) => (await buildStore({ sources: [], plugins: [runtime()], packs: [] }, pluginFixture(options).io)).errors[0]?.message ?? ''

test('a plugin is listed from its plugin.json at the pinned commit, and both files are scanned', async () => {
  const { io, kept, urls } = pluginFixture()
  const { files, grants, errors } = await buildStore({ sources: [], plugins: [runtime({ updatedAt: '2026-11-16T10:00:00Z' })], packs: [] }, io)
  assert.deepEqual(errors, [])
  const manifest = urls.get(`${pluginBase(COMMIT)}plugin.json`)
  assert.deepEqual(JSON.parse(files['store.json']).entries, [{
    kind: 'plugin', id: 'example.plugin', name: 'Example', version: '1.0.0', author: 'Someone', description: 'Does one thing.',
    pluginApi: 1, url: `${pluginBase(COMMIT)}plugin.json`, sha256: sha256(manifest), bytes: manifest.length,
    homepage: `https://github.com/${PLUGIN_REPO}/tree/${COMMIT}/plugin`, updatedAt: '2026-11-16T10:00:00Z',
  }])
  assert.deepEqual(kept, ['example.plugin/plugin.json', 'example.plugin/main.js'])
  assert.equal(grants['example.plugin'], JSON.stringify({ scopes: ['player.events'], domains: [], fromSetting: null }))
})

test('a plugin izumi would not run is refused', async () => {
  assert.match(await pluginError({ manifest: { main: { path: 'main.js', sha256: 'f'.repeat(64) } } }), /main.js does not match main.sha256/)
  assert.match(await pluginError({ manifest: { permissions: { scopes: ['library.write'] } } }), /unknown plugin permission "library.write"/)
  assert.match(await pluginError({ manifest: { permissions: { scopes: ['network'] } } }), /needs permissions.network/)
  assert.match(await pluginError({ manifest: { pluginApi: 6 } }), /pluginApi from 1 to 5/)
  assert.match(await pluginError({ manifest: { permissions: { scopes: ['network', 'signin'], network: { domains: [], fromSetting: 'endpoint', reason: 'x' } }, settings: [{ id: 'endpoint', type: 'url', label: 'Address' }] } }), /"signin" permission needs network domains/)
  assert.match(await pluginError({ manifest: { settings: [{ id: 'key', type: 'secret', label: 'Key', links: [{ label: 'Keys', url: 'http://example.com/' }] }] } }), /links must be https/)
  assert.match(await pluginError({ manifest: { id: 'other.plugin' } }), /has the id "other.plugin", the listing "example.plugin"/)
  assert.match(await pluginError({ manifest: { settings: [{ id: 'key', type: 'secret', label: 'Key', default: 'x' }] } }), /cannot have a default/)
})

// A player card (Plugin API 3): the plugin names the song, izumi draws the card and opens the search.
const CARD = {
  pluginApi: 3,
  permissions: {
    scopes: ['network', 'player.events', 'player.card'],
    network: { domains: ['api.example.com', 'music.example.com', '*.tune.example'], reason: 'Looks the song up, and opens the search you pick.' },
  },
  settings: [{ id: 'platform', type: 'select', label: 'Search on', default: 'example', options: [{ value: 'example', label: 'Example Music' }, { value: 'other', label: 'Another' }] }],
  card: { setting: 'platform', search: { example: 'https://music.example.com/search?q={q}', other: 'https://pop.tune.example/find/{q}' } },
}
const cardRefused = async (manifest) => (await buildStore({ sources: [], plugins: [runtime()], packs: [] }, pluginFixture({ manifest }).io)).errors[0]?.message ?? ''

test('a player card (Plugin API 3) is accepted; what the user approves is still the scopes and the domains', async () => {
  const { io } = pluginFixture({ manifest: CARD })
  const { errors, grants, files } = await buildStore({ sources: [], plugins: [runtime()], packs: [] }, io)
  assert.deepEqual(errors, [])
  assert.equal(grants['example.plugin'], JSON.stringify({ scopes: ['network', 'player.card', 'player.events'], domains: ['*.tune.example', 'api.example.com', 'music.example.com'], fromSetting: null }))
  assert.equal(JSON.parse(files['store.json']).entries[0].pluginApi, 3)
  // The permission alone is fine: the plugin may send cards that only say what is playing.
  assert.equal(await cardRefused({ pluginApi: 3, permissions: { scopes: ['player.card'] } }), '')
})

test('asking the AI model the user set up (Plugin API 4) is accepted with the ai permission alone, and the user approves that scope', async () => {
  const { io } = pluginFixture({ manifest: { pluginApi: 4, permissions: { scopes: ['player.events', 'player.panel', 'ai'] }, panel: { label: 'Example', placeholder: 'Ask…' } } })
  const { errors, grants, files } = await buildStore({ sources: [], plugins: [runtime()], packs: [] }, io)
  assert.deepEqual(errors, [])
  // No key and no address of its own: izumi holds those, so the grant has no domains.
  assert.equal(grants['example.plugin'], JSON.stringify({ scopes: ['ai', 'player.events', 'player.panel'], domains: [], fromSetting: null }))
  assert.equal(JSON.parse(files['store.json']).entries[0].pluginApi, 4)
})

// Comments in the discussion panel (Plugin API 5): the plugin sends plain text, and is told which
// source plays only with a scope of its own.
const COMMENTS = {
  pluginApi: 5,
  permissions: { scopes: ['network', 'comments', 'comments.source'], network: { domains: ['watch.example'], reason: 'Reads the comments of the episode page.' } },
  comments: { label: 'Example' },
}
const commentsRefused = async (manifest) => (await buildStore({ sources: [], plugins: [runtime()], packs: [] }, pluginFixture({ manifest }).io)).errors[0]?.message ?? ''

test('comments in the discussion panel (Plugin API 5) are accepted with the comments permission and a label; being told the source is a scope the user approves', async () => {
  const { io } = pluginFixture({ manifest: COMMENTS })
  const { errors, grants, files } = await buildStore({ sources: [], plugins: [runtime()], packs: [] }, io)
  assert.deepEqual(errors, [])
  assert.equal(grants['example.plugin'], JSON.stringify({ scopes: ['comments', 'comments.source', 'network'], domains: ['watch.example'], fromSetting: null }))
  assert.equal(JSON.parse(files['store.json']).entries[0].pluginApi, 5)
  // Without the source scope it still brings comments, and is told no source.
  assert.equal(await commentsRefused({ pluginApi: 5, permissions: { scopes: ['comments'] }, comments: { label: 'Example' } }), '')
})

test('comments izumi would refuse are refused: the permission, the label, and the source scope on its own', async () => {
  assert.match(await commentsRefused({ pluginApi: 5, permissions: { scopes: ['network'], network: COMMENTS.permissions.network }, comments: { label: 'Example' } }), /comments need the "comments" permission/)
  assert.match(await commentsRefused({ pluginApi: 5, permissions: { scopes: ['comments'] } }), /the "comments" permission needs comments.label/)
  assert.match(await commentsRefused({ pluginApi: 5, permissions: { scopes: ['comments'] }, comments: { label: '' } }), /plugin comments.label is missing or too long/)
  assert.match(await commentsRefused({ pluginApi: 5, permissions: { scopes: ['comments'] }, comments: { label: 'x'.repeat(41) } }), /plugin comments.label is missing or too long/)
  assert.match(await commentsRefused({ pluginApi: 5, permissions: { scopes: ['comments.source'] }, comments: { label: 'Example' } }), /comments need the "comments" permission/)
  assert.match(await commentsRefused({ pluginApi: 5, permissions: { scopes: ['comments.source'] } }), /the "comments.source" permission needs "comments"/)
})

test('a card izumi would refuse is refused: its permission, the setting it names, and where a click may go', async () => {
  const card = (value) => cardRefused({ ...CARD, card: value })
  const outside = { ...CARD, permissions: { scopes: CARD.permissions.scopes, network: { domains: [], fromSetting: 'endpoint', reason: 'x' } }, settings: [{ id: 'endpoint', type: 'url', label: 'Address' }, ...CARD.settings] }
  assert.match(await cardRefused({ ...CARD, permissions: { scopes: ['network', 'player.events'], network: CARD.permissions.network } }), /player card needs the "player.card" permission/)
  assert.match(await card({ setting: 'endpoint', search: CARD.card.search }), /card.setting must name a "select" setting/)
  assert.match(await card({ setting: 'platform', search: {} }), /between 1 and 20 search templates/)
  assert.match(await card({ setting: 'platform', search: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`p${i}`, 'https://music.example.com/?q={q}'])) }), /between 1 and 20 search templates/)
  assert.match(await card({ setting: 'platform', search: null }), /plugin card.search must be an object/)
  assert.match(await card({ setting: 'platform', search: { example: 'http://music.example.com/search?q={q}' } }), /must be an https page with {q} once/)
  assert.match(await card({ setting: 'platform', search: { example: 'https://music.example.com/search' } }), /must be an https page with {q} once/)
  assert.match(await card({ setting: 'platform', search: { example: 'https://music.example.com/search?q={q}&t={q}' } }), /must be an https page with {q} once/)
  assert.match(await card({ setting: 'platform', search: { example: 'https://user:pass@music.example.com/?q={q}' } }), /must be an https page with {q} once/)
  assert.match(await card({ setting: 'platform', search: { example: 'https://music.example.com/?' + 'q'.repeat(300) + '{q}' } }), /card search "example" is missing or too long/)
  // Only the fixed domains count: not another host, not the apex of a wildcard, and not a typed address.
  assert.match(await card({ setting: 'platform', search: { example: 'https://music.other.example/search?q={q}' } }), /on one of the plugin's network domains/)
  assert.match(await card({ setting: 'platform', search: { example: 'https://tune.example/find/{q}' } }), /on one of the plugin's network domains/)
  assert.match(await cardRefused(outside), /on one of the plugin's network domains/)
})

test('plugin listings name a plugin.json', () => {
  assert.equal(checkListing('plugins', runtime(), 'example.plugin').plugin, 'plugin/plugin.json')
  assert.throws(() => checkListing('plugins', runtime({ store: 'store.json' }), 'example.plugin'), /unknown field "store"/)
  assert.throws(() => checkListing('plugins', runtime({ plugin: 'plugin/manifest.json' }), 'example.plugin'), /plugin.json file/)
  assert.throws(() => checkListing('plugins', runtime({ signingKey: 'a'.repeat(64) }), 'example.plugin'), /unknown field "signingKey"/)
})

test('a plugin pin follows its own folder, and a permission change waits for review', async () => {
  const NEXT = 'b'.repeat(40)
  const calls = []
  const head = async (...args) => {
    calls.push(args)
    return { sha: NEXT, date: '2026-11-16T12:00:00Z' }
  }
  const { urls } = pluginFixture()
  pluginFixture({ commit: NEXT, urls, code: 'export default { activate() { return 2 } }\n' })
  const { io, kept } = ioFor(urls, { head })
  const moved = await updatePins({ sources: [], plugins: [runtime()], packs: [] }, io)
  assert.deepEqual(calls, [[PLUGIN_REPO, 'main', 'plugin']])
  assert.deepEqual(moved.report.held, [])
  assert.deepEqual(moved.listings.map(({ kind, listing }) => [kind, listing.commit, listing.updatedAt]), [['plugins', NEXT, '2026-11-16T12:00:00Z']])
  assert.match(moved.files['store.json'], new RegExp(`example-plugin/${NEXT}/plugin/plugin.json`))
  assert.equal(kept.length, 2, 'the new commit was downloaded and scanned')

  const asking = pluginFixture().urls
  pluginFixture({ commit: NEXT, urls: asking, manifest: { permissions: { scopes: ['player.events', 'player.control'] } } })
  const held = await updatePins({ sources: [], plugins: [runtime()], packs: [] }, ioFor(asking, { head }).io)
  assert.deepEqual(held.listings, [])
  assert.match(held.report.held[0].errors.join('\n'), /plugins\/example.plugin: asks for different permissions/)
})

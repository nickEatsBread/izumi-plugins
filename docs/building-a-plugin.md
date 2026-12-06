# Building an izumi plugin

A plugin adds a feature to izumi. It runs in izumi's plugin sandbox, with no access to the user's
accounts, sources or files, and it can only do what the user allowed when they installed it. Users
find plugins under **Settings → Sources and store → Plugins** (a beta, off until they switch it on).

A plugin is two files in one folder of your repository:

```
plugin/
  plugin.json   what it is and what it may do
  main.js       its code: one JavaScript module
```

[Jump to a moment](../official/jump-to-moment/) is a complete example.

Sources (what finds titles and streams) are not plugins: see [building a source](building-a-source.md).

## `plugin.json`

```json
{
  "app": "izumi",
  "kind": "plugin",
  "schemaVersion": 1,
  "pluginApi": 2,
  "id": "example.my-plugin",
  "name": "My Plugin",
  "version": "1.0.0",
  "author": "Your name",
  "description": "What it does, and what it needs from the user.",
  "main": { "path": "main.js", "sha256": "written by scripts/pin-main.mjs" },
  "permissions": {
    "scopes": ["network", "player.events", "player.panel"],
    "network": { "domains": ["api.example.com"], "reason": "Sends your question to the example service, and nowhere else." }
  },
  "settings": [
    { "id": "apiKey", "type": "secret", "label": "API key", "description": "Stays on this device." }
  ],
  "panel": { "label": "My Plugin", "placeholder": "Ask something…" }
}
```

| Field | Rules |
| --- | --- |
| `id` | Permanent. Lowercase words joined by dots or hyphens, like `com.example.name`. |
| `version` | Three numbers, like `1.0.0`. |
| `name`, `author`, `description` | Up to 60, 80 and 400 characters. |
| `main` | `path`: a `.js` file next to `plugin.json`. `sha256`: its SHA-256, so izumi runs exactly that file. |
| `permissions.scopes` | What it may do (below). Ask only for what it needs. |
| `permissions.network` | Needed with `network`. `domains`: https hosts (`*.example.com` allowed). `fromSetting`: a `url` setting whose address the user types. `reason`: shown to the user before they install. |
| `settings` | Up to 40. `type` is `text`, `secret`, `toggle`, `select` (with `options`), `number` or `url`. A secret can't have a `default`. `links` (up to 4 `{ label, url }`, https only) are pages izumi opens in the browser, such as where to get an API key. |
| `panel` | A panel in the player, with its button label and prompt. Needs `player.panel`. |
| `card` | A card over the opening or ending that plays. `setting`: the `select` setting whose value picks where a click searches. `search`: each of that setting's values and the https page it opens, with `{q}` once where the search text goes. Every page must be on one of your fixed `network.domains`. Needs `player.card`. |
| `comments` | Threads in the player's discussion panel. `label`: your thread's tab, 40 characters at most. Needs `comments`. |
| `pluginApi` | `5` for comments in the discussion panel. `4` for asking the AI model the user set up in izumi. `3` for the player card. `2` for the `signin` scope, secrets, the account block and setting links; izumi releases before them only run `1`. |

`plugin.json` may be at most 64 KB, and the main file at most 2 MB.

### Scopes

| Scope | What it allows |
| --- | --- |
| `network` | `izumi.fetch` to the listed domains, and to the address of the `fromSetting` setting. Only https, except that one address when it is on the user's own computer. Other local and private addresses are refused. |
| `player.events` | `izumi.player.status()`: what is playing, the position, the duration and whether it is paused. |
| `player.subtitles` | `izumi.player.subtitles()`: the selected text subtitle track as cues. |
| `player.control` | `izumi.player.seek(seconds)`. |
| `player.panel` | `izumi.ui.setPanel(state)`: a prompt, steps and result cards that izumi draws. |
| `player.card` | `izumi.ui.setCard(state)`: a card over the opening or ending that plays, for a plugin that knows what the song is. |
| `ai` | `izumi.ai.model()` and `izumi.ai.ask(...)`: ask the one AI model the user set up in izumi, on their key. The plugin never sees the key or the server's address. |
| `comments` | `izumi.ui.setComments(request, threads)`: threads in the player's discussion panel. izumi sends a `comments` event when the user opens the discussion. |
| `comments.source` | With `comments`: the `comments` event also says which source the episode plays from, and the page of the episode on its site when izumi knows one. Ask for it only if your plugin does something with that; a plugin without it is told no source. |
| `signin` | Sign-in in the user's browser (OAuth with a loopback redirect). `izumi.signin.listen(path)` listens on a free port on this computer and returns `{ port }`; use `http://127.0.0.1:<port><path>` (or `localhost`) as the redirect URI. `izumi.signin.open(url)` opens the browser, only at an https address on your `network.domains`. `izumi.signin.wait()` returns the redirect's query parameters, or fails after 10 minutes or `izumi.signin.cancel()`. Check `state`, and use PKCE: izumi doesn't. Needs `network` with fixed domains. |

Every plugin has its settings, 5 MB of storage and a log without asking.

## `main.js`

The main file is an ES module whose default export has an `activate` function. izumi calls it with
the `izumi` object, the plugin's only way to reach anything:

```js
export default {
  async activate(izumi) {
    izumi.on('prompt', async ({ text }) => {
      const status = await izumi.player.status()
      izumi.log('asked about', status.title, text)
    })
  },
}
```

| Call | Returns |
| --- | --- |
| `izumi.settings.get()` | The setting values, secrets included. |
| `izumi.storage.get(key)`, `.set(key, value)`, `.delete(key)` | The plugin's own storage. |
| `izumi.secrets.get(key)`, `.set(key, value)`, `.delete(key)` | Strings kept with the plugin's secret settings (up to 16 KB each), for tokens and keys from a sign-in. Only the plugin reads them; removing it deletes them. |
| `izumi.fetch(url, { method, headers, body })` | `GET` or `POST` only. `{ status, ok, headers, text(), json() }`. |
| `izumi.player.status()` | `{ open: false }`, or `{ open, title, episode, anilistId, position, duration, paused, segments }`. `segments` is `[{ kind: "op" | "ed", start, end }]`: the openings and endings of the episode that plays. |
| `izumi.player.subtitles()` | `{ available, track, cues: [{ start, end, text }], tracks }`, or `{ available: false, reason }`. The cues are shifted by the user's subtitle delay. |
| `izumi.player.seek(seconds)` | Seeks the player. |
| `izumi.ui.setPanel({ activity, turns })` | Draws the player panel. A turn is `{ id, question, steps, text, seconds }`; a step is `{ label, state, icon, cards }`; a card is `{ id, title, subtitle, meta, quote, image: 'poster', icon }`. |
| `izumi.ui.notice(text)` | A short notice in the player. |
| `izumi.ui.setAccount({ text, buttons })` | The account block at the top of the plugin's settings: a line of text and up to 4 buttons `{ id, label, primary }`. A click sends an `account` event. |
| `izumi.ui.setCard(state)` | The card over the opening or ending (below). `null` clears yours. |
| `izumi.ui.setComments(request, threads)` | Your threads in the discussion panel (below). `null` says you have none for that episode. |
| `izumi.ai.model()` | `{ provider, model }`, the AI model the user set up in izumi, or `null` (below). |
| `izumi.ai.ask({ prompt, system?, maxTokens? })` | The model's answer to one question, as text (below). |
| `izumi.log(...parts)` | A line in the plugin's log (its page under **Settings → Sources and store → Plugins**). |
| `izumi.on(name, handler)` | Panel events: `prompt` (`{ text }`), `select` (`{ id }` of a card), `stop` and `reset`. Settings: `account` (`{ id }` of an account button). Discussion: `comments` (`{ request, anilistId, malId, titles, episode, isMovie, source? }`, below). |

The plugin runs in a Worker inside a sandboxed frame. `fetch`, `XMLHttpRequest`, `WebSocket` and
`EventSource` are removed, and the frame's content security policy blocks every other connection.
izumi stops a plugin that stops answering. Panels carry data only: izumi draws them, and the only
image is the playing title's cover.

## The player card (Plugin API 3)

A plugin that knows the song in the opening or the ending can name it in a card over the video. The
plugin sends text; izumi draws the card, decides when it shows, and is the only one that opens a page
from it. [Song card](../official/song-card/) is a complete example.

```json
"permissions": {
  "scopes": ["network", "player.events", "player.card"],
  "network": { "domains": ["api.example.com", "music.example.com"], "reason": "Looks the song up, and opens the search you pick." }
},
"settings": [
  { "id": "platform", "type": "select", "label": "Search on", "default": "example", "options": [{ "value": "example", "label": "Example Music" }] }
],
"card": { "setting": "platform", "search": { "example": "https://music.example.com/search?q={q}" } }
```

- `izumi.player.status()` carries `segments`, so you learn when each opening and ending begins. Nothing
  tells you when the playhead moves: ask for the status as often as you need it.
- `izumi.ui.setCard(...)` sends the text: one object or a list, each
  `{ segment: "op" | "ed", title, subtitle?, query? }`, with the title up to 120 characters and the rest
  up to 200. `null` clears them. Nothing else is taken: no images and no markup.
- `card.search` maps each value of the `select` setting to an https page with `{q}` once. Its host must
  be one of your fixed `network.domains`, so list the search pages there even though your code never
  fetches them: izumi opens the page itself, and your plugin never hands over an address. A click
  searches `query`, or else the title and the subtitle.

The card shows while the playhead is in that opening or ending and the controls are up. It never shows
while an auto-skip takes the segment, over a menu or a plugin panel, on the small player or a floating
one. An episode with no skip window gets no card, and one card shows at a time.

## Asking the AI model set up in izumi (Plugin API 4)

A plugin that needs a chat model asks the **one AI model the user set up** under **Settings →
Playback → AI model**, whatever provider it is. The plugin brings no key and no server address of its
own, and never sees either: it sends a question and gets the answer. [Jump to a moment](../official/jump-to-moment/)
is a complete example.

```json
"permissions": { "scopes": ["player.events", "player.subtitles", "player.panel", "ai"] }
```

- **`ai`** is the permission. The install page says: "Ask the AI model you have set up a question, on
  your key". Adding it in an update makes izumi ask the user again.
- **`izumi.ai.model()`** answers `{ provider, model }`, the provider's name and the model's, or `null`
  when the user has not set one up. `model` is empty when the server chooses its own.
- **`izumi.ai.ask({ prompt, system?, maxTokens? })`** answers the model's text. `prompt` is required
  and may be 120,000 characters, `system` 8,000, and `maxTokens` caps the answer at 8,192 of the
  service's own tokens. Nothing streams and a question cannot be cancelled: one question, one answer,
  within 30 seconds. Check what the model answers: izumi does not.
- A plugin may ask 30 questions a minute. The next is refused until the minute has passed.
- A failure rejects with an `Error` whose message starts with its kind, then a sentence:
  `unset` (no model is set up), `auth`, `quota`, `rate`, `endpoint`, `network` or `response`. `rate`
  says how long to wait when the service did. Show the sentence as it is, or act on the kind.

## Comments in the discussion panel (Plugin API 5)

A plugin can bring discussion threads to the player's discussion panel. It is how a source that cannot
speak for itself gets its comments there: an extension written for another app's format has nowhere to
put its own, and a plugin that knows that site can bring them instead.

```json
"permissions": {
  "scopes": ["network", "comments", "comments.source"],
  "network": { "domains": ["watch.example"], "reason": "Reads the comments of the episode page." }
},
"comments": { "label": "Example" }
```

- **`comments`** is the permission, and **`comments.label`** is your thread's tab. The install page
  says: "Bring comments to the discussion panel".
- **`comments.source`** is a permission of its own, for a plugin that brings the comments of the site
  the episode plays from. The install page says: "See which source you play from, and the page of its
  episode". Ask for it only if your plugin does something with the source.
- izumi sends a `comments` event when the user opens the discussion of an episode, and again when the
  playing stream's source changes under it:

  ```js
  izumi.on('comments', async (ask) => {
    // { request, anilistId, malId, titles, episode, isMovie, source?: { name, url? } }
    const page = await izumi.fetch(ask.source.url)
    const comments = readTheComments(page)
    await izumi.ui.setComments(ask.request, [{ own: true, title: `Episode ${ask.episode}`, url: ask.source.url, comments }])
  })
  ```

  `titles` are the title's romaji, English and preferred names. `source` is there only with
  `comments.source`: the source's name as the picker shows it, and `url`, the page of the episode on
  its site, when izumi knows one. Never the stream's own address.
- Answer with **`izumi.ui.setComments(request, threads)`**: `null` for nothing, else one thread or a
  list of up to four. A thread is `{ own?, title?, url?, embedUrl?, count?, comments? }`, and a comment
  is `{ id, author?, body, score?, createdAt?, url?, replies? }`. Comments are plain text: no markup
  and no images. izumi keeps at most 50 comments at each level and 150 with their replies, 4,000
  characters a body, and draws them itself.
- **Every address must be an https page on one of your fixed `network.domains`**: the thread's `url`,
  its `embedUrl` and each comment's `url`. The user only opens, and the panel only frames, what they
  approved at install. Anything else is left out, and your plugin's log says what went.
- **`own: true`** marks a thread as the stream's own discussion. When the source brings no comments of
  its own, the first plugin asked that marks one is shown first and the panel opens on it. Your other
  threads are ordinary ones behind those. One frame shows at a time, so only the `own` thread may have
  an `embedUrl`, and the user is asked once per origin before it loads.
- You have two minutes to answer. A late answer, a second one, or one to a request you were asked
  again for, is ignored. Answers stand for ten minutes, so nothing is asked of your plugin again
  meanwhile. Fetch only when you are asked: nothing reaches your plugin while the discussion is closed.

## Pinning the main file

After every change to the main file, write its hash into `plugin.json`:

```sh
node scripts/pin-main.mjs path/to/plugin
```

`scripts/pin-main.mjs` is in this repository; copy it into yours if you like. Keep the files with LF
line endings (`* text=auto eol=lf` in `.gitattributes`), or a Windows checkout changes the hash.

## Trying it

In izumi, open **Settings → Sources and store → Plugins**, switch plugins on, and either pick `plugin.json` and its main
file from disk, or paste the raw link to your `plugin.json`. izumi shows what it asks for before it
installs.

## Getting listed

Add `plugins/<id>/listing.json` pointing at your repository, the path of your `plugin.json` and the
commit to list ([listing](listing.md)), then follow [Submitting](../README.md#submitting-a-plugin-a-source-or-a-pack).
After that, every commit that changes your plugin's folder is checked, scanned and listed within the
hour, unless it asks for different permissions: that needs a pull request.

## Before you submit

- [ ] It asks only for the scopes and domains it uses, and the `reason` says where data goes.
- [ ] Secrets are `secret` settings, and go only to the service they belong to.
- [ ] `main.sha256` matches the main file (run `scripts/pin-main.mjs`).
- [ ] The repository is public and has a licence.
- [ ] You installed it in izumi from your own `plugin.json` link and used it.

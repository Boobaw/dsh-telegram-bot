import './setup-home.js'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createExtensions } from '../src/extensions.js'
import { start, wait } from './fakes.js'

const THREAD = 7001
const SESSION = 'session-extended'
const bound = {
  sessions: { [SESSION]: { chatId: 100, threadId: THREAD, cwd: '/tmp/default-workspace', title: 'Extended' } },
  threads: { [`100:${THREAD}`]: SESSION },
}
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex')

/** The text blocks of what the session received last. */
const lastPrompt = (agent) => agent.received.at(-1).content.filter((block) => block.type === 'text').map((block) => block.text).join('\n')

/** What the bot sent into the chat, in order. */
const messages = (run) => run.telegram.calls.filter((call) => call.method === 'sendMessage')

test('extensions are checked when added and keep their order', async () => {
  let changes = 0
  const extensions = createExtensions({ builtIn: ['new'], onChange: () => { changes += 1 } })
  assert.throws(() => extensions.add({ commands: [] }), /needs a name/u)
  assert.throws(() => extensions.add({ name: 'a', inbound: 'no' }), /inbound must be a function/u)
  assert.throws(() => extensions.add({ name: 'a', commands: [{ command: 'new', run() {} }] }), /\/new is taken/u)
  assert.throws(() => extensions.add({ name: 'a', commands: [{ command: 'Bad-Name', run() {} }] }), /a-z/u)
  const append = (letter) => (request) => ({ ...request, payload: { ...request.payload, text: `${request.payload.text}${letter}` } })
  const remove = extensions.add({ name: 'a', outbound: append('a') })
  extensions.add({ name: 'b', outbound: append('b') })
  assert.throws(() => extensions.add({ name: 'c', commands: [{ command: 'x', run() {} }] }) && extensions.add({ name: 'd', commands: [{ command: 'x', run() {} }] }), /\/x is taken/u)
  assert.equal((await extensions.send({ method: 'sendMessage', payload: { text: '' } }, {})).payload.text, 'ab')
  remove()
  assert.equal((await extensions.send({ method: 'sendMessage', payload: { text: '' } }, {})).payload.text, 'b')
  assert.equal(changes, 4)
})

test('an extension that fails to answer liveDrafts keeps drafts out', () => {
  const errors = []
  const extensions = createExtensions({ onError: (name, error) => errors.push([name, error.message]) })
  assert.equal(extensions.liveDrafts(1), true)
  extensions.add({ name: 'quiet', liveDrafts: (chatId) => chatId !== 1 })
  extensions.add({ name: 'broken', liveDrafts: () => { throw new Error('boom') } })
  assert.equal(extensions.liveDrafts(2), false)
  assert.deepEqual(errors, [['broken', 'boom']])
})

test('nothing changes while no extension is registered', async () => {
  const run = await start({}, bound)
  try {
    const agent = run.host.makeAgent(SESSION, '/tmp/default-workspace')
    run.telegram.push({ message_thread_id: THREAD, text: 'plain' })
    await wait(300)
    assert.equal(lastPrompt(agent), 'plain')
    run.telegram.push({ message_thread_id: THREAD, text: '/hello' })
    await wait(200)
    assert.match(messages(run).at(-1).body.text, /^Unknown command/u)
  } finally {
    run.stop()
  }
})

test('an inbound extension can leave a message, take it, or hand on another one', async () => {
  const run = await start({}, bound)
  try {
    const agent = run.host.makeAgent(SESSION, '/tmp/default-workspace')
    const seen = []
    run.host.provided.telegramTopics.extend({
      name: 'inbound',
      async inbound(message, context) {
        seen.push({ text: message.text, type: context.type, threadId: context.threadId, chatId: context.chatId, botId: context.botId })
        if (message.text === 'take it') {
          await context.reply('taken')
          return null
        }
        if (message.text.startsWith('sealed:')) return { message: { ...message, text: message.text.slice(7) }, marker: '[opened]' }
        if (message.text === 'picture') {
          const { text: _text, ...rest } = message
          return { message: { ...rest, document: { file_id: 'made-1', file_unique_id: 'made-1', file_name: 'p.png', mime_type: 'image/png', file_size: PNG.length } }, files: { 'made-1': PNG } }
        }
        return undefined
      },
    })

    run.telegram.push({ message_thread_id: THREAD, text: 'as is' })
    await wait(300)
    assert.equal(lastPrompt(agent), 'as is', 'undefined leaves the message alone')

    const received = agent.received.length
    run.telegram.push({ message_thread_id: THREAD, text: 'take it' })
    await wait(300)
    assert.equal(agent.received.length, received, 'a message an extension took starts no turn')
    assert.equal(messages(run).at(-1).body.text, 'taken')

    run.telegram.push({ message_thread_id: THREAD, text: 'sealed:hello there' })
    await wait(300)
    assert.equal(lastPrompt(agent), '[opened]\nhello there', 'the bot handles the message handed on, with the marker in front')
    assert.deepEqual(seen.at(-1), { text: 'sealed:hello there', type: 'message', threadId: THREAD, chatId: 100, botId: 1 })

    run.telegram.push({ message_thread_id: THREAD, text: 'picture' })
    await wait(300)
    assert.deepEqual(run.host.saved.map((file) => file.data), [PNG], 'a file id the extension made up serves the bytes it gave')
    assert.equal(run.telegram.calls.filter((call) => call.method === 'getFile').length, 0)
  } finally {
    run.stop()
  }
})

test('an inbound extension that throws drops the message', async () => {
  const run = await start({}, bound)
  try {
    const agent = run.host.makeAgent(SESSION, '/tmp/default-workspace')
    run.host.provided.telegramTopics.extend({ name: 'broken', inbound: () => { throw new Error('cannot read') } })
    run.telegram.push({ message_thread_id: THREAD, text: 'hello' })
    await wait(300)
    assert.equal(agent.received.length, 0)
    assert.ok(run.host.logs.some((line) => /extension.*cannot read/u.test(line)))
  } finally {
    run.stop()
  }
})

test('an outbound extension can replace or refuse what goes into a chat', async () => {
  const run = await start({}, bound)
  try {
    run.host.makeAgent(SESSION, '/tmp/default-workspace')
    run.host.provided.telegramTopics.extend({
      name: 'outbound',
      async outbound(request, context) {
        if (request.method === 'sendPhoto') throw new Error('no pictures here')
        if (request.method === 'sendDocument') return { ...request, file: { ...request.file, data: Buffer.from('replaced') } }
        if (request.method === 'sendMessage' && context.threadId === THREAD) {
          const { parse_mode: _mode, ...payload } = request.payload
          return { method: 'sendMessage', payload: { ...payload, text: `<${request.payload.text.length}>` } }
        }
        return undefined
      },
    })
    await run.host.provided.telegramTopics.send(THREAD, 'twelve chars')
    assert.match(messages(run).at(-1).body.text, /^<\d+>$/u, 'the replacement is what goes out')
    assert.equal(messages(run).at(-1).body.parse_mode, undefined)

    const picture = join(tmpdir(), 'extension-chart.png')
    await writeFile(picture, PNG)
    await assert.rejects(run.host.provided.telegramTopics.send(THREAD, '', [picture]), /no pictures here/u)
    assert.equal(run.telegram.calls.filter((call) => call.method === 'sendPhoto').length, 0, 'a refused request is not sent another way')

    const notes = join(tmpdir(), 'extension-notes.txt')
    await writeFile(notes, 'original')
    await run.host.provided.telegramTopics.send(THREAD, '', [notes])
    const upload = run.telegram.calls.find((call) => call.method === 'sendDocument').raw.toString()
    assert.match(upload, /name="message_thread_id"\r\n\r\n7001/u, 'an upload keeps its form fields')
    assert.match(upload, /replaced/u)
    assert.doesNotMatch(upload, /original/u)
  } finally {
    run.stop()
  }
})

test('liveDrafts false keeps placeholders and live cards out of a chat', async () => {
  const run = await start({ showThinking: true, showToolCalls: true }, bound)
  try {
    const agent = run.host.makeAgent(SESSION, '/tmp/default-workspace')
    let drafts = false
    run.host.provided.telegramTopics.extend({ name: 'quiet', liveDrafts: (chatId) => drafts && chatId === 100 })

    async function ask(text, turn) {
      let finish
      agent.whenIdle = () => new Promise((resolve) => { finish = resolve })
      const before = run.telegram.calls.length
      run.telegram.push({ message_thread_id: THREAD, text })
      await wait(250)
      const session = { id: SESSION }
      agent.emit('session/event', session, { type: 'turn/start', data: { turn } })
      agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'block-start', blockType: 'text' } } })
      agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'the answer' } } })
      await wait(100)
      agent.emit('session/event', session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
      finish()
      await wait(250)
      return run.telegram.calls.slice(before).filter((call) => call.method === 'sendMessage' || call.method === 'editMessageText').map((call) => call.body.text.replace(/\\(.)/gu, '$1').trim())
    }

    assert.deepEqual(await ask('first', 1), ['the answer'], 'no placeholder, no edits: the finished answer')
    drafts = true
    assert.ok((await ask('second', 2)).includes('⏳ Generating…'), 'a chat the extension allows drafts in works as before')
  } finally {
    run.stop()
  }
})

test('an extension adds commands to the menu, /help and the dispatcher', async () => {
  const run = await start({}, bound)
  try {
    run.host.makeAgent(SESSION, '/tmp/default-workspace')
    const calls = []
    run.host.provided.telegramTopics.extend({
      name: 'hello',
      commands: [{ command: 'hello', description: { en: 'Say hello', ru: 'Привет' }, run: async (args, context) => { calls.push(args); await context.reply(`hello ${args.join(' ')} in ${context.chatId}`) } }],
    })
    await wait(1200)
    const menu = run.telegram.calls.filter((call) => call.method === 'setMyCommands').at(-1)
    assert.deepEqual(menu.body.commands.at(-1), { command: 'hello', description: 'Say hello' })

    run.telegram.push({ message_thread_id: THREAD, text: '/hello big world' })
    await wait(300)
    assert.deepEqual(calls, [['big', 'world']])
    assert.equal(messages(run).at(-1).body.text, 'hello big world in 100')

    run.telegram.push({ message_thread_id: THREAD, text: '/help' })
    await wait(300)
    assert.match(messages(run).at(-1).body.text, /\/goal, \/hello\./u)
  } finally {
    run.stop()
  }
})

test('an extension goes when the plugin that added it unloads', async () => {
  const run = await start({}, bound)
  try {
    const agent = run.host.makeAgent(SESSION, '/tmp/default-workspace')
    // The other plugin's own effects, as the Host runs them when it unloads.
    const effects = []
    effects.push(run.host.provided.telegramTopics.extend({
      name: 'sealed',
      inbound: (message) => ({ message: { ...message, text: `${message.text}!` } }),
      outbound: (request) => ({ ...request, payload: { ...request.payload, text: 'changed' } }),
      commands: [{ command: 'hello', description: 'Say hello', run: () => {} }],
    }))
    await wait(1200)
    assert.equal(run.telegram.calls.filter((call) => call.method === 'setMyCommands').at(-1).body.commands.at(-1).command, 'hello')

    for (const remove of effects) remove()
    await wait(1200)
    assert.ok(run.telegram.calls.filter((call) => call.method === 'setMyCommands').at(-1).body.commands.every((entry) => entry.command !== 'hello'), 'the menu is published again without it')

    run.telegram.push({ message_thread_id: THREAD, text: 'after' })
    await wait(300)
    assert.equal(lastPrompt(agent), 'after', 'no inbound transform')
    run.telegram.push({ message_thread_id: THREAD, text: '/hello' })
    await wait(300)
    assert.match(messages(run).at(-1).body.text, /^Unknown command/u)
    await run.host.provided.telegramTopics.send(THREAD, 'as written')
    assert.equal(messages(run).at(-1).body.text.replace(/\\(.)/gu, '$1').trim(), 'as written', 'no outbound transform')
  } finally {
    run.stop()
  }
})

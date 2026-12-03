/**
 * Extensions other plugins add to the bridge with `telegramTopics.extend()`.
 * An extension may see every incoming message first, rewrite or refuse every
 * Bot API call that goes into a chat, keep live drafts out of a chat, and add
 * slash commands. The bridge calls them in the order they were added.
 */

const COMMAND_NAME = /^[a-z0-9_]{1,32}$/u

/**
 * @param options - `builtIn`: the bridge's own command names, which an
 *   extension can't take; `onChange()` after an extension is added or
 *   removed; `onError(scope, error)` for a failing `liveDrafts`.
 */
export function createExtensions({ builtIn = [], onChange = () => {}, onError = () => {} } = {}) {
  const added = []
  const reserved = new Set(builtIn)

  function check(extension) {
    if (extension === null || typeof extension !== 'object') throw new TypeError('an extension is an object')
    if (typeof extension.name !== 'string' || extension.name.length === 0) throw new TypeError('an extension needs a name')
    for (const key of ['inbound', 'outbound', 'liveDrafts']) {
      if (extension[key] !== undefined && typeof extension[key] !== 'function') throw new TypeError(`${extension.name}: ${key} must be a function`)
    }
    const taken = new Set([...reserved, ...added.flatMap((other) => (other.commands ?? []).map((entry) => entry.command))])
    for (const entry of extension.commands ?? []) {
      if (!COMMAND_NAME.test(entry?.command ?? '') || typeof entry.run !== 'function') throw new TypeError(`${extension.name}: a command needs a name of a-z, 0-9 and _ and a run function`)
      if (taken.has(entry.command)) throw new Error(`${extension.name}: /${entry.command} is taken`)
      taken.add(entry.command)
    }
  }

  return {
    /**
     * Add an extension.
     * @returns the function that removes it again.
     */
    add(extension) {
      check(extension)
      const entry = { ...extension, commands: [...(extension.commands ?? [])] }
      added.push(entry)
      onChange()
      return () => {
        const index = added.indexOf(entry)
        if (index < 0) return
        added.splice(index, 1)
        onChange()
      }
    },

    get inbound() {
      return added.some((extension) => extension.inbound !== undefined)
    },

    get outbound() {
      return added.some((extension) => extension.outbound !== undefined)
    },

    /**
     * An incoming message through every inbound transform.
     * @returns null when an extension took the message; otherwise
     *   `{ message, marker, files }`: the message as the bridge should handle
     *   it, the extensions' marker lines (one string, or undefined) and the
     *   bytes of file ids they made up.
     */
    async receive(message, context) {
      let current = message
      const markers = []
      const files = new Map()
      for (const extension of [...added]) {
        if (extension.inbound === undefined) continue
        const result = await extension.inbound(current, context)
        if (result === null) return null
        if (result === undefined) continue
        if (result.message !== undefined) current = result.message
        if (typeof result.marker === 'string' && result.marker.length > 0) markers.push(result.marker)
        for (const [fileId, data] of Object.entries(result.files ?? {})) files.set(fileId, data)
      }
      return { message: current, marker: markers.length > 0 ? markers.join('\n') : undefined, files }
    },

    /**
     * A Bot API request through every outbound transform. A transform that
     * throws refuses the request, and nothing is sent.
     * @param request - `{ method, payload, file }`.
     * @returns the request to send, the same object when nothing changed it.
     */
    async send(request, context) {
      let current = request
      for (const extension of [...added]) {
        if (extension.outbound === undefined) continue
        const result = await extension.outbound(current, context)
        if (result !== undefined) current = result
      }
      return current
    },

    /** Whether the chat shows live drafts; an extension that fails to answer counts as no. */
    liveDrafts(chatId) {
      return added.every((extension) => {
        if (extension.liveDrafts === undefined) return true
        try {
          return extension.liveDrafts(chatId) !== false
        } catch (error) {
          onError(extension.name, error)
          return false
        }
      })
    },

    /** Every extension command: `{ command, description, run }`. */
    commands() {
      return added.flatMap((extension) => extension.commands)
    },

    /** The extension command for `/name`, if there is one. */
    command(name) {
      return this.commands().find((entry) => `/${entry.command}` === name)
    },
  }
}

/**
 * A command's description in the bot's language: a string, or an object with
 * one per language code (`en` is the fallback).
 */
export function describeCommand(entry, language) {
  const description = entry.description
  if (typeof description === 'string') return description
  return String(description?.[language] ?? description?.en ?? entry.command)
}

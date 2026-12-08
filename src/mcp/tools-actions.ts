import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { MessageRow } from '../db.js'
import { asWAContent, messageKeyOf } from '../wa/media.js'
import { ToolError, UNTRUSTED, wrap, writeGuarded, type ToolContext } from './tools-common.js'

/** An edit is refused once this many seconds have passed since the message was sent. */
const EDIT_WINDOW_S = 15 * 60
/** The longest reaction text accepted. One emoji with its modifiers fits in it. */
const MAX_EMOJI_CHARS = 16

const CHAT_HELP = 'phone number with country code, or an exact group jid (<digits>@g.us); names are not accepted'

/**
 * The message a write refers to. It is found under every alias of the target chat (a message can be stored
 * under the LID of the chat), and a deleted one is refused. Its from_me, chat and sender come from the database.
 */
function targetMessage(ctx: ToolContext, jid: string, messageId: string): MessageRow {
  const row = ctx.store.getMessage(ctx.store.aliases(jid), messageId)
  if (!row) throw new ToolError('message not found in this chat')
  if (row.deleted) throw new ToolError('message was deleted')
  return row
}

/** Exactly one emoji, or "" to remove the reaction. */
function emojiOf(text: string): string {
  if (text === '') return ''
  const graphemes = [...new Intl.Segmenter().segment(text)]
  const pictographic = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u
  if (text.length > MAX_EMOJI_CHARS || graphemes.length !== 1 || !pictographic.test(text)) {
    throw new ToolError('emoji must be exactly one emoji, or "" to remove the reaction')
  }
  return text
}

/** Message and chat actions on one message that already exists: react, edit and delete. */
export function registerActionTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'react',
    {
      description: `Reacts to ONE message of ONE chat with ONE emoji. An empty emoji removes your reaction. The message is found by its id inside that chat. LOCKED: works only if the owner enabled sending (ALLOW_SEND) and the chat is on the allowlist; rate limited, same quota as send_message. ${UNTRUSTED}`,
      inputSchema: {
        chat: z.string().min(1).max(200).describe(CHAT_HELP),
        message_id: z.string().min(1).max(200),
        emoji: z.string().max(MAX_EMOJI_CHARS).describe('one emoji, or "" to remove your reaction'),
      },
    },
    wrap(async (a: { chat: string; message_id: string; emoji: string }) => {
      const jid = ctx.guard.checkWrite(a.chat, { kind: 'reaction' })
      const emoji = emojiOf(a.emoji)
      const row = targetMessage(ctx, jid, a.message_id)
      await writeGuarded(ctx, { target: jid, kind: 'reaction', content: asWAContent({ react: { text: emoji, key: messageKeyOf(row) } }) })
      return { reacted: true, to: jid, message_id: row.id, emoji }
    }),
  )

  server.registerTool(
    'edit_message',
    {
      description: `Replaces the text of ONE message that you sent, up to 15 minutes after it was sent. Only your own text messages can be edited. LOCKED: works only if the owner enabled sending (ALLOW_SEND) and the chat is on the allowlist; rate limited, same quota as send_message. ${UNTRUSTED}`,
      inputSchema: {
        chat: z.string().min(1).max(200).describe(CHAT_HELP),
        message_id: z.string().min(1).max(200),
        text: z.string().describe('the new text; at most 4096 characters'),
      },
    },
    wrap(async (a: { chat: string; message_id: string; text: string }) => {
      const jid = ctx.guard.checkWrite(a.chat, { kind: 'edit', text: a.text })
      const row = targetMessage(ctx, jid, a.message_id)
      if (!row.from_me) throw new ToolError('only your own messages can be edited')
      if (row.type !== 'text') throw new ToolError('only text messages can be edited')
      if (Math.floor(Date.now() / 1000) - row.ts > EDIT_WINDOW_S) throw new ToolError('a message can be edited only up to 15 minutes after it was sent')
      await writeGuarded(ctx, { target: jid, kind: 'edit', text: a.text, content: asWAContent({ text: a.text, edit: messageKeyOf(row) }) })
      return { edited: true, to: jid, message_id: row.id }
    }),
  )

  server.registerTool(
    'delete_message',
    {
      description: `Deletes for everyone ONE message that you sent. Only your own messages can be deleted. LOCKED: works only if the owner enabled sending (ALLOW_SEND) and the chat is on the allowlist; rate limited, same quota as send_message. ${UNTRUSTED}`,
      inputSchema: {
        chat: z.string().min(1).max(200).describe(CHAT_HELP),
        message_id: z.string().min(1).max(200),
      },
    },
    wrap(async (a: { chat: string; message_id: string }) => {
      const jid = ctx.guard.checkWrite(a.chat, { kind: 'delete' })
      const row = targetMessage(ctx, jid, a.message_id)
      if (!row.from_me) throw new ToolError('only your own messages can be deleted')
      await writeGuarded(ctx, { target: jid, kind: 'delete', content: asWAContent({ delete: messageKeyOf(row) }) })
      return { deleted: true, to: jid, message_id: row.id }
    }),
  )
}

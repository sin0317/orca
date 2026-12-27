// What a Telegram group message is to automations: its refs, who and where, and the owner's membership.
import { botTelegramBots, type Bot } from '#shared/bot-types'
import { normalizeTelegramUsername } from '#shared/connector-bot-telegram-contract'
import type { LocalChatActionRuntime } from '../local-connectors/chat-actions'
import type { LocalTriggerRef, LocalTriggerRole } from '../local-connectors/message-trigger-refs'
import {
  startHeardMessageRuns,
  type LocalMessageTriggers
} from '../local-connectors/message-triggers'
import {
  formatTelegramChatRef,
  formatTelegramMessageRef,
  formatTelegramWorkspaceRef,
  parseTelegramRef,
  resolveTelegramHost,
  type TelegramActionHost
} from './telegram-action-refs'
import {
  displayNameOf,
  getRealReply,
  isBotAddressed,
  telegramGroupBinding,
  type TelegramBotRef
} from './telegram-addressing'
import { TelegramApiError, type TelegramMessage } from './telegram-api-types'
import type { TelegramBotApiClient } from './telegram-bot-api'
import { hasTelegramAttachments } from './telegram-media'
import type { TelegramStateStore } from './telegram-state-store'

/** A group message the bot was not asked with, from someone who isn't a bot. */
export type TelegramUnaskedMessage = {
  botRef: TelegramBotRef
  bot: Bot
  message: TelegramMessage
  text: string
  /** The forum topic it is in; General and plain groups have none. */
  topicId: number | undefined
  bound: { conversationId: string; rootMessageId?: number } | null
}

/** A topic by its first message, whose id is the topic's. */
const topicRef = (botId: string, chatId: number, topicId: number): string =>
  formatTelegramMessageRef(botId, chatId, topicId, topicId)

async function isGroupMember(
  client: TelegramBotApiClient,
  chatId: number,
  userId: string
): Promise<boolean> {
  try {
    const member = await client.getChatMember(chatId, Number(userId))
    return member.status === 'restricted'
      ? member.is_member === true
      : member.status !== 'left' && member.status !== 'kicked'
  } catch (error) {
    // Telegram answers 400 for someone who was never there; anything else is tried again.
    if (error instanceof TelegramApiError && error.httpStatus === 400) {
      return false
    }
    throw error
  }
}

export async function startTelegramMessageRuns(
  deps: {
    triggers: LocalMessageTriggers
    client: TelegramBotApiClient
    stateStore: TelegramStateStore
    hasChat: (externalId: string) => boolean
    now: () => number
  },
  { botRef, bot, message, text, topicId, bound }: TelegramUnaskedMessage
): Promise<void> {
  const { telegramBotId: botId, botUsername, ownerUserId } = botRef
  const { chat, from, message_id: messageId } = message
  if (
    !from ||
    !ownerUserId ||
    // A channel's or an anonymous admin's post, not a person's.
    message.sender_chat ||
    isBotAddressed(message, botId, botUsername) ||
    (!text && !hasTelegramAttachments(message))
  ) {
    return
  }
  const reply = getRealReply(message)
  const root = bound ?? (reply ? { conversationId: '', rootMessageId: reply.message_id } : null)
  const { externalId, target, thread } = telegramGroupBinding(
    botId,
    bot.id,
    message,
    topicId,
    root,
    deps.now()
  )
  const rootId = target.rootMessageId ?? messageId
  const threadRef =
    topicId === undefined
      ? formatTelegramMessageRef(botId, chat.id, rootId)
      : topicRef(botId, chat.id, topicId)
  await startHeardMessageRuns(
    deps.triggers,
    bot,
    {
      source: 'telegram',
      placeRefs: [formatTelegramChatRef(botId, chat.id), formatTelegramWorkspaceRef(botId)],
      threadRefs: [threadRef],
      isReply: topicId !== undefined || Boolean(reply),
      authorId: String(from.id),
      authorRef: String(from.id),
      peopleRefs: '',
      key: `${chat.id}:${messageId}`,
      threadRef,
      messageRef: formatTelegramMessageRef(botId, chat.id, messageId, topicId),
      externalId,
      occurredAt: message.date * 1000,
      text
    },
    {
      ownerIsInGroup: async () =>
        String(from.id) === ownerUserId || (await isGroupMember(deps.client, chat.id, ownerUserId)),
      names: async () => ({
        actor: displayNameOf(from),
        ...(chat.title ? { place: chat.title } : {})
      }),
      threadHasChat: () => deps.hasChat(externalId),
      openThread: () =>
        void deps.stateStore
          .bindThread(botId, bound ? thread : { ...thread, openedByRun: true })
          .catch(() => undefined)
    }
  )
}

type Link = { id: string; client: TelegramBotApiClient }

function onlyMatch(found: readonly LocalTriggerRef[], written: string, none: string) {
  const unique = [...new Map(found.map((each) => [each.value, each])).values()]
  if (unique.length > 1) {
    const list = unique.map(({ value, name }) => `  ${value}  ${name ?? ''}`).join('\n')
    throw new Error(`"${written}" matches more than one in Telegram. Choose one:\n${list}`)
  }
  if (!unique[0]) {
    throw new Error(none)
  }
  return unique[0]
}

function personRef(host: TelegramActionHost, links: readonly Link[], written: string) {
  const handle = normalizeTelegramUsername(written).toLowerCase()
  const name = written.toLowerCase()
  const people = links.flatMap(({ id }) => host.stateStore.listPeople(id))
  return onlyMatch(
    people
      .filter(
        (p) =>
          p.userId === written ||
          (handle !== '' && p.username?.toLowerCase() === handle) ||
          p.name.toLowerCase() === name
      )
      .map((p) => ({ value: p.userId, name: p.name })),
    written,
    `No one the bot has seen in Telegram matches "${written}". They must write in a group it is in, or to it, first.`
  )
}

async function groupRef(host: TelegramActionHost, links: readonly Link[], written: string) {
  const groups = await Promise.all(
    links.flatMap(({ id, client }) =>
      host.stateStore.listGroupChats(id).map(async (chatId) => {
        const title = await client.getChat(chatId).then(
          (chat) => chat.title,
          () => undefined
        )
        return { value: formatTelegramChatRef(id, chatId), name: title }
      })
    )
  )
  return onlyMatch(
    groups.filter(({ name }) => name?.toLowerCase() === written.toLowerCase()),
    written,
    `No Telegram group the bot has seen is called "${written}". Add the bot to it, send a message there, then try again.`
  )
}

/** A group, thread or person of a rule, by name or ref, as its ref or user id. */
export async function telegramTriggerRef(
  runtime: LocalChatActionRuntime,
  bot: Bot,
  role: LocalTriggerRole,
  raw: string
): Promise<LocalTriggerRef> {
  const written = raw.trim()
  const host = await resolveTelegramHost(runtime)
  if (!host) {
    throw new Error("Telegram isn't running on this computer. Try again in a moment.")
  }
  const links = botTelegramBots(bot).flatMap(({ telegramBotId: id }): Link[] => {
    const client = host.getClient(id)
    return client && host.getCredential(id)?.botId === bot.id ? [{ id, client }] : []
  })
  if (role === 'person') {
    return personRef(host, links, written)
  }
  const ref = parseTelegramRef(written)
  if (!ref && role === 'place' && !written.startsWith('telegram:')) {
    return await groupRef(host, links, written)
  }
  const link = ref && links.find(({ id }) => id === ref.telegramBotId)
  if (ref && !link) {
    throw new Error(`"${written}" is in a Telegram connection this bot doesn't have.`)
  }
  if (link && ref.kind === 'workspace' && role === 'place') {
    return { value: written }
  }
  if (link && ref.kind !== 'workspace' && (ref.kind === 'chat') === (role === 'place')) {
    const chat = await link.client.getChat(ref.chatId).catch(() => {
      throw new Error(`Telegram can't find the group of "${written}", or the bot isn't in it.`)
    })
    return { value: canonicalRef(host, ref), ...(chat.title ? { name: chat.title } : {}) }
  }
  throw new Error(
    role === 'place'
      ? `in= takes a Telegram group by its name or ref (telegram:<bot>:<chat>), not "${written}".`
      : `subject= takes one message's ref (telegram:<bot>:<chat>:<message>), not "${written}".`
  )
}

function canonicalRef(
  host: TelegramActionHost,
  ref: Exclude<NonNullable<ReturnType<typeof parseTelegramRef>>, { kind: 'workspace' }>
): string {
  const { telegramBotId, chatId } = ref
  if (ref.kind === 'chat') {
    return formatTelegramChatRef(telegramBotId, chatId)
  }
  if (ref.threadId !== undefined) {
    return topicRef(telegramBotId, chatId, ref.threadId)
  }
  const chain = host.stateStore.findThreadByReply(telegramBotId, chatId, ref.messageId)
  return formatTelegramMessageRef(telegramBotId, chatId, chain?.rootMessageId ?? ref.messageId)
}

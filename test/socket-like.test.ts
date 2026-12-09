import { describe, expect, it } from 'vitest'
import type { SocketLike } from '../src/wa/connection.js'
import { ALICE_PN, FakeSocket, GROUP } from './fakes.js'

describe('SocketLike optional calls', () => {
  it('types groupParticipantsUpdate with the four actions only', () => {
    const sock: SocketLike = new FakeSocket()
    const add = () => sock.groupParticipantsUpdate?.(GROUP, [ALICE_PN], 'add')
    // @ts-expect-error 'kick' is not a group action
    const kick = () => sock.groupParticipantsUpdate?.(GROUP, [ALICE_PN], 'kick')
    expect(typeof add).toBe('function')
    expect(typeof kick).toBe('function')
  })

  it('the fake records an optional call with its arguments', () => {
    const fake = new FakeSocket()
    const sock: SocketLike = fake
    sock.groupParticipantsUpdate?.(GROUP, [ALICE_PN], 'add')
    expect(fake.optionalCalls).toEqual([{ method: 'groupParticipantsUpdate', args: [GROUP, [ALICE_PN], 'add'] }])
  })

  it('the fake records sendMessage with its jid, content and options', async () => {
    const fake = new FakeSocket()
    await fake.sendMessage(ALICE_PN, { text: 'oi' }, { quoted: 'msg-1' })
    expect(fake.sendCalls).toEqual([{ jid: ALICE_PN, content: { text: 'oi' }, options: { quoted: 'msg-1' } }])
  })
})

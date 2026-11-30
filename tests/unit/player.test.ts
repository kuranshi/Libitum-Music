import { platformDefaults, trackKey } from '../../src/shared/platforms'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { experienceDefaults } from '../../src/shared/preferences'
import { defaultPeq } from '../../src/shared/peq'
import { MusicError } from '../../src/shared/errors'
import { Player } from '../../src/main/player'
import { normalizeTrack } from '../../src/main/normalize'
import type { Mpv } from '../../src/main/mpv'
import type { Settings, Track } from '../../src/shared/types'
class FakeMpv extends EventEmitter {
  running = true
  path = ''
  commands: unknown[][] = []
  async start() {}
  async stop() { this.running = false }
  async command(command: unknown[]):Promise<any> {
    this.commands.push(command)
    if (command[0] === 'get_property' && command[1] === 'audio-device-list') return [{ name: 'auto', description: 'Default' }, { name: 'pulse/headphones', description: 'Headphones' }]
    if (command[0] === 'get_property' && command[1] === 'path') return this.path
    if (command[0] === 'loadfile') this.path = String(command[1])
  }
}
const track = (id: number) => normalizeTrack({ id, name: `Song ${id}`, dt: 60000 })
const settings: Settings = { ...experienceDefaults(), ...platformDefaults(), quality: 'exhigh', downloadQuality: 'exhigh', downloadDirectory: '/tmp', deviceId: 'auto', volume: 60, theme: 'system', mpvPath: 'mpv' }
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
describe('player state transitions', () => {
  it('replaces only its own PEQ filter and rolls back failed changes without losing playback state',async()=>{
    const mpv=new FakeMpv();let filters:any[]=[{name:'format',label:'other'}],fail=false
    const original=mpv.command.bind(mpv)
    mpv.command=async command=>{
      if(command[0]==='get_property'&&command[1]==='af')return structuredClone(filters)
      if(command[0]==='set_property'&&command[1]==='af'){if(fail){fail=false;throw new Error('filter rejected')}filters=structuredClone(command[2] as any[]);return}
      return original(command)
    }
    const save=vi.fn(),player=new Player(mpv as unknown as Mpv,{call:async()=>({})} as any,settings,()=>{},()=>{},save)
    player.restore({queue:[track(1)],index:0,position:12,repeat:'list'})
    const preset=defaultPeq();preset.enabled=true;preset.bands[0].gain=-3
    await player.applyPeq(preset);preset.preamp=-4;await player.applyPeq(preset)
    expect(filters.filter(f=>f.label==='libitum_peq')).toHaveLength(1);expect(filters[0].label).toBe('other')
    const good=structuredClone(filters);fail=true;preset.preamp=-8
    await expect(player.applyPeq(preset)).rejects.toThrow('filter rejected')
    expect(filters).toEqual(good);expect(save).toHaveBeenCalledTimes(2);expect(player.state.position).toBe(12);expect(player.state.status).toBe('paused')
  })
  it('ignores a slow stream resolution after the user selects another song', async () => {
    let resolveFirst: (value: any) => void = () => {}
    const backend = { call: vi.fn((method: string, args: any) => args.id === '1' ? new Promise(resolve => { resolveFirst = resolve }) : Promise.resolve({ url: 'https://example.com/2', quality: 'exhigh' })) }
    const mpv = new FakeMpv(), player = new Player(mpv as unknown as Mpv, backend as any, settings, () => {}, () => {}, () => {})
    const first = player.play([track(1)])
    await flush()
    await player.play([track(2)])
    resolveFirst({ url: 'https://example.com/1', quality: 'exhigh' }); await first
    expect(mpv.path).toBe('https://example.com/2'); expect(player.state.queue[player.state.index].id).toBe('2')
  })
  it('preserves progress and pause state on quality changes', async () => {
    const mpv = new FakeMpv(), backend = { call: vi.fn(async (_method, args) => ({ url: `https://example.com/${args.quality}`, quality: args.quality })) }
    const player = new Player(mpv as unknown as Mpv, backend as any, settings, () => {}, () => {}, () => {})
    await player.play([track(1)]); mpv.emit('event', { event: 'file-loaded' }); await flush()
    await player.seek(23); await player.toggle(); expect(player.state.status).toBe('paused')
    await player.quality('lossless'); mpv.emit('event', { event: 'file-loaded' }); await flush()
    expect(mpv.commands).toContainEqual(['seek', 23, 'absolute+exact']); expect(player.state.status).toBe('paused')
  })
  it('keeps downgraded quality in audio metadata without a duplicate notice and preserves trial warnings',async()=>{
    const mpv=new FakeMpv(),backend={call:vi.fn(async()=>({url:'https://example.com/audio',quality:'standard',bitrate:128000,trial:false}))}
    const player=new Player(mpv as unknown as Mpv,backend as any,{...settings,quality:'lossless'},()=>{},()=>{},()=>{})
    await player.play([track(1)])
    expect(player.state.actualQuality).toBe('standard');expect(player.state.bitrate).toBe(128000);expect(player.state.requestedQuality).toBe('lossless');expect(player.state.notice).toBeNull()
    backend.call.mockResolvedValue({url:'https://example.com/audio',quality:'standard',bitrate:128000,trial:true})
    await player.play([track(2)])
    expect(player.state.trial).toBe(true);expect(player.state.notice).toContain('试听片段')
  })
  it('pauses on a disconnected pinned device and exposes a useful notice', async () => {
    const mpv = new FakeMpv(), player = new Player(mpv as unknown as Mpv, { call: async () => ({}) } as any, { ...settings, deviceId: 'pulse/headphones' }, () => {}, () => {}, () => {})
    player.restore({ queue: [track(1)], index: 0, position: 10, repeat: 'list' })
    mpv.emit('event', { event: 'property-change', name: 'audio-device-list', data: [{ name: 'auto' }] }); await flush()
    expect(mpv.commands).toContainEqual(['set_property', 'pause', true]); expect(player.state.notice).toContain('已断开'); expect(player.state.position).toBe(10)
  })
  it('stops after an unavailable batch instead of recursing forever', async () => {
    const mpv = new FakeMpv(), backend = { call: vi.fn(async () => { throw Object.assign(new Error('not available'), { name: 'MusicError' }) }) }
    const { MusicError } = await import('../../src/shared/errors')
    backend.call.mockImplementation(async () => { throw new MusicError('UNAVAILABLE', '歌曲不可用') })
    const player = new Player(mpv as unknown as Mpv, backend as any, settings, () => {}, () => {}, () => {})
    await player.play([track(1), track(2), track(3)])
    expect(player.state.status).toBe('error'); expect(backend.call).toHaveBeenCalledTimes(3)
  })
  it('does not restart a late recommendation response after logout stops playback', async () => {
    let finish: (tracks: any[]) => void = () => {}
    const mpv = new FakeMpv(), backend = { call: () => new Promise(resolve => { finish = resolve }) }
    const player = new Player(mpv as unknown as Mpv, backend as any, settings, () => {}, () => {}, () => {})
    const pending = player.radio({ provider: 'netease', mode: 'EXPLORE' })
    await player.stop(); finish([track(1)]); await pending
    expect(player.state.queue).toHaveLength(0); expect(player.state.radio).toBeNull()
  })
  it('clears account state immediately and discards a pending resolution after reset', async () => {
    let finishStream!: (value: unknown) => void, finishStop!: () => void
    const backend = { call: vi.fn(() => new Promise(resolve => { finishStream = resolve })) }
    const mpv = new FakeMpv(), original = mpv.command.bind(mpv)
    mpv.command = async command => command[0] === 'stop' ? new Promise<void>(resolve => { finishStop = resolve }) : original(command)
    const player = new Player(mpv as unknown as Mpv, backend as any, settings, () => {}, () => {}, () => {})
    const pending = player.play([track(1)]); await flush()
    const reset = player.reset()
    expect(player.snapshot()).toMatchObject({ queue: [], index: -1, status: 'idle', position: 0, duration: 0, actualQuality: '', bitrate: 0, trial: false, notice: null })
    finishStream({ url: 'https://example.com/old', quality: 'exhigh' }); await pending
    expect(mpv.commands.some(command => command[0] === 'loadfile')).toBe(false)
    mpv.emit('event', { event: 'property-change', name: 'duration', data: 600 }); await flush()
    expect(player.state.duration).toBe(0)
    finishStop(); await reset
  })
  it('restores a mixed queue and resolves the next same-ID song on its own platform', async () => {
    const qq: Track = { ...track(1), provider: 'qq' }, mpv = new FakeMpv()
    const backend = { call: vi.fn(async (_method: string, args: any) => ({ url: `https://example.com/${args.provider}`, quality: 'exhigh' })) }
    const player = new Player(mpv as unknown as Mpv, backend as any, settings, () => {}, () => {}, () => {})
    player.restore({ queue: [track(1), qq], index: 0, position: 12, repeat: 'list' })
    expect(player.state.queue).toHaveLength(2); expect(player.state.status).toBe('paused')
    await player.next()
    expect(backend.call).toHaveBeenCalledWith('resolve', { id: '1', provider: 'qq', quality: 'exhigh' })
    expect(mpv.path).toBe('https://example.com/qq')
    await player.play([track(2)], 0, true)
    expect(player.state.queue.map(song => song.provider)).toEqual(['netease', 'qq', 'netease'])
  })
  it('does not treat an unavailable NetEase ID as the same failed QQ ID', async () => {
    const mpv = new FakeMpv(), qq: Track = { ...track(1), provider: 'qq' }
    const backend = { call: vi.fn(async (_method: string, args: any) => {
      if (args.provider === 'netease') throw new (await import('../../src/shared/errors')).MusicError('UNAVAILABLE', 'missing')
      return { url: 'https://example.com/qq', quality: 'exhigh' }
    }) }
    const player = new Player(mpv as unknown as Mpv, backend as any, settings, () => {}, () => {}, () => {})
    await player.play([track(1), qq])
    expect(player.state.index).toBe(1); expect(mpv.path).toBe('https://example.com/qq')
  })
  it('removes only the disabled platform and keeps another platform playing', async () => {
    const mpv = new FakeMpv(), qq: Track = { ...track(1), provider: 'qq' }
    const player = new Player(mpv as unknown as Mpv, { call: async () => ({ url: 'https://example.com/net', quality: 'exhigh' }) } as any, settings, () => {}, () => {}, () => {})
    await player.play([track(1), qq]); mpv.emit('event', { event: 'file-loaded' }); await flush()
    await player.removeProvider('qq')
    expect(player.state.status).toBe('playing'); expect(player.state.queue).toHaveLength(1)
    await player.play([qq], 0, true)
    await player.removeProvider('netease')
    expect(player.state.status).toBe('idle'); expect(player.state.queue.map(song => song.provider)).toEqual(['qq'])
    expect(mpv.commands).toContainEqual(['stop'])
  })
  it('routes equal song IDs by platform and ignores the old platform stream after reset', async () => {
    let finishOld!: (value: unknown) => void
    const backend = { call: vi.fn((_method: string, args: any) => args.provider === 'netease' ? new Promise(resolve => { finishOld = resolve }) : Promise.resolve({ url: 'https://example.com/qq-1', quality: 'exhigh' })) }
    const mpv = new FakeMpv(), player = new Player(mpv as unknown as Mpv, backend as any, settings, () => {}, () => {}, () => {})
    const pending = player.play([track(1)]); await flush(); await player.reset()
    await player.play([{ ...track(1), provider: 'qq' }])
    finishOld({ url: 'https://example.com/netease-1', quality: 'exhigh' }); await pending
    expect(backend.call).toHaveBeenCalledWith('resolve', { id: '1', provider: 'qq', quality: 'exhigh' })
    expect(mpv.path).toBe('https://example.com/qq-1')
  })
  it('never resumes an old file-loaded handler after the account reset', async () => {
    let finishPath!: (value: string) => void
    const mpv = new FakeMpv(), original = mpv.command.bind(mpv)
    const player = new Player(mpv as unknown as Mpv, { call: async () => ({ url: 'https://example.com/old', quality: 'exhigh' }) } as any, settings, () => {}, () => {}, () => {})
    await player.play([track(1)])
    mpv.command = async command => command[0] === 'get_property' && command[1] === 'path' ? new Promise<string>(resolve => { finishPath = resolve }) : original(command)
    mpv.emit('event', { event: 'file-loaded' }); await flush(); await player.reset()
    finishPath('https://example.com/old'); await flush()
    expect(mpv.commands).not.toContainEqual(['set_property', 'pause', false]); expect(player.state.status).toBe('idle')
  })
  it('scopes listening reports to the track platform before clearing an account queue', async () => {
    const mpv = new FakeMpv(), backend = { call: vi.fn(async () => ({ url: 'https://example.com/qq', quality: 'exhigh' })) }
    const player = new Player(mpv as unknown as Mpv, backend as any, settings, () => {}, () => {}, () => {})
    await player.play([{ ...track(1), provider: 'qq' }]); mpv.emit('event', { event: 'file-loaded' }); await flush()
    for (let seconds = 1; seconds <= 11; seconds++) mpv.emit('event', { event: 'property-change', name: 'time-pos', data: seconds })
    await player.reset()
    expect(backend.call).toHaveBeenCalledWith('scrobble', { id: '1', provider: 'qq', seconds: 11 })
  })
  it('does not skip a new platform song when an old dislike request finishes', async () => {
    let finishDislike!: () => void
    const backend = { call: vi.fn((method: string, args: any) => {
      if (method === 'radio') return Promise.resolve([track(1), track(2)])
      if (method === 'dislike') return new Promise<void>(resolve => { finishDislike = resolve })
      return Promise.resolve({ url: `https://example.com/${args.provider}-${args.id}`, quality: 'exhigh' })
    }) }
    const mpv = new FakeMpv(), player = new Player(mpv as unknown as Mpv, backend as any, settings, () => {}, () => {}, () => {})
    await player.radio({ provider: 'netease', mode: 'FM' })
    const pending = player.dislike(); await flush(); await player.reset()
    await player.play([{ ...track(1), provider: 'qq' }])
    finishDislike(); await pending
    expect(backend.call).toHaveBeenCalledWith('dislike', { id: '1', provider: 'netease' })
    expect(backend.call.mock.calls.filter(([method, args]) => method === 'resolve' && args.provider === 'qq')).toHaveLength(1)
  })
})

describe('shuffle rounds', () => {
  beforeEach(() => { vi.spyOn(Math, 'random').mockReturnValue(0) })
  afterEach(() => { vi.restoreAllMocks() })

  function setup(unavailable: string[] = []) {
    const mpv = new FakeMpv()
    const call = vi.fn(async (_method, args) => {
      const key = trackKey(args)
      if (unavailable.includes(key)) throw new MusicError('UNAVAILABLE', '歌曲不可用')
      return { url: `https://example.com/${key}`, quality: 'exhigh' }
    })
    const player = new Player(mpv as unknown as Mpv, { call } as any, settings, () => {}, () => {}, () => {})
    const current = () => trackKey(player.state.queue[player.state.index])
    return { player, mpv, call, current }
  }

  it('shares each round between natural end and Next, deduplicating only within the same platform', async () => {
    const { player, mpv, current } = setup()
    const qq = { ...track(2), provider: 'qq' } as const
    await player.play([track(1), track(2), track(2), qq, track(3)], 1)
    player.repeat('shuffle')
    const rounds: string[] = [current()]
    try {
      for (let step = 1; step < 8; step++) {
        mpv.emit('event', { event: 'file-loaded' }); await flush()
        if (step % 2) { mpv.emit('event', { event: 'end-file', reason: 'eof' }); await flush() }
        else await player.next()
        rounds.push(current())
      }
      const distinct = ['netease:1', 'netease:2', 'netease:3', 'qq:2']
      expect(rounds.slice(0, 4).sort()).toEqual(distinct)
      expect(rounds.slice(4, 8).sort()).toEqual(distinct)
      expect(rounds[4]).not.toBe(rounds[3])
    } finally { await player.dispose() }
  })

  it('preserves the current round when selecting from the same queue, appending, or removing entries', async () => {
    const { player, current } = setup()
    player.repeat('shuffle')
    await player.play([track(1), track(2), track(3), track(4)])
    await player.next()
    expect(current()).toBe('netease:2')
    await player.play([...player.state.queue], 2)
    await player.remove(2)
    expect(current()).toBe('netease:4')
    await player.play([track(2), track(5)], 0, true)
    await player.remove(0)
    await player.previous()
    expect(current()).toBe('netease:2')
    await player.next()
    expect(current()).toBe('netease:5')
    await player.play([track(2), track(5), track(6)], 1)
    await player.next()
    expect(current()).toBe('netease:2')
  })

  it('restores played songs by identity even if a platform has been filtered out of the saved queue', async () => {
    const { player } = setup()
    player.repeat('shuffle')
    const qq = { ...track(2), provider: 'qq' } as const
    await player.play([qq, track(1), track(2), track(3)])
    await player.next()
    await player.next()
    const saved = JSON.parse(JSON.stringify(player.saved()))
    const restored = setup()
    restored.player.restore({ ...saved, queue: saved.queue.slice(1), index: saved.index - 1 })
    await restored.player.next()
    expect(restored.current()).toBe('netease:3')

    // Older saves only have the current index and should still seed a valid round.
    restored.player.restore({ queue: [track(1), track(2), track(3)], index: 0, position: 12, repeat: 'shuffle' })
    await restored.player.next()
    expect(restored.current()).toBe('netease:2')
  })

  it('skips unavailable songs in the same round and stops if every candidate fails', async () => {
    const { player, call, current } = setup(['netease:2', 'netease:4'])
    player.repeat('shuffle')
    await player.play([track(1), track(2), track(3), track(4)], 3)
    expect(current()).toBe('netease:1')
    await player.next()
    expect(current()).toBe('netease:3')
    expect(call.mock.calls.map(([, args]) => args.id)).toEqual(['4', '1', '2', '3'])

    const failing = setup(['netease:1', 'netease:2'])
    failing.player.repeat('shuffle')
    await failing.player.play([track(1), track(2), track(2)])
    expect(failing.player.state.status).toBe('error')
    expect(failing.call.mock.calls.map(([, args]) => args.id)).toEqual(['1', '2'])
  })

  it('keeps a single distinct song playable across rounds', async () => {
    const { player, current } = setup()
    player.repeat('shuffle')
    await player.play([track(1), track(1)], 1)
    await player.next()
    expect(current()).toBe('netease:1')
    expect(player.state.status).toBe('loading')
  })
})

describe('authoritative playback progress recovery',()=>{
  it('reads actual mpv time if position notifications stop and never advances a paused clock',async()=>{
    vi.useFakeTimers()
    const mpv=new FakeMpv(),original=mpv.command.bind(mpv);let position=2
    mpv.command=async command=>command[0]==='get_property'&&command[1]==='time-pos'?position:original(command)
    const emit=vi.fn(),player=new Player(mpv as unknown as Mpv,{call:async()=>({url:'https://example.com/audio',quality:'exhigh'})} as any,settings,emit,()=>{},()=>{})
    try{
      await player.play([track(1)]);mpv.emit('event',{event:'file-loaded'});await flush()
      mpv.emit('event',{event:'property-change',name:'time-pos',data:2});await flush()
      position=5;await vi.advanceTimersByTimeAsync(1100);expect(player.state.position).toBe(5)
      await player.toggle();position=9;await vi.advanceTimersByTimeAsync(1500);expect(player.state.position).toBe(5)
    }finally{await player.dispose();vi.useRealTimers()}
  })
  it('discards a late clock read after a seek',async()=>{
    vi.useFakeTimers()
    const mpv=new FakeMpv(),original=mpv.command.bind(mpv);let finish!:(value:number)=>void
    mpv.command=async command=>command[0]==='get_property'&&command[1]==='time-pos'?new Promise<number>(resolve=>{finish=resolve}):original(command)
    const player=new Player(mpv as unknown as Mpv,{call:async()=>({url:'https://example.com/audio',quality:'exhigh'})} as any,settings,()=>{},()=>{},()=>{})
    try{
      await player.play([track(1)]);mpv.emit('event',{event:'file-loaded'});await flush()
      await vi.advanceTimersByTimeAsync(1000);await player.seek(23);finish(3);await flush();expect(player.state.position).toBe(23)
    }finally{await player.dispose();vi.useRealTimers()}
  })
})

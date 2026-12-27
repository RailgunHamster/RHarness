import { describe, expect, it } from 'vitest'
import type { NativeSession } from '../src/app/federation-types.ts'
import { sessionComparator, type SessionSort } from '../src/client/session-sort.ts'

const s = (id: string, fields: Partial<NativeSession> = {}): NativeSession => ({ id, title:id, running:false, ...fields })
const ids = (key: SessionSort, list: NativeSession[]) => [...list].sort(sessionComparator(key,true)).map(x => x.id)

describe('session ordering', () => {
  it('uses natural numeric order for names including blank titles with an ID fallback', () => {
    const list = [s('10',{title:'会话 10'}), s('2',{title:'会话 2'}), s('会话 1',{title:' '})]
    expect(ids('titleAsc',list)).toEqual(['会话 1','2','10'])
    expect(ids('titleDesc',list)).toEqual(['10','2','会话 1'])
  })

  it('orders Windows and Unix project names across drives, missing directories last', () => {
    const list = [s('p10',{cwd:'C:\\work\\proj10\\'}),s('empty',{cwd:''}),s('p2',{cwd:'/home/u/proj2/'}),s('p1',{cwd:'/srv/proj1'})]
    expect(ids('projectAsc',list)).toEqual(['p1','p2','p10','empty'])
    expect(ids('projectDesc',list)).toEqual(['p10','p2','p1','empty'])
  })

  it('orders dates both ways without treating missing dates as the oldest', () => {
    const list = [s('new',{updatedAt:30,createdAt:1}),s('none'),s('old',{updatedAt:10,createdAt:2})]
    expect(ids('updatedAsc',list)).toEqual(['old','new','none'])
    expect(ids('updatedDesc',list)).toEqual(['new','old','none'])
    expect(ids('createdAsc',list)).toEqual(['new','old','none'])
    expect(ids('createdDesc',list)).toEqual(['old','new','none'])
  })

  it('separates device, runtime, running state and default order', () => {
    const list = [s('a',{deviceName:'设备10',runtime:'codex'}),s('b',{deviceName:'设备2',runtime:'dsh',running:true})]
    for (const key of ['deviceAsc','runtimeDesc','runningFirst'] as const) expect(ids(key,list)).toEqual(['b','a'])
    for (const key of ['deviceDesc','runtimeAsc','default'] as const) expect(ids(key,list)).toEqual(['a','b'])
  })
})

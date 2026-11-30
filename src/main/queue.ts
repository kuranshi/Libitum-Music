import type { RepeatMode } from '../shared/types'
export function nextIndex(index: number, length: number, repeat: Exclude<RepeatMode, 'shuffle'>, ended: boolean): number {
  if (!length) return -1
  if (repeat === 'one' && ended) return index
  return (index + 1) % length
}

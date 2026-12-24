/**
 * #1602: how far the cost a document states may lie from an article's average cost before a person is told of it: more
 * than this many times it, or less than one part in as many. A misread price is most often ten times off.
 */
export const COST_JUMP = 2

export function isCostJump(cost: number, average: number): boolean {
  if (!(cost > 0) || !(average > 0)) return false
  return cost > average * COST_JUMP + 1e-9 || cost * COST_JUMP < average - 1e-9
}

/**
 * Which run speaks for a mission. Usually the latest one. When two agents did the same work and one result was kept
 * (a compare its owner decided, or a race), it is the kept run: the latest one may be the result that was turned down.
 * A kept run is final, because keeping it completes the mission and nothing runs after that.
 */
export const speaksFirst = (runs = "runs"): string => `${runs}.outcome IS 'winner' DESC, ${runs}.started_at DESC, ${runs}.rowid DESC`;

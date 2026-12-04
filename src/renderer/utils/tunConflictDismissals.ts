/**
 * Apps whose TUN conflict notice the user hid. The notice stays hidden while
 * everything it would list is in here, and returns once something new is in
 * TUN's way. Kept in the window's storage, like the theme and the language.
 */
export const TUN_CONFLICT_DISMISSALS_KEY = 'tunConflictsDismissed';

/** Oldest ids go first; a handful of products is the realistic case. */
const MAX_REMEMBERED = 64;

export function readDismissedConflicts(): ReadonlySet<string> {
  try {
    const parsed: unknown = JSON.parse(
      localStorage.getItem(TUN_CONFLICT_DISMISSALS_KEY) ?? '[]',
    );
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((id): id is string => typeof id === 'string')
        : [],
    );
  } catch {
    return new Set();
  }
}

export function rememberDismissedConflicts(
  previous: ReadonlySet<string>,
  ids: readonly string[],
): ReadonlySet<string> {
  const next = [...previous].filter((id) => !ids.includes(id));
  next.push(...ids);
  const kept = next.slice(-MAX_REMEMBERED);
  try {
    localStorage.setItem(TUN_CONFLICT_DISMISSALS_KEY, JSON.stringify(kept));
  } catch {
    // Storage can be unavailable; the notice then stays hidden for this window.
  }
  return new Set(kept);
}

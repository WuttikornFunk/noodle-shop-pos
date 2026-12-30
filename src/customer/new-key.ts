let seq = 0

/** The key of a new cart line. */
export function newKey(): string {
  try {
    return crypto.randomUUID()
  } catch {
    seq += 1
    return `l${Date.now().toString(36)}${seq}`
  }
}

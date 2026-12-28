/**
 * `run` one at a time: asked for while it runs, it runs once more after that, for all who asked meanwhile. Where
 * a run fails and another follows, that one answers for it too.
 */
export function oneByOne(run: () => Promise<boolean>): () => Promise<boolean> {
  let running: Promise<boolean> | null = null
  let next: Promise<boolean> | null = null
  const start = (): Promise<boolean> => {
    next = null
    running = run().finally(() => { running = null })
    return running.then(ok => ok || (next ?? false))
  }
  return () => (running ? (next ??= running.then(start)) : start())
}

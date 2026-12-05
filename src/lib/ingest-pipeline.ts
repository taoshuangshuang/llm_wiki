/** 匹配写入与后置审阅共享执行位，页面草稿使用独立执行位。 */
let generationTail = Promise.resolve()
let tail: Promise<void> = Promise.resolve()
let active: symbol | undefined
let pauseGate: Promise<void> | undefined
let resume: (() => void) | undefined

/** 暂停阻止所有入口认领下一个执行单元，恢复沿用原有串行顺序。 */
export function setIngestPipelinePaused(paused: boolean): void {
  if (paused && !pauseGate) pauseGate = new Promise<void>((resolve) => { resume = resolve })
  if (!paused) { resume?.(); resume = undefined; pauseGate = undefined }
}

export async function withIngestPipeline<T>(operation: (lease: symbol) => Promise<T>, signal?: AbortSignal, lease?: symbol): Promise<T> {
  signal?.throwIfAborted()
  if (lease && lease === active) return operation(lease)
  const previous = tail
  let release!: () => void
  tail = new Promise<void>((resolve) => { release = resolve })
  await previous
  try {
    while (pauseGate) await pauseGate
    signal?.throwIfAborted()
    active = Symbol("ingest-pipeline")
    return await operation(active)
  } finally {
    active = undefined
    release()
  }
}

export async function withIngestGeneration<T>(operation: () => Promise<T>, signal?: AbortSignal, finishingWrite = false): Promise<T> {
  signal?.throwIfAborted()
  while (pauseGate && !finishingWrite) await pauseGate
  const previous = generationTail
  let release!: () => void
  generationTail = new Promise<void>((resolve) => { release = resolve })
  await previous
  try {
    signal?.throwIfAborted()
    return await operation()
  } finally {
    release()
  }
}

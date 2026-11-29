/// <reference lib="webworker" />
// Speech recognition off the main thread. Whisper inference is seconds to
// minutes of solid compute; on the page it froze scrolling, the scrubber and
// every click. Here it only costs a core. Models stay cached in this worker
// for the life of the tab, so a second run skips the load.
import { pipeline, env } from '@huggingface/transformers'

env.allowLocalModels = false

type Asr = Awaited<ReturnType<typeof pipeline>>
const models = new Map<string, Promise<Asr>>()

export type AsrRequest =
  | { id: number; type: 'load'; model: string }
  | { id: number; type: 'run'; model: string; samples: Float32Array; language: string }
export type AsrReply =
  | { id: number; type: 'progress'; pct: number | null }
  | { id: number; type: 'loaded'; cached: boolean }
  | { id: number; type: 'result'; result: unknown }
  | { id: number; type: 'error'; message: string }

const post = (m: AsrReply) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m)

// One download per model, however many requests wait on it. A run that was
// cancelled and started again (switch off and on, Try again, a new language
// and back) joins the download already in flight: every waiting request hears
// the progress, a late one gets the latest figure at once, and the figure
// never goes back.
type Loading = { ids: Set<number>; pct: number | null }
const loads = new Map<string, Loading>()

function load(id: number, model: string): Promise<Asr> {
  const known = models.get(model)
  if (known) {
    const l = loads.get(model)
    if (l) { l.ids.add(id); if (l.pct != null) post({ id, type: 'progress', pct: l.pct }) }
    return known
  }
  const l: Loading = { ids: new Set([id]), pct: null }
  const p = pipeline('automatic-speech-recognition', model, {
    dtype: 'fp32',
    // 'progress_total' sums every weight file with sizes known up front, so
    // the figure tracks the real download (per-file 'progress' events only
    // learn a file's size when it starts, which jumped to 99% on the small
    // config files and stalled there)
    progress_callback: (e: any) => {
      if (e.status !== 'progress_total' || !e.total) return
      const pct = Math.max(l.pct ?? 0, Math.min(99, Math.floor(e.progress)))
      if (pct === l.pct) return
      l.pct = pct
      l.ids.forEach((i) => post({ id: i, type: 'progress', pct }))
    },
  }) as Promise<Asr>
  loads.set(model, l)
  p.then(() => loads.delete(model), () => { loads.delete(model); models.delete(model) }) // a failed download can be retried
  models.set(model, p)
  return p
}

self.onmessage = async (e: MessageEvent<AsrRequest>) => {
  const m = e.data
  try {
    if (m.type === 'load') {
      const cached = models.has(m.model) && !loads.has(m.model)
      await load(m.id, m.model)
      post({ id: m.id, type: 'loaded', cached })
    } else {
      const asr = await load(m.id, m.model)
      const result = await (asr as any)(m.samples, {
        task: 'transcribe', language: m.language,
        chunk_length_s: 30, stride_length_s: 5, return_timestamps: true,
      })
      post({ id: m.id, type: 'result', result })
    }
  } catch (err) {
    post({ id: m.id, type: 'error', message: err instanceof Error ? err.message : String(err) })
  }
}

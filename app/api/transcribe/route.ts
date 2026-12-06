import { NextResponse, type NextRequest } from 'next/server'

import { MAX_GLOSSARY, parseGlossary } from '@/app/api/projects/route'
import { authErrorResponse, requireOrgContext } from '@/lib/auth/session'
import { billMedia, logUsage } from '@/lib/db/billing'
import { getMedia } from '@/lib/db/media'
import { checkAllowance, paywallResponse } from '@/lib/entitlement'
import { costUsd } from '@/lib/pricing'
import { StorageNotConfiguredError, presign } from '@/lib/storage/r2'
import {
  compileVariants,
  cuesFromWords,
  keyterms,
  qcFor,
  readSettings,
  reflowText,
  type TimedWord,
} from '@/lib/subtitles'

export const maxDuration = 300

const ENDPOINT = 'https://api.elevenlabs.io/v1/speech-to-text'

/**
 * Scribe v2. Checked against v1 on the same audio: v1 heard the product name
 * as "Capccio", v2 got it right. Proper nouns are the first thing a production
 * company checks in a transcript.
 */
const MODEL = 'scribe_v2'

/** Long enough for the provider to fetch a large object and start working. */
const READ_WINDOW = 15 * 60

/** Scribe charges 20% over the base rate for a request that carries keyterms. */
const KEYTERM_SURCHARGE = 1.2

/**
 * Transcribe an object that is already in the bucket.
 *
 * The caller names an upload rather than sending one, and the provider is given
 * a signed URL and fetches it itself, so the audio travels from R2 to
 * ElevenLabs without passing through this function.
 *
 * Scribe returns words rather than segments, which is the reason for choosing
 * it. A recogniser's own segments are chosen for transcription and routinely
 * run to a whole paragraph; per-word timings let the cue boundaries be decided
 * by subtitling rules instead, and with diarisation on, split whenever the
 * speaker changes. See lib/subtitles/cues.ts.
 */
export async function POST(req: NextRequest) {
  let ctx
  try {
    ctx = await requireOrgContext()
  } catch (err) {
    return authErrorResponse(err)
  }

  const body = await req.json().catch(() => null)

  const mediaId = typeof body?.mediaId === 'string' ? body.mediaId : ''
  if (!mediaId) {
    return NextResponse.json({ error: 'mediaId is required' }, { status: 400 })
  }

  const language = typeof body?.language === 'string' ? body.language : ''
  const sequenceId = typeof body?.sequenceId === 'string' && body.sequenceId ? body.sequenceId : null
  // What the cues are cut to, and whether they are for viewers who cannot hear.
  const settings = readSettings(body)

  // The project's terms, its client's and the organisation's, as the editor
  // holds them, unsaved edits included — the same list the translation is
  // sent. It steers what Scribe hears, and its variants respell what Scribe
  // still gets wrong.
  const glossary = parseGlossary(body?.glossary, MAX_GLOSSARY * 3)
  if (!glossary) {
    return NextResponse.json({ error: 'glossary is malformed' }, { status: 400 })
  }
  const terms = keyterms(glossary)

  const key = process.env.ELEVENLABS_API_KEY
  if (!key) {
    return NextResponse.json({ error: 'Transcription is not configured' }, { status: 500 })
  }

  // Scoped by organisation, so an id belonging to somebody else is simply not
  // found. This lookup is the whole access check for the object behind it.
  const media = await getMedia(ctx.orgId, mediaId)
  if (!media) {
    return NextResponse.json({ error: 'Upload not found' }, { status: 404 })
  }

  const allowance = await checkAllowance(ctx.orgId, 'transcribe')
  if (!allowance.allowed) return paywallResponse(allowance)

  let readUrl: string
  try {
    readUrl = presign('GET', media.storage_key, { expiresIn: READ_WINDOW })
  } catch (err) {
    if (err instanceof StorageNotConfiguredError) {
      return NextResponse.json({ error: err.message }, { status: err.status })
    }
    throw err
  }

  const form = new FormData()
  form.append('cloud_storage_url', readUrl)
  form.append('model_id', MODEL)
  // The point of this provider: without it, two people talking share a cue.
  form.append('diarize', 'true')
  form.append('timestamps_granularity', 'word')
  // The sounds a deaf viewer needs written, "(risas)", "(música)"; off for everyone else.
  form.append('tag_audio_events', settings.sdh ? 'true' : 'false')
  if (language) form.append('language_code', language)
  // A list in multipart is the field repeated, once per term.
  for (const term of terms) form.append('keyterms', term)

  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'xi-api-key': key },
    body: form,
  })

  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    return NextResponse.json(
      { error: err?.detail?.message ?? err?.detail ?? `HTTP ${res.status}` },
      { status: res.status },
    )
  }

  const data = await res.json()

  // Their copy goes as soon as ours exists: on our plan ElevenLabs keeps every
  // transcript until it is told otherwise, and the privacy policy says it does not.
  await forgetTranscript(key, data?.transcription_id)

  // Scribe interleaves spacing and audio-event entries with the words; only
  // the words carry text worth showing — and, for SDH, the events. An event
  // belongs to whoever was speaking, so it does not break their cue in two.
  let voice: string | null = null
  const words: TimedWord[] = (Array.isArray(data?.words) ? data.words : [])
    .filter((w: { type?: string }) => w?.type === 'word' || (settings.sdh && w?.type === 'audio_event'))
    .map((w: { type: string; text: string; start: number; end: number; speaker_id?: string }) => {
      if (w.type === 'word') voice = w.speaker_id ?? null
      return { text: w.text, start: w.start, end: w.end, speakerId: w.type === 'word' ? voice : voice ?? w.speaker_id ?? null }
    })

  // Respelled after the cues are cut, and reflowed where the text changed: the
  // right spelling is rarely the same length as the wrong one.
  const qc = qcFor(settings)
  const respell = compileVariants(glossary)
  // Each cue remembers what was written for it here, so the hand corrections
  // that follow can be told apart — see lib/subtitles/corrections.ts.
  const segments = cuesFromWords(words, qc, undefined, settings.sdh ? n => `(HABLANTE ${n})` : undefined).map(cue => {
    const respelled = respell(cue.text)
    const text = respelled === cue.text ? cue.text : reflowText(respelled, qc.maxChars, qc.maxLines)
    return { ...cue, text, machine: text }
  })

  // Billed by audio duration, which Scribe does not report. The last word ends
  // where the speech does, and silence at the tail is not worth charging for.
  const seconds = Math.round(words.at(-1)?.end ?? 0)

  // Charged here, against the upload, because this is the first moment anybody
  // knows how long the material runs — and the last moment before it becomes
  // subtitles that can be translated into any number of languages for free.
  await billMedia(ctx.orgId, mediaId, seconds)

  await logUsage({
    orgId: ctx.orgId,
    userId: ctx.userId,
    sequenceId,
    kind: 'transcribe',
    model: MODEL,
    unitsIn: seconds,
    // The surcharge is ours, not the customer's: their minutes are the audio's.
    costUsd: costUsd(MODEL, { unitsIn: terms.length ? seconds * KEYTERM_SURCHARGE : seconds }),
  })

  return NextResponse.json({
    segments,
    language: data?.language_code ?? null,
    text: respell(data?.text ?? ''),
  })
}

/**
 * Delete ElevenLabs' stored copy of a transcript.
 *
 * Best effort: the customer already has their subtitles, and failing the job
 * over the provider's copy would charge them a retry for nothing. A failure is
 * logged loudly instead, because it is a broken promise rather than a glitch.
 */
async function forgetTranscript(key: string, id: unknown): Promise<void> {
  if (typeof id !== 'string' || !id) {
    console.error('transcribe: ElevenLabs returned no transcription_id; its copy was not deleted')
    return
  }
  const res = await fetch(`${ENDPOINT}/transcripts/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { 'xi-api-key': key },
  }).catch(err => {
    console.error(`transcribe: could not delete ElevenLabs transcript ${id}`, err)
    return null
  })
  if (res && !res.ok) console.error(`transcribe: ElevenLabs kept transcript ${id} (HTTP ${res.status})`)
}

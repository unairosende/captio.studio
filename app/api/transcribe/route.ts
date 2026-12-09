import { NextResponse, type NextRequest } from 'next/server'

import { MAX_GLOSSARY, parseGlossary } from '@/app/api/projects/route'
import { authErrorResponse, requireOrgContext } from '@/lib/auth/session'
import { billMedia, logUsage, releaseHold } from '@/lib/db/billing'
import { getMedia } from '@/lib/db/media'
import { paywallResponse, reserveTranscription } from '@/lib/entitlement'
import { costUsd } from '@/lib/pricing'
import { StorageNotConfiguredError, presign } from '@/lib/storage/r2'
import { alignText } from '@/lib/subtitles/align'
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

/**
 * How long Scribe may take, in milliseconds. Short of maxDuration, so the
 * function is still alive to give the held minutes back and say so; killed by
 * Vercel instead, it would leave ElevenLabs paid and nothing recorded.
 */
const SCRIBE_TIMEOUT = 270_000

/** Scribe charges 20% over the base rate for a request that carries keyterms. */
const KEYTERM_SURCHARGE = 1.2

/** A transcript to align: an hour of speech is some sixty thousand characters. */
const MAX_TEXT_CHARS = 200_000

/**
 * How much of a text has to be the very words heard for it to be the speech
 * in writing: measured against the shorter of the two, so a transcript of a
 * whole interview still counts against the cut of it. A text in another
 * language shares names and numbers with the speech and little else.
 */
const MIN_AGREEMENT = 0.3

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

  // A transcript the customer already has: the cues are cut from its words,
  // timed by what Scribe hears (lib/subtitles/align.ts).
  const text = typeof body?.text === 'string' && body.text.trim() ? body.text : null
  if (text && text.length > MAX_TEXT_CHARS) {
    return NextResponse.json({ error: 'El texto es demasiado largo para alinearlo de una vez.' }, { status: 400 })
  }

  // The project's terms, its client's and the organisation's, as the editor
  // holds them, unsaved edits included, and the names the project learned
  // from its corrections. It steers what Scribe hears, and its variants
  // respell what Scribe still gets wrong.
  const glossary = parseGlossary(body?.glossary, MAX_GLOSSARY * 4)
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

  // Checked and held in one step, against the length the upload declared, so
  // jobs started together cannot all pass on the same minute (see holdMedia).
  const { allowance, holdId } = await reserveTranscription(ctx.orgId, mediaId, Number(media.duration_seconds ?? 0))
  if (!allowance.allowed) return paywallResponse(allowance)

  let charged = false
  try {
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

    let res: Response
    try {
      res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'xi-api-key': key },
        body: form,
        signal: AbortSignal.timeout(SCRIBE_TIMEOUT),
      })
    } catch (err) {
      if ((err as Error).name !== 'TimeoutError') throw err
      return NextResponse.json(
        { error: 'La transcripción ha tardado demasiado y se ha cancelado. No se ha cobrado nada: vuelve a intentarlo.' },
        { status: 504 },
      )
    }

    if (!res.ok) {
      const err = await res.json().catch(() => ({}))
      return NextResponse.json(
        { error: err?.detail?.message ?? err?.detail ?? `HTTP ${res.status}` },
        { status: res.status },
      )
    }

    const data = await res.json()

    try {
      // Scribe interleaves spacing and audio-event entries with the words; only
      // the words carry text worth showing — and, for SDH, the events. An event
      // belongs to whoever was speaking, so it does not break their cue in two.
      let voice: string | null = null
      const entries: { type: string; text: string; start: number; end: number; speaker_id?: string }[] = (Array.isArray(data?.words) ? data.words : [])
        .filter((w: { type?: string }) => w?.type === 'word' || (settings.sdh && w?.type === 'audio_event'))
      const words: TimedWord[] = entries
        .map(w => {
          if (w.type === 'word') voice = w.speaker_id ?? null
          return { text: w.text, start: w.start, end: w.end, speakerId: w.type === 'word' ? voice : voice ?? w.speaker_id ?? null }
        })

      // Respelled after the cues are cut, and reflowed where the text changed: the
      // right spelling is rarely the same length as the wrong one.
      const qc = qcFor(settings)
      const respell = compileVariants(glossary)
      const speaker = settings.sdh ? (n: number) => `(HABLANTE ${n})` : undefined

      // The customer's text, when it is what was said: it is theirs and goes on
      // screen as written, glossary or not. When it is not — another language,
      // another text — what was heard is still worth the minutes, and the
      // editor decides what to do with the text.
      const spoken = words.filter((_, i) => entries[i].type === 'word')
      const given = text ? alignText(text, spoken) : null
      const aligned = given && given.matched >= Math.min(given.total, words.length) * MIN_AGREEMENT ? given : null

      // Each cue remembers what was written for it here, so the hand corrections
      // that follow can be told apart — see lib/subtitles/corrections.ts.
      const segments = aligned
        ? cuesFromWords(aligned.words, qc, undefined, speaker).map(cue => ({ ...cue, machine: cue.text }))
        : cuesFromWords(words, qc, undefined, speaker).map(cue => {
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
      //
      // ElevenLabs is already paid, so a failure here is logged, not raised: an
      // error would send the customer to retry, and we would pay a second time.
      try {
        await billMedia(ctx.orgId, mediaId, seconds, holdId)
        charged = true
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
      } catch (err) {
        console.error(`transcribe: ${seconds}s of media ${mediaId} for org ${ctx.orgId} not ${charged ? 'logged' : 'charged'}`, err)
      }

      return NextResponse.json({
        segments,
        language: data?.language_code ?? null,
        text: respell(data?.text ?? ''),
        // Only when a text came: null when it is not what was said.
        ...(given ? { aligned: aligned ? { unheard: aligned.unheard } : null } : {}),
        // The words themselves, timed, for an editor carrying a finished
        // track over to this cut (lib/subtitles/recut.ts).
        ...(body?.words === true ? { words: spoken.map(w => ({ text: w.text, start: w.start, end: w.end })) } : {}),
      })
    } finally {
      // Their copy goes once ours exists and is paid for — after the charge, so
      // a slow DELETE cannot cost the job its billing. On our plan ElevenLabs
      // keeps every transcript until told otherwise; the privacy policy says it does not.
      await forgetTranscript(key, data?.transcription_id)
    }
  } finally {
    // Whatever went wrong, nobody pays for a transcript they did not get.
    // Best effort: a hold that cannot be deleted lapses on its own.
    if (holdId && !charged) {
      await releaseHold(ctx.orgId, holdId).catch(err => console.error(`transcribe: could not release hold ${holdId}`, err))
    }
  }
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
    signal: AbortSignal.timeout(10_000),
  }).catch(err => {
    console.error(`transcribe: could not delete ElevenLabs transcript ${id}`, err)
    return null
  })
  if (res && !res.ok) console.error(`transcribe: ElevenLabs kept transcript ${id} (HTTP ${res.status})`)
}

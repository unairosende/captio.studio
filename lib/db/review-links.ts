import { randomBytes } from 'node:crypto'

import { REVIEW_LINK_EXPIRY_SECONDS, REVIEW_LINK_REUSE_MIN_SECONDS } from '../auth/expiry.ts'
import { isUuid, query, queryOne, requireOrg } from './client.ts'
import { UnknownProjectError } from './sequences.ts'

/**
 * Review links and the guests who arrive through them.
 *
 * A link is a credential for one project — or for one sequence in it, when
 * `sequence_id` is set — held by a client who has no account.
 * Everything in this file is scoped by organisation like the rest of lib/db,
 * with one exception that is the whole point: `getLinkByToken` starts from the
 * token and *produces* the org_id — the same way `listOrganizationIds` starts
 * from nothing — and every query after it is scoped by what it returned.
 */

export interface ReviewLinkRow {
  id: string
  org_id: string
  project_id: string
  /** Set: the link opens this sequence of the project and nothing else. */
  sequence_id: string | null
  token: string
  label: string | null
  can_edit: boolean
  created_by: string | null
  created_at: string
  expires_at: string
  revoked_at: string | null
}

export interface ReviewGuestRow {
  id: string
  org_id: string
  link_id: string
  name: string
  /** Null once the link has stopped working; see forgetExpiredGuests. */
  email: string | null
  created_at: string
  last_seen_at: string
}

/** A link as the project page lists it: with the people who have used it. */
export type ReviewLinkSummary = ReviewLinkRow & {
  guests: Pick<ReviewGuestRow, 'name' | 'email' | 'last_seen_at'>[]
}

/** URL-safe and unguessable; 192 bits is more than any session cookie carries. */
const newToken = () => randomBytes(24).toString('base64url')

export async function createLink(
  orgId: string,
  input: {
    projectId: string
    sequenceId?: string | null
    label?: string | null
    canEdit?: boolean
    createdBy?: string | null
  },
): Promise<ReviewLinkRow> {
  const sequenceId = input.sequenceId ?? null
  if (sequenceId !== null && !isUuid(sequenceId)) throw new UnknownProjectError()
  const rows = await query<ReviewLinkRow>(
    `insert into review_links (org_id, project_id, sequence_id, token, label, can_edit, created_by, expires_at)
     select $1, $2, $3::uuid, $4, $5, $6, $7, now() + make_interval(secs => $8)
      where exists (select 1 from projects where id = $2 and org_id = $1)
        and ($3::uuid is null or exists (
              select 1 from sequences where id = $3::uuid and org_id = $1 and project_id = $2))
     returning *`,
    [
      requireOrg(orgId),
      input.projectId,
      sequenceId,
      newToken(),
      input.label?.trim() || null,
      input.canEdit ?? true,
      input.createdBy ?? null,
      REVIEW_LINK_EXPIRY_SECONDS,
    ],
  )
  // The tenancy check is the `where exists` inside the INSERT, as in
  // createSequence: the foreign keys would accept another organisation's
  // project, or a sequence from another project than the one the link names.
  if (!rows[0]) throw new UnknownProjectError()
  return rows[0]
}

export async function listLinks(orgId: string, projectId: string): Promise<ReviewLinkSummary[]> {
  return query<ReviewLinkSummary>(
    `select l.*,
            coalesce(
              jsonb_agg(
                jsonb_build_object('name', g.name, 'email', g.email, 'last_seen_at', g.last_seen_at)
                order by g.last_seen_at desc
              ) filter (where g.id is not null),
              '[]'::jsonb
            ) as guests
       from review_links l
       left join review_guests g on g.link_id = l.id and g.org_id = l.org_id
      where l.org_id = $1 and l.project_id = $2
      group by l.id
      order by l.created_at desc`,
    [requireOrg(orgId), projectId],
  )
}

/**
 * The sequence a link opens, or null for one that opens the whole project;
 * undefined when there is no such live link. Who may revoke it depends on which.
 */
export async function linkScope(orgId: string, projectId: string, id: string): Promise<string | null | undefined> {
  if (!isUuid(id) || !isUuid(projectId)) return undefined
  const row = await queryOne<{ sequence_id: string | null }>(
    `select sequence_id from review_links where org_id = $1 and project_id = $2 and id = $3 and revoked_at is null`,
    [requireOrg(orgId), projectId, id],
  )
  return row ? row.sequence_id : undefined
}

/** Revoke rather than delete: the comments made through it keep their provenance. */
export async function revokeLink(orgId: string, projectId: string, id: string): Promise<boolean> {
  const rows = await query<{ id: string }>(
    `update review_links set revoked_at = now()
      where org_id = $1 and project_id = $2 and id = $3 and revoked_at is null
      returning id`,
    [requireOrg(orgId), projectId, id],
  )
  return rows.length > 0
}

/**
 * The link a token names, if it is still good.
 *
 * Deliberately unscoped: the token is the only thing the caller has, and the
 * organisation is what this lookup is for. Revoked and expired links resolve to
 * nothing, so callers never need to re-check either.
 */
export async function getLinkByToken(token: string): Promise<ReviewLinkRow | null> {
  if (!token || typeof token !== 'string' || token.length > 64) return null
  return queryOne<ReviewLinkRow>(
    `select * from review_links where token = $1 and revoked_at is null and expires_at > now()`,
    [token],
  )
}

/**
 * Whether a link opens a sequence: it sits inside the link's project and, for a
 * link made for one sequence, it is that one. Every guest read and write passes
 * through here (lib/auth/actor.ts and the page under /r/[token]/[sequenceId]).
 */
export async function sequenceInLink(
  link: Pick<ReviewLinkRow, 'org_id' | 'project_id' | 'sequence_id'>,
  sequenceId: string,
): Promise<boolean> {
  if (!isUuid(sequenceId)) return false
  if (link.sequence_id && link.sequence_id !== sequenceId) return false
  const rows = await query<{ id: string }>(
    `select id from sequences where org_id = $1 and id = $2 and project_id = $3`,
    [requireOrg(link.org_id), sequenceId, link.project_id],
  )
  return rows.length > 0
}

/**
 * The review link of one sequence: the last one made for it, while it has
 * REVIEW_LINK_REUSE_MIN_DAYS left, or a new one. Reusing keeps one guest list
 * and one address per sequence instead of a new link for every «Enviar al
 * portal» or every time the editor asks for one. `purpose` heads the label the
 * project page lists it by.
 */
export async function linkForSequence(
  orgId: string,
  sequenceId: string,
  createdBy: string | null,
  purpose = 'Portal',
): Promise<ReviewLinkRow> {
  if (!isUuid(sequenceId)) throw new UnknownProjectError()
  const sequence = await queryOne<{ project_id: string; name: string }>(
    `select project_id, name from sequences where org_id = $1 and id = $2`,
    [requireOrg(orgId), sequenceId],
  )
  if (!sequence) throw new UnknownProjectError()
  const live = await queryOne<ReviewLinkRow>(
    `select * from review_links
      where org_id = $1 and project_id = $2 and sequence_id = $3
        and revoked_at is null and expires_at > now() + make_interval(secs => $4)
      order by expires_at desc
      limit 1`,
    [orgId, sequence.project_id, sequenceId, REVIEW_LINK_REUSE_MIN_SECONDS],
  )
  return live ?? createLink(orgId, {
    projectId: sequence.project_id,
    sequenceId,
    // The project page lists it among the others: say what it is for.
    label: `${purpose} · ${sequence.name}`.slice(0, 80),
    createdBy,
  })
}

/**
 * A guest by their address on one link: the row made now, or the one the
 * address already has, and `created` to say which. An address already signing
 * here is no proof of owning it — anyone holding the link can type it — so the
 * route mails its owner rather than handing the row over, and its name is left
 * as it was for the same reason.
 */
export async function registerGuest(
  orgId: string,
  linkId: string,
  input: { name: string; email: string },
): Promise<{ guest: ReviewGuestRow; created: boolean }> {
  const [{ created, ...guest }] = await query<ReviewGuestRow & { created: boolean }>(
    // The update changes nothing; it is there so the existing row comes back.
    // xmax is 0 only on a row this statement inserted.
    `insert into review_guests (org_id, link_id, name, email)
     values ($1, $2, $3, $4)
     on conflict (link_id, email) do update set email = excluded.email
     returning *, (xmax = 0) as created`,
    [requireOrg(orgId), linkId, input.name.trim(), input.email.trim().toLowerCase()],
  )
  return { guest, created }
}

export async function getGuest(
  orgId: string,
  linkId: string,
  id: string,
): Promise<ReviewGuestRow | null> {
  if (!isUuid(id)) return null
  return queryOne<ReviewGuestRow>(
    `select * from review_guests where org_id = $1 and link_id = $2 and id = $3`,
    [requireOrg(orgId), linkId, id],
  )
}

export async function touchGuest(orgId: string, id: string): Promise<void> {
  await query(`update review_guests set last_seen_at = now() where org_id = $1 and id = $2`, [
    requireOrg(orgId),
    id,
  ])
}

/**
 * Forget the address of everybody whose review link no longer works.
 *
 * The address serves two things, coming back as the same guest and hearing
 * about replies, and both need a live link (guestRecipients filters on it), so
 * once the link has expired or been revoked it is kept for nothing. The name
 * stays, beside the comments it signed. See migration 0017.
 */
export async function forgetExpiredGuests(orgId: string): Promise<number> {
  const rows = await query<{ id: string }>(
    `update review_guests g set email = null
       from review_links l
      where g.org_id = $1 and l.org_id = $1 and l.id = g.link_id
        and g.email is not null
        and (l.revoked_at is not null or l.expires_at <= now())
      returning g.id`,
    [requireOrg(orgId)],
  )
  return rows.length
}

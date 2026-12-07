import { betterAuth, type BetterAuthOptions } from 'better-auth'
import { APIError } from 'better-auth/api'
import { nextCookies } from 'better-auth/next-js'
import { organization } from 'better-auth/plugins/organization'

import { db } from '../db/client.ts'
import { firstMembershipForUser, soleOwnerships } from '../db/organizations.ts'
import {
  invitationEmail,
  resetPasswordEmail,
  sendMail,
  verificationEmail,
} from '../email/send.ts'
import { eraseOrganization } from '../erasure.ts'
import { INVITATION_EXPIRY_SECONDS, RESET_EXPIRY_SECONDS } from './expiry.ts'

/**
 * Authentication and organisations.
 *
 * Better Auth keeps its tables (user, session, account, verification,
 * organization, member, invitation) in our own Postgres rather than in a
 * vendor's. That is the whole point of choosing it: moving off Supabase later is
 * a pg_dump, not an auth migration with re-issued sessions and rehashed
 * passwords.
 */

const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000'

/**
 * Google is wired only when both halves of the credential exist.
 *
 * The credentials must come from a Google Cloud project owned by the business
 * that invoices customers. Passing a half-configured provider makes Better Auth
 * advertise a login button that fails on click, which is worse than not
 * offering it at all.
 */
const google =
  process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
    ? {
        google: {
          clientId: process.env.GOOGLE_CLIENT_ID,
          clientSecret: process.env.GOOGLE_CLIENT_SECRET,
        },
      }
    : {}

/**
 * Kept as a named object so `db/auth-schema.ts` can hand the exact same options
 * to Better Auth's schema generator. If the generator saw different options
 * from the running app, the migration it produced would not match the tables
 * the app expects.
 */
export const authOptions = {
  database: db(),
  secret: process.env.BETTER_AUTH_SECRET,
  baseURL: process.env.BETTER_AUTH_URL ?? appUrl,

  // Email and password stays on: requiring a Google account would lock out every
  // productora that runs on Microsoft, which is a lot of them.
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
    // Set rather than left to the default, so the number the email quotes is
    // the number the token actually obeys.
    resetPasswordTokenExpiresIn: RESET_EXPIRY_SECONDS,
    sendResetPassword: async ({ user, url }) => {
      await sendMail({ to: user.email, ...resetPasswordEmail(url) })
    },
  },

  emailVerification: {
    sendOnSignUp: true,
    autoSignInAfterVerification: true,
    sendVerificationEmail: async ({ user, url }) => {
      await sendMail({ to: user.email, ...verificationEmail(url) })
    },
  },

  socialProviders: google,

  /**
   * A person can delete their own account.
   *
   * Better Auth asks for the password, or for a session under a day old when
   * there is none (Google). The cascade takes the sessions, the linked accounts
   * and every membership; shared work stays with its organisation, and what the
   * person wrote there loses its author's name.
   *
   * An organisation they are the only owner of would be left with nobody able to
   * run it. Where they are alone in it, it is erased with them — media, Stripe
   * and all, as if they had deleted it first, which is what somebody leaving on
   * their own means. Where other people are in it, the deletion is refused until
   * they name another owner: that work is not only theirs to destroy.
   */
  user: {
    deleteUser: {
      enabled: true,
      beforeDelete: async user => {
        const owned = await soleOwnerships(user.id)
        const shared = owned.filter(o => o.members > 1)
        if (shared.length > 0) {
          throw new APIError('BAD_REQUEST', {
            code: 'SOLE_OWNER',
            message: `Only owner of: ${shared.map(o => o.name).join(', ')}`,
          })
        }
        for (const org of owned) await eraseOrganization(org.id)
      },
    },
  },

  /**
   * Every new session starts in the organisation the user belongs to.
   *
   * Without this, signing in a second time produces a session with no active
   * organisation: the membership is still there, but nothing points at it. The
   * app then refuses the editor and bounces to onboarding, which sees the
   * membership and bounces back — a loop with no exit, and one every returning
   * customer would meet rather than an unlucky few.
   *
   * `requireOrgContext` falls back to membership as well, so between them
   * neither a stale session nor a missed hook can produce that deadlock again.
   */
  databaseHooks: {
    session: {
      create: {
        before: async session => ({
          data: {
            ...session,
            activeOrganizationId:
              session.activeOrganizationId ??
              (await firstMembershipForUser(session.userId))?.organizationId ??
              null,
          },
        }),
      },
    },
  },

  plugins: [
    organization({
      // DELETE /api/organization is the only way out: it cancels the
      // subscription and empties the bucket first. Better Auth's own endpoint
      // would drop the rows and leave both.
      disableOrganizationDeletion: true,
      // A seat is a paid thing; the ceiling gets raised from the subscription,
      // not from a constant, once billing is wired.
      membershipLimit: 100,
      invitationExpiresIn: INVITATION_EXPIRY_SECONDS,
      /**
       * Say so when the message did not go out — in the log, which is as far as
       * it can travel from here.
       *
       * `sendMail` reports failure by returning false rather than throwing, so
       * a mail provider having a bad afternoon cannot undo an invitation that
       * is already in the database. That answer used to be discarded entirely.
       *
       * Throwing does not reach the browser: Better Auth runs this as a
       * background task, catches whatever comes out, and answers 200 to the
       * invite regardless — by design, since the invitation is already written
       * and the response is not waiting on an SMTP round trip. So this is a
       * line in the server log and nothing more, which is worth having and is
       * not worth mistaking for the whole fix.
       *
       * What the person clicking Invite actually gets is the accept link, in
       * the team panel, on every pending invitation — the one delivery route
       * that does not depend on a provider agreeing to send.
       *
       * The message carries no URL on purpose: an invitation link is a
       * credential, and a log is not a private place to keep one.
       */
      sendInvitationEmail: async data => {
        const acceptUrl = `${appUrl}/accept-invitation/${data.id}`
        const sent = await sendMail({
          to: data.email,
          ...invitationEmail({
            organizationName: data.organization.name,
            inviterName: data.inviter.user.name || data.inviter.user.email,
            acceptUrl,
          }),
        })
        if (!sent) throw new Error('INVITATION_EMAIL_FAILED')
      },
    }),

    // Must stay last: it rewrites Set-Cookie headers on the way out, so any
    // plugin registered after it would have its cookies dropped.
    nextCookies(),
  ],
  // `satisfies` rather than a type annotation: it restores the contextual types
  // the callbacks lost when these options moved out of the betterAuth() call,
  // while keeping the literal type that `auth.$Infer` is derived from.
} satisfies BetterAuthOptions

export const auth = betterAuth(authOptions)

export type Session = typeof auth.$Infer.Session

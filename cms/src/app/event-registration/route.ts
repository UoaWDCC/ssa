import crypto from 'node:crypto'

import configPromise from '@payload-config'
import { APIError, getPayload, type Payload } from 'payload'
import Stripe from 'stripe'

import { completePaidEventRegistration } from '../stripe/_lib/completePaidEventRegistration'
import {
  getRsvpQuestionsOrDefault,
  isOneOf,
  RSVP_GENDER_VALUES,
  RSVP_UNIVERSITY_YEAR_VALUES,
  type RsvpAnswerSnapshot,
  validateRsvpAnswers,
} from '../../lib/eventRegistrationQuestions'

function getSecret() {
  return process.env.GOOGLE_OAUTH_COOKIE_SECRET || process.env.AUTH_SECRET
}

function getWebUrl() {
  const candidates = [
    process.env.WEB_URL,
    process.env.NODE_ENV === 'production' ? null : 'http://localhost:3000',
  ]

  for (const candidate of candidates) {
    if (!candidate) continue

    try {
      const url = new URL(candidate)
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        return url.origin
      }
    } catch {
      continue
    }
  }

  return null
}

function secretsMatch(providedSecret?: string) {
  const expectedSecret = getSecret()
  if (!expectedSecret || !providedSecret) return false

  const incoming = Buffer.from(providedSecret)
  const expected = Buffer.from(expectedSecret)

  return incoming.length === expected.length && crypto.timingSafeEqual(incoming, expected)
}

function requiredText(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function parseId(value: unknown) {
  const id = typeof value === 'number' ? value : Number(value)
  return Number.isInteger(id) && id > 0 ? id : null
}

function isSuccessfulPayment(session: Stripe.Checkout.Session) {
  return session.payment_status === 'paid' || session.payment_status === 'no_payment_required'
}

// A member who backed out of Stripe still holds a pending registration. Settle it
// against Stripe before signing them up again: complete it if it was paid, otherwise
// release it. Returns a response when no new registration should be created.
async function settlePendingCheckout({
  payload,
  stripe,
  eventId,
  userId,
  webUrl,
}: {
  payload: Payload
  stripe: Stripe
  eventId: number
  userId: number
  webUrl: string
}): Promise<Response | null> {
  const {
    docs: [pending],
  } = await payload.find({
    collection: 'event-registrations',
    where: {
      and: [
        { event: { equals: eventId } },
        { user: { equals: userId } },
        { status: { equals: 'pending' } },
        { stripeCheckoutSessionId: { exists: true } },
      ],
    },
    limit: 1,
    depth: 0,
    overrideAccess: true,
  })
  if (!pending?.stripeCheckoutSessionId) return null

  let session = await stripe.checkout.sessions.retrieve(pending.stripeCheckoutSessionId)
  if (session.status === 'open') {
    try {
      // Expire before cancelling so the old checkout can no longer take a payment.
      session = await stripe.checkout.sessions.expire(session.id)
    } catch {
      // Expiry fails if the member paid in the meantime; re-check what happened.
      session = await stripe.checkout.sessions.retrieve(session.id)
    }
  }

  if (isSuccessfulPayment(session)) {
    // The webhook may complete the same session concurrently; completion is idempotent.
    const registration = await completePaidEventRegistration({ payload, session })
    return Response.json({
      checkoutUrl: `${webUrl}/events/rsvp/success?session_id=${session.id}`,
      registration,
    })
  }

  if (session.status !== 'expired') {
    return Response.json(
      { error: 'Your previous payment is still processing. Please try again shortly.' },
      { status: 409 },
    )
  }

  // Same guard as the expiry webhook: only a still-pending row is cancelled, and the
  // hook re-reads it under the event lock so a payment recorded first is kept.
  await payload.update({
    collection: 'event-registrations',
    where: { and: [{ id: { equals: pending.id } }, { status: { equals: 'pending' } }] },
    overrideAccess: true,
    context: { eventCheckoutExpired: true },
    data: { status: 'cancelled' },
  })
  return null
}

export async function GET(request: Request) {
  if (!secretsMatch(request.headers.get('x-ssa-internal-secret') ?? undefined)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const sessionId = new URL(request.url).searchParams.get('session_id')
  if (!sessionId) {
    return Response.json({ error: 'Missing session_id' }, { status: 400 })
  }

  const stripeSecretKey = process.env.STRIPE_SECRET_KEY
  if (!stripeSecretKey) {
    return Response.json({ error: 'Stripe not configured' }, { status: 500 })
  }

  const stripe = new Stripe(stripeSecretKey, { apiVersion: '2026-04-22.dahlia' })

  let session: Stripe.Checkout.Session
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId)
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Failed to retrieve Stripe session'
    return Response.json({ error: message }, { status: 502 })
  }

  if (session.metadata?.checkoutType !== 'event-registration') {
    return Response.json({ error: 'Invalid event checkout session' }, { status: 422 })
  }

  if (!isSuccessfulPayment(session)) {
    return Response.json({
      confirmed: false,
      paymentStatus: session.payment_status,
    })
  }

  const payload = await getPayload({ config: configPromise })

  try {
    const registration = await completePaidEventRegistration({ payload, session })
    const event =
      typeof registration.event === 'number'
        ? await payload.findByID({
            collection: 'events',
            id: registration.event,
            depth: 0,
            overrideAccess: true,
          })
        : registration.event

    return Response.json({
      confirmed: true,
      paymentStatus: session.payment_status,
      registration: {
        id: registration.id,
        firstName: registration.firstName,
        lastName: registration.lastName,
        amount: registration.amount,
        currency: registration.currency,
        createdAt: registration.createdAt,
        paidAt: registration.paidAt,
        event: {
          id: event.id,
          title: event.title,
          date: event.date,
          time: event.time,
        },
      },
    })
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : 'Failed to confirm event registration payment'
    return Response.json({ error: message }, { status: 500 })
  }
}

export async function POST(request: Request) {
  let body: Record<string, unknown>
  try {
    const parsed = await request.json()
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return Response.json({ error: 'Invalid request body' }, { status: 400 })
    }
    body = parsed as Record<string, unknown>
  } catch {
    return Response.json({ error: 'Invalid request body' }, { status: 400 })
  }

  if (!secretsMatch(requiredText(body.secret) ?? undefined)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const stripeSecretKey = process.env.STRIPE_SECRET_KEY
  const webUrl = getWebUrl()
  if (!webUrl) {
    return Response.json({ error: 'WEB_URL not configured' }, { status: 500 })
  }

  const eventId = parseId(body.event)
  if (!eventId) {
    return Response.json({ error: 'Event is required' }, { status: 400 })
  }

  const payload = await getPayload({ config: configPromise })

  const requestedUserId = parseId(body.userId)
  if (!requestedUserId) {
    return Response.json({ error: 'Sign in to register for events' }, { status: 401 })
  }

  let user
  try {
    user = await payload.findByID({
      collection: 'users',
      id: requestedUserId,
      depth: 0,
      overrideAccess: true,
    })
  } catch {
    return Response.json({ error: 'Invalid user session' }, { status: 401 })
  }

  // Pending (unpaid signup) and expired members can't register.
  if (user.membershipStatus !== 'active') {
    return Response.json(
      { error: 'An active SSA membership is required to register for events' },
      { status: 403 },
    )
  }

  const [nameFirst, ...nameRest] = (user.name ?? '').trim().split(/\s+/)
  const firstName = requiredText(user.firstName) ?? requiredText(nameFirst)
  const lastName = requiredText(user.lastName) ?? requiredText(nameRest.join(' '))
  const email = requiredText(user.email)?.toLowerCase() ?? null

  if (!firstName || !lastName || !email) {
    return Response.json(
      { error: 'Add your first name and last name to your profile before registering' },
      { status: 422 },
    )
  }

  let event
  try {
    event = await payload.findByID({
      collection: 'events',
      id: eventId,
      depth: 0,
      overrideAccess: true,
    })
  } catch {
    return Response.json({ error: 'Event not found' }, { status: 404 })
  }

  if (event.isUpcoming !== true) {
    return Response.json({ error: 'This event is not open for registration' }, { status: 409 })
  }

  const questions = getRsvpQuestionsOrDefault(event.rsvpQuestions)
  const validatedAnswers = validateRsvpAnswers(questions, body.answers)
  if ('error' in validatedAnswers) {
    return Response.json({ error: validatedAnswers.error }, { status: 400 })
  }
  const answers: RsvpAnswerSnapshot[] = validatedAnswers.answers
  const legacyAnswers = new Map(
    answers
      .filter((answer) => answer.fieldKey !== 'custom')
      .map((answer) => [answer.fieldKey, answer.value]),
  )
  const legacyText = (fieldKey: string) => {
    const value = legacyAnswers.get(fieldKey)
    if (typeof value === 'string') return value || undefined
    if (typeof value === 'boolean') return String(value)
    return undefined
  }
  const genderValue = legacyText('gender')
  const universityYearValue = legacyText('universityYear')
  const legacyGender = isOneOf(RSVP_GENDER_VALUES, genderValue) ? genderValue : undefined
  const legacyUniversityYear = isOneOf(RSVP_UNIVERSITY_YEAR_VALUES, universityYearValue)
    ? universityYearValue
    : undefined

  // An empty price means the event is free.
  const amount = event.memberPrice ?? 0

  if (!Number.isFinite(amount) || amount < 0) {
    return Response.json({ error: 'The event price is not configured' }, { status: 422 })
  }

  const amountInCents = Math.round(amount * 100)
  if (!Number.isSafeInteger(amountInCents) || amountInCents < 0) {
    return Response.json({ error: 'The event price is invalid' }, { status: 422 })
  }
  const isFree = amountInCents === 0

  const stripe = stripeSecretKey
    ? new Stripe(stripeSecretKey, { apiVersion: '2026-04-22.dahlia' })
    : null

  if (stripe) {
    try {
      const settled = await settlePendingCheckout({
        payload,
        stripe,
        eventId,
        userId: user.id,
        webUrl,
      })
      if (settled) return settled
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : 'Failed to check your previous checkout'
      return Response.json({ error: message }, { status: 502 })
    }
  }

  let registration
  try {
    registration = await payload.create({
      collection: 'event-registrations',
      overrideAccess: true,
      context: { eventSignup: true },
      data: {
        event: eventId,
        user: user.id,
        firstName,
        lastName,
        email,
        emergencyContactName: legacyText('emergencyContactName'),
        emergencyContactPhone: legacyText('emergencyContactPhone'),
        emergencyContactRelationship: legacyText('emergencyContactRelationship'),
        gender: legacyGender,
        dietaryRequirements: legacyText('dietaryRequirements'),
        universityYear: legacyUniversityYear,
        answers,
        amount,
        currency: 'nzd',
        ...(isFree ? { status: 'paid', paidAt: new Date().toISOString() } : { status: 'pending' }),
      },
    })
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Failed to create event registration'
    return Response.json(
      { error: message },
      { status: error instanceof APIError ? error.status : 400 },
    )
  }

  if (registration.status === 'waitlisted') {
    return Response.json(
      { status: 'waitlisted', message: "You're on the waitlist", registration },
      { status: 201 },
    )
  }

  // Nothing to pay, so skip Stripe and send them straight to the success page.
  if (registration.status === 'paid') {
    return Response.json(
      { checkoutUrl: `${webUrl}/events/rsvp/success?free=1`, registration },
      { status: 201 },
    )
  }

  if (!stripe) {
    await payload.delete({
      collection: 'event-registrations',
      id: registration.id,
      overrideAccess: true,
    })
    return Response.json({ error: 'Stripe not configured' }, { status: 500 })
  }
  const metadata = {
    checkoutType: 'event-registration',
    registrationId: String(registration.id),
    eventId: String(event.id),
  }

  let session: Stripe.Checkout.Session
  try {
    session = await stripe.checkout.sessions.create(
      {
        mode: 'payment',
        client_reference_id: String(registration.id),
        ...(user.stripeCustomerId
          ? { customer: user.stripeCustomerId }
          : { customer_email: email }),
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: 'nzd',
              unit_amount: Math.round(registration.amount * 100),
              product_data: {
                name: event.title,
                description: 'Event registration',
              },
            },
          },
        ],
        metadata,
        payment_intent_data: { metadata },
        expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
        success_url: `${webUrl}/events/rsvp/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${webUrl}/events/rsvp?cancelled=true`,
      },
      { idempotencyKey: `event-registration-${registration.id}` },
    )
  } catch (error: unknown) {
    await payload
      .delete({ collection: 'event-registrations', id: registration.id, overrideAccess: true })
      .catch(() => {})
    const message = error instanceof Error ? error.message : 'Failed to create Stripe checkout'
    return Response.json({ error: message }, { status: 502 })
  }

  if (!session.url) {
    await stripe.checkout.sessions.expire(session.id).catch(() => {})
    await payload
      .delete({ collection: 'event-registrations', id: registration.id, overrideAccess: true })
      .catch(() => {})
    return Response.json({ error: 'Stripe did not provide a checkout URL' }, { status: 502 })
  }

  try {
    registration = await payload.update({
      collection: 'event-registrations',
      id: registration.id,
      overrideAccess: true,
      data: { stripeCheckoutSessionId: session.id },
    })
  } catch (error: unknown) {
    await stripe.checkout.sessions.expire(session.id).catch(() => {})
    await payload
      .delete({ collection: 'event-registrations', id: registration.id, overrideAccess: true })
      .catch(() => {})
    const message =
      error instanceof Error ? error.message : 'Failed to save Stripe checkout session'
    return Response.json({ error: message }, { status: 500 })
  }

  return Response.json(
    {
      checkoutUrl: session.url,
      registration,
    },
    { status: 201 },
  )
}

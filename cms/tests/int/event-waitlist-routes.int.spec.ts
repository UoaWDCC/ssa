// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const mock = vi.hoisted(() => ({
  getPayload: vi.fn(),
  findByID: vi.fn(),
  find: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  checkout: vi.fn(),
  retrieve: vi.fn(),
  expire: vi.fn(),
  completePaid: vi.fn(),
  constructEvent: vi.fn(),
  invoicePayment: vi.fn(),
}))
vi.mock('@payload-config', () => ({ default: {} }))
vi.mock('payload', async (original) => ({
  ...(await original<typeof import('payload')>()),
  getPayload: mock.getPayload,
}))
vi.mock('stripe', () => ({
  default: vi.fn(function () {
    return {
      checkout: {
        sessions: { create: mock.checkout, retrieve: mock.retrieve, expire: mock.expire },
      },
      webhooks: { constructEvent: mock.constructEvent },
    }
  }),
}))
vi.mock('@/app/stripe/_lib/completePaidEventRegistration', () => ({
  completePaidEventRegistration: mock.completePaid,
}))
vi.mock('@/app/stripe/_lib/completeEventOfferInvoice', () => ({
  completeEventOfferInvoice: mock.invoicePayment,
}))
import { POST as register } from '@/app/event-registration/route'
import { POST as webhook } from '@/app/stripe/webhook/route'

const signup = {
  secret: 'shared-test-secret',
  event: 1,
  userId: 3,
  answers: {
    emergencyContactName: 'Contact',
    emergencyContactPhone: '021234567',
    emergencyContactRelationship: 'Parent',
    gender: 'not-say',
    dietaryRequirements: 'None',
    universityYear: '3',
  },
}
function registrationRequest(body = signup) {
  return new Request('http://localhost/event-registration', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}
function webhookRequest(signature?: string) {
  return new NextRequest('http://localhost/stripe/webhook', {
    method: 'POST',
    headers: signature ? { 'stripe-signature': signature } : {},
    body: 'stripe-raw-body',
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('GOOGLE_OAUTH_COOKIE_SECRET', 'shared-test-secret')
  vi.stubEnv('WEB_URL', 'http://localhost:3000')
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_example')
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_test_example')
  mock.getPayload.mockResolvedValue({
    findByID: mock.findByID,
    find: mock.find,
    create: mock.create,
    update: mock.update,
  })
  mock.findByID.mockImplementation(({ collection }) =>
    Promise.resolve(
      collection === 'users'
        ? {
            id: 3,
            membershipStatus: 'active',
            firstName: 'Test',
            lastName: 'Member',
            email: 'member@example.com',
          }
        : { id: 1, title: 'Dinner', isUpcoming: true, memberPrice: 15 },
    ),
  )
  mock.create.mockResolvedValue({ id: 2, status: 'waitlisted', amount: 15, currency: 'nzd' })
  mock.find.mockResolvedValue({ docs: [] })
})

describe('waitlist backend routes', () => {
  it('returns the waitlist confirmation with no payment or checkout URL', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', '')
    const response = await register(registrationRequest())
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body).toMatchObject({
      status: 'waitlisted',
      message: "You're on the waitlist",
      registration: { id: 2 },
    })
    expect(body.checkoutUrl).toBeUndefined()
    expect(mock.checkout).not.toHaveBeenCalled()
    expect(mock.create).toHaveBeenCalledWith(
      expect.objectContaining({
        context: { eventSignup: true },
        data: expect.objectContaining({ user: 3, event: 1 }),
      }),
    )
  })

  it('rejects unauthenticated internal signup calls', async () => {
    expect((await register(registrationRequest({ ...signup, secret: 'incorrect' }))).status).toBe(
      401,
    )
    expect(mock.getPayload).not.toHaveBeenCalled()
  })

  it.each(['pending', 'expired'])(
    'rejects %s memberships before joining a waitlist',
    async (membershipStatus) => {
      mock.findByID.mockResolvedValue({ id: 3, membershipStatus })
      const response = await register(registrationRequest())
      expect(response.status).toBe(403)
      expect(mock.create).not.toHaveBeenCalled()
      expect(mock.checkout).not.toHaveBeenCalled()
    },
  )

  it('preserves the free event confirmation response', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', '')
    mock.create.mockResolvedValue({ id: 2, status: 'paid', amount: 0 })
    const response = await register(registrationRequest())
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({
      checkoutUrl: 'http://localhost:3000/events/rsvp/success?free=1',
    })
    expect(mock.checkout).not.toHaveBeenCalled()
  })

  it('expires paid-event checkout sessions after 30 minutes', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-15T00:00:00.000Z'))
    mock.create.mockResolvedValue({
      id: 2,
      status: 'pending',
      amount: 15,
      currency: 'nzd',
    })
    mock.checkout.mockResolvedValue({ id: 'cs_test', url: 'https://checkout.stripe.com/test' })
    mock.update.mockResolvedValue({ id: 2, status: 'pending', stripeCheckoutSessionId: 'cs_test' })

    try {
      const response = await register(registrationRequest())

      expect(response.status).toBe(201)
      expect(mock.checkout).toHaveBeenCalledWith(
        expect.objectContaining({
          expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
        }),
        expect.any(Object),
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('requires a verified signature before processing invoice payment', async () => {
    expect((await webhook(webhookRequest())).status).toBe(400)
    mock.constructEvent.mockImplementation(() => {
      throw new Error('Invalid signature')
    })
    expect((await webhook(webhookRequest('invalid'))).status).toBe(400)
    expect(mock.invoicePayment).not.toHaveBeenCalled()
    expect(mock.getPayload).not.toHaveBeenCalled()
  })

  it('processes invoice.paid only for event waitlist invoices', async () => {
    const invoice = { id: 'in_offer', metadata: { checkoutType: 'event-waitlist-offer' } }
    mock.constructEvent.mockReturnValue({ type: 'invoice.paid', data: { object: invoice } })
    expect((await webhook(webhookRequest('valid'))).status).toBe(200)
    expect(mock.invoicePayment).toHaveBeenCalledWith(expect.objectContaining({ invoice }))
    mock.invoicePayment.mockClear()
    mock.constructEvent.mockReturnValue({
      type: 'invoice.paid',
      data: { object: { metadata: {} } },
    })
    expect((await webhook(webhookRequest('valid'))).status).toBe(200)
    expect(mock.invoicePayment).not.toHaveBeenCalled()
  })

  it('releases pending places when their Stripe checkout expires', async () => {
    mock.constructEvent.mockReturnValue({
      type: 'checkout.session.expired',
      data: { object: { id: 'cs_expired', metadata: { checkoutType: 'event-registration' } } },
    })
    expect((await webhook(webhookRequest('valid'))).status).toBe(200)
    expect(mock.update).toHaveBeenCalledWith(
      expect.objectContaining({
        context: { eventCheckoutExpired: true },
        where: {
          and: [
            { stripeCheckoutSessionId: { equals: 'cs_expired' } },
            { status: { equals: 'pending' } },
          ],
        },
        data: { status: 'cancelled' },
      }),
    )
  })
})

describe('retrying after backing out of Stripe checkout', () => {
  const oldCheckout = { id: 'cs_old', metadata: { checkoutType: 'event-registration' } }
  const cancelOld = expect.objectContaining({
    where: { and: [{ id: { equals: 5 } }, { status: { equals: 'pending' } }] },
    context: { eventCheckoutExpired: true },
    data: { status: 'cancelled' },
  })

  beforeEach(() => {
    mock.find.mockResolvedValue({
      docs: [{ id: 5, status: 'pending', stripeCheckoutSessionId: 'cs_old' }],
    })
    mock.create.mockResolvedValue({ id: 6, status: 'pending', amount: 15, currency: 'nzd' })
    mock.checkout.mockResolvedValue({ id: 'cs_new', url: 'https://checkout.stripe.com/new' })
    mock.update.mockResolvedValue({ id: 6, status: 'pending', stripeCheckoutSessionId: 'cs_new' })
  })

  it('completes a paid pending registration without charging again', async () => {
    const paid = { ...oldCheckout, status: 'complete', payment_status: 'paid' }
    mock.retrieve.mockResolvedValue(paid)
    mock.completePaid.mockResolvedValue({ id: 5, status: 'paid' })

    const response = await register(registrationRequest())

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      checkoutUrl: 'http://localhost:3000/events/rsvp/success?session_id=cs_old',
      registration: { id: 5, status: 'paid' },
    })
    expect(mock.completePaid).toHaveBeenCalledWith(expect.objectContaining({ session: paid }))
    expect(mock.expire).not.toHaveBeenCalled()
    expect(mock.update).not.toHaveBeenCalled()
    expect(mock.create).not.toHaveBeenCalled()
    expect(mock.checkout).not.toHaveBeenCalled()
  })

  it('expires an open checkout, cancels its registration, then starts a new one', async () => {
    mock.retrieve.mockResolvedValue({ ...oldCheckout, status: 'open', payment_status: 'unpaid' })
    mock.expire.mockResolvedValue({ ...oldCheckout, status: 'expired', payment_status: 'unpaid' })

    const response = await register(registrationRequest())

    expect(response.status).toBe(201)
    expect((await response.json()).checkoutUrl).toBe('https://checkout.stripe.com/new')
    expect(mock.expire).toHaveBeenCalledWith('cs_old')
    expect(mock.update).toHaveBeenNthCalledWith(1, cancelOld)
    const [expireOrder] = mock.expire.mock.invocationCallOrder
    const [cancelOrder] = mock.update.mock.invocationCallOrder
    const [createOrder] = mock.create.mock.invocationCallOrder
    expect(expireOrder).toBeLessThan(cancelOrder)
    expect(cancelOrder).toBeLessThan(createOrder)
    expect(mock.completePaid).not.toHaveBeenCalled()
  })

  it('cancels a registration whose checkout already expired, then starts a new one', async () => {
    mock.retrieve.mockResolvedValue({ ...oldCheckout, status: 'expired', payment_status: 'unpaid' })

    const response = await register(registrationRequest())

    expect(response.status).toBe(201)
    expect(mock.expire).not.toHaveBeenCalled()
    expect(mock.update).toHaveBeenNthCalledWith(1, cancelOld)
    expect(mock.create).toHaveBeenCalledOnce()
    expect(mock.checkout).toHaveBeenCalledOnce()
  })

  it('completes instead of cancelling when payment lands while expiring the checkout', async () => {
    const paid = { ...oldCheckout, status: 'complete', payment_status: 'paid' }
    mock.retrieve
      .mockResolvedValueOnce({ ...oldCheckout, status: 'open', payment_status: 'unpaid' })
      .mockResolvedValueOnce(paid)
    mock.expire.mockRejectedValue(new Error('Only open sessions can be expired'))
    // The webhook may already have recorded the payment; completion returns it unchanged.
    mock.completePaid.mockResolvedValue({ id: 5, status: 'paid' })

    const response = await register(registrationRequest())

    expect(response.status).toBe(200)
    expect(mock.completePaid).toHaveBeenCalledWith(expect.objectContaining({ session: paid }))
    expect(mock.update).not.toHaveBeenCalled()
    expect(mock.create).not.toHaveBeenCalled()
  })

  it('keeps the registration while an async payment is still processing', async () => {
    mock.retrieve.mockResolvedValue({
      ...oldCheckout,
      status: 'complete',
      payment_status: 'unpaid',
    })

    const response = await register(registrationRequest())

    expect(response.status).toBe(409)
    expect(mock.update).not.toHaveBeenCalled()
    expect(mock.create).not.toHaveBeenCalled()
  })

  it('does not create a registration when Stripe cannot be reached', async () => {
    mock.retrieve.mockRejectedValue(new Error('Stripe unavailable'))

    const response = await register(registrationRequest())

    expect(response.status).toBe(502)
    expect(mock.update).not.toHaveBeenCalled()
    expect(mock.create).not.toHaveBeenCalled()
  })
})

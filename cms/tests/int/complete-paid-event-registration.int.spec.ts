import { describe, expect, it, vi } from 'vitest'
import type { Payload } from 'payload'
import type Stripe from 'stripe'

import { completePaidEventRegistration } from '@/app/stripe/_lib/completePaidEventRegistration'

const session = {
  id: 'cs_old',
  amount_total: 1500,
  currency: 'nzd',
  payment_intent: 'pi_1',
  metadata: { registrationId: '5' },
} as unknown as Stripe.Checkout.Session

function payloadWith(status: string) {
  const registration = {
    id: 5,
    status,
    stripeCheckoutSessionId: 'cs_old',
    amount: 15,
    currency: 'nzd',
  }
  return {
    findByID: vi.fn().mockResolvedValue(registration),
    update: vi.fn().mockResolvedValue({ ...registration, status: 'paid' }),
  }
}

describe('completePaidEventRegistration', () => {
  it('is a no-op when the webhook already recorded the payment', async () => {
    const payload = payloadWith('paid')

    const result = await completePaidEventRegistration({
      payload: payload as unknown as Payload,
      session,
    })

    expect(result).toMatchObject({ id: 5, status: 'paid' })
    expect(payload.update).not.toHaveBeenCalled()
  })

  it('marks a pending registration paid', async () => {
    const payload = payloadWith('pending')

    await completePaidEventRegistration({ payload: payload as unknown as Payload, session })

    expect(payload.update).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 5,
        data: expect.objectContaining({ status: 'paid', stripePaymentIntentId: 'pi_1' }),
      }),
    )
  })
})

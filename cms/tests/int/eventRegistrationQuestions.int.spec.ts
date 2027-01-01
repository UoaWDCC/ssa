import { describe, expect, it } from 'vitest'

import {
  DEFAULT_RSVP_QUESTIONS,
  getRsvpQuestionsOrDefault,
  validateRsvpQuestionConfiguration,
  validateRsvpAnswers,
  type RsvpQuestion,
} from '../../src/lib/eventRegistrationQuestions'
import { Events } from '../../src/collections/Events'

describe('validateRsvpAnswers', () => {
  it('uses the default questions for missing or empty event configuration', () => {
    expect(getRsvpQuestionsOrDefault(undefined)).toEqual(DEFAULT_RSVP_QUESTIONS)
    expect(getRsvpQuestionsOrDefault([])).toEqual(DEFAULT_RSVP_QUESTIONS)
  })

  it('preserves a non-empty event question configuration', () => {
    const questions = [{ ...DEFAULT_RSVP_QUESTIONS[0], label: 'Custom label' }]

    expect(getRsvpQuestionsOrDefault(questions)).toBe(questions)
  })

  it('rejects duplicate built-in questions', () => {
    expect(
      validateRsvpQuestionConfiguration([
        { ...DEFAULT_RSVP_QUESTIONS[3] },
        { ...DEFAULT_RSVP_QUESTIONS[3], label: 'Another gender question' },
      ]),
    ).toBe('Each built-in or custom RSVP question can only be added once')
  })

  it('accepts and snapshots the default RSVP answers', () => {
    const result = validateRsvpAnswers(DEFAULT_RSVP_QUESTIONS, {
      emergencyContactName: 'Alex Tan',
      emergencyContactPhone: '+64 21 123 4567',
      emergencyContactRelationship: 'Parent',
      gender: 'woman',
      dietaryRequirements: 'None',
      universityYear: '2',
    })

    expect('error' in result).toBe(false)
    if ('error' in result) return
    expect(result.answers).toHaveLength(6)
    expect(result.answers[0]).toMatchObject({
      questionId: 'emergencyContactName',
      label: 'Emergency Contact Name',
      value: 'Alex Tan',
    })
    expect(result.answers[3]).toMatchObject({
      questionId: 'gender',
      label: 'Gender',
      value: 'woman',
    })
  })

  it('allows optional and disabled questions to be unanswered', () => {
    const questions = [
      {
        fieldKey: 'custom',
        id: 'optional-question',
        label: 'Optional detail',
        type: 'text' as const,
        step: 'attendee' as const,
        required: false,
      },
      {
        fieldKey: 'custom',
        id: 'disabled-question',
        label: 'Disabled detail',
        type: 'text' as const,
        step: 'attendee' as const,
        required: true,
        enabled: false,
      },
    ]

    expect(validateRsvpAnswers(questions, {})).toMatchObject({
      answers: [
        {
          questionId: 'optional-question',
          value: '',
        },
      ],
    })
  })

  it('rejects missing required custom answers', () => {
    const result = validateRsvpAnswers(
      [
        {
          fieldKey: 'custom',
          id: 'dietary-note',
          label: 'Allergies',
          type: 'textarea',
          step: 'attendee',
          required: true,
        },
      ],
      {},
    )

    expect(result).toEqual({ error: 'Allergies is required' })
  })

  it('rejects select values not in the event question options', () => {
    const result = validateRsvpAnswers(
      [
        {
          fieldKey: 'custom',
          id: 'transport',
          label: 'Transport',
          type: 'select',
          step: 'attendee',
          required: true,
          options: [{ label: 'Bus', value: 'bus' }],
        },
      ],
      { transport: 'train' },
    )

    expect(result).toEqual({ error: 'Choose a valid option for Transport' })
  })

  it('rejects answers that exceed the server-side length limit', () => {
    const result = validateRsvpAnswers(
      [
        {
          fieldKey: 'custom',
          id: 'short-answer',
          label: 'Short answer',
          type: 'text',
          step: 'attendee',
          required: true,
        },
      ],
      { 'short-answer': 'x'.repeat(501) },
    )

    expect(result).toEqual({
      error: 'Short answer must be 500 characters or fewer',
    })
  })

  it('rejects duplicate question keys and non-record answers', () => {
    const questions = [
      {
        fieldKey: 'custom',
        id: 'duplicate',
        label: 'One',
        type: 'text' as const,
        step: 'attendee' as const,
      },
      {
        fieldKey: 'custom',
        id: 'duplicate',
        label: 'Two',
        type: 'text' as const,
        step: 'attendee' as const,
      },
    ]

    expect(validateRsvpAnswers(questions, {})).toEqual({
      error: 'RSVP question keys must be unique',
    })
    expect(validateRsvpAnswers([], [])).toEqual({ error: 'Invalid RSVP answers' })
  })
})

describe('Events rsvpQuestions hooks', () => {
  // Runs every afterRead hook in order, as Payload does, so hook position doesn't matter.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const afterRead = async ({ doc }: { doc: any }) => {
    for (const hook of Events.hooks!.afterRead!) doc = await hook({ doc } as never)
    return doc
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const beforeChange = Events.hooks!.beforeChange![0] as (args: any) => any

  const custom = (id: string | undefined, label: string): RsvpQuestion => ({
    id,
    fieldKey: 'custom',
    label,
    type: 'text',
    step: 'attendee',
    required: true,
  })

  it('keeps stored custom question ids through read, RSVP validation and re-save', async () => {
    const stored = {
      id: 7,
      isUpcoming: false,
      rsvpQuestions: [custom('q-shirt', 'Shirt'), custom('q-club', 'Club')],
    }

    const doc = await afterRead({ doc: stored })
    expect(doc.rsvpQuestions.map((q: RsvpQuestion) => q.id)).toEqual(['q-shirt', 'q-club'])

    const result = validateRsvpAnswers(doc.rsvpQuestions, { 'q-shirt': 'M', 'q-club': 'WDCC' })
    expect(result).toMatchObject({
      answers: [
        { questionId: 'q-shirt', value: 'M' },
        { questionId: 'q-club', value: 'WDCC' },
      ],
    })

    const saved = await beforeChange({
      data: structuredClone(doc),
      operation: 'update',
      originalDoc: doc,
      req: {},
    })
    expect(saved.rsvpQuestions.map((q: RsvpQuestion) => q.id)).toEqual(['q-shirt', 'q-club'])
  })

  it('generates distinct ids only for custom questions missing one', async () => {
    const doc = await afterRead({
      doc: {
        id: 7,
        rsvpQuestions: [custom(undefined, 'A'), custom(undefined, 'B'), custom('kept', 'C')],
      },
    })

    expect(doc.rsvpQuestions.map((q: RsvpQuestion) => q.id)).toEqual([
      '7-custom-0',
      '7-custom-1',
      'kept',
    ])
    expect(
      validateRsvpAnswers(doc.rsvpQuestions, { '7-custom-0': 'a', '7-custom-1': 'b', kept: 'c' }),
    ).not.toHaveProperty('error')
  })
})

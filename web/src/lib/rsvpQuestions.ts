// Mirrors RsvpQuestion in cms/src/lib/eventRegistrationQuestions.ts; the web
// Docker stage only copies web/, so it can't import from cms.
export type RsvpQuestion = {
  id?: string | null
  fieldKey: string
  label: string
  type: 'text' | 'textarea' | 'email' | 'tel' | 'number' | 'select' | 'checkbox'
  step: 'emergency' | 'attendee'
  required?: boolean | null
  enabled?: boolean | null
  placeholder?: string | null
  options?: Array<{ label: string; value: string } | null> | null
}

export function getRsvpAnswerKey(
  question: RsvpQuestion,
  index: number,
): string {
  return question.fieldKey === 'custom'
    ? question.id || `custom-${index}`
    : question.fieldKey
}

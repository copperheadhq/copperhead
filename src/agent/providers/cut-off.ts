/**
 * What the loop tells the model when a provider's reply hit its output cap
 * (AC-3.24, AC-3.26). Shared so every provider says it the same way.
 */

/** What the loop tells the model when its reply hit the output cap. */
export const CUT_OFF_NUDGE =
  'Your last reply was cut off at the output token limit before it finished, so none of its unfinished tool calls ran. ' +
  'Take one smaller step: a shorter reply, or a single tool call with smaller arguments.';

/** What the loop tells the model, after its results, when a reply was cut off after its last finished call. */
export const CUT_OFF_NOTICE =
  'Your last reply was cut off at the output token limit after the calls above, so nothing it wrote after them was received. ' +
  'Continue from these results in smaller steps.';

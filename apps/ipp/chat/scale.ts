// How large everything in the Chat window is, in units of a window that is 480
// wide. A desktop shows a unit at about 1.6 to 1.9 pixels, a phone at 0.8. So a
// phone keeps larger numbers for the same size in the hand, and targets that a
// finger can hit.
export type Scale = {
  /** Text of the conversation and the height of its lines. */
  font: number;
  step: number;
  /** Lines that the steps of a turn take while they are folded. */
  lead: number;
  /** Titles, second lines and the smallest notes. */
  title: number;
  detail: number;
  /** Rows of a list, and of the messages that wait. */
  row: number;
  waiting: number;
  icon: number;
  /** The bar with the title of each window in the stack. */
  header: number;
  behind: number;
};
const phone: Scale = {
  font: 18,
  step: 23,
  lead: 2,
  title: 19,
  detail: 16,
  row: 82,
  waiting: 56,
  icon: 24,
  header: 60,
  behind: 1,
};
const desk: Scale = {
  font: 9.2,
  step: 12,
  lead: 1,
  title: 11.5,
  detail: 9.5,
  row: 40,
  waiting: 21,
  icon: 13,
  header: 28,
  behind: 2,
};
export const scaleOf = (portrait: boolean) => (portrait ? phone : desk);

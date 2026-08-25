import { GATE_EXPIRED_EVENT, embedded, pinnedRole, signOutDemo } from '@chak/ui';
import { navigate } from './App.tsx';

/**
 * Two fragments all four routes shared.
 *
 * Both were copied per file, down to identical explanatory comments. A comment
 * being copied means a function belongs there.
 */

/**
 * Leave for the role picker.
 *
 * A deployment pinned to one role has nowhere to go back to, and inside the
 * side-by-side (/stage) iframe the move would stay trapped in the frame, so
 * both cases hide the button.
 *
 * Returns undefined rather than a function because the caller does the hiding.
 */
export const leaveApp = (): (() => void) | undefined =>
  pinnedRole() || embedded() ? undefined : () => navigate('/');

/**
 * Leave the demo.
 *
 * With no picker screen, "persona sign-out" leads nowhere — clearing it just
 * re-enters the same account. So sign-out here means leaving the demo itself;
 * App.tsx listens for this event and returns to the gate.
 */
export function leaveDemo(): void {
  signOutDemo();
  window.dispatchEvent(new Event(GATE_EXPIRED_EVENT));
}

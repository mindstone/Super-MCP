export const COMPUTER_REQUIRED_GUIDANCE = 'This connection runs on the computer where it was set up. To use it, open this conversation in Rebel on that computer.';

/** Preserve each handler's existing copy for reasons with different recovery paths. */
export function setupIncompleteMessage(packageId: string, reason: string | undefined, fallback: string): string {
  if (reason === 'computer_required') return COMPUTER_REQUIRED_GUIDANCE;
  return reason === 'reconnect_required'
    ? `Connection '${packageId}' needs setup. Try reconnecting it in Rebel's settings on your computer.`
    : fallback;
}

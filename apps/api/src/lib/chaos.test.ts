import { describe, expect, it, vi } from 'vitest';
import { CHAOS_POINTS, crashPoint } from './chaos.ts';

describe('recovery chaos failpoints', () => {
  it.each(CHAOS_POINTS)('terminates only at the selected %s window', (point) => {
    const terminate = vi.fn();
    crashPoint(point, point, terminate);
    expect(terminate).toHaveBeenCalledOnce();
  });

  it('is inert when no failpoint is selected', () => {
    const terminate = vi.fn();
    crashPoint('payment.after_send', undefined, terminate);
    expect(terminate).not.toHaveBeenCalled();
  });
});

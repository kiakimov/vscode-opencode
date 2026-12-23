import { afterEach, expect, it, vi } from 'vitest';
import { client } from '../../lib/client';
import { sessionDiffSummaries } from './session-diff-summaries';

afterEach(() => {
  sessionDiffSummaries.resetForTests();
  vi.restoreAllMocks();
});

it('loads statistics for a paused search result that is not in the loaded catalog', async () => {
  const summary = {
    files: 1,
    additions: 2,
    deletions: 0,
    tokens: 10,
    durationMs: 0,
    activeStartedAt: null,
  };
  const load = vi.spyOn(client.opencode.session, 'diffSummary').mockResolvedValue(summary);
  const session = {
    id: 'search-only',
    metadata: { opencode: { pauses: [{ messageId: 'message-1', pausedAt: 500 }] } },
  };
  sessionDiffSummaries.updateRelevantSessions(Symbol('list'), new Set([session.id]));
  const updated = sessionDiffSummaries.getRevision(session.id, session);
  expect(updated).toBe(500);

  sessionDiffSummaries.enqueue({ sessionId: session.id, updated, session });
  await vi.waitFor(() =>
    expect(sessionDiffSummaries.cache()[session.id]).toMatchObject({ status: 'ready' })
  );
  expect(load).toHaveBeenCalledWith(session.id, 500, { directory: undefined });
});

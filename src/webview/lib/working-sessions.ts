import { storePath } from '@solidjs/signals';
import type { Session } from '../types';
import { client } from './client';
import { setState } from './state';

/**
 * Adds a session to the Active list or removes it. The session row can come from search or
 * another folder outside the loaded catalog, so keep its record for the Active filter.
 */
export async function setSessionWorking(session: Session, working: boolean): Promise<void> {
  const ids = await client.opencode.session.setWorkingSession(
    session.id,
    working,
    session.directory
  );
  const kept = new Set(ids);
  setState(
    storePath('workingSessionRecords', (records: Session[]) => [
      ...(kept.has(session.id) ? [session] : []),
      ...records.filter((record) => record.id !== session.id && kept.has(record.id)),
    ])
  );
  setState(storePath('workingSessionIds', ids));
}

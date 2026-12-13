// Run with @electric-sql/pglite installed in an isolated test environment.
// No connection string, live credentials or remote SQL are used.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

const db = new PGlite();
const read = file => readFileSync(new URL(file, import.meta.url), 'utf8');
const migration = name => read('../../supabase/migrations/' + name + '.sql');
try {
  await db.exec(read('fixture.sql'));
  await db.exec(migration('20260928112000_archive_message_embeds_and_reconcile_state').split('alter table archive.channels')[0]);
  await db.exec(migration('20260928123000_archive_components_v2').split('create or replace view')[0]);
  for (let attempt = 0; attempt < 2; attempt++) {
    await db.exec(migration('20261213031000_direct_note_cleanup'));
    await db.exec(migration('20261213031100_archive_rich_payload'));
  }
  await db.exec(read('record-lifecycle.sql'));
  console.log('Record lifecycle checks passed.');
} finally {
  await db.close();
}

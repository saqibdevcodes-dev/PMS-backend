import { db } from '../src/database/client.js';
import { letterSearchTokens } from '../src/modules/documents/letter-records.js';

try {
  let cursor: string | undefined;
  let count = 0;
  for (;;) {
    const rows = await db.letterRecord.findMany({
      take: 100,
      orderBy: { id: 'asc' },
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (!rows.length) break;
    for (const row of rows) {
      await db.letterRecord.update({
        where: { id: row.id },
        data: {
          searchTokens: letterSearchTokens(row.reference, row.kind, row.content),
          updatedAt: row.updatedAt,
        },
      });
      count++;
    }
    cursor = rows.at(-1)!.id;
  }
  console.log(`Indexed ${count} existing letters.`);
} finally {
  await db.$disconnect();
}

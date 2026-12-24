import { z } from 'zod';
import type { Tag } from '@uptier/shared';
import { getDb, generateId } from '../database.js';
import { notifyChange } from '../changelog.js';

// ============================================================================
// Tags: the same `tags` / `task_tags` tables the desktop app's tag picker and
// smart-list filters use, so a tag set here shows up (and filters) in the app.
// Names are matched case-insensitively; the first spelling used is kept.
// ============================================================================

export const TAG_NAME_MAX = 50;
export const TAGS_PER_TASK_MAX = 20;
const DEFAULT_TAG_COLOR = '#6b7280';

export const tagNamesSchema = z
  .array(z.string().max(200))
  .max(TAGS_PER_TASK_MAX)
  .describe(`Tag names (max ${TAGS_PER_TASK_MAX}, each 1-${TAG_NAME_MAX} characters). Missing tags are created.`);

/** Trim and collapse whitespace; throw on an empty or over-long name. */
export function normaliseTagName(raw: string): string {
  const name = raw.replace(/\s+/g, ' ').trim();
  if (!name) throw new Error('Tag names must not be empty');
  if (name.length > TAG_NAME_MAX) throw new Error(`Tag names must be at most ${TAG_NAME_MAX} characters`);
  return name;
}

/** Validate a list of names up front, so a bad name fails the call before anything is written. */
export function normaliseTagNames(names: string[] | undefined): string[] {
  if (!names) return [];
  if (names.length > TAGS_PER_TASK_MAX) throw new Error(`At most ${TAGS_PER_TASK_MAX} tags per task`);
  const seen = new Map<string, string>();
  for (const raw of names) {
    const name = normaliseTagName(raw);
    if (!seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name);
  }
  return [...seen.values()];
}

/**
 * Existing tags keyed by lower-cased name, oldest first wins. Case is folded in JS,
 * not with SQLite's lower(), which folds ASCII only ("Élan" vs "élan").
 */
function tagsByFoldedName(): Map<string, string> {
  const rows = getDb().prepare('SELECT id, name FROM tags ORDER BY rowid').all() as { id: string; name: string }[];
  const byName = new Map<string, string>();
  for (const row of rows) {
    const key = row.name.toLowerCase();
    if (!byName.has(key)) byName.set(key, row.id);
  }
  return byName;
}

/** Ids of every tag whose name matches `name` case-insensitively (for filtering). */
export function tagIdsNamed(name: string): string[] {
  const key = name.replace(/\s+/g, ' ').trim().toLowerCase();
  const rows = getDb().prepare('SELECT id, name FROM tags').all() as { id: string; name: string }[];
  return rows.filter((row) => row.name.toLowerCase() === key).map((row) => row.id);
}

/** Ids for the given (already normalised) names, creating missing tags. Call inside a transaction. */
function resolveTagIds(names: string[]): string[] {
  const byName = tagsByFoldedName();
  const insert = getDb().prepare('INSERT INTO tags (id, name, color) VALUES (?, ?, ?)');
  return names.map((name) => {
    const existing = byName.get(name.toLowerCase());
    if (existing) return existing;
    const id = generateId();
    insert.run(id, name, DEFAULT_TAG_COLOR);
    byName.set(name.toLowerCase(), id);
    return id;
  });
}

/** Replace a task's tags with `names` (already normalised). Call inside a transaction. */
export function replaceTaskTags(taskId: string, names: string[]): void {
  const db = getDb();
  db.prepare('DELETE FROM task_tags WHERE task_id = ?').run(taskId);
  const link = db.prepare('INSERT OR IGNORE INTO task_tags (task_id, tag_id) VALUES (?, ?)');
  for (const tagId of resolveTagIds(names)) link.run(taskId, tagId);
}

export function getTaskTags(taskId: string): Tag[] {
  return getDb().prepare(`
    SELECT t.id, t.name, t.color FROM tags t
    JOIN task_tags tt ON tt.tag_id = t.id
    WHERE tt.task_id = ? ORDER BY t.name COLLATE NOCASE
  `).all(taskId) as Tag[];
}

export const getTagsSchema = z.object({
  list_id: z.string().optional().describe('Only count tasks in this list'),
});

export const setTaskTagsSchema = z.object({
  task_id: z.string().describe('Task ID'),
  tags: tagNamesSchema,
});

export const tagTools = {
  get_tags: {
    description: 'List all tags with how many tasks (open and completed) carry each. Optionally count only one list.',
    inputSchema: getTagsSchema,
    handler: (input: z.infer<typeof getTagsSchema>) => {
      const db = getDb();
      const rows = input.list_id
        ? db.prepare(`
            SELECT g.id, g.name, g.color, COUNT(t.id) AS task_count FROM tags g
            LEFT JOIN task_tags tt ON tt.tag_id = g.id
            LEFT JOIN tasks t ON t.id = tt.task_id AND t.list_id = ?
            GROUP BY g.id ORDER BY g.name COLLATE NOCASE
          `).all(input.list_id)
        : db.prepare(`
            SELECT g.id, g.name, g.color, COUNT(tt.task_id) AS task_count FROM tags g
            LEFT JOIN task_tags tt ON tt.tag_id = g.id
            GROUP BY g.id ORDER BY g.name COLLATE NOCASE
          `).all();
      return { success: true, tags: rows, count: rows.length };
    },
  },

  set_task_tags: {
    description: 'Replace a task\'s tags with the given names (an empty list clears them). Missing tags are created.',
    inputSchema: setTaskTagsSchema,
    handler: (input: z.infer<typeof setTaskTagsSchema>) => {
      const db = getDb();
      const names = normaliseTagNames(input.tags);
      const exists = db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(input.task_id);
      if (!exists) return { success: false, error: 'Task not found' };
      db.transaction(() => replaceTaskTags(input.task_id, names)).immediate();
      notifyChange('task', 'update', input.task_id);
      const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(input.task_id) as Record<string, unknown>;
      return { success: true, task: { ...task, completed: Boolean(task.completed), tags: getTaskTags(input.task_id) } };
    },
  },
};

import type { UnifiedSearchKind, UnifiedSearchResult } from "shared/types";
import { client } from "../db";
import { searchMessages } from "./messageService";

const PER_KIND = 8;
export async function unifiedSearch(userId: string, input: string): Promise<UnifiedSearchResult[]> {
  const query = input.trim();
  if (!query) return [];
  if (query.length > 200) throw new RangeError("search_query_limit");
  const read = async (kind: UnifiedSearchKind, sql: string) => {
    const result = await client.execute({ sql, args: [userId, query, PER_KIND] });
    return result.rows.map(
      (row): UnifiedSearchResult => ({
        kind,
        id: String(row.id),
        title: String(row.title ?? ""),
        snippet: String(row.snippet ?? "").slice(0, 240),
        ...(kind === "message" ? { conversationId: String(row.conversation_id) } : {}),
      }),
    );
  };
  const messageFallback = () =>
    read(
      "message",
      `SELECT m.id, c.id AS conversation_id, c.title, substr(m.content, max(1, instr(lower(m.content), lower(?2))-50), 220) AS snippet
    FROM messages m JOIN conversations c ON c.id=m.conversation_id
    WHERE c.user_id=?1 AND instr(lower(m.content), lower(?2))>0 ORDER BY m.created_at DESC, m.id LIMIT ?3`,
    );
  const messageResults = async () => {
    if (query.length < 3) return messageFallback();
    try {
      const results = await searchMessages(userId, query, PER_KIND);
      if (results.length) {
        const indexed = results.map(
          (row): UnifiedSearchResult => ({
            kind: "message",
            id: row.messageId,
            conversationId: row.conversationId,
            title: row.conversationTitle,
            snippet: row.snippet,
          }),
        );
        if (indexed.length >= PER_KIND) return indexed;
        const ids = new Set(indexed.map((row) => row.id));
        return [...indexed, ...(await messageFallback()).filter((row) => !ids.has(row.id))].slice(
          0,
          PER_KIND,
        );
      }
    } catch {
      /* Older installations may not have an available FTS index. */
    }
    return messageFallback();
  };
  const libraryFallback = () =>
    read(
      "library",
      `SELECT id, display_name AS title,
        substr(text_content,max(1,instr(lower(text_content),lower(?2))-50),220) AS snippet
       FROM library_documents WHERE user_id=?1 AND is_current=1 AND (
         instr(lower(display_name),lower(?2))>0 OR instr(lower(file_name),lower(?2))>0 OR
         (status='ready' AND instr(lower(text_content),lower(?2))>0)
       ) ORDER BY updated_at DESC,id LIMIT ?3`,
    );
  const libraryResults = async () => {
    if (query.length < 3) return libraryFallback();
    try {
      const escaped = `"${query.replaceAll('"', '""')}"`;
      const result = await client.execute({
        sql: `SELECT id, title, snippet FROM (
          SELECT d.id, d.display_name AS title, '' AS snippet, d.updated_at, 1 AS prio
          FROM library_documents d
          WHERE d.user_id = ?1 AND d.is_current = 1
            AND (instr(lower(d.display_name), lower(?2)) > 0 OR instr(lower(d.file_name), lower(?2)) > 0)
          UNION ALL
          SELECT d.id, d.display_name AS title,
            substr(f.text, max(1, instr(lower(f.text), lower(?2)) - 50), 220) AS snippet,
            d.updated_at, 2 AS prio
          FROM library_chunks_fts f
          JOIN library_documents d ON d.id = f.document_id
          WHERE d.user_id = ?1 AND d.is_current = 1 AND d.status = 'ready'
            AND library_chunks_fts MATCH ?3
        )
        GROUP BY id
        ORDER BY MIN(prio) ASC, updated_at DESC, id
        LIMIT ?4`,
        args: [userId, query, escaped, PER_KIND],
      });
      if (result.rows.length > 0) {
        return result.rows.map(
          (row): UnifiedSearchResult => ({
            kind: "library",
            id: String(row.id),
            title: String(row.title ?? ""),
            snippet: String(row.snippet ?? "").slice(0, 240),
          }),
        );
      }
      // If FTS5 table is present and query is pure ASCII >= 3 chars, 0 hits means
      // no document matches — avoid scanning multi-MB text_content blobs.
      if (/^[a-z0-9 _-]+$/i.test(query)) return [];
    } catch {
      /* Older or minimal test installations may lack library_chunks_fts. */
    }
    return libraryFallback();
  };
  const groups = await Promise.all([
    libraryResults(),
    read(
      "conversation",
      `SELECT id, title, '' AS snippet FROM conversations WHERE user_id=?1 AND instr(lower(title),lower(?2))>0 ORDER BY updated_at DESC, id LIMIT ?3`,
    ),
    messageResults(),
    read(
      "artifact",
      `SELECT a.id,a.title,substr(v.content,max(1,instr(lower(v.content),lower(?2))-50),220) AS snippet FROM saved_artifacts a JOIN saved_artifact_versions v ON v.artifact_id=a.id AND v.version=a.current_version WHERE a.user_id=?1 AND (instr(lower(a.title),lower(?2))>0 OR instr(lower(v.content),lower(?2))>0) ORDER BY a.updated_at DESC,a.id LIMIT ?3`,
    ),
    read(
      "recipe",
      `SELECT id,json_extract(spec,'$.title') AS title,substr(json_extract(spec,'$.promptTemplate'),1,220) AS snippet FROM task_recipes WHERE user_id=?1 AND json_valid(spec) AND (instr(lower(json_extract(spec,'$.title')),lower(?2))>0 OR instr(lower(json_extract(spec,'$.description')),lower(?2))>0 OR instr(lower(json_extract(spec,'$.promptTemplate')),lower(?2))>0) ORDER BY updated_at DESC,id LIMIT ?3`,
    ),
    read(
      "project",
      `SELECT id,name AS title,'' AS snippet FROM projects WHERE user_id=?1 AND instr(lower(name),lower(?2))>0 ORDER BY updated_at DESC,id LIMIT ?3`,
    ),
    read(
      "reviews",
      `SELECT id,title,'' AS snippet FROM review_workspaces WHERE user_id=?1 AND instr(lower(title),lower(?2))>0 ORDER BY updated_at DESC,id LIMIT ?3`,
    ),
  ]);
  return groups.flat();
}

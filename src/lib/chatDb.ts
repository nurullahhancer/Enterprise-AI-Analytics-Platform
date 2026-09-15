import { database } from './database';
import { decryptDatasetContent, encryptDatasetContent } from './datasetEncryption';
import { databaseReady } from './db';
import crypto from 'node:crypto';

export interface ChatSessionRecord {
  id: string;
  organizationId: string;
  email: string;
  title: string;
  mode: 'dataset' | 'rag';
  createdAt: string;
  updatedAt: string;
}

/** RAG (Belgelerim) modunda alıntı kaynağı; bkz. `server/rag/retriever.ts`'teki `toSourceReferences`. */
export interface ChatMessageSource {
  tag: string;
  documentId: number;
  filename: string;
  chunkIndex: number;
  charStart: number;
  charEnd: number;
  similarity: number;
  keywordScore: number;
  preview: string;
}

export interface ChatMessageRecord {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  sources?: ChatMessageSource[];
}

function parseSources(raw: string | null | undefined): ChatMessageSource[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function ready(): Promise<void> {
  await databaseReady;
}

export async function listChatSessions(
  organizationId: string,
  email: string
): Promise<ChatSessionRecord[]> {
  await ready();
  return database.tenantTransaction(organizationId, async (tx) => {
    const rows = await tx.all<{
      id: string;
      organization_id: string;
      email: string;
      title: string;
      mode: string;
      created_at: string;
      updated_at: string;
    }>(
      `SELECT id, organization_id, email, title, mode, created_at, updated_at
       FROM chat_sessions
       WHERE organization_id = ? AND email = ?
       ORDER BY updated_at DESC
       LIMIT 100`,
      [organizationId, email]
    );

    return rows.map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      email: row.email,
      title: row.title,
      mode: (row.mode as 'dataset' | 'rag') || 'dataset',
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
  });
}

export async function getChatSession(
  organizationId: string,
  email: string,
  sessionId: string
): Promise<{ session: ChatSessionRecord; messages: ChatMessageRecord[] } | null> {
  await ready();
  return database.tenantTransaction(organizationId, async (tx) => {
    const sessionRow = await tx.get<{
      id: string;
      organization_id: string;
      email: string;
      title: string;
      mode: string;
      created_at: string;
      updated_at: string;
    }>(
      `SELECT id, organization_id, email, title, mode, created_at, updated_at
       FROM chat_sessions
       WHERE id = ? AND organization_id = ? AND email = ?`,
      [sessionId, organizationId, email]
    );

    if (!sessionRow) return null;

    const messageRows = await tx.all<{
      id: string;
      session_id: string;
      role: string;
      content: string;
      sources: string | null;
      created_at: string;
    }>(
      `SELECT id, session_id, role, content, sources, created_at
       FROM chat_messages
       WHERE session_id = ?
       ORDER BY created_at ASC`,
      [sessionId]
    );

    return {
      session: {
        id: sessionRow.id,
        organizationId: sessionRow.organization_id,
        email: sessionRow.email,
        title: sessionRow.title,
        mode: (sessionRow.mode as 'dataset' | 'rag') || 'dataset',
        createdAt: sessionRow.created_at,
        updatedAt: sessionRow.updated_at
      },
      messages: messageRows.map((msg) => ({
        id: msg.id,
        sessionId: msg.session_id,
        role: msg.role as 'user' | 'assistant',
        content: decryptDatasetContent(msg.content),
        createdAt: msg.created_at,
        sources: parseSources(msg.sources)
      }))
    };
  });
}

export async function createChatSession(
  organizationId: string,
  email: string,
  title?: string,
  mode: 'dataset' | 'rag' = 'dataset'
): Promise<ChatSessionRecord> {
  await ready();
  const id = `chat_session_${crypto.randomUUID()}`;
  const sessionTitle = (title && title.trim()) ? title.trim().slice(0, 100) : 'Yeni Sohbet';
  const now = new Date().toISOString();

  return database.tenantTransaction(organizationId, async (tx) => {
    await tx.run(
      `INSERT INTO chat_sessions (id, organization_id, email, title, mode, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, organizationId, email, sessionTitle, mode, now, now]
    );

    return {
      id,
      organizationId,
      email,
      title: sessionTitle,
      mode,
      createdAt: now,
      updatedAt: now
    };
  });
}

export async function saveChatMessage(
  organizationId: string,
  email: string,
  sessionId: string,
  role: 'user' | 'assistant',
  content: string,
  sources?: ChatMessageSource[] | null
): Promise<ChatMessageRecord> {
  await ready();
  const msgId = `chat_msg_${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const sourcesJson = sources && sources.length > 0 ? JSON.stringify(sources) : null;

  return database.tenantTransaction(organizationId, async (tx) => {
    let session = await tx.get<{ title: string }>(
      'SELECT title FROM chat_sessions WHERE id = ? AND organization_id = ? AND email = ?',
      [sessionId, organizationId, email]
    );

    if (!session) {
      await tx.run(
        `INSERT INTO chat_sessions (id, organization_id, email, title, mode, created_at, updated_at)
         VALUES (?, ?, ?, 'Yeni Sohbet', 'dataset', ?, ?)`,
        [sessionId, organizationId, email, now, now]
      );
      session = { title: 'Yeni Sohbet' };
    }

    await tx.run(
      `INSERT INTO chat_messages (id, session_id, organization_id, email, role, content, sources, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      // Sohbet mesajlari kullanicinin sorusunu ve modelin veriden ALINTI
      // yapan yanitini tasir; ikisi de kisisel veri icerebilir.
      [msgId, sessionId, organizationId, email, role, encryptDatasetContent(content), sourcesJson, now]
    );

    let newTitle = session.title;
    if (role === 'user' && (session.title === 'Yeni Sohbet' || !session.title)) {
      newTitle = content.trim().slice(0, 45) || 'Sohbet';
    }

    await tx.run(
      `UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ?`,
      [newTitle, now, sessionId]
    );

    return {
      id: msgId,
      sessionId,
      role,
      content,
      createdAt: now,
      sources: sources && sources.length > 0 ? sources : undefined
    };
  });
}

export async function deleteChatSession(
  organizationId: string,
  email: string,
  sessionId: string
): Promise<boolean> {
  await ready();
  return database.tenantTransaction(organizationId, async (tx) => {
    const res = await tx.run(
      `DELETE FROM chat_sessions WHERE id = ? AND organization_id = ? AND email = ?`,
      [sessionId, organizationId, email]
    );
    const deleted = res.changes > 0;
    if (deleted) {
      await tx.run(`DELETE FROM chat_messages WHERE session_id = ?`, [sessionId]);
    }
    return deleted;
  });
}

export async function getRecentMessages(
  organizationId: string,
  email: string,
  sessionId: string,
  limit = 10
): Promise<ChatMessageRecord[]> {
  await ready();
  return database.tenantTransaction(organizationId, async (tx) => {
    const session = await tx.get<{ id: string }>(
      `SELECT id FROM chat_sessions WHERE id = ? AND organization_id = ? AND email = ?`,
      [sessionId, organizationId, email]
    );
    if (!session) return [];

    const rows = await tx.all<{
      id: string;
      session_id: string;
      role: string;
      content: string;
      created_at: string;
    }>(
      `SELECT id, session_id, role, content, created_at
       FROM chat_messages
       WHERE session_id = ?
       ORDER BY created_at DESC
       LIMIT ?`,
      [sessionId, limit]
    );

    return rows.reverse().map((msg) => ({
      id: msg.id,
      sessionId: msg.session_id,
      role: msg.role as 'user' | 'assistant',
      // Model istemine giden gecmis de COZULMELIDIR; aksi halde modele
      // "enc:v1:..." metni gonderilirdi.
      content: decryptDatasetContent(msg.content),
      createdAt: msg.created_at
    }));
  });
}


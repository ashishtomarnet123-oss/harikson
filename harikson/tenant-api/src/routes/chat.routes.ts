import { Router, Response } from 'express';
import axios from 'axios';
import { Redis } from 'ioredis';
import jwt from 'jsonwebtoken';
import { pool, executeTenantQuery } from '../db/pool.js';
import { RagService } from '../services/rag.service.js';
import { DocumentRetriever } from '../services/document-intelligence/retrieval/retriever.js';
import { SecurityValidator } from '../services/document-intelligence/security/securityValidator.js';
import { countExactTokens } from '../services/tokenCountingService.js';
import logger from '../utils/logger.js';
import { requireScopes } from '../middleware/scopeAuth.js';
import { requireAuth } from '../middleware/auth.js';
import { requireApiAccess, isPlatformDefaultModel } from '../middleware/entitlements.js';
import { SYSTEM_PROMPT } from '../prompts/system-prompt.js';
import { TitleService } from '../services/titleService.js';
import { ValidationService } from '../services/validation.service.js';
import { UniversalPdfEngine, PdfOrchestrator } from '../services/pdf/index.js';
import {
  globalInferenceQueue,
  InferenceOverloadError,
  InferenceQueueTimeoutError,
  InferenceAbortedError,
} from '../services/inferenceQueue.js';

const router = Router();
const redis = new Redis(process.env.REDIS_URL || 'redis://redis:6379', {
  retryStrategy: (times) => Math.min(times * 50, 2000),
  maxRetriesPerRequest: 3,
  enableReadyCheck: true,
});

// Every route below reads/writes conversations by user, so the caller must
// be identified. Without this, req.user was always undefined and every
// conversation got attributed to a shared placeholder ID instead of the
// real caller - breaking per-user token attribution and, since the
// /conversations user filter was conditional on req.user existing, letting
// any caller list and read every other user's conversations in the tenant.
router.use((req: any, res: any, next: any) => {
  return requireAuth(req, res, next);
});

const AI_UNAVAILABLE_MSG = 'AI service is temporarily unavailable. Please try again in a moment.';

// Active LLM stream registry for barge-in / cancellation
const activeChatStreams = new Map<string, { abortController: AbortController; res: Response }>();

// Browsers that used the app before conversations actually persisted
// (chat.routes.ts's INSERT silently failed for a long time - see git
// history) still have client-only fallback IDs like 'conv_<ts>_<rand>'
// cached in localStorage. Those were never real rows. Passing one into a
// uuid column throws a raw Postgres syntax error instead of a normal
// "not found", so every :id route below checks this first.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;



// GET /api/chat/conversations
/** Map internal Ollama/HF model IDs to Xarwiz-branded display names. */
function maskModelName(rawModel: string | null | undefined): string {
  if (!rawModel) return 'Xarwiz Plus';
  const m = rawModel.toLowerCase();
  if (m.includes('70b') || m.includes('72b') || m.includes('65b')) return 'Xarwiz Ultra-70B';
  if (m.includes('32b') || m.includes('34b') || m.includes('30b')) return 'Xarwiz Pro-32B';
  if (m.includes('14b') || m.includes('13b'))                       return 'Xarwiz Plus-14B';
  if (m.includes('8b') || m.includes('7b') || m.includes('6b'))    return 'Xarwiz Plus-8B';
  if (m.includes('3b') || m.includes('2b') || m.includes('1b'))    return 'Xarwiz Plus-8B';
  if (m.includes('deepseek'))                                       return 'Xarwiz Plus-14B';
  if (m.includes('codellama') || m.includes('codegemma'))          return 'Xarwiz Code';
  if (m.includes('qwen') || m.includes('llama') || m.includes('mistral') ||
      m.includes('mixtral') || m.includes('gemma') || m.includes('phi'))   return 'Xarwiz Plus-8B';
  return 'Xarwiz Plus';
}

router.get('/conversations', requireScopes('chat:read'), async (req: any, res) => {

  const userId = req.user.userId;

  try {
    const convRes = await executeTenantQuery(req.tenant.id, (client) =>
      client.query(
        `SELECT c.id, c.title, c.title_locked, c.title_source, c.model, c.created_at, c.updated_at,
                COUNT(m.id)::int as message_count
         FROM conversations c
         LEFT JOIN messages m ON m.conversation_id = c.id
         WHERE c.tenant_id = $1 AND c.user_id = $2 AND c.deleted_at IS NULL
         GROUP BY c.id
         ORDER BY c.updated_at DESC`,
        [req.tenant.id, userId]
      )
    );

    // Mask internal model names and sanitize/auto-heal any invalid historical titles (if not locked)
    const conversations = convRes.rows.map((row: any) => {
      let title = row.title;
      if (!row.title_locked && TitleService.isInvalidTitle(title)) {
        title = TitleService.generateDeterministicTitle(title);
        // Silently persist auto-repaired title in database
        executeTenantQuery(req.tenant.id, (client) =>
          client.query(
            `UPDATE conversations SET title = $1 WHERE id = $2 AND tenant_id = $3 AND title_locked = FALSE`,
            [title, row.id, req.tenant.id]
          )
        ).catch((err) => logger.warn({ id: row.id, err: err?.message }, 'Async title auto-heal failed'));
      }
      return {
        ...row,
        title,
        title_locked: !!row.title_locked,
        title_source: row.title_source || 'generated',
        model: maskModelName(row.model),
      };
    });

    res.json({ conversations });
  } catch (err: any) {
    logger.error('Fetch conversations error:', err);
    res.status(500).json({ error: 'Failed to fetch conversations' });
  }
});

// POST /api/chat/conversations/repair-titles - Batch repairs invalid historical titles safely
router.post('/conversations/repair-titles', requireScopes('chat:write'), async (req: any, res) => {
  const tenantId = req.tenant.id;

  try {
    const invalidConvs = await executeTenantQuery(tenantId, (client) =>
      client.query(
        `SELECT c.id, c.title, m.content as first_message
         FROM conversations c
         LEFT JOIN (
           SELECT DISTINCT ON (conversation_id) conversation_id, content
           FROM messages
           WHERE sender = 'user'
           ORDER BY conversation_id, created_at ASC
         ) m ON m.conversation_id = c.id
         WHERE c.tenant_id = $1 AND c.deleted_at IS NULL AND c.title_locked = FALSE AND (
           c.title LIKE '%<uploaded_file%' OR
           c.title LIKE '%[Attached%' OR
           c.title LIKE '%name="%' OR
           c.title LIKE 'undefined%' OR
           c.title LIKE 'null%' OR
           c.title LIKE '%http%' OR
           c.title LIKE '%...%' OR
           c.title = 'Hello' OR
           c.title = ''
         )`,
        [tenantId]
      )
    );

    let repairedCount = 0;
    for (const row of invalidConvs.rows) {
      const sourceText = row.first_message || row.title;
      const cleanTitle = TitleService.generateDeterministicTitle(sourceText);
      await executeTenantQuery(tenantId, (client) =>
        client.query(
          `UPDATE conversations SET title = $1, updated_at = NOW() WHERE id = $2 AND tenant_id = $3 AND title_locked = FALSE`,
          [cleanTitle, row.id, tenantId]
        )
      );
      repairedCount++;
    }

    logger.info({ tenantId, repairedCount }, '[TitleService] Repaired invalid conversation titles');
    res.json({ success: true, repairedCount, totalChecked: invalidConvs.rows.length });
  } catch (err: any) {
    logger.error('Failed to repair conversation titles:', err);
    res.status(500).json({ error: 'Failed to repair titles' });
  }
});

// GET /api/chat/conversations/:id/messages
router.get('/conversations/:id/messages', requireScopes('chat:read'), async (req: any, res) => {

  const { id } = req.params;
  const userId = req.user.userId;

  if (!UUID_RE.test(id)) {
    // A client-only fallback ID - there are no server-side messages for it.
    return res.json({ messages: [] });
  }

  try {
    const msgRes = await executeTenantQuery(req.tenant.id, (client) =>
      client.query(
        `SELECT m.id, m.conversation_id, m.sender as role, m.content, m.tokens_used, m.created_at
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE m.conversation_id = $1 AND m.tenant_id = $2 AND c.user_id = $3
         ORDER BY m.created_at ASC`,
        [id, req.tenant.id, userId]
      )
    );

    res.json({ messages: msgRes.rows });
  } catch (err: any) {
    logger.error('Fetch messages error:', err);
    res.status(500).json({ error: 'Failed to fetch conversation messages' });
  }
});

// =========================================================================
// UNIVERSAL PDF EXPORT: CONVERSATION (Full session document)
// =========================================================================
const handleConversationPdfExport = async (req: any, res: Response) => {
  const { id } = req.params;
  const userId = req.user.userId;

  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: 'Conversation not found' });
  }

  try {
    const convRes = await executeTenantQuery(req.tenant.id, (client) =>
      client.query(
        `SELECT c.id, c.title, c.model, c.created_at
         FROM conversations c
         WHERE c.id = $1 AND c.tenant_id = $2 AND c.user_id = $3 AND c.deleted_at IS NULL`,
        [id, req.tenant.id, userId]
      )
    );

    if (convRes.rows.length === 0) {
      return res.status(404).json({ error: 'Conversation not found or access denied' });
    }

    const conv = convRes.rows[0];

    const msgRes = await executeTenantQuery(req.tenant.id, (client) =>
      client.query(
        `SELECT m.sender as role, m.content, m.created_at
         FROM messages m
         WHERE m.conversation_id = $1 AND m.tenant_id = $2
         ORDER BY m.created_at ASC`,
        [id, req.tenant.id]
      )
    );

    const messages = msgRes.rows.map((m: any) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content || '',
    }));

    const theme = (req.query.theme || req.body?.theme || 'corporate') as any;
    const includeCover = req.query.cover === 'true' || req.body?.includeCoverPage === true;
    const docTitle = conv.title || 'Xarwiz AI Intelligence Session';

    const { buffer, artifact } = await UniversalPdfEngine.generateDocumentPdf(
      req.tenant.id,
      {
        title: docTitle,
        messages,
      },
      {
        filename: `xarwiz_conv_${id.slice(0, 8)}`,
        theme,
        includeCoverPage: includeCover,
        includeHeaderFooter: true,
        metadata: {
          title: docTitle,
          author: req.user.email || 'Xarwiz Enterprise User',
          organization: req.tenant.name || 'Enterprise Workspace',
          confidentiality: 'Confidential Session',
          date: conv.created_at,
        },
      }
    );

    if (req.query.download === 'true' || req.headers.accept?.includes('application/pdf')) {
      const safeFilename = docTitle.replace(/[^a-zA-Z0-9._-]/g, '_');
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}.pdf"`);
      res.setHeader('Content-Length', buffer.length.toString());
      return res.send(buffer);
    }

    res.json({
      success: true,
      downloadUrl: `/api/pdf/download/${artifact.fileId}`,
      artifact,
    });
  } catch (err: any) {
    logger.error({ err }, 'Export conversation to PDF failed');
    res.status(500).json({ error: err.message || 'Failed to export conversation as PDF' });
  }
};

router.get('/conversations/:id/export/pdf', requireScopes('chat:read'), handleConversationPdfExport);
router.post('/conversations/:id/export/pdf', requireScopes('chat:read'), handleConversationPdfExport);

// =========================================================================
// UNIVERSAL PDF EXPORT: MESSAGE (Single response / analysis export)
// =========================================================================
router.post('/messages/:id/export/pdf', requireScopes('chat:read'), async (req: any, res: Response) => {
  const { id } = req.params;
  const userId = req.user.userId;

  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: 'Message not found' });
  }

  try {
    const msgRes = await executeTenantQuery(req.tenant.id, (client) =>
      client.query(
        `SELECT m.id, m.content, m.sender as role, m.created_at, c.title as conv_title
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE m.id = $1 AND m.tenant_id = $2 AND c.user_id = $3`,
        [id, req.tenant.id, userId]
      )
    );

    if (msgRes.rows.length === 0) {
      return res.status(404).json({ error: 'Message not found or access denied' });
    }

    const msg = msgRes.rows[0];
    const { theme = 'corporate', includeCoverPage = false, title } = req.body || {};
    const docTitle = title || msg.conv_title || 'Xarwiz Executive Analysis';

    const { buffer, artifact } = await UniversalPdfEngine.generateDocumentPdf(
      req.tenant.id,
      msg.content,
      {
        filename: `xarwiz_msg_${id.slice(0, 8)}`,
        defaultTitle: docTitle,
        theme,
        includeCoverPage: includeCoverPage === true,
        includeHeaderFooter: true,
        metadata: {
          title: docTitle,
          author: msg.role === 'assistant' ? 'Xarwiz Sovereign AI' : (req.user.email || 'User'),
          organization: req.tenant.name || 'Enterprise Workspace',
          confidentiality: 'Confidential Report',
          date: msg.created_at,
        },
      }
    );

    if (req.query.download === 'true' || req.headers.accept?.includes('application/pdf')) {
      const safeFilename = docTitle.replace(/[^a-zA-Z0-9._-]/g, '_');
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}.pdf"`);
      res.setHeader('Content-Length', buffer.length.toString());
      return res.send(buffer);
    }

    res.json({
      success: true,
      downloadUrl: `/api/pdf/download/${artifact.fileId}`,
      artifact,
    });
  } catch (err: any) {
    logger.error({ err }, 'Export message to PDF failed');
    res.status(500).json({ error: err.message || 'Failed to export message as PDF' });
  }
});

// DELETE /api/chat/conversations/:id
router.delete('/conversations/:id', requireScopes('chat:write'), async (req: any, res) => {

  const { id } = req.params;
  const userId = req.user.userId;

  if (!UUID_RE.test(id)) {
    // A client-only fallback ID - nothing server-side to delete, but the
    // caller should still see success so it clears from their local list.
    return res.json({ success: true, message: 'Conversation deleted successfully' });
  }

  try {
    // Soft-delete, not hard delete: billing usage (message quota, token
    // totals) is computed by counting real message/token rows for this
    // month, with no separate persistent counter. A hard delete here let a
    // user erase their own usage history - and reset their quota - just by
    // deleting a conversation. deleted_at hides it from the conversation
    // list/messages views while billing/usage queries keep counting it.
    await executeTenantQuery(req.tenant.id, (client) =>
      client.query(
        'UPDATE conversations SET deleted_at = NOW() WHERE id = $1 AND tenant_id = $2 AND user_id = $3',
        [id, req.tenant.id, userId]
      )
    );

    res.json({ success: true, message: 'Conversation deleted successfully' });
  } catch (err: any) {
    logger.error('Delete conversation error:', err);
    res.status(500).json({ error: 'Failed to delete conversation' });
  }
});

// PATCH /api/chat/conversations/:id - rename a conversation. The frontend
// has always called this, but no matching route ever existed here, so
// renaming silently no-opped against a 404.
router.patch('/conversations/:id', async (req: any, res) => {

  const { id } = req.params;
  const { title } = req.body;
  const userId = req.user.userId;

  if (!title || !title.trim()) {
    return res.status(400).json({ error: 'title is required' });
  }
  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: 'Conversation not found' });
  }
  if (TitleService.isInvalidTitle(title)) {
    return res.status(400).json({ error: 'Invalid conversation title' });
  }

  try {
    const updateRes = await executeTenantQuery(req.tenant.id, (client) =>
      client.query(
        `UPDATE conversations SET title = $1, title_locked = TRUE, title_source = 'manual', updated_at = NOW()
         WHERE id = $2 AND tenant_id = $3 AND user_id = $4 AND deleted_at IS NULL
         RETURNING id, title, title_locked, title_source`,
        [title.trim(), id, req.tenant.id, userId]
      )
    );
    if (updateRes.rows.length === 0) {
      return res.status(404).json({ error: 'Conversation not found' });
    }
    res.json(updateRes.rows[0]);
  } catch (err: any) {
    logger.error('Rename conversation error:', err);
    res.status(500).json({ error: 'Failed to rename conversation' });
  }
});

// POST /api/chat/conversations/:id/truncate - truncate messages from a given message onward (used when editing a user message)
router.post('/conversations/:id/truncate', requireScopes('chat:write'), async (req: any, res) => {
  const { id } = req.params;
  const { fromMessageId, messageIndex } = req.body;
  const userId = req.user.userId;

  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: 'Conversation not found' });
  }

  const hasValidMsgId = fromMessageId && UUID_RE.test(fromMessageId);
  const hasValidMsgIdx = typeof messageIndex === 'number' && messageIndex >= 0;

  if (!hasValidMsgId && !hasValidMsgIdx) {
    return res.status(400).json({ error: 'fromMessageId UUID or messageIndex number is required' });
  }

  try {
    const result = await executeTenantQuery(req.tenant.id, async (client) => {
      // 1. Verify user owns the conversation
      const convCheck = await client.query(
        'SELECT id FROM conversations WHERE id = $1 AND tenant_id = $2 AND user_id = $3 AND deleted_at IS NULL',
        [id, req.tenant.id, userId]
      );
      if (convCheck.rows.length === 0) {
        return null;
      }

      // 2. Get the target message's created_at timestamp
      let targetCreatedAt: any = null;
      if (hasValidMsgId) {
        const targetMsg = await client.query(
          'SELECT created_at FROM messages WHERE id = $1 AND conversation_id = $2 AND tenant_id = $3',
          [fromMessageId, id, req.tenant.id]
        );
        if (targetMsg.rows.length > 0) {
          targetCreatedAt = targetMsg.rows[0].created_at;
        }
      } else if (hasValidMsgIdx) {
        const targetMsg = await client.query(
          'SELECT created_at FROM messages WHERE conversation_id = $1 AND tenant_id = $2 ORDER BY created_at ASC OFFSET $3 LIMIT 1',
          [id, req.tenant.id, messageIndex]
        );
        if (targetMsg.rows.length > 0) {
          targetCreatedAt = targetMsg.rows[0].created_at;
        }
      }

      if (!targetCreatedAt) {
        return 0;
      }

      // 3. Delete messages created at or after the target message
      const delRes = await client.query(
        'DELETE FROM messages WHERE conversation_id = $1 AND tenant_id = $2 AND created_at >= $3 RETURNING id',
        [id, req.tenant.id, targetCreatedAt]
      );

      return delRes.rowCount;
    });

    if (result === null) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    res.json({ success: true, deletedCount: result });
  } catch (err: any) {
    logger.error('Truncate conversation error:', err);
    res.status(500).json({ error: 'Failed to truncate conversation history' });
  }
});

// POST /api/chat & POST /api/v1/chat
async function handleChat(req: any, res: any) {


  // Lock chat after Day 14 grace period if tenant is past_due
  if (req.tenant.status === 'past_due' && (req.tenant.metadata?.dunning_stage || 0) >= 4) {
    return res.status(403).json({
      error: 'Payment grace period expired. Please update your payment method to resume AI chat service.',
      lockReason: 'dunning_grace_period_expired',
      requireBillingUpdate: true,
    });
  }

  // Quota enforcement: check monthly message count against plan limit
  try {
    const planRes = await pool.query(
      `SELECT p.token_limit FROM tenants t
       LEFT JOIN plans p ON (LOWER(t.plan) = LOWER(p.id) OR (LOWER(t.plan) = 'pro' AND LOWER(p.id) = 'professional'))
       WHERE t.id = $1`,
      [req.tenant.id]
    );
    const planRow = planRes.rows[0];
    // token_limit: -1 = unlimited (Enterprise), 0 = blocked, >0 = monthly cap
    // Safety fallback: if plan is not found or null, fall back to Free tier (1,000 msgs), NEVER -1 (unlimited).
    const tokenLimit = (planRow && planRow.token_limit !== null && planRow.token_limit !== undefined)
      ? Number(planRow.token_limit)
      : 1000;
    if (tokenLimit >= 0) {
      const usageRes = await executeTenantQuery(req.tenant.id, (client) =>
        client.query(
          `SELECT COUNT(*) as msg_count FROM messages m
           JOIN conversations c ON m.conversation_id = c.id
           WHERE c.tenant_id = $1 AND m.sender = 'user'
             AND m.created_at >= date_trunc('month', NOW())`,
          [req.tenant.id]
        )
      );
      const msgCount = parseInt(usageRes.rows[0]?.msg_count, 10) || 0;
      if (msgCount >= tokenLimit) {
        return res.status(429).json({
          error: 'Monthly message limit reached for your current plan. Please upgrade to continue.',
          limitReached: true,
          currentUsage: msgCount,
          limit: tokenLimit,
        });
      }
    }
  } catch (quotaErr) {
    logger.warn('Quota check failed, allowing request:', quotaErr);
  }

  let releaseSlot: (() => void) | null = null;
  try {
  const rawBody = req.body || {};
  let { message, conversationId, agentId, model: rawModel = 'harikson-plus', stream = true, clientHistory, documentIds, collectionId } = rawBody;
  if (!message && Array.isArray(rawBody.messages) && rawBody.messages.length > 0) {
    const lastUserMsg = [...rawBody.messages].reverse().find((m: any) => m?.role === 'user' && m?.content);
    message = lastUserMsg?.content || rawBody.messages[rawBody.messages.length - 1]?.content;
    if (!clientHistory) clientHistory = rawBody.messages;
  }
  if (!message) return res.status(400).json({ error: 'Message text is required' });

  // Custom model entitlement check for rawModel
  if (rawModel && !isPlatformDefaultModel(rawModel)) {
    if (!req.entitlements?.customModels) {
      return res.status(403).json({
        error: 'Custom models are not enabled for your subscription plan. Please upgrade to Enterprise to use custom models.',
        code: 'PLAN_FEATURE_DISABLED',
        feature: 'custom_models',
        plan: req.entitlements?.planId || 'free',
        currentPlan: req.entitlements?.planId || 'free',
      });
    }

    if (!/^[a-zA-Z0-9_\-.:]{2,100}$/.test(rawModel)) {
      return res.status(400).json({
        error: 'Invalid custom model identifier format',
        code: 'INVALID_MODEL_IDENTIFIER',
      });
    }

    try {
      const otherTenantModel = await executeTenantQuery(req.tenant.id, (client) =>
        client.query(
          `SELECT id FROM tenant_custom_models WHERE model_identifier = $1 AND tenant_id != $2`,
          [rawModel, req.tenant.id]
        )
      );
      if (otherTenantModel.rows && otherTenantModel.rows.length > 0) {
        return res.status(403).json({
          error: 'Unauthorized model: this custom model belongs to another tenant.',
          code: 'UNAUTHORIZED_MODEL_ACCESS',
        });
      }
    } catch (_) {}
  }

  // Custom model entitlement check for agentId
  if (agentId) {
    try {
      const agentRes = await executeTenantQuery(req.tenant.id, (client) =>
        client.query(
          `SELECT id, model FROM agents WHERE id = $1 AND tenant_id = $2`,
          [agentId, req.tenant.id]
        )
      );
      const agent = agentRes.rows?.[0];
      if (agent?.model && !isPlatformDefaultModel(agent.model)) {
        if (!req.entitlements?.customModels) {
          return res.status(403).json({
            error: 'Custom models are not enabled for your subscription plan. Please upgrade to Enterprise to chat with custom model agents.',
            code: 'PLAN_FEATURE_DISABLED',
            feature: 'custom_models',
            plan: req.entitlements?.planId || 'free',
            currentPlan: req.entitlements?.planId || 'free',
          });
        }
      }
    } catch (_) {}
  }

  // Single-GPU VM - all tiers map to the loaded model until multi-model infra is available.
  const MODEL_MAP: Record<string, string> = {
    'xarwiz-plus':      'qwen2.5:3b',
    'xarwiz-max':       'qwen2.5:3b',
    'xarwiz-pro':       'qwen2.5:3b',
    'xarwiz-mini':      'qwen2.5:3b',
    'xarwiz-8b':        'qwen2.5:3b',
    'xarwiz-plus-8b':   'qwen2.5:3b',
    'harikson-plus':    'qwen2.5:3b',
    'harikson-max':     'qwen2.5:3b',
    'harikson-pro':     'qwen2.5:3b',
    'harikson-mini':    'qwen2.5:3b',
    'harikson-8b':      'qwen2.5:3b',
    'harikson-plus-8b': 'qwen2.5:3b',
    'general':          'qwen2.5:3b',
    'qwen3-coder':      'qwen2.5:3b',
  };
  const model = MODEL_MAP[rawModel] || rawModel;

  const userId = req.user.userId;

    // A client-only fallback ID from before this route persisted anything
    // (see UUID_RE's comment) is not a real conversation - treat it the
    // same as no ID at all rather than trying to reuse it.
    let currentConvId = conversationId && UUID_RE.test(conversationId) ? conversationId : undefined;
    let currentConvTitle = '';

    if (!currentConvId) {
      const initialTitle = TitleService.generateDeterministicTitle(message);
      currentConvTitle = initialTitle;
      try {
        const convRes = await executeTenantQuery(req.tenant.id, (client) =>
          client.query(
            `INSERT INTO conversations (tenant_id, user_id, title, model, title_locked, title_source, created_at, updated_at)
             VALUES ($1, $2, $3, $4, FALSE, 'generated', NOW(), NOW())
             RETURNING id, title, title_locked, title_source`,
            [req.tenant.id, userId, initialTitle, model]
          )
        );
        currentConvId = convRes.rows[0]?.id;
        currentConvTitle = convRes.rows[0]?.title || initialTitle;

        // Background asynchronous AI title refinement (preserves manual renames)
        const createdId = currentConvId;
        TitleService.generateAITitle(message)
          .then(async (aiTitle) => {
            if (aiTitle && aiTitle !== initialTitle && !TitleService.isInvalidTitle(aiTitle)) {
              await executeTenantQuery(req.tenant.id, (client) =>
                client.query(
                  `UPDATE conversations
                   SET title = $1, updated_at = NOW()
                   WHERE id = $2 AND tenant_id = $3 AND title_locked = FALSE AND (title = $4 OR title = 'New Conversation' OR title = 'New Chat')`,
                  [aiTitle, createdId, req.tenant.id, initialTitle]
                )
              );
              logger.info({ convId: createdId, aiTitle }, '[TitleService] Refined title via AI in background');
            }
          })
          .catch((err) => {
            logger.warn({ convId: createdId, err: err?.message }, '[TitleService] AI title refinement skipped');
          });
      } catch (e) {
        logger.error(e, 'Failed to create conversation row');
        currentConvId = 'conv_' + Date.now() + '_' + Math.random().toString(36).substring(7);
      }
    } else {
      // Existing conversation: heal if title is invalid placeholder or preserve if valid/renamed
      try {
        const existingConv = await executeTenantQuery(req.tenant.id, (client) =>
          client.query(
            `SELECT title, title_locked FROM conversations WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`,
            [currentConvId, req.tenant.id]
          )
        );
        if (existingConv.rows.length > 0) {
          const dbTitle = existingConv.rows[0].title;
          const isLocked = !!existingConv.rows[0].title_locked;
          if (!isLocked && (TitleService.isInvalidTitle(dbTitle) || dbTitle === 'New Conversation' || dbTitle === 'New Chat')) {
            const repairedTitle = TitleService.generateDeterministicTitle(message);
            currentConvTitle = repairedTitle;
            await executeTenantQuery(req.tenant.id, (client) =>
              client.query(
                `UPDATE conversations SET title = $1, updated_at = NOW() WHERE id = $2 AND tenant_id = $3 AND title_locked = FALSE`,
                [repairedTitle, currentConvId, req.tenant.id]
              )
            );
          } else {
            currentConvTitle = dbTitle;
          }
        }
      } catch (checkErr) {
        logger.warn({ err: checkErr }, 'Failed checking existing conversation title');
      }
    }
    if (!currentConvId) {
      currentConvId = 'conv_' + Date.now() + '_' + Math.random().toString(36).substring(7);
    }

    // Document Intelligence RAG Context retrieval
    const ragStart = Date.now();
    let ragContext = '';
    let retrievedCitations: any[] = [];

    try {
      const cleanQuery = message.replace(/<uploaded_file name="[^"]*">[\s\S]*?<\/uploaded_file>/g, '').trim() || message.slice(0, 200);
      const retrieval = await DocumentRetriever.retrieveContext(req.tenant.id, cleanQuery, {
        documentIds: Array.isArray(documentIds) && documentIds.length > 0 ? documentIds : undefined,
        collectionId: collectionId || undefined,
        maxResults: 3,
      });
      ragContext = (retrieval.contextText || '').slice(0, 1500);
      retrievedCitations = retrieval.citations;
    } catch (ragErr) {
      logger.warn('[Chat] DocumentRetriever error, falling back:', ragErr);
      const cleanFallbackQuery = message.replace(/<uploaded_file name="[^"]*">[\s\S]*?<\/uploaded_file>/g, '').trim() || message.slice(0, 200);
      ragContext = (await RagService.queryContext(req.tenant.id, cleanFallbackQuery, 2).catch(() => '')).slice(0, 1000);
    }
    logger.info({ durationMs: Date.now() - ragStart }, `[TIMING] Document RAG lookup took ${Date.now() - ragStart}ms`);
    const promptTokens = countExactTokens(message) + countExactTokens(ragContext);

    // Save user message - must be awaited so it persists before the response streams.
    try {
      await executeTenantQuery(req.tenant.id, (client) =>
        client.query(
          'INSERT INTO messages (tenant_id, conversation_id, sender, content, tokens_used) VALUES ($1, $2, $3, $4, $5)',
          [req.tenant.id, currentConvId, 'user', message, countExactTokens(message)]
        )
      );
    } catch (e) {
      logger.error(e, 'Failed to save user message');
    }

    // PDF Intent Recognition and Autonomous Handling
    const priorAssistantRes = currentConvId
      ? await executeTenantQuery(req.tenant.id, (client) =>
          client.query(
            `SELECT id FROM messages WHERE tenant_id = $1 AND conversation_id = $2 AND sender = 'assistant' LIMIT 1`,
            [req.tenant.id, currentConvId]
          )
        )
      : { rows: [] };
    const hasPriorAssistantMessage = (priorAssistantRes.rows?.length || 0) > 0;

    const pdfIntent = PdfOrchestrator.detectPdfIntent(message, hasPriorAssistantMessage);

    // If user explicitly asks to export previous answer / conversation as PDF
    if (pdfIntent.isPdfIntent && pdfIntent.type === 'EXPORT_PREVIOUS' && currentConvId) {
      logger.info({ tenantId: req.tenant.id, convId: currentConvId, theme: pdfIntent.theme }, '[PdfOrchestrator] Executing EXPORT_PREVIOUS intent');

      const exportResult = await PdfOrchestrator.executeExportPrevious({
        tenantId: req.tenant.id,
        userId,
        conversationId: currentConvId,
        userMessage: message,
        theme: pdfIntent.theme,
        orientation: pdfIntent.orientation,
      });

      await executeTenantQuery(req.tenant.id, (client) =>
        client.query(
          `INSERT INTO messages (tenant_id, conversation_id, sender, content, tokens_used)
           VALUES ($1, $2, $3, $4, $5)`,
          [req.tenant.id, currentConvId, 'assistant', exportResult.replyText, exportResult.tokensUsed]
        )
      );

      if (stream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        if (currentConvId) res.setHeader('X-Conversation-Id', currentConvId);
        if (currentConvTitle) res.setHeader('X-Conversation-Title', encodeURIComponent(currentConvTitle));
        res.flushHeaders();
        res.write(': stream-init\n\n');
        res.write(`data: ${JSON.stringify({ conversationId: currentConvId, title: currentConvTitle, content: exportResult.replyText })}\n\n`);
        if (exportResult.artifact) {
          res.write(`data: ${JSON.stringify({ type: 'pdf_artifact', artifact: exportResult.artifact })}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        return res.end();
      } else {
        return res.json({
          conversationId: currentConvId,
          title: currentConvTitle,
          message: exportResult.replyText,
          artifact: exportResult.artifact,
        });
      }
    }

    if (stream) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      if (currentConvId) res.setHeader('X-Conversation-Id', currentConvId);
      if (currentConvTitle) res.setHeader('X-Conversation-Title', encodeURIComponent(currentConvTitle));
      res.flushHeaders();
      res.write(': stream-init\n\n');
      if (currentConvId && currentConvTitle) {
        res.write(`data: ${JSON.stringify({ conversationId: currentConvId, title: currentConvTitle, content: '' })}\n\n`);
      }

      const ollamaUrl = process.env.OLLAMA_URL || process.env.OLLAMA_HOST || 'http://ollama:11434';
      let fullResponseText = '';

      // Build Ollama message list - include conversation history for context.
      const clientSystemMessage = Array.isArray(clientHistory)
        ? clientHistory.find((m: any) => m.role === 'system' && m.content?.trim())
        : null;
      let baseSystemPrompt = (clientSystemMessage?.content || SYSTEM_PROMPT).trim();
      if (pdfIntent.isPdfIntent && pdfIntent.type === 'GENERATE_NEW_PDF') {
        const pdfDirective = PdfOrchestrator.getDocumentPromptDirective(pdfIntent);
        baseSystemPrompt = `${pdfDirective}\n\n${baseSystemPrompt}`;
      } else if (baseSystemPrompt.length > 2500) {
        // Keep standard system prompt lean to avoid blowing token budget on CPU inference
        baseSystemPrompt = baseSystemPrompt.slice(0, 2500);
      }

      const wrappedContext = ragContext && ragContext !== 'No matching context found in knowledge base.'
        ? SecurityValidator.wrapUntrustedDocumentContext('Verified Document Context', ragContext)
        : '';

      const systemContent = wrappedContext
        ? `${baseSystemPrompt}\n\nUse this verified document context to answer. If the context contains OCR or raw scan text, do NOT verbatim echo broken symbols or raw OCR strings - synthesize and explain the true meaning clearly with exact citations:\n\n${wrappedContext}`
        : baseSystemPrompt;

      let ollamaMessages: Array<{ role: string; content: string }> = [
        { role: 'system', content: systemContent },
      ];

      // Inject prior conversation turns from clientHistory (compacted to prevent CPU model timeouts)
      if (Array.isArray(clientHistory) && clientHistory.length > 0) {
        const historyMessages = clientHistory
          .filter((m: any) => m.role !== 'system' && m.content?.trim())
          .slice(-6) // Last 6 turns to stay within token budget
          .map((m: any) => {
            let content = String(m.content || '');
            // Strip raw <uploaded_file> tags from historical turns so old OCR text doesn't bloat prompt
            content = content.replace(/<uploaded_file name="[^"]*">[\s\S]*?<\/uploaded_file>/g, '[Attached document]').trim();
            if (content.length > 500) {
              content = content.substring(0, 500) + '...';
            }
            return { role: m.role, content };
          });
        ollamaMessages = [...ollamaMessages, ...historyMessages];
      } else {
        // Fallback: add just the current user message
        ollamaMessages.push({ role: 'user', content: message });
      }

      // Ensure last message is the current user message (compacted if containing massive OCR blocks)
      let finalUserMessage = message;
      if (finalUserMessage.length > 3000) {
        // If message has raw uploaded file tag, truncate inner text to 1500 chars to avoid timeout
        finalUserMessage = finalUserMessage.replace(
          /<uploaded_file name="([^"]*)">([\s\S]*?)<\/uploaded_file>/g,
          (_match, name, content) => `<uploaded_file name="${name}">\n${content.slice(0, 1500)}\n</uploaded_file>`
        );
      }

      if (!clientHistory || ollamaMessages[ollamaMessages.length - 1]?.role !== 'user') {
        ollamaMessages.push({ role: 'user', content: finalUserMessage });
      } else {
        ollamaMessages[ollamaMessages.length - 1].content = finalUserMessage;
      }

      const abortController = new AbortController();
      let streamEnded = false;

      if (currentConvId) {
        activeChatStreams.set(currentConvId, { abortController, res });
      }

      let keepaliveTimer: NodeJS.Timeout | null = setInterval(() => {
        if (!streamEnded) {
          try {
            res.write(': keepalive\n\n');
          } catch (_) {}
        }
      }, 5000);

      const cleanupKeepalive = () => {
        if (keepaliveTimer) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = null;
        }
      };

      req.on('close', () => {
        cleanupKeepalive();
        if (releaseSlot) {
          releaseSlot();
          releaseSlot = null;
        }
        if (!streamEnded) {
          streamEnded = true;
          logger.info(`[STREAM] Client closed connection for conv ${currentConvId}, aborting Ollama`);
          abortController.abort();
          if (currentConvId) activeChatStreams.delete(currentConvId);
        }
      });

      try {
        releaseSlot = await globalInferenceQueue.acquire(currentConvId || `req_${Date.now()}`, abortController.signal);
      } catch (queueErr: any) {
        cleanupKeepalive();
        if (currentConvId) activeChatStreams.delete(currentConvId);

        if (queueErr instanceof InferenceAbortedError || queueErr?.code === 'INFERENCE_ABORTED') {
          return;
        }

        if (queueErr instanceof InferenceOverloadError || queueErr?.code === 'INFERENCE_OVERLOAD') {
          logger.warn({ convId: currentConvId, err: queueErr.message }, '[CHAT] Inference capacity overload');
          res.write(`data: ${JSON.stringify({ error: queueErr.message, code: queueErr.code, retryAfter: queueErr.retryAfter, conversationId: currentConvId })}\n\n`);
          res.write(`data: [DONE]\n\n`);
          return res.end();
        }

        if (queueErr instanceof InferenceQueueTimeoutError || queueErr?.code === 'INFERENCE_QUEUE_TIMEOUT') {
          logger.warn({ convId: currentConvId, err: queueErr.message }, '[CHAT] Inference queue timeout');
          res.write(`data: ${JSON.stringify({ error: queueErr.message, code: queueErr.code, conversationId: currentConvId })}\n\n`);
          res.write(`data: [DONE]\n\n`);
          return res.end();
        }

        throw queueErr;
      }

      try {
        const ollamaCallStart = Date.now();
        const ollamaKeepAlive = process.env.OLLAMA_KEEP_ALIVE || '30m';
        logger.info({ model, ollamaKeepAlive }, `[TIMING] Calling Ollama /api/chat with model=${model}`);
        const ollamaRes = await axios.post(
          `${ollamaUrl}/api/chat`,
          {
            model,
            messages: ollamaMessages,
            stream: true,
            keep_alive: ollamaKeepAlive,
          },
          {
            responseType: 'stream',
            timeout: 300000,
            signal: abortController.signal,
          }
        );
        logger.info(
          { durationMs: Date.now() - ollamaCallStart },
          `[TIMING] Ollama axios.post resolved (headers received) after ${Date.now() - ollamaCallStart}ms`
        );
        logger.info(
          { durationMs: Date.now() - ollamaCallStart },
          `[TIMING] Ollama axios.post resolved (headers received) after ${Date.now() - ollamaCallStart}ms`
        );

        let firstByteLogged = false;
        let ollamaPromptTokens = 0;
        let ollamaCompletionTokens = 0;
        let ollamaLatencyMs = 0;
        let chunkBuffer = '';
        ollamaRes.data.on('data', (chunk: Buffer) => {
          if (streamEnded) return;
          if (!firstByteLogged) {
            firstByteLogged = true;
            logger.info(
              { durationMs: Date.now() - ollamaCallStart },
              `[TIMING] First stream chunk from Ollama after ${Date.now() - ollamaCallStart}ms`
            );
          }
          chunkBuffer += chunk.toString('utf-8');
          const lines = chunkBuffer.split('\n');
          chunkBuffer = lines.pop() || '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const parsed = JSON.parse(trimmed);
              if (parsed.message?.content) {
                const sanitizedChunk = ValidationService.sanitizeWhiteLabeling(parsed.message.content);
                fullResponseText += sanitizedChunk;
                res.write(`data: ${JSON.stringify({ content: sanitizedChunk, conversationId: currentConvId, title: currentConvTitle })}\n\n`);
              }
              if (parsed.done === true) {
                ollamaPromptTokens = parsed.prompt_eval_count || 0;
                ollamaCompletionTokens = parsed.eval_count || 0;
                ollamaLatencyMs = Math.round((parsed.total_duration || 0) / 1e6);
              }
            } catch (e) {
              // Ignore line parse edge cases
            }
          }
        });

        ollamaRes.data.on('end', async () => {
          if (releaseSlot) {
            releaseSlot();
            releaseSlot = null;
          }
          if (chunkBuffer.trim()) {
            try {
              const parsed = JSON.parse(chunkBuffer.trim());
              if (parsed.message?.content) {
                const sanitizedChunk = ValidationService.sanitizeWhiteLabeling(parsed.message.content);
                fullResponseText += sanitizedChunk;
                res.write(`data: ${JSON.stringify({ content: sanitizedChunk, conversationId: currentConvId, title: currentConvTitle })}\n\n`);
              }
            } catch (_) {}
            chunkBuffer = '';
          }
          cleanupKeepalive();
          if (streamEnded) return;
          streamEnded = true;
          if (currentConvId) activeChatStreams.delete(currentConvId);

          // Stream verified citations if any documents were referenced
          if (retrievedCitations && retrievedCitations.length > 0 && !fullResponseText.includes('### Sources & Citations')) {
            const uniqueCitations = new Map<string, any>();
            for (const c of retrievedCitations) {
              const key = `${c.filename}-${c.sourceLocation}`;
              if (!uniqueCitations.has(key)) uniqueCitations.set(key, c);
            }
            const citationBlock = '\n\n---\n### Sources & Citations\n' +
              Array.from(uniqueCitations.values()).slice(0, 4).map((c: any, i: number) =>
                `${i + 1}. **${c.filename}** - *${c.sourceLocation}*`
              ).join('\n');
            try {
              res.write(`data: ${JSON.stringify({ content: citationBlock, citations: retrievedCitations, conversationId: currentConvId, title: currentConvTitle })}\n\n`);
            } catch (_) {}
            fullResponseText += citationBlock;
          }

          // If this query requested a new document as a PDF, automatically compile, validate, and attach it
          if (pdfIntent.isPdfIntent && pdfIntent.type === 'GENERATE_NEW_PDF' && fullResponseText.trim().length > 100) {
            try {
              const docTitle = pdfIntent.title || currentConvTitle || 'Executive Document';
              const { artifact, cardMarkdown } = await PdfOrchestrator.compileAndAttachPdf({
                tenantId: req.tenant.id,
                content: fullResponseText,
                title: docTitle,
                theme: pdfIntent.theme,
                orientation: pdfIntent.orientation,
              });

              res.write(`data: ${JSON.stringify({ content: cardMarkdown, conversationId: currentConvId, title: currentConvTitle })}\n\n`);
              res.write(`data: ${JSON.stringify({ type: 'pdf_artifact', artifact })}\n\n`);
              fullResponseText += cardMarkdown;
            } catch (pdfErr: any) {
              logger.error({ pdfErr: pdfErr?.message }, 'Failed to compile streamed content to PDF');
            }
          }

          const completionTokens = ollamaCompletionTokens || countExactTokens(fullResponseText);
          try {
            await executeTenantQuery(req.tenant.id, (client) =>
              client.query(
                `INSERT INTO messages (tenant_id, conversation_id, sender, content, tokens_used, prompt_tokens, completion_tokens)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                [req.tenant.id, currentConvId, 'assistant', fullResponseText, completionTokens,
                 ollamaPromptTokens || promptTokens, completionTokens]
              )
            );
          } catch (e) {
            logger.error(e, 'Failed to save assistant message');
          }
          try { res.write(`data: [DONE]\n\n`); res.end(); } catch (_) {}
        });

        ollamaRes.data.on('error', async (err: any) => {
          if (releaseSlot) {
            releaseSlot();
            releaseSlot = null;
          }
          cleanupKeepalive();
          if (streamEnded) return;
          streamEnded = true;
          if (currentConvId) activeChatStreams.delete(currentConvId);

          if (axios.isCancel(err) || err?.name === 'CanceledError' || err?.code === 'ERR_CANCELED') {
            logger.info(`[STREAM] Ollama stream generation canceled for conv ${currentConvId}`);
            try { res.write(`data: [DONE]\n\n`); res.end(); } catch (_) {}
            return;
          }

          try {
            res.write(`data: ${JSON.stringify({ error: AI_UNAVAILABLE_MSG, content: AI_UNAVAILABLE_MSG, conversationId: currentConvId })}\n\n`);
            res.write(`data: [DONE]\n\n`);
            res.end();
          } catch (_) {}
        });
      } catch (ollamaErr: any) {
        if (releaseSlot) {
          releaseSlot();
          releaseSlot = null;
        }
        cleanupKeepalive();
        streamEnded = true;
        if (currentConvId) activeChatStreams.delete(currentConvId);

        if (axios.isCancel(ollamaErr) || ollamaErr?.name === 'CanceledError' || ollamaErr?.code === 'ERR_CANCELED') {
          logger.info(`[STREAM] Ollama call canceled for conv ${currentConvId}`);
          try { res.write(`data: [DONE]\n\n`); res.end(); } catch (_) {}
          return;
        }

        logger.error('Ollama connection failed:', ollamaErr);
        res.write(`data: ${JSON.stringify({ error: AI_UNAVAILABLE_MSG, content: AI_UNAVAILABLE_MSG, conversationId: currentConvId })}\n\n`);
        res.write(`data: [DONE]\n\n`);
        res.end();
      }
    } else {
      // Non-streaming JSON completion (stream: false)
      const ollamaUrl = process.env.OLLAMA_URL || process.env.OLLAMA_HOST || 'http://ollama:11434';
      const ollamaKeepAlive = process.env.OLLAMA_KEEP_ALIVE || '30m';

      const clientSystemMessage = Array.isArray(clientHistory)
        ? clientHistory.find((m: any) => m.role === 'system' && m.content?.trim())
        : null;
      let baseSystemPrompt = (clientSystemMessage?.content || SYSTEM_PROMPT).trim();
      if (pdfIntent.isPdfIntent && pdfIntent.type === 'GENERATE_NEW_PDF') {
        baseSystemPrompt = `${PdfOrchestrator.getDocumentPromptDirective(pdfIntent)}\n\n${baseSystemPrompt}`;
      } else if (baseSystemPrompt.length > 2500) {
        baseSystemPrompt = baseSystemPrompt.slice(0, 2500);
      }

      const wrappedContext = ragContext && ragContext !== 'No matching context found in knowledge base.'
        ? SecurityValidator.wrapUntrustedDocumentContext('Verified Document Context', ragContext)
        : '';

      const systemContent = wrappedContext
        ? `${baseSystemPrompt}\n\nUse this verified document context to answer:\n\n${wrappedContext}`
        : baseSystemPrompt;

      let ollamaMessages: Array<{ role: string; content: string }> = [
        { role: 'system', content: systemContent },
      ];

      if (Array.isArray(clientHistory) && clientHistory.length > 0) {
        const historyMessages = clientHistory
          .filter((m: any) => m.role !== 'system' && m.content?.trim())
          .slice(-6)
          .map((m: any) => ({
            role: m.role,
            content: String(m.content || '').slice(0, 500),
          }));
        ollamaMessages = [...ollamaMessages, ...historyMessages];
      } else {
        ollamaMessages.push({ role: 'user', content: message });
      }

      const finalUserMessage = message.length > 3000 ? message.slice(0, 3000) : message;
      if (!clientHistory || ollamaMessages[ollamaMessages.length - 1]?.role !== 'user') {
        ollamaMessages.push({ role: 'user', content: finalUserMessage });
      } else {
        ollamaMessages[ollamaMessages.length - 1].content = finalUserMessage;
      }

      const abortController = new AbortController();
      req.on('close', () => {
        if (!res.writableEnded) abortController.abort();
      });

      try {
        releaseSlot = await globalInferenceQueue.acquire(currentConvId || `req_${Date.now()}`, abortController.signal);
      } catch (queueErr: any) {
        if (queueErr instanceof InferenceOverloadError || queueErr?.code === 'INFERENCE_OVERLOAD') {
          return res.status(503).json({ error: queueErr.message, code: queueErr.code, retryAfter: queueErr.retryAfter });
        }
        if (queueErr instanceof InferenceQueueTimeoutError || queueErr?.code === 'INFERENCE_QUEUE_TIMEOUT') {
          return res.status(504).json({ error: queueErr.message, code: queueErr.code });
        }
        throw queueErr;
      }

      try {
        const ollamaRes = await axios.post(
          `${ollamaUrl}/api/chat`,
          {
            model,
            messages: ollamaMessages,
            stream: false,
            keep_alive: ollamaKeepAlive,
          },
          {
            timeout: 300000,
            signal: abortController.signal,
          }
        );

        if (releaseSlot) {
          releaseSlot();
          releaseSlot = null;
        }

        const rawContent = ollamaRes.data?.message?.content || '';
        let fullResponseText = ValidationService.sanitizeWhiteLabeling(rawContent);
        const ollamaPromptTokens = ollamaRes.data?.prompt_eval_count || promptTokens || 0;
        const completionTokens = ollamaRes.data?.eval_count || countExactTokens(fullResponseText);

        if (retrievedCitations && retrievedCitations.length > 0 && !fullResponseText.includes('### Sources & Citations')) {
          const uniqueCitations = new Map<string, any>();
          for (const c of retrievedCitations) {
            const key = `${c.filename}-${c.sourceLocation}`;
            if (!uniqueCitations.has(key)) uniqueCitations.set(key, c);
          }
          const citationBlock = '\n\n---\n### Sources & Citations\n' +
            Array.from(uniqueCitations.values()).slice(0, 4).map((c: any, i: number) =>
              `${i + 1}. **${c.filename}** - *${c.sourceLocation}*`
            ).join('\n');
          fullResponseText += citationBlock;
        }

        try {
          await executeTenantQuery(req.tenant.id, (client) =>
            client.query(
              `INSERT INTO messages (tenant_id, conversation_id, sender, content, tokens_used, prompt_tokens, completion_tokens)
               VALUES ($1, $2, $3, $4, $5, $6, $7)`,
              [req.tenant.id, currentConvId, 'assistant', fullResponseText, completionTokens, ollamaPromptTokens, completionTokens]
            )
          );
        } catch (e) {
          logger.error(e, 'Failed to save non-streaming assistant message');
        }

        return res.status(200).json({
          conversationId: currentConvId,
          title: currentConvTitle,
          model: rawModel,
          message: fullResponseText,
          content: fullResponseText,
          citations: retrievedCitations || [],
          usage: {
            prompt_tokens: ollamaPromptTokens,
            completion_tokens: completionTokens,
            total_tokens: ollamaPromptTokens + completionTokens,
          },
        });
      } catch (ollamaErr: any) {
        if (releaseSlot) {
          releaseSlot();
          releaseSlot = null;
        }
        logger.error('Ollama non-streaming call failed:', ollamaErr?.message || ollamaErr);
        return res.status(503).json({ error: AI_UNAVAILABLE_MSG });
      }
    }
  } catch (err: any) {
    if (releaseSlot) {
      try { (releaseSlot as () => void)(); } catch (_) {}
      releaseSlot = null;
    }
    logger.error('Chat processing error:', err);
    try {
      if (res.headersSent) {
        try { res.write(`data: [DONE]\n\n`); res.end(); } catch (_) {}
        return;
      }
      if (req.body?.stream !== false) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.write(`data: ${JSON.stringify({ error: AI_UNAVAILABLE_MSG })}\n\n`);
        res.write(`data: [DONE]\n\n`);
        res.end();
      } else {
        res.status(503).json({ error: AI_UNAVAILABLE_MSG });
      }
    } catch (writeErr) {
      logger.error('Failed to write error response:', writeErr);
    }
  }
}

/**
 * Interrupt an active LLM generation stream (barge-in support)
 */
async function handleInterrupt(req: any, res: Response) {
  const convId = req.params.id;
  logger.info({ convId }, '[INTERRUPT] Received interrupt request for conversation');

  const active = activeChatStreams.get(convId);
  if (active) {
    logger.info({ convId }, '[INTERRUPT] Aborting active Ollama stream for conv');
    try {
      active.abortController.abort();
    } catch (_) {}
    activeChatStreams.delete(convId);

    try {
      active.res.write(`data: ${JSON.stringify({ interrupted: true, conversationId: convId })}\n\n`);
      active.res.write(`data: [DONE]\n\n`);
      active.res.end();
    } catch (_) {}

    return res.json({ success: true, interrupted: true, conversationId: convId });
  }

  return res.json({ success: true, interrupted: false, message: 'No active generation stream found' });
}

router.post('/:id/interrupt', handleInterrupt);
router.post('/v1/:id/interrupt', handleInterrupt);
router.post('/conversations/:id/interrupt', handleInterrupt);

router.post('/', requireApiAccess, requireScopes('chat:write'), handleChat);
router.post('/v1', requireApiAccess, handleChat);

export default router;

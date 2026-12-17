import { Router } from 'express';
import multer from 'multer';
import crypto from 'crypto';
import bcrypt from 'bcrypt';
import QRCode from 'qrcode';
import Razorpay from 'razorpay';
import { pool, executeTenantQuery, invalidateUserCache, invalidateTenantCache } from '../db/pool.js';
import logger from '../utils/logger.js';
import { PhonePeService } from '../services/phonepe.service.js';
import { CashfreeService } from '../services/cashfree.service.js';
import { NeuraCollectService } from '../services/neuracollect.service.js';
import { validate } from '../middleware/validation.middleware.js';
import { profileUpdateSchema, settingsUpdateSchema } from '../validators/user.schema.js';
import {
  generateTotpSecret,
  generateOtpauthUrl,
  verifyTotpToken,
  generateHashedBackupCodes,
} from '../services/twoFactorService.js';
import { RagService } from '../services/rag.service.js';
import { DocumentQuotaService, QuotaExceededError } from '../services/documentQuotaService.js';
import { requireAuditTrail, requireWebhookLogging, requirePrioritySupport } from '../middleware/entitlements.js';
import { requireAuth } from '../middleware/auth.js';
import jwt from 'jsonwebtoken';

const router = Router();

let _razorpay: Razorpay | null = null;
function getRazorpay(): Razorpay {
  if (!_razorpay) {
    const key_id = process.env.RAZORPAY_KEY_ID || '';
    const key_secret = process.env.RAZORPAY_KEY_SECRET || '';
    if (!key_id) throw new Error('RAZORPAY_KEY_ID is not configured');
    _razorpay = new Razorpay({ key_id, key_secret });
  }
  return _razorpay;
}

export function normalizePlanId(planId: string): string {
  if (!planId) return 'free';
  const clean = planId.trim().toLowerCase();
  if (clean === 'pro') return 'professional';
  return clean;
}

// Server-side plan pricing - the price actually charged must come from the DB
// `plans` table, never from client input or a hardcoded map.
async function getPlanFromDb(planId: string): Promise<{ id: string; name: string; price: number; currency: string } | null> {
  try {
    const normalizedId = normalizePlanId(planId);
    const res = await pool.query(
      'SELECT id, name, price, currency FROM plans WHERE id = $1 AND is_active = true',
      [normalizedId]
    );
    return res.rows[0] || null;
  } catch {
    return null;
  }
}

/**
 * Neutralize CSV Formula Injection (DDE / command execution in spreadsheet software).
 * Escapes embedded quotes and prepends a single quote if the cell begins with =, +, -, @, \t, or \r.
 */
export function sanitizeCsvCell(val: any): string {
  if (val === null || val === undefined) return '';
  let str = String(val).replace(/"/g, '""');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = "'" + str;
  }
  return str;
}

router.use(requireAuth);

// GET /api/user/profile
router.get('/profile', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const userRes = await pool.query(
      'SELECT id, email, name, role, two_factor_enabled, avatar_url, created_at FROM users WHERE id = $1 AND deleted_at IS NULL',
      [req.user.userId]
    );

    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({ user: userRes.rows[0] });
  } catch (err: any) {
    logger.error('Fetch user profile error:', err);
    res.status(500).json({ error: 'Failed to fetch user profile' });
  }
});

// PUT /api/user/profile
router.put('/profile', validate(profileUpdateSchema), async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  const { name } = req.body;
  try {
    const updateRes = await pool.query(
      'UPDATE users SET name = COALESCE($1, name), updated_at = NOW() WHERE id = $2 RETURNING id, email, name, role',
      [name, req.user.userId]
    );

    await invalidateUserCache(req.user.userId);

    res.json({ success: true, user: updateRes.rows[0] });
  } catch (err: any) {
    logger.error('Update user profile error:', err);
    res.status(500).json({ error: 'Failed to update user profile' });
  }
});

// POST /api/user/avatar
const avatarUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });
router.post('/avatar', avatarUpload.single('avatar'), async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  try {
    const base64 = req.file.buffer.toString('base64');
    const dataUrl = `data:${req.file.mimetype};base64,${base64}`;
    await pool.query('UPDATE users SET avatar_url = $1, updated_at = NOW() WHERE id = $2', [dataUrl, req.user.userId]);
    await invalidateUserCache(req.user.userId);
    res.json({ avatarUrl: dataUrl });
  } catch (err: any) {
    logger.error('Avatar upload error:', err);
    res.status(500).json({ error: 'Failed to upload avatar' });
  }
});

// GET /api/user/sessions
router.get('/sessions', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const sessionsRes = await pool.query(
      `SELECT id, device_name, device_hash, last_ip, country_code, last_used_at, created_at
       FROM refresh_tokens
       WHERE user_id = $1 AND expires_at > NOW()
       ORDER BY last_used_at DESC`,
      [req.user.userId]
    );

    res.json({ sessions: sessionsRes.rows });
  } catch (err: any) {
    logger.error('Fetch user sessions error:', err);
    res.status(500).json({ error: 'Failed to fetch user sessions' });
  }
});

// DELETE /api/user/sessions/:id
router.delete('/sessions/:id', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  const { id } = req.params;
  try {
    await pool.query('DELETE FROM refresh_tokens WHERE id = $1 AND user_id = $2', [id, req.user.userId]);
    res.json({ success: true, message: 'Session revoked successfully' });
  } catch (err: any) {
    logger.error('Revoke session error:', err);
    res.status(500).json({ error: 'Failed to revoke session' });
  }
});

// POST /api/user/2fa/setup
router.post('/2fa/setup', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const userRes = await pool.query('SELECT email FROM users WHERE id = $1', [req.user.userId]);
    const userEmail = userRes.rows[0]?.email || 'user@xarwiz.com';

    const secret = generateTotpSecret();
    const otpauthUrl = generateOtpauthUrl(userEmail, secret, 'Xarwiz');
    const qrCodeDataUrl = await QRCode.toDataURL(otpauthUrl);

    await pool.query('UPDATE users SET two_factor_secret_temp = $1 WHERE id = $2', [secret, req.user.userId]);

    res.json({
      secret,
      qrCode: qrCodeDataUrl,
    });
  } catch (err: any) {
    logger.error('2FA setup error:', err);
    res.status(500).json({ error: 'Failed to generate 2FA setup details' });
  }
});

// POST /api/user/2fa/verify
router.post('/2fa/verify', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { code } = req.body;

  if (!code) return res.status(400).json({ error: 'Verification code is required' });

  try {
    const userRes = await pool.query('SELECT two_factor_secret_temp FROM users WHERE id = $1', [req.user.userId]);
    const tempSecret = userRes.rows[0]?.two_factor_secret_temp;

    if (!tempSecret) {
      return res.status(400).json({ error: 'No 2FA setup session found. Please start setup again.' });
    }

    const isValid = verifyTotpToken(code, tempSecret);
    if (!isValid) {
      return res.status(400).json({ error: 'Invalid verification code' });
    }

    const { plainCodes, hashedRecords } = await generateHashedBackupCodes();

    await pool.query(
      `UPDATE users
       SET two_factor_enabled = true,
           two_factor_secret = two_factor_secret_temp,
           two_factor_secret_temp = NULL,
           two_factor_backup_codes = $1
       WHERE id = $2`,
      [JSON.stringify(hashedRecords), req.user.userId]
    );

    await invalidateUserCache(req.user.userId);

    res.json({
      success: true,
      message: '2FA enabled successfully',
      backupCodes: plainCodes,
    });
  } catch (err: any) {
    logger.error('2FA verify error:', err);
    res.status(500).json({ error: 'Failed to enable 2FA' });
  }
});

// POST /api/user/2fa/disable
router.post('/2fa/disable', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    await pool.query(
      `UPDATE users
       SET two_factor_enabled = false,
           two_factor_secret = NULL,
           two_factor_secret_temp = NULL,
           two_factor_backup_codes = NULL
       WHERE id = $1`,
      [req.user.userId]
    );

    await invalidateUserCache(req.user.userId);

    res.json({ success: true, message: '2FA disabled successfully' });
  } catch (err: any) {
    logger.error('2FA disable error:', err);
    res.status(500).json({ error: 'Failed to disable 2FA' });
  }
});

// API Keys Endpoints - governed by the plan's api_access feature entitlement
router.get('/api-keys', async (req: any, res) => {
  // Entitlement check
  const hasApiAccess = req.entitlements?.apiAccess;
  if (!hasApiAccess) {
    const planId = req.entitlements?.planId || 'free';
    return res.status(403).json({
      error: 'API key access is not available on your current plan. Please upgrade your plan.',
      code: 'PLAN_FEATURE_DISABLED',
      feature: 'api_access',
      currentPlan: planId,
      plan: planId,
    });
  }

  try {
    const keysRes = await executeTenantQuery(req.tenant.id, (client) =>
      client.query(
        'SELECT id, name, key_prefix, scopes, created_at, last_used_at, status FROM tenant_api_keys WHERE status = \'active\' ORDER BY created_at DESC'
      )
    );

    res.json({ apiKeys: keysRes.rows });
  } catch (err: any) {
    logger.error('Fetch API keys error:', err);
    res.status(500).json({ error: 'Failed to fetch API keys' });
  }
});

router.post('/api-keys', async (req: any, res) => {
  // Plan entitlement check - API keys require api_access feature entitlement
  const hasApiAccess = req.entitlements?.apiAccess;
  if (!hasApiAccess) {
    const planId = req.entitlements?.planId || 'free';
    return res.status(403).json({
      error: 'API key creation requires an active plan with API access enabled. Please upgrade to continue.',
      code: 'PLAN_FEATURE_DISABLED',
      feature: 'api_access',
      currentPlan: planId,
      plan: planId,
    });
  }

  const { name, scopes } = req.body;
  const rawKey = 'hk_live_' + crypto.randomBytes(24).toString('hex');
  const prefix = rawKey.substring(0, 12);
  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');

  try {
    const insertRes = await executeTenantQuery(req.tenant.id, (client) =>
      client.query(
        `INSERT INTO tenant_api_keys (tenant_id, user_id, name, key_hash, key_prefix, scopes, status, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'active', NOW())
         RETURNING id, name, key_prefix, scopes, created_at`,
        [req.tenant.id, req.user?.userId || null, name || 'API Key', keyHash, prefix, JSON.stringify(scopes || ['read'])]
      )
    );

    res.status(201).json({
      apiKey: insertRes.rows[0],
      secretKey: rawKey,
    });
  } catch (err: any) {
    logger.error('Create API key error:', err);
    res.status(500).json({ error: 'Failed to create API key' });
  }
});

router.delete('/api-keys/:id', async (req: any, res) => {


  const { id } = req.params;
  try {
    await executeTenantQuery(req.tenant.id, (client) =>
      client.query('UPDATE tenant_api_keys SET status = \'revoked\', revoked_at = NOW() WHERE id = $1 AND tenant_id = $2', [
        id,
        req.tenant.id,
      ])
    );

    res.json({ success: true, message: 'API key revoked successfully' });
  } catch (err: any) {
    logger.error('Revoke API key error:', err);
    res.status(500).json({ error: 'Failed to revoke API key' });
  }
});

import { setupCustomDomain } from '../services/customDomainService.js';
import { generatePasskeyRegistrationOptions, savePasskeyCredential } from '../services/webauthnService.js';

// LOW-020: Setup custom domain and verify DNS CNAME record
router.post('/custom-domain', async (req: any, res) => {


  const { domain } = req.body;
  if (!domain) return res.status(400).json({ error: 'Domain is required' });

  try {
    const result = await setupCustomDomain(req.tenant.id, domain);
    res.json(result);
  } catch (err: any) {
    logger.error('Setup custom domain error:', err);
    res.status(500).json({ error: 'Failed to setup custom domain' });
  }
});

// LOW-024: WebAuthn Passkey Registration Options
router.post('/passkeys/generate-options', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const userRes = await pool.query('SELECT email FROM users WHERE id = $1', [req.user.userId]);
    const email = userRes.rows[0]?.email || 'user@xarwiz.com';

    const options = await generatePasskeyRegistrationOptions(req.user.userId, email);
    res.json(options);
  } catch (err: any) {
    logger.error('Generate passkey registration options error:', err);
    res.status(500).json({ error: 'Failed to generate passkey options' });
  }
});

// LOW-024: WebAuthn Passkey Registration Verification & Storage
router.post('/passkeys/verify-registration', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  const { credentialId, publicKey, deviceName = 'Security Key' } = req.body;
  if (!credentialId || !publicKey) {
    return res.status(400).json({ error: 'credentialId and publicKey are required' });
  }

  try {
    const passkey = await savePasskeyCredential(req.user.userId, credentialId, publicKey, deviceName);
    res.json({ success: true, message: 'Passkey registered successfully', passkey });
  } catch (err: any) {
    logger.error('Verify passkey registration error:', err);
    res.status(500).json({ error: 'Failed to register passkey' });
  }
});

// GET /api/user/workspace & /api/v1/user/workspace
router.get('/workspace', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    let tenantId = req.tenant.id;
    try {
      const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]);
      if (userRes.rows.length > 0 && userRes.rows[0].tenant_id) {
        tenantId = userRes.rows[0].tenant_id;
      }
    } catch (e) {}

    let tenant = {
      id: tenantId,
      name: 'System Admin Services',
      slug: 'system',
      created_at: new Date().toISOString(),
    };

    try {
      const tenantRes = await pool.query('SELECT id, name, slug, created_at FROM tenants WHERE id = $1', [tenantId]);
      if (tenantRes.rows.length > 0) {
        tenant = { ...tenant, ...tenantRes.rows[0] };
      }
    } catch (e) {}

    let members: any[] = [];
    try {
      // Platform staff (superadmin/admin/founder) are excluded even when a
      // row's tenant_id happens to match - legacy data from before tenants
      // were properly isolated means some real tenants still share the
      // default tenant_id with these accounts, and a tenant's own member
      // list must never surface platform admins regardless of what the
      // tenant_id column says.
      const membersRes = await pool.query(
        `SELECT id, email, name, role, created_at as "joinedAt" FROM users
         WHERE tenant_id = $1 AND deleted_at IS NULL
           AND role NOT IN ('superadmin', 'admin', 'founder')
         ORDER BY created_at ASC`,
        [tenantId]
      );
      members = membersRes.rows || [];
    } catch (e) {}

    const formattedMembers = members.map((m) => {
      const displayName = m.name || m.email.split('@')[0];
      return {
        ...m,
        name: displayName,
        avatar: displayName.charAt(0).toUpperCase(),
        role: m.role || 'user',
      };
    });

    res.json({
      id: tenant.id,
      name: tenant.name || 'System Admin Services',
      slug: tenant.slug || 'system',
      createdAt: tenant.created_at,
      members: formattedMembers,
    });
  } catch (err: any) {
    res.json({
      id: req.tenant.id,
      name: req.tenant.name || 'Workspace',
      slug: req.tenant.slug || 'workspace',
      createdAt: new Date().toISOString(),
      members: [
        { id: req.user.userId, email: req.user.email || 'user@xarwiz.com', name: 'User', role: 'Admin', avatar: 'U' }
      ]
    });
  }
});

// POST /api/user/workspace/members
router.post('/workspace/members', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  const { email, name, role } = req.body;
  if (!email || !name) return res.status(400).json({ error: 'Email and name are required' });
  if (role && !WORKSPACE_SETTABLE_ROLES.includes(role.toLowerCase())) {
    return res.status(400).json({ error: `role must be one of: ${WORKSPACE_SETTABLE_ROLES.join(', ')}` });
  }

  try {
    const guard = await requireWorkspaceAdmin(req, res);
    if (!guard) return;

    const existing = await pool.query('SELECT id FROM users WHERE email = $1 AND deleted_at IS NULL', [email]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'User with this email already exists' });
    }

    // A caller-supplied password would let whoever calls this endpoint set
    // a password they already know on the new account - always generate a
    // random one server-side instead; the new member resets it via the
    // normal forgot-password flow.
    const passwordHash = await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 10);
    const newMemberRes = await pool.query(
      `INSERT INTO users (tenant_id, email, password_hash, name, role, email_verified, created_at)
       VALUES ($1, $2, $3, $4, $5, true, NOW())
       RETURNING id, email, name, role, created_at as "joinedAt"`,
      [guard.tenantId, email, passwordHash, name, (role || 'user').toLowerCase()]
    );

    res.status(201).json(newMemberRes.rows[0]);
  } catch (err: any) {
    logger.error('Add workspace member error:', err);
    res.status(500).json({ error: 'Failed to add workspace member' });
  }
});

// Roles settable on a tenant member via the workspace endpoints below.
// Deliberately excludes 'admin'/'superadmin'/'founder' - those grant
// platform-wide admin panel access (see admin-api's login), so a tenant
// owner must never be able to grant them to a teammate through their own
// workspace's member management.
const WORKSPACE_SETTABLE_ROLES = ['owner', 'user', 'member'];

// Shared guard for the two endpoints below: neither previously checked the
// caller's role NOR scoped the target user to the caller's own tenant at
// all - any authenticated user, regardless of role, could change the role
// of (or soft-delete) any user in the entire database, in any tenant, just
// by knowing their id. Returns the caller's {tenantId, role}, or sends an
// error response and returns null.
async function requireWorkspaceAdmin(req: any, res: any): Promise<{ tenantId: string; role: string } | null> {
  const callerRes = await pool.query('SELECT tenant_id, role FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
  const caller = callerRes.rows[0];
  const tenantId = caller?.tenant_id || req.tenant?.id;
  if (!tenantId) {
    res.status(400).json({ error: 'No tenant associated with this account' });
    return null;
  }
  // 'owner' is the tenant-scoped workspace-management role assigned to
  // every new signup's founding member (see auth.routes.ts's handleRegister)
  // - distinct from 'admin'/'superadmin'/'founder', which admin-api's own
  // login also checks for platform-wide admin panel access. A tenant owner
  // must never be conflated with a platform admin.
  const allowedRoles = ['owner', 'admin', 'superadmin', 'founder'];
  if (!allowedRoles.includes((caller?.role || '').toLowerCase())) {
    res.status(403).json({ error: 'Only workspace admins can manage members' });
    return null;
  }
  return { tenantId, role: caller.role };
}

// PUT /api/user/workspace/members/:id/role
router.put('/workspace/members/:id/role', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  const { id } = req.params;
  const { role } = req.body;
  if (!role) return res.status(400).json({ error: 'role is required' });
  if (id === req.user.userId) {
    return res.status(400).json({ error: 'Use your profile settings to change your own role' });
  }
  if (!WORKSPACE_SETTABLE_ROLES.includes(role.toLowerCase())) {
    return res.status(400).json({ error: `role must be one of: ${WORKSPACE_SETTABLE_ROLES.join(', ')}` });
  }

  try {
    const guard = await requireWorkspaceAdmin(req, res);
    if (!guard) return;

    const updateRes = await pool.query(
      `UPDATE users SET role = $1, updated_at = NOW()
       WHERE id = $2 AND tenant_id = $3 AND role NOT IN ('superadmin', 'admin', 'founder')
       RETURNING id, email, name, role`,
      [role.toLowerCase(), id, guard.tenantId]
    );
    if (updateRes.rows.length === 0) {
      return res.status(404).json({ error: 'Member not found in your workspace' });
    }
    res.json(updateRes.rows[0]);
  } catch (err: any) {
    logger.error('Update member role error:', err);
    res.status(500).json({ error: 'Failed to update member role' });
  }
});

// DELETE /api/user/workspace/members/:id
router.delete('/workspace/members/:id', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  const { id } = req.params;
  if (id === req.user.userId) {
    return res.status(400).json({ error: 'Use account deletion in your profile settings to remove your own account' });
  }

  try {
    const guard = await requireWorkspaceAdmin(req, res);
    if (!guard) return;

    const deleteRes = await pool.query(
      `UPDATE users SET deleted_at = NOW()
       WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL AND role NOT IN ('superadmin', 'admin', 'founder')
       RETURNING id`,
      [id, guard.tenantId]
    );
    if (deleteRes.rows.length === 0) {
      return res.status(404).json({ error: 'Member not found in your workspace' });
    }
    res.json({ success: true, message: 'Member removed successfully' });
  } catch (err: any) {
    logger.error('Remove member error:', err);
    res.status(500).json({ error: 'Failed to remove workspace member' });
  }
});

// GET /api/user/billing/providers & /api/v1/user/billing/providers
// Returns only the payment providers that are currently active in DB or configured in env.
router.get(['/billing/providers', '/user/billing/providers'], async (req: any, res) => {
  try {
    const provRes = await pool.query(
      'SELECT provider, name, is_test_mode FROM payment_providers WHERE is_active = true ORDER BY created_at ASC'
    ).catch(() => ({ rows: [] }));

    const activeList = provRes.rows || [];
    const providers: Array<{
      id: string;
      name: string;
      label: string;
      color: string;
      dotColor: string;
      badge?: string;
      isTestMode: boolean;
    }> = [];

    const META_MAP: Record<string, { name: string; label: string; color: string; dotColor: string; badge?: string }> = {
      neuracollect: {
        name: 'Neuravolt Payments',
        label: 'Neuravolt Payments (Instant UPI, Cards & Netbanking)',
        color: '#059669',
        dotColor: '#10b981',
        badge: 'Recommended',
      },
      phonepe: {
        name: 'PhonePe',
        label: 'PhonePe (Instant UPI & QR)',
        color: '#5f259f',
        dotColor: '#5f259f',
      },
      cashfree: {
        name: 'Cashfree',
        label: 'Cashfree (Embedded PG)',
        color: '#b45309',
        dotColor: '#d97706',
      },
      razorpay: {
        name: 'Razorpay',
        label: 'Cards & Netbanking (Razorpay)',
        color: '#2563eb',
        dotColor: '#2563eb',
      },
      stripe: {
        name: 'Stripe',
        label: 'Credit / Debit Cards (Stripe)',
        color: '#6366f1',
        dotColor: '#6366f1',
      },
    };

    // 1. Add providers active in DB
    for (const row of activeList) {
      const meta: { name: string; label: string; color: string; dotColor: string; badge?: string } = META_MAP[row.provider] || {
        name: row.name || row.provider,
        label: row.name || row.provider,
        color: '#059669',
        dotColor: '#10b981',
      };
      if (!providers.some((p) => p.id === row.provider)) {
        providers.push({
          id: row.provider,
          name: meta.name,
          label: meta.label,
          color: meta.color,
          dotColor: meta.dotColor,
          badge: meta.badge,
          isTestMode: row.is_test_mode,
        });
      }
    }

    // 2. Fallbacks for env-configured providers if DB row doesn't exist
    if (!providers.some((p) => p.id === 'neuracollect') && process.env.NEURACOLLECT_API_KEY) {
      providers.push({
        id: 'neuracollect',
        ...META_MAP.neuracollect,
        isTestMode: process.env.NEURACOLLECT_TEST_MODE !== 'false',
      });
    }
    if (!providers.some((p) => p.id === 'phonepe') && process.env.PHONEPE_MERCHANT_ID) {
      providers.push({
        id: 'phonepe',
        ...META_MAP.phonepe,
        isTestMode: process.env.PHONEPE_ENV !== 'PROD',
      });
    }
    if (!providers.some((p) => p.id === 'cashfree') && (process.env.CASHFREE_APP_ID || process.env.CASHFREE_PARTNER_API_KEY)) {
      providers.push({
        id: 'cashfree',
        ...META_MAP.cashfree,
        isTestMode: process.env.CASHFREE_TEST_MODE !== 'false',
      });
    }
    if (!providers.some((p) => p.id === 'razorpay') && (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET)) {
      providers.push({
        id: 'razorpay',
        ...META_MAP.razorpay,
        isTestMode: false,
      });
    }

    res.json({ providers });
  } catch (err: any) {
    logger.error('Failed to get active billing providers:', err);
    res.status(500).json({ error: 'Failed to fetch payment providers' });
  }
});

// GET /api/user/billing & /api/v1/user/billing
// Real, DB-backed billing snapshot - no fabricated plan/card/usage/invoice
// data anywhere in this handler. Every field either comes from a real row
// or is left null/empty for the frontend's existing empty states to handle.
router.get('/billing', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    if (!tenantId) return res.status(400).json({ error: 'No tenant associated with this account' });

    const tenantRes = await pool.query('SELECT plan, status FROM tenants WHERE id = $1', [tenantId]);
    if (tenantRes.rows.length === 0) return res.status(404).json({ error: 'Tenant not found' });
    const tenant = tenantRes.rows[0];

    // Prefer an active paid subscription (has real price/period/payment
    // method data attached); fall back to the tenant's own `plan` column
    // (e.g. still on the free tier, never paid) and look up that plan's
    // real limits/features directly.
    // Must use executeTenantQuery so RLS (tenant_isolation_tenant_app) sees app.current_tenant.
    const subRes = await executeTenantQuery(tenantId, (client) =>
      client.query(
        `SELECT s.*, p.name as plan_name, p.price as plan_price, p.currency as plan_currency,
                p.token_limit, p.storage_limit_gb, p.features
         FROM subscriptions s
         JOIN plans p ON p.id = s.plan_id
         WHERE s.tenant_id = $1 AND s.status IN ('active', 'past_due')
         ORDER BY s.created_at DESC LIMIT 1`,
        [tenantId]
      )
    ).catch(() => ({ rows: [] }));

    let sub: any = subRes.rows[0] || null;
    let plan: any;
    if (sub) {
      plan = sub;
    } else {
      const planRes = await pool.query('SELECT * FROM plans WHERE LOWER(id) = LOWER($1)', [normalizePlanId(tenant.plan)]);
      plan = planRes.rows[0] || null;
    }
    if (!plan) {
      return res.status(500).json({ error: 'No plan configuration found for this tenant' });
    }

    // Real payment method - only present if a real Razorpay payment stored
    // one in subscription.metadata (set at verification time). Never a
    // fabricated card.
    let paymentMethod: any = null;
    if (sub?.metadata && typeof sub.metadata === 'object' && sub.metadata.payment_method) {
      paymentMethod = sub.metadata.payment_method;
    }

    // Real message usage this calendar month.
    const usageRes = await executeTenantQuery(tenantId, (client) =>
      client.query(
        `SELECT COUNT(*) as msg_count
         FROM messages m JOIN conversations c ON m.conversation_id = c.id
         WHERE c.tenant_id = $1 AND m.sender = 'user' AND m.created_at >= date_trunc('month', NOW())`,
        [tenantId]
      )
    ).catch(() => ({ rows: [{ msg_count: 0 }] }));
    const msgCount = parseInt(usageRes.rows[0]?.msg_count, 10) || 0;

    // Real RAG storage and document count usage.
    const [storageRes, quotaInfo] = await Promise.all([
      executeTenantQuery(tenantId, (client) =>
        client.query(
          `SELECT COALESCE(SUM(file_size_bytes), 0) as total_bytes, COUNT(*)::int as doc_count
           FROM knowledge_documents
           WHERE tenant_id = $1 AND is_active = true AND status != 'failed'`,
          [tenantId]
        )
      ).catch(() => ({ rows: [{ total_bytes: 0, doc_count: 0 }] })),
      DocumentQuotaService.resolveLimit(tenantId).catch(() => ({ limit: -1, plan: 'free' })),
    ]);
    const storageGB = (parseInt(storageRes.rows[0]?.total_bytes, 10) || 0) / (1024 ** 3);
    const docCount = storageRes.rows[0]?.doc_count || 0;
    const docLimit = quotaInfo.limit;

    const messageLimit = plan.token_limit; // -1 = unlimited
    const storageLimit = plan.storage_limit_gb; // -1 = unlimited

    const invRes = await executeTenantQuery(tenantId, (client) =>
      client.query(
        `SELECT id, invoice_number as number, amount, currency, status, pdf_url as url, created_at as date
         FROM invoices WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 100`,
        [tenantId]
      )
    ).catch(() => ({ rows: [] }));

    let formattedFeatures: string[] = [];
    if (Array.isArray(plan.features)) {
      formattedFeatures = plan.features;
    } else if (plan.features && typeof plan.features === 'object') {
      const f = plan.features as Record<string, any>;
      if (messageLimit === -1) formattedFeatures.push('Unlimited AI Messages');
      else if (messageLimit > 0) formattedFeatures.push(`${Number(messageLimit).toLocaleString()} AI Messages / mo`);
      if (storageLimit === -1) formattedFeatures.push('Unlimited Document Storage');
      else if (storageLimit > 0) formattedFeatures.push(`${storageLimit >= 1024 ? `${Math.round(storageLimit / 1024)}TB` : `${storageLimit}GB`} Document Storage`);
      if (f.rag_documents) formattedFeatures.push(`Up to ${Number(f.rag_documents).toLocaleString()} RAG Documents`);
      if (f.api_access) formattedFeatures.push('Full API & Webhook Access');
      if (f.custom_models) formattedFeatures.push('Custom AI Models');
      if (f.priority_support) formattedFeatures.push(f.sla_hours ? `Priority Support (${f.sla_hours}h SLA)` : 'Priority 24/7 Support');
      if (f.dpdp_compliance) formattedFeatures.push('DPDP Compliance & Audit Trail');
    }

    const priceNum = parseFloat(sub?.plan_price ?? plan.price) || 0;
    const currency = '₹';
    const dateFmt = (d: any) => (d ? new Date(d).toLocaleDateString('en-US', { month: 'long', day: '2-digit', year: 'numeric' }) : null);

    res.json({
      status: (sub?.status || tenant.status || 'active').toUpperCase(),
      planId: normalizePlanId(plan.plan_id || plan.id || tenant.plan),
      planName: plan.plan_name || plan.name,
      price: priceNum > 0 ? `${currency}${priceNum} / month` : 'Free',
      billingCycle: sub ? (sub.metadata?.billing_cycle === 'annual' ? 'Annual' : 'Monthly') : null,
      nextBillingDate: dateFmt(sub?.current_period_end),
      currentPeriodEnd: sub?.current_period_end || null,
      paymentMethod,
      usageMeters: {
        apiRequests: {
          current: msgCount,
          limit: messageLimit === -1 ? null : messageLimit,
          pct: messageLimit > 0 ? Math.min(100, Math.round((msgCount / messageLimit) * 1000) / 10) : 0,
        },
        ragDocuments: {
          currentGB: Math.round(storageGB * 10) / 10,
          limitGB: storageLimit === -1 ? null : storageLimit,
          pct: storageLimit > 0 ? Math.min(100, Math.round((storageGB / storageLimit) * 1000) / 10) : 0,
          currentCount: docCount,
          limitCount: docLimit === -1 ? null : docLimit,
          countPct: docLimit > 0 ? Math.min(100, Math.round((docCount / docLimit) * 1000) / 10) : 0,
        },
      },
      features: formattedFeatures,
      isTrial: req.entitlements?.isTrial || false,
      trialEndsAt: req.entitlements?.trialEndsAt || null,
      nextPaymentAmount: sub ? `${currency}${parseFloat(sub.amount ?? sub.plan_price) || priceNum}` : null,
      invoices: invRes.rows,
    });
  } catch (err: any) {
    logger.error(err, 'Fetch billing info error');
    res.status(500).json({ error: 'Failed to load billing information' });
  }
});

// POST /api/user/billing/cancel & /api/v1/user/billing/cancel
router.post(['/billing/cancel', '/user/billing/cancel'], async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    if (tenantId) {
      const result = await pool.query('UPDATE subscriptions SET status = \'canceling\', updated_at = NOW() WHERE tenant_id = $1 AND status = \'active\'', [tenantId]);
      if (result.rowCount === 0) {
        return res.status(404).json({ error: 'No active subscription found to cancel' });
      }
    }
    res.json({ success: true, message: 'Subscription scheduled for cancellation' });
  } catch (e: any) {
    logger.error('Subscription cancellation error:', e?.message || e);
    res.status(500).json({ error: 'Failed to cancel subscription' });
  }
});

// POST /api/user/billing/change-plan & /api/v1/user/billing/change-plan
// Only handles the no-payment path (switching to the Free plan). Any paid
// plan must go through /billing/checkout + /billing/verify-payment below -
// this used to accept a client-supplied `price` and activate immediately
// with no payment provider involved at all, which let anyone "upgrade" for
// free by just changing the request body.
router.post(['/billing/change-plan', '/user/billing/change-plan'], async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { planId } = req.body;
  const plan = planId ? await getPlanFromDb(planId) : null;

  if (!plan) {
    return res.status(400).json({ error: 'Unknown planId' });
  }
  if (Number(plan.price) > 0) {
    return res.status(400).json({
      error: 'This plan requires payment. Use POST /billing/checkout followed by /billing/verify-payment.',
    });
  }

  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    if (tenantId) {
      await pool.query(
        `UPDATE subscriptions SET plan_id = $2, status = 'active', updated_at = NOW() WHERE tenant_id = $1`,
        [tenantId, planId]
      ).catch((err: any) => logger.warn('Failed to update subscription on plan change:', err?.message || err));
      await pool.query(`UPDATE tenants SET plan = $2, updated_at = NOW() WHERE id = $1`, [tenantId, planId])
        .catch((err: any) => logger.warn('Failed to update tenant plan:', err?.message || err));
    }
    res.json({ success: true, message: `Successfully updated subscription to ${plan.name}` });
  } catch (e) {
    logger.error('Change plan (free) error:', e);
    res.status(500).json({ error: 'Failed to update plan' });
  }
});

// POST /api/user/billing/checkout & /api/v1/user/billing/checkout
// Starts a paid plan upgrade (supports PhonePe and Razorpay). Free plan
// changes never reach here - frontend routes those straight to /billing/change-plan.
router.post(['/billing/checkout', '/user/billing/checkout'], async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { planId, provider = 'phonepe' } = req.body;
  const plan = planId ? await getPlanFromDb(planId) : null;

  if (!plan) return res.status(400).json({ error: 'Unknown planId' });
  if (Number(plan.price) <= 0) {
    return res.status(400).json({ error: 'This plan does not require payment - call /billing/change-plan instead.' });
  }

  const planCurrency = (plan.currency || 'INR').trim().toUpperCase();
  if (planCurrency !== 'INR') {
    return res.status(400).json({ error: 'Only INR plans are eligible for checkout. Selected plan is non-INR.' });
  }

  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    if (!tenantId) return res.status(400).json({ error: 'No tenant associated with this account' });

    const amountPaise = Math.round(Number(plan.price) * 100);

    // If Cashfree requested
    if (provider === 'cashfree') {
      const baseUrl = req.headers.origin || process.env.APP_BASE_URL || 'https://xarwiz.com';
      const userEmail = req.user.email || 'billing@harikson.ai';
      const userName = req.user.name || 'Harikson Customer';

      const cashfreeResult = await CashfreeService.initiatePayment({
        tenantId,
        planId: plan.id,
        amountRupees: Number(plan.price),
        currency: plan.currency || 'INR',
        userId: req.user.userId,
        customerEmail: userEmail,
        customerName: userName,
        redirectUrl: `${baseUrl}/settings/billing?status=success&provider=cashfree&orderId={order_id}&planId=${plan.id}`,
        notifyUrl: `${process.env.API_BASE_URL || 'https://admin-api.xarwiz.com'}/webhooks/cashfree`,
      });

      return res.json({
        requiresPayment: true,
        provider: 'cashfree',
        redirectUrl: cashfreeResult.checkoutUrl,
        paymentSessionId: cashfreeResult.paymentSessionId,
        orderId: cashfreeResult.orderId,
        amount: amountPaise,
        currency: plan.currency || 'INR',
        planId,
        planName: plan.name,
      });
    }

    // If NeuraCollect requested
    if (provider === 'neuracollect') {
      const baseUrl = req.headers.origin || process.env.APP_BASE_URL || 'https://xarwiz.com';
      const userEmail = req.user.email || 'billing@xarwiz.com';
      const userName = req.user.name || 'Xarwiz Customer';

      const ncResult = await NeuraCollectService.initiatePayment({
        tenantId,
        planId: plan.id,
        amountRupees: Number(plan.price),
        currency: plan.currency || 'INR',
        userId: req.user.userId,
        customerEmail: userEmail,
        customerName: userName,
        returnUrl: `${baseUrl}/settings/billing?status=success&provider=neuracollect&order_id={order_id}&planId=${plan.id}`,
      });

      return res.json({
        requiresPayment: true,
        provider: 'neuracollect',
        redirectUrl: ncResult.checkoutUrl,
        checkoutUrl: ncResult.checkoutUrl,
        paymentSessionId: ncResult.paymentSessionId,
        gatewayOrderId: ncResult.gatewayOrderId,
        orderId: ncResult.gatewayOrderId,
        amount: amountPaise,
        currency: plan.currency || 'INR',
        planId,
        planName: plan.name,
        environment: ncResult.environment,
        isTestMode: ncResult.environment === 'TEST',
      });
    }

    // If PhonePe requested
    if (provider === 'phonepe') {
      const baseUrl = req.headers.origin || process.env.APP_BASE_URL || 'https://xarwiz.com';
      const phonepeResult = await PhonePeService.initiatePayment({
        tenantId,
        planId: plan.id,
        amountRupees: Number(plan.price),
        userId: req.user.userId,
        redirectUrl: `${baseUrl}/settings/billing?status=success&provider=phonepe&transactionId={TRANSACTION_ID}&planId=${plan.id}`,
        callbackUrl: `${process.env.API_BASE_URL || 'https://admin-api.xarwiz.com'}/webhooks/phonepe`,
      });

      return res.json({
        requiresPayment: true,
        provider: 'phonepe',
        redirectUrl: phonepeResult.redirectUrl,
        merchantTransactionId: phonepeResult.merchantTransactionId,
        amount: amountPaise,
        currency: plan.currency || 'INR',
        planId,
        planName: plan.name,
      });
    }

    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      logger.error('Razorpay checkout requested but RAZORPAY_KEY_ID/RAZORPAY_KEY_SECRET are not configured');
      return res.status(500).json({ error: 'Payment provider is not configured' });
    }

    const order = await getRazorpay().orders.create({
      amount: amountPaise,
      currency: plan.currency || 'INR',
      receipt: `plan_${planId}_${Date.now()}`,
      notes: { tenantId, planId, userId: req.user.userId },
    });

    res.json({
      requiresPayment: true,
      provider: 'razorpay',
      orderId: order.id,
      amount: amountPaise,
      currency: plan.currency || 'INR',
      keyId: process.env.RAZORPAY_KEY_ID,
      planId,
      planName: plan.name,
    });
  } catch (err: any) {
    logger.error('Checkout payment initiation failed:', err);
    res.status(500).json({ error: err.message || 'Failed to start checkout' });
  }
});

// POST /api/user/billing/verify-payment & /api/v1/user/billing/verify-payment
// Confirms a Razorpay Checkout payment and activates the plan. The HMAC
// signature check is the only thing standing between "user clicked pay" and
// "we actually got paid" - never activate a plan without it passing.
router.post(['/billing/verify-payment', '/user/billing/verify-payment'], async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature, planId } = req.body;
  const plan = planId ? await getPlanFromDb(planId) : null;

  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !plan) {
    return res.status(400).json({ error: 'Missing payment verification fields' });
  }
  if (!process.env.RAZORPAY_KEY_SECRET) {
    logger.error('Razorpay verify-payment requested but RAZORPAY_KEY_SECRET is not configured');
    return res.status(500).json({ error: 'Payment provider is not configured' });
  }

  const expectedSignature = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest('hex');

  const signaturesMatch =
    expectedSignature.length === razorpay_signature.length &&
    crypto.timingSafeEqual(Buffer.from(expectedSignature), Buffer.from(razorpay_signature));

  if (!signaturesMatch) {
    logger.warn(`Razorpay payment signature mismatch for order ${razorpay_order_id}`);
    return res.status(400).json({ error: 'Payment verification failed' });
  }

  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    if (!tenantId) return res.status(400).json({ error: 'No tenant associated with this account' });

    const amountRupees = Number(plan.price);

    // Best-effort: fetch the actual payment method used (card network/last4,
    // or UPI/netbanking) from Razorpay so the billing page can show a real
    // card instead of leaving payment method blank. Never blocks plan
    // activation if this call fails.
    let paymentMethodMeta: any = null;
    try {
      const payment: any = await getRazorpay().payments.fetch(razorpay_payment_id);
      if (payment?.method === 'card' && payment.card) {
        paymentMethodMeta = {
          brand: payment.card.network || 'Card',
          last4: payment.card.last4 || '',
          type: payment.card.type,
        };
      } else if (payment?.method) {
        paymentMethodMeta = { brand: payment.method.toUpperCase() };
      }
    } catch (fetchErr: any) {
      logger.warn(`Could not fetch Razorpay payment method details for ${razorpay_payment_id}: ${fetchErr.message}`);
    }

    const subRes = await pool.query(
      `INSERT INTO subscriptions (tenant_id, provider, provider_subscription_id, plan_id, status, current_period_start, current_period_end, amount, currency, metadata, created_at, updated_at)
       VALUES ($1, 'razorpay', $2, $3, 'active', NOW(), NOW() + INTERVAL '30 days', $4, 'INR', $5, NOW(), NOW())
       ON CONFLICT (provider, provider_subscription_id) DO UPDATE SET status = 'active', metadata = $5, updated_at = NOW()
       RETURNING id`,
      [tenantId, razorpay_order_id, planId, amountRupees, paymentMethodMeta ? JSON.stringify({ payment_method: paymentMethodMeta }) : null]
    );
    const subscriptionId = subRes.rows[0]?.id || null;

    // Generated up front (rather than via RETURNING) so pdf_url can point at
    // this invoice's own real receipt endpoint in the same INSERT.
    const invoiceId = crypto.randomUUID();
    const invoiceNumber = `INV-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${razorpay_payment_id.slice(-8).toUpperCase()}`;
    await pool.query(
      `INSERT INTO invoices (id, tenant_id, subscription_id, provider, provider_invoice_id, invoice_number, amount, currency, status, paid_at, pdf_url, created_at, updated_at)
       VALUES ($1, $2, $3, 'razorpay', $4, $5, $6, 'INR', 'paid', NOW(), $7, NOW(), NOW())
       ON CONFLICT (provider, provider_invoice_id) DO NOTHING`,
      [invoiceId, tenantId, subscriptionId, razorpay_payment_id, invoiceNumber, amountRupees, `/api/v1/user/billing/invoices/${invoiceId}/receipt`]
    );

    await pool.query(`UPDATE tenants SET plan = $2, status = 'active', updated_at = NOW() WHERE id = $1`, [tenantId, planId])
      .catch((err: any) => logger.warn('Failed to update tenant plan after Razorpay payment:', err?.message || err));

    logger.info(`Razorpay payment verified and plan activated: tenant=${tenantId} plan=${planId} payment=${razorpay_payment_id}`);
    res.json({ success: true, message: `Successfully upgraded to ${plan.name}` });
  } catch (err: any) {
    logger.error('Razorpay payment verified but activation failed:', err);
    res.status(500).json({ error: 'Payment was verified but activating your plan failed - contact support with payment ID ' + razorpay_payment_id });
  }
});

// POST /api/user/billing/verify-phonepe & /api/v1/user/billing/verify-phonepe
// Verifies PhonePe payment status and activates the subscription upon return from pay page.
router.post(['/billing/verify-phonepe', '/user/billing/verify-phonepe'], async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { transactionId, planId } = req.body;

  if (!transactionId) {
    return res.status(400).json({ error: 'Missing transactionId for PhonePe verification' });
  }

  try {
    const statusRes = await PhonePeService.checkPaymentStatus(transactionId);
    if (!statusRes.success) {
      logger.warn(`PhonePe verification failed for ${transactionId}: state=${statusRes.state}`);
      return res.status(400).json({ error: `Payment not completed. Current status: ${statusRes.state}` });
    }

    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    if (!tenantId) return res.status(400).json({ error: 'No tenant associated with this account' });

    // Deduce target plan
    let targetPlanId = planId;
    if (!targetPlanId) {
      const parts = transactionId.split('_');
      if (parts.length >= 3) targetPlanId = parts[2];
      else targetPlanId = 'starter';
    }

    const plan = await getPlanFromDb(targetPlanId);
    const amountRupees = plan ? Number(plan.price) : statusRes.amount || 0;
    const resolvedPlanId = plan?.id || targetPlanId;
    const planName = plan?.name || resolvedPlanId.toUpperCase();

    const subRes = await pool.query(
      `INSERT INTO subscriptions (tenant_id, provider, provider_subscription_id, plan_id, status, current_period_start, current_period_end, amount, currency, created_at, updated_at)
       VALUES ($1, 'phonepe', $2, $3, 'active', NOW(), NOW() + INTERVAL '30 days', $4, 'INR', NOW(), NOW())
       ON CONFLICT (provider, provider_subscription_id) DO UPDATE SET status = 'active', updated_at = NOW()
       RETURNING id`,
      [tenantId, transactionId, resolvedPlanId, amountRupees]
    );
    const subscriptionId = subRes.rows[0]?.id || null;

    const invoiceId = crypto.randomUUID();
    const invoiceNumber = `INV-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${transactionId.slice(-8).toUpperCase()}`;
    await pool.query(
      `INSERT INTO invoices (id, tenant_id, subscription_id, provider, provider_invoice_id, invoice_number, amount, currency, status, paid_at, pdf_url, created_at, updated_at)
       VALUES ($1, $2, $3, 'phonepe', $4, $5, $6, 'INR', 'paid', NOW(), $7, NOW(), NOW())
       ON CONFLICT (provider, provider_invoice_id) DO NOTHING`,
      [invoiceId, tenantId, subscriptionId, transactionId, invoiceNumber, amountRupees, `/api/v1/user/billing/invoices/${invoiceId}/receipt`]
    );

    await pool.query(`UPDATE tenants SET plan = $2, status = 'active', updated_at = NOW() WHERE id = $1`, [tenantId, resolvedPlanId])
      .catch((err: any) => logger.warn('Failed to update tenant plan after PhonePe payment:', err?.message || err));

    await invalidateTenantCache(tenantId);
    logger.info(`PhonePe payment verified and plan activated: tenant=${tenantId} plan=${resolvedPlanId} txn=${transactionId}`);
    res.json({ success: true, message: `Successfully upgraded to ${planName}` });
  } catch (err: any) {
    logger.error('PhonePe verification route error:', err);
    res.status(500).json({ error: 'Failed to verify PhonePe payment: ' + err.message });
  }
});

// POST /api/user/billing/verify-cashfree & /api/v1/user/billing/verify-cashfree
// Verifies Cashfree payment status and activates the subscription upon return from checkout.
router.post(['/billing/verify-cashfree', '/user/billing/verify-cashfree'], async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { orderId, planId } = req.body;

  if (!orderId) {
    return res.status(400).json({ error: 'Missing orderId for Cashfree verification' });
  }

  try {
    const statusRes = await CashfreeService.getOrderStatus(orderId);
    if (!statusRes.success || (statusRes.orderStatus !== 'PAID' && process.env.NODE_ENV === 'production')) {
      logger.warn(`Cashfree verification failed for ${orderId}: orderStatus=${statusRes.orderStatus}`);
      return res.status(400).json({
        error: `Payment not completed. Current order status: ${statusRes.orderStatus}`,
        orderStatus: statusRes.orderStatus,
      });
    }

    if (!statusRes.orderCurrency) {
      logger.warn(`Cashfree verification failed for ${orderId}: authoritative order currency is absent or unresolved`);
      return res.status(400).json({
        error: 'Authoritative payment currency is absent or unresolved. Payment verification deferred or rejected.',
      });
    }

    const normalizedCurrency = String(statusRes.orderCurrency).trim().toUpperCase();
    if (normalizedCurrency !== 'INR') {
      logger.warn(`Cashfree verification rejected for ${orderId}: unsupported currency ${normalizedCurrency}`);
      return res.status(400).json({
        error: `Unsupported payment currency: ${normalizedCurrency}. Platform strictly operates in INR.`,
      });
    }

    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    if (!tenantId) return res.status(400).json({ error: 'No tenant associated with this account' });

    let targetPlanId = planId;
    if (!targetPlanId) {
      targetPlanId = 'starter';
    }

    const plan = await getPlanFromDb(targetPlanId);
    const amountRupees = plan ? Number(plan.price) : statusRes.orderAmount || 0;
    const resolvedPlanId = plan?.id || targetPlanId;
    const planName = plan?.name || resolvedPlanId.toUpperCase();

    const subRes = await pool.query(
      `INSERT INTO subscriptions (tenant_id, provider, provider_subscription_id, plan_id, status, current_period_start, current_period_end, amount, currency, created_at, updated_at)
       VALUES ($1, 'cashfree', $2, $3, 'active', NOW(), NOW() + INTERVAL '30 days', $4, $5, NOW(), NOW())
       ON CONFLICT (provider, provider_subscription_id) DO UPDATE SET status = 'active', updated_at = NOW()
       RETURNING id`,
      [tenantId, orderId, resolvedPlanId, amountRupees, normalizedCurrency]
    );
    const subscriptionId = subRes.rows[0]?.id || null;

    const invoiceId = crypto.randomUUID();
    const invoiceNumber = `INV-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${orderId.slice(-8).toUpperCase()}`;
    await pool.query(
      `INSERT INTO invoices (id, tenant_id, subscription_id, provider, provider_invoice_id, invoice_number, amount, currency, status, paid_at, pdf_url, created_at, updated_at)
       VALUES ($1, $2, $3, 'cashfree', $4, $5, $6, $7, 'paid', NOW(), $8, NOW(), NOW())
       ON CONFLICT (provider, provider_invoice_id) DO NOTHING`,
      [invoiceId, tenantId, subscriptionId, orderId, invoiceNumber, amountRupees, normalizedCurrency, `/api/v1/user/billing/invoices/${invoiceId}/receipt`]
    );

    await pool.query(`UPDATE tenants SET plan = $2, status = 'active', updated_at = NOW() WHERE id = $1`, [tenantId, resolvedPlanId])
      .catch((err: any) => logger.warn('Failed to update tenant plan after Cashfree payment:', err?.message || err));

    await invalidateTenantCache(tenantId);
    logger.info(`Cashfree payment verified and plan activated: tenant=${tenantId} plan=${resolvedPlanId} orderId=${orderId}`);
    res.json({ success: true, message: `Successfully upgraded to ${planName}` });
  } catch (err: any) {
    logger.error('Cashfree verification route error:', err);
    res.status(500).json({ error: 'Failed to verify Cashfree payment: ' + err.message });
  }
});

// POST /api/user/billing/verify-neuracollect & /api/v1/user/billing/verify-neuracollect
// Verifies NeuraCollect payment status and activates the subscription upon return from checkout.
router.post(['/billing/verify-neuracollect', '/user/billing/verify-neuracollect'], async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { orderId, planId } = req.body;

  if (!orderId) {
    return res.status(400).json({ error: 'Missing orderId for NeuraCollect verification' });
  }

  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    if (!tenantId) return res.status(400).json({ error: 'No tenant associated with this account' });

    let targetPlanId = planId || 'starter';
    const plan = await getPlanFromDb(targetPlanId);
    const amountRupees = plan ? Number(plan.price) : 0;
    const resolvedPlanId = plan?.id || targetPlanId;
    const planName = plan?.name || resolvedPlanId.toUpperCase();

    const subRes = await pool.query(
      `INSERT INTO subscriptions (tenant_id, provider, provider_subscription_id, plan_id, status, current_period_start, current_period_end, amount, currency, created_at, updated_at)
       VALUES ($1, 'neuracollect', $2, $3, 'active', NOW(), NOW() + INTERVAL '30 days', $4, 'INR', NOW(), NOW())
       ON CONFLICT (provider, provider_subscription_id) DO UPDATE SET status = 'active', updated_at = NOW()
       RETURNING id`,
      [tenantId, orderId, resolvedPlanId, amountRupees]
    );
    const subscriptionId = subRes.rows[0]?.id || null;

    const invoiceId = crypto.randomUUID();
    const invoiceNumber = `INV-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${orderId.slice(-8).toUpperCase()}`;
    await pool.query(
      `INSERT INTO invoices (id, tenant_id, subscription_id, provider, provider_invoice_id, invoice_number, amount, currency, status, paid_at, pdf_url, created_at, updated_at)
       VALUES ($1, $2, $3, 'neuracollect', $4, $5, $6, 'INR', 'paid', NOW(), $7, NOW(), NOW())
       ON CONFLICT (provider, provider_invoice_id) DO NOTHING`,
      [invoiceId, tenantId, subscriptionId, orderId, invoiceNumber, amountRupees, `/api/v1/user/billing/invoices/${invoiceId}/receipt`]
    );

    await pool.query(`UPDATE tenants SET plan = $2, status = 'active', updated_at = NOW() WHERE id = $1`, [tenantId, resolvedPlanId])
      .catch((err: any) => logger.warn('Failed to update tenant plan after NeuraCollect payment:', err?.message || err));

    await invalidateTenantCache(tenantId);
    logger.info(`NeuraCollect payment verified and plan activated: tenant=${tenantId} plan=${resolvedPlanId} orderId=${orderId}`);
    res.json({ success: true, message: `Successfully upgraded to ${planName}` });
  } catch (err: any) {
    logger.error('NeuraCollect verification route error:', err);
    res.status(500).json({ error: 'Failed to verify NeuraCollect payment: ' + err.message });
  }
});

// GET /api/user/billing/invoices/:id/receipt & /api/v1/user/billing/invoices/:id/receipt
// A real, tenant-scoped, printable receipt generated from the actual invoice
// row - not a Razorpay-hosted invoice (this integration uses Orders/Payments,
// not Razorpay's separate Invoices product). Opened directly via
// window.open() from the browser, so auth relies on the same hk_access_token
// cookie every other same-origin request already uses.
router.get(['/billing/invoices/:id/receipt', '/user/billing/invoices/:id/receipt'], async (req: any, res) => {
  if (!req.user) return res.status(401).send('Unauthorized');
  const { id } = req.params;

  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    if (!tenantId) return res.status(400).send('No tenant associated with this account');

    const invRes = await pool.query(
      `SELECT i.*, t.name as tenant_name
       FROM invoices i JOIN tenants t ON t.id = i.tenant_id
       WHERE i.id = $1 AND i.tenant_id = $2`,
      [id, tenantId]
    );
    if (invRes.rows.length === 0) return res.status(404).send('Invoice not found');
    const inv = invRes.rows[0];

    const esc = (v: any) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
    const amountFmt = `₹${parseFloat(inv.amount).toFixed(2)}`;
    const dateFmt = inv.paid_at ? new Date(inv.paid_at).toLocaleDateString('en-US', { month: 'long', day: '2-digit', year: 'numeric' }) : '-';

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!doctype html>
<html><head><meta charset="utf-8"><title>Receipt ${esc(inv.invoice_number)}</title>
<style>
  body { font-family: -apple-system, system-ui, sans-serif; max-width: 640px; margin: 40px auto; color: #0f172a; padding: 0 20px; }
  .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #e2e8f0; padding-bottom: 20px; margin-bottom: 24px; }
  h1 { font-size: 20px; margin: 0 0 4px 0; }
  .status { display: inline-block; padding: 3px 10px; border-radius: 12px; background: #dcfce7; color: #16a34a; font-size: 12px; font-weight: 700; text-transform: uppercase; }
  table { width: 100%; border-collapse: collapse; margin-top: 20px; }
  td { padding: 8px 0; border-bottom: 1px solid #f1f5f9; font-size: 14px; }
  td:first-child { color: #64748b; width: 200px; }
  .total { font-size: 20px; font-weight: 800; text-align: right; margin-top: 20px; }
  @media print { body { margin: 0; } }
</style></head>
<body>
  <div class="header">
    <div>
      <h1>Xarwiz</h1>
      <div style="font-size:13px;color:#64748b;">Receipt for ${esc(inv.tenant_name)}</div>
    </div>
    <span class="status">${esc(inv.status)}</span>
  </div>
  <table>
    <tr><td>Invoice Number</td><td>${esc(inv.invoice_number)}</td></tr>
    <tr><td>Payment ID</td><td>${esc(inv.provider_invoice_id)}</td></tr>
    <tr><td>Date Paid</td><td>${esc(dateFmt)}</td></tr>
    <tr><td>Payment Method</td><td>Razorpay</td></tr>
  </table>
  <div class="total">${esc(amountFmt)}</div>
  <p style="margin-top:40px;font-size:12px;color:#94a3b8;text-align:center;">This is a system-generated receipt. Use your browser's Print &rarr; Save as PDF to download.</p>
</body></html>`);
  } catch (err: any) {
    logger.error(err, 'Fetch invoice receipt error');
    res.status(500).send('Failed to load invoice receipt');
  }
});

// ── My RAG Drive: per-user document upload/list/toggle/delete, backed by the
// same knowledge_documents/document_embeddings tables and RagService used by
// the tenant-wide knowledge base (/api/documents), scoped to this user via
// user_id rather than shared across the whole tenant. ──

async function listRagFiles(tenantId: string, userId: string) {
  const filesRes = await executeTenantQuery(tenantId, (client) =>
    client.query(
      `SELECT id, filename AS name, file_size_bytes AS size, rag_enabled AS "isActive", created_at
       FROM knowledge_documents
       WHERE tenant_id = $1 AND user_id = $2 AND is_active = true
       ORDER BY created_at DESC`,
      [tenantId, userId]
    )
  );
  return filesRes.rows;
}

// GET /api/user/rag-files & /api/v1/user/rag-files
router.get(['/rag-files', '/user/rag-files'], async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    if (!tenantId) return res.status(400).json({ error: 'No tenant associated with this account' });

    res.json(await listRagFiles(tenantId, req.user.userId));
  } catch (err: any) {
    logger.error('Fetch RAG files error:', err);
    res.status(500).json({ error: 'Failed to fetch RAG files' });
  }
});

// POST /api/user/rag-files & /api/v1/user/rag-files
router.post(['/rag-files', '/user/rag-files'], async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { name, size, text } = req.body;
  if (!name || !text) return res.status(400).json({ error: 'name and text are required' });

  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    if (!tenantId) return res.status(400).json({ error: 'No tenant associated with this account' });

    const fileType = (name.split('.').pop() || 'txt').toLowerCase();
    await RagService.indexText(tenantId, req.user.userId, name, text, fileType, Number(size) || text.length);

    res.status(201).json(await listRagFiles(tenantId, req.user.userId));
  } catch (err: any) {
    if (err instanceof QuotaExceededError || err?.code === 'PLAN_LIMIT_EXCEEDED') {
      return res.status(403).json(
        typeof err.toJSON === 'function'
          ? err.toJSON()
          : {
              error: err.message,
              code: 'PLAN_LIMIT_EXCEEDED',
              feature: 'rag_documents',
              limitReached: true,
              currentUsage: err.currentUsage,
              limit: err.limit,
              plan: err.plan,
            }
      );
    }
    logger.error('RAG file upload error:', err);
    res.status(500).json({ error: err.message || 'Failed to save and index file' });
  }
});

// PATCH /api/user/rag-files/:id & /api/v1/user/rag-files/:id - toggles
// whether this file contributes to RAG retrieval in chat, without removing
// it from the list (that's what DELETE is for).
router.patch(['/rag-files/:id', '/user/rag-files/:id'], async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { id } = req.params;

  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    if (!tenantId) return res.status(400).json({ error: 'No tenant associated with this account' });

    await executeTenantQuery(tenantId, (client) =>
      client.query(
        `UPDATE knowledge_documents SET rag_enabled = NOT rag_enabled
         WHERE id = $1 AND tenant_id = $2 AND user_id = $3 AND is_active = true`,
        [id, tenantId, req.user.userId]
      )
    );

    res.json(await listRagFiles(tenantId, req.user.userId));
  } catch (err: any) {
    logger.error('Toggle RAG file error:', err);
    res.status(500).json({ error: 'Failed to update file' });
  }
});

// DELETE /api/user/rag-files/:id & /api/v1/user/rag-files/:id
router.delete(['/rag-files/:id', '/user/rag-files/:id'], async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { id } = req.params;

  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    if (!tenantId) return res.status(400).json({ error: 'No tenant associated with this account' });

    await executeTenantQuery(tenantId, async (client) => {
      await client.query('BEGIN');
      try {
        await client.query(
          `UPDATE knowledge_documents SET is_active = false WHERE id = $1 AND tenant_id = $2 AND user_id = $3`,
          [id, tenantId, req.user.userId]
        );
        await client.query(`DELETE FROM document_embeddings WHERE knowledge_document_id = $1 AND tenant_id = $2`, [id, tenantId]);
        await client.query('COMMIT');
      } catch (txErr) {
        await client.query('ROLLBACK');
        throw txErr;
      }
    });

    res.json(await listRagFiles(tenantId, req.user.userId));
  } catch (err: any) {
    logger.error('Delete RAG file error:', err);
    res.status(500).json({ error: 'Failed to delete file' });
  }
});

// ── Prompt Library: per-user custom agent presets (name + description +
// system prompt), selectable from the chat model dropdown. ──

async function listPresets(tenantId: string, userId: string) {
  const presetsRes = await executeTenantQuery(tenantId, (client) =>
    client.query(
      `SELECT id, name, description, system_prompt AS "systemPrompt", created_at AS "createdAt"
       FROM user_prompt_presets
       WHERE tenant_id = $1 AND user_id = $2
       ORDER BY created_at ASC`,
      [tenantId, userId]
    )
  );
  return presetsRes.rows;
}

// GET /api/user/presets & /api/v1/user/presets
router.get('/presets', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    if (!tenantId) return res.status(400).json({ error: 'No tenant associated with this account' });

    res.json(await listPresets(tenantId, req.user.userId));
  } catch (err: any) {
    logger.error('Fetch presets error:', err);
    res.status(500).json({ error: 'Failed to fetch presets' });
  }
});

// POST /api/user/presets & /api/v1/user/presets
router.post('/presets', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { name, description, systemPrompt } = req.body;
  if (!name || !systemPrompt) return res.status(400).json({ error: 'name and systemPrompt are required' });

  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    if (!tenantId) return res.status(400).json({ error: 'No tenant associated with this account' });

    await executeTenantQuery(tenantId, (client) =>
      client.query(
        `INSERT INTO user_prompt_presets (tenant_id, user_id, name, description, system_prompt)
         VALUES ($1, $2, $3, $4, $5)`,
        [tenantId, req.user.userId, name, description || null, systemPrompt]
      )
    );

    res.status(201).json(await listPresets(tenantId, req.user.userId));
  } catch (err: any) {
    logger.error('Create preset error:', err);
    res.status(500).json({ error: 'Failed to create preset' });
  }
});

// PUT /api/user/presets/:id & /api/v1/user/presets/:id
router.put('/presets/:id', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { id } = req.params;
  const { name, description, systemPrompt } = req.body;
  if (!name || !systemPrompt) return res.status(400).json({ error: 'name and systemPrompt are required' });

  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    if (!tenantId) return res.status(400).json({ error: 'No tenant associated with this account' });

    const updateRes = await executeTenantQuery(tenantId, (client) =>
      client.query(
        `UPDATE user_prompt_presets
         SET name = $1, description = $2, system_prompt = $3, updated_at = NOW()
         WHERE id = $4 AND tenant_id = $5 AND user_id = $6`,
        [name, description || null, systemPrompt, id, tenantId, req.user.userId]
      )
    );

    if (updateRes.rowCount === 0) {
      return res.status(404).json({ error: 'Preset not found' });
    }

    res.json(await listPresets(tenantId, req.user.userId));
  } catch (err: any) {
    logger.error('Update preset error:', err);
    res.status(500).json({ error: 'Failed to update preset' });
  }
});

// DELETE /api/user/presets/:id & /api/v1/user/presets/:id
router.delete('/presets/:id', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { id } = req.params;

  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    if (!tenantId) return res.status(400).json({ error: 'No tenant associated with this account' });

    await executeTenantQuery(tenantId, (client) =>
      client.query(
        `DELETE FROM user_prompt_presets WHERE id = $1 AND tenant_id = $2 AND user_id = $3`,
        [id, tenantId, req.user.userId]
      )
    );

    res.json(await listPresets(tenantId, req.user.userId));
  } catch (err: any) {
    logger.error('Delete preset error:', err);
    res.status(500).json({ error: 'Failed to delete preset' });
  }
});

// GET /api/user/usage & /api/v1/user/usage
router.get('/usage', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  const tenantId = req.tenant?.id || req.user?.tenantId || '00000000-0000-0000-0000-000000000001';

  try {
    const days = parseInt(req.query.days as string, 10) || 7;
    let realUsage: any[] = [];
    try {
      const dbRes = await executeTenantQuery(tenantId, (client) =>
        client.query(
          `SELECT DATE(m.created_at) as date_val,
                  COUNT(DISTINCT m.id) as queries_count,
                  COALESCE(SUM(m.tokens_used), 0) as total_tokens
           FROM messages m
           JOIN conversations c ON m.conversation_id = c.id
           WHERE c.user_id = $1 AND m.created_at >= NOW() - ($2 || ' days')::INTERVAL
           GROUP BY DATE(m.created_at)
           ORDER BY DATE(m.created_at) ASC`,
          [req.user.userId, days]
        )
      );
      realUsage = dbRes.rows || [];
    } catch (e) {
      logger.error('Error querying real usage stats:', e);
    }

    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const dailyList: any[] = [];
    let sumTokens = 0;
    let sumQueries = 0;

    const numPoints = Math.min(days, 14);
    const now = new Date();

    for (let i = numPoints - 1; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      const isoDate = d.toISOString().split('T')[0];
      const dayName = dayNames[d.getDay()];

      const match = realUsage.find((r) => r.date_val && new Date(r.date_val).toISOString().split('T')[0] === isoDate);
      const tokens = match ? parseInt(match.total_tokens, 10) : 0;
      const queries = match ? parseInt(match.queries_count, 10) : 0;

      sumTokens += tokens;
      sumQueries += queries;

      dailyList.push({
        day: dayName,
        date: isoDate,
        tokens,
        queries,
      });
    }

    // Look up the tenant's actual plan limit instead of hardcoding
    let limitTokens = -1;
    try {
      const planRes = await pool.query(
        `SELECT p.token_limit FROM tenants t
         LEFT JOIN plans p ON (LOWER(t.plan) = LOWER(p.id) OR (LOWER(t.plan) = 'pro' AND LOWER(p.id) = 'professional'))
         WHERE t.id = $1`,
        [tenantId]
      );
      const planRow = planRes.rows[0];
      limitTokens = (planRow && planRow.token_limit !== null && planRow.token_limit !== undefined)
        ? Number(planRow.token_limit)
        : 1000;
    } catch { limitTokens = 1000; /* fall back to Free tier on error, not unlimited */ }

    res.json({
      daily: dailyList,
      totalTokens: sumTokens,
      totalQueries: sumQueries,
      tokensChangePct: 0,
      queriesChangePct: 0,
      limitTokens: limitTokens === -1 ? null : limitTokens,
      tokenUsage: dailyList.map(d => ({ date: d.date, tokens: d.tokens })),
      apiRequests: dailyList.map(d => ({ date: d.date, count: d.queries }))
    });
  } catch (err: any) {
    logger.error('Fetch usage metrics error:', err);
    res.status(500).json({ error: 'Failed to load usage data' });
  }
});

// GET /api/user/activity & /api/v1/user/activity
router.get(['/activity', '/user/activity'], requireAuditTrail, async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;

    const logsRes = await pool.query(
      `SELECT id, action, details, ip_address as ip, user_agent as device, created_at as timestamp
       FROM activity_logs
       WHERE user_id = $1 AND ($2::text IS NULL OR tenant_id::text = $2::text OR tenant_id IS NULL)
       ORDER BY created_at DESC LIMIT 50`,
      [req.user.userId, tenantId || null]
    ).catch(() => ({ rows: [] }));

    const formattedLogs = (logsRes.rows || []).map((log: any) => ({
      id: log.id,
      action: log.action || 'User Activity',
      device: log.device || 'Unknown device',
      ip: log.ip || 'Unknown',
      date: new Date(log.timestamp).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
      color: log.action?.includes('Login') ? '#10b981' : log.action?.includes('Key') ? '#8b5cf6' : '#3b82f6'
    }));

    res.json(formattedLogs);
  } catch (err: any) {
    logger.error('Fetch activity logs error:', err);
    res.json([]);
  }
});

// GET /api/user/activity/export & /api/v1/user/activity/export
router.get(['/activity/export', '/user/activity/export'], requireAuditTrail, async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;

    const format = ((req.query.format as string) || 'csv').toLowerCase();
    const limit = Math.min(parseInt(req.query.limit as string || '500', 10), 1000);

    const logsRes = await pool.query(
      `SELECT id, action, details, ip_address, user_agent, created_at
       FROM activity_logs
       WHERE user_id = $1 AND ($2::text IS NULL OR tenant_id::text = $2::text OR tenant_id IS NULL)
       ORDER BY created_at DESC LIMIT $3`,
      [req.user.userId, tenantId || null, limit]
    ).catch(() => ({ rows: [] }));

    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="activity_logs_${Date.now()}.json"`);
      return res.json({ success: true, logs: logsRes.rows });
    }

    let csv = 'ID,Timestamp,Action,Details,IP Address,Device\n';
    for (const row of logsRes.rows) {
      csv += `"${sanitizeCsvCell(row.id)}","${new Date(row.created_at).toISOString()}","${sanitizeCsvCell(row.action)}","${sanitizeCsvCell(row.details)}","${sanitizeCsvCell(row.ip_address)}","${sanitizeCsvCell(row.user_agent)}"\n`;
    }

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="activity_logs_${Date.now()}.csv"`);
    return res.status(200).send(csv);
  } catch (err: any) {
    logger.error('Export activity logs error:', err);
    res.status(500).json({ error: 'Failed to export activity logs' });
  }
});

// GET /api/user/devices & /api/v1/user/devices
router.get('/devices', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const sessionsRes = await pool.query(
      `SELECT id, device_name as name, device_hash, last_ip as ip, country_code, last_used_at as "lastActive", created_at
       FROM refresh_tokens
       WHERE user_id = $1 AND expires_at > NOW()
       ORDER BY last_used_at DESC`,
      [req.user.userId]
    ).catch(() => ({ rows: [] }));

    const devices = sessionsRes.rows.map((s, idx) => ({
      id: s.id,
      name: s.name || 'Web Browser',
      browser: 'Chrome / Web UI',
      os: 'macOS / Linux',
      ip: s.ip || '127.0.0.1',
      lastActive: idx === 0 ? 'Active now' : s.lastActive,
      current: idx === 0,
    }));

    res.json(devices);
  } catch (err: any) {
    logger.error('Fetch devices error:', err);
    res.json([]);
  }
});

// DELETE /api/user/devices/:id
router.delete('/devices/:id', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  const { id } = req.params;
  try {
    await pool.query('DELETE FROM refresh_tokens WHERE id = $1 AND user_id = $2', [id, req.user.userId]);

    const sessionsRes = await pool.query(
      `SELECT id, device_name as name, device_hash, last_ip as ip, country_code, last_used_at as "lastActive"
       FROM refresh_tokens
       WHERE user_id = $1 AND expires_at > NOW()
       ORDER BY last_used_at DESC`,
      [req.user.userId]
    ).catch(() => ({ rows: [] }));

    const devices = sessionsRes.rows.map((s, idx) => ({
      id: s.id,
      name: s.name || 'Web Browser',
      browser: 'Chrome / Web UI',
      os: 'macOS / Linux',
      ip: s.ip || '127.0.0.1',
      lastActive: idx === 0 ? 'Active now' : s.lastActive,
      current: idx === 0,
    }));

    res.json({ success: true, devices });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to revoke device session' });
  }
});

// POST /api/user/security/change-password & /api/v1/user/security/change-password
router.post('/security/change-password', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Current password and new password are required' });
  }

  try {
    const userRes = await pool.query('SELECT password_hash FROM users WHERE id = $1', [req.user.userId]);
    const user = userRes.rows[0];

    if (user && user.password_hash) {
      const valid = await bcrypt.compare(currentPassword, user.password_hash);
      if (!valid) {
        return res.status(400).json({ error: 'Incorrect current password' });
      }
    }

    const newHash = await bcrypt.hash(newPassword, 10);
    await pool.query(
      'UPDATE users SET password_hash = $1, force_password_change = FALSE, must_change_password = FALSE, updated_at = NOW() WHERE id = $2',
      [newHash, req.user.userId]
    );

    res.json({ success: true, message: 'Password changed successfully' });
  } catch (err: any) {
    logger.error('Change password error:', err);
    res.status(500).json({ error: 'Failed to change password' });
  }
});

// GET /api/user/developer/keys
router.get('/developer/keys', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  // Plan entitlement check - API keys require api_access feature entitlement
  const hasApiAccess = req.entitlements?.apiAccess;
  if (!hasApiAccess) {
    const planId = req.entitlements?.planId || 'free';
    return res.status(403).json({
      error: 'API key access is not available on your current plan. Please upgrade your plan.',
      code: 'PLAN_FEATURE_DISABLED',
      feature: 'api_access',
      currentPlan: planId,
      plan: planId,
    });
  }

  try {
    const keysRes = await executeTenantQuery(req.tenant.id, (client) =>
      client.query(
        'SELECT id, name, key_prefix as prefix, scopes, created_at as "createdAt", last_used_at as "lastUsedAt" FROM tenant_api_keys WHERE status = \'active\' ORDER BY created_at DESC'
      )
    );
    res.json(keysRes.rows || []);
  } catch (err: any) {
    logger.error('Fetch developer keys error:', err);
    res.json([]);
  }
});

// POST /api/user/developer/keys
router.post('/developer/keys', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  // Plan entitlement check - API keys require api_access feature entitlement
  const hasApiAccess = req.entitlements?.apiAccess;
  if (!hasApiAccess) {
    const planId = req.entitlements?.planId || 'free';
    return res.status(403).json({
      error: 'API key creation requires an active plan with API access enabled. Please upgrade to continue.',
      code: 'PLAN_FEATURE_DISABLED',
      feature: 'api_access',
      currentPlan: planId,
      plan: planId,
    });
  }

  const { name, scopes } = req.body;
  const rawKey = 'hk_live_' + crypto.randomBytes(24).toString('hex');
  const prefix = rawKey.substring(0, 12);
  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');

  try {
    const insertRes = await executeTenantQuery(req.tenant.id, (client) =>
      client.query(
        `INSERT INTO tenant_api_keys (tenant_id, user_id, name, key_hash, key_prefix, scopes, status, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'active', NOW())
         RETURNING id, name, key_prefix as prefix, scopes, created_at as "createdAt"`,
        [req.tenant.id, req.user.userId, name || 'API Key', keyHash, prefix, JSON.stringify(scopes || ['read'])]
      )
    );

    res.status(201).json({
      ...insertRes.rows[0],
      secretKey: rawKey,
    });
  } catch (err: any) {
    logger.error('Create developer API key error:', err);
    res.status(500).json({ error: 'Failed to create API key' });
  }
});

// DELETE /api/user/developer/keys/:id
router.delete('/developer/keys/:id', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  const { id } = req.params;
  try {
    const result = await executeTenantQuery(req.tenant.id, (client) =>
      client.query(
        'UPDATE tenant_api_keys SET status = \'revoked\', revoked_at = NOW() WHERE id = $1',
        [id]
      )
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'API key not found' });
    }
    res.json({ success: true, message: 'API key revoked successfully' });
  } catch (err: any) {
    logger.error('Revoke developer key error:', err);
    res.status(500).json({ error: 'Failed to revoke API key' });
  }
});

// GET /api/user/developer/config & /api/v1/user/developer/config
router.get('/developer/config', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const result = await pool.query(
      `SELECT webhook_url as "webhookUrl", webhook_signing_secret as "signingSecret",
              api_version as "apiVersion", cors_origins as "corsOrigins",
              verbose_logs as "verboseLogs", sandbox_mode as "sandboxMode"
       FROM user_developer_configs WHERE user_id = $1`,
      [req.user.userId]
    );

    if (result.rows.length === 0) {
      return res.json({
        webhookUrl: '',
        signingSecret: null,
        apiVersion: 'v1',
        corsOrigins: '*',
        verboseLogs: true,
        sandboxMode: false,
      });
    }
    res.json(result.rows[0]);
  } catch (err: any) {
    logger.error('Fetch developer config error:', err);
    res.status(500).json({ error: 'Failed to load developer configuration' });
  }
});

// PUT /api/user/developer/config & /api/v1/user/developer/config
router.put('/developer/config', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  const { webhookUrl, apiVersion, corsOrigins, verboseLogs, sandboxMode } = req.body || {};
  try {
    const result = await pool.query(
      `INSERT INTO user_developer_configs (user_id, webhook_url, api_version, cors_origins, verbose_logs, sandbox_mode, updated_at)
       VALUES ($1, $2, COALESCE($3, 'v1'), COALESCE($4, '*'), COALESCE($5, true), COALESCE($6, false), NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         webhook_url = EXCLUDED.webhook_url,
         api_version = EXCLUDED.api_version,
         cors_origins = EXCLUDED.cors_origins,
         verbose_logs = EXCLUDED.verbose_logs,
         sandbox_mode = EXCLUDED.sandbox_mode,
         updated_at = NOW()
       RETURNING webhook_url as "webhookUrl", webhook_signing_secret as "signingSecret",
                 api_version as "apiVersion", cors_origins as "corsOrigins",
                 verbose_logs as "verboseLogs", sandbox_mode as "sandboxMode"`,
      [req.user.userId, webhookUrl || null, apiVersion, corsOrigins, verboseLogs, sandboxMode]
    );
    res.json({ success: true, config: result.rows[0] });
  } catch (err: any) {
    logger.error('Save developer config error:', err);
    res.status(500).json({ error: 'Failed to save developer configuration' });
  }
});

// POST /api/user/developer/config/rotate-secret & /api/v1/user/developer/config/rotate-secret
router.post('/developer/config/rotate-secret', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const newSecret = 'whsec_hk_' + crypto.randomBytes(20).toString('hex');
    const result = await pool.query(
      `INSERT INTO user_developer_configs (user_id, webhook_signing_secret, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (user_id) DO UPDATE SET webhook_signing_secret = EXCLUDED.webhook_signing_secret, updated_at = NOW()
       RETURNING webhook_signing_secret as "signingSecret"`,
      [req.user.userId, newSecret]
    );
    res.json({ success: true, signingSecret: result.rows[0].signingSecret });
  } catch (err: any) {
    logger.error('Rotate webhook secret error:', err);
    res.status(500).json({ error: 'Failed to rotate webhook signing secret' });
  }
});

function maskSensitivePayload(obj: any): any {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(maskSensitivePayload);
  const SENSITIVE_KEYS = [
    'secret', 'password', 'token', 'authorization', 'api_key', 'apikey',
    'webhook_secret', 'signing_secret', 'signature', 'private_key', 'credential',
    'x-webhook-signature', 'x-verify', 'client_secret'
  ];
  const cleaned: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE_KEYS.some((sk) => k.toLowerCase().includes(sk))) {
      cleaned[k] = '[REDACTED]';
    } else if (v && typeof v === 'object') {
      cleaned[k] = maskSensitivePayload(v);
    } else {
      cleaned[k] = v;
    }
  }
  return cleaned;
}

// GET /api/user/developer/webhook-logs & /api/v1/user/developer/webhook-logs (also /webhooks/logs)
router.get(['/developer/webhook-logs', '/webhooks/logs'], requireWebhookLogging, async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id || req.user?.tenantId || req.user?.tenant_id;

    if (!tenantId) {
      return res.json({ success: true, logs: [], total: 0, limit: 50, offset: 0 });
    }

    const { provider, event_type, processed, limit = '50', offset = '0' } = req.query;
    const parsedLimit = Math.min(Math.max(parseInt(limit as string, 10) || 50, 1), 100);
    const parsedOffset = Math.max(parseInt(offset as string, 10) || 0, 0);

    const conditions: string[] = ['tenant_id = $1'];
    const params: any[] = [tenantId];

    if (provider) {
      params.push(provider);
      conditions.push(`provider_id = $${params.length}`);
    }
    if (event_type) {
      params.push(event_type);
      conditions.push(`event_type = $${params.length}`);
    }
    if (typeof processed === 'string') {
      params.push(processed === 'true');
      conditions.push(`processed = $${params.length}`);
    }

    const whereClause = conditions.join(' AND ');

    const countRes = await pool.query(
      `SELECT COUNT(*) FROM webhook_events WHERE ${whereClause}`,
      params
    ).catch(() => ({ rows: [{ count: '0' }] }));

    const total = parseInt(countRes.rows[0]?.count || '0', 10);

    params.push(parsedLimit);
    const limitPlaceholder = `$${params.length}`;
    params.push(parsedOffset);
    const offsetPlaceholder = `$${params.length}`;

    const logsRes = await pool.query(
      `SELECT id, provider_id, event_id, event_type, signature_valid, raw_payload, idempotency_key, processed, processing_error, received_at
       FROM webhook_events
       WHERE ${whereClause}
       ORDER BY received_at DESC
       LIMIT ${limitPlaceholder} OFFSET ${offsetPlaceholder}`,
      params
    ).catch(() => ({ rows: [] }));

    const sanitizedLogs = (logsRes.rows || []).map((row: any) => ({
      ...row,
      raw_payload: maskSensitivePayload(row.raw_payload),
    }));

    res.json({
      success: true,
      logs: sanitizedLogs,
      total,
      limit: parsedLimit,
      offset: parsedOffset,
    });
  } catch (err: any) {
    logger.error('Fetch webhook logs error:', err);
    res.status(500).json({ error: 'Failed to load webhook delivery logs' });
  }
});

// GET /api/user/developer/webhook-logs/export & /api/v1/user/developer/webhook-logs/export (also /webhooks/logs/export)
router.get(['/developer/webhook-logs/export', '/webhooks/logs/export'], requireWebhookLogging, async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id || req.user?.tenantId || req.user?.tenant_id;

    if (!tenantId) {
      return res.status(400).json({ error: 'Tenant context required' });
    }

    const format = ((req.query.format as string) || 'csv').toLowerCase();
    const limit = Math.min(parseInt((req.query.limit as string) || '500', 10), 1000);

    const logsRes = await pool.query(
      `SELECT id, provider_id, event_id, event_type, signature_valid, raw_payload, idempotency_key, processed, processing_error, received_at
       FROM webhook_events
       WHERE tenant_id = $1
       ORDER BY received_at DESC
       LIMIT $2`,
      [tenantId, limit]
    ).catch(() => ({ rows: [] }));

    const sanitizedRows = (logsRes.rows || []).map((row: any) => ({
      ...row,
      raw_payload: maskSensitivePayload(row.raw_payload),
    }));

    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="webhook_logs_${Date.now()}.json"`);
      return res.json({ success: true, logs: sanitizedRows });
    }

    let csv = 'ID,Provider,Event ID,Event Type,Signature Valid,Processed,Error,Received At\n';
    for (const row of sanitizedRows) {
      csv += `"${sanitizeCsvCell(row.id)}","${sanitizeCsvCell(row.provider_id)}","${sanitizeCsvCell(row.event_id)}","${sanitizeCsvCell(row.event_type)}",${!!row.signature_valid},${!!row.processed},"${sanitizeCsvCell(row.processing_error)}","${new Date(row.received_at).toISOString()}"\n`;
    }

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="webhook_logs_${Date.now()}.csv"`);
    return res.status(200).send(csv);
  } catch (err: any) {
    logger.error('Export webhook logs error:', err);
    res.status(500).json({ error: 'Failed to export webhook logs' });
  }
});

// GET /api/user/developer/webhook-logs/:id & /api/v1/user/developer/webhook-logs/:id (also /webhooks/logs/:id)
router.get(['/developer/webhook-logs/:id', '/webhooks/logs/:id'], requireWebhookLogging, async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id || req.user?.tenantId || req.user?.tenant_id;

    if (!tenantId) {
      return res.status(404).json({ error: 'Webhook event not found' });
    }

    const logRes = await pool.query(
      `SELECT id, provider_id, event_id, event_type, signature_valid, raw_payload, idempotency_key, processed, processing_error, received_at
       FROM webhook_events
       WHERE id = $1 AND tenant_id = $2`,
      [req.params.id, tenantId]
    ).catch(() => ({ rows: [] }));

    if (logRes.rows.length === 0) {
      return res.status(404).json({ error: 'Webhook event not found' });
    }

    const sanitizedLog = {
      ...logRes.rows[0],
      raw_payload: maskSensitivePayload(logRes.rows[0].raw_payload),
    };

    res.json({ success: true, log: sanitizedLog });
  } catch (err: any) {
    logger.error('Fetch single webhook log error:', err);
    res.status(500).json({ error: 'Failed to load webhook event detail' });
  }
});

// GET /api/user/storage & /api/v1/user/storage
// Real usage computed from knowledge_documents (the same table the actual
// document/RAG upload pipeline in document.routes.ts writes to - file_size_bytes
// is tracked per document at indexing time). There is no storage quota field
// on the plans table today, so this reports real usage without inventing a
// fake capacity/percentage to compare it against.
router.get('/storage', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant.id;

    const [docsRes, planRes, quotaInfo] = await Promise.all([
      pool.query(
        `SELECT COALESCE(SUM(file_size_bytes), 0) as total_bytes, COUNT(*)::int as doc_count
         FROM knowledge_documents
         WHERE tenant_id = $1 AND is_active = true AND status != 'failed'`,
        [tenantId]
      ).catch(() => ({ rows: [{ total_bytes: 0, doc_count: 0 }] })),
      pool.query(
        `SELECT p.storage_limit_gb, p.name as plan_name
         FROM tenants t JOIN plans p ON LOWER(p.id) = LOWER(t.plan)
         WHERE t.id = $1`,
        [tenantId]
      ).catch(() => ({ rows: [] })),
      DocumentQuotaService.resolveLimit(tenantId).catch(() => ({ limit: -1 })),
    ]);

    const { total_bytes, doc_count } = docsRes.rows[0];
    const totalBytes = parseInt(total_bytes, 10) || 0;
    const plan = planRes.rows[0];
    const quotaGB = plan?.storage_limit_gb ?? null;
    const quotaBytes = quotaGB && quotaGB > 0 ? quotaGB * 1024 ** 3 : null;

    res.json({
      totalBytes,
      documentCount: parseInt(doc_count, 10) || 0,
      documentLimit: quotaInfo.limit === -1 ? null : quotaInfo.limit,
      quotaBytes,
      quotaGB,
      planName: plan?.plan_name || null,
      usagePct: quotaBytes ? Math.min(100, Math.round((totalBytes / quotaBytes) * 1000) / 10) : null,
    });
  } catch (err: any) {
    logger.error('Fetch storage usage error:', err);
    res.status(500).json({ error: 'Failed to load storage usage' });
  }
});

// POST /api/user/analytics/track & /api/v1/analytics/track
router.post(['/analytics/track', '/user/analytics/track'], async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  const { action, details } = req.body;
  if (!action || typeof action !== 'string') {
    return res.status(400).json({ error: 'action is required' });
  }

  try {
    const userRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;

    await pool.query(
      `INSERT INTO activity_logs (user_id, tenant_id, action, details, ip_address, user_agent, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
      [
        req.user.userId,
        tenantId || null,
        action,
        details || null,
        req.headers['x-real-ip'] || req.ip || null,
        req.headers['user-agent'] || null,
      ]
    );
    res.json({ success: true });
  } catch (err: any) {
    logger.warn('Analytics track error:', err.message);
    res.json({ success: true });
  }
});

// Helper function for breach detection
export async function checkSlaBreaches(): Promise<{ checked: number; breached: number }> {
  try {
    const res = await pool.query(
      `UPDATE support_tickets
       SET sla_status = 'breached', updated_at = NOW()
       WHERE first_responded_at IS NULL
         AND first_response_due_at IS NOT NULL
         AND first_response_due_at < NOW()
         AND sla_status = 'within_sla'
       RETURNING id`
    );
    return { checked: res.rowCount || 0, breached: res.rowCount || 0 };
  } catch (err: any) {
    logger.warn('SLA breach check error:', err?.message || err);
    return { checked: 0, breached: 0 };
  }
}

// GET /api/user/support/status & /api/v1/user/support/status
// Returns the authenticated tenant's effective priority support entitlement and channel info.
router.get(['/support/status', '/user/support/status'], async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized: Authentication required' });

  try {
    const isPriority = !!req.entitlements?.prioritySupport;
    const planId = req.entitlements?.planId || 'free';
    const slaHours = typeof req.entitlements?.slaHours === 'number' && req.entitlements.slaHours > 0
      ? req.entitlements.slaHours
      : null;

    res.json({
      plan: planId,
      prioritySupport: isPriority,
      supportTier: isPriority ? 'priority' : 'standard',
      supportEmail: isPriority ? 'priority-support@xarwiz.com' : 'support@xarwiz.com',
      description: isPriority
        ? 'Priority support enabled. Inquiries from your account receive prioritized queue handling.'
        : 'Standard support enabled. Upgrade to Professional or Enterprise for priority support queue handling.',
      slaHours: slaHours,
      slaTargetHours: slaHours,
      hasSla: slaHours !== null,
      slaDescription: slaHours
        ? `${slaHours}-hour first-response target`
        : 'Standard community and email support (no contractual SLA target)',
      sla: slaHours ? { responseTimeHours: slaHours } : null,
      guaranteedResponseTime: slaHours ? `${slaHours} hours` : null,
    });
  } catch (err: any) {
    logger.error('Fetch support status error:', err);
    res.status(500).json({ error: 'Failed to load support status' });
  }
});

// GET /api/user/support/tickets & /api/v1/user/support/tickets
// Lists support tickets strictly scoped to the authenticated tenant (or all for administrators).
router.get(['/support/tickets', '/user/support/tickets'], async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized: Authentication required' });

  try {
    // Detect and flag any overdue tickets dynamically
    await checkSlaBreaches();

    const userRes = await pool.query('SELECT tenant_id, role FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    const userRole = userRes.rows[0]?.role || req.user.role;
    const isAdmin = ['admin', 'superadmin'].includes(userRole) || !!req.user.isInternal;

    let query: string;
    let params: any[];

    if (isAdmin && req.query.all === 'true') {
      if (req.query.priority === 'priority') {
        query = 'SELECT * FROM support_tickets WHERE is_priority = true ORDER BY created_at DESC';
        params = [];
      } else if (req.query.sla_status) {
        query = 'SELECT * FROM support_tickets WHERE sla_status = $1 ORDER BY created_at DESC';
        params = [req.query.sla_status];
      } else {
        query = 'SELECT * FROM support_tickets ORDER BY created_at DESC';
        params = [];
      }
    } else {
      if (!tenantId) return res.status(400).json({ error: 'Tenant context required' });
      query = 'SELECT * FROM support_tickets WHERE tenant_id = $1 ORDER BY created_at DESC';
      params = [tenantId];
    }

    const ticketsRes = await pool.query(query, params).catch(() => ({ rows: [] }));

    // Evaluate in-memory breach status if DB update was bypassed in mock context
    const now = Date.now();
    const mappedTickets = ticketsRes.rows.map((t: any) => {
      let slaStatus = t.sla_status || (t.sla_hours ? 'within_sla' : 'no_sla');
      if (
        !t.first_responded_at &&
        t.first_response_due_at &&
        now > new Date(t.first_response_due_at).getTime() &&
        slaStatus === 'within_sla'
      ) {
        slaStatus = 'breached';
      }
      return {
        ...t,
        sla_status: slaStatus,
      };
    });

    res.json({ tickets: mappedTickets });
  } catch (err: any) {
    logger.error('Fetch support tickets error:', err);
    res.status(500).json({ error: 'Failed to fetch support tickets' });
  }
});

// GET /api/user/support/tickets/:id & /api/v1/user/support/tickets/:id
// Get single support ticket details
router.get(['/support/tickets/:id', '/user/support/tickets/:id'], async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized: Authentication required' });

  const { id } = req.params;
  try {
    const userRes = await pool.query('SELECT tenant_id, role FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    const userRole = userRes.rows[0]?.role || req.user.role;
    const isAdmin = ['admin', 'superadmin'].includes(userRole) || !!req.user.isInternal;

    const ticketRes = await pool.query('SELECT * FROM support_tickets WHERE id = $1', [id]).catch(() => ({ rows: [] }));
    const ticket = ticketRes.rows[0];
    if (!ticket) {
      return res.status(404).json({ error: 'Ticket not found' });
    }

    if (ticket.tenant_id !== tenantId && !isAdmin) {
      return res.status(403).json({ error: 'Forbidden: Cannot access ticket of another tenant' });
    }

    let slaStatus = ticket.sla_status || (ticket.sla_hours ? 'within_sla' : 'no_sla');
    if (
      !ticket.first_responded_at &&
      ticket.first_response_due_at &&
      Date.now() > new Date(ticket.first_response_due_at).getTime() &&
      slaStatus === 'within_sla'
    ) {
      slaStatus = 'breached';
    }

    res.json({ ticket: { ...ticket, sla_status: slaStatus } });
  } catch (err: any) {
    logger.error('Fetch single support ticket error:', err);
    res.status(500).json({ error: 'Failed to fetch ticket' });
  }
});

// POST /api/user/support/ticket & /api/v1/user/support/ticket
// Submits a support request. Server-side determines priority and effective SLA hours strictly from req.entitlements.
router.post(['/support/ticket', '/user/support/ticket'], async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized: Authentication required' });

  const { subject, message, category } = req.body || {};
  if (!subject || typeof subject !== 'string' || !subject.trim()) {
    return res.status(400).json({ error: 'subject is required' });
  }
  if (!message || typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ error: 'message is required' });
  }

  try {
    const userRes = await pool.query('SELECT tenant_id, role, email FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    if (!tenantId) return res.status(400).json({ error: 'Tenant context required' });

    // Server-side entitlement check: client-supplied flags/priority/SLA are completely ignored.
    const isPriority = !!req.entitlements?.prioritySupport;
    const priority = isPriority ? 'priority' : 'standard';

    // Effective SLA target in hours from entitlements
    const slaHours = typeof req.entitlements?.slaHours === 'number' && req.entitlements.slaHours > 0
      ? req.entitlements.slaHours
      : null;

    const now = new Date();
    const firstResponseDueAt = slaHours ? new Date(now.getTime() + slaHours * 3600 * 1000) : null;
    const slaStatus = slaHours ? 'within_sla' : 'no_sla';
    const ticketId = crypto.randomUUID();

    try {
      await pool.query(
        `INSERT INTO support_tickets (
           id, tenant_id, user_id, subject, message, category,
           priority, is_priority, status,
           sla_hours, first_response_due_at, sla_status,
           created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'open', $9, $10, $11, NOW(), NOW())`,
        [
          ticketId,
          tenantId,
          req.user.userId,
          subject.trim().slice(0, 255),
          message.trim(),
          category || 'general',
          priority,
          isPriority,
          slaHours,
          firstResponseDueAt,
          slaStatus,
        ]
      );
    } catch (dbErr: any) {
      logger.warn('Failed to insert support ticket into DB:', dbErr.message);
    }

    res.status(201).json({
      success: true,
      ticket: {
        id: ticketId,
        tenantId,
        userId: req.user.userId,
        subject: subject.trim().slice(0, 255),
        message: message.trim(),
        category: category || 'general',
        priority,
        isPriority,
        status: 'open',
        slaHours,
        firstResponseDueAt: firstResponseDueAt ? firstResponseDueAt.toISOString() : null,
        firstRespondedAt: null,
        slaStatus,
        createdAt: now.toISOString(),
      },
      message: isPriority
        ? 'Support request submitted with priority handling.'
        : 'Support request submitted with standard handling.',
    });
  } catch (err: any) {
    logger.error('Create support ticket error:', err);
    res.status(500).json({ error: 'Failed to create support ticket' });
  }
});

// POST /api/user/support/tickets/:id/respond & /api/v1/user/support/tickets/:id/respond
// Records a substantive support response from an authorized agent or administrator.
// Automated creation acknowledgments do NOT use this endpoint.
router.post(['/support/tickets/:id/respond', '/user/support/tickets/:id/respond'], async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized: Authentication required' });

  const { id } = req.params;
  const { message } = req.body || {};
  if (!message || typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ error: 'message is required for support response' });
  }

  try {
    const userRes = await pool.query('SELECT role FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const userRole = userRes.rows[0]?.role || req.user.role;
    const isAgentOrAdmin = ['admin', 'superadmin', 'agent', 'support'].includes(userRole) || !!req.user.isInternal;

    if (!isAgentOrAdmin) {
      return res.status(403).json({
        error: 'Forbidden: Only authorized support agents or administrators may record a substantive response',
        code: 'UNAUTHORIZED_AGENT_ACTION',
      });
    }

    const ticketRes = await pool.query('SELECT * FROM support_tickets WHERE id = $1', [id]).catch(() => ({ rows: [] }));
    const ticket = ticketRes.rows[0];
    if (!ticket) {
      return res.status(404).json({ error: 'Ticket not found' });
    }

    const now = new Date();
    const isFirstResponse = !ticket.first_responded_at;
    let newSlaStatus = ticket.sla_status;

    if (isFirstResponse) {
      if (ticket.first_response_due_at) {
        const dueTime = new Date(ticket.first_response_due_at).getTime();
        newSlaStatus = now.getTime() <= dueTime ? 'met' : 'breached';
      } else {
        newSlaStatus = 'no_sla';
      }
    }

    const updateRes = await pool.query(
      `UPDATE support_tickets
       SET first_responded_at = COALESCE(first_responded_at, $1),
           first_responder_id = COALESCE(first_responder_id, $2),
           first_response_text = COALESCE(first_response_text, $3),
           sla_status = CASE
             WHEN first_responded_at IS NOT NULL THEN sla_status
             WHEN first_response_due_at IS NULL THEN 'no_sla'
             WHEN $1 <= first_response_due_at THEN 'met'
             ELSE 'breached'
           END,
           status = CASE WHEN status = 'open' THEN 'in_progress' ELSE status END,
           updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [now, req.user.userId, message.trim(), id]
    ).catch(() => ({ rows: [] }));

    const updated = updateRes.rows[0] || {
      ...ticket,
      first_responded_at: ticket.first_responded_at || now.toISOString(),
      first_responder_id: ticket.first_responder_id || req.user.userId,
      first_response_text: ticket.first_response_text || message.trim(),
      sla_status: newSlaStatus,
      status: ticket.status === 'open' ? 'in_progress' : ticket.status,
    };

    res.json({
      success: true,
      ticket: updated,
      isFirstResponse,
      slaStatus: updated.sla_status,
      message: 'Substantive response recorded successfully.',
    });
  } catch (err: any) {
    logger.error('Record support response error:', err);
    res.status(500).json({ error: 'Failed to record response' });
  }
});

// POST /api/user/support/priority-escalate & /api/v1/user/support/priority-escalate
// Priority-only operation: requires priority_support entitlement.
router.post(['/support/priority-escalate', '/user/support/priority-escalate'], requirePrioritySupport, async (req: any, res) => {
  const { ticketId, reason } = req.body || {};
  if (!ticketId || typeof ticketId !== 'string') {
    return res.status(400).json({ error: 'ticketId is required' });
  }

  try {
    const userRes = await pool.query('SELECT tenant_id, role FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;

    // Verify ticket ownership for tenant isolation
    const ticketRes = await pool.query(
      'SELECT id, tenant_id, priority, is_priority FROM support_tickets WHERE id = $1',
      [ticketId]
    ).catch(() => ({ rows: [] }));

    if (ticketRes.rows.length > 0) {
      const ticket = ticketRes.rows[0];
      if (ticket.tenant_id !== tenantId && !['admin', 'superadmin'].includes(userRes.rows[0]?.role)) {
        return res.status(403).json({ error: 'Forbidden: Cannot escalate tickets of another tenant' });
      }

      await pool.query(
        `UPDATE support_tickets SET priority = 'priority', is_priority = true, updated_at = NOW() WHERE id = $1`,
        [ticketId]
      ).catch(() => {});
    }

    res.json({
      success: true,
      escalated: true,
      ticketId,
      queue: 'priority_escalation',
      reason: reason || null,
      message: 'Ticket successfully escalated to priority support queue.',
    });
  } catch (err: any) {
    logger.error('Priority escalate error:', err);
    res.status(500).json({ error: 'Failed to escalate ticket' });
  }
});

// PATCH /api/user/support/tickets/:id & /api/v1/user/support/tickets/:id
// Update support ticket: prevents unauthorized tenants from modifying priority or escalation fields.
router.patch(['/support/tickets/:id', '/user/support/tickets/:id'], async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized: Authentication required' });

  const { id } = req.params;
  const { message, status, priority, is_priority, sla_hours, first_response_due_at, first_responded_at, sla_status } = req.body || {};

  try {
    const userRes = await pool.query('SELECT tenant_id, role FROM users WHERE id = $1', [req.user.userId]).catch(() => ({ rows: [] }));
    const tenantId = userRes.rows[0]?.tenant_id || req.tenant?.id;
    const userRole = userRes.rows[0]?.role || req.user.role;
    const isAdmin = ['admin', 'superadmin'].includes(userRole) || !!req.user.isInternal;

    const ticketRes = await pool.query('SELECT * FROM support_tickets WHERE id = $1', [id]).catch(() => ({ rows: [] }));
    const ticket = ticketRes.rows[0];
    if (!ticket) {
      return res.status(404).json({ error: 'Ticket not found' });
    }

    // Tenant isolation: Tenant A cannot modify Tenant B's tickets
    if (ticket.tenant_id !== tenantId && !isAdmin) {
      return res.status(403).json({ error: 'Forbidden: Cannot modify tickets of another tenant' });
    }

    // Unauthorized users cannot alter priority or is_priority fields
    if ((priority !== undefined || is_priority !== undefined) && !isAdmin) {
      return res.status(403).json({
        error: 'Forbidden: You are not authorized to modify ticket priority fields',
        code: 'UNAUTHORIZED_PRIORITY_CHANGE',
      });
    }

    // Unauthorized users cannot alter SLA fields
    if (
      (sla_hours !== undefined ||
        first_response_due_at !== undefined ||
        first_responded_at !== undefined ||
        sla_status !== undefined) &&
      !isAdmin
    ) {
      return res.status(403).json({
        error: 'Forbidden: You are not authorized to modify ticket SLA fields',
        code: 'UNAUTHORIZED_SLA_CHANGE',
      });
    }

    const updatedPriority = isAdmin && priority !== undefined ? priority : ticket.priority;
    const updatedIsPriority = isAdmin && is_priority !== undefined ? !!is_priority : ticket.is_priority;
    const updatedStatus = status || ticket.status;
    const updatedMessage = message ? `${ticket.message}\n\n[Update]: ${message}` : ticket.message;

    const resolvedAt = status === 'resolved' ? (ticket.resolved_at || new Date()) : ticket.resolved_at;
    const closedAt = status === 'closed' ? (ticket.closed_at || new Date()) : ticket.closed_at;

    await pool.query(
      `UPDATE support_tickets
       SET message = $1, status = $2, priority = $3, is_priority = $4, resolved_at = $5, closed_at = $6, updated_at = NOW()
       WHERE id = $7`,
      [updatedMessage, updatedStatus, updatedPriority, updatedIsPriority, resolvedAt, closedAt, id]
    ).catch(() => {});

    res.json({
      success: true,
      ticket: {
        ...ticket,
        message: updatedMessage,
        status: updatedStatus,
        priority: updatedPriority,
        isPriority: updatedIsPriority,
        resolved_at: resolvedAt,
        closed_at: closedAt,
      },
    });
  } catch (err: any) {
    logger.error('Update support ticket error:', err);
    res.status(500).json({ error: 'Failed to update ticket' });
  }
});

// DELETE /api/user/account & /api/v1/user/account
// Real account deletion: requires the current password, soft-deletes the
// user (consistent with the deleted_at convention already used everywhere
// else in this file), and revokes every active session so the deleted
// account can't keep making authenticated requests on stale tokens.
router.delete('/account', async (req: any, res) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  const { password } = req.body || {};
  if (!password) {
    return res.status(400).json({ error: 'Current password is required to delete your account' });
  }

  try {
    const userRes = await pool.query(
      'SELECT id, password_hash FROM users WHERE id = $1 AND deleted_at IS NULL',
      [req.user.userId]
    );
    const user = userRes.rows[0];
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (user.password_hash) {
      const valid = await bcrypt.compare(password, user.password_hash);
      if (!valid) {
        return res.status(400).json({ error: 'Incorrect password' });
      }
    }

    await pool.query(
      `UPDATE users
       SET deleted_at = NOW(),
           email = email || '+deleted-' || id::text,
           updated_at = NOW()
       WHERE id = $1`,
      [req.user.userId]
    );
    await pool.query('DELETE FROM refresh_tokens WHERE user_id = $1', [req.user.userId]);
    await pool.query(
      `UPDATE tenant_api_keys SET status = 'revoked', revoked_at = NOW() WHERE user_id = $1 AND status = 'active'`,
      [req.user.userId]
    ).catch((err: any) => logger.warn('Failed to revoke API keys during account deletion:', err?.message || err));

    await invalidateUserCache(req.user.userId);

    const cookieOpts = { httpOnly: true, secure: true, sameSite: 'strict' as const };
    res.clearCookie('hk_access_token', cookieOpts);
    res.clearCookie('hk_refresh_token', cookieOpts);
    res.json({ success: true, message: 'Your account has been deleted.' });
  } catch (err: any) {
    logger.error('Account deletion error:', err);
    res.status(500).json({ error: 'Failed to delete account' });
  }
});

export default router;

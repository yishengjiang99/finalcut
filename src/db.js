import mysql from 'mysql2/promise';
import { createHash, randomBytes } from 'crypto';
import dotenv from 'dotenv';

dotenv.config();

const dbConfig = {
  host: process.env.MYSQL_HOST || 'localhost',
  user: process.env.MYSQL_USER || 'root',
  password: process.env.MYSQL_PASSWORD || '',
  database: process.env.MYSQL_DATABASE || 'finalcut'
};

let pool = null;
const chatInteractionQueue = [];
let chatInteractionFlushScheduled = false;
const CHAT_INTERACTION_BATCH_SIZE = 50;
const CHAT_INTERACTION_MAX_TEXT_LENGTH = 64_000;
const CHAT_INTERACTION_TYPES = new Set(['human2ai', 'ai2human', 'error']);

function normalizeUserRow(user) {
  if (!user) return null;
  return {
    ...user,
    has_subscription: Boolean(user.has_subscription),
  };
}

export function getPool() {
  if (!pool) {
    pool = mysql.createPool(dbConfig);
  }
  return pool;
}

export async function initDatabase() {
  try {
    const connection = await mysql.createConnection({
      host: dbConfig.host,
      user: dbConfig.user,
      password: dbConfig.password
    });

    // Validate database name to prevent SQL injection
    const dbName = dbConfig.database;
    if (!/^[a-zA-Z0-9_]+$/.test(dbName)) {
      throw new Error('Invalid database name. Only alphanumeric characters and underscores are allowed.');
    }

    try {
      // Create database if it doesn't exist (using validated identifier)
      await connection.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\``);
    } finally {
      await connection.end();
    }

    const pool = getPool();
    
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        email VARCHAR(255) UNIQUE,
        google_id VARCHAR(255) UNIQUE,
        device_install_id CHAR(36) UNIQUE,
        name VARCHAR(255),
        has_subscription BOOLEAN DEFAULT FALSE,
        subscription_id VARCHAR(255),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_email (email),
        INDEX idx_google_id (google_id),
        INDEX idx_device_install_id (device_install_id)
      )
    `);

    // Additive migrations for databases created before anonymous iOS installs.
    await pool.query('ALTER TABLE users MODIFY email VARCHAR(255) NULL');
    try {
      await pool.query('ALTER TABLE users ADD COLUMN device_install_id CHAR(36) UNIQUE');
    } catch (error) {
      // Older MySQL/MariaDB versions do not support ADD COLUMN IF NOT EXISTS.
      if (!['ER_DUP_FIELDNAME', 'ER_DUP_KEYNAME'].includes(error.code)) throw error;
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS apple_transactions (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        transaction_id VARCHAR(255) NOT NULL UNIQUE,
        original_transaction_id VARCHAR(255) NOT NULL,
        product_id VARCHAR(255) NOT NULL,
        app_account_token CHAR(36),
        expires_at DATETIME NULL,
        revoked_at DATETIME NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_apple_transactions_original (original_transaction_id),
        INDEX idx_apple_transactions_user (user_id)
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS daily_inference_usage (
        user_id INT NOT NULL,
        usage_date DATE NOT NULL,
        inference_count INT NOT NULL DEFAULT 0,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, usage_date),
        INDEX idx_daily_inference_usage_date (usage_date)
      )
    `);

    // Non-blocking audit log for chat text sent to and returned by the model.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS chat_interactions (
        id BIGINT PRIMARY KEY AUTO_INCREMENT,
        user_id INT NULL,
        interaction_type ENUM('human2ai', 'ai2human', 'error') NOT NULL,
        content MEDIUMTEXT NOT NULL,
        metadata JSON NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_chat_interactions_user_created (user_id, created_at),
        INDEX idx_chat_interactions_type_created (interaction_type, created_at)
      )
    `);

    await pool.query(`
      ALTER TABLE chat_interactions
      MODIFY interaction_type ENUM('human2ai', 'ai2human', 'error') NOT NULL
    `);

    // Per-user recent-action history for history-aware suggestion chips
    // (src/server/userActionHistory.js). Action names / coarse intent keys
    // only (e.g. 'add_soundtrack', 'caption_translate:zh') — never prompt
    // text or media content.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_action_history (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        action VARCHAR(64) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_user_action_history_user_created (user_id, created_at),
        INDEX idx_user_action_history_user_action (user_id, action)
      )
    `);

    // Mobile API access tokens (Bearer). Store only SHA-256 hashes.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS api_tokens (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        token_hash CHAR(64) NOT NULL UNIQUE,
        expires_at DATETIME NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_api_tokens_user (user_id),
        INDEX idx_api_tokens_expires (expires_at)
      )
    `);

    // Web login sessions (express-session), so a server restart does not sign everyone out.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS web_sessions (
        sid VARCHAR(128) PRIMARY KEY,
        data MEDIUMTEXT NOT NULL,
        expires_at BIGINT NOT NULL,
        INDEX idx_web_sessions_expires (expires_at)
      )
    `);

    // Product-scoped purchases (AI Music Radar web Stripe). FinalCut keeps users.has_subscription.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS product_entitlements (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        email VARCHAR(255) NOT NULL,
        product VARCHAR(32) NOT NULL,
        plan VARCHAR(32) NULL,
        source VARCHAR(16) NOT NULL,
        ref VARCHAR(255) NOT NULL,
        stripe_customer_id VARCHAR(255) NULL,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_product_entitlements_ref (product, ref),
        INDEX idx_product_entitlements_email (email, product)
      )
    `);

    // Compose subscription state for the entitlement lookup (#121). Additive, like device_install_id.
    for (const col of [
      'ADD COLUMN status VARCHAR(16) NULL',
      'ADD COLUMN current_period_end BIGINT NULL',
      'ADD COLUMN cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE',
    ]) {
      try {
        await pool.query(`ALTER TABLE product_entitlements ${col}`);
      } catch (error) {
        if (error.code !== 'ER_DUP_FIELDNAME') throw error;
      }
    }

    // Billing lifecycle events (trial_start, trial_convert, renewal, cancel, refund, email_*) for the
    // GBK funnel report (#122). UNIQUE(type, ref) makes webhook retries and one-time emails idempotent.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS product_events (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        product VARCHAR(32) NOT NULL,
        type VARCHAR(32) NOT NULL,
        ref VARCHAR(255) NOT NULL,
        email VARCHAR(255) NULL,
        plan VARCHAR(32) NULL,
        amount_cents INT NOT NULL DEFAULT 0,
        currency VARCHAR(8) NULL,
        subscription_ref VARCHAR(255) NULL,
        occurred_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_product_events_type_ref (type, ref),
        INDEX idx_product_events_product_time (product, occurred_at),
        INDEX idx_product_events_sub (subscription_ref)
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS music_waitlist (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        email VARCHAR(255) NOT NULL UNIQUE,
        attribution JSON NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    console.log('Database initialized successfully');
  } catch (error) {
    console.error('Error initializing database:', error);
    throw error;
  }
}

export async function findUserByEmail(email) {
  const pool = getPool();
  const [rows] = await pool.query('SELECT * FROM users WHERE email = ?', [email]);
  return normalizeUserRow(rows[0]);
}

export async function findUserByGoogleId(googleId) {
  const pool = getPool();
  const [rows] = await pool.query('SELECT * FROM users WHERE google_id = ?', [googleId]);
  return normalizeUserRow(rows[0]);
}

export async function findUserByDeviceInstallId(deviceInstallId) {
  const pool = getPool();
  const [rows] = await pool.query(
    `SELECT u.*,
       CASE WHEN u.subscription_id LIKE 'apple:%' THEN EXISTS(
         SELECT 1 FROM apple_transactions at
         WHERE at.user_id = u.id AND at.revoked_at IS NULL
           AND (at.expires_at IS NULL OR at.expires_at > UTC_TIMESTAMP())
       ) ELSE u.has_subscription END AS has_subscription
     FROM users u WHERE u.device_install_id = ?`,
    [deviceInstallId]
  );
  return normalizeUserRow(rows[0]);
}

export async function createUser(userData) {
  const pool = getPool();
  const { email = null, google_id = null, device_install_id = null, name = null, has_subscription = false } = userData;
  
  const [result] = await pool.query(
    'INSERT INTO users (email, google_id, device_install_id, name, has_subscription) VALUES (?, ?, ?, ?, ?)',
    [email, google_id, device_install_id, name, has_subscription]
  );
  
  // Fetch the complete user record from database to ensure consistency
  const [rows] = await pool.query('SELECT * FROM users WHERE id = ?', [result.insertId]);
  
  if (!rows || !rows[0]) {
    throw new Error('Failed to fetch user record after insertion');
  }
  
  return normalizeUserRow(rows[0]);
}

export async function saveAppleTransaction({
  userId,
  transactionId,
  originalTransactionId,
  productId,
  appAccountToken = null,
  expiresAt = null,
  revokedAt = null,
}) {
  const pool = getPool();
  await pool.query(
    `INSERT INTO apple_transactions
      (user_id, transaction_id, original_transaction_id, product_id, app_account_token, expires_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       user_id = VALUES(user_id), product_id = VALUES(product_id),
       app_account_token = VALUES(app_account_token), expires_at = VALUES(expires_at),
       revoked_at = VALUES(revoked_at)`,
    [userId, transactionId, originalTransactionId, productId, appAccountToken, expiresAt, revokedAt]
  );
}

export async function findAppleTransaction(originalTransactionId) {
  const pool = getPool();
  const [rows] = await pool.query(
    'SELECT * FROM apple_transactions WHERE original_transaction_id = ? ORDER BY id DESC LIMIT 1',
    [originalTransactionId]
  );
  return rows[0] || null;
}

export async function updateUserAppleSubscription(userId, hasSubscription, subscriptionId) {
  const pool = getPool();
  await pool.query(
    `UPDATE users SET has_subscription = ?, subscription_id = ?
     WHERE id = ? AND (subscription_id IS NULL OR subscription_id LIKE 'apple:%' OR ? = 0)`,
    [hasSubscription, subscriptionId, userId, hasSubscription ? 1 : 0]
  );
}

// FinalCut web Stripe: follow a subscription's status (customer.subscription.updated). Only touches the
// user whose subscription_id is this Stripe subscription.
export async function setSubscriptionActiveBySubscriptionId(subscriptionId, active) {
  const pool = getPool();
  const [result] = await pool.query(
    'UPDATE users SET has_subscription = ? WHERE subscription_id = ?',
    [active, subscriptionId]
  );
  return Number(result?.affectedRows || 0);
}

export async function getDailyInferenceUsage(userId, dailyLimit, { pool = getPool() } = {}) {
  const [rows] = await pool.query(
    `SELECT inference_count AS used,
       DATE_ADD(UTC_DATE(), INTERVAL 1 DAY) AS resets_at
     FROM daily_inference_usage
     WHERE user_id = ? AND usage_date = UTC_DATE()`,
    [userId]
  );
  const used = Number(rows[0]?.used || 0);
  return {
    limit: dailyLimit,
    used,
    remaining: Math.max(0, dailyLimit - used),
    resetsAt: rows[0]?.resets_at || new Date(Date.now() + 24 * 60 * 60 * 1000),
  };
}

/**
 * Atomically take one inference from today's (UTC) free quota. Returns usage + `allowed`.
 *
 * 1. `INSERT IGNORE` creates today's row at 0 (no-op when it exists).
 * 2. `UPDATE … SET inference_count = inference_count + 1 WHERE … AND inference_count < limit`.
 *    The row lock serializes concurrent requests and the WHERE re-checks the count, so at most
 *    `limit` calls succeed per day. `allowed` is `affectedRows === 1` on that UPDATE: because the
 *    limit is in the WHERE clause, matched rows == changed rows, so this holds with or without
 *    CLIENT_FOUND_ROWS (mysql2 enables it by default).
 *
 * The previous single upsert (`ON DUPLICATE KEY UPDATE inference_count = IF(…)`) reported
 * affectedRows = 1 for an unchanged row under FOUND_ROWS, so the limit was never enforced.
 * If the UPDATE matches nothing because UTC midnight passed between the two statements,
 * it retries once on the new day's row.
 */
export async function consumeDailyInference(userId, dailyLimit, { pool = getPool() } = {}) {
  if (dailyLimit <= 0) return { ...(await getDailyInferenceUsage(userId, dailyLimit, { pool })), allowed: false };

  let allowed = false;
  for (let attempt = 0; attempt < 2 && !allowed; attempt += 1) {
    await pool.query(
      `INSERT IGNORE INTO daily_inference_usage (user_id, usage_date, inference_count)
       VALUES (?, UTC_DATE(), 0)`,
      [userId]
    );
    const [result] = await pool.query(
      `UPDATE daily_inference_usage
       SET inference_count = inference_count + 1
       WHERE user_id = ? AND usage_date = UTC_DATE() AND inference_count < ?`,
      [userId, dailyLimit]
    );
    allowed = result.affectedRows === 1;
    if (!allowed) {
      // At the limit (normal denial) unless today's row is missing (midnight rollover): retry once.
      const usage = await getDailyInferenceUsage(userId, dailyLimit, { pool });
      if (usage.used >= dailyLimit) return { ...usage, allowed: false };
    }
  }
  const usage = await getDailyInferenceUsage(userId, dailyLimit, { pool });
  return { ...usage, allowed };
}

/**
 * Count one inference without enforcing a limit (used when the free limit is off, e.g.
 * FREE_EDITS_IOS=unlimited), so usage numbers keep accumulating in daily_inference_usage.
 * Returns the day's count.
 */
export async function recordDailyInference(userId, { pool = getPool() } = {}) {
  await pool.query(
    `INSERT INTO daily_inference_usage (user_id, usage_date, inference_count)
     VALUES (?, UTC_DATE(), 1)
     ON DUPLICATE KEY UPDATE inference_count = inference_count + 1`,
    [userId]
  );
  const [rows] = await pool.query(
    'SELECT inference_count AS used FROM daily_inference_usage WHERE user_id = ? AND usage_date = UTC_DATE()',
    [userId]
  );
  return { used: Number(rows[0]?.used || 0) };
}

export async function updateUserSubscription(email, hasSubscription, subscriptionId = null) {
  const pool = getPool();
  await pool.query(
    'UPDATE users SET has_subscription = ?, subscription_id = ? WHERE email = ?',
    [hasSubscription, subscriptionId, email]
  );
}

// FinalCut web Stripe: grant/revoke by user id (checkout client_reference_id).
export async function updateUserSubscriptionById(userId, hasSubscription, subscriptionId = null) {
  const pool = getPool();
  const [result] = await pool.query(
    'UPDATE users SET has_subscription = ?, subscription_id = ? WHERE id = ?',
    [hasSubscription, subscriptionId, userId]
  );
  return Number(result?.affectedRows || 0);
}

export async function setProductEntitlement({ email, product, plan = null, source, ref, customerId = null, active = true }) {
  const pool = getPool();
  await pool.query(
    `INSERT INTO product_entitlements (email, product, plan, source, ref, stripe_customer_id, active)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE email = VALUES(email), plan = VALUES(plan), stripe_customer_id = VALUES(stripe_customer_id), active = VALUES(active)`,
    [String(email).toLowerCase(), product, plan, source, ref, customerId, active]
  );
}

export async function setProductEntitlementByRef({ product, ref, active }) {
  const pool = getPool();
  await pool.query('UPDATE product_entitlements SET active = ? WHERE product = ? AND ref = ?', [active, product, ref]);
}

export async function hasProductEntitlement(email, product) {
  if (!email) return false;
  const pool = getPool();
  const [rows] = await pool.query(
    'SELECT 1 FROM product_entitlements WHERE email = ? AND product = ? AND active = TRUE LIMIT 1',
    [String(email).toLowerCase(), product]
  );
  return rows.length > 0;
}

export async function setProductSubscriptionState({ product, ref, status = null, currentPeriodEnd = null, cancelAtPeriodEnd = false }) {
  const pool = getPool();
  await pool.query(
    'UPDATE product_entitlements SET status = ?, current_period_end = ?, cancel_at_period_end = ? WHERE product = ? AND ref = ?',
    [status, currentPeriodEnd, Boolean(cancelAtPeriodEnd), product, ref]
  );
}

// Most relevant row for an email: active first, then most recently updated.
export async function getProductEntitlement(email, product) {
  if (!email) return null;
  const pool = getPool();
  const [rows] = await pool.query(
    `SELECT plan, ref, stripe_customer_id, active, status, current_period_end, cancel_at_period_end
       FROM product_entitlements WHERE email = ? AND product = ?
      ORDER BY active DESC, updated_at DESC, id DESC LIMIT 1`,
    [String(email).toLowerCase(), product]
  );
  return rows[0] || null;
}

export async function findProductEntitlementByRef(product, ref) {
  const pool = getPool();
  const [rows] = await pool.query('SELECT email, plan, ref, stripe_customer_id FROM product_entitlements WHERE product = ? AND ref = ? LIMIT 1', [product, ref]);
  return rows[0] || null;
}

export async function findProductEntitlementByCustomer(product, customerId) {
  if (!customerId) return null;
  const pool = getPool();
  const [rows] = await pool.query('SELECT email, plan, ref, stripe_customer_id FROM product_entitlements WHERE product = ? AND stripe_customer_id = ? ORDER BY id DESC LIMIT 1', [product, customerId]);
  return rows[0] || null;
}

// Returns true when the event was new (false on a duplicate type+ref, e.g. a webhook retry).
export async function recordProductEvent({ product, type, ref, email = null, plan = null, amountCents = 0, currency = null, subscriptionRef = null, occurredAt = new Date() }) {
  const pool = getPool();
  const [result] = await pool.query(
    `INSERT IGNORE INTO product_events (product, type, ref, email, plan, amount_cents, currency, subscription_ref, occurred_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [product, type, String(ref), email ? String(email).toLowerCase() : null, plan, amountCents, currency, subscriptionRef, occurredAt]
  );
  return result.affectedRows > 0;
}

export async function isEmailUnsubscribed(email) {
  const pool = getPool();
  const [rows] = await pool.query("SELECT 1 FROM product_events WHERE type = 'email_unsubscribe' AND ref = ? LIMIT 1", [`unsub:${String(email).toLowerCase()}`]);
  return rows.length > 0;
}

export async function hasProductEvent({ subscriptionRef, types }) {
  const pool = getPool();
  const [rows] = await pool.query('SELECT 1 FROM product_events WHERE subscription_ref = ? AND type IN (?) LIMIT 1', [subscriptionRef, types]);
  return rows.length > 0;
}

export async function listProductEvents({ product, since, until, limit = 1000 }) {
  const pool = getPool();
  const [rows] = await pool.query(
    `SELECT type, email, plan, amount_cents, currency, subscription_ref, occurred_at
       FROM product_events WHERE product = ? AND occurred_at >= ? AND occurred_at < ?
      ORDER BY occurred_at ASC LIMIT ?`,
    [product, since, until, limit]
  );
  return rows;
}

export async function addMusicWaitlist(email, attribution = {}) {
  const pool = getPool();
  await pool.query(
    'INSERT INTO music_waitlist (email, attribution) VALUES (?, ?) ON DUPLICATE KEY UPDATE email = email',
    [email, JSON.stringify(attribution)]
  );
}

export function hashApiToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Issue a mobile Bearer access token for a user.
 * Returns the raw token (show once) and TTL metadata.
 */
export async function createApiToken(userId, ttlMs) {
  const pool = getPool();
  const token = randomBytes(32).toString('hex');
  const tokenHash = hashApiToken(token);
  const expiresAt = new Date(Date.now() + ttlMs);
  await pool.query(
    'INSERT INTO api_tokens (user_id, token_hash, expires_at) VALUES (?, ?, ?)',
    [userId, tokenHash, expiresAt]
  );
  return { token, expiresInMs: ttlMs, expiresAt };
}

export async function findUserByApiToken(token) {
  if (typeof token !== 'string' || token.length < 32) {
    return null;
  }
  const pool = getPool();
  const tokenHash = hashApiToken(token);
  const [rows] = await pool.query(
    `SELECT u.* FROM api_tokens t
     INNER JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = ? AND t.expires_at > UTC_TIMESTAMP()
     LIMIT 1`,
    [tokenHash]
  );
  if (!rows[0]) return null;
  const user = rows[0];
  if (typeof user.subscription_id === 'string' && user.subscription_id.startsWith('apple:')) {
    const [entitlements] = await pool.query(
      `SELECT EXISTS(
         SELECT 1 FROM apple_transactions at
         WHERE at.user_id = ? AND at.revoked_at IS NULL
           AND (at.expires_at IS NULL OR at.expires_at > UTC_TIMESTAMP())
       ) AS active`,
      [user.id]
    );
    user.has_subscription = Boolean(entitlements[0]?.active);
  }
  return user;
}

export async function revokeApiToken(token) {
  if (typeof token !== 'string' || token.length < 32) {
    return false;
  }
  const pool = getPool();
  const tokenHash = hashApiToken(token);
  const [result] = await pool.query('DELETE FROM api_tokens WHERE token_hash = ?', [tokenHash]);
  return result.affectedRows > 0;
}

function normalizeChatContent(content) {
  if (typeof content === 'string') {
    return content.slice(0, CHAT_INTERACTION_MAX_TEXT_LENGTH);
  }
  if (content == null) {
    return '';
  }
  return JSON.stringify(content).slice(0, CHAT_INTERACTION_MAX_TEXT_LENGTH);
}

function scheduleChatInteractionFlush() {
  if (chatInteractionFlushScheduled) return;
  chatInteractionFlushScheduled = true;
  setImmediate(flushChatInteractionQueue);
}

/**
 * Queue chat text for asynchronous persistence.
 * This intentionally does not return a promise so request/stream handling never
 * waits on storage latency.
 */
export function enqueueChatInteraction({ userId = null, interactionType, content, metadata = null } = {}) {
  if (!CHAT_INTERACTION_TYPES.has(interactionType)) {
    console.error('Invalid chat interaction type:', interactionType);
    return;
  }

  const normalizedContent = normalizeChatContent(content).trim();
  if (!normalizedContent) return;

  chatInteractionQueue.push({
    userId,
    interactionType,
    content: normalizedContent,
    metadata,
  });
  scheduleChatInteractionFlush();
}

export async function flushChatInteractionQueue() {
  chatInteractionFlushScheduled = false;
  const batch = chatInteractionQueue.splice(0, CHAT_INTERACTION_BATCH_SIZE);
  if (batch.length === 0) return;

  try {
    const pool = getPool();
    const values = batch.map(item => [
      item.userId,
      item.interactionType,
      item.content,
      item.metadata ? JSON.stringify(item.metadata) : null,
    ]);
    await pool.query(
      'INSERT INTO chat_interactions (user_id, interaction_type, content, metadata) VALUES ?',
      [values]
    );
  } catch (err) {
    console.error('Failed to save chat interactions:', err.message);
  } finally {
    if (chatInteractionQueue.length > 0) {
      scheduleChatInteractionFlush();
    }
  }
}

export default {
  getPool,
  initDatabase,
  findUserByEmail,
  findUserByGoogleId,
  findUserByDeviceInstallId,
  createUser,
  updateUserSubscription,
  setProductEntitlement,
  setProductEntitlementByRef,
  hasProductEntitlement,
  setProductSubscriptionState,
  getProductEntitlement,
  findProductEntitlementByRef,
  findProductEntitlementByCustomer,
  recordProductEvent,
  hasProductEvent,
  listProductEvents,
  addMusicWaitlist,
  saveAppleTransaction,
  findAppleTransaction,
  updateUserAppleSubscription,
  getDailyInferenceUsage,
  consumeDailyInference,
  recordDailyInference,
  createApiToken,
  findUserByApiToken,
  revokeApiToken,
  enqueueChatInteraction,
  flushChatInteractionQueue,
};

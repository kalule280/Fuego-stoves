const express = require('express');
const cors = require('cors');
require('dotenv').config();
const db = require('./db');

async function logActivity(req, action, details = "") {
    try {
        await db.query(
            "INSERT INTO activity_logs (user_id, username, branch_id, action, details) VALUES ($1,$2,$3,$4,$5)",
            [req.user.id, req.user.username, req.user.branch_id || null, action, details]
        );
    } catch (e) {
        console.error("logActivity failed", e);
    }
}

const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const multer = require('multer');
const path = require('path');
const fs = require('fs/promises');

const JWT_SECRET = process.env.JWT_SECRET || 'fuego-secret-key-12345';

const app = express();
app.use(cors());
app.use(express.json());
app.use('/uploads', express.static(path.join(__dirname, 'public/uploads')));

// --- Multer Configuration ---
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (!file.mimetype.startsWith('image/')) {
            return cb(new Error('Upload an image'));
        }
        cb(null, true);
    }
});
const photoExtensions = new Map([
    ['image/jpeg', new Set(['.jpg', '.jpeg'])],
    ['image/png', new Set(['.png'])],
    ['image/webp', new Set(['.webp'])]
]);
const uploadProfilePhoto = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const validExtensions = photoExtensions.get(file.mimetype);
        if (!validExtensions || !validExtensions.has(path.extname(file.originalname).toLowerCase())) {
            return cb(new Error('Upload a JPEG, PNG, or WebP image'));
        }
        cb(null, true);
    }
});
const handleProfilePhotoUpload = (req, res, next) => {
    uploadProfilePhoto.single('photo')(req, res, (error) => {
        if (!error) return next();
        const message = error.code === 'LIMIT_FILE_SIZE'
            ? 'Profile photos must be 5 MB or smaller'
            : error.message;
        res.status(400).json({ error: message || 'Failed to upload profile photo' });
    });
};
const handleProductImageUpload = (req, res, next) => {
    upload.single('image')(req, res, (error) => {
        if (!error) return next();
        const message = error.code === 'LIMIT_FILE_SIZE'
            ? 'Product images must be 5 MB or smaller'
            : error.message;
        res.status(400).json({ error: message || 'Failed to upload product image' });
    });
};

const ensureLoginHistoryTable = async () => {
    await db.query(`
        CREATE TABLE IF NOT EXISTS user_login_history (
            id SERIAL PRIMARY KEY,
            user_id INT NOT NULL,
            username VARCHAR(50) NOT NULL,
            branch_id INT NULL,
            login_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);
    await db.query(`
        CREATE INDEX IF NOT EXISTS idx_login_history_user_date
        ON user_login_history (user_id, login_at)
    `);
};

const ensurePurchasesTable = async () => {
    await db.query(`
        CREATE TABLE IF NOT EXISTS purchases (
            id SERIAL PRIMARY KEY,
            branch_id INT NOT NULL,
            item_name VARCHAR(150) NOT NULL,
            category VARCHAR(20) NOT NULL DEFAULT 'material'
                CHECK (category IN ('material', 'stock')),
            quantity DECIMAL(12,2) NOT NULL,
            unit_cost DECIMAL(14,2) NOT NULL,
            total_cost DECIMAL(14,2) NOT NULL,
            supplier VARCHAR(150) NULL,
            notes TEXT NULL,
            purchase_date DATE NOT NULL,
            created_by INT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            voided SMALLINT NOT NULL DEFAULT 0
        )
    `);
    await db.query('CREATE INDEX IF NOT EXISTS idx_purchases_branch_date ON purchases (branch_id, purchase_date)');
    await db.query('CREATE INDEX IF NOT EXISTS idx_purchases_created_by ON purchases (created_by)');
};

const ensureUserProfilePhotoColumn = async () => {
    const { rows: columns } = await db.query(
        `SELECT column_name, data_type FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'users'`
    );
    const photoColumn = columns.find((column) => column.column_name === 'profile_photo_url');
    if (!photoColumn) {
        await db.query('ALTER TABLE users ADD COLUMN profile_photo_url TEXT NULL');
    } else if (photoColumn.data_type !== 'text') {
        await db.query('ALTER TABLE users ALTER COLUMN profile_photo_url TYPE TEXT');
    }
};

const ensureStoveImageColumn = async () => {
    const { rows: columns } = await db.query(
        `SELECT column_name, data_type FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'stoves'`
    );
    const imageColumn = columns.find((column) => column.column_name === 'image_url');
    if (!imageColumn) {
        await db.query('ALTER TABLE stoves ADD COLUMN image_url TEXT');
    } else if (imageColumn.data_type !== 'text') {
        await db.query('ALTER TABLE stoves ALTER COLUMN image_url TYPE TEXT');
    }
};

const ensureTransactionDocumentIdColumn = async () => {
    const { rows: columns } = await db.query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'transactions'`
    );
    const addedDocumentIdColumn = !columns.some((column) => column.column_name === 'document_id');
    if (addedDocumentIdColumn) {
        await db.query('ALTER TABLE transactions ADD COLUMN document_id VARCHAR(50) NULL');
        await db.query(`
            UPDATE transactions
            SET document_id = substring(notes FROM 'Ref: ([A-Z]+-[0-9]+)')
            WHERE document_id IS NULL AND notes ~ 'Ref: [A-Z]+-[0-9]+'
        `);
    }
};

const ensureReceiptPaymentMethodColumn = async () => {
    const { rows: columns } = await db.query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'quotations'`
    );
    if (!columns.some((column) => column.column_name === 'payment_method')) {
        await db.query('ALTER TABLE quotations ADD COLUMN payment_method VARCHAR(30) NULL');
    }
    if (!columns.some((column) => column.column_name === 'share_token')) {
        await db.query('ALTER TABLE quotations ADD COLUMN share_token VARCHAR(64) UNIQUE');
    }
};

const ensureDailyCashClosesTable = async () => {
    await db.query(`
        CREATE TABLE IF NOT EXISTS daily_cash_closes (
            id SERIAL PRIMARY KEY,
            branch_id INT NOT NULL,
            close_date DATE NOT NULL,
            counted_cash DECIMAL(14,2) NOT NULL,
            recorded_sales DECIMAL(14,2) NOT NULL DEFAULT 0,
            variance DECIMAL(14,2) NOT NULL DEFAULT 0,
            closed_by INT NULL,
            closed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE (branch_id, close_date)
        )
    `);
    await db.query('CREATE INDEX IF NOT EXISTS idx_daily_cash_close_date ON daily_cash_closes (close_date)');
};

const ensureSequences = async () => {
    const tables = [
        'activity_logs', 'daily_stove_inventory', 'expenses', 'inventory',
        'login_logs', 'purchases', 'quotation_items', 'stoves',
        'user_login_history', 'users'
    ];

    for (const table of tables) {
        await db.query(`
            SELECT setval(
                '${table}_id_seq',
                COALESCE((SELECT MAX(id) FROM ${table}), 1),
                EXISTS (SELECT 1 FROM ${table})
            )
        `);
    }
};

const judgeMonthlyPerformance = (current, previous, isCurrentMonth) => {
    if (current.net > 0) {
        return previous && current.net > previous.net
            ? { status: 'profit', message: 'Profit, and better than last month.' }
            : { status: 'profit', message: 'The business made a profit this month.' };
    }
    if (isCurrentMonth && current.revenue > 0) {
        const now = new Date();
        const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
        const projectedRevenue = (current.revenue / now.getDate()) * daysInMonth;
        if (projectedRevenue - current.costs > 0) {
            return {
                status: 'promising',
                message: 'Loss so far, but at the current sales pace the month should end in profit.'
            };
        }
    }
    return { status: 'loss', message: 'Spending is higher than sales this month.' };
};

// --- Auth Endpoints ---
app.post('/api/auth/login', async (req, res) => {
    try {
        const { username, password } = req.body;
        const { rows: users } = await db.query('SELECT * FROM users WHERE username = $1', [username]);
        
        if (users.length === 0) {
            return res.status(401).json({ error: 'Invalid username or password' });
        }
        
        const user = users[0];
        if (!user.active) {
            return res.status(403).json({ error: 'This account is locked. Contact an administrator.' });
        }
        const isMatch = await bcrypt.compare(password, user.password_hash);
        
        if (!isMatch) {
            return res.status(401).json({ error: 'Invalid username or password' });
        }

        await db.query('UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = $1', [user.id]);
        await db.query(
            'INSERT INTO user_login_history (user_id, username, branch_id) VALUES ($1, $2, $3)',
            [user.id, user.username, user.branch_id || null]
        );
        
        const token = jwt.sign(
            { id: user.id, username: user.username, role: user.role, branch_id: user.branch_id }, 
            JWT_SECRET, 
            { expiresIn: '24h' }
        );
        
        res.json({
            message: 'Login successful',
            token,
            user: {
                id: user.id,
                username: user.username,
                name: user.name,
                role: user.role,
                branch_id: user.branch_id,
                profile_photo_url: user.profile_photo_url || null
            }
        });
    } catch (err) {
        console.error('Login error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// --- Auth Middleware ---
const requireAuth = (req, res, next) => {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Unauthorized: No token provided' });
    
    jwt.verify(token, JWT_SECRET, async (err, decoded) => {
        if (err) return res.status(401).json({ error: 'Unauthorized: Invalid token' });
        try {
            const { rows: [user] } = await db.query('SELECT active, role, username, branch_id FROM users WHERE id = $1', [decoded.id]);
            if (!user) {
                return res.status(401).json({ error: 'Unauthorized: Account no longer exists' });
            }
            if (!user.active) {
                return res.status(403).json({ error: 'This account is locked. Contact an administrator.' });
            }
            req.user = {
                ...decoded,
                role: user.role,
                username: user.username,
                branch_id: user.branch_id
            };
            next();
        } catch (error) {
            console.error('Error validating authenticated user:', error);
            res.status(500).json({ error: 'Failed to validate account status' });
        }
    });
};

const requireAdmin = (req, res, next) => {
    if (req.user?.role !== 'admin') {
        return res.status(403).json({ error: 'Forbidden: Admins only' });
    }
    next();
};

const authorizeProfilePhotoUpload = (req, res, next) => {
    const targetUserId = Number(req.params.id);
    if (!Number.isInteger(targetUserId) || targetUserId < 1) {
        return res.status(400).json({ error: 'Invalid user id' });
    }
    if (targetUserId !== Number(req.user.id) && req.user.role !== 'admin') {
        return res.status(403).json({ error: 'You can only change your own profile photo' });
    }
    next();
};

// --- User Management Endpoints ---
app.get('/api/users', requireAuth, requireAdmin, async (req, res) => {
    try {
        const { rows: rows } = await db.query(
            `SELECT u.id, u.name, u.username, u.role, u.branch_id, u.active, u.last_login, u.created_at,
                u.profile_photo_url,
                COALESCE(login_counts.login_count, 0) AS login_count
             FROM users u
             LEFT JOIN (
                SELECT user_id, COUNT(*) AS login_count
                FROM user_login_history
                GROUP BY user_id
             ) login_counts ON login_counts.user_id = u.id
             ORDER BY u.id DESC`
        );
        res.json(rows);
    } catch (error) {
        console.error('Error fetching users:', error);
        res.status(500).json({ error: 'Failed to fetch users' });
    }
});

app.post('/api/users/:id/photo', requireAuth, authorizeProfilePhotoUpload, handleProfilePhotoUpload, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id < 1) {
            return res.status(400).json({ error: 'Invalid user id' });
        }
        if (!req.file) {
            return res.status(400).json({ error: 'Choose a profile photo to upload' });
        }

        const { rows: [existingUser] } = await db.query(
            'SELECT id, profile_photo_url FROM users WHERE id = $1',
            [id]
        );
        if (!existingUser) {
            return res.status(404).json({ error: 'User not found' });
        }

        const photoUrl = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
        const result = await db.query('UPDATE users SET profile_photo_url = $1 WHERE id = $2', [photoUrl, id]);
        if (!result.rowCount && existingUser.profile_photo_url !== photoUrl) {
            throw new Error('Profile photo update did not affect the user record');
        }
        if (existingUser.profile_photo_url?.startsWith('/uploads/profile-')) {
            const previousFilename = path.basename(existingUser.profile_photo_url);
            if (previousFilename === existingUser.profile_photo_url.slice('/uploads/'.length)) {
                try {
                    await fs.unlink(path.join(__dirname, 'public/uploads', previousFilename));
                } catch (cleanupError) {
                    if (cleanupError.code !== 'ENOENT') {
                        console.error('Failed to remove previous profile photo:', cleanupError);
                    }
                }
            }
        }
        res.json({ ok: true, profile_photo_url: photoUrl });
    } catch (error) {
        console.error('Error saving profile photo:', error);
        res.status(500).json({ error: 'Failed to save profile photo' });
    }
});

app.get('/api/users/:id/login-history', requireAuth, requireAdmin, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id < 1) {
            return res.status(400).json({ error: 'Invalid user id' });
        }

        const { rows: [user] } = await db.query('SELECT id, username FROM users WHERE id = $1', [id]);
        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }

        const { rows: [summary] } = await db.query(
            'SELECT COUNT(*) AS login_count FROM user_login_history WHERE user_id = $1',
            [id]
        );
        const { rows: logins } = await db.query(
            'SELECT login_at, branch_id FROM user_login_history WHERE user_id = $1 ORDER BY login_at DESC LIMIT 100',
            [id]
        );
        res.json({ login_count: summary.login_count, logins });
    } catch (error) {
        console.error('Error fetching user login history:', error);
        res.status(500).json({ error: 'Failed to fetch user login history' });
    }
});

app.post('/api/users', requireAuth, requireAdmin, async (req, res) => {
    try {
        const { name, username, password, role = 'staff', branch_id } = req.body;
        if (typeof name !== 'string' || !name.trim()
            || typeof username !== 'string' || !username.trim()
            || typeof password !== 'string' || password.length < 6) {
            return res.status(400).json({ error: 'Name, username and a password of 6+ characters are required' });
        }
        if (!['admin', 'staff'].includes(role)) {
            return res.status(400).json({ error: 'Invalid role' });
        }

        const { rows: existingUsers } = await db.query('SELECT id FROM users WHERE username = $1', [username]);
        if (existingUsers.length) {
            return res.status(409).json({ error: 'Username already taken' });
        }

        const hash = await bcrypt.hash(password, 10);
        await db.query(
            'INSERT INTO users (name, username, password_hash, role, branch_id, created_by) VALUES ($1, $2, $3, $4, $5, $6)',
            [name, username, hash, role, branch_id || req.user.branch_id || 1, req.user.id]
        );
        res.json({ ok: true });
    } catch (error) {
        if (error.code === '23505') {
            return res.status(409).json({ error: 'Username already taken' });
        }
        console.error('Error creating user:', error);
        res.status(500).json({ error: 'Failed to create user' });
    }
});

app.put('/api/users/:id', requireAuth, requireAdmin, async (req, res) => {
    let connection;
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id < 1) {
            return res.status(400).json({ error: 'Invalid user id' });
        }

        const { name, username, password, role, branch_id, active } = req.body;
        if (name !== undefined && (typeof name !== 'string' || !name.trim())) {
            return res.status(400).json({ error: 'Name cannot be empty' });
        }
        if (username !== undefined && (typeof username !== 'string' || !username.trim())) {
            return res.status(400).json({ error: 'Username cannot be empty' });
        }
        if (password !== undefined && password !== '' && (typeof password !== 'string' || password.length < 6)) {
            return res.status(400).json({ error: 'Password must be at least 6 characters' });
        }
        if (role !== undefined && !['admin', 'staff'].includes(role)) {
            return res.status(400).json({ error: 'Invalid role' });
        }
        if (branch_id !== undefined && (!Number.isInteger(Number(branch_id)) || Number(branch_id) < 1)) {
            return res.status(400).json({ error: 'Invalid branch id' });
        }
        if (active !== undefined && ![true, false, 0, 1].includes(active)) {
            return res.status(400).json({ error: 'Invalid account status' });
        }
        if (id === Number(req.user.id) && active !== undefined && !Boolean(active)) {
            return res.status(400).json({ error: 'You cannot lock your own account' });
        }
        if (id === Number(req.user.id) && role !== undefined && role !== 'admin') {
            return res.status(400).json({ error: 'You cannot remove your own administrator role' });
        }

        connection = await db.connect();
        await connection.query('BEGIN');
        const { rows: [targetUser] } = await connection.query(
            'SELECT id, role, active FROM users WHERE id = $1 FOR UPDATE',
            [id]
        );
        if (!targetUser) {
            await connection.query('ROLLBACK');
            return res.status(404).json({ error: 'User not found' });
        }

        const nextRole = role ?? targetUser.role;
        const nextActive = active === undefined ? Boolean(targetUser.active) : Boolean(active);
        if (targetUser.role === 'admin' && targetUser.active && (nextRole !== 'admin' || !nextActive)) {
            const { rows: activeAdmins } = await connection.query(
                "SELECT id FROM users WHERE role = 'admin' AND active = 1 FOR UPDATE"
            );
            if (activeAdmins.length <= 1) {
                await connection.query('ROLLBACK');
                return res.status(409).json({ error: 'The last active administrator cannot be locked or demoted' });
            }
        }

        if (username) {
            const { rows: existingUsers } = await connection.query(
                'SELECT id FROM users WHERE username = $1 AND id != $2',
                [username.trim(), id]
            );
            if (existingUsers.length) {
                await connection.query('ROLLBACK');
                return res.status(409).json({ error: 'Username already taken' });
            }
        }

        const updates = [];
        const values = [];
        const addUpdate = (sql, value) => {
            values.push(value);
            updates.push(`${sql} = $${values.length}`);
        };
        if (name !== undefined) addUpdate('name', name);
        if (username !== undefined) addUpdate('username', username.trim());
        if (role !== undefined) addUpdate('role', role);
        if (branch_id !== undefined) addUpdate('branch_id', Number(branch_id));
        if (active !== undefined) addUpdate('active', Number(Boolean(active)));
        if (password) addUpdate('password_hash', await bcrypt.hash(password, 10));
        if (!updates.length) {
            await connection.query('ROLLBACK');
            return res.status(400).json({ error: 'At least one user field is required' });
        }

        values.push(id);
        await connection.query(`UPDATE users SET ${updates.join(', ')} WHERE id = $${values.length}`, values);
        await connection.query('COMMIT');
        res.json({ ok: true });
    } catch (error) {
        if (connection) await connection.query('ROLLBACK');
        if (error.code === '23505') {
            return res.status(409).json({ error: 'Username already taken' });
        }
        console.error('Error updating user:', error);
        res.status(500).json({ error: 'Failed to update user' });
    } finally {
        if (connection) connection.release();
    }
});

app.delete('/api/users/:id', requireAuth, requireAdmin, async (req, res) => {
    let connection;
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id < 1) {
            return res.status(400).json({ error: 'Invalid user id' });
        }
        if (id === Number(req.user.id)) {
            return res.status(400).json({ error: 'You cannot delete your own account' });
        }

        connection = await db.connect();
        await connection.query('BEGIN');
        const { rows: [targetUser] } = await connection.query(
            'SELECT id, username, role, active, profile_photo_url FROM users WHERE id = $1 FOR UPDATE',
            [id]
        );
        if (!targetUser) {
            await connection.query('ROLLBACK');
            return res.status(404).json({ error: 'User not found' });
        }

        if (targetUser.role === 'admin' && targetUser.active) {
            const { rows: activeAdmins } = await connection.query(
                "SELECT id FROM users WHERE role = 'admin' AND active = 1 FOR UPDATE"
            );
            if (activeAdmins.length <= 1) {
                await connection.query('ROLLBACK');
                return res.status(409).json({ error: 'The last active administrator cannot be deleted' });
            }
        }

        await connection.query('DELETE FROM users WHERE id = $1', [id]);
        await connection.query('COMMIT');
        if (targetUser.profile_photo_url?.startsWith('/uploads/profile-')) {
            const filename = path.basename(targetUser.profile_photo_url);
            if (filename === targetUser.profile_photo_url.slice('/uploads/'.length)) {
                try {
                    await fs.unlink(path.join(__dirname, 'public/uploads', filename));
                } catch (cleanupError) {
                    if (cleanupError.code !== 'ENOENT') {
                        console.error('Failed to remove deleted user profile photo:', cleanupError);
                    }
                }
            }
        }
        await logActivity(req, 'USER_DELETED', `user #${id} (${targetUser.username})`);
        res.json({ ok: true });
    } catch (error) {
        if (connection) await connection.query('ROLLBACK');
        console.error('Error deleting user:', error);
        res.status(500).json({ error: 'Failed to delete user' });
    } finally {
        if (connection) connection.release();
    }
});

// Test API endpoint to fetch stoves catalog
app.get('/api/stoves', async (req, res) => {
    try {
        const { rows: rows } = await db.query('SELECT * FROM stoves');
        res.json(rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch stoves' });
    }
});

// POST route to add a new stove product to the catalog
app.post('/api/stoves', requireAuth, requireAdmin, async (req, res) => {
    try {
        const { name, price } = req.body;
        const numericPrice = Number(price);
        if (typeof name !== 'string' || !name.trim() || name.trim().length > 100
            || price === undefined || price === null || price === ''
            || !Number.isFinite(numericPrice) || numericPrice < 0 || numericPrice > 99999999.99) {
            return res.status(400).json({ error: 'Name and price are required' });
        }
        const storedPrice = Math.round((numericPrice + Number.EPSILON) * 100) / 100;
        const { rows: [created] } = await db.query(
            'INSERT INTO stoves (name, price) VALUES ($1, $2) RETURNING id',
            [name.trim(), storedPrice]
        );
        res.json({ success: true, id: created.id, price: storedPrice, message: 'Product added successfully' });
    } catch (err) {
        console.error('Error adding stove:', err);
        res.status(500).json({ error: 'Failed to add product' });
    }
});

// POST route to upload image for a stove
app.post('/api/stoves/:id/image', requireAuth, requireAdmin, handleProductImageUpload, async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'No image uploaded' });
        }
        const stoveId = req.params.id;
        const imageUrl = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
        
        await db.query('UPDATE stoves SET image_url = $1 WHERE id = $2', [imageUrl, stoveId]);
        res.json({ success: true, image_url: imageUrl, message: 'Image uploaded successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to upload image' });
    }
});

// PUT route to update stove name/price
app.put('/api/stoves/:id', requireAuth, requireAdmin, async (req, res) => {
    try {
        const stoveId = Number(req.params.id);
        const { name, price } = req.body;
        const numericPrice = Number(price);
        if (!Number.isInteger(stoveId) || stoveId < 1) {
            return res.status(400).json({ error: 'Invalid stove id' });
        }
        if (typeof name !== 'string' || !name.trim() || name.trim().length > 100
            || price === undefined || price === null || price === ''
            || !Number.isFinite(numericPrice) || numericPrice < 0 || numericPrice > 99999999.99) {
            return res.status(400).json({ error: 'A valid stove name and non-negative price are required' });
        }

        const storedPrice = Math.round((numericPrice + Number.EPSILON) * 100) / 100;
        const result = await db.query(
            'UPDATE stoves SET name = $1, price = $2 WHERE id = $3',
            [name.trim(), storedPrice, stoveId]
        );
        if (!result.rowCount) {
            const { rows: [stove] } = await db.query('SELECT id FROM stoves WHERE id = $1', [stoveId]);
            if (!stove) {
                return res.status(404).json({ error: 'Stove not found' });
            }
        }
        res.json({ success: true, price: storedPrice, message: 'Stove updated successfully' });
    } catch (err) {
        console.error('Error updating stove:', err);
        res.status(500).json({ error: 'Failed to update stove' });
    }
});

// GET opening stock route (reads from daily_stove_inventory with auto-rollover logic)
app.get('/api/inventory/opening-stock', async (req, res) => {
    try {
        const { branch_id, date } = req.query;
        const targetBranchId = Number(branch_id) || 1;
        const targetDate = date || new Date().toISOString().slice(0, 10);
        
        const query = `
            SELECT s.id as stove_id, s.name, s.price, s.image_url,
                   i.id as inventory_record_id,
                   COALESCE(i.opening_stock, 
                            (SELECT prev.closing_stock 
                             FROM daily_stove_inventory prev 
                             WHERE prev.stove_id = s.id AND prev.branch_id = $1 AND prev.record_date < $2 
                             ORDER BY prev.record_date DESC LIMIT 1), 
                            0) as opening_stock,
                   COALESCE(i.received_stock, 0) as received_stock,
                   COALESCE(i.sold_stock, 0) as sold_stock,
                   COALESCE(i.damaged_stock, 0) as damaged_stock,
                   COALESCE(i.returned_stock, 0) as returned_stock,
                   COALESCE(i.removed_stock, 0) as removed_stock,
                   COALESCE(i.closing_stock, 
                            (SELECT prev.closing_stock 
                             FROM daily_stove_inventory prev 
                             WHERE prev.stove_id = s.id AND prev.branch_id = $3 AND prev.record_date < $4 
                             ORDER BY prev.record_date DESC LIMIT 1), 
                            0) as closing_stock
            FROM stoves s
            LEFT JOIN daily_stove_inventory i ON s.id = i.stove_id AND i.branch_id = $5 AND i.record_date = $6
        `;
        
        const { rows: rows } = await db.query(query, [
            targetBranchId, targetDate, 
            targetBranchId, targetDate, 
            targetBranchId, targetDate
        ]);
        res.json(rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch opening stock' });
    }
});

// POST inventory (Opening/Received stock save/update)
app.post('/api/inventory', requireAuth, requireAdmin, async (req, res) => {
    try {
        const { branch_id, date, items } = req.body;

        if (!branch_id || !date || !items || !Array.isArray(items)) {
            return res.status(400).json({ error: 'Missing required fields: branch_id, date, or items array' });
        }

        for (let item of items) {
            const { stove_id, opening_stock, received_stock, closing_stock } = item;

            const query = `
                INSERT INTO daily_stove_inventory (branch_id, record_date, stove_id, opening_stock, received_stock, closing_stock)
                VALUES ($1, $2, $3, $4, $5, $6)
                ON CONFLICT (branch_id, record_date, stove_id) DO UPDATE SET 
                    opening_stock = EXCLUDED.opening_stock,
                    received_stock = EXCLUDED.received_stock,
                    closing_stock = EXCLUDED.closing_stock
            `;

            await db.query(query, [branch_id, date, stove_id, opening_stock || 0, received_stock || 0, closing_stock || 0]);
        }

        res.json({ success: true, message: 'Inventory saved successfully!' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to save inventory data' });
    }
});

app.delete('/api/inventory/:branchId/:date/:stoveId', requireAuth, requireAdmin, async (req, res) => {
    try {
        const branchId = Number(req.params.branchId);
        const stoveId = Number(req.params.stoveId);
        const { date } = req.params;
        const parsedDate = new Date(`${date}T00:00:00Z`);
        if (!Number.isInteger(branchId) || branchId < 1
            || !Number.isInteger(stoveId) || stoveId < 1
            || !/^\d{4}-\d{2}-\d{2}$/.test(date)
            || Number.isNaN(parsedDate.getTime())
            || parsedDate.toISOString().slice(0, 10) !== date) {
            return res.status(400).json({ error: 'Invalid branch, date, or stove id' });
        }

        const result = await db.query(
            'DELETE FROM daily_stove_inventory WHERE branch_id = $1 AND record_date = $2 AND stove_id = $3',
            [branchId, date, stoveId]
        );
        if (!result.rowCount) {
            return res.status(404).json({ error: 'No stock record exists for this branch, date, and stove' });
        }
        res.json({ success: true, message: 'Stock record deleted successfully' });
    } catch (error) {
        console.error('Error deleting stock record:', error);
        res.status(500).json({ error: 'Failed to delete stock record' });
    }
});

// POST record transaction and update stock levels
app.post('/api/transaction', requireAuth, async (req, res) => {
    try {
        const { branch_id, date, stove_id, type, qty, is_cancel, transaction_id, price, notes, staff_name, document_id } = req.body;

        if (!branch_id || !date || !stove_id || !type || qty === undefined) {
            return res.status(400).json({ error: 'Missing required fields' });
        }

        const actionType = String(type).toLowerCase();
        if (actionType !== 'sale' && !is_cancel && (typeof notes !== 'string' || !notes.trim())) {
            const actionLabel = actionType.charAt(0).toUpperCase() + actionType.slice(1);
            return res.status(400).json({ error: `A reason is required when marking a stove as ${actionLabel}.` });
        }

        if (type === 'sale' && !is_cancel) {
            if (!document_id) {
                return res.status(400).json({ error: 'A quotation or receipt must be saved before recording this sale.' });
            }

            const txId = transaction_id || `TRX-${Math.floor(1000 + Math.random() * 9000)}`;
            const { rows: [result] } = await db.query(`
                WITH sale_setup AS (
                    SELECT
                        EXISTS (
                            SELECT 1 FROM quotations
                            WHERE id = $5 AND branch_id = $1
                        ) AS document_exists,
                        COALESCE((
                            SELECT closing_stock
                            FROM daily_stove_inventory
                            WHERE stove_id = $3 AND branch_id = $1 AND record_date < $2
                            ORDER BY record_date DESC
                            LIMIT 1
                        ), 0) AS opening_stock
                ),
                inventory_upsert AS (
                    INSERT INTO daily_stove_inventory
                        (branch_id, record_date, stove_id, opening_stock, received_stock, sold_stock, damaged_stock, returned_stock, removed_stock, closing_stock)
                    SELECT
                        $1, $2, $3, sale_setup.opening_stock, 0, $6, $7, $8, $9,
                        COALESCE(sale_setup.opening_stock, 0) + $8 - $6 - $7 - $9
                    FROM sale_setup
                    WHERE sale_setup.document_exists
                    ON CONFLICT (branch_id, record_date, stove_id) DO UPDATE SET
                        sold_stock = COALESCE(daily_stove_inventory.sold_stock, 0) + EXCLUDED.sold_stock,
                        damaged_stock = COALESCE(daily_stove_inventory.damaged_stock, 0) + EXCLUDED.damaged_stock,
                        returned_stock = COALESCE(daily_stove_inventory.returned_stock, 0) + EXCLUDED.returned_stock,
                        removed_stock = COALESCE(daily_stove_inventory.removed_stock, 0) + EXCLUDED.removed_stock,
                        closing_stock = COALESCE(daily_stove_inventory.opening_stock, 0)
                            + COALESCE(daily_stove_inventory.received_stock, 0)
                            + COALESCE(daily_stove_inventory.returned_stock, 0) + EXCLUDED.returned_stock
                            - COALESCE(daily_stove_inventory.sold_stock, 0) - EXCLUDED.sold_stock
                            - COALESCE(daily_stove_inventory.damaged_stock, 0) - EXCLUDED.damaged_stock
                            - COALESCE(daily_stove_inventory.removed_stock, 0) - EXCLUDED.removed_stock
                    RETURNING branch_id
                ),
                transaction_insert AS (
                    INSERT INTO transactions
                        (id, branch_id, record_date, stove_id, type, qty, price, notes, created_by, staff_name, status, document_id)
                    SELECT $10, $1, $2, $3, 'sale', $6, $11, $12, $13, $14, 'pending', $5
                    FROM inventory_upsert
                    RETURNING id
                )
                SELECT document_exists FROM sale_setup
            `, [
                branch_id, date, stove_id, true, document_id, qty, 0, 0, 0, txId,
                price || 0, notes || '', req.user.id, staff_name || null
            ]);

            if (!result.document_exists) {
                return res.status(400).json({ error: 'The selected quotation or receipt could not be found.' });
            }

            return res.json({ success: true, message: 'Transaction recorded and inventory updated successfully!' });
        }

        // 1. Fetch rollover opening stock if not already recorded for today
        const rolloverQuery = `
            SELECT closing_stock 
            FROM daily_stove_inventory 
            WHERE stove_id = $1 AND branch_id = $2 AND record_date < $3 
            ORDER BY record_date DESC LIMIT 1
        `;
        const { rows: rolloverRows } = await db.query(rolloverQuery, [stove_id, branch_id, date]);
        const openingStock = rolloverRows.length > 0 ? rolloverRows[0].closing_stock : 0;

        // 2. Map type to stock columns
        const finalQty = is_cancel ? -qty : qty;
        let sold = 0, damaged = 0, returned = 0, removed = 0;
        if (type === 'sale') sold = finalQty;
        else if (type === 'damaged') damaged = finalQty;
        else if (type === 'returned') returned = finalQty;
        else if (type === 'removed') removed = finalQty;

        const query = `
            INSERT INTO daily_stove_inventory 
              (branch_id, record_date, stove_id, opening_stock, received_stock, sold_stock, damaged_stock, returned_stock, removed_stock)
            VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8)
            ON CONFLICT (branch_id, record_date, stove_id) DO UPDATE SET 
              sold_stock = daily_stove_inventory.sold_stock + EXCLUDED.sold_stock,
              damaged_stock = daily_stove_inventory.damaged_stock + EXCLUDED.damaged_stock,
              returned_stock = daily_stove_inventory.returned_stock + EXCLUDED.returned_stock,
              removed_stock = daily_stove_inventory.removed_stock + EXCLUDED.removed_stock
        `;

        await db.query(query, [branch_id, date, stove_id, openingStock, sold, damaged, returned, removed]);

        // 3. Recalculate closing_stock after the transaction
        const updateClosingQuery = `
            UPDATE daily_stove_inventory 
            SET closing_stock = COALESCE(opening_stock, 0) + COALESCE(received_stock, 0) + COALESCE(returned_stock, 0) 
                                - COALESCE(sold_stock, 0) - COALESCE(damaged_stock, 0) - COALESCE(removed_stock, 0)
            WHERE branch_id = $1 AND record_date = $2 AND stove_id = $3
        `;
        await db.query(updateClosingQuery, [branch_id, date, stove_id]);

        // 4. Update the transactions history log
        if (is_cancel && transaction_id) {
            // Only admins can delete/cancel transactions
            if (req.user.role !== 'admin') {
                return res.status(403).json({ error: 'Only admins can delete transactions.' });
            }
            await db.query('DELETE FROM transactions WHERE id = $1', [transaction_id]);
        } else if (!is_cancel) {
            const txId = transaction_id || `TRX-${Math.floor(1000 + Math.random() * 9000)}`;
            const txPrice = price || 0;
            const txNotes = notes || '';
            await db.query(`
                INSERT INTO transactions (id, branch_id, record_date, stove_id, type, qty, price, notes, created_by, staff_name, status, document_id)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', $11)
            `, [txId, branch_id, date, stove_id, type, qty, txPrice, txNotes, req.user.id, staff_name || null, document_id || null]);
        }

        res.json({ success: true, message: 'Transaction recorded and inventory updated successfully!' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to record transaction', details: err.message, stack: err.stack });
    }
});

// GET transactions history for a specific branch and date
app.get('/api/transactions', async (req, res) => {
    try {
        const { branch_id, date } = req.query;
        if (!branch_id || !date) {
            return res.status(400).json({ error: 'Missing required query parameters' });
        }

        const query = `
            SELECT
                t.*,
                s.name AS "stoveName",
                s.image_url AS stove_image,
                u.name AS created_by_name,
                INITCAP(t.type) AS action_type,
                COALESCE(t.document_id, substring(t.notes FROM 'Ref: ([A-Z]+-[0-9]+)')) AS receipt_id
            FROM transactions t
            LEFT JOIN stoves s ON t.stove_id = s.id
            LEFT JOIN users u ON t.created_by = u.id
            WHERE t.branch_id = $1 AND t.record_date = $2
            ORDER BY t.created_at DESC
        `;
        const { rows: rows } = await db.query(query, [branch_id, date]);
        res.json(rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch transactions' });
    }
});

app.get('/api/branches', requireAuth, async (req, res) => {
    try {
        if (req.user.role !== 'admin') {
            const branchId = Number(req.user.branch_id) || 1;
            return res.json([{ branch_id: branchId, name: branchId === 1 ? 'Kira' : `Branch ${branchId}` }]);
        }
        const { rows: rows } = await db.query(`
            SELECT branch_id FROM users WHERE branch_id IS NOT NULL AND active = 1
            UNION SELECT branch_id FROM transactions
            UNION SELECT branch_id FROM daily_stove_inventory
            ORDER BY branch_id
        `);
        const branches = rows.map(({ branch_id }) => ({
            branch_id: Number(branch_id),
            name: Number(branch_id) === 1 ? 'Kira' : `Branch ${branch_id}`
        }));
        if (!branches.some((branch) => branch.branch_id === 1)) {
            branches.unshift({ branch_id: 1, name: 'Kira' });
        }
        res.json(branches);
    } catch (error) {
        console.error('Error loading branches:', error);
        res.status(500).json({ error: 'Failed to load branches' });
    }
});

app.get('/api/analytics/branch-sales', requireAuth, requireAdmin, async (req, res) => {
    try {
        const { date } = req.query;
        if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return res.status(400).json({ error: 'A valid date is required' });
        }
        const { rows: rows } = await db.query(`
            SELECT branch_id, SUM(qty * price) AS revenue, SUM(qty) AS units_sold
            FROM transactions
            WHERE type = 'sale' AND record_date = $1
            GROUP BY branch_id
            ORDER BY branch_id
        `, [date]);
        res.json(rows.map((row) => ({
            branch_id: Number(row.branch_id),
            branch_name: Number(row.branch_id) === 1 ? 'Kira' : `Branch ${row.branch_id}`,
            revenue: Number(row.revenue || 0),
            units_sold: Number(row.units_sold || 0)
        })));
    } catch (error) {
        console.error('Error loading branch sales:', error);
        res.status(500).json({ error: 'Failed to load branch sales' });
    }
});

app.get('/api/analytics/sales-trends', requireAuth, async (req, res) => {
    try {
        const branchId = Number(req.query.branch_id);
        const date = req.query.date;
        if (!Number.isInteger(branchId) || branchId < 1 || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return res.status(400).json({ error: 'A valid branch and date are required' });
        }
        if (req.user.role !== 'admin' && branchId !== (Number(req.user.branch_id) || 1)) {
            return res.status(403).json({ error: 'You cannot view another branch sales trends' });
        }
        const { rows: daily } = await db.query(`
            SELECT TO_CHAR(record_date, 'YYYY-MM-DD') AS period, SUM(qty * price) AS revenue
            FROM transactions
            WHERE branch_id = $1 AND type = 'sale'
                AND record_date BETWEEN ($2::date - INTERVAL '6 days') AND $3::date
            GROUP BY record_date ORDER BY record_date
        `, [branchId, date, date]);
        const { rows: monthly } = await db.query(`
            SELECT TO_CHAR(record_date, 'YYYY-MM') AS period, SUM(qty * price) AS revenue
            FROM transactions
            WHERE branch_id = $1 AND type = 'sale'
                AND record_date BETWEEN (DATE_TRUNC('month', $2::date) - INTERVAL '5 months') AND $3::date
            GROUP BY TO_CHAR(record_date, 'YYYY-MM') ORDER BY period
        `, [branchId, date, date]);
        res.json({
            daily: daily.map((row) => ({ period: row.period, revenue: Number(row.revenue || 0) })),
            monthly: monthly.map((row) => ({ period: row.period, revenue: Number(row.revenue || 0) }))
        });
    } catch (error) {
        console.error('Error loading sales trends:', error);
        res.status(500).json({ error: 'Failed to load sales trends' });
    }
});

app.get('/api/day-close', requireAuth, async (req, res) => {
    try {
        const branchId = Number(req.query.branch_id);
        const date = req.query.date;
        if (!Number.isInteger(branchId) || branchId < 1 || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return res.status(400).json({ error: 'A valid branch and date are required' });
        }
        if (req.user.role !== 'admin' && branchId !== (Number(req.user.branch_id) || 1)) {
            return res.status(403).json({ error: 'You cannot view another branch day close' });
        }
        const { rows: [sales] } = await db.query(
            `SELECT COALESCE(SUM(qty * price), 0) AS recorded_sales
             FROM transactions WHERE branch_id = $1 AND record_date = $2 AND type = 'sale'`,
            [branchId, date]
        );
        const { rows: [close] } = await db.query(
            'SELECT counted_cash, closed_by, closed_at FROM daily_cash_closes WHERE branch_id = $1 AND close_date = $2',
            [branchId, date]
        );
        const recordedSales = Number(sales.recorded_sales || 0);
        res.json({
            branch_id: branchId,
            date,
            recorded_sales: recordedSales,
            counted_cash: close ? Number(close.counted_cash) : null,
            variance: close ? Number(close.counted_cash) - recordedSales : null,
            closed_by: close?.closed_by ?? null,
            closed_at: close?.closed_at ?? null
        });
    } catch (error) {
        console.error('Error loading day close:', error);
        res.status(500).json({ error: 'Failed to load day close' });
    }
});

app.post('/api/day-close', requireAuth, async (req, res) => {
    try {
        const branchId = Number(req.body.branch_id);
        const { date, counted_cash: rawCountedCash } = req.body;
        const countedCash = Number(rawCountedCash);
        if (!Number.isInteger(branchId) || branchId < 1 || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(countedCash) || countedCash < 0) {
            return res.status(400).json({ error: 'A valid branch, date, and non-negative cash count are required' });
        }
        if (req.user.role !== 'admin' && branchId !== (Number(req.user.branch_id) || 1)) {
            return res.status(403).json({ error: 'You cannot close another branch' });
        }
        const { rows: [sales] } = await db.query(
            `SELECT COALESCE(SUM(qty * price), 0) AS recorded_sales
             FROM transactions WHERE branch_id = $1 AND record_date = $2 AND type = 'sale'`,
            [branchId, date]
        );
        const recordedSales = Number(sales.recorded_sales || 0);
        await db.query(`
            INSERT INTO daily_cash_closes (branch_id, close_date, counted_cash, recorded_sales, variance, closed_by)
            VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (branch_id, close_date) DO UPDATE SET
                counted_cash = EXCLUDED.counted_cash,
                recorded_sales = EXCLUDED.recorded_sales,
                variance = EXCLUDED.variance,
                closed_by = EXCLUDED.closed_by,
                closed_at = CURRENT_TIMESTAMP
        `, [branchId, date, countedCash, recordedSales, countedCash - recordedSales, req.user.id]);
        res.json({ branch_id: branchId, date, counted_cash: countedCash, recorded_sales: recordedSales, variance: countedCash - recordedSales });
    } catch (error) {
        console.error('Error saving day close:', error);
        res.status(500).json({ error: 'Failed to save day close' });
    }
});

// PUT confirm transaction (Admin only)
app.put('/api/transactions/:id/confirm', requireAuth, requireAdmin, async (req, res) => {
    try {
        const txId = req.params.id;
        
        // 1. Get the transaction details
        const { rows: txRows } = await db.query('SELECT * FROM transactions WHERE id = $1', [txId]);
        if (txRows.length === 0) {
            return res.status(404).json({ error: 'Transaction not found' });
        }
        const tx = txRows[0];
        
        if (tx.status === 'confirmed') {
            return res.status(400).json({ error: 'Transaction already confirmed' });
        }
        
        // 2. Update status to confirmed
        await db.query('UPDATE transactions SET status = $1 WHERE id = $2', ['confirmed', txId]);
        
        // 3. Insert into expenses as income (if it's a sale)
        if (tx.type === 'sale' && tx.price > 0 && tx.qty > 0) {
            const amount = tx.price * tx.qty;
            const description = `Sale - Stove ID: ${tx.stove_id} (Qty: ${tx.qty})`;
            
            await db.query(`
                INSERT INTO expenses (branch_id, category, description, amount, date, created_by, type)
                VALUES ($1, $2, $3, $4, $5, $6, $7)
            `, [tx.branch_id, 'sales', description, amount, tx.record_date, req.user.id, 'income']);
        }
        
        res.json({ success: true, message: 'Transaction confirmed successfully!' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to confirm transaction' });
    }
});

// QUOTATIONS & RECEIPTS ENDPOINTS

app.get('/api/quotations', requireAuth, async (req, res) => {
    try {
        const { branch_id } = req.query;
        let query = `
            SELECT q.*, qi.id as item_id, qi.item_name, qi.qty, qi.price as item_price, u.name as created_by_name
            FROM quotations q
            LEFT JOIN quotation_items qi ON q.id = qi.quotation_id
            LEFT JOIN users u ON q.created_by = u.id
        `;
        let params = [];
        if (branch_id) {
            query += ' WHERE q.branch_id = $1';
            params.push(branch_id);
        }
        query += ' ORDER BY q.created_at DESC';

        const { rows: rows } = await db.query(query, params);
        
        // Group items by quotation
        const quotationsMap = {};
        rows.forEach(row => {
            if (!quotationsMap[row.id]) {
                const total = Number(row.amount_paid || 0);
                const derivedStatus = row.type === 'receipt'
                    ? (Number(row.amount_paid || 0) > 0 ? 'Paid' : 'Unpaid')
                    : (row.status || 'Draft');
                quotationsMap[row.id] = {
                    id: row.id,
                    branch_id: row.branch_id,
                    date: row.date,
                    type: row.type,
                    customer: row.customer,
                    phone: row.phone,
                    address: row.address,
                    notes: row.notes,
                    amount_paid: row.amount_paid,
                    payment_method: row.payment_method,
                    status: row.status || derivedStatus,
                    created_at: row.created_at,
                    created_by_name: row.created_by_name,
                    items: []
                };
            }
            if (row.item_id) {
                quotationsMap[row.id].items.push({
                    item: row.item_name,
                    qty: row.qty,
                    price: row.item_price
                });
            }
        });

        res.json(Object.values(quotationsMap));
    } catch (error) {
        console.error("Error fetching quotations:", error);
        res.status(500).json({ error: 'Failed to fetch quotations' });
    }
});

app.get('/api/public/receipts/:token', async (req, res) => {
    try {
        const { rows: rows } = await db.query(
            `SELECT q.id, q.date, q.customer, q.phone, q.address, q.notes, q.amount_paid, q.payment_method,
                    qi.item_name, qi.qty, qi.price
             FROM quotations q
             LEFT JOIN quotation_items qi ON q.id = qi.quotation_id
             WHERE q.share_token = $1 AND q.type = 'receipt'`,
            [req.params.token]
        );
        if (!rows.length) return res.status(404).json({ error: 'Receipt link not found' });
        const receipt = {
            id: rows[0].id,
            date: rows[0].date,
            customer: rows[0].customer,
            phone: rows[0].phone,
            address: rows[0].address,
            notes: rows[0].notes,
            amount_paid: rows[0].amount_paid,
            payment_method: rows[0].payment_method,
            type: 'receipt',
            items: rows.filter((row) => row.item_name).map((row) => ({
                item: row.item_name,
                qty: row.qty,
                price: row.price
            }))
        };
        res.json(receipt);
    } catch (error) {
        console.error('Error loading shared receipt:', error);
        res.status(500).json({ error: 'Failed to load receipt' });
    }
});

app.post('/api/quotations/:id/share', requireAuth, async (req, res) => {
    try {
        const { rows: rows } = await db.query(
            'SELECT id, branch_id, type, share_token FROM quotations WHERE id = $1',
            [req.params.id]
        );
        const receipt = rows[0];
        if (!receipt || receipt.type !== 'receipt') {
            return res.status(404).json({ error: 'Receipt not found' });
        }
        if (req.user.role !== 'admin' && Number(receipt.branch_id) !== Number(req.user.branch_id)) {
            return res.status(403).json({ error: 'You cannot share receipts from another branch' });
        }
        const token = receipt.share_token || crypto.randomBytes(24).toString('hex');
        if (!receipt.share_token) {
            await db.query('UPDATE quotations SET share_token = $1 WHERE id = $2', [token, receipt.id]);
        }
        res.json({ token });
    } catch (error) {
        console.error('Error creating receipt share link:', error);
        res.status(500).json({ error: 'Failed to create receipt link' });
    }
});

app.post('/api/quotations', requireAuth, async (req, res) => {
    const connection = await db.connect();
    try {
        await connection.query('BEGIN');
        const { id, branch_id, date: rawDate, type, customer, phone, address, notes, amount_paid, payment_method, items, status, allow_staff_create } = req.body;

        let documentId = id;
        if (allow_staff_create) {
            const prefix = type === 'quotation' ? 'QT-' : 'RC-';
            await connection.query(
                'SELECT pg_advisory_xact_lock(hashtext($1)::bigint)',
                [prefix]
            );
            const { rows: [documentRow] } = await connection.query(
                `SELECT COALESCE(MAX((substring(id FROM '[0-9]+$'))::bigint), 0) AS max_number
                FROM quotations
                WHERE id LIKE $1 AND id ~ '^[A-Z]+-[0-9]+$'`,
                [`${prefix}%`]
            );
            documentId = `${prefix}${String(Number(documentRow.max_number) + 1).padStart(4, '0')}`;
        }

        // Normalize date to YYYY-MM-DD format (frontend may send full ISO timestamp)
        const date = rawDate ? rawDate.split('T')[0] : new Date().toISOString().split('T')[0];

        const queryQuotation = `
            INSERT INTO quotations (id, branch_id, date, type, customer, phone, address, notes, amount_paid, payment_method, status, created_by)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
            ON CONFLICT (id) DO UPDATE SET
                date = EXCLUDED.date,
                type = EXCLUDED.type,
                customer = EXCLUDED.customer,
                phone = EXCLUDED.phone,
                address = EXCLUDED.address,
                notes = EXCLUDED.notes,
                amount_paid = EXCLUDED.amount_paid,
                payment_method = EXCLUDED.payment_method,
                status = EXCLUDED.status
            WHERE $13::boolean
            RETURNING id
        `;
        const itemsTotal = (items || []).reduce((sum, item) => sum + (Number(item.qty || 0) * Number(item.price || 0)), 0);
        const paidAmount = Number(amount_paid || 0);
        const derivedStatus = type === 'receipt'
            ? (paidAmount >= itemsTotal ? 'Paid' : (paidAmount > 0 ? 'Partially Paid' : 'Unpaid'))
            : 'Draft';
        const finalStatus = status || derivedStatus;
        const finalPaymentMethod = type === 'receipt' ? (payment_method || 'cash') : null;
        const savedDocument = await connection.query(queryQuotation, [
            documentId, branch_id, date, type, customer, phone, address, notes, amount_paid,
            finalPaymentMethod, finalStatus, req.user.id, req.user.role === 'admin'
        ]);

        if (savedDocument.rowCount === 0) {
            await connection.query('ROLLBACK');
            return res.status(403).json({ error: 'Only admins can edit existing quotations/receipts' });
        }

        if (!allow_staff_create) {
            await connection.query('DELETE FROM quotation_items WHERE quotation_id = $1', [documentId]);
        }

        if (items && items.length > 0) {
            const itemValues = [documentId];
            const itemRows = items.map((item) => {
                const itemNameIndex = itemValues.length + 1;
                itemValues.push(item.item, item.qty, item.price);
                return `($1, $${itemNameIndex}, $${itemNameIndex + 1}, $${itemNameIndex + 2})`;
            });
            await connection.query(
                `INSERT INTO quotation_items (quotation_id, item_name, qty, price) VALUES ${itemRows.join(', ')}`,
                itemValues
            );
        }

        await connection.query('COMMIT');
        res.json({ message: 'Quotation saved successfully', id: documentId });
    } catch (error) {
        await connection.query('ROLLBACK');
        console.error("Error saving quotation:", error);
        res.status(500).json({ error: 'Failed to save quotation' });
    } finally {
        connection.release();
    }
});

app.delete('/api/quotations/:id', requireAuth, requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        await db.query('DELETE FROM quotations WHERE id = $1', [id]);
        res.json({ message: 'Quotation deleted successfully' });
    } catch (error) {
        console.error("Error deleting quotation:", error);
        res.status(500).json({ error: 'Failed to delete quotation' });
    }
});

// EXPENSES / ACCOUNTING ENDPOINTS (Protected: Any authenticated user)

app.post('/api/purchases', requireAuth, requireAdmin, async (req, res) => {
    try {
        const {
            item_name,
            category = 'material',
            quantity,
            unit_cost,
            supplier,
            notes,
            purchase_date,
            branch_id
        } = req.body;
        const qty = Number(quantity);
        const cost = Number(unit_cost);
        const parsedDate = typeof purchase_date === 'string'
            ? new Date(`${purchase_date}T00:00:00Z`)
            : null;
        if (typeof item_name !== 'string' || !item_name.trim()
            || !Number.isFinite(qty) || qty <= 0
            || !Number.isFinite(cost) || cost < 0
            || !/^\d{4}-\d{2}-\d{2}$/.test(purchase_date || '')
            || !parsedDate || Number.isNaN(parsedDate.getTime())
            || parsedDate.toISOString().slice(0, 10) !== purchase_date) {
            return res.status(400).json({ error: 'Item, quantity, unit cost and a valid date are required' });
        }
        if (!['material', 'stock'].includes(category)) {
            return res.status(400).json({ error: 'Invalid category' });
        }

        const targetBranchId = Number(branch_id) || Number(req.user.branch_id) || 1;
        if (!Number.isInteger(targetBranchId) || targetBranchId < 1) {
            return res.status(400).json({ error: 'Invalid branch id' });
        }
        const total = qty * cost;
        await db.query(
            `INSERT INTO purchases
                (branch_id, item_name, category, quantity, unit_cost, total_cost, supplier, notes, purchase_date, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
                targetBranchId,
                item_name.trim(),
                category,
                qty,
                cost,
                total,
                typeof supplier === 'string' && supplier.trim() ? supplier.trim() : null,
                typeof notes === 'string' && notes.trim() ? notes.trim() : null,
                purchase_date,
                req.user.id
            ]
        );
        await logActivity(req, 'PURCHASE', `${qty} x ${item_name.trim()} = ${total} UGX`);
        res.json({ ok: true });
    } catch (error) {
        console.error('Error recording purchase:', error);
        res.status(500).json({ error: 'Failed to record purchase' });
    }
});

app.get('/api/purchases', requireAuth, requireAdmin, async (req, res) => {
    try {
        const { month } = req.query;
        if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
            return res.status(400).json({ error: 'A valid month in YYYY-MM format is required' });
        }
        const targetBranchId = Number(req.query.branch_id) || Number(req.user.branch_id) || 1;
        if (!Number.isInteger(targetBranchId) || targetBranchId < 1) {
            return res.status(400).json({ error: 'Invalid branch id' });
        }

        const { rows: rows } = await db.query(
            `SELECT p.*, u.username AS created_by_name
             FROM purchases p
             LEFT JOIN users u ON u.id = p.created_by
             WHERE p.branch_id = $1 AND TO_CHAR(p.purchase_date, 'YYYY-MM') = $2
             ORDER BY p.purchase_date DESC, p.id DESC`,
            [targetBranchId, month]
        );
        res.json(rows);
    } catch (error) {
        console.error('Error fetching purchases:', error);
        res.status(500).json({ error: 'Failed to fetch purchases' });
    }
});

app.put('/api/purchases/:id/void', requireAuth, requireAdmin, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id < 1) {
            return res.status(400).json({ error: 'Invalid purchase id' });
        }

        const result = await db.query(
            'UPDATE purchases SET voided = 1 WHERE id = $1 AND voided = 0',
            [id]
        );
        if (!result.rowCount) {
            const { rows: [purchase] } = await db.query('SELECT id, voided FROM purchases WHERE id = $1', [id]);
            if (!purchase) {
                return res.status(404).json({ error: 'Purchase not found' });
            }
            return res.status(409).json({ error: 'Purchase is already voided' });
        }
        await logActivity(req, 'PURCHASE_VOIDED', `purchase #${id}`);
        res.json({ ok: true });
    } catch (error) {
        console.error('Error voiding purchase:', error);
        res.status(500).json({ error: 'Failed to void purchase' });
    }
});

app.get('/api/performance', requireAuth, requireAdmin, async (req, res) => {
    try {
        const branchId = Number(req.query.branch_id) || Number(req.user.branch_id) || 1;
        if (!Number.isInteger(branchId) || branchId < 1) {
            return res.status(400).json({ error: 'Invalid branch id' });
        }

        const now = new Date();
        const months = [];
        for (let offset = 5; offset >= 0; offset -= 1) {
            const monthDate = new Date(now.getFullYear(), now.getMonth() - offset, 1);
            months.push(`${monthDate.getFullYear()}-${String(monthDate.getMonth() + 1).padStart(2, '0')}`);
        }
        const firstDate = `${months[0]}-01`;
        const { rows: accountingRows } = await db.query(
            `SELECT TO_CHAR(date, 'YYYY-MM') AS ym,
                    SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END) AS revenue,
                    SUM(CASE WHEN type = 'income' THEN 0 ELSE amount END) AS expenses
             FROM expenses
             WHERE branch_id = $1 AND date >= $2
             GROUP BY TO_CHAR(date, 'YYYY-MM')`,
            [branchId, firstDate]
        );
        const { rows: purchaseRows } = await db.query(
            `SELECT TO_CHAR(purchase_date, 'YYYY-MM') AS ym, SUM(total_cost) AS total
             FROM purchases
             WHERE branch_id = $1 AND voided = 0 AND purchase_date >= $2
             GROUP BY TO_CHAR(purchase_date, 'YYYY-MM')`,
            [branchId, firstDate]
        );

        const pick = (rows, month, field) => Number(rows.find((row) => row.ym === month)?.[field] || 0);
        const data = months.map((month) => {
            const revenue = pick(accountingRows, month, 'revenue');
            const expenses = pick(accountingRows, month, 'expenses');
            const purchases = pick(purchaseRows, month, 'total');
            const costs = purchases + expenses;
            return { month, revenue, purchases, expenses, costs, net: revenue - costs };
        });
        const current = data[data.length - 1];
        const previous = data[data.length - 2];
        res.json({
            months: data,
            current: {
                ...current,
                ...judgeMonthlyPerformance(current, previous, true)
            }
        });
    } catch (error) {
        console.error('Error calculating monthly performance:', error);
        res.status(500).json({ error: 'Failed to calculate monthly performance' });
    }
});

app.get('/api/expenses', requireAuth, async (req, res) => {
    try {
        const { branch_id, date } = req.query;
        let query = `
            SELECT e.*, u.username as created_by_name
            FROM expenses e
            LEFT JOIN users u ON e.created_by = u.id
            WHERE 1=1
        `;
        const params = [];
        if (branch_id) {
            params.push(branch_id);
            query += ` AND e.branch_id = $${params.length}`;
        }
        if (date) {
            params.push(date);
            query += ` AND e.date = $${params.length}`;
        }
        query += ' ORDER BY e.created_at DESC';

        const { rows: rows } = await db.query(query, params);
        res.json(rows);
    } catch (error) {
        console.error("Error fetching expenses:", error);
        res.status(500).json({ error: 'Failed to fetch expenses' });
    }
});

app.post('/api/expenses', requireAuth, requireAdmin, async (req, res) => {
    try {
        const { branch_id, category, description, amount, date } = req.body;
        if (!branch_id || !category || !amount || !date) {
            return res.status(400).json({ error: 'Missing required fields: branch_id, category, amount, date' });
        }

        const created_by = req.user.id;
        const query = `
            INSERT INTO expenses (branch_id, category, description, amount, date, created_by)
            VALUES ($1, $2, $3, $4, $5, $6)
        `;
        await db.query(query, [branch_id, category, description || '', amount, date, created_by]);
        res.json({ message: 'Expense recorded successfully' });
    } catch (error) {
        console.error("Error saving expense:", error);
        res.status(500).json({ error: 'Failed to save expense' });
    }
});

app.delete('/api/expenses/:id', requireAuth, requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        await db.query('DELETE FROM expenses WHERE id = $1', [id]);
        res.json({ message: 'Expense deleted successfully' });
    } catch (error) {
        console.error("Error deleting expense:", error);
        res.status(500).json({ error: 'Failed to delete expense' });
    }
});

const PORT = process.env.PORT || 5000;
Promise.all([
    fs.mkdir(path.join(__dirname, 'public/uploads'), { recursive: true }),
    ensureLoginHistoryTable(),
    ensurePurchasesTable(),
    ensureUserProfilePhotoColumn(),
    ensureStoveImageColumn(),
    ensureTransactionDocumentIdColumn(),
    ensureReceiptPaymentMethodColumn(),
    ensureDailyCashClosesTable(),
    ensureSequences()
])
    .then(() => {
        app.listen(PORT, () => {
            console.log(`Server running on port ${PORT}`);
        });
    })
    .catch(async (error) => {
        console.error('Failed to initialize database tables:', error);
        await db.end();
        process.exitCode = 1;
    });



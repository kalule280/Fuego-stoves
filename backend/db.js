const { Pool } = require('pg');

const connectionString = process.env.DATABASE_URL?.replace(/[?&]sslmode=[^&]+/, '');

const pool = new Pool({
    connectionString,
    ssl: { rejectUnauthorized: false },
    max: 10
});

module.exports = pool;

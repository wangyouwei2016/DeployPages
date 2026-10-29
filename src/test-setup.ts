import { config } from 'dotenv';

// Use a separate test database to avoid clearing production data
process.env.DATABASE_PATH = './data/test.db';
process.env.NODE_ENV = 'test';

// Load other env vars
config();

// Ensure we keep the test database path
process.env.DATABASE_PATH = './data/test.db';

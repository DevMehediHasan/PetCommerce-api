import 'reflect-metadata';

import { createApp } from './bootstrap.js';
import { loadEnv } from './core/config/env.js';

// Fail fast: an invalid environment stops the process before anything starts.
const env = loadEnv();
const app = await createApp(env);
await app.listen(env.PORT);

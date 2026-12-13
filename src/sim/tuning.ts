// The sim only imports the *type* of tuning.json. Values are passed in by the
// host (client or headless script), which keeps Vite HMR of the json confined
// to the client and lets the sim run in Node.
import type defaults from '../tuning.json';

export type Tuning = typeof defaults;

// The scheduled task runs this read-only launcher as LocalService.
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'active.json'), 'utf8'));
process.env.QIWU_ORIGIN = config.origin;
process.env.QIWU_COOKIE_PATH = config.mount;
process.env.QIWU_DATA_DIR = config.data;
process.env.PORT = '4180';
if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(config.release)) throw Error('Invalid release');
const entry = path.join(__dirname, 'releases', config.release, 'server', 'gateway.mjs');
import(pathToFileURL(entry).href).catch(error => { console.error(error.message); process.exitCode = 1; });

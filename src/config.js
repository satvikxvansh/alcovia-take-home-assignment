const fs = require('fs');
const path = require('path');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const LOCAL_DATA_DIR = path.join(PROJECT_ROOT, 'data');
const PARENT_DATA_DIR = path.resolve(PROJECT_ROOT, '..', 'data');

const DATA_DIR =
  process.env.DATA_DIR ||
  (fs.existsSync(LOCAL_DATA_DIR) ? LOCAL_DATA_DIR : PARENT_DATA_DIR);

module.exports = {
  PORT: process.env.PORT || 3000,
  PROJECT_ROOT,
  DATA_DIR,
  ACTIONS_LOG_PATH: path.join(PROJECT_ROOT, 'actions_log.jsonl'),
  TIMEZONE: 'Asia/Kolkata',
};

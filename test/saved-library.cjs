// The tracks a test's throwaway app saved: from library.db (0.5 and later), or a library.json
// (older builds, or before the app has started). Newest first, as the app lists them.
const fs = require('node:fs');
const path = require('node:path');

function savedTracks(dir) {
  const db = path.join(dir, 'library.db');
  if (fs.existsSync(db)) {
    const { DatabaseSync } = require('node:sqlite');
    const h = new DatabaseSync(db, { readOnly: true });
    try {
      return h.prepare('SELECT json FROM tracks ORDER BY seq DESC').all().map((r) => JSON.parse(r.json));
    } finally {
      h.close();
    }
  }
  return JSON.parse(fs.readFileSync(path.join(dir, 'library.json'), 'utf8')).tracks;
}

module.exports = { savedTracks };

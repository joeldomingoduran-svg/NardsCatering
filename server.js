require('dotenv').config();

const express = require('express');
const cors = require('cors');
const path = require('path');
const PORT = process.env.PORT || 3000;

const app = express();
const { writeAudit } = require('./Backend/Model/audit');

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Invalid JSON in request body.' });
  }
  next(err);
});

// The project root is served statically, so keep secrets and server code out of it.
app.use((req, res, next) => {
  let p;
  try { p = decodeURIComponent(req.path); } catch (e) { return res.status(400).end(); }
  const blocked =
    p.split('/').some((seg) => seg.startsWith('.')) ||
    /^\/Backend\//i.test(p) ||
    /^\/node_modules\/(?!sweetalert2\/)/i.test(p) ||
    /\.(sql|mwb)$/i.test(p) ||
    /^\/(server|menu-api|migrate-stripe|migrate-passwords|create-admin)\.js$/i.test(p) ||
    /^\/package(-lock)?\.json$/i.test(p);
  if (blocked) return res.status(404).end();
  next();
});

// Portal HTML and scripts change frequently during development; do not let an
// older cached page hide the current UI after a server restart.
app.use((req, res, next) => {
  if (/\.(html|css|js)$/i.test(req.path) || /^\/(login|admin|manager|staff-portal|customer|customer-login)\/?$/i.test(req.path)) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  next();
});

app.use(express.static(path.join(__dirname), { dotfiles: 'deny' }));
// Pages like /login, /admin use relative asset links (e.g. "Login.css"), which resolve to the site root.
['Login', 'Admin', 'Manager', 'Staff', 'Customer'].forEach((dir) => {
  app.use(express.static(path.join(__dirname, dir), { dotfiles: 'deny', index: false }));
});

// Records every successful change made by a logged-in admin or staff member.
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  res.on('finish', () => {
    if (!req.user || res.statusCode >= 400) return;
    const cleanPath = req.originalUrl.split('?')[0];
    if (/^\/bookings\/\d+\/(refund-receipt|assets)$/i.test(cleanPath) || /^\/inventory\/approvals\/\d+$/i.test(cleanPath)) return;
    const [entity, id, sub] = cleanPath.split('/').filter(Boolean);
    if (entity === 'notifications') return;
    const verb = req.method === 'POST' ? 'Created' : req.method === 'DELETE' ? 'Deleted' : 'Updated';
    const action = sub === 'status' && req.body?.status
      ? `Set status to ${req.body.status}`
      : sub === 'archive' ? (req.body?.archived === false ? 'Restored' : 'Archived') : `${verb}`;
    writeAudit(req.user, `${action} ${entity}`, entity, id && /^\d+$/.test(id) ? id : null, `${req.method} ${cleanPath}`);
  });
  next();
});

const pool = require('./Backend/Model/db');
const initSchema = async () => {
  await pool.ensureStaffUsersTableSchema?.();
};
let schemaPromise = null;
let schemaOk = false;
const getSchemaReady = () => {
  if (schemaOk) return Promise.resolve();
  if (!schemaPromise) {
    schemaPromise = initSchema().then(() => { schemaOk = true; }).catch((error) => {
      schemaPromise = null; // retry on the next request
      throw error;
    });
  }
  return schemaPromise;
};
const schemaReady = getSchemaReady();
schemaReady.then(() => {
  if (process.env.VERCEL) return;
  const expire = () => require('./Backend/Controller/bookingsController').expireUnpaidBookings().catch(() => {});
  expire();
  setInterval(expire, 5 * 60 * 1000);
}).catch((error) => {
  console.error('Database initialization failed:', error.message);
});

app.use(async (req, res, next) => {
  const wantsPage = req.method === 'GET' && (req.headers.accept || '').includes('text/html');
  if (wantsPage) return next();
  try {
    await getSchemaReady();
    next();
  } catch (error) {
    console.error('Database not ready:', error.message);
    let target = 'DATABASE_URL not set';
    try {
      const u = new URL(process.env.DATABASE_URL);
      target = `${u.protocol}//${u.username.split('.')[0]}@${u.hostname}:${u.port || '(none)'}`;
    } catch (e) { if (process.env.DATABASE_URL) target = 'DATABASE_URL is not a valid URL'; }
    res.status(503).json({ error: `Database is not ready: ${error.message} [using ${target}]` });
  }
});


app.get('/', (req, res) => {
  res.redirect('/login');
});

app.get('/favicon.ico', (req, res) => {
  res.sendFile(path.join(__dirname, 'Customer', 'nards-favicon.png'));
});


app.get('/login', (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.sendFile(path.join(__dirname, 'Login', 'Login.html'));
});


app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'Admin', 'Admin.html'));
});

app.get('/manager', (req, res) => {
  res.sendFile(path.join(__dirname, 'Manager', 'Manager.html'));
});

// Not /staff: that path is the staff accounts API.
app.get('/staff-portal', (req, res) => {
  res.sendFile(path.join(__dirname, 'Staff', 'Staff.html'));
});


app.get('/customer', (req, res) => {
  res.sendFile(path.join(__dirname, 'Customer', 'index.html'));
});

app.get('/terms', (req, res) => {
  res.sendFile(path.join(__dirname, 'Customer', 'Terms.html'));
});


app.get('/customer-login', (req, res) => {
  res.sendFile(path.join(__dirname, 'Customer', 'CustomerLogin.html'));
});




app.use('/staff',     require('./Backend/Routes/staff'));
app.use('/bookings',  require('./Backend/Routes/bookings'));
app.use('/clients',   require('./Backend/Routes/client'));
app.use('/inventory', require('./Backend/Routes/inventory'));
app.use('/menu',      require('./Backend/Routes/menu'));
app.use('/packages',  require('./Backend/Routes/packages'));
app.use('/assets',    require('./Backend/Routes/assets'));
app.use('/dishes',    require('./Backend/Routes/dishes'));
app.use('/settings',  require('./Backend/Routes/settings'));
app.use('/audit',     require('./Backend/Routes/audit'));
app.use('/chat',      require('./Backend/Routes/chat'));
app.use('/roles',     require('./Backend/Routes/roles'));
app.use('/dropdowns', require('./Backend/Routes/dropdowns'));
app.use('/notifications', require('./Backend/Routes/notifications'));
app.use('/employees', require('./Backend/Routes/employees'));




// Loopback only: the site is not reachable from other machines.
if (require.main === module) {
  app.listen(PORT, '127.0.0.1', () => {
    console.log(`🚀 Server running on http://localhost:${PORT}`);
  });
}

module.exports = app;